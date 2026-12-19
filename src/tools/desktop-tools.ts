import type {
  RiskLevel,
  ToolAudience,
  ToolContext,
  ToolDefinition,
  ToolPrincipal,
  ToolResult,
} from '../core/types.js';
import {
  DesktopController,
  SAFE_KEY_CHORD_PATTERN,
  type DesktopInputAction,
  type MouseButton,
  type WindowBounds,
} from '../desktop/desktop-controller.js';
import { VirtualDisplayPool, type DisplayLease } from '../desktop/display-pool.js';
import type {
  BrokeredCapability,
  CapabilityConstraints,
  ScopedCapabilityBroker,
} from '../operator/capability-broker.js';
import { defineTool } from './registry.js';
import type { FrozenTool } from './schema-lock.js';

export interface DesktopToolContract extends FrozenTool {
  readonly group: 'desktop';
  readonly audience: ToolAudience;
}

export const DESKTOP_TOOL_METADATA: readonly DesktopToolContract[] = [
  { name: 'desktop_display_allocate', mutates: true, risk: 'MEDIUM', group: 'desktop', audience: 'agent' },
  { name: 'desktop_display_list', mutates: false, risk: 'LOW', group: 'desktop', audience: 'agent' },
  { name: 'desktop_display_release', mutates: true, risk: 'MEDIUM', group: 'desktop', audience: 'agent' },
  { name: 'desktop_window_list', mutates: false, risk: 'LOW', group: 'desktop', audience: 'agent' },
  { name: 'desktop_window_focus', mutates: true, risk: 'MEDIUM', group: 'desktop', audience: 'agent' },
  { name: 'desktop_screenshot', mutates: false, risk: 'MEDIUM', group: 'desktop', audience: 'agent' },
  { name: 'desktop_input', mutates: true, risk: 'HIGH', group: 'desktop', audience: 'agent' },
  { name: 'desktop_clipboard', mutates: true, risk: 'HIGH', group: 'desktop', audience: 'agent' },
  { name: 'desktop_a11y_tree', mutates: false, risk: 'LOW', group: 'desktop', audience: 'agent' },
] as const;

export const DESKTOP_FROZEN_TOOLS: readonly FrozenTool[] = DESKTOP_TOOL_METADATA.map(
  ({ name, mutates, risk }) => ({ name, mutates, risk }),
);

export const DESKTOP_TOOL_RISK: Readonly<Record<string, RiskLevel>> = Object.freeze(
  Object.fromEntries(DESKTOP_TOOL_METADATA.map((item) => [item.name, item.risk])),
);

const fallbackDisplayPools = new WeakMap<object, VirtualDisplayPool>();
const fallbackControllers = new WeakMap<object, DesktopController>();

