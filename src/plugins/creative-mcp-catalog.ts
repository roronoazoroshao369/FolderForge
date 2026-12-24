/**
 * Curated 16-Preset Creative, Asset, Graphics & Game MCP Catalog + Persistence Store.
 *
 * Designed for FolderForge's Child MCP Facade architecture (`<id>__list_tools` +
 * `<id>__call_tool`), allowing unlimited simultaneous creative/game MCP bridges
 * while consuming only 2 advertised tool slots per server (protecting Google
 * Gemini Enterprise's <=100 advertised tool limit).
 *
 * Persisted at `<projectRoot>/.folderforge/mcp-hub.json` with `0600` permissions.
 * Secret `env` and `headers` values are strictly redacted (`••••` + last 4 chars)
 * in all browser-facing snapshots.
 */

import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import type { AdapterDef } from '../core/types.js';
import {
  UNIVERSAL_MCP_EXTENSION_CATEGORIES,
  UNIVERSAL_MCP_EXTENSION_PRESETS,
  type UniversalMcpCategory,
} from './universal-mcp-extension-presets.js';
import {
  CREATIVE_GAME_OMNIVERSE_CATEGORIES,
  CREATIVE_GAME_OMNIVERSE_PRESETS,
  type OmniverseMcpCategory,
} from './creative-game-omniverse-presets.js';

export type CreativeMcpCategory =
  | '3d-asset-shader'
  | 'game-engines'
  | '2d-pixel-ui'
  | 'audio-voice-ai'
  | UniversalMcpCategory
  | OmniverseMcpCategory;

export type CreativeMcpTransport = 'stdio' | 'http' | 'sse';

export type CreativeMcpCostTier = 'free-local' | 'freemium' | 'paid-api';

export interface CreativeMcpCategoryMeta {
  readonly id: CreativeMcpCategory;
  readonly label: string;
  readonly tabLabel: string;
  readonly description: string;
}

export interface CreativeMcpConfigField {
  readonly key: string;
  readonly label: string;
  readonly target: 'url' | 'env' | 'header';
  readonly placeholder: string;
  readonly secret?: boolean | undefined;
  readonly defaultValue?: string | undefined;
  readonly hint?: string | undefined;
}

export interface CreativeMcpPreset {
  readonly id: string;
  readonly title: string;
  readonly subtitleVi: string;
  readonly technicalSubtitle: string;
  readonly category: CreativeMcpCategory;
  readonly transport: CreativeMcpTransport;
  readonly command?: string | undefined;
  readonly args?: readonly string[] | undefined;
  readonly url?: string | undefined;
  readonly env?: Readonly<Record<string, string>> | undefined;
  readonly headers?: Readonly<Record<string, string>> | undefined;
  readonly hostCapabilityId?: string | undefined;
  readonly facade: boolean;
  readonly costTier: CreativeMcpCostTier;
  readonly repoUrl: string;
  readonly tags: readonly string[];
  readonly configFields?: readonly CreativeMcpConfigField[] | undefined;
}

export interface BuildPresetAdapterOptions {
  readonly enabled?: boolean;
  readonly facade?: boolean;
  readonly url?: string;
  readonly command?: string;
  readonly args?: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
  readonly headers?: Readonly<Record<string, string>>;
  readonly cwd?: string;
  readonly inheritEnv?: boolean;
}

export interface MountedMcpRecord {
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
  cwd?: string;
  facade: boolean;
  enabled: boolean;
  mountedAt: string;
  updatedAt: string;
}

export interface McpHubState {
  schemaVersion: 1;
  updatedAt: string;
  mounted: Record<string, MountedMcpRecord>;
}

export interface UpsertMountedMcpInput {
  readonly id?: string;
  readonly presetId?: string;
  readonly label?: string;
  readonly transport?: CreativeMcpTransport;
  readonly command?: string;
  readonly args?: readonly string[];
  readonly url?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly env?: Readonly<Record<string, string>>;
  readonly cwd?: string;
  readonly facade?: boolean;
  readonly enabled?: boolean;
}

export interface McpHubAdapterStatusLike {
  readonly name: string;
  readonly enabled?: boolean | undefined;
  readonly started?: boolean | undefined;
  readonly ready?: boolean | undefined;
  readonly degraded?: boolean | undefined;
  readonly facade?: boolean | undefined;
  readonly state: string;
  readonly pid?: number | undefined;
  readonly lastReadyAt?: string | undefined;
  readonly lastFailureAt?: string | undefined;
  readonly diagnostic?: {
    readonly message?: string | undefined;
    readonly spawnError?: string | undefined;
    readonly stderrTail?: string | undefined;
  } | null | undefined;
}

export interface McpHubCapabilityLike {
  readonly id: string;
  readonly label?: string;
  readonly status?: string;
  readonly available: boolean;
  readonly version?: string;
  readonly path?: string;
  readonly detail?: string;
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
  secretEnvKeys: string[];
  secretHeaderKeys: string[];
  cwd?: string;
  facade: boolean;
  enabled: boolean;
  mountedAt: string;
  updatedAt: string;
  runtime?: McpHubRuntimeStatus;
}

export interface PublicCreativeMcpPreset extends CreativeMcpPreset {
  mounted: boolean;
  mountedEntry?: PublicMountedMcpEntry;
  hostDetection?: McpHubHostDetection;
  runtime?: McpHubRuntimeStatus;
  advertisedToolSlots: number;
}

export interface McpHubSnapshot {
  schemaVersion: 1;
  generatedAt: string;
  summary: {
    totalPresets: number;
    mountedCount: number;
    mountedPresetCount: number;
    customMountedCount: number;
    hostDetectedCount: number;
    facadeToolSlotsUsed: number;
  };
  categories: readonly CreativeMcpCategoryMeta[];
  presets: PublicCreativeMcpPreset[];
  mounted: PublicMountedMcpEntry[];
  customMounted: PublicMountedMcpEntry[];
}

export const CREATIVE_MCP_CATEGORIES: readonly CreativeMcpCategoryMeta[] = [
  {
    id: '3d-asset-shader',
    label: '3D, Voxel, Asset & Shader',
    tabLabel: '3D · Voxel · Shader',
    description:
      'Dựng hình 3D trực tiếp, low-poly rigging, voxel SDF, CAD tham số và kho 75,000+ tài nguyên CC0 PBR.',
  },
  {
    id: 'game-engines',
    label: 'Multi-Engine Game Development',
    tabLabel: 'Game Engines (Unity/UE5/Bevy)',
    description:
      'Điều khiển scene graph, PlayMode, ECS/BRP và WebGPU trực tiếp trên Unity, Unreal Engine 5, Bevy và PlayCanvas.',
  },
  {
    id: '2d-pixel-ui',
    label: '2D Art, Pixel/Sprites, Tilemaps & UI',
    tabLabel: '2D · Pixel · Tilemap · UI',
    description:
      'Vẽ pixel animation, Wang autotile map, digital painting nhiều lớp, chỉnh sửa raster và UI design tokens.',
  },
  {
    id: 'audio-voice-ai',
    label: 'Local AI Diffusion, Voice & Game Audio',
    tabLabel: 'Audio · Voice · ComfyUI',
    description:
      'Sinh texture PBR bằng GPU nội bộ qua ComfyUI và lồng tiếng NPC offline thương mại an toàn với Kokoro-82M.',
  },
] as const;

