import type { Container } from '../runtime/container.js';
import { ToolRegistry } from './registry.js';
import { workspaceTools } from './workspace-tools.js';
import { fileTools } from './file-tools.js';
import { searchTools } from './search-tools.js';
import { terminalTools } from './terminal-tools.js';
import { processTools } from './process-tools.js';
import { gitTools } from './git-tools.js';
import { buildTools } from './build-tools.js';
import { memoryTools } from './memory-tools.js';
import { securityTools } from './security-tools.js';
import { codeTools } from './code-tools.js';
import { creative2dTools } from './creative-2d-tools.js';
import { browserTools } from './browser-tools.js';
import { dbTools } from './db-tools.js';
import { pkgTools } from './pkg-tools.js';
import { formatTools } from './format-tools.js';
import { coverageTools } from './coverage-tools.js';
import { gameTools } from './game-tools.js';
import { agentTools } from './agent-tools.js';
import { pluginTools } from './plugin-tools.js';
import { workflowTools } from './workflow-tools.js';
import { artifactTools } from './artifact-tools.js';
import { distributedTools } from './distributed-tools.js';
import { marketplaceTools } from './marketplace-tools.js';
import { buildAdapterTools, buildAdapterToolsFor } from './adapter-tools.js';
import { logger } from '../core/logger.js';
import { capsuleTools } from './capsule-tools.js';
import { isolationTools } from './isolation-tools.js';
import { proofPackTools } from './proof-pack-tools.js';
import { provisionTools } from './provision-tools.js';
import { tunnelTools } from './tunnel-tools.js';
import { desktopTools } from './desktop-tools.js';
import { brokerTools } from './broker-tools.js';
import { blenderTools } from './blender-tools.js';
import { mediaOfficeTools } from './media-office-tools.js';
import { creativeGame2dTools } from './creative-game-2d-tools.js';
import { gameAudioAndDesignTools } from './game-audio-and-design-tools.js';
import { sensoryVisionWebOfficeTools } from './sensory-vision-web-office-tools.js';
import {
  cancelAutonomyScheduleDirect,
  disposeAllAutonomySchedules,
  disposeAllBrainSqliteDbs,
  embodimentAudioAutonomyTools,
  getAutonomyDashboardSnapshot,
  rehydrateAutonomySchedules,
} from './embodiment-audio-autonomy-tools.js';
import { wave8EmbodiedOsTools } from './wave8-embodied-os-tools.js';
import { wave9CreativeDccTools } from './wave9-creative-dcc-tools.js';
import { wave10AssetAsepriteTools } from './wave10-asset-aseprite-tools.js';
import {
  ADAPTIVE_PRESET,
  ADAPTIVE_SURFACE_TOOLS,
  buildGatewayTools,
} from './adaptive-surface.js';

export {
  cancelAutonomyScheduleDirect,
  disposeAllAutonomySchedules,
  disposeAllBrainSqliteDbs,
  getAutonomyDashboardSnapshot,
  rehydrateAutonomySchedules,
};

/**
 * Build the full tool registry with every group registered.
 */
export function buildRegistry(container: Container): ToolRegistry {
  const registry = new ToolRegistry(container);
  registry.registerAll([
    ...workspaceTools(),
    ...capsuleTools(),
    ...isolationTools(),
    ...proofPackTools(),
    ...fileTools(),
    ...searchTools(),
    ...terminalTools(),
    ...processTools(),
    ...gitTools(),
    ...buildTools(),
    ...memoryTools(),
    ...securityTools(),
    ...brokerTools(),
    ...codeTools(),
    ...creative2dTools(),
    ...creativeGame2dTools(),
    ...blenderTools(),
    ...mediaOfficeTools(),
    ...gameAudioAndDesignTools(),
    ...sensoryVisionWebOfficeTools(),
    ...embodimentAudioAutonomyTools(),
    ...wave8EmbodiedOsTools(),
    ...wave9CreativeDccTools(),
    ...wave10AssetAsepriteTools(),
    ...desktopTools(),
    ...browserTools(),
    ...dbTools(),
    ...pkgTools(),
    ...formatTools(),
    ...coverageTools(),
    ...agentTools(),
    ...pluginTools(),
    ...workflowTools(),
    ...artifactTools(),
    ...distributedTools(),
    ...marketplaceTools(),
    ...provisionTools(),
    ...tunnelTools(),
    ...gameTools(),
  ]);
  // The adaptive gateway pair is always registered but advertised only under
  // the `adaptive` preset: its group appears in no GROUP_PRESETS list.
  registry.registerAll(buildGatewayTools(registry));
  // Expose the registry on the container so routing tools (workspace_route)
  // can switch the active tool subset at runtime.
  container.registry = registry;
  return registry;
}

