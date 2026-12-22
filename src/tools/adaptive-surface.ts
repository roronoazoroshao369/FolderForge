/**
 * Adaptive tool surface (the webcodex `adaptive_runtime` pattern, applied to
 * FolderForge's native registry).
 *
 * Under `--tools-preset adaptive`, `tools/list` advertises only a small,
 * high-frequency typed coding core (file read/write/edit, search, shell +
 * process lifecycle, git basics, test/lint/build) plus two meta tools:
 *
 *  - `call_runtime_tool` — the gateway to every other registered agent tool.
 *    Its `classifyCall` delegates to the TARGET tool's own classification
 *    (including dynamic re-classification such as shell_exec's minimum HIGH),
 *    so the single governance pipeline — OAuth scope gate, workspace capsule,
 *    policy evaluate, approval, audit — is keyed exactly as a
 *    direct call to that target. The handler then invokes the target's
 *    handler with the same context: one pipeline, no nested dispatch, no
 *    bypass. Unknown names, admin-only tools, and the gateway pair itself
 *    are refused.
 *
 *  - `tool_manifest` — describes one tool: description, input schema,
 *    annotations, group, risk/mutates, output-schema presence, and routing
 *    (`availability`: `direct` when listed, `gateway` when reachable only via
 *    `call_runtime_tool`, `unavailable` otherwise).
 */

import type { ToolDefinition, ToolResult } from '../core/types.js';
import { defineTool, type ToolRegistry } from './registry.js';

export const ADAPTIVE_PRESET = 'adaptive';

export const GATEWAY_CALL_TOOL = 'call_runtime_tool';
export const GATEWAY_MANIFEST_TOOL = 'tool_manifest';

// Bound response amplification for large descriptions, not the number of
// tools in the catalog or request. Every remaining name has a continuation.
const MANIFEST_PAGE_BYTES = 256 * 1024;

/**
 * High-frequency coding core advertised directly on the adaptive surface.
 * Everything else registered remains reachable through the gateway.
 */
export const ADAPTIVE_CORE_TOOLS: readonly string[] = [
  // Workspace recovery/diagnosis (kept so a client can always self-check).
  'workspace_status',
  'workspace_health',
  'workspace_activate',
  // Files.
  'file_read',
  'file_read_many',
  'file_write',
  'file_edit_block',
  'list_directory',
  // Search.
  'search_text',
  'search_files',
  'mcp_tool_search',
  // Shell + managed processes.
  'shell_exec',
  'process_start',
  'process_read',
  'process_tail',
  'process_stop',
  'process_list',
  // Git basics.
  'git_status',
  'git_diff',
  'git_log',
  'git_add',
  'git_commit',
  'git_branch',
  'git_checkout',
  // Verification loop.
  'run_test',
  'run_lint',
  'run_typecheck',
  'run_build',
];

/** The complete adaptive surface: typed core + the gateway pair. */
export const ADAPTIVE_SURFACE_TOOLS: readonly string[] = [
  ...ADAPTIVE_CORE_TOOLS,
  GATEWAY_CALL_TOOL,
  GATEWAY_MANIFEST_TOOL,
];

export type ToolAvailability = 'direct' | 'gateway' | 'unavailable';

/** Resolve how one tool is reachable from the current surface. */
export function toolAvailability(
  registry: ToolRegistry,
  name: string,
  activeNames?: ReadonlySet<string>,
): ToolAvailability {
  const tool = registry.get(name);
  if (!tool || tool.audience !== 'agent') return 'unavailable';
  const visible = activeNames ?? new Set(registry.listAgentActive().map(entry => entry.name));
  if (visible.has(name)) return 'direct';
  return visible.has(GATEWAY_CALL_TOOL) && acceptableTarget(registry, name) ? 'gateway' : 'unavailable';
}

