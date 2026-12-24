import { useMemo, useState } from 'react';
import {
  BookOpen,
  Box,
  Brain,
  Check,
  Cloud,
  Cpu,
  Database,
  ExternalLink,
  Gamepad2,
  Layers,
  Palette,
  Plug,
  Plus,
  Power,
  Puzzle,
  RefreshCw,
  Sparkles,
  Volume2,
} from 'lucide-react';
import { api } from '../api';
import { useAction, useApi } from '../hooks';
import { useI18n } from '../i18n';
import {
  Banner,
  Button,
  Card,
  Code,
  DataTable,
  EmptyState,
  ErrorNote,
  Field,
  Input,
  Modal,
  PageHeader,
  SearchInput,
  Select,
  SkeletonRows,
  StatePill,
  cx,
  useToast,
} from '../ui';
import type { CapabilityManifest, PluginRecord } from '../types';

export type CreativeMcpCategory =
  | '3d-asset-shader'
  | 'game-engines'
  | '2d-pixel-ui'
  | 'audio-voice-ai'
  | 'adobe-design-ui'
  | 'aaa-dcc-cad'
  | 'engines-metaverse-xr'
  | 'vfx-video-daw-audio'
  | 'devops-cloud'
  | 'data-bi-db'
  | 'productivity-knowledge'
  | 'local-llm-vision';

export type CreativeMcpTransport = 'stdio' | 'http' | 'sse';

export interface CreativeMcpConfigField {
  key: string;
  label: string;
  target: 'url' | 'env' | 'header';
  placeholder: string;
  secret?: boolean;
  defaultValue?: string;
  hint?: string;
}

export interface McpHubHostDetection {
  capabilityId: string;
  available: boolean;
  status: 'available' | 'degraded' | 'missing' | 'unprobed';
  label?: string;
  version?: string;
  path?: string;
  detail?: string;
}

export interface McpHubRuntimeStatus {
  state: string;
  ready: boolean;
  degraded: boolean;
  started: boolean;
  facade: boolean;
  pid?: number;
  lastReadyAt?: string;
  lastFailureAt?: string;
  errorMessage?: string;
}

export interface PublicMountedMcpEntry {
  id: string;
  source: 'preset' | 'custom';
  presetId?: string;
  label: string;
  category?: CreativeMcpCategory;
  transport: CreativeMcpTransport;
  command?: string;
  args?: string[];
  url?: string;
  headers?: Record<string, string>;
  env?: Record<string, string>;
  secretEnvKeys?: string[];
  secretHeaderKeys?: string[];
  cwd?: string;
  facade: boolean;
  enabled: boolean;
  mountedAt: string;
  updatedAt: string;
  runtime?: McpHubRuntimeStatus;
}

export interface PublicCreativeMcpPreset {
  id: string;
  title: string;
  subtitleVi: string;
  technicalSubtitle: string;
  category: CreativeMcpCategory;
  transport: CreativeMcpTransport;
  command?: string;
  args?: readonly string[];
  url?: string;
  env?: Record<string, string>;
  headers?: Record<string, string>;
  hostCapabilityId?: string;
  facade: boolean;
  costTier: 'free-local' | 'freemium' | 'paid-api';
  repoUrl: string;
  tags: readonly string[];
  configFields?: readonly CreativeMcpConfigField[];
  mounted?: boolean;
  mountedEntry?: PublicMountedMcpEntry;
  hostDetection?: McpHubHostDetection;
  runtime?: McpHubRuntimeStatus;
  advertisedToolSlots?: number;
}

export interface McpHubSnapshot {
  schemaVersion?: number;
  generatedAt?: string;
  summary?: {
    totalPresets?: number;
    mountedCount?: number;
    mountedPresetCount?: number;
    customMountedCount?: number;
    hostDetectedCount?: number;
    facadeToolSlotsUsed?: number;
  };
  presets?: PublicCreativeMcpPreset[];
  catalog?: PublicCreativeMcpPreset[];
  mounted?: PublicMountedMcpEntry[];
  customMounted?: PublicMountedMcpEntry[];
}

type CategoryFilter = 'all' | CreativeMcpCategory;
type MacroDomainId = 'all' | 'creative-2d-ui' | 'dcc-3d-cad' | 'game-xr-engines' | 'vfx-audio-cloud';

interface StudioBundleCardSpec {
  id: string;
  badge: string;
  title: string;
  summary: string;
  presetIds: readonly string[];
}

interface DccCompanionGuideView {
  presetId: string;
  hostAppName: string;
  probeKind: 'tcp' | 'http' | 'cli-ready';
  defaultPort?: number | undefined;
  launchFlagHint?: string | undefined;
  stepsVi: readonly string[];
  stepsEn: readonly string[];
}

interface DccPingResponse {
  ok: boolean;
  presetId: string;
  companion: {
    reachable: boolean;
    probeKind: string;
    latencyMs: number;
    endpoint: string;
    statusMessageVi: string;
    statusMessageEn: string;
  };
  guide: DccCompanionGuideView | null;
  mounted: boolean;
  adapterEnabled: boolean;
  adapterReady: boolean;
  subTools: string[];
  adapterError?: string | undefined;
}

const STUDIO_BUNDLES_UI: readonly StudioBundleCardSpec[] = [
  {
    id: 'indie-2d-kit',
    badge: 'INDIE 2D KIT',
    title: 'Indie 2D & Pixel Studio',
    summary: 'Aseprite + Tiled + GIMP 3 + Godot 4',
    presetIds: ['aseprite-mcp', 'tiled-mcp', 'gimp3-mcp', 'godot-editor-mcp'],
  },
  {
    id: 'aaa-3d-ue5-kit',
    badge: 'AAA 3D & UE5',
    title: 'AAA 3D, Substance & Unreal 5',
    summary: 'Blender + Substance Painter + UE5 TCP & Blueprint',
    presetIds: ['blender-live', 'substance-painter-mcp', 'unreal-mcp', 'unreal-python-blueprint-mcp'],
  },
  {
    id: 'ui-brand-design-kit',
    badge: 'UI/UX & BRAND',
    title: 'Adobe, Vector & Figma Kit',
    summary: 'Photoshop + Illustrator + Figma Dev + Inkscape',
    presetIds: ['photoshop-mcp', 'illustrator-mcp', 'figma-developer-mcp', 'inkscape-mcp'],
  },
  {
    id: 'vfx-trailer-audio-kit',
    badge: 'TRAILER & AUDIO',
    title: 'VFX, Stream & Game Audio',
    summary: 'DaVinci Resolve + OBS + REAPER + Wwise WAAPI',
    presetIds: ['davinci-resolve-mcp', 'obs-studio-mcp', 'reaper-daw-mcp', 'wwise-waapi-mcp'],
  },
];

const MACRO_DOMAIN_TABS: ReadonlyArray<{
  id: MacroDomainId;
  label: string;
  categories: readonly CreativeMcpCategory[];
}> = [
  {
    id: 'all',
    label: 'Tất cả (64)',
    categories: [],
  },
  {
    id: 'creative-2d-ui',
    label: 'Đồ họa 2D · Adobe · UI/UX',
    categories: ['adobe-design-ui', '2d-pixel-ui'],
  },
  {
    id: 'dcc-3d-cad',
    label: '3D DCC · Substance · CAD',
    categories: ['3d-asset-shader', 'aaa-dcc-cad'],
  },
  {
    id: 'game-xr-engines',
    label: 'Game Engines · UE5 · XR',
    categories: ['game-engines', 'engines-metaverse-xr'],
  },
  {
    id: 'vfx-audio-cloud',
    label: 'VFX · DAW Audio · Cloud/AI',
    categories: [
      'vfx-video-daw-audio',
      'audio-voice-ai',
      'devops-cloud',
      'data-bi-db',
      'productivity-knowledge',
      'local-llm-vision',
    ],
  },
];