const FALLBACK_SECRET_PATTERNS: readonly RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{20,}\b/g,
  /\bsk-ant-[A-Za-z0-9_-]{20,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
  /-----BEGIN (?:RSA |EC |OPENSSH |DSA |PGP )?PRIVATE KEY-----/g,
  /\b(?:password|passwd|secret|token|api[_-]?key|access[_-]?key)\s*[=:]\s*['"]?[^\s'"]{6,}/gi,
];

function fallbackRedactText(input: string): string {
  let out = input;
  for (const pattern of FALLBACK_SECRET_PATTERNS) {
    out = out.replace(pattern, '[REDACTED]');
  }
  return out;
}

function buildClipboardRedactor(ctx: ToolContext): (text: string) => string {
  const secretPolicy = ctx.container?.policy?.secret as
    | {
        redact?: (text: string) => string;
        scan?: (text: string) => unknown[];
      }
    | undefined;

  return (text: string): string => {
    if (secretPolicy && typeof secretPolicy.redact === 'function') {
      const redacted = secretPolicy.redact(text);
      if (redacted !== text) return redacted;
      if (typeof secretPolicy.scan === 'function' && secretPolicy.scan(text).length > 0) {
        return '[REDACTED]';
      }
      return redacted;
    }
    return fallbackRedactText(text);
  };
}

function fail(error: unknown): ToolResult {
  return {
    ok: false,
    error: error instanceof Error ? error.message : String(error),
  };
}

function resolvePrincipal(ctx: ToolContext): ToolPrincipal {
  const directPrincipal = (ctx as ToolContext & { principal?: ToolPrincipal }).principal;
  return (
    ctx.control?.principal ??
    directPrincipal ?? {
      id: 'agent:unknown',
      role: 'agent',
    }
  );
}

function resolveDisplayPool(ctx: ToolContext): VirtualDisplayPool | null {
  const container = ctx.container as Record<string, unknown> | undefined;
  if (!container || typeof container !== 'object') return null;
  if (container.displayPool instanceof VirtualDisplayPool) {
    return container.displayPool;
  }
  if (container.displayPool && typeof (container.displayPool as VirtualDisplayPool).allocate === 'function') {
    return container.displayPool as VirtualDisplayPool;
  }
  let fallback = fallbackDisplayPools.get(container);
  if (!fallback) {
    fallback = new VirtualDisplayPool();
    fallbackDisplayPools.set(container, fallback);
  }
  return fallback;
}

function resolveDesktopController(ctx: ToolContext): DesktopController | null {
  const container = ctx.container as Record<string, unknown> | undefined;
  if (!container || typeof container !== 'object') return null;
  if (container.desktop instanceof DesktopController) {
    return container.desktop;
  }
  if (container.desktop && typeof (container.desktop as DesktopController).captureScreenshot === 'function') {
    return container.desktop as DesktopController;
  }
  let fallback = fallbackControllers.get(container);
  if (!fallback) {
    fallback = new DesktopController();
    fallbackControllers.set(container, fallback);
  }
  return fallback;
}

function resolveBroker(ctx: ToolContext): ScopedCapabilityBroker | undefined {
  const candidate = (ctx.container as Record<string, unknown> | undefined)?.capabilityBroker;
  if (candidate && typeof (candidate as ScopedCapabilityBroker).check === 'function') {
    return candidate as ScopedCapabilityBroker;
  }
  return undefined;
}

function isBrokerEnforced(ctx: ToolContext, broker: ScopedCapabilityBroker): boolean {
  const containerFlag = (ctx.container as Record<string, unknown> | undefined)?.enforceCapabilityBroker;
  if (containerFlag === true) return true;
  if (typeof broker.isEnforcementActive === 'function') {
    return broker.isEnforcementActive();
  }
  return broker.list({ includeExpired: true }).length > 0;
}

interface AuthorizedSeatContext {
  principal: ToolPrincipal;
  display?: string;
  env?: Record<string, string>;
  allowedWindowIds?: string[];
  constraints?: CapabilityConstraints;
}

function mergeAllowedWindows(
  fromArgs: readonly string[] | undefined,
  fromGrant: readonly string[] | undefined,
): string[] | undefined {
  if (fromArgs !== undefined && fromGrant !== undefined) {
    const grantSet = new Set(fromGrant);
    return fromArgs.filter((id) => grantSet.has(id));
  }
  if (fromGrant !== undefined) return [...fromGrant];
  if (fromArgs !== undefined) return [...fromArgs];
  return undefined;
}

function resolveAndAuthorizeSeat(
  ctx: ToolContext,
  capabilities: readonly BrokeredCapability[],
  params: {
    displayId?: string;
    display?: string;
    windowId?: string;
    argAllowedWindowIds?: string[];
  },
): { ok: true; seat: AuthorizedSeatContext } | { ok: false; error: string } {
  const principal = resolvePrincipal(ctx);
  const pool = resolveDisplayPool(ctx);

  let resolvedLease: DisplayLease | undefined;
  if (params.displayId !== undefined) {
    if (!pool) {
      return { ok: false, error: 'Display pool is unavailable on runtime container.' };
    }
    resolvedLease = pool.get(params.displayId);
    if (!resolvedLease) {
      return { ok: false, error: `Display lease not found or expired: "${params.displayId}".` };
    }
    if (principal.role !== 'admin' && resolvedLease.ownerId !== principal.id) {
      return {
        ok: false,
        error: `Access denied: display lease "${params.displayId}" belongs to another principal.`,
      };
    }
  } else if (params.display !== undefined && pool) {
    const matchingLease = pool.list().find((item) => item.display === params.display);
    if (matchingLease) {
      if (principal.role !== 'admin' && matchingLease.ownerId !== principal.id) {
        return {
          ok: false,
          error: `Access denied: virtual display "${params.display}" is leased to another principal.`,
        };
      }
      resolvedLease = matchingLease;
    }
  }

  const effectiveDisplay = resolvedLease?.display ?? params.display;
  const effectiveDisplayId = resolvedLease?.id ?? params.displayId ?? effectiveDisplay;

  let grantConstraints: CapabilityConstraints | undefined;
  const broker = resolveBroker(ctx);
  if (principal.role !== 'admin' && broker && isBrokerEnforced(ctx, broker)) {
    let lastDeniedReason: string | undefined;
    let authorized = false;

    for (const capability of capabilities) {
      // Check against lease id first, then display string if grant constrained by ":100"
      const primaryCheck = broker.check({
        principalId: principal.id,
        capability,
        ...(effectiveDisplayId !== undefined ? { displayId: effectiveDisplayId } : {}),
        ...(params.windowId !== undefined ? { windowId: params.windowId } : {}),
      });
      if (primaryCheck.allowed) {
        authorized = true;
        grantConstraints = primaryCheck.constraints;
        break;
      }

      if (
        resolvedLease &&
        effectiveDisplay !== undefined &&
        effectiveDisplay !== effectiveDisplayId
      ) {
        const altCheck = broker.check({
          principalId: principal.id,
          capability,
          displayId: effectiveDisplay,
          ...(params.windowId !== undefined ? { windowId: params.windowId } : {}),
        });
        if (altCheck.allowed) {
          authorized = true;
          grantConstraints = altCheck.constraints;
          break;
        }
      }

      lastDeniedReason = primaryCheck.reason;
    }

    if (!authorized) {
      return {
        ok: false,
        error: `Capability broker denied access: ${lastDeniedReason ?? 'unauthorized capability scope.'}`,
      };
    }
  }

  const allowedWindowIds = mergeAllowedWindows(
    params.argAllowedWindowIds,
    grantConstraints?.allowedWindowIds,
  );
  if (
    params.windowId !== undefined &&
    allowedWindowIds !== undefined &&
    !allowedWindowIds.includes(params.windowId)
  ) {
    return {
      ok: false,
      error: `Access denied: window "${params.windowId}" is not in allowedWindowIds.`,
    };
  }

  return {
    ok: true,
    seat: {
      principal,
      ...(effectiveDisplay !== undefined ? { display: effectiveDisplay } : {}),
      ...(resolvedLease !== undefined ? { env: resolvedLease.env } : {}),
      ...(allowedWindowIds !== undefined ? { allowedWindowIds } : {}),
      ...(grantConstraints !== undefined ? { constraints: grantConstraints } : {}),
    },
  };
}

function parseOptionalStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.map((item) => String(item).trim()).filter(Boolean);
}

