import { existsSync, statSync } from 'node:fs';
import {
  isPackageLocalPlaywright,
  PACKAGE_LOCAL_PLAYWRIGHT_COMMAND,
  resolvePlaywrightMcpRuntime,
} from '../adapters/child-mcp/resolve.js';
import { defineTool } from './registry.js';
import type { AdapterDef, ToolDefinition } from '../core/types.js';
import { detectCommands } from '../workspace/project-detector.js';
import { onboardProject } from '../workspace/onboarding.js';
import { TASK_PRESETS } from './task-presets.js';

/** File presence only: this does not launch a browser or prove that it can start. */
function bundledChromiumFile(def: AdapterDef | null): 'present' | 'missing' | 'unknown' {
  if (!def || !isPackageLocalPlaywright('playwright', def)) return 'unknown';
  // The legacy generated command already has an argument allowlist in isPackageLocalPlaywright.
  if (
    (def.command === PACKAGE_LOCAL_PLAYWRIGHT_COMMAND && def.args.some((arg) => arg !== '--isolated')) ||
    (def.sandbox && def.sandbox.mode !== 'process') ||
    def.cwd || def.inheritEnv === false || Object.keys(def.env ?? {}).length > 0 ||
    Object.keys(process.env).some((key) => /^PLAYWRIGHT_MCP_/i.test(key))
  ) {
    return 'unknown';
  }
  try {
    const { chromiumExecutablePath } = resolvePlaywrightMcpRuntime();
    return statSync(chromiumExecutablePath, { throwIfNoEntry: false })?.isFile() ? 'present' : 'missing';
  } catch {
    return 'unknown';
  }
}

