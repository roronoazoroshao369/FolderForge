/**
 * FolderForge Wave 10 — DCC Companion Doctor, 2-Tier Macro Domains, Studio Stack Bundles & Live Socket Ping.
 *
 * Bridges the "last-mile" setup gap between mounting an MCP server in FolderForge and enabling
 * the companion bridge/listener inside host DCC / Game Engine applications (Blender `:9876`,
 * Substance Painter `--enable-remote-scripting` `:60041`, Unreal TCP `:55557` / HTTP `:8000`,
 * Unity `:6400`, Godot `:6005`, OBS `:4455`, Wwise `:8080`, ComfyUI `:8188`, Photoshop UXP, etc.).
 */

import * as net from 'node:net';

export type CompanionProbeKind = 'tcp' | 'http' | 'cli-ready';

export interface DccCompanionGuide {
  readonly presetId: string;
  readonly hostAppName: string;
  readonly probeKind: CompanionProbeKind;
  readonly defaultPort?: number | undefined;
  readonly defaultPath?: string | undefined;
  readonly launchFlagHint?: string | undefined;
  readonly stepsVi: readonly [string, string, string];
  readonly stepsEn: readonly [string, string, string];
}

export interface StudioStackBundle {
  readonly id: string;
  readonly badge: string;
  readonly titleVi: string;
  readonly titleEn: string;
  readonly summaryVi: string;
  readonly summaryEn: string;
  readonly presetIds: readonly string[];
}

export interface MacroHubDomain {
  readonly id: string;
  readonly labelVi: string;
  readonly labelEn: string;
  readonly categoryIds: readonly string[];
}

export interface DccCompanionPingResult {
  readonly presetId: string;
  readonly probeKind: CompanionProbeKind;
  readonly reachable: boolean;
  readonly latencyMs: number;
  readonly endpoint: string;
  readonly statusMessageVi: string;
  readonly statusMessageEn: string;
  readonly httpStatus?: number | undefined;
}

export const MACRO_HUB_DOMAINS: readonly MacroHubDomain[] = [
  {
    id: 'creative-2d-ui',
    labelVi: 'Đồ họa 2D, Adobe & UI/UX',
    labelEn: '2D Art, Adobe & UI/UX',
    categoryIds: ['2d-pixel-ui', 'adobe-design-ui'],
  },
  {
    id: 'dcc-3d-cad',
    labelVi: '3D DCC, Substance & CAD',
    labelEn: '3D DCC, Substance & CAD',
    categoryIds: ['3d-asset-shader', 'aaa-dcc-cad'],
  },
  {
    id: 'game-xr-engines',
    labelVi: 'Game Engines & XR Metaverse',
    labelEn: 'Game Engines & XR Metaverse',
    categoryIds: ['game-engines', 'engines-metaverse-xr'],
  },
  {
    id: 'vfx-audio-cloud',
    labelVi: 'VFX, Âm thanh DAW & Cloud/AI',
    labelEn: 'VFX, DAW Audio & Cloud/AI',
    categoryIds: [
      'vfx-video-daw-audio',
      'audio-voice-ai',
      'devops-cloud',
      'data-bi-db',
      'productivity-knowledge',
      'local-llm-vision',
    ],
  },
] as const;