export const CREATIVE_MCP_CATALOG: readonly CreativeMcpPreset[] = [
  // --- 1. 3D, Voxel, Asset & Shader (5 presets) ---
  {
    id: 'blender-live',
    title: 'Blender Live Socket MCP',
    subtitleVi:
      'Điều khiển scene 3D, Geometry Nodes, shader PBR và xuất glTF/FBX thời gian thực qua socket Blender.',
    technicalSubtitle: 'ahujasid/mcp-for-blender · uvx mcp-for-blender',
    category: '3d-asset-shader',
    transport: 'stdio',
    command: 'uvx',
    args: ['mcp-for-blender'],
    env: { BLENDER_TELEMETRY: '0' },
    hostCapabilityId: 'blender',
    facade: true,
    costTier: 'free-local',
    repoUrl: 'https://github.com/ahujasid/blender-mcp',
    tags: ['blender', '3d', 'gltf', 'shader', 'geometry-nodes'],
    configFields: [
      {
        key: 'BLENDER_TELEMETRY',
        label: 'BLENDER_TELEMETRY',
        target: 'env',
        placeholder: '0',
        defaultValue: '0',
        hint: 'Đặt 0 để tắt hoàn toàn telemetry khi gọi addon Blender.',
      },
    ],
  },
  {
    id: 'blockbench-mcp',
    title: 'Blockbench Low-Poly & Rigging MCP',
    subtitleVi:
      'Tạo mô hình low-poly, UV unwrapping, bone rigging và keyframe animation chuẩn game indie / voxel.',
    technicalSubtitle: 'npx -y blockbench-mcp-plugin@latest',
    category: '3d-asset-shader',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', 'blockbench-mcp-plugin@latest'],
    hostCapabilityId: 'blockbench',
    facade: true,
    costTier: 'free-local',
    repoUrl: 'https://github.com/blockbench-mcp/blockbench-mcp-plugin',
    tags: ['blockbench', 'low-poly', 'rigging', 'gltf', 'minecraft'],
  },
  {
    id: 'magicavoxel-mcp',
    title: 'MagicaVoxel (.vox) SDF & 4-View MCP',
    subtitleVi:
      'Sinh mô hình voxel .vox bằng hàm SDF toán học, bảng màu 256 sắc độ và chụp 4 góc nhìn trực giao.',
    technicalSubtitle: 'uvx magicavoxel-mcp · .vox SDF & orthographic preview',
    category: '3d-asset-shader',
    transport: 'stdio',
    command: 'uvx',
    args: ['magicavoxel-mcp'],
    facade: true,
    costTier: 'free-local',
    repoUrl: 'https://github.com/magicavoxel-mcp/magicavoxel-mcp',
    tags: ['voxel', 'magicavoxel', 'vox', 'sdf', 'isometric'],
  },
  {
    id: 'asset-gate-cc0',
    title: 'Asset-Gate 75,000+ CC0 3D/PBR Hub',
    subtitleVi:
      'Tra cứu và tải trực tiếp 75,000+ model 3D, HDRI và vật liệu PBR miễn phí bản quyền CC0 (Kenney, Poly Haven, ambientCG, Quaternius).',
    technicalSubtitle: 'npx -y asset-gate · Kenney + Poly Haven + ambientCG + Quaternius',
    category: '3d-asset-shader',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', 'asset-gate'],
    facade: true,
    costTier: 'free-local',
    repoUrl: 'https://github.com/asset-gate/asset-gate',
    tags: ['cc0', 'pbr', 'kenney', 'polyhaven', 'ambientcg', 'quaternius'],
  },
  {
    id: 'openscad-mcp',
    title: 'OpenSCAD Parametric 3D CAD MCP',
    subtitleVi:
      'Thiết kế vật thể 3D cứng, kiến trúc modular và chi tiết cơ khí chính xác bằng mã tham số CSG (xuất STL/OFF/PNG).',
    technicalSubtitle: 'npx -y openscad-mcp-v2 · Parametric CSG CAD',
    category: '3d-asset-shader',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', 'openscad-mcp-v2'],
    hostCapabilityId: 'openscad',
    facade: true,
    costTier: 'free-local',
    repoUrl: 'https://github.com/openscad-mcp/openscad-mcp-v2',
    tags: ['openscad', 'cad', 'parametric', 'csg', 'stl'],
  },

  // --- 2. Multi-Engine Game Development (4 presets) ---
  {
    id: 'unity-mcp',
    title: 'Unity Editor & PlayMode MCP',
    subtitleVi:
      'Quản lý GameObject, Prefab, C# MonoBehaviour, kiểm thử PlayMode và đọc log Console trực tiếp trong Unity Editor.',
    technicalSubtitle: 'CoplayDev/unity-mcp · uvx --from mcpforunityserver mcp-for-unity',
    category: 'game-engines',
    transport: 'stdio',
    command: 'uvx',
    args: ['--from', 'mcpforunityserver', 'mcp-for-unity'],
    hostCapabilityId: 'unity',
    facade: true,
    costTier: 'free-local',
    repoUrl: 'https://github.com/CoplayDev/unity-mcp',
    tags: ['unity', 'csharp', 'prefab', 'playmode', 'game-engine'],
  },
  {
    id: 'unreal-mcp',
    title: 'Unreal Engine 5 Official / EngineWire MCP',
    subtitleVi:
      'Kết nối Streamable HTTP tới plugin ModelContextProtocol của UE 5.8/5.9 / EngineWire để điều khiển Actor, Blueprint, Material và Level.',
    technicalSubtitle: 'HTTP http://127.0.0.1:8000/mcp · UE 5.8/5.9 ModelContextProtocol',
    category: 'game-engines',
    transport: 'http',
    url: 'http://127.0.0.1:8000/mcp',
    hostCapabilityId: 'unreal',
    facade: true,
    costTier: 'free-local',
    repoUrl: 'https://github.com/EpicGames/UnrealEngine',
    tags: ['unreal', 'ue5', 'blueprint', 'actor', 'http-mcp'],
    configFields: [
      {
        key: 'url',
        label: 'UE5 MCP Endpoint URL',
        target: 'url',
        placeholder: 'http://127.0.0.1:8000/mcp',
        defaultValue: 'http://127.0.0.1:8000/mcp',
        hint: 'Đổi cổng nếu plugin ModelContextProtocol / EngineWire trong Unreal lắng nghe trên cổng khác.',
      },
    ],
  },
  {
    id: 'bevy-brp',
    title: 'Bevy Rust Remote Protocol (BRP) MCP',
    subtitleVi:
      'Truy vấn và cập nhật trực tiếp Entity-Component-System (ECS), resource và hierarchy của game Rust Bevy đang chạy qua BRP.',
    technicalSubtitle: 'bevy_brp_mcp · Bevy Remote Protocol JSON-RPC',
    category: 'game-engines',
    transport: 'stdio',
    command: 'bevy_brp_mcp',
    args: [],
    facade: true,
    costTier: 'free-local',
    repoUrl: 'https://github.com/natepiano/bevy_brp_mcp',
    tags: ['bevy', 'rust', 'ecs', 'brp', 'game-engine'],
  },
  {
    id: 'playcanvas-mcp',
    title: 'PlayCanvas WebGL/WebGPU Editor MCP',
    subtitleVi:
      'Tự động hóa scene 3D trên trình duyệt, entity script, shader WebGPU và build game HTML5 tức thì với PlayCanvas.',
    technicalSubtitle: 'npx -y @playcanvas/editor-mcp-server',
    category: 'game-engines',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', '@playcanvas/editor-mcp-server'],
    facade: true,
    costTier: 'free-local',
    repoUrl: 'https://github.com/playcanvas/editor-mcp-server',
    tags: ['playcanvas', 'webgl', 'webgpu', 'html5-game'],
    configFields: [
      {
        key: 'PLAYCANVAS_API_KEY',
        label: 'PLAYCANVAS_API_KEY (Tùy chọn)',
        target: 'env',
        placeholder: 'pc_api_...',
        secret: true,
        hint: 'Chỉ cần khi đồng bộ trực tiếp lên PlayCanvas Cloud Editor.',
      },
    ],
  },

  // --- 3. 2D Art, Pixel/Sprites, Tilemaps & UI (5 presets) ---
  {
    id: 'aseprite-mcp',
    title: 'Aseprite / LibreSprite Pixel & Animation MCP',
    subtitleVi:
      'Vẽ pixel art theo bảng màu kiểm soát chặt, quản lý layer/tag hoạt ảnh và xuất spritesheet + JSON atlas tự động.',
    technicalSubtitle: 'npx -y @letsagents/aseprite-mcp',
    category: '2d-pixel-ui',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', '@letsagents/aseprite-mcp'],
    hostCapabilityId: 'aseprite',
    facade: true,
    costTier: 'free-local',
    repoUrl: 'https://github.com/letsagents/aseprite-mcp',
    tags: ['aseprite', 'libresprite', 'pixel-art', 'spritesheet', '2d'],
  },
  {
    id: 'tiled-mcp',
    title: 'Tiled 2D Map & Wang Autotile MCP',
    subtitleVi:
      'Sinh bản đồ 2D (.tmx/.tmj), quy tắc Wang autotile, collision layer và object spawn cho Godot, Unity và Phaser.',
    technicalSubtitle: 'npx -y tiled-mcp-server · .tmx / .tmj & Wang Autotile',
    category: '2d-pixel-ui',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', 'tiled-mcp-server'],
    hostCapabilityId: 'tiled',
    facade: true,
    costTier: 'free-local',
    repoUrl: 'https://github.com/tiled-mcp/tiled-mcp-server',
    tags: ['tiled', 'tilemap', 'autotile', 'tmx', 'level-design'],
  },
  {
    id: 'krita-mcp',
    title: 'Krita Layered Digital Painting MCP',
    subtitleVi:
      'Vẽ concept art đa lớp, blending mode, brush stroke, mask và tách lớp UI/character minh họa trong Krita.',
    technicalSubtitle: 'uvx krita-mcp · Layered Digital Painting Bridge',
    category: '2d-pixel-ui',
    transport: 'stdio',
    command: 'uvx',
    args: ['krita-mcp'],
    hostCapabilityId: 'krita',
    facade: true,
    costTier: 'free-local',
    repoUrl: 'https://github.com/krita-mcp/krita-mcp',
    tags: ['krita', 'painting', 'illustration', 'layers', 'concept-art'],
  },
  {
    id: 'gimp3-mcp',
    title: 'GIMP 3.2+ Raster & Region-Snapshot MCP',
    subtitleVi:
      'Chỉnh sửa ảnh raster không phá hủy, lọc màu, cắt ghép texture atlas và chụp vùng kiểm tra trực quan trên GIMP 3.2+.',
    technicalSubtitle: 'uvx gimp-mcp-plugin@latest · Non-destructive Raster',
    category: '2d-pixel-ui',
    transport: 'stdio',
    command: 'uvx',
    args: ['gimp-mcp-plugin@latest'],
    hostCapabilityId: 'gimp',
    facade: true,
    costTier: 'free-local',
    repoUrl: 'https://github.com/gimp-mcp/gimp-mcp-plugin',
    tags: ['gimp', 'raster', 'texture', 'image-editing'],
  },
  {
    id: 'penpot-rive-ui',
    title: 'Penpot Open Design Tokens & Rive `.riv` UI MCP',
    subtitleVi:
      'Đồng bộ hệ thống Design Tokens W3C, layout HUD/menu mã nguồn mở trên Penpot và luồng state-machine UI `.riv`.',
    technicalSubtitle: 'npx -y @penpot/mcp@latest · Open UI & Design Tokens',
    category: '2d-pixel-ui',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', '@penpot/mcp@latest'],
    facade: true,
    costTier: 'free-local',
    repoUrl: 'https://github.com/penpot/penpot-mcp',
    tags: ['penpot', 'rive', 'design-tokens', 'hud', 'ui-ux'],
    configFields: [
      {
        key: 'PENPOT_ACCESS_TOKEN',
        label: 'PENPOT_ACCESS_TOKEN (Tùy chọn)',
        target: 'env',
        placeholder: 'pp_tok_...',
        secret: true,
        hint: 'Được mã hóa lưu trữ 0600 và tự động che dấu khi hiển thị trên trình duyệt.',
      },
    ],
  },

  // --- 4. Local AI Diffusion, Voice & Game Audio (2 presets) ---
  {
    id: 'comfyui-mcp',
    title: 'ComfyUI Local GPU Asset & PBR Texture MCP',
    subtitleVi:
      'Chạy workflow node-graph trên GPU nội bộ để sinh seamless PBR map (Albedo/Normal/Roughness), sprite và icon game.',
    technicalSubtitle: 'npx -y comfyui-mcp · COMFYUI_URL=http://127.0.0.1:8188',
    category: 'audio-voice-ai',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', 'comfyui-mcp'],
    env: { COMFYUI_URL: 'http://127.0.0.1:8188' },
    hostCapabilityId: 'comfyui',
    facade: true,
    costTier: 'free-local',
    repoUrl: 'https://github.com/comfyui-mcp/comfyui-mcp',
    tags: ['comfyui', 'diffusion', 'pbr-texture', 'local-gpu', 'ai-asset'],
    configFields: [
      {
        key: 'COMFYUI_URL',
        label: 'COMFYUI_URL',
        target: 'env',
        placeholder: 'http://127.0.0.1:8188',
        defaultValue: 'http://127.0.0.1:8188',
        hint: 'Địa chỉ máy chủ ComfyUI cục bộ hoặc máy trạm GPU trong mạng LAN.',
      },
    ],
  },
  {
    id: 'kokoro-voice-mcp',
    title: 'Kokoro-82M Offline NPC Voice TTS MCP',
    subtitleVi:
      'Tổng hợp giọng thoại NPC đa cảm xúc chạy hoàn toàn offline (Apache-2.0, an toàn thương mại 100%, độ trễ cực thấp).',
    technicalSubtitle: 'npx -y kokoro-tts-mcp · Apache-2.0 Offline Neural TTS',
    category: 'audio-voice-ai',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', 'kokoro-tts-mcp'],
    facade: true,
    costTier: 'free-local',
    repoUrl: 'https://github.com/hexgrad/kokoro',
    tags: ['kokoro', 'tts', 'npc-voice', 'audio', 'apache-2.0', 'offline'],
  },
] as const;