export function workspaceTools(): ToolDefinition[] {
  return [
    defineTool({
      name: 'workspace_activate',
      description: 'Activate a local project as the active workspace.',
      group: 'workspace',
      mutates: true,
      inputSchema: {
        type: 'object',
        properties: { path: { type: 'string', description: 'Absolute path to the project folder.' } },
        required: ['path'],
      },
      handler: async (args, ctx) => {
        const info = ctx.container.workspace.activate(String(args.path));
        ctx.container.workspaceStartupError = null;
        ctx.container.audit.record({ type: 'workspace_activate', summary: info.projectRoot });
        return { ok: true, data: info };
      },
    }),

    defineTool({
      name: 'workspace_list',
      description: 'List all activated workspaces and which one is current.',
      group: 'workspace',
      mutates: false,
      inputSchema: { type: 'object', properties: {} },
      handler: async (_args, ctx) => ({
        ok: true,
        data: { workspaces: ctx.container.workspace.list() },
      }),
    }),

    defineTool({
      name: 'workspace_switch',
      description:
        'Switch the current workspace to another already-activated project. ' +
        'Path-less tool calls then operate on this workspace.',
      group: 'workspace',
      mutates: true,
      inputSchema: {
        type: 'object',
        properties: { path: { type: 'string', description: 'Absolute path of an activated project.' } },
        required: ['path'],
      },
      handler: async (args, ctx) => {
        try {
          const info = ctx.container.workspace.setCurrent(String(args.path));
          ctx.container.workspaceStartupError = null;
          ctx.container.audit.record({ type: 'workspace_activate', summary: `switch ${info.projectRoot}` });
          return { ok: true, data: info };
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : String(err) };
        }
      },
    }),

    defineTool({
      name: 'workspace_deactivate',
      description: 'Deactivate a workspace. If it was current, the most recent remaining one becomes current.',
      group: 'workspace',
      mutates: true,
      inputSchema: {
        type: 'object',
        properties: { path: { type: 'string', description: 'Absolute path of the project to deactivate.' } },
        required: ['path'],
      },
      handler: async (args, ctx) => {
        const removed = ctx.container.workspace.deactivate(String(args.path));
        return removed
          ? { ok: true, data: { deactivated: String(args.path), workspaces: ctx.container.workspace.list() } }
          : { ok: false, error: `Workspace was not active: ${String(args.path)}` };
      },
    }),

    defineTool({
      name: 'workspace_status',
      description: 'Return the active workspace, policy mode, allowed directories, and enabled adapters.',
      group: 'workspace',
      mutates: false,
      inputSchema: { type: 'object', properties: {} },
      handler: async (_args, ctx) => {
        const active = ctx.container.workspace.getActive();
        return {
          ok: true,
          data: {
            active: Boolean(active),
            project: active,
            startupError: ctx.container.workspaceStartupError,
            mode: ctx.container.policy.getMode(),
            allowedDirectories: ctx.config.workspace.allowedDirectories,
            adapters: ctx.container.adapters.status(),
          },
        };
      },
    }),

    defineTool({
      name: 'workspace_onboard',
      description:
        'Scan the project and generate missing memory files (overview, commands, conventions, testing) without overwriting existing memories.',
      group: 'workspace',
      mutates: true,
      inputSchema: { type: 'object', properties: {} },
      handler: async (_args, ctx) => {
        const root = ctx.container.workspace.requireActive().projectRoot;
        const memory = ctx.container.workspace.getMemory();
        const result = onboardProject(root, memory);
        return { ok: true, data: result };
      },
    }),

    defineTool({
      name: 'workspace_health',
      description:
        'Report folder, package manager, adapter, command and policy health. ' +
        'gitRepo records whether a .git file or directory was detected at first activation of the current workspace session. ' +
        'It is false with no active workspace and is not a live Git check.',
      group: 'workspace',
      mutates: false,
      inputSchema: { type: 'object', properties: {} },
      handler: async (_args, ctx) => {
        const active = ctx.container.workspace.getActive();
        const root = active?.projectRoot ?? ctx.projectRoot;
        const cmds = active ? detectCommands(root) : { packageManager: null, scripts: {} };
        const serena = await ctx.container.adapters.health('serena').catch(() => ({ enabled: false, ready: false }));
        const playwright = await ctx.container.adapters
          .health('playwright')
          .catch(() => ({ enabled: false, ready: false }));
        return {
          ok: true,
          data: {
            folderExists: existsSync(root),
            gitRepo: active?.git ?? false,
            packageManager: cmds.packageManager,
            commandsDetected: Object.keys(cmds.scripts),
            adapters: {
              serena,
              playwright: playwright.enabled
                ? {
                    ...playwright,
                    bundledChromiumFile: bundledChromiumFile(ctx.container.adapters.definition('playwright')),
                  }
                : playwright,
            },
            policyLoaded: true,
            mode: ctx.container.policy.getMode(),
          },
        };
      },
    }),

    defineTool({
      name: 'workspace_route',
      description:
        'Switch the visible tool set to a task preset (explore, run_ui, implement, fix_tests, adaptive) ' +
        'or pass reset=true / preset="all" to expose every tool again.',
      group: 'workspace',
      mutates: false,
      inputSchema: {
        type: 'object',
        properties: {
          preset: {
            type: 'string',
            description: 'Preset name: explore | run_ui | implement | fix_tests | adaptive | all',
            enum: [...Object.keys(TASK_PRESETS), 'all'],
          },
          reset: { type: 'boolean', description: 'Expose every tool again (same as preset=all).' },
        },
      },
      handler: async (args, ctx) => {
        const registry = ctx.container.registry;
        if (!registry) {
          return { ok: false, error: 'Tool registry is not available for routing.' };
        }

        const presets = Object.keys(TASK_PRESETS);
        const reset = args.reset === true || args.preset === 'all';

        if (reset) {
          registry.setActive(null);
          ctx.container.audit.record({ type: 'workspace_route', summary: 'all' });
          return {
            ok: true,
            data: { preset: 'all', active: registry.listAgentActive().map((t: ToolDefinition) => t.name) },
          };
        }

        const preset = args.preset === undefined ? undefined : String(args.preset);
        if (!preset) {
          return {
            ok: true,
            data: { presets, hint: 'Pass preset=<name> to focus the tool set, or reset=true to show all.' },
          };
        }
        if (!presets.includes(preset)) {
          return { ok: false, error: `Unknown preset "${preset}". Available: ${presets.join(', ')}, all.` };
        }

        registry.setActive(TASK_PRESETS[preset]);
        ctx.container.audit.record({ type: 'workspace_route', summary: preset });
        return {
          ok: true,
          data: { preset, active: registry.listAgentActive().map((t: ToolDefinition) => t.name) },
        };
      },
    }),
  ];
}