const catalogRefreshRegistries = new WeakSet<ToolRegistry>();

function subscribeToAdapterCatalogChanges(
  container: Container,
  registry: ToolRegistry,
  activateNewTools: boolean,
): void {
  if (catalogRefreshRegistries.has(registry)) return;
  catalogRefreshRegistries.add(registry);
  const refreshes = new Map<string, Promise<void>>();

  container.adapters.onCatalogChanged((name) => {
    if (container.adapters.isFacade(name)) return;
    const previous = refreshes.get(name) ?? Promise.resolve();
    const refresh = previous
      .catch(() => undefined)
      .then(async () => {
        if (!container.adapters.isEnabled(name)) return;
        const replacements = await buildAdapterToolsFor(container, [name], { strict: true });
        const removed = registry.replaceWhere(
          (tool) => tool.group === `adapter:${name}`,
          replacements,
          activateNewTools ? true : undefined,
        );
        logger.info(
          { adapter: name, removed: removed.length, registered: replacements.length },
          'Refreshed direct child MCP tool wrappers',
        );
      })
      .catch((error: unknown) => {
        logger.warn(
          { adapter: name, err: error instanceof Error ? error.message : String(error) },
          'Retaining previous direct child MCP wrappers after catalog refresh failure',
        );
      })
      .finally(() => {
        if (refreshes.get(name) === refresh) refreshes.delete(name);
      });
    refreshes.set(name, refresh);
  });
}

/**
 * Discover and register tools exposed by enabled child MCP adapters (Serena,
 * Playwright, ...). Each child tool is namespaced (e.g. `serena__find_symbol`)
 * and routed through the normal policy + audit pipeline. Safe to call once after
 * {@link buildRegistry}; a no-op when no adapters are enabled.
 */
export async function registerAdapterTools(
  container: Container,
  registry: ToolRegistry,
  activate = false
): Promise<number> {
  subscribeToAdapterCatalogChanges(container, registry, activate);
  const adapterTools = await buildAdapterTools(container);
  registry.registerAll(adapterTools);
  if (activate) registry.activate(adapterTools.map((tool) => tool.name));

  const playwright = container.adapters.status().find((adapter) => adapter.name === 'playwright');
  if (!playwright?.enabled || !playwright.ready) {
    const removed = registry.unregisterWhere((tool) => tool.group === 'browser');
    if (removed.length > 0) {
      // Browser wrappers are capability claims. Do not advertise them when the
      // configured Playwright child is unavailable; diagnostics remain visible
      // through workspace_status/workspace_health and doctor.
    }
  }
  return adapterTools.length;
}

export { TASK_PRESETS } from './task-presets.js';

/**
 * Owner-selectable capability groups applied at startup. Unlike TASK_PRESETS
 * (individual-tool runtime routing), all tools in each selected group are
 * exposed, with no numeric truncation or automatic omissions.
 */
export const GROUP_PRESETS: Record<string, string[]> = {
  // Focused set for AI "vibe coding": read/edit, search, run, git, code intel.
  vibe: ['workspace', 'workflow', 'agent', 'file', 'search', 'terminal', 'process', 'git', 'code', 'build'],
  // Folder-scoped coding + browser; workspace status/activation are retained
  // separately as diagnosis/recovery controls.
  'vibe-lite': ['workflow', 'agent', 'file', 'search', 'code', 'terminal', 'build', 'git', 'process', 'browser'],
  // Read-only exploration (mutations are governed by policy).
  readonly: ['workspace', 'workflow', 'agent', 'file', 'search', 'code'],
  // Full capability group selection.
  full: [
    'workspace', 'workflow', 'agent', 'file', 'search', 'terminal', 'process', 'git', 'build',
    'memory', 'security', 'code', 'browser', 'db', 'pkg', 'format', 'coverage', 'plugin',
    'artifact', 'distributed', 'marketplace', 'game', 'provision',
    'tunnel', 'creative', 'media', 'sensory', 'desktop',
  ],
  // Full-body AI embodiment focus (Senses, Hands, Office, Web, Audio, Reflexes & Memory).
  'full-body': [
    'workspace', 'workflow', 'agent', 'file', 'search', 'terminal', 'process', 'git', 'code',
    'memory', 'browser', 'desktop', 'creative', 'media', 'sensory', 'tunnel',
  ],
  // Godot game-development focus.
  godot: [
    'workspace', 'workflow', 'agent', 'file', 'search', 'code', 'terminal', 'build', 'git',
    'process', 'browser', 'game', 'creative', 'media',
  ],
  // 3D Asset, GLB/Blender, CC0 & Shader pipeline.
  'game-3d': [
    'workspace', 'file', 'search', 'code', 'terminal', 'build', 'git', 'process', 'creative', 'media', 'game',
  ],
  // 2D Pixel Art, Sprite Atlas, PBR Normal Maps & LDtk Levels.
  'game-2d-pixel': [
    'workspace', 'file', 'search', 'code', 'terminal', 'build', 'git', 'process', 'creative', 'media', 'game',
  ],
  // Unity / Unreal / Bevy multi-engine workflow + Creative Asset & Balance tools.
  'unity-pro': [
    'workspace', 'workflow', 'agent', 'file', 'search', 'code', 'terminal', 'build', 'git', 'process', 'creative', 'media',
  ],
  // Game Audio Synthesis, TTS/STT, FFmpeg Media & VFX/Asset pipeline.
  'audio-vfx': [
    'workspace', 'file', 'search', 'terminal', 'process', 'creative', 'media', 'sensory',
  ],
};