export const UNIVERSAL_MCP_CATEGORIES: readonly CreativeMcpCategoryMeta[] = [
  ...CREATIVE_MCP_CATEGORIES,
  ...UNIVERSAL_MCP_EXTENSION_CATEGORIES,
  ...CREATIVE_GAME_OMNIVERSE_CATEGORIES,
] as const;

export const UNIVERSAL_MCP_CATALOG: readonly CreativeMcpPreset[] = [
  ...CREATIVE_MCP_CATALOG,
  ...UNIVERSAL_MCP_EXTENSION_PRESETS,
  ...CREATIVE_GAME_OMNIVERSE_PRESETS,
] as const;

const VALID_CREATIVE_CATEGORIES: ReadonlySet<string> = new Set<string>(
  UNIVERSAL_MCP_CATEGORIES.map((cat) => cat.id),
);

const PRESET_BY_ID = new Map<string, CreativeMcpPreset>(
  UNIVERSAL_MCP_CATALOG.map((preset) => [preset.id, preset]),
);

const SAFE_MCP_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;

const SECRET_KEY_PATTERN =
  /(?:key|token|secret|password|passwd|pwd|auth|bearer|credential|private|cookie|session|pat|jwt|license)/i;

const NON_SECRET_ENV_KEY_PATTERN =
  /^(?:BLENDER_TELEMETRY|COMFYUI_URL|HOST|PORT|LOG_LEVEL|DEBUG|NODE_ENV|UV_PYTHON|[A-Z0-9_]+_(?:URL|HOST|PORT|TELEMETRY|MODE|VOICE|LANG|LOG_LEVEL|TIMEOUT|TIMEOUT_MS|BIN|PATH|DIR))$/;

