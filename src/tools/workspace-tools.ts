import { existsSync, statSync } from 'node:fs';
import {
  isPackageLocalPlaywright,
  PACKAGE_LOCAL_PLAYWRIGHT_COMMAND,
  resolvePlaywrightMcpRuntime,
} from '../adapters/child-mcp/resolve.js';
import { bm25Rank } from '../adapters/child-mcp/rank.js';
import { defineTool } from './registry.js';
import type { AdapterDef, ToolDefinition } from '../core/types.js';
import { detectCommands } from '../workspace/project-detector.js';
import { onboardProject } from '../workspace/onboarding.js';
import { GATEWAY_CALL_TOOL, GATEWAY_MANIFEST_TOOL } from './adaptive-surface.js';
import { TASK_PRESETS } from './task-presets.js';

const BILINGUAL_QUERY_SYNONYMS: ReadonlyArray< readonly [RegExp, string] > = [
  [/\b(âm thanh|tiếng động|hiệu ứng âm thanh|tiếng nổ|tiếng súng|nhạc|sfx|audio|sound|wav)\b/iu, 'sfx synthesize audio sound wav game_audio'],
  [/\b(ảnh ghép|đóng gói ảnh|hoạt ảnh 2d|sprite|atlas|spritesheet|pixel\s*art)\b/iu, 'sprite atlas pack png spritesheet creative'],
  [/\b(vật liệu|bản đồ bề mặt|ánh sáng 2d|pbr|normal\s*map|roughness|ambient\s*occlusion|height\s*map)\b/iu, 'pbr map normal roughness cavity height material'],
  [/\b(màn chơi|bản đồ gạch|hầm ngục|level|tilemap|dungeon|ldtk|tiled)\b/iu, 'ldtk level edit tilemap dungeon game_tilemap'],
  [/\b(mô hình 3d|tối ưu mesh|đa giác|glb|gltf|blender|3d|mesh|vram|polycount)\b/iu, 'asset gltf optimize blender scene render export 3d mesh'],
  [/\b(tài nguyên miễn phí|kho asset|tải model|cc0|poly\s*haven|ambientcg|kenney|hdri|texture)\b/iu, 'cc0 asset fetch polyhaven ambientcg kenney download'],
  [/\b(cân bằng game|sát thương|kinh tế game|mô phỏng|monte\s*carlo|ttk|dps|balance|economy|combat)\b/iu, 'game balance sim combat ttk economy monte carlo'],
  [/\b(hội thoại|cốt truyện|nhánh truyện|kiểm tra thoại|dialogue|narrative|ink|yarn|localization)\b/iu, 'narrative audit dialogue ink yarn dead end localization'],
  [/\b(tên miền|cổng công khai|mở port|cloudflare|tunnel|public\s*url)\b/iu, 'tunnel start status list cloudflare'],
  [/\b(godot|scene|gdscript|node2d|node3d)\b/iu, 'game godot scene node script project'],
  [/\b(nhận diện chữ|đọc chữ màn hình|tọa độ nút|ocr|bounding\s*box|ui\s*grounding)\b/iu, 'vision ocr screenshot text bounding box click'],
  [/\b(tìm kiếm web|tra google|đọc trang web|tải bài viết|web\s*search|fetch\s*markdown|internet)\b/iu, 'web search fetch clean markdown url'],
  [/\b(đọc pdf|tài liệu pdf|excel|bảng tính|xlsx|word|docx|văn phòng|office)\b/iu, 'pdf read deep office workbook pro xlsx docx convert'],
  [/\b(giọng nói|đọc thành tiếng|phát loa|tts|text\s*to\s*speech|speak|voice)\b/iu, 'tts speak voice audio wav'],
  [/\b(thu âm|ghi âm|nghe micro|chuyển giọng nói thành chữ|nhận diện giọng nói|stt|whisper|transcribe|microphone)\b/iu, 'audio listen record stt transcribe whisper speech'],
  [/\b(thông báo|báo hiệu|hẹn giờ|chạy định kỳ|canh thư mục|cron|schedule|watcher|notify|toast)\b/iu, 'os notify autonomy schedule timer watch'],
  [/\b(trí nhớ dài hạn|tìm kiếm ký ức|ghi nhớ xuyên dự án|semantic\s*memory|brain|fts5|recall)\b/iu, 'memory semantic search remember brain recall'],
  [/\b(nén file|giải nén|đóng gói|tệp nén|chia mảnh|zip|tar\.gz|tgz|archive|bundle|unpack|extract|chunk)\b/iu, 'archive bundle zip targz pack unpack chunk base64'],
  [/\b(bấm nút|click chữ|điều khiển giao diện|nhập chữ vào ô|tìm nút trên màn hình|ui\s*action|ground\s*and\s*act|dpi\s*click)\b/iu, 'desktop ground and act click target type accessibility ocr dpi'],
  [/\b(photoshop|psd|psb|gimp|xcf|tách\s*layer|xuất\s*layer|đồ\s*họa\s*2d|chỉnh\s*sửa\s*ảnh|layer\s*mask|blend\s*mode)\b/iu, 'psd gimp layer inspect raster extract flatten 8bps xcf'],
  [/\b(shader|gdshader|glsl|wgsl|hlsl|hiệu\s*ứng\s*chiêu\s*thức|kỹ\s*xảo|cháy\s*nổ|tia\s*sét|chém\s*kiếm|vfx|flipbook|particle)\b/iu, 'shader and vfx author analyze template flipbook spritesheet'],
  [/\b(aseprite|ase|vox|magicavoxel|voxel|power\s*of\s*two|pot|kiểm\s*tra\s*asset|kiểm\s*tra\s*vram|tách\s*frame|tối\s*ưu\s*texture|srgb)\b/iu, 'universal asset linter and aseprite vox magicavoxel pot vram normal map'],
];