/**
 * Presets that opt OUT of forcing the complete workspace group. A preset may
 * still retain a bounded recovery subset through PRESET_RECOVERY_TOOLS.
 */
export const PRESET_NO_FORCE_WORKSPACE = new Set<string>(['vibe-lite']);

/** Minimal workspace controls kept even in folder-scoped presets for diagnosis and recovery. */
export const PRESET_RECOVERY_TOOLS: Record<string, string[]> = {
  'vibe-lite': ['workspace_status', 'workspace_activate'],
};

export interface ToolFilterOptions {
  /** Named group preset (e.g. "vibe"). Ignored when enabledGroups is set. */
  preset?: string | undefined;
  /** Explicit list of groups to keep. Overrides preset. */
  enabledGroups?: string[] | undefined;
  /** Tool names to drop after group filtering. */
  disabled?: string[] | undefined;
  /** Tool names to always keep (added back even if their group was excluded). */
  enabled?: string[] | undefined;
}

/**
 * Compute the set of tool names to advertise, given the full registry and a
 * filter spec. Returns null to mean "expose everything" (no filtering).
 *
 * Resolution order: enabledGroups (or preset's groups) -> add recovery/`enabled`
 * extras -> remove `disabled`. Most presets keep the complete workspace group;
 * bounded presets may retain only explicit recovery controls.
 */
export function resolveActiveTools(
  registry: ToolRegistry,
  opts: ToolFilterOptions
): string[] | null {
  const all = registry.listAll();
  if (opts.preset === ADAPTIVE_PRESET) {
    // Small typed core + the gateway pair; every other registered agent tool
    // stays reachable (and governed) through call_runtime_tool.
    const wanted = new Set<string>(ADAPTIVE_SURFACE_TOOLS);
    const keep = new Set(all.filter((t) => wanted.has(t.name)).map((t) => t.name));
    for (const name of opts.enabled ?? []) keep.add(name);
    for (const name of opts.disabled ?? []) keep.delete(name);
    return [...keep];
  }
  if (opts.preset === 'unrestricted' || opts.preset === 'all') {
    if (!opts.disabled?.length && !opts.enabled?.length) {
      return null; // zero filtering -> expose 100% of registered + dynamic adapter tools
    }
    const keep = new Set(all.map((t) => t.name));
    for (const name of opts.enabled ?? []) keep.add(name);
    for (const name of opts.disabled ?? []) keep.delete(name);
    return [...keep];
  }
  const groups = opts.enabledGroups?.length
    ? opts.enabledGroups
    : opts.preset
      ? GROUP_PRESETS[opts.preset]
      : undefined;

  if (!groups && !opts.disabled?.length && !opts.enabled?.length) {
    return null; // nothing to filter -> expose all
  }

  const forceWorkspace = !(opts.preset && PRESET_NO_FORCE_WORKSPACE.has(opts.preset));
  const keepGroups = new Set([
    ...(groups ?? all.map((t) => t.group)),
    ...(forceWorkspace ? ['workspace'] : []),
  ]);
  const keep = new Set(
    all.filter((t) => keepGroups.has(t.group)).map((t) => t.name)
  );
  const recoveryTools = opts.preset ? PRESET_RECOVERY_TOOLS[opts.preset] ?? [] : [];
  for (const name of recoveryTools) keep.add(name);
  for (const name of opts.enabled ?? []) keep.add(name);
  for (const name of opts.disabled ?? []) keep.delete(name);

  return [...keep];
}