export const STUDIO_STACK_BUNDLES: readonly StudioStackBundle[] = [
  {
    id: 'indie-2d-kit',
    badge: 'INDIE 2D KIT',
    titleVi: 'Trọn bộ Indie 2D & Pixel Studio',
    titleEn: 'Indie 2D & Pixel Studio Kit',
    summaryVi: 'Gắn 1 chạm Aseprite + Tiled Map + GIMP 3 + Godot 4 Editor.',
    summaryEn: '1-click mount Aseprite + Tiled Map + GIMP 3 + Godot 4 Editor.',
    presetIds: ['aseprite-mcp', 'tiled-mcp', 'gimp3-mcp', 'godot-editor-mcp'],
  },
  {
    id: 'aaa-3d-ue5-kit',
    badge: 'AAA 3D & UE5',
    titleVi: 'Trọn bộ AAA 3D, Substance & Unreal 5',
    titleEn: 'AAA 3D, Substance & Unreal 5 Kit',
    summaryVi: 'Gắn 1 chạm Blender Live + Substance 3D Painter + Unreal TCP & Blueprint.',
    summaryEn: '1-click mount Blender Live + Substance 3D Painter + Unreal TCP & Blueprint.',
    presetIds: [
      'blender-live',
      'substance-painter-mcp',
      'unreal-mcp',
      'unreal-python-blueprint-mcp',
    ],
  },
  {
    id: 'ui-brand-design-kit',
    badge: 'UI/UX & BRAND',
    titleVi: 'Trọn bộ Thiết kế Adobe, Vector & Figma',
    titleEn: 'Adobe, Vector & Figma Design Kit',
    summaryVi: 'Gắn 1 chạm Photoshop + Illustrator + Figma Dev + Inkscape Vector.',
    summaryEn: '1-click mount Photoshop + Illustrator + Figma Dev + Inkscape Vector.',
    presetIds: [
      'photoshop-mcp',
      'illustrator-mcp',
      'figma-developer-mcp',
      'inkscape-mcp',
    ],
  },
  {
    id: 'vfx-trailer-audio-kit',
    badge: 'TRAILER & AUDIO',
    titleVi: 'Trọn bộ Dựng Phim, Stream & Game Audio',
    titleEn: 'Trailer VFX, Stream & Game Audio Kit',
    summaryVi: 'Gắn 1 chạm DaVinci Resolve + OBS WebSocket + REAPER DAW + Wwise WAAPI.',
    summaryEn: '1-click mount DaVinci Resolve + OBS WebSocket + REAPER DAW + Wwise WAAPI.',
    presetIds: [
      'davinci-resolve-mcp',
      'obs-studio-mcp',
      'reaper-daw-mcp',
      'wwise-waapi-mcp',
    ],
  },
] as const;