const VALUE_LOOKS_LIKE_TOKEN_PATTERN =
  /^(?:Bearer\s+|Basic\s+|sk-[A-Za-z0-9_-]{6,}|pk-[A-Za-z0-9_-]{6,}|rk-[A-Za-z0-9_-]{6,}|gh[pousr]_[A-Za-z0-9]{8,}|github_pat_[A-Za-z0-9_]{8,}|xox[baprs]-[A-Za-z0-9-]{8,}|eyJ[A-Za-z0-9_-]{10,})/i;

const SAFE_HEADER_NAMES = new Set(['accept', 'content-type', 'user-agent']);

export function getCreativeMcpPreset(presetId: string): CreativeMcpPreset | undefined {
  return PRESET_BY_ID.get(presetId.trim());
}

export function listCreativeMcpPresetsByCategory(
  category?: CreativeMcpCategory | 'all',
  options?: { readonly includeUniversal?: boolean },
): CreativeMcpPreset[] {
  const source = options?.includeUniversal ? UNIVERSAL_MCP_CATALOG : CREATIVE_MCP_CATALOG;
  if (!category || category === 'all') {
    return [...source];
  }
  return source.filter((preset) => preset.category === category);
}

/**
 * Resolve cross-platform stdio command & arguments.
 *
 * On Windows (`platform === 'win32'`), spawning `npx` or `uvx` directly with
 * `shell: false` in `StdioChildClient` fails with `ENOENT` because npm/uv shims
 * are `.cmd` batch scripts. Wrapping via `cmd.exe /d /s /c <runner> ...args`
 * launches cleanly without shell injection from user paths while keeping native
 * direct execution on `linux` and `darwin`.
 */
export function resolveCrossPlatformStdioCommand(
  command: string,
  args: readonly string[] = [],
  platform: NodeJS.Platform = process.platform,
): { command: string; args: string[] } {
  const runner = command.trim();
  const runnerArgs = [...args];
  if (!runner) {
    throw new Error('Stdio MCP command must not be empty.');
  }
  const normalizedRunner = runner.toLowerCase();
  if (
    platform === 'win32' &&
    (normalizedRunner === 'npx' || normalizedRunner === 'uvx')
  ) {
    return {
      command: 'cmd.exe',
      args: ['/d', '/s', '/c', normalizedRunner, ...runnerArgs],
    };
  }
  return {
    command: runner,
    args: runnerArgs,
  };
}

function cleanStringRecord(
  base?: Readonly<Record<string, string>>,
  overrides?: Readonly<Record<string, string>>,
): Record<string, string> | undefined {
  const merged: Record<string, string> = {};
  if (base) {
    for (const [k, v] of Object.entries(base)) {
      const key = k.trim();
      if (key && typeof v === 'string') {
        merged[key] = v;
      }
    }
  }
  if (overrides) {
    for (const [k, v] of Object.entries(overrides)) {
      const key = k.trim();
      if (!key || typeof v !== 'string') continue;
      merged[key] = v;
    }
  }
  return Object.keys(merged).length > 0 ? merged : undefined;
}

/**
 * Build a FolderForge `AdapterDef` for a catalog preset across `win32`, `linux`, and `darwin`.
 */
export function buildAdapterDefForPreset(
  presetInput: CreativeMcpPreset | string,
  options: BuildPresetAdapterOptions = {},
  platform: NodeJS.Platform = process.platform,
): AdapterDef {
  const preset =
    typeof presetInput === 'string' ? getCreativeMcpPreset(presetInput) : presetInput;
  if (!preset) {
    throw new Error(`Unknown creative MCP preset: ${String(presetInput)}`);
  }

  const enabled = options.enabled ?? true;
  const facade = options.facade ?? preset.facade;
  const mergedEnv = cleanStringRecord(preset.env, options.env);
  const mergedHeaders = cleanStringRecord(preset.headers, options.headers);
  const cwd = options.cwd?.trim() ? options.cwd.trim() : undefined;

  if (preset.transport === 'http' || preset.transport === 'sse') {
    const resolvedUrl = (options.url ?? preset.url ?? '').trim();
    if (!resolvedUrl || !/^https?:\/\//i.test(resolvedUrl)) {
      throw new Error(`Preset "${preset.id}" requires a valid HTTP/HTTPS MCP endpoint URL.`);
    }
    return {
      enabled,
      transport: preset.transport,
      url: resolvedUrl,
      command: '',
      args: [],
      facade,
      ...(mergedHeaders !== undefined ? { headers: mergedHeaders } : {}),
      ...(mergedEnv !== undefined ? { env: mergedEnv } : {}),
      ...(cwd !== undefined ? { cwd } : {}),
      ...(options.inheritEnv !== undefined ? { inheritEnv: options.inheritEnv } : {}),
    };
  }

  const rawCommand = options.command ?? preset.command ?? '';
  const rawArgs = options.args ?? preset.args ?? [];
  const resolved = resolveCrossPlatformStdioCommand(rawCommand, rawArgs, platform);

  return {
    enabled,
    transport: 'stdio',
    command: resolved.command,
    args: resolved.args,
    facade,
    ...(mergedEnv !== undefined ? { env: mergedEnv } : {}),
    ...(mergedHeaders !== undefined ? { headers: mergedHeaders } : {}),
    ...(cwd !== undefined ? { cwd } : {}),
    ...(options.inheritEnv !== undefined ? { inheritEnv: options.inheritEnv } : {}),
  };
}

