import type {
  RiskLevel,
  ToolAudience,
  ToolContext,
  ToolDefinition,
  ToolPrincipal,
  ToolResult,
} from '../core/types.js';
import {
  BROKERED_CAPABILITIES,
  DEFAULT_CAPABILITY_TTL_MS,
  MAX_CAPABILITY_TTL_MS,
  MIN_CAPABILITY_TTL_MS,
  ScopedCapabilityBroker,
  type BrokeredCapability,
  type CapabilityConstraints,
} from '../operator/capability-broker.js';
import { defineTool } from './registry.js';
import type { FrozenTool } from './schema-lock.js';

export interface BrokerToolContract extends FrozenTool {
  readonly group: 'security';
  readonly audience: ToolAudience;
}

export const BROKER_TOOL_METADATA: readonly BrokerToolContract[] = [
  {
    name: 'capability_grant_create',
    mutates: true,
    risk: 'HIGH',
    group: 'security',
    audience: 'admin',
  },
  {
    name: 'capability_grant_list',
    mutates: false,
    risk: 'LOW',
    group: 'security',
    audience: 'agent',
  },
  {
    name: 'capability_grant_check',
    mutates: false,
    risk: 'LOW',
    group: 'security',
    audience: 'agent',
  },
  {
    name: 'capability_grant_revoke',
    mutates: true,
    risk: 'HIGH',
    group: 'security',
    audience: 'admin',
  },
] as const;

export const BROKER_FROZEN_TOOLS: readonly FrozenTool[] = BROKER_TOOL_METADATA.map(
  ({ name, mutates, risk }) => ({ name, mutates, risk }),
);

export const BROKER_TOOL_RISK: Readonly<Record<string, RiskLevel>> = Object.freeze(
  Object.fromEntries(BROKER_TOOL_METADATA.map((item) => [item.name, item.risk])),
);

const fallbackBrokers = new WeakMap<object, ScopedCapabilityBroker>();

function fail(error: unknown): ToolResult {
  return {
    ok: false,
    error: error instanceof Error ? error.message : String(error),
  };
}

function resolveRawPrincipal(ctx: ToolContext): ToolPrincipal | undefined {
  const directPrincipal = (ctx as ToolContext & { principal?: ToolPrincipal }).principal;
  return ctx.control?.principal ?? directPrincipal;
}

function resolveBroker(ctx: ToolContext): ScopedCapabilityBroker | null {
  const container = ctx.container as Record<string, unknown> | undefined;
  if (container && typeof container === 'object') {
    if (container.capabilityBroker instanceof ScopedCapabilityBroker) {
      return container.capabilityBroker;
    }
    if (
      container.capabilityBroker &&
      typeof (container.capabilityBroker as ScopedCapabilityBroker).grant === 'function'
    ) {
      return container.capabilityBroker as ScopedCapabilityBroker;
    }
    if (typeof ctx.projectRoot === 'string' && ctx.projectRoot.trim()) {
      let fallback = fallbackBrokers.get(container);
      if (!fallback) {
        fallback = new ScopedCapabilityBroker(ctx.projectRoot);
        fallbackBrokers.set(container, fallback);
      }
      return fallback;
    }
  }
  if (typeof ctx.projectRoot === 'string' && ctx.projectRoot.trim()) {
    return new ScopedCapabilityBroker(ctx.projectRoot);
  }
  return null;
}

function parseConstraints(raw: unknown): CapabilityConstraints | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const displayIds = Array.isArray(obj.displayIds)
    ? obj.displayIds.map((item) => String(item))
    : undefined;
  const allowedWindowIds = Array.isArray(obj.allowedWindowIds)
    ? obj.allowedWindowIds.map((item) => String(item))
    : undefined;
  const maxConcurrency =
    typeof obj.maxConcurrency === 'number' ? obj.maxConcurrency : undefined;
  if (
    displayIds === undefined &&
    allowedWindowIds === undefined &&
    maxConcurrency === undefined
  ) {
    return undefined;
  }
  return {
    ...(displayIds !== undefined ? { displayIds } : {}),
    ...(allowedWindowIds !== undefined ? { allowedWindowIds } : {}),
    ...(maxConcurrency !== undefined ? { maxConcurrency } : {}),
  };
}