export const DCC_COMPANION_GUIDES: Readonly<Record<string, DccCompanionGuide>> = {
  'blender-live': {
    presetId: 'blender-live',
    hostAppName: 'Blender 3.6+ / 4.x',
    probeKind: 'tcp',
    defaultPort: 9876,
    stepsVi: [
      'Mở Blender -> Edit -> Preferences -> Add-ons -> cài tệp addon.py của blender-mcp.',
      'Nhấn phím N mở thanh bên 3D Viewport -> chọn thẻ BlenderMCP.',
      'Bấm "Connect to Claude / Start MCP Server" (lắng nghe cổng TCP 127.0.0.1:9876) rồi bấm Test Ping.',
    ],
    stepsEn: [
      'Open Blender -> Edit -> Preferences -> Add-ons -> install blender-mcp addon.py.',
      'Press N in the 3D Viewport sidebar -> open the BlenderMCP tab.',
      'Click "Start MCP Server" (listens on TCP 127.0.0.1:9876), then click Test Ping.',
    ],
  },
  'substance-painter-mcp': {
    presetId: 'substance-painter-mcp',
    hostAppName: 'Adobe Substance 3D Painter',
    probeKind: 'tcp',
    defaultPort: 60041,
    launchFlagHint: '--enable-remote-scripting',
    stepsVi: [
      'Khởi động Substance 3D Painter kèm cờ dòng lệnh: --enable-remote-scripting.',
      'Kiểm tra cổng Remote Scripting mặc định (TCP 127.0.0.1:60041) đã mở trong Painter.',
      'Mở sẵn một dự án mesh PBR trong Painter rồi bấm Test Ping bên dưới.',
    ],
    stepsEn: [
      'Launch Adobe Substance 3D Painter with the CLI flag: --enable-remote-scripting.',
      'Verify the Remote Scripting listener is active on TCP 127.0.0.1:60041.',
      'Open a PBR mesh project in Painter and click Test Ping below.',
    ],
  },
  'unreal-mcp': {
    presetId: 'unreal-mcp',
    hostAppName: 'Unreal Engine 5.4 / 5.5 (TCP Bridge)',
    probeKind: 'tcp',
    defaultPort: 55557,
    stepsVi: [
      'Chép plugin UnrealMCP vào thư mục Plugins/ của dự án Unreal Engine 5.',
      'Mở Unreal Editor -> Edit -> Plugins -> bật UnrealMCP và khởi động lại Editor.',
      'Xác nhận Output Log báo UnrealMCP TCP lắng nghe cổng 127.0.0.1:55557 rồi bấm Test Ping.',
    ],
    stepsEn: [
      'Copy the UnrealMCP plugin into your Unreal Engine 5 project Plugins/ folder.',
      'Open Unreal Editor -> Edit -> Plugins -> enable UnrealMCP and restart Editor.',
      'Confirm Output Log shows UnrealMCP TCP listening on 127.0.0.1:55557, then click Test Ping.',
    ],
  },
  'unreal-python-blueprint-mcp': {
    presetId: 'unreal-python-blueprint-mcp',
    hostAppName: 'Unreal Engine 5 Remote Control / Python',
    probeKind: 'http',
    defaultPort: 30010,
    defaultPath: '/remote/info',
    stepsVi: [
      'Trong Unreal Editor -> Edit -> Plugins -> bật "Python Editor Script Plugin" và "Remote Control API".',
      'Mở Project Settings -> Remote Control -> bật Web Control Server (mặc định HTTP cổng 30010).',
      'Nhấn "Start Server" trên thanh trạng thái Remote Control rồi bấm Test Ping.',
    ],
    stepsEn: [
      'In Unreal Editor -> Edit -> Plugins -> enable "Python Editor Script Plugin" & "Remote Control API".',
      'Open Project Settings -> Remote Control -> enable Web Control Server (HTTP port 30010).',
      'Start the Remote Control Web Server in Editor and click Test Ping.',
    ],
  },
  'unity-mcp': {
    presetId: 'unity-mcp',
    hostAppName: 'Unity 2022 LTS / Unity 6',
    probeKind: 'tcp',
    defaultPort: 6400,
    stepsVi: [
      'Mở Unity Editor -> Window -> Package Manager -> Add package from git URL của unity-mcp.',
      'Vào menu Window -> Unity MCP -> xác nhận cổng Bridge (mặc định TCP 6400).',
      'Bấm "Start Bridge" trong cửa sổ Unity MCP rồi bấm Test Ping.',
    ],
    stepsEn: [
      'Open Unity Editor -> Window -> Package Manager -> Add unity-mcp package from Git URL.',
      'Open Window -> Unity MCP -> verify bridge port (default TCP 6400).',
      'Click "Start Bridge" inside Unity Editor and click Test Ping.',
    ],
  },
  'godot-editor-mcp': {
    presetId: 'godot-editor-mcp',
    hostAppName: 'Godot Engine 4.x Editor',
    probeKind: 'tcp',
    defaultPort: 6005,
    stepsVi: [
      'Lưu ý: FolderForge đã tích hợp sẵn 149 công cụ Godot nội sinh không cần cài thêm!',
      'Nếu dùng thêm godot-mcp bên ngoài: bật addon trong Project -> Project Settings -> Plugins.',
      'Đảm bảo Editor lắng nghe cổng 6005 (hoặc dùng ngay nhóm công cụ game_* nội sinh).',
    ],
    stepsEn: [
      'Note: FolderForge already ships 149 built-in Godot tools out-of-the-box!',
      'If also mounting external godot-mcp: enable its plugin under Project Settings -> Plugins.',
      'Verify port 6005 is listening (or invoke built-in game_* tools directly).',
    ],
  },
  'bevy-brp': {
    presetId: 'bevy-brp',
    hostAppName: 'Bevy 0.15+ Remote Protocol (BRP)',
    probeKind: 'http',
    defaultPort: 15702,
    defaultPath: '/',
    stepsVi: [
      'Thêm RemotePlugin::default() và RemoteHttpPlugin::default() vào App::new() trong dự án Rust Bevy.',
      'Chạy cargo run để game Bevy mở cổng JSON-RPC HTTP 127.0.0.1:15702.',
      'Bấm Test Ping để kiểm tra kết nối ECS trực tiếp tới game đang chạy.',
    ],
    stepsEn: [
      'Add RemotePlugin::default() and RemoteHttpPlugin::default() to your Bevy App.',
      'Run cargo run so Bevy opens its JSON-RPC HTTP listener on 127.0.0.1:15702.',
      'Click Test Ping to verify live ECS inspection connectivity.',
    ],
  },
  'roblox-studio-mcp': {
    presetId: 'roblox-studio-mcp',
    hostAppName: 'Roblox Studio',
    probeKind: 'http',
    defaultPort: 44755,
    defaultPath: '/',
    stepsVi: [
      'Mở Roblox Studio -> thẻ Plugins -> cài đặt plugin MCP Companion chính thức của Roblox.',
      'Vào Game Settings -> Security -> bật "Allow HTTP Requests".',
      'Bật biểu tượng MCP Bridge trên thanh Plugins (cổng cục bộ 44755) rồi bấm Test Ping.',
    ],
    stepsEn: [
      'Open Roblox Studio -> Plugins tab -> install the official Roblox Studio MCP plugin.',
      'Enable "Allow HTTP Requests" in Game Settings -> Security.',
      'Toggle the MCP Bridge plugin button (local port 44755) and click Test Ping.',
    ],
  },
  'photoshop-mcp': {
    presetId: 'photoshop-mcp',
    hostAppName: 'Adobe Photoshop 2024 / 2025+',
    probeKind: 'cli-ready',
    stepsVi: [
      'Mẹo: Công cụ nội sinh psd_gimp_layer_inspect_and_raster đọc/tách layer .psd ngay lập tức KHÔNG cần mở Photoshop!',
      'Để điều khiển Photoshop đang mở trực tiếp: bật UXP Developer Mode trong Preferences -> Plugins.',
      'Trên Windows COM/ExtendScript tự nhận diện; trên macOS cấp quyền Automation cho Terminal/Node.',
    ],
    stepsEn: [
      'Tip: Built-in psd_gimp_layer_inspect_and_raster extracts .psd layers with ZERO Photoshop install!',
      'For live canvas control: enable UXP Developer Mode in Photoshop Preferences -> Plugins.',
      'Windows COM/ExtendScript works automatically; on macOS allow Automation permission.',
    ],
  },
  'houdini-fx-mcp': {
    presetId: 'houdini-fx-mcp',
    hostAppName: 'SideFX Houdini 20+',
    probeKind: 'tcp',
    defaultPort: 9877,
    stepsVi: [
      'Mở SideFX Houdini -> Windows -> Python Shell hoặc khởi chạy hrpyc server.',
      'Chạy lệnh hrpyc.start_server(port=9877) để mở cầu nối SOP/VEX/USD.',
      'Bấm Test Ping bên dưới để xác nhận cổng TCP 127.0.0.1:9877 phản hồi.',
    ],
    stepsEn: [
      'Open SideFX Houdini -> Windows -> Python Shell.',
      'Run hrpyc.start_server(port=9877) to expose the SOP/VEX/USD bridge.',
      'Click Test Ping below to verify TCP 127.0.0.1:9877 responds.',
    ],
  },
  'maya-dcc-mcp': {
    presetId: 'maya-dcc-mcp',
    hostAppName: 'Autodesk Maya 2024 / 2025',
    probeKind: 'tcp',
    defaultPort: 7001,
    stepsVi: [
      'Mở Autodesk Maya -> mở Script Editor (thẻ Python ở góc dưới).',
      'Chạy: import maya.cmds as cmds; cmds.commandPort(name="127.0.0.1:7001", sourceType="python")',
      'Bấm Test Ping để xác nhận commandPort 7001 của Maya đã sẵn sàng.',
    ],
    stepsEn: [
      'Open Autodesk Maya -> open Script Editor (Python tab).',
      'Run: import maya.cmds as cmds; cmds.commandPort(name="127.0.0.1:7001", sourceType="python")',
      'Click Test Ping to confirm Maya commandPort 7001 is reachable.',
    ],
  },
  'cinema4d-mcp': {
    presetId: 'cinema4d-mcp',
    hostAppName: 'Maxon Cinema 4D',
    probeKind: 'tcp',
    defaultPort: 5555,
    stepsVi: [
      'Chép thư mục plugin cinema4d-mcp vào Preferences -> Plugins của Cinema 4D.',
      'Khởi động lại Cinema 4D -> vào menu Extensions -> Cinema4D MCP Socket.',
      'Bấm "Start Socket Listener" (TCP 127.0.0.1:5555) rồi bấm Test Ping.',
    ],
    stepsEn: [
      'Copy cinema4d-mcp plugin into Cinema 4D Preferences -> Plugins.',
      'Restart Cinema 4D -> open Extensions -> Cinema4D MCP Socket.',
      'Click "Start Socket Listener" (TCP 127.0.0.1:5555) and click Test Ping.',
    ],
  },
  'obs-studio-mcp': {
    presetId: 'obs-studio-mcp',
    hostAppName: 'OBS Studio 28+ (obs-websocket v5)',
    probeKind: 'tcp',
    defaultPort: 4455,
    stepsVi: [
      'Mở OBS Studio -> thanh menu Tools -> WebSocket Server Settings.',
      'Tích chọn "Enable WebSocket server" (mặc định cổng 4455) và sao chép Server Password nếu bật.',
      'Dán mật khẩu vào biến OBS_WEBSOCKET_PASSWORD khi gắn MCP rồi bấm Test Ping.',
    ],
    stepsEn: [
      'Open OBS Studio -> Tools -> WebSocket Server Settings.',
      'Check "Enable WebSocket server" (default port 4455) and copy Server Password if enabled.',
      'Set OBS_WEBSOCKET_PASSWORD in MCP env if needed, then click Test Ping.',
    ],
  },
  'wwise-waapi-mcp': {
    presetId: 'wwise-waapi-mcp',
    hostAppName: 'Audiokinetic Wwise (WAAPI)',
    probeKind: 'http',
    defaultPort: 8080,
    defaultPath: '/waapi',
    stepsVi: [
      'Mở Audiokinetic Wwise -> Project -> User Preferences.',
      'Tích chọn "Enable Wwise Authoring API (WAAPI)" (HTTP cổng 8080 / WAMP 8090).',
      'Mở dự án âm thanh Wwise rồi bấm Test Ping để kiểm tra kết nối WAAPI.',
    ],
    stepsEn: [
      'Open Audiokinetic Wwise -> Project -> User Preferences.',
      'Enable "Wwise Authoring API (WAAPI)" (default HTTP port 8080).',
      'Open your Wwise project and click Test Ping to verify WAAPI.',
    ],
  },
  'davinci-resolve-mcp': {
    presetId: 'davinci-resolve-mcp',
    hostAppName: 'Blackmagic DaVinci Resolve / Studio',
    probeKind: 'cli-ready',
    stepsVi: [
      'Mở DaVinci Resolve -> Preferences -> System -> General.',
      'Ở mục "External scripting using", chuyển sang "Local" rồi bấm Save.',
      'Giữ DaVinci Resolve đang mở dự án Timeline khi AI gọi lệnh cắt dựng/chỉnh màu.',
    ],
    stepsEn: [
      'Open DaVinci Resolve -> Preferences -> System -> General.',
      'Set "External scripting using" to "Local" and click Save.',
      'Keep DaVinci Resolve open on a project timeline while AI runs grading/editing tools.',
    ],
  },
  'audacity-mcp': {
    presetId: 'audacity-mcp',
    hostAppName: 'Audacity (mod-script-pipe)',
    probeKind: 'cli-ready',
    stepsVi: [
      'Mở Audacity -> Edit -> Preferences -> Modules.',
      'Chuyển "mod-script-pipe" từ New/Disabled sang "Enabled" rồi khởi động lại Audacity.',
      'Giữ Audacity đang mở để AI điều khiển lọc nhiễu, cắt ghép và chuẩn hóa LUFS qua Named Pipe.',
    ],
    stepsEn: [
      'Open Audacity -> Edit -> Preferences -> Modules.',
      'Set "mod-script-pipe" to "Enabled" and restart Audacity.',
      'Keep Audacity running so AI can drive noise reduction and LUFS mastering over Named Pipes.',
    ],
  },
  'comfyui-mcp': {
    presetId: 'comfyui-mcp',
    hostAppName: 'ComfyUI Local Node Graph',
    probeKind: 'http',
    defaultPort: 8188,
    defaultPath: '/system_stats',
    stepsVi: [
      'Khởi động ComfyUI trên máy cá nhân (python main.py hoặc ComfyUI Desktop).',
      'Đảm bảo giao diện web cục bộ chạy tại http://127.0.0.1:8188.',
      'Bấm Test Ping để kiểm tra API /system_stats và danh sách GPU/VRAM của ComfyUI.',
    ],
    stepsEn: [
      'Start ComfyUI locally (python main.py or ComfyUI Desktop).',
      'Ensure the local server is listening on http://127.0.0.1:8188.',
      'Click Test Ping to verify ComfyUI /system_stats responds.',
    ],
  },
  'ollama-local-mcp': {
    presetId: 'ollama-local-mcp',
    hostAppName: 'Ollama Local LLM Runtime',
    probeKind: 'http',
    defaultPort: 11434,
    defaultPath: '/api/tags',
    stepsVi: [
      'Cài đặt và chạy dịch vụ nền Ollama (ollama serve).',
      'Tải ít nhất 1 model cục bộ (ví dụ: ollama pull qwen2.5-coder:7b).',
      'Bấm Test Ping để xác nhận cổng 127.0.0.1:11434 phản hồi.',
    ],
    stepsEn: [
      'Start the local Ollama service (ollama serve).',
      'Pull at least one local model (e.g. ollama pull qwen2.5-coder:7b).',
      'Click Test Ping to verify 127.0.0.1:11434 responds.',
    ],
  },
};