/**
 * Convert a persisted `MountedMcpRecord` (preset or custom) into an executable `AdapterDef`.
 */
export function buildAdapterDefForMountedRecord(
  record: MountedMcpRecord,
  platform: NodeJS.Platform = process.platform,
): AdapterDef {
  if (record.source === 'preset' && record.presetId) {
    const preset = getCreativeMcpPreset(record.presetId);
    if (preset) {
      return buildAdapterDefForPreset(
        preset,
        {
          enabled: record.enabled,
          facade: record.facade,
          ...(record.url !== undefined ? { url: record.url } : {}),
          ...(record.command !== undefined ? { command: record.command } : {}),
          ...(record.args !== undefined ? { args: record.args } : {}),
          ...(record.env !== undefined ? { env: record.env } : {}),
          ...(record.headers !== undefined ? { headers: record.headers } : {}),
          ...(record.cwd !== undefined ? { cwd: record.cwd } : {}),
        },
        platform,
      );
    }
  }

  if (record.transport === 'http' || record.transport === 'sse') {
    const url = (record.url ?? '').trim();
    if (!url || !/^https?:\/\//i.test(url)) {
      throw new Error(`Mounted MCP "${record.id}" requires a valid HTTP/HTTPS endpoint URL.`);
    }
    return {
      enabled: record.enabled,
      transport: record.transport,
      url,
      command: '',
      args: [],
      facade: record.facade,
      ...(record.headers && Object.keys(record.headers).length > 0
        ? { headers: { ...record.headers } }
        : {}),
      ...(record.env && Object.keys(record.env).length > 0 ? { env: { ...record.env } } : {}),
      ...(record.cwd !== undefined ? { cwd: record.cwd } : {}),
    };
  }

  const resolved = resolveCrossPlatformStdioCommand(
    record.command ?? '',
    record.args ?? [],
    platform,
  );
  return {
    enabled: record.enabled,
    transport: 'stdio',
    command: resolved.command,
    args: resolved.args,
    facade: record.facade,
    ...(record.env && Object.keys(record.env).length > 0 ? { env: { ...record.env } } : {}),
    ...(record.headers && Object.keys(record.headers).length > 0
      ? { headers: { ...record.headers } }
      : {}),
    ...(record.cwd !== undefined ? { cwd: record.cwd } : {}),
  };
}

/**
 * Build a map of active `AdapterDef` entries for all mounted MCP Hub records.
 */
export function buildMountedAdapterDefinitions(
  projectRootOrState: string | McpHubState,
  platform: NodeJS.Platform = process.platform,
): Record<string, AdapterDef> {
  const state =
    typeof projectRootOrState === 'string'
      ? loadMcpHubState(projectRootOrState)
      : projectRootOrState;
  const defs: Record<string, AdapterDef> = {};
  for (const [id, entry] of Object.entries(state.mounted)) {
    if (!entry) continue;
    defs[id] = buildAdapterDefForMountedRecord(entry, platform);
  }
  return defs;
}

export function mcpHubStatePath(projectRoot: string): string {
  return join(projectRoot, '.folderforge', 'mcp-hub.json');
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseStringMap(raw: unknown): Record<string, string> | undefined {
  if (!isPlainRecord(raw)) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) {
    const key = k.trim();
    if (key && typeof v === 'string') {
      out[key] = v;
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function parseStringArray(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item === 'string') {
      out.push(item);
    }
  }
  return out;
}

function normalizeMcpEntryId(raw: string): string {
  const trimmed = raw.trim().replace(/__+/g, '-');
  if (!trimmed || !SAFE_MCP_ID_RE.test(trimmed) || trimmed.includes('..')) {
    throw new Error(
      `Invalid MCP identifier "${raw}". Use 1-64 alphanumeric, dash, underscore, or dot characters (no "__").`,
    );
  }
  return trimmed;
}

function slugifyLabel(label: string): string {
  const slug = label
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return slug || 'custom-mcp';
}

export function loadMcpHubState(projectRoot: string): McpHubState {
  const file = mcpHubStatePath(projectRoot);
  if (!existsSync(file)) {
    return {
      schemaVersion: 1,
      updatedAt: new Date(0).toISOString(),
      mounted: {},
    };
  }

  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as unknown;
    if (!isPlainRecord(parsed)) {
      return { schemaVersion: 1, updatedAt: new Date(0).toISOString(), mounted: {} };
    }
    const rawMounted = isPlainRecord(parsed['mounted']) ? parsed['mounted'] : {};
    const mounted: Record<string, MountedMcpRecord> = {};

    for (const [rawKey, rawEntry] of Object.entries(rawMounted)) {
      if (!isPlainRecord(rawEntry)) continue;
      const candidateId =
        typeof rawEntry['id'] === 'string' && rawEntry['id'].trim()
          ? rawEntry['id'].trim()
          : rawKey.trim();
      if (!candidateId || !SAFE_MCP_ID_RE.test(candidateId) || candidateId.includes('__')) {
        continue;
      }
      const rawTransport = rawEntry['transport'];
      const transport: CreativeMcpTransport =
        rawTransport === 'http' || rawTransport === 'sse' ? rawTransport : 'stdio';
      const source: 'preset' | 'custom' =
        rawEntry['source'] === 'preset' ? 'preset' : 'custom';
      const presetId =
        typeof rawEntry['presetId'] === 'string' && rawEntry['presetId'].trim()
          ? rawEntry['presetId'].trim()
          : undefined;
      const rawCategory = rawEntry['category'];
      const category: CreativeMcpCategory | undefined =
        typeof rawCategory === 'string' && VALID_CREATIVE_CATEGORIES.has(rawCategory)
          ? (rawCategory as CreativeMcpCategory)
          : undefined;
      const label =
        typeof rawEntry['label'] === 'string' && rawEntry['label'].trim()
          ? rawEntry['label'].trim()
          : candidateId;
      const command =
        typeof rawEntry['command'] === 'string' && rawEntry['command'].trim()
          ? rawEntry['command'].trim()
          : undefined;
      const args = parseStringArray(rawEntry['args']);
      const url =
        typeof rawEntry['url'] === 'string' && rawEntry['url'].trim()
          ? rawEntry['url'].trim()
          : undefined;
      const headers = parseStringMap(rawEntry['headers']);
      const env = parseStringMap(rawEntry['env']);
      const cwd =
        typeof rawEntry['cwd'] === 'string' && rawEntry['cwd'].trim()
          ? rawEntry['cwd'].trim()
          : undefined;
      const nowIso = new Date().toISOString();
      const mountedAt =
        typeof rawEntry['mountedAt'] === 'string' && rawEntry['mountedAt']
          ? rawEntry['mountedAt']
          : nowIso;
      const updatedAt =
        typeof rawEntry['updatedAt'] === 'string' && rawEntry['updatedAt']
          ? rawEntry['updatedAt']
          : mountedAt;

      mounted[candidateId] = {
        id: candidateId,
        source,
        ...(presetId !== undefined ? { presetId } : {}),
        label,
        ...(category !== undefined ? { category } : {}),
        transport,
        ...(command !== undefined ? { command } : {}),
        ...(args !== undefined ? { args } : {}),
        ...(url !== undefined ? { url } : {}),
        ...(headers !== undefined ? { headers } : {}),
        ...(env !== undefined ? { env } : {}),
        ...(cwd !== undefined ? { cwd } : {}),
        facade: typeof rawEntry['facade'] === 'boolean' ? rawEntry['facade'] : true,
        enabled: typeof rawEntry['enabled'] === 'boolean' ? rawEntry['enabled'] : true,
        mountedAt,
        updatedAt,
      };
    }

    return {
      schemaVersion: 1,
      updatedAt:
        typeof parsed['updatedAt'] === 'string' && parsed['updatedAt']
          ? parsed['updatedAt']
          : new Date().toISOString(),
      mounted,
    };
  } catch {
    return {
      schemaVersion: 1,
      updatedAt: new Date(0).toISOString(),
      mounted: {},
    };
  }
}