export function brokerTools(): ToolDefinition[] {
  return [
    defineTool({
      name: 'capability_grant_create',
      description:
        'Admin plane only: create a time-bounded, revocable host capability grant for a principal or wildcard ("*").',
      group: 'security',
      audience: 'admin',
      mutates: true,
      risk: 'HIGH',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          principalId: { type: 'string', minLength: 1, maxLength: 256 },
          capabilities: {
            type: 'array',
            minItems: 1,
            maxItems: 16,
            items: { type: 'string', enum: [...BROKERED_CAPABILITIES] },
          },
          ttlMs: {
            type: 'integer',
            minimum: MIN_CAPABILITY_TTL_MS,
            maximum: MAX_CAPABILITY_TTL_MS,
            default: DEFAULT_CAPABILITY_TTL_MS,
          },
          constraints: {
            type: 'object',
            additionalProperties: false,
            properties: {
              displayIds: {
                type: 'array',
                maxItems: 64,
                items: { type: 'string', minLength: 1, maxLength: 128 },
              },
              allowedWindowIds: {
                type: 'array',
                maxItems: 256,
                items: { type: 'string', minLength: 1, maxLength: 128 },
              },
              maxConcurrency: { type: 'integer', minimum: 1, maximum: 64 },
            },
          },
          reason: { type: 'string', maxLength: 1024 },
        },
        required: ['principalId', 'capabilities'],
      },
      handler: async (args, ctx) => {
        try {
          const caller = resolveRawPrincipal(ctx);
          if (caller !== undefined && caller.role !== 'admin') {
            return { ok: false, error: 'Admin-only tool: capability_grant_create' };
          }
          const broker = resolveBroker(ctx);
          if (!broker) {
            return { ok: false, error: 'ScopedCapabilityBroker is unavailable on runtime container.' };
          }
          const capabilities = Array.isArray(args.capabilities)
            ? (args.capabilities.map((item) => String(item)) as BrokeredCapability[])
            : [];
          const constraints = parseConstraints(args.constraints);
          const grant = broker.grant({
            principalId: String(args.principalId ?? ''),
            capabilities,
            ...(typeof args.ttlMs === 'number' ? { ttlMs: args.ttlMs } : {}),
            ...(constraints !== undefined ? { constraints } : {}),
            ...(typeof args.reason === 'string' ? { reason: args.reason } : {}),
          });
          return { ok: true, data: { grant } };
        } catch (error) {
          return fail(error);
        }
      },
    }),

    defineTool({
      name: 'capability_grant_list',
      description: 'List active (or optionally expired/revoked) scoped host capability grants.',
      group: 'security',
      mutates: false,
      risk: 'LOW',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          principalId: { type: 'string', minLength: 1, maxLength: 256 },
          includeExpired: { type: 'boolean', default: false },
        },
      },
      handler: async (args, ctx) => {
        try {
          const broker = resolveBroker(ctx);
          if (!broker) {
            return { ok: false, error: 'ScopedCapabilityBroker is unavailable on runtime container.' };
          }
          const caller = resolveRawPrincipal(ctx);
          const effectivePrincipalFilter =
            caller === undefined || caller.role === 'admin'
              ? typeof args.principalId === 'string'
                ? args.principalId
                : undefined
              : caller.id;
          const grants = broker.list({
            ...(effectivePrincipalFilter !== undefined
              ? { principalId: effectivePrincipalFilter }
              : {}),
            ...(typeof args.includeExpired === 'boolean'
              ? { includeExpired: args.includeExpired }
              : {}),
          });
          return { ok: true, data: { grants } };
        } catch (error) {
          return fail(error);
        }
      },
    }),

    defineTool({
      name: 'capability_grant_check',
      description:
        'Check whether a principal currently holds an active grant for a brokered host capability and optional display/window target.',
      group: 'security',
      mutates: false,
      risk: 'LOW',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          principalId: { type: 'string', minLength: 1, maxLength: 256 },
          capability: { type: 'string', enum: [...BROKERED_CAPABILITIES] },
          displayId: { type: 'string', minLength: 1, maxLength: 128 },
          windowId: { type: 'string', minLength: 1, maxLength: 128 },
        },
        required: ['capability'],
      },
      handler: async (args, ctx) => {
        try {
          const broker = resolveBroker(ctx);
          if (!broker) {
            return { ok: false, error: 'ScopedCapabilityBroker is unavailable on runtime container.' };
          }
          const caller = resolveRawPrincipal(ctx);
          const targetPrincipalId =
            caller === undefined || caller.role === 'admin'
              ? String(args.principalId ?? caller?.id ?? 'agent:unknown')
              : caller.id;
          const decision = broker.check({
            principalId: targetPrincipalId,
            capability: String(args.capability ?? '') as BrokeredCapability,
            ...(typeof args.displayId === 'string' ? { displayId: args.displayId } : {}),
            ...(typeof args.windowId === 'string' ? { windowId: args.windowId } : {}),
          });
          return { ok: true, data: decision };
        } catch (error) {
          return fail(error);
        }
      },
    }),

    defineTool({
      name: 'capability_grant_revoke',
      description: 'Admin plane only: immediately revoke a scoped host capability grant by id.',
      group: 'security',
      audience: 'admin',
      mutates: true,
      risk: 'HIGH',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          grantId: { type: 'string', minLength: 1, maxLength: 128 },
          reason: { type: 'string', maxLength: 1024 },
        },
        required: ['grantId'],
      },
      handler: async (args, ctx) => {
        try {
          const caller = resolveRawPrincipal(ctx);
          if (caller !== undefined && caller.role !== 'admin') {
            return { ok: false, error: 'Admin-only tool: capability_grant_revoke' };
          }
          const broker = resolveBroker(ctx);
          if (!broker) {
            return { ok: false, error: 'ScopedCapabilityBroker is unavailable on runtime container.' };
          }
          const grantId = String(args.grantId ?? '').trim();
          if (!grantId) return { ok: false, error: 'grantId is required.' };
          const revoked = broker.revoke(
            grantId,
            typeof args.reason === 'string' ? args.reason : undefined,
          );
          if (!revoked) {
            return { ok: false, error: `Capability grant not found: "${grantId}".` };
          }
          return { ok: true, data: { grant: revoked } };
        } catch (error) {
          return fail(error);
        }
      },
    }),
  ];
}