function parseRegion(raw: unknown): WindowBounds | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  return {
    x: Number(r.x),
    y: Number(r.y),
    width: Number(r.width),
    height: Number(r.height),
  };
}

function parseDesktopInputArgs(args: Record<string, unknown>): DesktopInputAction {
  const kindRaw = String(args.action ?? args.type ?? args.kind ?? '');
  switch (kindRaw) {
    case 'mouse_move':
      return {
        type: 'mouse_move',
        x: Number(args.x),
        y: Number(args.y),
      };
    case 'mouse_click':
      return {
        type: 'mouse_click',
        x: Number(args.x),
        y: Number(args.y),
        ...(typeof args.button === 'string' ? { button: args.button as MouseButton } : {}),
        ...(typeof args.double === 'boolean' ? { double: args.double } : {}),
      };
    case 'mouse_drag':
      return {
        type: 'mouse_drag',
        fromX: Number(args.fromX),
        fromY: Number(args.fromY),
        toX: Number(args.toX),
        toY: Number(args.toY),
        ...(typeof args.button === 'string' ? { button: args.button as MouseButton } : {}),
      };
    case 'mouse_scroll':
      return {
        type: 'mouse_scroll',
        dx: Number(args.dx ?? 0),
        dy: Number(args.dy ?? 0),
      };
    case 'key_type':
      return {
        type: 'key_type',
        text: typeof args.text === 'string' ? args.text : '',
      };
    case 'key_press':
      return {
        type: 'key_press',
        combo: typeof args.combo === 'string' ? args.combo : '',
      };
    default:
      throw new Error(
        `Invalid desktop input action "${kindRaw}". Expected mouse_move, mouse_click, mouse_drag, mouse_scroll, key_type, or key_press.`,
      );
  }
}