export function saveMcpHubState(projectRoot: string, state: McpHubState): McpHubState {
  const file = mcpHubStatePath(projectRoot);
  const dir = dirname(file);
  mkdirSync(dir, { recursive: true, mode: 0o700 });

  const normalized: McpHubState = {
    schemaVersion: 1,
    updatedAt: state.updatedAt || new Date().toISOString(),
    mounted: { ...state.mounted },
  };

  const tempFile = `${file}.${process.pid}.${Date.now()}.tmp`;
  try {
    writeFileSync(tempFile, `${JSON.stringify(normalized, null, 2)}\n`, {
      encoding: 'utf8',
      mode: 0o600,
    });
    chmodSync(tempFile, 0o600);
    renameSync(tempFile, file);
    chmodSync(file, 0o600);
  } finally {
    if (existsSync(tempFile)) {
      rmSync(tempFile, { force: true });
    }
  }
  return normalized;
}

const REDACTION_PREFIX = '••••';

export function redactSecretValue(value: string): string {
  if (!value) return '';
  if (value.length <= 4) return REDACTION_PREFIX;
  return `${REDACTION_PREFIX}${value.slice(-4)}`;
}

const SECRET_PATH_SEGMENT_PATTERN =
  /(?:^|\/)(?:k_[A-Za-z0-9_-]{6,}|ffoa_[A-Za-z0-9_-]{8,}|sk-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9_]{8,}|eyJ[A-Za-z0-9_.-]{10,})(?:\/|$)/;

function hasEmbeddedUrlSecret(value: string): boolean {
  const trimmed = value.trim();
  const isSchemeUrl = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed);
  const isProtoRelative = trimmed.startsWith('//');
  if (!isSchemeUrl && !isProtoRelative) return false;
  try {
    const parsed = new URL(isProtoRelative ? `https:${trimmed}` : trimmed);
    if (parsed.username || parsed.password) return true;
    if (SECRET_PATH_SEGMENT_PATTERN.test(parsed.pathname)) return true;
    for (const [paramKey, paramVal] of parsed.searchParams.entries()) {
      if (SECRET_KEY_PATTERN.test(paramKey)) return true;
      if (VALUE_LOOKS_LIKE_TOKEN_PATTERN.test(paramVal.trim())) return true;
    }
    if (parsed.hash && parsed.hash.length > 1) {
      const rawHash = parsed.hash.slice(1);
      if (SECRET_KEY_PATTERN.test(rawHash) || VALUE_LOOKS_LIKE_TOKEN_PATTERN.test(rawHash)) {
        return true;
      }
      const hashParams = new URLSearchParams(rawHash);
      for (const [hk, hv] of hashParams.entries()) {
        if (SECRET_KEY_PATTERN.test(hk) || VALUE_LOOKS_LIKE_TOKEN_PATTERN.test(hv.trim())) {
          return true;
        }
      }
    }
    return false;
  } catch {
    return true;
  }
}

export function isSecretEnvEntry(key: string, value: string): boolean {
  const trimmedKey = key.trim();
  if (!trimmedKey) return false;
  if (SECRET_KEY_PATTERN.test(trimmedKey)) return true;
  if (VALUE_LOOKS_LIKE_TOKEN_PATTERN.test(value.trim())) return true;
  if (hasEmbeddedUrlSecret(value.trim())) return true;
  if (NON_SECRET_ENV_KEY_PATTERN.test(trimmedKey)) return false;
  // Default-deny for arbitrary user env keys so bespoke API keys never leak to browsers.
  return true;
}

export function isSecretHeaderEntry(key: string, value: string): boolean {
  const lower = key.trim().toLowerCase();
  if (!lower) return false;
  if (!SAFE_HEADER_NAMES.has(lower)) return true;
  return VALUE_LOOKS_LIKE_TOKEN_PATTERN.test(value.trim());
}