function expandBilingualToolQuery(rawQuery: string): string {
  let expanded = rawQuery.trim();
  for (const [pattern, terms] of BILINGUAL_QUERY_SYNONYMS) {
    if (pattern.test(rawQuery)) {
      expanded += ` ${terms}`;
    }
  }
  return expanded;
}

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
        'Switch the visible tool set to a task preset (explore, run_ui, implement, fix_tests, adaptive, game-3d, game-2d-pixel, unity-pro, audio-vfx) ' +
        'or pass reset=true / preset="all" to expose every tool again.',
      group: 'workspace',
      mutates: false,
      inputSchema: {
        type: 'object',
        properties: {
          preset: {
            type: 'string',
            description:
              'Preset name: explore | run_ui | implement | fix_tests | adaptive | game-3d | game-2d-pixel | unity-pro | audio-vfx | all',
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

        registry.setActive(TASK_PRESETS[preset] ?? null);
        ctx.container.audit.record({ type: 'workspace_route', summary: preset });
        return {
          ok: true,
          data: { preset, active: registry.listAgentActive().map((t: ToolDefinition) => t.name) },
        };
      },
    }),

    defineTool({
      name: 'mcp_tool_search',
      description:
        'Bilingual (Vietnamese & English) BM25 semantic search across all registered FolderForge tools ' +
        '(including 2D/3D creative, game, audio/SFX, Godot, Blender, and child MCP facade tools). ' +
        'Returns top matching tools with availability (`direct` or `gateway` via `call_runtime_tool`) ' +
        'and compact argument summaries so AI clients stay well within Gemini/Web MCP tool limits.',
      group: 'workspace',
      mutates: false,
      risk: 'LOW',
      inputSchema: {
        type: 'object',
        properties: {
          query: {
            type: 'string',
            description:
              'Natural-language or keyword query in English or Vietnamese (e.g. "đóng gói sprite atlas", "tạo âm thanh nổ", "optimize glb mesh").',
          },
          group: {
            type: 'string',
            description: 'Optional tool group filter (e.g. "creative", "game", "file", "tunnel").',
          },
          limit: {
            type: 'integer',
            minimum: 1,
            maximum: 50,
            description: 'Maximum number of ranked matches to return (default 12).',
          },
        },
        required: ['query'],
        additionalProperties: false,
      },
      handler: async (args, ctx) => {
        const registry = ctx.container.registry;
        if (!registry) {
          return { ok: false, error: 'Tool registry is not available.' };
        }
        const rawQuery = typeof args.query === 'string' ? args.query.trim() : '';
        if (!rawQuery) {
          return { ok: false, error: 'mcp_tool_search: "query" must be a non-empty string.' };
        }
        const groupFilter = typeof args.group === 'string' && args.group.trim() ? args.group.trim() : undefined;
        const limitRaw = typeof args.limit === 'number' && Number.isFinite(args.limit) ? Math.floor(args.limit) : 12;
        const limit = Math.max(1, Math.min(50, limitRaw));

        const allAgentTools: ToolDefinition[] = registry
          .listAll()
          .filter(
            (t: ToolDefinition) =>
              t.audience === 'agent' &&
              t.name !== GATEWAY_CALL_TOOL &&
              t.name !== GATEWAY_MANIFEST_TOOL &&
              (!groupFilter || t.group === groupFilter),
          );

        const activeNames = new Set<string>(registry.listAgentActive().map((t: ToolDefinition) => t.name));
        const hasGateway = activeNames.has(GATEWAY_CALL_TOOL);

        const expandedQuery = expandBilingualToolQuery(rawQuery);
        const docs = allAgentTools.map((tool) => {
          const props =
            tool.inputSchema &&
            typeof tool.inputSchema === 'object' &&
            tool.inputSchema['properties'] &&
            typeof tool.inputSchema['properties'] === 'object'
              ? Object.keys(tool.inputSchema['properties'] as Record<string, unknown>).join(' ')
              : '';
          return {
            id: tool.name,
            name: `${tool.name} ${tool.group}`,
            description: `${tool.description} ${props}`,
          };
        });

        const ranked = bm25Rank(docs, expandedQuery);
        const byName = new Map<string, ToolDefinition>(allAgentTools.map((t) => [t.name, t]));
        const matches = ranked.slice(0, limit).map((hit) => {
          const tool = byName.get(hit.id)!;
          const availability = activeNames.has(tool.name)
            ? ('direct' as const)
            : hasGateway
              ? ('gateway' as const)
              : ('unavailable' as const);
          const schemaObj = (tool.inputSchema ?? {}) as Record<string, unknown>;
          const requiredArgs = Array.isArray(schemaObj['required'])
            ? (schemaObj['required'] as unknown[]).filter((x): x is string => typeof x === 'string')
            : [];
          const argKeys =
            schemaObj['properties'] && typeof schemaObj['properties'] === 'object'
              ? Object.keys(schemaObj['properties'] as Record<string, unknown>)
              : [];
          return {
            name: tool.name,
            group: tool.group,
            score: Number(hit.score.toFixed(3)),
            mutates: tool.mutates,
            risk: tool.risk,
            availability,
            ...(availability === 'gateway' ? { callVia: GATEWAY_CALL_TOOL } : {}),
            requiredArgs,
            optionalArgs: argKeys.filter((k) => !requiredArgs.includes(k)),
            description: tool.description,
          };
        });

        return {
          ok: true,
          data: {
            query: rawQuery,
            totalCatalogSize: allAgentTools.length,
            returned: matches.length,
            matches,
          },
        };
      },
    }),
  ];
}