export function desktopTools(): ToolDefinition[] {
  return [
    defineTool({
      name: 'desktop_display_allocate',
      description:
        'Allocate an isolated Xvfb virtual display (:100..:199) or mutex-guarded native seat lease for GUI computer-use.',
      group: 'desktop',
      mutates: true,
      risk: 'MEDIUM',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          width: { type: 'integer', minimum: 320, maximum: 7680, default: 1280 },
          height: { type: 'integer', minimum: 240, maximum: 4320, default: 720 },
          ttlMs: { type: 'integer', minimum: 1000, maximum: 86400000, default: 900000 },
          preferNative: { type: 'boolean', default: false },
          sessionId: { type: 'string', minLength: 1, maxLength: 128 },
        },
      },
      handler: async (args, ctx) => {
        try {
          const pool = resolveDisplayPool(ctx);
          if (!pool) {
            return { ok: false, error: 'Display pool is unavailable on runtime container.' };
          }
          const principal = resolvePrincipal(ctx);
          const broker = resolveBroker(ctx);
          let maxConcurrency: number | undefined;

          if (principal.role !== 'admin' && broker && isBrokerEnforced(ctx, broker)) {
            const check = broker.check({
              principalId: principal.id,
              capability: 'display',
            });
            if (!check.allowed) {
              return {
                ok: false,
                error: `Capability broker denied display allocation: ${check.reason ?? 'missing display capability.'}`,
              };
            }
            maxConcurrency = check.constraints?.maxConcurrency;
          }

          if (maxConcurrency !== undefined) {
            const existingCount = pool.list(principal.id).length;
            if (existingCount >= maxConcurrency) {
              return {
                ok: false,
                error: `Display lease limit reached (${existingCount}/${maxConcurrency}) for principal "${principal.id}".`,
              };
            }
          }

          const sessionId =
            typeof args.sessionId === 'string'
              ? args.sessionId
              : principal.sessionId;
          const lease = await pool.allocate({
            ownerId: principal.id,
            ...(sessionId !== undefined ? { sessionId } : {}),
            ...(typeof args.width === 'number' ? { width: args.width } : {}),
            ...(typeof args.height === 'number' ? { height: args.height } : {}),
            ...(typeof args.ttlMs === 'number' ? { ttlMs: args.ttlMs } : {}),
            ...(typeof args.preferNative === 'boolean' ? { preferNative: args.preferNative } : {}),
          });
          return { ok: true, data: { lease } };
        } catch (error) {
          return fail(error);
        }
      },
    }),

    defineTool({
      name: 'desktop_display_list',
      description: 'List active virtual or native display leases visible to the current principal.',
      group: 'desktop',
      mutates: false,
      risk: 'LOW',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ownerId: { type: 'string', minLength: 1, maxLength: 256 },
        },
      },
      handler: async (args, ctx) => {
        try {
          const pool = resolveDisplayPool(ctx);
          if (!pool) {
            return { ok: false, error: 'Display pool is unavailable on runtime container.' };
          }
          await pool.pruneExpired();
          const principal = resolvePrincipal(ctx);
          const filterOwner =
            principal.role === 'admin'
              ? typeof args.ownerId === 'string'
                ? args.ownerId
                : undefined
              : principal.id;
          const leases = pool.list(filterOwner);
          return { ok: true, data: { leases } };
        } catch (error) {
          return fail(error);
        }
      },
    }),

    defineTool({
      name: 'desktop_display_release',
      description: 'Release an active display lease and terminate its isolated virtual framebuffer.',
      group: 'desktop',
      mutates: true,
      risk: 'MEDIUM',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          id: { type: 'string', minLength: 1, maxLength: 128 },
        },
        required: ['id'],
      },
      handler: async (args, ctx) => {
        try {
          const pool = resolveDisplayPool(ctx);
          if (!pool) {
            return { ok: false, error: 'Display pool is unavailable on runtime container.' };
          }
          const principal = resolvePrincipal(ctx);
          const id = String(args.id ?? '').trim();
          if (!id) return { ok: false, error: 'Display lease id is required.' };
          const released = await pool.release(
            id,
            principal.role === 'admin' ? undefined : principal.id,
          );
          if (!released) {
            return { ok: false, error: `Display lease not found: "${id}".` };
          }
          return { ok: true, data: { id, released: true } };
        } catch (error) {
          return fail(error);
        }
      },
    }),

    defineTool({
      name: 'desktop_window_list',
      description: 'Enumerate visible desktop windows on the target virtual or native display.',
      group: 'desktop',
      mutates: false,
      risk: 'LOW',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          displayId: { type: 'string', minLength: 1, maxLength: 128 },
          display: { type: 'string', minLength: 1, maxLength: 128 },
        },
      },
      handler: async (args, ctx) => {
        try {
          const desktop = resolveDesktopController(ctx);
          if (!desktop) {
            return { ok: false, error: 'Desktop controller is unavailable on runtime container.' };
          }
          const auth = resolveAndAuthorizeSeat(ctx, ['display'], {
            ...(typeof args.displayId === 'string' ? { displayId: args.displayId } : {}),
            ...(typeof args.display === 'string' ? { display: args.display } : {}),
          });
          if (!auth.ok) return { ok: false, error: auth.error };

          const { windows } = await desktop.listWindows({
            ...(auth.seat.display !== undefined ? { display: auth.seat.display } : {}),
            ...(auth.seat.env !== undefined ? { env: auth.seat.env } : {}),
            ...(ctx.control?.signal !== undefined ? { signal: ctx.control.signal } : {}),
          });
          const filtered =
            auth.seat.allowedWindowIds !== undefined
              ? windows.filter((w) => auth.seat.allowedWindowIds!.includes(w.id))
              : windows;
          return { ok: true, data: { windows: filtered } };
        } catch (error) {
          return fail(error);
        }
      },
    }),

    defineTool({
      name: 'desktop_window_focus',
      description: 'Bring a permitted window into focus on the target display.',
      group: 'desktop',
      mutates: true,
      risk: 'MEDIUM',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          windowId: { type: 'string', minLength: 1, maxLength: 128 },
          displayId: { type: 'string', minLength: 1, maxLength: 128 },
          display: { type: 'string', minLength: 1, maxLength: 128 },
          allowedWindowIds: {
            type: 'array',
            items: { type: 'string', minLength: 1, maxLength: 128 },
            maxItems: 256,
          },
        },
        required: ['windowId'],
      },
      handler: async (args, ctx) => {
        try {
          const desktop = resolveDesktopController(ctx);
          if (!desktop) {
            return { ok: false, error: 'Desktop controller is unavailable on runtime container.' };
          }
          const windowId = String(args.windowId ?? '').trim();
          if (!windowId) return { ok: false, error: 'windowId is required.' };
          const argAllowed = parseOptionalStringArray(args.allowedWindowIds);

          const auth = resolveAndAuthorizeSeat(ctx, ['desktop-input', 'display'], {
            windowId,
            ...(typeof args.displayId === 'string' ? { displayId: args.displayId } : {}),
            ...(typeof args.display === 'string' ? { display: args.display } : {}),
            ...(argAllowed !== undefined ? { argAllowedWindowIds: argAllowed } : {}),
          });
          if (!auth.ok) return { ok: false, error: auth.error };

          const result = await desktop.focusWindow(windowId, {
            ...(auth.seat.display !== undefined ? { display: auth.seat.display } : {}),
            ...(auth.seat.env !== undefined ? { env: auth.seat.env } : {}),
            ...(auth.seat.allowedWindowIds !== undefined
              ? { allowedWindowIds: auth.seat.allowedWindowIds }
              : {}),
            ...(ctx.control?.signal !== undefined ? { signal: ctx.control.signal } : {}),
          });
          return { ok: true, data: result };
        } catch (error) {
          return fail(error);
        }
      },
    }),

    defineTool({
      name: 'desktop_screenshot',
      description:
        'Capture a PNG screenshot of a permitted display or window, persist it in ArtifactStore, and return inline vision content.',
      group: 'desktop',
      mutates: false,
      risk: 'MEDIUM',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          displayId: { type: 'string', minLength: 1, maxLength: 128 },
          display: { type: 'string', minLength: 1, maxLength: 128 },
          windowId: { type: 'string', minLength: 1, maxLength: 128 },
          region: {
            type: 'object',
            additionalProperties: false,
            properties: {
              x: { type: 'integer', minimum: 0, maximum: 32768 },
              y: { type: 'integer', minimum: 0, maximum: 32768 },
              width: { type: 'integer', minimum: 1, maximum: 16384 },
              height: { type: 'integer', minimum: 1, maximum: 16384 },
            },
            required: ['x', 'y', 'width', 'height'],
          },
          allowedWindowIds: {
            type: 'array',
            items: { type: 'string', minLength: 1, maxLength: 128 },
            maxItems: 256,
          },
          label: { type: 'string', maxLength: 256 },
        },
      },
      handler: async (args, ctx) => {
        try {
          const desktop = resolveDesktopController(ctx);
          if (!desktop) {
            return { ok: false, error: 'Desktop controller is unavailable on runtime container.' };
          }
          const artifacts = ctx.container?.artifacts as
            | {
                put?: (
                  data: Buffer,
                  mimeType: string,
                  details?: { sourceTool?: string; label?: string; requireValidPng?: boolean },
                ) => unknown;
              }
            | undefined;
          if (!artifacts || typeof artifacts.put !== 'function') {
            return { ok: false, error: 'ArtifactStore is unavailable on runtime container.' };
          }

          const windowId =
            typeof args.windowId === 'string' ? args.windowId.trim() : undefined;
          const argAllowed = parseOptionalStringArray(args.allowedWindowIds);
          const region = parseRegion(args.region);

          const auth = resolveAndAuthorizeSeat(ctx, ['display'], {
            ...(typeof args.displayId === 'string' ? { displayId: args.displayId } : {}),
            ...(typeof args.display === 'string' ? { display: args.display } : {}),
            ...(windowId !== undefined ? { windowId } : {}),
            ...(argAllowed !== undefined ? { argAllowedWindowIds: argAllowed } : {}),
          });
          if (!auth.ok) return { ok: false, error: auth.error };

          const capture = await desktop.captureScreenshot({
            ...(auth.seat.display !== undefined ? { display: auth.seat.display } : {}),
            ...(auth.seat.env !== undefined ? { env: auth.seat.env } : {}),
            ...(windowId !== undefined ? { windowId } : {}),
            ...(region !== undefined ? { region } : {}),
            ...(auth.seat.allowedWindowIds !== undefined
              ? { allowedWindowIds: auth.seat.allowedWindowIds }
              : {}),
            ...(ctx.control?.signal !== undefined ? { signal: ctx.control.signal } : {}),
          });

          const artifact = artifacts.put(capture.png, 'image/png', {
            requireValidPng: true,
            ...(typeof args.label === 'string' && args.label.trim()
              ? { label: args.label.trim() }
              : {}),
          });

          return {
            ok: true,
            data: {
              artifact,
              display: capture.display,
              ...(capture.windowId !== undefined ? { windowId: capture.windowId } : {}),
            },
            content: [
              {
                kind: 'image',
                mimeType: 'image/png',
                data: capture.png.toString('base64'),
              },
            ],
          };
        } catch (error) {
          return fail(error);
        }
      },
    }),

    defineTool({
      name: 'desktop_input',
      description:
        'Send bounded mouse or keyboard input to a permitted display using fixed-argv OS execution.',
      group: 'desktop',
      mutates: true,
      risk: 'HIGH',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          action: {
            type: 'string',
            enum: ['mouse_move', 'mouse_click', 'mouse_drag', 'mouse_scroll', 'key_type', 'key_press'],
          },
          type: {
            type: 'string',
            enum: ['mouse_move', 'mouse_click', 'mouse_drag', 'mouse_scroll', 'key_type', 'key_press'],
          },
          kind: {
            type: 'string',
            enum: ['mouse_move', 'mouse_click', 'mouse_drag', 'mouse_scroll', 'key_type', 'key_press'],
          },
          x: { type: 'integer', minimum: 0, maximum: 32768 },
          y: { type: 'integer', minimum: 0, maximum: 32768 },
          fromX: { type: 'integer', minimum: 0, maximum: 32768 },
          fromY: { type: 'integer', minimum: 0, maximum: 32768 },
          toX: { type: 'integer', minimum: 0, maximum: 32768 },
          toY: { type: 'integer', minimum: 0, maximum: 32768 },
          dx: { type: 'integer', minimum: -1000, maximum: 1000 },
          dy: { type: 'integer', minimum: -1000, maximum: 1000 },
          button: { type: 'string', enum: ['left', 'middle', 'right'] },
          double: { type: 'boolean' },
          text: { type: 'string', minLength: 1, maxLength: 2000 },
          combo: { type: 'string', pattern: SAFE_KEY_CHORD_PATTERN.source, minLength: 1, maxLength: 64 },
          displayId: { type: 'string', minLength: 1, maxLength: 128 },
          display: { type: 'string', minLength: 1, maxLength: 128 },
          windowId: { type: 'string', minLength: 1, maxLength: 128 },
        },
      },
      handler: async (args, ctx) => {
        try {
          const desktop = resolveDesktopController(ctx);
          if (!desktop) {
            return { ok: false, error: 'Desktop controller is unavailable on runtime container.' };
          }
          const windowId =
            typeof args.windowId === 'string' ? args.windowId.trim() : undefined;
          const auth = resolveAndAuthorizeSeat(ctx, ['desktop-input'], {
            ...(typeof args.displayId === 'string' ? { displayId: args.displayId } : {}),
            ...(typeof args.display === 'string' ? { display: args.display } : {}),
            ...(windowId !== undefined ? { windowId } : {}),
          });
          if (!auth.ok) return { ok: false, error: auth.error };

          if (
            windowId === undefined &&
            auth.seat.allowedWindowIds !== undefined &&
            auth.seat.allowedWindowIds.length > 0
          ) {
            return {
              ok: false,
              error:
                'Access denied: capability grant restricts desktop_input to allowedWindowIds; specify a permitted windowId.',
            };
          }

          if (windowId !== undefined) {
            await desktop.focusWindow(windowId, {
              ...(auth.seat.display !== undefined ? { display: auth.seat.display } : {}),
              ...(auth.seat.env !== undefined ? { env: auth.seat.env } : {}),
              ...(auth.seat.allowedWindowIds !== undefined
                ? { allowedWindowIds: auth.seat.allowedWindowIds }
                : {}),
              ...(ctx.control?.signal !== undefined ? { signal: ctx.control.signal } : {}),
            });
          }

          const inputAction = parseDesktopInputArgs(args);
          const result = await desktop.sendInput(inputAction, {
            ...(auth.seat.display !== undefined ? { display: auth.seat.display } : {}),
            ...(auth.seat.env !== undefined ? { env: auth.seat.env } : {}),
            ...(ctx.control?.signal !== undefined ? { signal: ctx.control.signal } : {}),
          });
          return { ok: true, data: result };
        } catch (error) {
          return fail(error);
        }
      },
    }),

    defineTool({
      name: 'desktop_clipboard',
      description:
        'Read or write the target display clipboard with mandatory secret redaction on read.',
      group: 'desktop',
      mutates: true,
      risk: 'HIGH',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          op: { type: 'string', enum: ['read', 'write'] },
          text: { type: 'string', maxLength: 1000000 },
          displayId: { type: 'string', minLength: 1, maxLength: 128 },
          display: { type: 'string', minLength: 1, maxLength: 128 },
        },
        required: ['op'],
      },
      handler: async (args, ctx) => {
        try {
          const desktop = resolveDesktopController(ctx);
          if (!desktop) {
            return { ok: false, error: 'Desktop controller is unavailable on runtime container.' };
          }
          const auth = resolveAndAuthorizeSeat(ctx, ['desktop-input'], {
            ...(typeof args.displayId === 'string' ? { displayId: args.displayId } : {}),
            ...(typeof args.display === 'string' ? { display: args.display } : {}),
          });
          if (!auth.ok) return { ok: false, error: auth.error };

          const op = String(args.op ?? '');
          if (op !== 'read' && op !== 'write') {
            return { ok: false, error: 'op must be "read" or "write".' };
          }
          if (op === 'write' && typeof args.text !== 'string') {
            return { ok: false, error: 'text string is required when op="write".' };
          }

          const redact = buildClipboardRedactor(ctx);
          const result = await desktop.clipboard(
            op === 'read' ? { op: 'read' } : { op: 'write', text: String(args.text) },
            {
              ...(auth.seat.display !== undefined ? { display: auth.seat.display } : {}),
              ...(auth.seat.env !== undefined ? { env: auth.seat.env } : {}),
              redact,
              ...(ctx.control?.signal !== undefined ? { signal: ctx.control.signal } : {}),
            },
          );
          return { ok: true, data: result };
        } catch (error) {
          return fail(error);
        }
      },
    }),

    defineTool({
      name: 'desktop_a11y_tree',
      description: 'Inspect the bounded accessibility UI tree of the target display or window.',
      group: 'desktop',
      mutates: false,
      risk: 'LOW',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          displayId: { type: 'string', minLength: 1, maxLength: 128 },
          display: { type: 'string', minLength: 1, maxLength: 128 },
          windowId: { type: 'string', minLength: 1, maxLength: 128 },
          maxDepth: { type: 'integer', minimum: 1, maximum: 12, default: 4 },
          allowedWindowIds: {
            type: 'array',
            items: { type: 'string', minLength: 1, maxLength: 128 },
            maxItems: 256,
          },
        },
      },
      handler: async (args, ctx) => {
        try {
          const desktop = resolveDesktopController(ctx);
          if (!desktop) {
            return { ok: false, error: 'Desktop controller is unavailable on runtime container.' };
          }
          const windowId =
            typeof args.windowId === 'string' ? args.windowId.trim() : undefined;
          const argAllowed = parseOptionalStringArray(args.allowedWindowIds);

          const auth = resolveAndAuthorizeSeat(ctx, ['display'], {
            ...(typeof args.displayId === 'string' ? { displayId: args.displayId } : {}),
            ...(typeof args.display === 'string' ? { display: args.display } : {}),
            ...(windowId !== undefined ? { windowId } : {}),
            ...(argAllowed !== undefined ? { argAllowedWindowIds: argAllowed } : {}),
          });
          if (!auth.ok) return { ok: false, error: auth.error };

          const tree = await desktop.inspectAccessibilityTree({
            ...(auth.seat.display !== undefined ? { display: auth.seat.display } : {}),
            ...(auth.seat.env !== undefined ? { env: auth.seat.env } : {}),
            ...(windowId !== undefined ? { windowId } : {}),
            ...(auth.seat.allowedWindowIds !== undefined
              ? { allowedWindowIds: auth.seat.allowedWindowIds }
              : {}),
            ...(typeof args.maxDepth === 'number' ? { maxDepth: args.maxDepth } : {}),
            ...(ctx.control?.signal !== undefined ? { signal: ctx.control.signal } : {}),
          });
          return { ok: true, data: tree };
        } catch (error) {
          return fail(error);
        }
      },
    }),
  ];
}