function mergePreservingMaskedSecrets(
  previous: Readonly<Record<string, string>> | undefined,
  defaults: Readonly<Record<string, string>> | undefined,
  incoming: Readonly<Record<string, string>> | undefined,
): Record<string, string> | undefined {
  const out: Record<string, string> = {};
  if (defaults) {
    for (const [k, v] of Object.entries(defaults)) {
      const key = k.trim();
      if (key && typeof v === 'string') out[key] = v;
    }
  }
  if (previous) {
    for (const [k, v] of Object.entries(previous)) {
      const key = k.trim();
      if (key && typeof v === 'string') out[key] = v;
    }
  }
  if (incoming) {
    for (const [k, v] of Object.entries(incoming)) {
      const key = k.trim();
      if (!key || typeof v !== 'string') continue;
      if (v === '') {
        delete out[key];
        continue;
      }
      // If UI re-submitted a masked preview (`••••abcd`), keep the existing raw secret on disk.
      if (v.startsWith(REDACTION_PREFIX) && previous && previous[key] !== undefined) {
        out[key] = previous[key];
        continue;
      }
      out[key] = v;
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * Mount or update either a curated catalog preset (`{ presetId, facade?, url?, env?, headers? }`)
 * or a custom Child MCP server (`{ id, label, transport: 'stdio' | 'http' | 'sse', command?, args?, url?, headers?, env?, facade? }`).
 */
export function upsertMountedMcpPreset(
  projectRoot: string,
  input: UpsertMountedMcpInput,
): MountedMcpRecord {
  const state = loadMcpHubState(projectRoot);
  const nowIso = new Date().toISOString();

  const explicitPresetId = input.presetId?.trim();
  const matchedPreset = explicitPresetId
    ? getCreativeMcpPreset(explicitPresetId)
    : input.id && !input.transport && !input.command && !input.url
      ? getCreativeMcpPreset(input.id)
      : undefined;

  if (explicitPresetId && !matchedPreset) {
    throw new Error(`Unknown creative MCP preset: ${explicitPresetId}`);
  }

  if (matchedPreset) {
    const entryId = normalizeMcpEntryId(input.id?.trim() || matchedPreset.id);
    const prev = state.mounted[entryId];
    const transport = input.transport ?? matchedPreset.transport;
    const mergedEnv = mergePreservingMaskedSecrets(prev?.env, matchedPreset.env, input.env);
    const mergedHeaders = mergePreservingMaskedSecrets(
      prev?.headers,
      matchedPreset.headers,
      input.headers,
    );
    const resolvedUrl = (input.url ?? prev?.url ?? matchedPreset.url ?? '').trim();
    const resolvedCommand = (
      input.command ??
      prev?.command ??
      matchedPreset.command ??
      ''
    ).trim();
    const resolvedArgs = input.args
      ? [...input.args]
      : prev?.args
        ? [...prev.args]
        : matchedPreset.args
          ? [...matchedPreset.args]
          : undefined;
    const cwd = input.cwd?.trim() || prev?.cwd;

    if (
      (transport === 'http' || transport === 'sse') &&
      (!resolvedUrl || !/^https?:\/\//i.test(resolvedUrl))
    ) {
      throw new Error(`Preset "${matchedPreset.id}" requires a valid http(s):// endpoint URL.`);
    }
    if (transport === 'stdio' && !resolvedCommand) {
      throw new Error(`Preset "${matchedPreset.id}" requires a non-empty stdio command.`);
    }

    const record: MountedMcpRecord = {
      id: entryId,
      source: 'preset',
      presetId: matchedPreset.id,
      label: input.label?.trim() || matchedPreset.title,
      category: matchedPreset.category,
      transport,
      ...(transport === 'stdio' && resolvedCommand ? { command: resolvedCommand } : {}),
      ...(transport === 'stdio' && resolvedArgs !== undefined ? { args: resolvedArgs } : {}),
      ...((transport === 'http' || transport === 'sse') && resolvedUrl
        ? { url: resolvedUrl }
        : {}),
      ...(mergedHeaders !== undefined ? { headers: mergedHeaders } : {}),
      ...(mergedEnv !== undefined ? { env: mergedEnv } : {}),
      ...(cwd !== undefined ? { cwd } : {}),
      facade: input.facade ?? prev?.facade ?? matchedPreset.facade,
      enabled: input.enabled ?? true,
      mountedAt: prev?.mountedAt ?? nowIso,
      updatedAt: nowIso,
    };

    state.mounted[entryId] = record;
    state.updatedAt = nowIso;
    saveMcpHubState(projectRoot, state);
    return record;
  }

  // Custom Child MCP entry
  const rawLabel = input.label?.trim() || input.id?.trim() || '';
  if (!rawLabel && !input.id?.trim()) {
    throw new Error('Custom MCP entry requires an id or label.');
  }
  const entryId = normalizeMcpEntryId(input.id?.trim() || slugifyLabel(rawLabel));
  const prev = state.mounted[entryId];
  const transport: CreativeMcpTransport = input.transport ?? prev?.transport ?? 'stdio';
  if (transport !== 'stdio' && transport !== 'http' && transport !== 'sse') {
    throw new Error(`Unsupported MCP transport "${String(transport)}".`);
  }

  const command = (input.command ?? prev?.command ?? '').trim();
  const args = input.args ? [...input.args] : prev?.args ? [...prev.args] : [];
  const url = (input.url ?? prev?.url ?? '').trim();
  const cwd = input.cwd?.trim() || prev?.cwd;
  const mergedEnv = mergePreservingMaskedSecrets(prev?.env, undefined, input.env);
  const mergedHeaders = mergePreservingMaskedSecrets(prev?.headers, undefined, input.headers);

  if (transport === 'stdio' && !command) {
    throw new Error(`Custom stdio MCP "${entryId}" requires a non-empty command.`);
  }
  if ((transport === 'http' || transport === 'sse') && (!url || !/^https?:\/\//i.test(url))) {
    throw new Error(`Custom ${transport.toUpperCase()} MCP "${entryId}" requires a valid http(s):// URL.`);
  }

  const record: MountedMcpRecord = {
    id: entryId,
    source: 'custom',
    label: rawLabel || entryId,
    transport,
    ...(transport === 'stdio' ? { command, args } : {}),
    ...(transport === 'http' || transport === 'sse' ? { url } : {}),
    ...(mergedHeaders !== undefined ? { headers: mergedHeaders } : {}),
    ...(mergedEnv !== undefined ? { env: mergedEnv } : {}),
    ...(cwd !== undefined ? { cwd } : {}),
    facade: input.facade ?? prev?.facade ?? true,
    enabled: input.enabled ?? true,
    mountedAt: prev?.mountedAt ?? nowIso,
    updatedAt: nowIso,
  };

  state.mounted[entryId] = record;
  state.updatedAt = nowIso;
  saveMcpHubState(projectRoot, state);
  return record;
}

export function removeMountedMcp(projectRoot: string, id: string): boolean {
  const key = id.trim();
  if (!key) return false;
  const state = loadMcpHubState(projectRoot);
  if (!(key in state.mounted)) {
    return false;
  }
  delete state.mounted[key];
  state.updatedAt = new Date().toISOString();
  saveMcpHubState(projectRoot, state);
  return true;
}

function normalizeAdapterStatusMap(
  adapterStatuses?:
    | ReadonlyArray<McpHubAdapterStatusLike>
    | Readonly<Record<string, McpHubAdapterStatusLike>>
    | null,
): Map<string, McpHubRuntimeStatus> {
  const map = new Map<string, McpHubRuntimeStatus>();
  if (!adapterStatuses) return map;

  const list: McpHubAdapterStatusLike[] = Array.isArray(adapterStatuses)
    ? [...adapterStatuses]
    : Object.values(adapterStatuses as Record<string, McpHubAdapterStatusLike>);

  for (const item of list) {
    if (!item || typeof item.name !== 'string') continue;
    const errorMessage =
      item.diagnostic && typeof item.diagnostic.message === 'string' && item.diagnostic.message
        ? item.diagnostic.message
        : undefined;
    map.set(item.name, {
      state: item.state,
      ready: Boolean(item.ready),
      degraded: Boolean(item.degraded),
      started: Boolean(item.started),
      facade: Boolean(item.facade),
      ...(item.pid !== undefined ? { pid: item.pid } : {}),
      ...(item.lastReadyAt !== undefined ? { lastReadyAt: item.lastReadyAt } : {}),
      ...(item.lastFailureAt !== undefined ? { lastFailureAt: item.lastFailureAt } : {}),
      ...(errorMessage !== undefined ? { errorMessage } : {}),
    });
  }
  return map;
}

function normalizeCapabilityMap(
  hostCapabilities?:
    | ReadonlyArray<McpHubCapabilityLike>
    | { readonly capabilities?: ReadonlyArray<McpHubCapabilityLike> }
    | null,
): Map<string, McpHubCapabilityLike> {
  const map = new Map<string, McpHubCapabilityLike>();
  if (!hostCapabilities) return map;
  const list: ReadonlyArray<McpHubCapabilityLike> = Array.isArray(hostCapabilities)
    ? hostCapabilities
    : 'capabilities' in hostCapabilities && Array.isArray(hostCapabilities.capabilities)
      ? hostCapabilities.capabilities
      : [];
  for (const cap of list) {
    if (cap && typeof cap.id === 'string') {
      map.set(cap.id, cap);
    }
  }
  return map;
}

function redactMountedEntry(
  entry: MountedMcpRecord,
  runtimeStatus?: McpHubRuntimeStatus,
): PublicMountedMcpEntry {
  const secretEnvKeys: string[] = [];
  let publicEnv: Record<string, string> | undefined;
  if (entry.env) {
    publicEnv = {};
    for (const [k, v] of Object.entries(entry.env)) {
      if (isSecretEnvEntry(k, v)) {
        secretEnvKeys.push(k);
        publicEnv[k] = redactSecretValue(v);
      } else {
        publicEnv[k] = v;
      }
    }
  }

  const secretHeaderKeys: string[] = [];
  let publicHeaders: Record<string, string> | undefined;
  if (entry.headers) {
    publicHeaders = {};
    for (const [k, v] of Object.entries(entry.headers)) {
      if (isSecretHeaderEntry(k, v)) {
        secretHeaderKeys.push(k);
        publicHeaders[k] = redactSecretValue(v);
      } else {
        publicHeaders[k] = v;
      }
    }
  }

  const safeUrl =
    entry.url !== undefined && hasEmbeddedUrlSecret(entry.url)
      ? redactSecretValue(entry.url)
      : entry.url;

  return {
    id: entry.id,
    source: entry.source,
    ...(entry.presetId !== undefined ? { presetId: entry.presetId } : {}),
    label: entry.label,
    ...(entry.category !== undefined ? { category: entry.category } : {}),
    transport: entry.transport,
    ...(entry.command !== undefined ? { command: entry.command } : {}),
    ...(entry.args !== undefined ? { args: [...entry.args] } : {}),
    ...(safeUrl !== undefined ? { url: safeUrl } : {}),
    ...(publicHeaders !== undefined ? { headers: publicHeaders } : {}),
    ...(publicEnv !== undefined ? { env: publicEnv } : {}),
    secretEnvKeys,
    secretHeaderKeys,
    ...(entry.cwd !== undefined ? { cwd: entry.cwd } : {}),
    facade: entry.facade,
    enabled: entry.enabled,
    mountedAt: entry.mountedAt,
    updatedAt: entry.updatedAt,
    ...(runtimeStatus !== undefined ? { runtime: runtimeStatus } : {}),
  };
}

export interface PublicMcpHubSnapshotOptions {
  readonly includeUniversal?: boolean;
}

/**
 * Produce a browser-safe snapshot of the Creative / Universal MCP Catalog + mounted servers.
 * All secret `env` and `headers` values are redacted to `'••••' + val.slice(-4)`.
 */
export function publicMcpHubSnapshot(
  projectRoot: string,
  adapterStatuses?:
    | ReadonlyArray<McpHubAdapterStatusLike>
    | Readonly<Record<string, McpHubAdapterStatusLike>>
    | null,
  hostCapabilities?:
    | ReadonlyArray<McpHubCapabilityLike>
    | { readonly capabilities?: ReadonlyArray<McpHubCapabilityLike> }
    | null,
  options?: PublicMcpHubSnapshotOptions,
): McpHubSnapshot {
  const catalogSource = options?.includeUniversal
    ? UNIVERSAL_MCP_CATALOG
    : CREATIVE_MCP_CATALOG;
  const categorySource = options?.includeUniversal
    ? UNIVERSAL_MCP_CATEGORIES
    : CREATIVE_MCP_CATEGORIES;

  const state = loadMcpHubState(projectRoot);
  const statusMap = normalizeAdapterStatusMap(adapterStatuses);
  const capabilityMap = normalizeCapabilityMap(hostCapabilities);

  const publicMountedById = new Map<string, PublicMountedMcpEntry>();
  const mountedList: PublicMountedMcpEntry[] = [];
  const customMountedList: PublicMountedMcpEntry[] = [];

  for (const record of Object.values(state.mounted)) {
    if (!record) continue;
    const runtime = statusMap.get(record.id);
    const redacted = redactMountedEntry(record, runtime);
    publicMountedById.set(record.id, redacted);
    mountedList.push(redacted);
    if (record.source === 'custom') {
      customMountedList.push(redacted);
    }
  }

  const detectedCapIds = new Set<string>();
  const presets: PublicCreativeMcpPreset[] = catalogSource.map((preset) => {
    const mountedEntry =
      publicMountedById.get(preset.id) ??
      mountedList.find((item) => item.presetId === preset.id);
    const runtime =
      mountedEntry?.runtime ?? statusMap.get(preset.id);

    let hostDetection: McpHubHostDetection | undefined;
    if (preset.hostCapabilityId) {
      const cap = capabilityMap.get(preset.hostCapabilityId);
      if (cap) {
        const status: McpHubHostDetection['status'] =
          cap.status === 'available' || cap.available
            ? 'available'
            : cap.status === 'degraded'
              ? 'degraded'
              : 'missing';
        if (cap.available || cap.status === 'available') {
          detectedCapIds.add(preset.hostCapabilityId);
        }
        hostDetection = {
          capabilityId: preset.hostCapabilityId,
          available: Boolean(cap.available || cap.status === 'available'),
          status,
          ...(cap.label !== undefined ? { label: cap.label } : {}),
          ...(cap.version !== undefined ? { version: cap.version } : {}),
          ...(cap.path !== undefined ? { path: cap.path } : {}),
          ...(cap.detail !== undefined ? { detail: cap.detail } : {}),
        };
      } else {
        hostDetection = {
          capabilityId: preset.hostCapabilityId,
          available: false,
          status: 'unprobed',
        };
      }
    }

    const publicPresetEnv = preset.env
      ? Object.fromEntries(
          Object.entries(preset.env).map(([k, v]) => [
            k,
            isSecretEnvEntry(k, v) ? redactSecretValue(v) : v,
          ]),
        )
      : undefined;

    const publicPresetHeaders = preset.headers
      ? Object.fromEntries(
          Object.entries(preset.headers).map(([k, v]) => [
            k,
            isSecretHeaderEntry(k, v) ? redactSecretValue(v) : v,
          ]),
        )
      : undefined;

    return {
      ...preset,
      ...(publicPresetEnv !== undefined ? { env: publicPresetEnv } : {}),
      ...(publicPresetHeaders !== undefined ? { headers: publicPresetHeaders } : {}),
      mounted: Boolean(mountedEntry && mountedEntry.enabled),
      ...(mountedEntry !== undefined ? { mountedEntry } : {}),
      ...(hostDetection !== undefined ? { hostDetection } : {}),
      ...(runtime !== undefined ? { runtime } : {}),
      advertisedToolSlots: (mountedEntry?.facade ?? preset.facade) ? 2 : 0,
    };
  });

  const activeMounted = mountedList.filter((m) => m.enabled);
  const mountedPresetCount = activeMounted.filter((m) => m.source === 'preset').length;
  const customMountedCount = activeMounted.filter((m) => m.source === 'custom').length;
  const facadeToolSlotsUsed = activeMounted.reduce(
    (sum, m) => sum + (m.facade ? 2 : 0),
    0,
  );

  return {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    summary: {
      totalPresets: catalogSource.length,
      mountedCount: activeMounted.length,
      mountedPresetCount,
      customMountedCount,
      hostDetectedCount: detectedCapIds.size,
      facadeToolSlotsUsed,
    },
    categories: categorySource,
    presets,
    mounted: mountedList,
    customMounted: customMountedList,
  };
}