/** Arguments object passed through to the gateway target. */
function targetArguments(args: Record<string, unknown>): Record<string, unknown> {
  const value = args.arguments;
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/**
 * A gateway target must be a registered, agent-facing tool — never the gateway
 * pair itself (recursion) and never an admin-only tool.
 */
function acceptableTarget(registry: ToolRegistry, name: string): ToolDefinition | undefined {
  if (!name || name === GATEWAY_CALL_TOOL || name === GATEWAY_MANIFEST_TOOL) return undefined;
  const tool = registry.get(name);
  if (!tool || tool.audience !== 'agent') return undefined;
  return tool;
}

/** Build the `call_runtime_tool` + `tool_manifest` pair bound to a registry. */
export function buildGatewayTools(registry: ToolRegistry): ToolDefinition[] {
  const callTool = defineTool({
    name: GATEWAY_CALL_TOOL,
    description:
      'Gateway to FolderForge tools not listed directly on the adaptive surface. ' +
      `Call ${GATEWAY_MANIFEST_TOOL} with a tool name first to read its exact input ` +
      'schema, annotations, and routing. The call is governed exactly like a direct ' +
      'call: it is re-classified to the target tool before policy/approval/audit, ' +
      'so there is no governance bypass. Unknown, admin-only, and gateway-tool ' +
      'targets are refused.',
    inputSchema: {
      type: 'object',
      properties: {
        name: {
          type: 'string',
          description: `Target tool name (inspect it first with ${GATEWAY_MANIFEST_TOOL}).`,
        },
        arguments: {
          type: 'object',
          description: "Arguments for the target tool, matching its inputSchema. Defaults to {}.",
        },
      },
      required: ['name'],
      additionalProperties: false,
    },
    group: 'gateway',
    // Static envelope is read-only so scope-filtered listings keep the gateway
    // visible to read-only OAuth principals (every CONCRETE call is still
    // re-classified to the target's real contract by classifyCall below — the
    // call path remains the authoritative gate). Same dispatcher pattern as
    // `<adapter>__call_tool`.
    mutates: false,
    risk: 'MEDIUM',
    classifyCall: (args) => {
      const name = typeof args.name === 'string' ? args.name : '';
      const target = acceptableTarget(registry, name);
      if (!target) {
        // Refusal happens in the handler with a precise message; keep the
        // conservative envelope for the policy pass.
        return { name: GATEWAY_CALL_TOOL, risk: 'MEDIUM', mutates: true, governanceArgs: {} };
      }
      const targetArgs = targetArguments(args);
      // Delegate to the target's own classification (including dynamic ones
      // such as shell_exec's per-command minimum HIGH), so policy, OAuth scope
      // checks, capsules, and audit are keyed exactly as a direct
      // call to that target.
      return (
        registry.classifyCall(target.name, targetArgs) ?? {
          name: target.name,
          group: target.group,
          risk: target.risk,
          mutates: target.mutates,
          governanceArgs: targetArgs,
        }
      );
    },
    handler: async (args, ctx): Promise<ToolResult> => {
      const name = typeof args.name === 'string' ? args.name : '';
      const target = acceptableTarget(registry, name);
      if (!target) {
        return {
          ok: false,
          error:
            `${GATEWAY_CALL_TOOL}: unknown, admin-only, or gateway tool: ` +
            `${name || '(missing "name")'}. Use ${GATEWAY_MANIFEST_TOOL} to inspect callable tools.`,
        };
      }
      // Governance already ran once with the target's own classification (see
      // classifyCall above); invoke the target handler with the same context.
      return target.handler(targetArguments(args), ctx);
    },
  });

  const manifestTool = defineTool({
    name: GATEWAY_MANIFEST_TOOL,
    description:
      'Describe one FolderForge tool: description, input schema, annotations, ' +
      'group, risk/mutates, output-schema presence, and current routing ' +
      "(`availability`: 'direct' when listed, 'gateway' when callable only via " +
      `${GATEWAY_CALL_TOOL}, 'unavailable' otherwise). Describes invocation ` +
      'routing, not authorization. Accepts "names" (array) to describe several ' +
      'tools in one call; if metadata is large, pass the same names with the ' +
      'returned nextOffset to continue until nextOffset is null.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Tool name to describe.' },
        names: {
          type: 'array',
          items: { type: 'string' },
          description: 'Batch mode: describe the requested tools with explicit continuation if needed.',
        },
        offset: {
          type: 'integer',
          minimum: 0,
          description: 'Batch continuation offset from the previous response (default 0).',
        },
      },
      required: [],
      additionalProperties: false,
    },
    outputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string' },
        availability: { type: 'string', enum: ['direct', 'gateway', 'unavailable'] },
        manifests: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              name: { type: 'string' },
              availability: { type: 'string', enum: ['direct', 'gateway', 'unavailable'] },
            },
            required: ['name', 'availability'],
          },
        },
        total: { type: 'integer', minimum: 0 },
        offset: { type: 'integer', minimum: 0 },
        nextOffset: { type: ['integer', 'null'], minimum: 0 },
        truncated: { type: 'boolean' },
      },
      anyOf: [
        { required: ['name', 'availability'] },
        { required: ['manifests', 'total', 'offset', 'nextOffset', 'truncated'] },
      ],
    },
    group: 'gateway',
    mutates: false,
    risk: 'LOW',
    handler: async (args): Promise<ToolResult> => {
      const activeNames = new Set(registry.listAgentActive().map(tool => tool.name));
      const describeOne = (raw: unknown) => {
        const name = typeof raw === 'string' ? raw.trim() : '';
        const availability = name ? toolAvailability(registry, name, activeNames) : 'unavailable';
        const tool = name ? registry.get(name) : undefined;
        if (!tool || availability === 'unavailable') {
          return { name, availability: 'unavailable' as ToolAvailability };
        }
        return {
          name: tool.name,
          description: tool.description,
          inputSchema: tool.inputSchema,
          annotations: tool.annotations,
          group: tool.group,
          risk: tool.risk,
          mutates: tool.mutates,
          availability,
          ...(availability === 'gateway' ? { gatewayTool: GATEWAY_CALL_TOOL } : {}),
          hasOutputSchema: tool.outputSchema !== undefined,
        };
      };
      if (Array.isArray(args.names)) {
        const requestedOffset = args.offset ?? 0;
        if (typeof requestedOffset !== 'number' || !Number.isSafeInteger(requestedOffset) || requestedOffset < 0) {
          return { ok: false, error: 'tool_manifest: "offset" must be a non-negative integer.' };
        }
        const total = args.names.length;
        const offset = Math.min(requestedOffset, total);
        const manifests: ReturnType<typeof describeOne>[] = [];
        let bytes = 0;
        let end = offset;
        for (; end < total; end++) {
          const manifest = describeOne(args.names[end]);
          const addedBytes = Buffer.byteLength(JSON.stringify(manifest)) + 1;
          // Keep at least one item even if its schema alone exceeds the page
          // size: the existing single-name lookup returns that same schema.
          if (manifests.length > 0 && bytes + addedBytes > MANIFEST_PAGE_BYTES) break;
          manifests.push(manifest);
          bytes += addedBytes;
        }
        return {
          ok: true,
          data: {
            manifests,
            total,
            offset,
            nextOffset: end < total ? end : null,
            truncated: end < total,
          },
        };
      }
      const name = typeof args.name === 'string' ? args.name.trim() : '';
      if (!name) {
        return { ok: false, error: `${GATEWAY_MANIFEST_TOOL}: "name" or "names" is required.` };
      }
      return { ok: true, data: describeOne(name) };
    },
  });

  return [callTool, manifestTool];
}