const CATEGORY_TABS: ReadonlyArray<{
  id: CategoryFilter;
  label: string;
}> = [
  { id: 'all', label: 'Tất cả nhóm con' },
  { id: 'adobe-design-ui', label: 'Photoshop · Adobe · Figma' },
  { id: '2d-pixel-ui', label: 'GIMP · Krita · Aseprite · Tiled' },
  { id: '3d-asset-shader', label: 'Blender · Voxel · CC0' },
  { id: 'aaa-dcc-cad', label: 'Substance · Houdini · Maya · CAD' },
  { id: 'game-engines', label: 'Unity · UE5 TCP · Bevy' },
  { id: 'engines-metaverse-xr', label: 'UE5 Blueprint · Roblox · Godot' },
  { id: 'vfx-video-daw-audio', label: 'Resolve · AE · OBS · DAW/Wwise' },
  { id: 'audio-voice-ai', label: 'ComfyUI · Kokoro Voice' },
  { id: 'devops-cloud', label: 'DevOps & Cloud' },
  { id: 'data-bi-db', label: 'Data & Database' },
  { id: 'productivity-knowledge', label: 'Productivity & Docs' },
  { id: 'local-llm-vision', label: 'Local AI & Vision' },
];

const CREATIVE_CAPABILITY_IDS = new Set<string>([
  'godot',
  'blender',
  'gimp',
  'inkscape',
  'photoshop',
  'illustrator',
  'aftereffects',
  'premiere',
  'substance_painter',
  'substance_designer',
  'houdini',
  'maya',
  'cinema4d',
  'davinci_resolve',
  'reaper',
  'audacity',
  'obs',
  'freecad',
  'kicad',
  'roblox',
  'ffmpeg',
  'fluidsynth',
  'rhubarb',
  'gpu',
  'blockbench',
  'openscad',
  'unity',
  'unreal',
  'aseprite',
  'tiled',
  'krita',
  'comfyui',
  'docker',
  'ollama',
]);

function categoryIcon(category: CreativeMcpCategory) {
  switch (category) {
    case '3d-asset-shader':
      return <Box size={14} className="text-accent shrink-0" aria-hidden />;
    case 'game-engines':
      return <Gamepad2 size={14} className="text-blue shrink-0" aria-hidden />;
    case '2d-pixel-ui':
      return <Palette size={14} className="text-warn shrink-0" aria-hidden />;
    case 'audio-voice-ai':
      return <Volume2 size={14} className="text-accent shrink-0" aria-hidden />;
    case 'adobe-design-ui':
      return <Palette size={14} className="text-accent shrink-0" aria-hidden />;
    case 'aaa-dcc-cad':
      return <Layers size={14} className="text-blue shrink-0" aria-hidden />;
    case 'engines-metaverse-xr':
      return <Gamepad2 size={14} className="text-accent shrink-0" aria-hidden />;
    case 'vfx-video-daw-audio':
      return <Sparkles size={14} className="text-warn shrink-0" aria-hidden />;
    case 'devops-cloud':
      return <Cloud size={14} className="text-blue shrink-0" aria-hidden />;
    case 'data-bi-db':
      return <Database size={14} className="text-accent shrink-0" aria-hidden />;
    case 'productivity-knowledge':
      return <BookOpen size={14} className="text-warn shrink-0" aria-hidden />;
    case 'local-llm-vision':
      return <Brain size={14} className="text-accent shrink-0" aria-hidden />;
  }
}

function parseKeyValueLines(raw: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eqIndex = trimmed.indexOf('=');
    if (eqIndex <= 0) continue;
    const key = trimmed.slice(0, eqIndex).trim();
    const val = trimmed.slice(eqIndex + 1).trim();
    if (key) {
      out[key] = val;
    }
  }
  return out;
}