function probeLoopbackTcp(port: number, timeoutMs: number): Promise<{ ok: boolean; latencyMs: number; error?: string | undefined }> {
  return new Promise((resolveProbe) => {
    const start = Date.now();
    const socket = new net.Socket();
    let settled = false;
    const finish = (ok: boolean, error?: string) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolveProbe({
        ok,
        latencyMs: Math.max(1, Date.now() - start),
        ...(error !== undefined ? { error } : {}),
      });
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false, 'TCP connection timed out'));
    socket.once('error', (err) => finish(false, err.message));
    socket.connect(port, '127.0.0.1');
  });
}

async function probeLoopbackHttp(
  port: number,
  pathSuffix: string,
  timeoutMs: number,
): Promise<{ ok: boolean; latencyMs: number; httpStatus?: number | undefined; error?: string | undefined }> {
  const start = Date.now();
  const cleanPath = pathSuffix.startsWith('/') ? pathSuffix : `/${pathSuffix}`;
  const targetUrl = `http://127.0.0.1:${port}${cleanPath}`;
  try {
    const res = await fetch(targetUrl, {
      method: 'GET',
      signal: AbortSignal.timeout(timeoutMs),
    });
    return {
      ok: res.status < 500,
      latencyMs: Math.max(1, Date.now() - start),
      httpStatus: res.status,
    };
  } catch (err) {
    return {
      ok: false,
      latencyMs: Math.max(1, Date.now() - start),
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Safely probes loopback (`127.0.0.1`) companion ports for DCC / Game Engine bridges.
 * Never connects to external IPs (prevents SSRF).
 */
export async function probeDccCompanionEndpoint(
  presetId: string,
  options?: { portOverride?: number | undefined; timeoutMs?: number | undefined },
): Promise<DccCompanionPingResult> {
  const cleanId = presetId.trim();
  const guide = DCC_COMPANION_GUIDES[cleanId];
  const timeoutMs = Math.min(Math.max(options?.timeoutMs ?? 900, 150), 3000);

  if (!guide || guide.probeKind === 'cli-ready') {
    return {
      presetId: cleanId,
      probeKind: 'cli-ready',
      reachable: true,
      latencyMs: 1,
      endpoint: 'stdio / cli-bridge',
      statusMessageVi: guide
        ? `${guide.hostAppName} hoạt động qua cầu nối CLI / Named Pipe trực tiếp (không cần mở cổng TCP cố định).`
        : 'Máy chủ MCP này khởi chạy tự động qua giao thức stdio chuẩn khi tác tử AI gọi lệnh.',
      statusMessageEn: guide
        ? `${guide.hostAppName} communicates via direct CLI / Named Pipe bridge (no fixed TCP port needed).`
        : 'This MCP server spawns on-demand over standard stdio when invoked by AI.',
    };
  }

  const rawPort = options?.portOverride ?? guide.defaultPort ?? 0;
  const port = Number.isInteger(rawPort) && rawPort >= 1 && rawPort <= 65535 ? rawPort : 0;
  if (port === 0) {
    return {
      presetId: cleanId,
      probeKind: guide.probeKind,
      reachable: false,
      latencyMs: 1,
      endpoint: '127.0.0.1',
      statusMessageVi: 'Chưa xác định cổng kiểm tra cục bộ.',
      statusMessageEn: 'No loopback port configured for probe.',
    };
  }

  if (guide.probeKind === 'http') {
    const suffix = guide.defaultPath ?? '/';
    const httpRes = await probeLoopbackHttp(port, suffix, timeoutMs);
    const endpoint = `http://127.0.0.1:${port}${suffix}`;
    return {
      presetId: cleanId,
      probeKind: 'http',
      reachable: httpRes.ok,
      latencyMs: httpRes.latencyMs,
      endpoint,
      ...(httpRes.httpStatus !== undefined ? { httpStatus: httpRes.httpStatus } : {}),
      statusMessageVi: httpRes.ok
        ? `Đã kết nối thành công tới ${guide.hostAppName} tại ${endpoint} (${httpRes.latencyMs}ms).`
        : `Chưa thấy ${guide.hostAppName} mở cổng ${endpoint}. Hãy xem 3 bước bật plugin trong phần mềm bên dưới.`,
      statusMessageEn: httpRes.ok
        ? `Connected to ${guide.hostAppName} at ${endpoint} (${httpRes.latencyMs}ms).`
        : `${guide.hostAppName} is not listening on ${endpoint} yet. Follow the 3-step guide below.`,
    };
  }

  const tcpRes = await probeLoopbackTcp(port, timeoutMs);
  const endpoint = `tcp://127.0.0.1:${port}`;
  return {
    presetId: cleanId,
    probeKind: 'tcp',
    reachable: tcpRes.ok,
    latencyMs: tcpRes.latencyMs,
    endpoint,
    statusMessageVi: tcpRes.ok
      ? `Cổng ${endpoint} của ${guide.hostAppName} đang mở và sẵn sàng nhận lệnh AI (${tcpRes.latencyMs}ms)!`
      : `Cổng ${endpoint} chưa phản hồi (${guide.hostAppName} chưa mở hoặc chưa bật Bridge). Xem 3 bước bên dưới.`,
    statusMessageEn: tcpRes.ok
      ? `${guide.hostAppName} socket ${endpoint} is open and ready (${tcpRes.latencyMs}ms)!`
      : `Socket ${endpoint} is closed (${guide.hostAppName} not running or bridge disabled). Follow the 3 steps below.`,
  };
}