function splitCommandArgs(raw: string): string[] {
  const trimmed = raw.trim();
  if (!trimmed) return [];
  const matches = trimmed.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g);
  if (!matches) return [];
  return matches.map((token) => token.replace(/^['"]|['"]$/g, ''));
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function displayText(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined;
}

function indexRow(value: unknown): value is Record<string, unknown> {
  return record(value) && Boolean(displayText(value.id) ?? displayText(value.name));
}

// Display only bounded index observations. This does not verify a signature, install a package, or launch a plugin.
function describeIndexEntry(entry: Record<string, unknown>) {
  const publisher = record(entry.publisher) ? entry.publisher : undefined;
  const moderation = record(entry.moderation) ? entry.moderation.state : undefined;
  const label =
    moderation === 'listed'
      ? 'Listed'
      : moderation === 'yanked'
        ? 'Yanked'
        : moderation === 'security-hold'
          ? 'Security hold'
          : 'Not reported';
  const namedVersion = Boolean(displayText(entry.id) && displayText(entry.version));
  const publisherId = displayText(entry.publisherId);
  const matchingPublisher = Boolean(publisherId && publisher?.id === publisherId);
  const positive =
    entry.trusted === true &&
    namedVersion &&
    matchingPublisher &&
    entry.signatureValid === true &&
    publisher?.state === 'active' &&
    moderation === 'listed';
  return {
    id: displayText(entry.id) ?? displayText(entry.name),
    publisher:
      (matchingPublisher ? displayText(publisher?.name) : displayText(entry.publisher)) ??
      publisherId ??
      'Not reported',
    version: displayText(entry.version) ?? '—',
    moderation: label,
    trust:
      entry.trusted === false
        ? 'Not trusted by index'
        : positive
          ? 'Trusted by index'
          : 'Not confirmed',
  };
}

interface PresetDraftConfig {
  url: string;
  envKey: string;
  envVal: string;
  authHeader: string;
}

function CreativeMcpHubBrowserPolls(props: {
  render: (
    hub: ReturnType<typeof useApi<McpHubSnapshot>>,
    capabilities: ReturnType<typeof useApi<CapabilityManifest>>,
  ) => JSX.Element;
}) {
  const hub = useApi<McpHubSnapshot>('/mcp-hub/catalog?universal=1');
  const capabilities = useApi<CapabilityManifest>('/capabilities');
  return props.render(hub, capabilities);
}

export function PluginsScreen() {
  if (typeof window !== 'undefined') {
    return (
      <CreativeMcpHubBrowserPolls
        render={(hub, capabilities) => <PluginsScreenBody hub={hub} capabilities={capabilities} />}
      />
    );
  }
  return <PluginsScreenBody hub={null} capabilities={null} />;
}

function PluginsScreenBody({
  hub,
  capabilities,
}: {
  hub: ReturnType<typeof useApi<McpHubSnapshot>> | null;
  capabilities: ReturnType<typeof useApi<CapabilityManifest>> | null;
}) {
  const { tx } = useI18n();
  const toast = useToast();
  const plugins = useApi<{ plugins: PluginRecord[] }>('/plugins');
  const market = useApi<{
    plugins?: unknown;
    results?: unknown;
    entries?: unknown;
  }>('/marketplace');
  const action = useAction();

  // Creative MCP Hub UI states
  const [macroDomain, setMacroDomain] = useState<MacroDomainId>('all');
  const [selectedCategory, setSelectedCategory] = useState<CategoryFilter>('all');
  const [onlyDetectedOnHost, setOnlyDetectedOnHost] = useState(false);
  const [searchQuery, setSearchQuery] = useState(() => {
    if (typeof window === 'undefined') return '';
    try {
      return new URLSearchParams(window.location.search).get('q') ?? '';
    } catch {
      return '';
    }
  });
  const [busyMcpId, setBusyMcpId] = useState<string | null>(null);
  const [bundleBusyId, setBundleBusyId] = useState<string | null>(null);
  const [pingingId, setPingingId] = useState<string | null>(null);
  const [pingResults, setPingResults] = useState<Record<string, DccPingResponse>>({});
  const [hubActionError, setHubActionError] = useState<string | null>(null);
  const [openConfigPresetId, setOpenConfigPresetId] = useState<string | null>(null);
  const [presetDrafts, setPresetDrafts] = useState<Record<string, PresetDraftConfig>>({});

  // Custom MCP Modal states
  const [customModalOpen, setCustomModalOpen] = useState(false);
  const [customBusy, setCustomBusy] = useState(false);
  const [customError, setCustomError] = useState<string | null>(null);
  const [customLabel, setCustomLabel] = useState('');
  const [customId, setCustomId] = useState('');
  const [customTransport, setCustomTransport] = useState<CreativeMcpTransport>('stdio');
  const [customCommand, setCustomCommand] = useState('npx');
  const [customArgs, setCustomArgs] = useState('-y ');
  const [customUrl, setCustomUrl] = useState('http://127.0.0.1:8080/mcp');
  const [customAuthHeader, setCustomAuthHeader] = useState('');
  const [customEnvText, setCustomEnvText] = useState('');
  const [customFacade, setCustomFacade] = useState(true);

  const hubData = hub?.data ?? null;
  const hubLoading = Boolean(hub?.loading);
  const hubError = hub?.error ?? null;

  const presets = useMemo<PublicCreativeMcpPreset[] | null>(() => {
    const raw = hubData?.presets ?? hubData?.catalog;
    if (!Array.isArray(raw)) return null;
    return raw.filter((item): item is PublicCreativeMcpPreset => Boolean(item && typeof item.id === 'string'));
  }, [hubData]);

  const mountedById = useMemo(() => {
    const map = new Map<string, PublicMountedMcpEntry>();
    for (const item of hubData?.mounted ?? []) {
      if (item && typeof item.id === 'string') {
        map.set(item.id, item);
        if (item.presetId) {
          map.set(item.presetId, item);
        }
      }
    }
    return map;
  }, [hubData]);

  const customMountedEntries = useMemo<PublicMountedMcpEntry[]>(() => {
    if (Array.isArray(hubData?.customMounted)) {
      return hubData.customMounted;
    }
    return (hubData?.mounted ?? []).filter((m) => m.source === 'custom');
  }, [hubData]);

  const capabilityMap = useMemo(() => {
    const map = new Map<string, { available: boolean; status: string; version?: string; label?: string }>();
    for (const cap of capabilities?.data?.capabilities ?? []) {
      if (cap && typeof cap.id === 'string') {
        map.set(cap.id as string, {
          available: Boolean(cap.available || cap.status === 'available'),
          status: cap.status,
          ...(cap.version !== undefined ? { version: cap.version } : {}),
          ...(cap.label !== undefined ? { label: cap.label } : {}),
        });
      }
    }
    return map;
  }, [capabilities?.data]);

  const detectedHostAppsCount = useMemo(() => {
    const detectedIds = new Set<string>();
    for (const [id, info] of capabilityMap.entries()) {
      if (info.available && CREATIVE_CAPABILITY_IDS.has(id)) {
        detectedIds.add(id);
      }
    }
    for (const preset of presets ?? []) {
      if (preset.hostCapabilityId && preset.hostDetection?.available) {
        detectedIds.add(preset.hostCapabilityId);
      }
    }
    return Math.max(detectedIds.size, hubData?.summary?.hostDetectedCount ?? 0);
  }, [capabilityMap, presets, hubData?.summary?.hostDetectedCount]);

  const activeMountedCount = useMemo(() => {
    if (typeof hubData?.summary?.mountedCount === 'number') {
      return hubData.summary.mountedCount;
    }
    const presetActive = (presets ?? []).filter((p) => p.mounted || mountedById.get(p.id)?.enabled).length;
    const customActive = customMountedEntries.filter((c) => c.enabled).length;
    return presetActive + customActive;
  }, [hubData?.summary?.mountedCount, presets, mountedById, customMountedEntries]);

  const totalPresetsCount = hubData?.summary?.totalPresets ?? presets?.length ?? 16;

  const filteredPresets = useMemo(() => {
    if (!presets) return null;
    const q = searchQuery.trim().toLowerCase();
    const activeDomainSpec = MACRO_DOMAIN_TABS.find((d) => d.id === macroDomain);
    return presets.filter((preset) => {
      if (macroDomain !== 'all' && activeDomainSpec && !activeDomainSpec.categories.includes(preset.category)) {
        return false;
      }
      if (selectedCategory !== 'all' && preset.category !== selectedCategory) {
        return false;
      }
      if (onlyDetectedOnHost) {
        const liveCap = preset.hostCapabilityId ? capabilityMap.get(preset.hostCapabilityId) : undefined;
        const detected = Boolean(liveCap?.available || preset.hostDetection?.available);
        if (!detected) return false;
      }
      if (!q) return true;
      const haystack = [
        preset.id,
        preset.title,
        preset.subtitleVi,
        preset.technicalSubtitle,
        ...(preset.tags ?? []),
      ]
        .join(' ')
        .toLowerCase();
      return haystack.includes(q);
    });
  }, [presets, macroDomain, selectedCategory, onlyDetectedOnHost, capabilityMap, searchQuery]);

  const handleMountBundle = async (bundle: StudioBundleCardSpec) => {
    setBundleBusyId(bundle.id);
    setHubActionError(null);
    try {
      const res = await api<{ mountedIds?: string[] }>('/mcp-hub/mount-bundle', {
        method: 'POST',
        body: { bundleId: bundle.id },
      });
      hub?.reload();
      toast(
        'success',
        `Đã gắn trọn bộ ${bundle.title} (${res.mountedIds?.length ?? bundle.presetIds.length} MCP · Facade BM25)!`,
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setHubActionError(msg);
      toast('error', msg);
    } finally {
      setBundleBusyId(null);
    }
  };

  const handlePingPreset = async (preset: PublicCreativeMcpPreset) => {
    setPingingId(preset.id);
    try {
      const res = await api<DccPingResponse>('/mcp-hub/ping', {
        method: 'POST',
        body: { presetId: preset.id },
      });
      setPingResults((prev) => ({ ...prev, [preset.id]: res }));
      toast(
        res.companion.reachable ? 'success' : 'info',
        res.companion.statusMessageVi,
      );
    } catch (err) {
      toast('error', err instanceof Error ? err.message : String(err));
    } finally {
      setPingingId(null);
    }
  };

  const getDraftForPreset = (preset: PublicCreativeMcpPreset): PresetDraftConfig => {
    const existing = presetDrafts[preset.id];
    if (existing) return existing;
    const mountedEntry = preset.mountedEntry ?? mountedById.get(preset.id);
    const firstEnvField = preset.configFields?.find((f) => f.target === 'env');
    const defaultEnvKey =
      firstEnvField?.key ?? Object.keys(mountedEntry?.env ?? preset.env ?? {})[0] ?? '';
    const defaultEnvVal = defaultEnvKey
      ? (mountedEntry?.env?.[defaultEnvKey] ??
        preset.env?.[defaultEnvKey] ??
        firstEnvField?.defaultValue ??
        '')
      : '';
    return {
      url: mountedEntry?.url ?? preset.url ?? '',
      envKey: defaultEnvKey,
      envVal: defaultEnvVal,
      authHeader: mountedEntry?.headers?.['Authorization'] ?? '',
    };
  };

  const updateDraftForPreset = (preset: PublicCreativeMcpPreset, patch: Partial<PresetDraftConfig>) => {
    const current = getDraftForPreset(preset);
    setPresetDrafts((prev) => ({
      ...prev,
      [preset.id]: { ...current, ...patch },
    }));
  };

  const handleMountPreset = async (preset: PublicCreativeMcpPreset, includeDraftOverrides = false) => {
    setBusyMcpId(preset.id);
    setHubActionError(null);
    try {
      const payload: Record<string, unknown> = {
        presetId: preset.id,
        facade: true,
      };
      if (includeDraftOverrides || presetDrafts[preset.id] !== undefined) {
        const draft = getDraftForPreset(preset);
        if ((preset.transport === 'http' || preset.transport === 'sse') && draft.url.trim()) {
          payload['url'] = draft.url.trim();
        }
        if (draft.envKey.trim() && draft.envVal.trim()) {
          payload['env'] = {
            ...(preset.env ?? {}),
            [draft.envKey.trim()]: draft.envVal.trim(),
          };
        }
        if (draft.authHeader.trim()) {
          payload['headers'] = {
            Authorization: draft.authHeader.trim(),
          };
        }
      }
      await api('/mcp-hub/mount', {
        method: 'POST',
        body: payload,
        sensitive: true,
      });
      hub?.reload();
      setOpenConfigPresetId(null);
      toast('success', `Đã kết nối ${preset.title} (Facade BM25 · 2 slot)`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setHubActionError(msg);
      toast('error', msg);
    } finally {
      setBusyMcpId(null);
    }
  };

  const handleUnmountMcp = async (id: string, displayLabel: string) => {
    setBusyMcpId(id);
    setHubActionError(null);
    try {
      await api('/mcp-hub/unmount', {
        method: 'POST',
        body: { id },
      });
      hub?.reload();
      toast('success', `Đã ngắt kết nối ${displayLabel}`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setHubActionError(msg);
      toast('error', msg);
    } finally {
      setBusyMcpId(null);
    }
  };

  const handleSubmitCustomMcp = async () => {
    const label = customLabel.trim();
    if (!label && !customId.trim()) {
      setCustomError('Vui lòng nhập Tên hiển thị hoặc ID định danh cho Custom MCP.');
      return;
    }
    setCustomBusy(true);
    setCustomError(null);
    try {
      const env = parseKeyValueLines(customEnvText);
      const headers: Record<string, string> = {};
      if (customAuthHeader.trim()) {
        headers['Authorization'] = customAuthHeader.trim();
      }
      const body: Record<string, unknown> = {
        ...(customId.trim() ? { id: customId.trim() } : {}),
        label: label || customId.trim(),
        transport: customTransport,
        facade: customFacade,
        ...(Object.keys(env).length > 0 ? { env } : {}),
        ...(Object.keys(headers).length > 0 ? { headers } : {}),
      };
      if (customTransport === 'stdio') {
        if (!customCommand.trim()) {
          setCustomError('Giao thức stdio yêu cầu lệnh thực thi (ví dụ: npx, uvx, node, python).');
          setCustomBusy(false);
          return;
        }
        body['command'] = customCommand.trim();
        body['args'] = splitCommandArgs(customArgs);
      } else {
        if (!customUrl.trim() || !/^https?:\/\//i.test(customUrl.trim())) {
          setCustomError('Giao thức HTTP/SSE yêu cầu địa chỉ URL hợp lệ (http:// hoặc https://).');
          setCustomBusy(false);
          return;
        }
        body['url'] = customUrl.trim();
      }

      await api('/mcp-hub/mount', {
        method: 'POST',
        body,
        sensitive: true,
      });
      hub?.reload();
      setCustomModalOpen(false);
      setCustomLabel('');
      setCustomId('');
      setCustomAuthHeader('');
      setCustomEnvText('');
      toast('success', `Đã gắn Custom MCP "${label || customId.trim()}"`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setCustomError(msg);
      toast('error', msg);
    } finally {
      setCustomBusy(false);
    }
  };

  // --- Existing Installed Plugins & Marketplace Index logic (preserved 100%) ---
  const reportedPlugins = plugins?.data?.plugins;
  const installed =
    Array.isArray(reportedPlugins) &&
    reportedPlugins.every(
      (p) =>
        record(p) &&
        displayText(p.id) &&
        (p.version === undefined || typeof p.version === 'string') &&
        (p.enabled === undefined || typeof p.enabled === 'boolean'),
    )
      ? reportedPlugins
      : null;
  const staleInstalled = installed !== null && plugins.error !== null;
  const installedCount =
    installed === null
      ? plugins.loading
        ? tx('Đang tải plugin đã cài…', 'Loading installed plugins…')
        : tx('Chưa tải được số lượng plugin', 'Installed count unavailable')
      : `${staleInstalled ? tx('Gần nhất: ', 'Last known: ') : ''}${installed.length} ${tx('đã cài', 'installed')}`;
  const reported = market?.data?.plugins ?? market?.data?.results ?? market?.data?.entries;
  const entries =
    Array.isArray(reported) && reported.every(indexRow) ? reported.map(describeIndexEntry) : null;
  const staleIndex = entries !== null && market.error !== null;

  return (
    <div className="grid gap-6 min-w-0">
      <PageHeader
        title="Plugins & Creative MCP Hub"
        subtitle={tx(
          'Trung tâm gắn 1-Chạm các MCP Đồ hoạ, 3D, Âm thanh & Làm Game (Facade <=100 tools), kèm quản lý Plugin máy chủ.',
          '1-Click Creative, Asset & Game MCP Facade Hub, local plugins, and the marketplace index.',
        )}
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <Button
              size="sm"
              variant="subtle"
              onClick={() => {
                hub?.reload();
                capabilities?.reload();
                plugins.reload();
                market.reload();
              }}
              title="Làm mới trạng thái MCP Hub, ứng dụng máy chủ và danh mục plugin"
            >
              <RefreshCw size={13} aria-hidden />
              Làm mới
            </Button>
            <Button
              size="sm"
              variant="primary"
              onClick={() => {
                setCustomError(null);
                setCustomModalOpen(true);
              }}
            >
              <Plus size={14} aria-hidden />
              Gắn Custom MCP (stdio / HTTP)
            </Button>
          </div>
        }
      />

      {/* TOP SECTION: Creative, Asset & Game MCP Hub */}
      <Card
        title="Creative, Asset & Game MCP Hub"
        hint="1-Click Facade Mounting · Bảo vệ trần <=100 tools cho Google Gemini"
        actions={
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="inline-flex items-center gap-1.5 rounded-[4px] bg-well px-2.5 py-0.5 font-mono text-[11px] text-fg">
              <Layers size={12} className="text-blue shrink-0" aria-hidden />
              Presets: {totalPresetsCount}
            </span>
            <span
              className={cx(
                'inline-flex items-center gap-1.5 rounded-[4px] border px-2.5 py-0.5 font-mono text-[11px]',
                activeMountedCount > 0
                  ? 'border-accent-border bg-accent-surface text-accent'
                  : 'border-border-soft bg-well text-muted',
              )}
            >
              <Plug size={12} className="shrink-0" aria-hidden />
              Đang gắn: {activeMountedCount}
            </span>
            <span
              className={cx(
                'inline-flex items-center gap-1.5 rounded-[4px] border px-2.5 py-0.5 font-mono text-[11px]',
                detectedHostAppsCount > 0
                  ? 'border-accent-border bg-accent-surface text-accent'
                  : 'border-border-soft bg-well text-muted',
              )}
            >
              <Cpu size={12} className="shrink-0" aria-hidden />
              App trên máy: {detectedHostAppsCount}
            </span>
          </div>
        }
      >
        <div className="grid gap-4 min-w-0">
          <Banner tone="info">
            <div className="flex items-start gap-2.5 min-w-0">
              <Sparkles size={14} className="mt-0.5 shrink-0 text-blue" aria-hidden />
              <span className="min-w-0 break-words leading-relaxed">
                Mỗi MCP gắn qua <strong>FACADE BM25</strong> chỉ chiếm đúng <strong>2 slot công cụ</strong>{' '}
                (<Code className="whitespace-nowrap break-normal">&lt;id&gt;__list_tools</Code> +{' '}
                <Code className="whitespace-nowrap break-normal">&lt;id&gt;__call_tool</Code>), giữ nguyên toàn bộ sức mạnh 100+ sub-tools mà không bao giờ vượt giới hạn <Code className="whitespace-nowrap break-normal">&lt;=100</Code> công cụ của Gemini Web. Trên Windows, lệnh <Code className="whitespace-nowrap break-normal">npx</Code> / <Code className="whitespace-nowrap break-normal">uvx</Code> tự động bọc qua <Code className="whitespace-nowrap break-normal">cmd.exe /d /s /c</Code>.
              </span>
            </div>
          </Banner>

          {/* 1-Click Studio Stack Bundles */}
          <div className="grid gap-2 rounded-[6px] border border-accent-border/70 bg-panel p-3 min-w-0">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="font-mono text-[11px] font-semibold uppercase tracking-wider text-accent">
                Combo Studio 1-Chạm (Gắn trọn gói 4 MCP chuyên ngành chỉ với 1 nhấp)
              </span>
              <span className="font-mono text-[11px] text-muted">
                8 slots Facade · Giữ an toàn trần &lt;=100 tools
              </span>
            </div>
            <div className="grid gap-2 sm:grid-cols-2 xl:grid-cols-4">
              {STUDIO_BUNDLES_UI.map((bundle) => {
                const allMounted = bundle.presetIds.every((pid) => Boolean(mountedById.get(pid)?.enabled));
                return (
                  <div
                    key={bundle.id}
                    className="flex flex-col justify-between gap-2 rounded-[6px] border border-border bg-well p-2.5 min-w-0"
                  >
                    <div>
                      <div className="flex items-center justify-between gap-1.5">
                        <span className="rounded-[3px] bg-accent-surface px-1.5 py-0.5 font-mono text-[10px] font-semibold text-accent">
                          {bundle.badge}
                        </span>
                        {allMounted ? (
                          <span className="font-mono text-[10px] text-accent">✓ Đã gắn đủ</span>
                        ) : null}
                      </div>
                      <div className="mt-1 text-xs font-semibold text-fg">{bundle.title}</div>
                      <div className="text-[11px] text-muted">{bundle.summary}</div>
                    </div>
                    <Button
                      size="sm"
                      variant={allMounted ? 'subtle' : 'primary'}
                      busy={bundleBusyId === bundle.id}
                      onClick={() => void handleMountBundle(bundle)}
                    >
                      <span>{allMounted ? 'Làm mới trọn bộ' : '⚡ Gắn trọn gói (4 MCP)'}</span>
                    </Button>
                  </div>
                );
              })}
            </div>
          </div>

          {/* Clean 2-Tier Macro Domain Filter + Host Toggle + Search */}
          <div className="grid gap-2.5 min-w-0">
            <div className="grid gap-2.5 lg:grid-cols-[minmax(0,1fr)_300px] items-center min-w-0">
              <div
                role="tablist"
                aria-label="Phân loại Creative & Game MCP"
                className="flex flex-wrap items-center gap-1.5 min-w-0"
              >
                {MACRO_DOMAIN_TABS.map((domain) => {
                  const active = macroDomain === domain.id;
                  const count =
                    presets === null
                      ? null
                      : domain.id === 'all'
                        ? presets.length
                        : presets.filter((p) => domain.categories.includes(p.category)).length;
                  return (
                    <button
                      key={domain.id}
                      type="button"
                      role="tab"
                      aria-selected={active}
                      onClick={() => {
                        setMacroDomain(domain.id);
                        setSelectedCategory('all');
                      }}
                      className={cx(
                        'inline-flex items-center gap-1.5 rounded-[4px] border px-2.5 py-1.5 text-xs font-medium cursor-pointer transition-colors',
                        active
                          ? 'border-accent-border bg-accent-surface text-accent'
                          : 'border-border bg-well text-secondary hover:text-fg hover:bg-raised',
                      )}
                    >
                      <span>{domain.label}</span>
                      {count !== null ? (
                        <span className="rounded-[4px] border border-border-soft bg-panel px-1.5 py-0.2 font-mono text-[10px] text-fg">
                          {count}
                        </span>
                      ) : null}
                    </button>
                  );
                })}
                <button
                  type="button"
                  onClick={() => setOnlyDetectedOnHost((v) => !v)}
                  className={cx(
                    'inline-flex items-center gap-1.5 rounded-[4px] border px-2.5 py-1.5 text-xs font-medium cursor-pointer transition-colors',
                    onlyDetectedOnHost
                      ? 'border-accent-border bg-accent-deep text-accent'
                      : 'border-border bg-panel text-muted hover:text-fg',
                  )}
                >
                  <span>🟢 Chỉ App có trên máy</span>
                </button>
              </div>
              <div className="min-w-0">
                <SearchInput
                  value={searchQuery}
                  onChange={setSearchQuery}
                  placeholder="Tìm Photoshop, Blender, Unreal, GIMP, Substance, Houdini, Figma, DaVinci, REAPER…"
                />
              </div>
            </div>

            {macroDomain !== 'all' ? (
              <div className="flex flex-wrap items-center gap-1.5 pl-1">
                {CATEGORY_TABS.filter((tab) => {
                  if (tab.id === 'all') return true;
                  const spec = MACRO_DOMAIN_TABS.find((d) => d.id === macroDomain);
                  return Boolean(spec?.categories.includes(tab.id));
                }).map((tab) => {
                  const active = selectedCategory === tab.id;
                  return (
                    <button
                      key={tab.id}
                      type="button"
                      onClick={() => setSelectedCategory(tab.id)}
                      className={cx(
                        'rounded-[4px] border px-2 py-1 font-mono text-[11px] cursor-pointer transition-colors',
                        active
                          ? 'border-accent-border bg-accent-surface text-accent font-semibold'
                          : 'border-border-soft bg-well text-muted hover:text-fg',
                      )}
                    >
                      {tab.label}
                    </button>
                  );
                })}
              </div>
            ) : null}
          </div>

          {/* Preset Grid */}
          {hubLoading && presets === null ? (
            <SkeletonRows rows={4} />
          ) : filteredPresets === null ? (
            <EmptyState
              icon={<Puzzle size={22} />}
              title="Chưa tải được danh mục Creative MCP Hub"
              hint="Nhấn Làm mới hoặc dùng nút + Gắn Custom MCP (stdio / HTTP) để kết nối thủ công."
            />
          ) : filteredPresets.length === 0 ? (
            <EmptyState
              icon={<Puzzle size={22} />}
              title="Không tìm thấy preset phù hợp bộ lọc"
              hint="Thử chuyển về tab Tất cả hoặc tắt bộ lọc Chỉ App có trên máy."
            />
          ) : (
            <div className="grid gap-3 md:grid-cols-2 min-w-0">
              {filteredPresets.map((preset) => {
                const mountedEntry = preset.mountedEntry ?? mountedById.get(preset.id);
                const isMounted = Boolean(preset.mounted || mountedEntry?.enabled);
                const liveCap = preset.hostCapabilityId
                  ? capabilityMap.get(preset.hostCapabilityId)
                  : undefined;
                const isDetectedOnHost = Boolean(
                  liveCap?.available || preset.hostDetection?.available,
                );
                const detectedVersion = liveCap?.version ?? preset.hostDetection?.version;
                const isBusy = busyMcpId === preset.id;
                const isPinging = pingingId === preset.id;
                const pingInfo = pingResults[preset.id];
                const isConfigOpen = openConfigPresetId === preset.id;
                const draft = getDraftForPreset(preset);
                const activeEndpointOrCmd =
                  preset.transport === 'http' || preset.transport === 'sse'
                    ? (mountedEntry?.url ?? preset.url ?? '')
                    : `${mountedEntry?.command ?? preset.command ?? ''} ${(mountedEntry?.args ?? preset.args ?? []).join(' ')}`.trim();

                return (
                  <article
                    key={preset.id}
                    className={cx(
                      'flex flex-col justify-between gap-3 rounded-[6px] border p-3.5 min-w-0 transition-colors',
                      isMounted
                        ? 'border-accent-border bg-panel-2'
                        : 'border-border bg-well hover:bg-panel-2',
                    )}
                  >
                    <div className="grid gap-2 min-w-0">
                      {/* Header Row */}
                      <div className="flex items-start justify-between gap-2 min-w-0">
                        <div className="flex items-center gap-2 min-w-0">
                          {categoryIcon(preset.category)}
                          <h3 className="m-0 text-sm font-semibold text-fg break-words min-w-0">
                            {preset.title}
                          </h3>
                        </div>
                        <a
                          href={preset.repoUrl}
                          target="_blank"
                          rel="noreferrer"
                          title={`Mở kho mã nguồn ${preset.title}`}
                          className="inline-flex items-center gap-1 shrink-0 rounded-[4px] border border-border bg-raised px-2 py-1 font-mono text-[10px] text-blue hover:bg-subtle"
                        >
                          <span>Repo</span>
                          <ExternalLink size={11} aria-hidden />
                        </a>
                      </div>

                      {/* Vietnamese + Technical Subtitles */}
                      <p className="m-0 text-xs text-fg leading-relaxed break-words">
                        {preset.subtitleVi}
                      </p>
                      <div className="rounded-[4px] border border-border-soft bg-panel px-2.5 py-1.5 min-w-0">
                        <Code className="text-[11px]">{activeEndpointOrCmd || preset.technicalSubtitle}</Code>
                      </div>

                      {/* Tactical Status & Architecture Badges */}
                      <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                        <span
                          className={cx(
                            'inline-flex items-center rounded-[4px] border px-1.5 py-0.5 font-mono text-[10px]',
                            preset.costTier === 'paid-api'
                              ? 'border-border bg-raised text-warn'
                              : preset.costTier === 'freemium'
                                ? 'border-border bg-raised text-fg'
                                : 'border-accent-border bg-accent-surface text-accent',
                          )}
                        >
                          {preset.costTier === 'paid-api'
                            ? 'CLOUD API'
                            : preset.costTier === 'freemium'
                              ? 'FREEMIUM'
                              : 'FREE LOCAL'}
                        </span>
                        <span
                          title="Chế độ Facade BM25 gom toàn bộ công cụ con vào 2 cổng <id>__list_tools + <id>__call_tool để bảo vệ giới hạn <=100 tools của Gemini"
                          className="inline-flex items-center rounded-[4px] border border-border bg-raised px-1.5 py-0.5 font-mono text-[10px] text-blue"
                        >
                          FACADE BM25 · 2 SLOTS
                        </span>
                        {isDetectedOnHost ? (
                          <span className="inline-flex items-center gap-1 rounded-[4px] border border-accent-border bg-accent-surface px-1.5 py-0.5 font-mono text-[10px] text-accent">
                            🟢 Đã phát hiện trên máy
                            {detectedVersion ? ` (${detectedVersion})` : ''}
                          </span>
                        ) : (
                          <span className="inline-flex items-center gap-1 rounded-[4px] border border-border bg-panel px-1.5 py-0.5 font-mono text-[10px] text-muted">
                            ⚪ Chạy độc lập / Chưa cài app
                          </span>
                        )}
                        {isMounted ? (
                          <span className="inline-flex items-center gap-1 rounded-[4px] border border-accent-border bg-accent-surface px-1.5 py-0.5 font-mono text-[10px] text-accent">
                            <Check size={10} aria-hidden />
                            Đang hoạt động
                          </span>
                        ) : null}
                      </div>
                    </div>

                    {/* Live DCC Companion Doctor & Sub-Tools Ping Result */}
                    {pingInfo ? (
                      <div
                        className={cx(
                          'grid gap-2 rounded-[6px] border p-3 text-xs animate-fade-in min-w-0',
                          pingInfo.companion.reachable
                            ? 'border-accent-border bg-accent-surface'
                            : 'border-warn-border bg-warn-surface',
                        )}
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span
                            className={cx(
                              'font-semibold',
                              pingInfo.companion.reachable ? 'text-accent' : 'text-warn',
                            )}
                          >
                            {pingInfo.companion.reachable ? '🟢 Kết nối Cầu nối Sẵn sàng' : '🟡 Cần bật Plugin trong Phần mềm'}
                          </span>
                          <Code className="text-[10px]">
                            {pingInfo.companion.endpoint} · {pingInfo.companion.latencyMs}ms
                          </Code>
                        </div>
                        <p className="m-0 text-fg leading-relaxed">
                          {pingInfo.companion.statusMessageVi}
                        </p>
                        {pingInfo.guide ? (
                          <ol className="m-0 pl-4 grid gap-1 text-[11px] text-secondary">
                            {pingInfo.guide.stepsVi.map((st) => (
                              <li key={st}>{st}</li>
                            ))}
                          </ol>
                        ) : null}
                        {pingInfo.subTools.length > 0 ? (
                          <div className="flex flex-wrap gap-1 pt-1 border-t border-border-soft">
                            <span className="font-mono text-[10px] text-accent">
                              Sub-tools ({pingInfo.subTools.length}):
                            </span>
                            {pingInfo.subTools.slice(0, 8).map((tName) => (
                              <Code key={tName} className="text-[10px]">
                                {tName}
                              </Code>
                            ))}
                          </div>
                        ) : null}
                      </div>
                    ) : null}

                    {/* Inline Endpoint / Env Config Disclosure */}
                    {isConfigOpen ? (
                      <div className="grid gap-2.5 rounded-[4px] border border-border bg-panel p-3 animate-fade-in min-w-0">
                        {preset.transport === 'http' || preset.transport === 'sse' ? (
                          <Field label="HTTP / SSE Endpoint URL">
                            <Input
                              value={draft.url}
                              onChange={(e) => updateDraftForPreset(preset, { url: e.target.value })}
                              placeholder={preset.url ?? 'http://127.0.0.1:8000/mcp'}
                            />
                          </Field>
                        ) : null}
                        <div className="grid gap-2 sm:grid-cols-2 min-w-0">
                          <Field label="Biến môi trường (Tên khóa)">
                            <Input
                              value={draft.envKey}
                              onChange={(e) => updateDraftForPreset(preset, { envKey: e.target.value })}
                              placeholder="COMFYUI_URL hoặc API_KEY"
                            />
                          </Field>
                          <Field label="Giá trị (Tự động che dấu 0600)">
                            <Input
                              type={
                                /key|token|secret|pass|auth/i.test(draft.envKey) ? 'password' : 'text'
                              }
                              value={draft.envVal}
                              onChange={(e) => updateDraftForPreset(preset, { envVal: e.target.value })}
                              placeholder="Nhập giá trị hoặc khóa…"
                            />
                          </Field>
                        </div>
                        {preset.transport === 'http' || preset.transport === 'sse' ? (
                          <Field label="Authorization Header (Tùy chọn)">
                            <Input
                              type="password"
                              value={draft.authHeader}
                              onChange={(e) =>
                                updateDraftForPreset(preset, { authHeader: e.target.value })
                              }
                              placeholder="Bearer ..."
                            />
                          </Field>
                        ) : null}
                        <div className="flex flex-wrap items-center justify-end gap-2">
                          <Button
                            size="sm"
                            variant="ghost"
                            onClick={() => setOpenConfigPresetId(null)}
                          >
                            Đóng
                          </Button>
                          <Button
                            size="sm"
                            variant="primary"
                            busy={isBusy}
                            onClick={() => void handleMountPreset(preset, true)}
                          >
                            <Check size={13} aria-hidden />
                            Lưu cấu hình & Kết nối
                          </Button>
                        </div>
                      </div>
                    ) : null}

                    {/* Card Footer Actions */}
                    <div className="flex flex-wrap items-center justify-between gap-2 pt-1 border-t border-border-soft min-w-0">
                      <span className="font-mono text-[10px] text-muted uppercase">
                        {preset.transport.toUpperCase()} · {preset.id}
                      </span>
                      <div className="flex flex-wrap items-center gap-1.5">
                        <Button
                          size="sm"
                          variant="subtle"
                          busy={isPinging}
                          onClick={() => void handlePingPreset(preset)}
                        >
                          <span>Test Ping / Hướng dẫn</span>
                        </Button>
                        <Button
                          size="sm"
                          variant="subtle"
                          disabled={isBusy}
                          onClick={() =>
                            setOpenConfigPresetId((cur) => (cur === preset.id ? null : preset.id))
                          }
                        >
                          {isConfigOpen ? 'Ẩn cấu hình' : 'URL / Env'}
                        </Button>
                        {isMounted ? (
                          <Button
                            size="sm"
                            variant="danger"
                            busy={isBusy}
                            onClick={() => void handleUnmountMcp(preset.id, preset.title)}
                          >
                            <Power size={13} aria-hidden />
                            Ngắt kết nối
                          </Button>
                        ) : (
                          <Button
                            size="sm"
                            variant="primary"
                            busy={isBusy}
                            onClick={() => void handleMountPreset(preset, false)}
                          >
                            ⚡ Kết nối 1-Chạm
                          </Button>
                        )}
                      </div>
                    </div>
                  </article>
                );
              })}
            </div>
          )}

          {/* Custom User-Mounted Child MCP Servers */}
          {customMountedEntries.length > 0 ? (
            <div className="grid gap-2.5 pt-2 border-t border-border min-w-0">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-mono text-[11px] uppercase tracking-wider text-muted">
                  Custom Child MCP Đang Gắn ({customMountedEntries.length})
                </span>
              </div>
              <div className="grid gap-2 md:grid-cols-2 min-w-0">
                {customMountedEntries.map((item) => {
                  const isBusy = busyMcpId === item.id;
                  const targetDesc =
                    item.transport === 'http' || item.transport === 'sse'
                      ? (item.url ?? '')
                      : `${item.command ?? ''} ${(item.args ?? []).join(' ')}`.trim();
                  return (
                    <div
                      key={item.id}
                      className="flex flex-wrap items-center justify-between gap-2.5 rounded-[6px] border border-accent-border bg-panel-2 p-3 min-w-0"
                    >
                      <div className="grid gap-1 min-w-0">
                        <div className="flex flex-wrap items-center gap-2 min-w-0">
                          <span className="text-xs font-semibold text-fg break-words">
                            {item.label}
                          </span>
                          <StatePill value={item.runtime?.state ?? (item.enabled ? 'running' : 'stopped')} />
                          {item.facade ? (
                            <span className="rounded-[4px] border border-border bg-raised px-1.5 py-0.5 font-mono text-[10px] text-blue">
                              FACADE BM25
                            </span>
                          ) : null}
                        </div>
                        <Code className="text-[11px]">
                          [{item.transport.toUpperCase()}] {targetDesc}
                        </Code>
                      </div>
                      <Button
                        size="sm"
                        variant="danger"
                        busy={isBusy}
                        onClick={() => void handleUnmountMcp(item.id, item.label)}
                      >
                        <Power size={13} aria-hidden />
                        Ngắt kết nối
                      </Button>
                    </div>
                  );
                })}
              </div>
            </div>
          ) : null}
        </div>
        <ErrorNote message={hubActionError ?? hubError} />
      </Card>

      {/* BOTTOM SECTION: Existing Installed Plugins & Marketplace Index (100% Contract Preserved) */}
      <Card
        title={tx('Plugin cục bộ đã cài đặt', 'Installed plugins')}
        hint={<span role="status">{installedCount}</span>}
      >
        {staleInstalled && installed.length > 0 ? (
          <p className="mt-0 text-sm text-muted">
            {tx('Làm mới thất bại. Trạng thái plugin có thể đã thay đổi.', 'Refresh failed. Plugin states may have changed.')}
          </p>
        ) : null}
        {plugins.loading ? (
          <SkeletonRows rows={2} />
        ) : installed === null ? (
          <EmptyState
            icon={<Puzzle size={22} />}
            title={tx('Không tải được danh sách plugin đã cài', 'Installed plugin list unavailable')}
          />
        ) : (
          <DataTable
            head={[
              tx('Plugin', 'Plugin'),
              tx('Phiên bản', 'Version'),
              tx('Trạng thái', 'State'),
              tx('Thao tác', 'Action'),
            ]}
            rows={installed.map((p) => [
              <Code key="id">{p.id}</Code>,
              <Code key="v">{p.version ?? '—'}</Code>,
              <StatePill key="s" value={p.enabled ? 'enabled' : 'disabled'} />,
              <Button
                key="a"
                size="sm"
                variant={p.enabled ? 'danger' : 'primary'}
                disabled={action.busy}
                onClick={() =>
                  void action
                    .run(`/plugins/${encodeURIComponent(p.id)}/${p.enabled ? 'disable' : 'enable'}`)
                    .then((ok) => {
                      if (ok) {
                        plugins.reload();
                        toast('success', `${p.id} ${p.enabled ? 'disabled' : 'enabled'}`);
                      }
                    })
                }
              >
                {p.enabled ? tx('Tắt', 'Disable') : tx('Bật', 'Enable')}
              </Button>,
            ])}
            empty={
              <EmptyState
                icon={<Puzzle size={22} />}
                title={
                  staleInstalled
                    ? tx('Danh sách plugin gần nhất đang trống', 'Last known plugin list was empty')
                    : tx('Chưa cài đặt plugin cục bộ nào', 'No plugins installed')
                }
              />
            }
          />
        )}
        <ErrorNote message={action.error ?? plugins.error} />
      </Card>

      <Card
        title={tx('Danh mục Marketplace', 'Marketplace index')}
        hint={tx(
          'Trạng thái cài đặt và công cụ thực tế không được xác minh tại bảng này.',
          'Installation and tool availability are not checked here.',
        )}
      >
        {staleIndex ? (
          <p role="status" className="mt-0 text-sm text-muted">
            {tx('Danh mục ghi nhận gần nhất. Lần làm mới vừa rồi thất bại.', 'Last known index. The latest refresh failed.')}
          </p>
        ) : null}
        {entries === null && market.loading ? (
          <SkeletonRows rows={2} />
        ) : entries === null ? (
          <EmptyState
            icon={<Puzzle size={22} />}
            title={tx('Không tải được danh mục Marketplace', 'Marketplace index unavailable')}
          />
        ) : (
          <DataTable
            head={[
              tx('Gói', 'Package'),
              tx('Nhà phát hành', 'Publisher'),
              tx('Phiên bản', 'Version'),
              tx('Kiểm duyệt', 'Moderation'),
              tx('Độ tin cậy', 'Index trust'),
            ]}
            rows={entries.map((e) => [
              <Code key="id">{e.id}</Code>,
              <Code key="p">{e.publisher}</Code>,
              <Code key="v">{e.version}</Code>,
              e.moderation,
              e.trust,
            ])}
            empty={
              <EmptyState
                icon={<Puzzle size={22} />}
                title={
                  staleIndex
                    ? tx('Danh mục gần nhất đang trống', 'Last known index was empty')
                    : tx('Danh mục Marketplace đang trống', 'Marketplace index is empty')
                }
                hint={
                  staleIndex
                    ? undefined
                    : tx('Đồng bộ danh mục để duyệt các gói mở rộng.', 'Sync an index to browse package listings.')
                }
              />
            }
          />
        )}
      </Card>

      {/* Modal: + Gắn Custom MCP (stdio / HTTP) */}
      <Modal
        open={customModalOpen}
        title="Gắn Custom Child MCP Server (stdio / HTTP / SSE)"
        size="lg"
        onClose={() => {
          if (!customBusy) setCustomModalOpen(false);
        }}
      >
        <div className="grid gap-3.5 min-w-0">
          <Banner tone="info">
            Cấu hình được lưu bảo mật quyền <Code>0600</Code> tại <Code>.folderforge/mcp-hub.json</Code>. Khóa API trong <Code>env</Code> / <Code>headers</Code> luôn được che dấu thành <Code>••••xxxx</Code> khi hiển thị trên trình duyệt.
          </Banner>

          <div className="grid gap-3 sm:grid-cols-2 min-w-0">
            <Field label="Tên hiển thị">
              <Input
                value={customLabel}
                onChange={(e) => setCustomLabel(e.target.value)}
                placeholder="Ví dụ: Spine 2D Rigging MCP"
              />
            </Field>
            <Field label="ID định danh (Tùy chọn, không chứa __)">
              <Input
                value={customId}
                onChange={(e) => setCustomId(e.target.value)}
                placeholder="Tự sinh từ tên nếu để trống (vd: spine-2d-mcp)"
              />
            </Field>
          </div>

          <Field label="Giao thức kết nối (Transport)">
            <Select
              value={customTransport}
              onChange={(e) => setCustomTransport(e.target.value as CreativeMcpTransport)}
            >
              <option value="stdio">stdio — Khởi chạy tiến trình cục bộ (npx / uvx / binary)</option>
              <option value="http">http — Streamable HTTP MCP Endpoint</option>
              <option value="sse">sse — Server-Sent Events MCP Endpoint</option>
            </Select>
          </Field>

          {customTransport === 'stdio' ? (
            <div className="grid gap-3 sm:grid-cols-[160px_minmax(0,1fr)] min-w-0">
              <Field label="Command">
                <Input
                  value={customCommand}
                  onChange={(e) => setCustomCommand(e.target.value)}
                  placeholder="npx hoặc uvx"
                />
              </Field>
              <Field label="Tham số dòng lệnh (Args)">
                <Input
                  value={customArgs}
                  onChange={(e) => setCustomArgs(e.target.value)}
                  placeholder="-y @scope/mcp-server --port 9000"
                />
              </Field>
            </div>
          ) : (
            <div className="grid gap-3 min-w-0">
              <Field label="Endpoint URL (HTTP / HTTPS)">
                <Input
                  value={customUrl}
                  onChange={(e) => setCustomUrl(e.target.value)}
                  placeholder="http://127.0.0.1:8080/mcp"
                />
              </Field>
              <Field label="Authorization Header (Tùy chọn)">
                <Input
                  type="password"
                  value={customAuthHeader}
                  onChange={(e) => setCustomAuthHeader(e.target.value)}
                  placeholder="Bearer sk-..."
                />
              </Field>
            </div>
          )}

          <Field label="Biến môi trường bổ sung (Mỗi dòng KEY=VALUE, tùy chọn)">
            <textarea
              rows={3}
              value={customEnvText}
              onChange={(e) => setCustomEnvText(e.target.value)}
              placeholder={'API_KEY=sk-live-...\nCUSTOM_PORT=8188'}
              className="w-full min-w-0 resize-y rounded-[4px] border border-border bg-well px-3 py-2 font-mono text-xs text-fg placeholder:text-muted focus:border-accent-border focus:outline-none"
            />
          </Field>

          <label className="flex items-start gap-2.5 rounded-[4px] border border-border bg-well p-3 cursor-pointer min-w-0">
            <input
              type="checkbox"
              checked={customFacade}
              onChange={(e) => setCustomFacade(e.target.checked)}
              className="mt-0.5 shrink-0"
            />
            <span className="text-xs text-fg break-words min-w-0">
              <strong>Bật Facade BM25 (Khuyên dùng)</strong> — Gom toàn bộ công cụ của server vào 2 tool cổng (<Code>__list_tools</Code> + <Code>__call_tool</Code>) để không vượt trần 100 tools của Gemini Enterprise.
            </span>
          </label>

          <ErrorNote message={customError} />

          <div className="flex flex-wrap items-center justify-end gap-2 pt-2 border-t border-border">
            <Button
              variant="subtle"
              disabled={customBusy}
              onClick={() => setCustomModalOpen(false)}
            >
              Hủy
            </Button>
            <Button
              variant="primary"
              busy={customBusy}
              onClick={() => void handleSubmitCustomMcp()}
            >
              <Plug size={14} aria-hidden />
              Gắn & Kích hoạt MCP
            </Button>
          </div>
        </div>
      </Modal>
    </div>
  );
}
