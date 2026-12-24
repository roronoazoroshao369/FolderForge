/**
 * FolderForge Wave 9 — Creative, Adobe, AAA 3D DCC, CAD, VFX/Video & Game Omniverse MCP Presets (32 Presets).
 *
 * Merged into `UNIVERSAL_MCP_CATALOG` (`16` Core Creative/Game + `16` DevOps/Data/Docs/AI + `32` Omniverse = `64` Presets
 * across `12` Categories) while keeping `CREATIVE_MCP_CATALOG` (`16` presets) 100% backward-compatible.
 *
 * Every preset defaults to `facade: true` (`<id>__list_tools` + `<id>__call_tool` = 2 advertised slots),
 * protecting Google Gemini Web's <=85/100 tool ceiling while giving AI agents full access to
 * Photoshop, Illustrator, After Effects, Premiere Pro, Substance 3D Painter/Designer, Houdini, Maya,
 * Cinema 4D, ZBrush, FreeCAD, KiCad, Figma, Inkscape, Spine 2D, DaVinci Resolve, OBS, TouchDesigner,
 * Unreal Python/Blueprint, Roblox Studio, Godot CLI, GameMaker, Defold, REAPER, Ableton, Audacity & Wwise.
 */

export type OmniverseMcpCategory =
  | 'adobe-design-ui'
  | 'aaa-dcc-cad'
  | 'engines-metaverse-xr'
  | 'vfx-video-daw-audio';

export type OmniverseMcpTransport = 'stdio' | 'http' | 'sse';

export type OmniverseMcpCostTier = 'free-local' | 'freemium' | 'paid-api';

export interface OmniverseMcpCategoryMeta {
  readonly id: OmniverseMcpCategory;
  readonly label: string;
  readonly tabLabel: string;
  readonly description: string;
}

export interface OmniverseMcpConfigField {
  readonly key: string;
  readonly label: string;
  readonly target: 'url' | 'env' | 'header';
  readonly placeholder: string;
  readonly secret?: boolean | undefined;
  readonly defaultValue?: string | undefined;
  readonly hint?: string | undefined;
}

export interface OmniverseMcpPreset {
  readonly id: string;
  readonly title: string;
  readonly subtitleVi: string;
  readonly technicalSubtitle: string;
  readonly category: OmniverseMcpCategory;
  readonly transport: OmniverseMcpTransport;
  readonly command?: string | undefined;
  readonly args?: readonly string[] | undefined;
  readonly url?: string | undefined;
  readonly env?: Readonly<Record<string, string>> | undefined;
  readonly headers?: Readonly<Record<string, string>> | undefined;
  readonly hostCapabilityId?: string | undefined;
  readonly facade: true;
  readonly costTier: OmniverseMcpCostTier;
  readonly repoUrl: string;
  readonly tags: readonly string[];
  readonly configFields?: readonly OmniverseMcpConfigField[] | undefined;
}

export const CREATIVE_GAME_OMNIVERSE_CATEGORIES: readonly OmniverseMcpCategoryMeta[] = [
  {
    id: 'adobe-design-ui',
    label: 'Adobe CC, Photoshop, Vector & Pro UI/UX',
    tabLabel: 'Photoshop · Adobe · Figma',
    description:
      'Điều khiển trực tiếp Adobe Photoshop, Illustrator, trọn bộ Creative Cloud, Figma, Inkscape SVG, Spine 2D rigging và Canva.',
  },
  {
    id: 'aaa-dcc-cad',
    label: 'AAA 3D DCC, Substance PBR, Houdini, Maya & CAD',
    tabLabel: 'Substance · Houdini · Maya · CAD',
    description:
      'Làm vật liệu UDIM trên Substance 3D Painter/Designer, mô phỏng VFX/USD trên Houdini, rigging Maya, Cinema 4D, ZBrush, FreeCAD và KiCad.',
  },
  {
    id: 'engines-metaverse-xr',
    label: 'Expanded Game Engines, UE5 Blueprint, Roblox & 3D AI',
    tabLabel: 'UE5 Blueprint · Roblox · 2D/XR',
    description:
      'Tự động hóa sâu Blueprint/Niagara/PCG trên Unreal Engine 5, Roblox Studio Luau, Godot CLI, GameMaker, Defold, WebXR Shader và Meshy 3D AI.',
  },
  {
    id: 'vfx-video-daw-audio',
    label: 'DaVinci Resolve, Motion VFX, Broadcast & Game Audio DAW',
    tabLabel: 'Resolve · AE · OBS · DAW/Wwise',
    description:
      'Dựng phim & chỉnh màu DaVinci Resolve, After Effects VFX, OBS Studio quay trailer, TouchDesigner, REAPER, Ableton, Audacity và Wwise/FMOD.',
  },
] as const;

export const CREATIVE_GAME_OMNIVERSE_PRESETS: readonly OmniverseMcpPreset[] = [
  // ===========================================================================
  // 1. adobe-design-ui — Adobe CC, Photoshop, Vector & Pro UI/UX (8 presets)
  // ===========================================================================
  {
    id: 'photoshop-mcp',
    title: 'Adobe Photoshop 127-Tool Layer & Action MCP',
    subtitleVi:
      'Điều khiển trực tiếp Adobe Photoshop (127 công cụ): quản lý Layer, Smart Object, Mask, tách nền, chỉnh màu không phá hủy và xuất hàng loạt tài nguyên game/UI.',
    technicalSubtitle: 'npx -y @alisaitteke/photoshop-mcp · Windows COM & macOS AppleScript',
    category: 'adobe-design-ui',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', '@alisaitteke/photoshop-mcp'],
    hostCapabilityId: 'photoshop',
    facade: true,
    costTier: 'free-local',
    repoUrl: 'https://github.com/alisaitteke/photoshop-mcp',
    tags: ['photoshop', 'adobe', 'psd', 'layers', 'mask', 'raster', '2d-art', 'thiet-ke-do-hoa'],
  },
  {
    id: 'adobe-cc-suite-mcp',
    title: 'Adobe Creative Cloud Unified Pipeline MCP (72 Tools)',
    subtitleVi:
      'Một cổng MCP duy nhất kết nối xuyên suốt Photoshop, Illustrator, After Effects, Premiere Pro, InDesign, Character Animator (14 viseme) và Media Encoder kèm ảnh xem trước trực tiếp.',
    technicalSubtitle: 'npx -y @ajsmonty/adobe-mcp · PS + AI + AE + Premiere + Character Animator',
    category: 'adobe-design-ui',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', '@ajsmonty/adobe-mcp'],
    hostCapabilityId: 'photoshop',
    facade: true,
    costTier: 'free-local',
    repoUrl: 'https://github.com/AJSMonty/adobe-mcp',
    tags: [
      'adobe',
      'creative-cloud',
      'photoshop',
      'illustrator',
      'after-effects',
      'premiere-pro',
      'character-animator',
      'indesign',
    ],
  },
  {
    id: 'illustrator-mcp',
    title: 'Adobe Illustrator Vector Artboard & Iconography MCP',
    subtitleVi:
      'Tạo và biến đổi đường cong Bézier, Artboard, Boolean Path, bảng màu thương hiệu và xuất bộ icon/HUD vector đa độ phân giải (SVG/PDF/PNG) trên Adobe Illustrator.',
    technicalSubtitle: 'npx -y adobe-illustrator-mcp · ExtendScript Vector Automation',
    category: 'adobe-design-ui',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', 'adobe-illustrator-mcp'],
    hostCapabilityId: 'illustrator',
    facade: true,
    costTier: 'free-local',
    repoUrl: 'https://github.com/AJSMonty/adobe-mcp',
    tags: ['illustrator', 'adobe', 'vector', 'svg', 'icon', 'artboard', 'logo', 'hud'],
  },
  {
    id: 'figma-developer-mcp',
    title: 'Figma Developer Design-to-Code & UI Variables MCP',
    subtitleVi:
      'Đọc cấu trúc Frame, Auto-Layout, Component Variants, Design Variables và xuất tài nguyên giao diện trực tiếp từ tệp thiết kế Figma sang React/Tailwind hoặc Game HUD.',
    technicalSubtitle: 'npx -y figma-developer-mcp --stdio · FIGMA_API_KEY',
    category: 'adobe-design-ui',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', 'figma-developer-mcp', '--stdio'],
    facade: true,
    costTier: 'freemium',
    repoUrl: 'https://github.com/GLips/Figma-Context-MCP',
    tags: ['figma', 'ui-ux', 'design-tokens', 'auto-layout', 'hud', 'wireframe', 'giao-dien'],
    configFields: [
      {
        key: 'FIGMA_API_KEY',
        label: 'FIGMA_API_KEY',
        target: 'env',
        placeholder: 'figd_...',
        secret: true,
        hint: 'Personal Access Token của Figma (lưu mã hóa 0600 và tự che dấu trên trình duyệt).',
      },
    ],
  },
  {
    id: 'figma-remote-mcp',
    title: 'Figma Official Cloud Streamable HTTP MCP',
    subtitleVi:
      'Kết nối trực tiếp tới máy chủ MCP chính thức của Figma (`mcp.figma.com`) để truy vấn Code Connect, hệ thống Design Rules và đồng bộ thông số giao diện.',
    technicalSubtitle: 'HTTP https://mcp.figma.com/mcp · Official Figma MCP Server',
    category: 'adobe-design-ui',
    transport: 'http',
    url: 'https://mcp.figma.com/mcp',
    facade: true,
    costTier: 'freemium',
    repoUrl: 'https://github.com/mcp/com.figma.mcp',
    tags: ['figma', 'official', 'code-connect', 'design-system', 'http-mcp', 'ui'],
    configFields: [
      {
        key: 'Authorization',
        label: 'Authorization Header (Bearer Token)',
        target: 'header',
        placeholder: 'Bearer figd_...',
        secret: true,
        hint: 'Token xác thực Figma (tự động che dấu an toàn trên giao diện quản trị).',
      },
    ],
  },
  {
    id: 'inkscape-mcp',
    title: 'Inkscape Vector SVG, Path Boolean & Trace Bitmap MCP',
    subtitleVi:
      'Tự động hóa Inkscape mã nguồn mở: dựng vector SVG chuẩn xác, cắt/hợp hình học Boolean, chuyển ảnh bitmap sang nét vẽ vector và xuất bộ UI icon đa tỷ lệ.',
    technicalSubtitle: 'uvx inkscape-mcp · Open-Source SVG & CLI/Actions Bridge',
    category: 'adobe-design-ui',
    transport: 'stdio',
    command: 'uvx',
    args: ['inkscape-mcp'],
    hostCapabilityId: 'inkscape',
    facade: true,
    costTier: 'free-local',
    repoUrl: 'https://github.com/dcc-mcp/dcc-mcp-core',
    tags: ['inkscape', 'svg', 'vector', 'trace-bitmap', 'boolean-ops', 'open-source', '2d'],
  },
  {
    id: 'spine2d-rig-mcp',
    title: 'Spine 2D & DragonBones Skeletal Animation MCP',
    subtitleVi:
      'Thiết lập bộ xương 2D (Bones, Slots, Skins, IK Constraints, Mesh Deform) và xuất hoạt ảnh JSON/Binary mượt mà cho nhân vật 2D trên Unity, Godot và Unreal.',
    technicalSubtitle: 'npx -y spine-mcp-server · Spine 4.2 & DragonBones JSON Rigging',
    category: 'adobe-design-ui',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', 'spine-mcp-server'],
    facade: true,
    costTier: 'free-local',
    repoUrl: 'https://github.com/EsotericSoftware/spine-runtimes',
    tags: ['spine', 'spine2d', 'dragonbones', 'live2d', 'skeletal-animation', '2d-rigging'],
  },
  {
    id: 'canva-design-mcp',
    title: 'Canva Design, Steam Capsule & Social Kit MCP',
    subtitleVi:
      'Tạo nhanh ảnh bìa Steam Capsule, banner cửa hàng ứng dụng, poster sự kiện game và bộ ấn phẩm truyền thông đồng bộ thương hiệu qua Canva MCP.',
    technicalSubtitle: 'npx -y @canva/cli@latest mcp · Official Canva Design CLI',
    category: 'adobe-design-ui',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', '@canva/cli@latest', 'mcp'],
    facade: true,
    costTier: 'freemium',
    repoUrl: 'https://github.com/canva-sdks/canva-cli',
    tags: ['canva', 'marketing-art', 'steam-capsule', 'banner', 'thumbnail', 'poster'],
  },

  // ===========================================================================
  // 2. aaa-dcc-cad — AAA 3D DCC, Substance PBR, Houdini, Maya & CAD (8 presets)
  // ===========================================================================
  {
    id: 'substance-painter-mcp',
    title: 'Adobe Substance 3D Painter UDIM, Smart Material & Baker MCP',
    subtitleVi:
      'Điều khiển Substance 3D Painter (79 công cụ): quản lý cây Layer, Smart Material, Smart Mask, UDIM, bake Normal/AO/Curvature từ mesh high-poly và xuất gói PBR cho UE5/Unity/Godot.',
    technicalSubtitle: 'uvx substance-painter-mcp · Remote Scripting localhost:60041',
    category: 'aaa-dcc-cad',
    transport: 'stdio',
    command: 'uvx',
    args: ['substance-painter-mcp'],
    env: { SP_MCP_PORT: '60041' },
    hostCapabilityId: 'substance_painter',
    facade: true,
    costTier: 'free-local',
    repoUrl: 'https://github.com/elliezu/SubstancePainterMCP',
    tags: [
      'substance-painter',
      'pbr',
      'udim',
      'smart-material',
      'mesh-baking',
      'texture-painting',
      '3d',
    ],
    configFields: [
      {
        key: 'SP_MCP_PORT',
        label: 'SP_MCP_PORT (Cổng Remote Scripting)',
        target: 'env',
        placeholder: '60041',
        defaultValue: '60041',
        hint: 'Mở Substance 3D Painter kèm cờ --enable-remote-scripting (mặc định lắng nghe cổng 60041).',
      },
    ],
  },
  {
    id: 'substance-designer-mcp',
    title: 'Adobe Substance 3D Designer Procedural `.sbs/.sbsar` MCP',
    subtitleVi:
      'Xây dựng đồ thị node vật liệu tham số (.sbs), tinh chỉnh biến thể procedural và biên dịch/kết xuất tự động gói `.sbsar` 4K/8K bằng bộ công cụ CLI của Substance Designer.',
    technicalSubtitle: 'uvx cavi-substance-designer-mcp · Node Graph & sbsrender/sbscooker',
    category: 'aaa-dcc-cad',
    transport: 'stdio',
    command: 'uvx',
    args: ['cavi-substance-designer-mcp'],
    hostCapabilityId: 'substance_designer',
    facade: true,
    costTier: 'free-local',
    repoUrl: 'https://github.com/cavi-ai/substance-mcp',
    tags: ['substance-designer', 'sbsar', 'procedural-material', 'node-graph', 'pbr', 'tileable'],
  },
  {
    id: 'houdini-fx-mcp',
    title: 'SideFX Houdini 215-Tool SOP/DOP/VEX/PDG & OpenUSD MCP',
    subtitleVi:
      'Kết nối sâu SideFX Houdini (215 công cụ): dựng địa hình/kiến trúc procedural SOPs, mô phỏng cháy nổ/chất lỏng DOPs, viết VEX wrangle, đóng gói HDA và quản trị Solaris OpenUSD.',
    technicalSubtitle: 'uvx fxhoudinimcp · Houdini 20.5+/21+ hwebserver Bridge',
    category: 'aaa-dcc-cad',
    transport: 'stdio',
    command: 'uvx',
    args: ['fxhoudinimcp'],
    hostCapabilityId: 'houdini',
    facade: true,
    costTier: 'free-local',
    repoUrl: 'https://github.com/healkeiser/fxhoudinimcp',
    tags: ['houdini', 'sidefx', 'procedural', 'vfx', 'vex', 'openusd', 'hda', 'solaris', 'pdg'],
  },
  {
    id: 'maya-dcc-mcp',
    title: 'Autodesk Maya Rigging, NURBS Groom & Animation MCP',
    subtitleVi:
      'Tự động hóa Autodesk Maya qua chuẩn MCP: kiểm tra scene, tạo hệ xương Joint/SkinCluster, chỉnh đường cong hoạt ảnh (Animation Curves), groom lông tóc NURBS và xuất FBX/OpenUSD.',
    technicalSubtitle: 'uvx dcc-mcp-maya · Rust Sidecar + Qt Main-Thread Dispatcher',
    category: 'aaa-dcc-cad',
    transport: 'stdio',
    command: 'uvx',
    args: ['dcc-mcp-maya'],
    hostCapabilityId: 'maya',
    facade: true,
    costTier: 'free-local',
    repoUrl: 'https://github.com/dcc-mcp/dcc-mcp-maya',
    tags: ['maya', 'autodesk', 'rigging', 'animation', 'skinning', 'fbx', 'openusd', '3d-dcc'],
  },
  {
    id: 'cinema4d-mcp',
    title: 'Maxon Cinema 4D MoGraph, Splines & Redshift MCP',
    subtitleVi:
      'Điều khiển Cinema 4D trực tiếp từ AI: thiết lập hệ thống MoGraph Cloner/Effector, Spline 3D, ánh sáng Redshift, camera rig và kết xuất motion graphics.',
    technicalSubtitle: 'uvx cinema4d-mcp-server · Cinema 4D Socket & Redshift Bridge',
    category: 'aaa-dcc-cad',
    transport: 'stdio',
    command: 'uvx',
    args: ['cinema4d-mcp-server'],
    hostCapabilityId: 'cinema4d',
    facade: true,
    costTier: 'free-local',
    repoUrl: 'https://github.com/ttiimmaacc/cinema4d-mcp',
    tags: ['cinema4d', 'c4d', 'mograph', 'redshift', 'motion-graphics', 'maxon', '3d'],
  },
  {
    id: 'zbrush-dcc-mcp',
    title: 'Maxon ZBrush High-Poly Sculpt, ZRemesher & Map Bake MCP',
    subtitleVi:
      'Phối hợp quy trình điêu khắc nhân vật/quái vật chi tiết cao trên ZBrush: quản lý SubTool, DynaMesh, đi lại lưới ZRemesher, UV Master và trích xuất Normal/Displacement map.',
    technicalSubtitle: 'uvx --from dcc-mcp-core dccmcp · ZBrush & Sculpt Pipeline Adapter',
    category: 'aaa-dcc-cad',
    transport: 'stdio',
    command: 'uvx',
    args: ['--from', 'dcc-mcp-core', 'dccmcp'],
    facade: true,
    costTier: 'free-local',
    repoUrl: 'https://github.com/dcc-mcp/dcc-mcp-core',
    tags: ['zbrush', 'sculpting', 'zremesher', 'dynamesh', 'high-poly', 'displacement', 'character'],
  },
  {
    id: 'freecad-mcp',
    title: 'FreeCAD Parametric B-Rep Mechanical & Prop CAD MCP',
    subtitleVi:
      'Dựng mô hình cơ khí chính xác B-Rep, PartDesign, bo góc Fillet/Chamfer, lắp ghép Assembly và xuất tệp STEP/IGES/STL/glTF cho đạo cụ sci-fi, vũ khí và in 3D.',
    technicalSubtitle: 'uvx freecad-mcp · XML-RPC / Python B-Rep Solid CAD',
    category: 'aaa-dcc-cad',
    transport: 'stdio',
    command: 'uvx',
    args: ['freecad-mcp'],
    hostCapabilityId: 'freecad',
    facade: true,
    costTier: 'free-local',
    repoUrl: 'https://github.com/neka-nat/freecad-mcp',
    tags: ['freecad', 'cad', 'brep', 'step', 'iges', 'stl', 'hard-surface', '3d-printing'],
  },
  {
    id: 'kicad-pcb-mcp',
    title: 'KiCad Schematic, PCB & Custom Game Controller MCP',
    subtitleVi:
      'Thiết kế sơ đồ nguyên lý, bố trí mạch in PCB, kiểm tra DRC và xuất Gerber + mô hình 3D STEP cho tay cầm chơi game tùy biến, thiết bị arcade và phần cứng tương tác.',
    technicalSubtitle: 'uvx kicad-mcp · KiCad 8/9 IPC & kicad-cli Automation',
    category: 'aaa-dcc-cad',
    transport: 'stdio',
    command: 'uvx',
    args: ['kicad-mcp'],
    hostCapabilityId: 'kicad',
    facade: true,
    costTier: 'free-local',
    repoUrl: 'https://github.com/lamaalrajih/kicad-mcp',
    tags: ['kicad', 'pcb', 'hardware', 'arcade-controller', 'electronics', 'schematics'],
  },

  // ===========================================================================
  // 3. engines-metaverse-xr — Expanded Game Engines, UE5 Blueprint & Roblox (8 presets)
  // ===========================================================================
  {
    id: 'unreal-python-blueprint-mcp',
    title: 'Unreal Engine 5 Blueprint Graph, Niagara & PCG Deep MCP',
    subtitleVi:
      'Bổ trợ chuyên sâu cho UE5: tạo và nối dây node Blueprint trực tiếp, tinh chỉnh hạt Niagara VFX, đồ thị địa hình PCG, Sequencer cinematic và Material Editor qua socket TCP.',
    technicalSubtitle: 'uvx unreal-mcp · chongdashu/unreal-mcp TCP 127.0.0.1:55557',
    category: 'engines-metaverse-xr',
    transport: 'stdio',
    command: 'uvx',
    args: ['unreal-mcp'],
    env: { UNREAL_MCP_HOST: '127.0.0.1', UNREAL_MCP_PORT: '55557' },
    hostCapabilityId: 'unreal',
    facade: true,
    costTier: 'free-local',
    repoUrl: 'https://github.com/chongdashu/unreal-mcp',
    tags: ['unreal', 'ue5', 'blueprint', 'niagara', 'pcg', 'sequencer', 'material-editor', 'cpp'],
    configFields: [
      {
        key: 'UNREAL_MCP_PORT',
        label: 'UNREAL_MCP_PORT',
        target: 'env',
        placeholder: '55557',
        defaultValue: '55557',
        hint: 'Cổng TCP của plugin UnrealMCP bên trong Unreal Editor (mặc định 55557).',
      },
    ],
  },
  {
    id: 'roblox-studio-mcp',
    title: 'Roblox Studio Live DataModel, Luau & Terrain MCP',
    subtitleVi:
      'Điều khiển phiên Roblox Studio trực tiếp: truy vấn/tạo Instance trong DataModel, viết & kiểm thử mã Luau, sinh địa hình Terrain, chỉnh ánh sáng và chụp ảnh màn hình Studio.',
    technicalSubtitle: 'npx -y roblox-mcp-pro@latest · Live Studio Plugin & Luau Sync',
    category: 'engines-metaverse-xr',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', 'roblox-mcp-pro@latest'],
    hostCapabilityId: 'roblox',
    facade: true,
    costTier: 'free-local',
    repoUrl: 'https://github.com/PeerapolSelanon/roblox-mcp-pro',
    tags: ['roblox', 'roblox-studio', 'luau', 'datamodel', 'terrain', 'multiplayer', 'metaverse'],
  },
  {
    id: 'godot-editor-mcp',
    title: 'Godot 4 External Editor CLI & Scene Plugin MCP',
    subtitleVi:
      'Cầu nối bổ trợ cho Godot 4 Editor plugin bên ngoài (song hành cùng 100+ công cụ `game_*` nội sinh của FolderForge) để chạy kịch bản EditorScript và quản lý UID tài nguyên.',
    technicalSubtitle: 'npx -y @coding-solo/godot-mcp · Godot 4.x Editor & CLI Bridge',
    category: 'engines-metaverse-xr',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', '@coding-solo/godot-mcp'],
    hostCapabilityId: 'godot',
    facade: true,
    costTier: 'free-local',
    repoUrl: 'https://github.com/Coding-Solo/godot-mcp',
    tags: ['godot', 'godot4', 'gdscript', 'tscn', 'tres', 'game-engine'],
  },
  {
    id: 'gamemaker-mcp',
    title: 'GameMaker Studio 2 (`.yyp` / GML) 2D Engine MCP',
    subtitleVi:
      'Khám phá cấu trúc dự án `.yyp`, viết/kiểm tra mã GML (GameMaker Language), tạo Object, Event, Room, Sprite và tối ưu hóa game 2D thương mại trên GameMaker.',
    technicalSubtitle: 'npx -y gamemaker-mcp · YYP Resource Tree & GML Tooling',
    category: 'engines-metaverse-xr',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', 'gamemaker-mcp'],
    facade: true,
    costTier: 'free-local',
    repoUrl: 'https://github.com/GameMakerDiscord/gamemaker-mcp',
    tags: ['gamemaker', 'gml', 'yyp', '2d-game', 'indie-game', 'pixel-game'],
  },
  {
    id: 'defold-2d-mcp',
    title: 'Defold Lua Lightweight 2D/Web/Mobile Engine MCP',
    subtitleVi:
      'Quản lý Collection, GameObject, Lua Script, GuiScript, Atlas và chạy Bob.jar đóng gói siêu nhẹ cho game 2D di động & HTML5 trên engine mã nguồn mở Defold.',
    technicalSubtitle: 'npx -y defold-mcp · Collection/Protobuf & Lua Editor HTTP API',
    category: 'engines-metaverse-xr',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', 'defold-mcp'],
    facade: true,
    costTier: 'free-local',
    repoUrl: 'https://github.com/defold/defold',
    tags: ['defold', 'lua', 'mobile-game', 'html5-game', '2d-engine'],
  },
  {
    id: 'threejs-webxr-mcp',
    title: 'Three.js, React Three Fiber & Shadertoy GLSL/WGSL MCP',
    subtitleVi:
      'Tra cứu, thử nghiệm trực tiếp shader GLSL/WGSL, hiệu ứng hậu kỳ post-processing và dựng cảnh game 3D trên Web / WebXR bằng Three.js, R3F và Babylon.js.',
    technicalSubtitle: 'npx -y shadertoy-mcp · GLSL/WGSL & WebGL/WebGPU Shader Hub',
    category: 'engines-metaverse-xr',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', 'shadertoy-mcp'],
    facade: true,
    costTier: 'free-local',
    repoUrl: 'https://github.com/Shadertoy-MCP/shadertoy-mcp',
    tags: ['threejs', 'r3f', 'babylonjs', 'webxr', 'shadertoy', 'glsl', 'wgsl', 'webgpu'],
  },
  {
    id: 'meshy-3d-ai-mcp',
    title: 'Meshy 3D AI Text/Image-to-PBR-Mesh & Auto-Rig MCP',
    subtitleVi:
      ' Biến mô tả văn bản hoặc ảnh concept 2D thành mô hình 3D có sẵn UV, bản đồ vật liệu PBR (Albedo/Metallic/Roughness/Normal) và gắn xương hoạt ảnh chuẩn GLB/FBX.',
    technicalSubtitle: 'uvx meshy-mcp · Text/Image to Rigged GLB/FBX/USDZ',
    category: 'engines-metaverse-xr',
    transport: 'stdio',
    command: 'uvx',
    args: ['meshy-mcp'],
    facade: true,
    costTier: 'paid-api',
    repoUrl: 'https://github.com/meshy-dev/meshy-ai-mcp-server',
    tags: ['meshy', 'text-to-3d', 'image-to-3d', 'auto-rigging', 'glb', 'fbx', 'ai-3d'],
    configFields: [
      {
        key: 'MESHY_API_KEY',
        label: 'MESHY_API_KEY',
        target: 'env',
        placeholder: 'msy_...',
        secret: true,
        hint: 'API Key của Meshy.ai (lưu mã hóa 0600 và tự che dấu trên trình duyệt).',
      },
    ],
  },
  {
    id: 'dcc-mcp-core-gateway',
    title: 'DCC-MCP Studio Gateway (3ds Max · Nuke · Katana · RenderDoc)',
    subtitleVi:
      'Cổng điều phối sản xuất phim/game chuẩn công nghiệp (Rust `dcc-mcp-core`): kết nối đồng nhất 3ds Max, Foundry Nuke, Katana, MotionBuilder, MaterialX, OpenUSD và RenderDoc.',
    technicalSubtitle: 'HTTP http://127.0.0.1:9765/mcp · dcc-mcp-core Studio Harness',
    category: 'engines-metaverse-xr',
    transport: 'http',
    url: 'http://127.0.0.1:9765/mcp',
    facade: true,
    costTier: 'free-local',
    repoUrl: 'https://github.com/dcc-mcp/dcc-mcp-core',
    tags: ['dcc-mcp', '3ds-max', 'nuke', 'katana', 'motionbuilder', 'materialx', 'renderdoc', 'tracy'],
    configFields: [
      {
        key: 'url',
        label: 'DCC-MCP Gateway URL',
        target: 'url',
        placeholder: 'http://127.0.0.1:9765/mcp',
        defaultValue: 'http://127.0.0.1:9765/mcp',
        hint: 'Địa chỉ máy chủ cục bộ khi chạy `dccmcp` gateway trên máy trạm đồ họa.',
      },
    ],
  },

  // ===========================================================================
  // 4. vfx-video-daw-audio — DaVinci Resolve, VFX, Broadcast & Game Audio (8 presets)
  // ===========================================================================
  {
    id: 'davinci-resolve-mcp',
    title: 'DaVinci Resolve Studio NLE, Color, Fusion & Fairlight MCP',
    subtitleVi:
      'Điều khiển toàn diện DaVinci Resolve: dựng timeline trailer game, quản lý Media Pool, chỉnh màu Color Grading LUT, ghép kỹ xảo node Fusion, âm thanh Fairlight và render hàng loạt.',
    technicalSubtitle: 'npx -y davinci-resolve-mcp · Resolve Scripting API + Fusion Nodes',
    category: 'vfx-video-daw-audio',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', 'davinci-resolve-mcp'],
    hostCapabilityId: 'davinci_resolve',
    facade: true,
    costTier: 'free-local',
    repoUrl: 'https://github.com/samuelgursky/davinci-resolve-mcp',
    tags: [
      'davinci-resolve',
      'video-editing',
      'color-grading',
      'fusion-vfx',
      'fairlight',
      'game-trailer',
    ],
  },
  {
    id: 'after-effects-mcp',
    title: 'Adobe After Effects Motion, Expressions & Flipbook VFX MCP',
    subtitleVi:
      'Tạo Composition, hiệu ứng chuyển động UI, biểu thức JavaScript Expressions, Lottie JSON và kết xuất chuỗi ảnh PNG Flipbook cho hiệu ứng chiêu thức trong game.',
    technicalSubtitle: 'npx -y after-effects-mcp · Comp, Keyframes, Expressions & Render Queue',
    category: 'vfx-video-daw-audio',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', 'after-effects-mcp'],
    hostCapabilityId: 'aftereffects',
    facade: true,
    costTier: 'free-local',
    repoUrl: 'https://github.com/AJSMonty/adobe-mcp',
    tags: ['after-effects', 'motion-graphics', 'vfx', 'flipbook', 'lottie', 'keyframes', 'adobe'],
  },
  {
    id: 'obs-studio-mcp',
    title: 'OBS Studio WebSocket Capture, Gameplay Trailer & Stream MCP',
    subtitleVi:
      'Tự động quay video gameplay/devlog chất lượng cao, chuyển cảnh Scene, bật/tắt nguồn thu cửa sổ game, điều khiển bộ trộn âm thanh và phát trực tiếp qua OBS WebSocket v5.',
    technicalSubtitle: 'npx -y obs-mcp · OBS WebSocket ws://127.0.0.1:4455',
    category: 'vfx-video-daw-audio',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', 'obs-mcp'],
    env: { OBS_WEBSOCKET_URL: 'ws://127.0.0.1:4455' },
    hostCapabilityId: 'obs',
    facade: true,
    costTier: 'free-local',
    repoUrl: 'https://github.com/royshil/obs-mcp',
    tags: ['obs', 'obs-studio', 'screen-recording', 'gameplay-capture', 'streaming', 'trailer'],
    configFields: [
      {
        key: 'OBS_WEBSOCKET_PASSWORD',
        label: 'OBS_WEBSOCKET_PASSWORD (Tùy chọn)',
        target: 'env',
        placeholder: 'obs_ws_secret...',
        secret: true,
        hint: 'Mật khẩu Tools -> WebSocket Server Settings trong OBS (được che dấu bảo mật 0600).',
      },
    ],
  },
  {
    id: 'touchdesigner-mcp',
    title: 'TouchDesigner Real-Time Node Shaders & Interactive Visuals MCP',
    subtitleVi:
      'Kết nối các toán tử TOP/CHOP/SOP/DAT, viết GLSL shader thời gian thực, tạo hiệu ứng thị giác phản ứng theo âm thanh (Audio-Reactive) và trình diễn tương tác.',
    technicalSubtitle: 'npx -y touchdesigner-mcp-server · Live Operator & GLSL Graph',
    category: 'vfx-video-daw-audio',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', 'touchdesigner-mcp-server'],
    facade: true,
    costTier: 'free-local',
    repoUrl: 'https://github.com/8beeeaaat/touchdesigner-mcp',
    tags: ['touchdesigner', 'generative-art', 'glsl', 'realtime-vfx', 'audio-reactive', 'vj'],
  },
  {
    id: 'reaper-daw-mcp',
    title: 'REAPER Game Audio DAW, ReaScript & Stem Matrix Render MCP',
    subtitleVi:
      'Điều khiển trạm âm thanh số #1 của ngành làm game (REAPER): thiết kế hàng trăm biến thể SFX bước chân/vũ khí, tự động hóa FX chain, trộn nhạc và xuất Region Matrix chuẩn xác.',
    technicalSubtitle: 'npx -y @twelvetake/reaper-mcp · ReaScript, FX Chains & Region Matrix',
    category: 'vfx-video-daw-audio',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', '@twelvetake/reaper-mcp'],
    hostCapabilityId: 'reaper',
    facade: true,
    costTier: 'free-local',
    repoUrl: 'https://github.com/TwelveTake-Studios/reaper-mcp',
    tags: ['reaper', 'daw', 'game-audio', 'sound-design', 'sfx', 'reascript', 'mixing', 'mastering'],
  },
  {
    id: 'ableton-live-mcp',
    title: 'Ableton Live MIDI Composition, Synth & Adaptive Loop MCP',
    subtitleVi:
      'Sáng tác nhạc nền game tương tác (Adaptive BGM), viết hòa âm/giai điệu MIDI, điều chỉnh nhạc cụ ảo trong Session/Arrangement View trực tiếp trên Ableton Live.',
    technicalSubtitle: 'uvx ableton-mcp · Live Remote Script Socket Bridge',
    category: 'vfx-video-daw-audio',
    transport: 'stdio',
    command: 'uvx',
    args: ['ableton-mcp'],
    facade: true,
    costTier: 'free-local',
    repoUrl: 'https://github.com/ahujasid/ableton-mcp',
    tags: ['ableton', 'ableton-live', 'midi', 'soundtrack', 'bgm', 'music-production', 'synth'],
  },
  {
    id: 'audacity-mcp',
    title: 'Audacity 144-Tool Local Voice Cleanup, LUFS & Mastering MCP',
    subtitleVi:
      'Xử lý âm thanh/thoại nhân vật 100% cục bộ qua Named Pipe của Audacity (144 công cụ): khử nhiễu nền, cắt khoảng lặng, chuẩn hóa âm lượng LUFS cho game và xuất hàng loạt WAV/OGG.',
    technicalSubtitle: 'uvx audacity-mcp · 144 Local Named-Pipe Audio & Mastering Tools',
    category: 'vfx-video-daw-audio',
    transport: 'stdio',
    command: 'uvx',
    args: ['audacity-mcp'],
    hostCapabilityId: 'audacity',
    facade: true,
    costTier: 'free-local',
    repoUrl: 'https://github.com/xDarkzx/Audacity-MCP',
    tags: ['audacity', 'audio-editing', 'noise-reduction', 'lufs', 'voiceover', 'ogg', 'wav'],
  },
  {
    id: 'wwise-waapi-mcp',
    title: 'Audiokinetic Wwise WAAPI & FMOD Interactive Game Audio MCP',
    subtitleVi:
      'Quản lý sự kiện âm thanh động (Events, RTPC, Switches, States, Attenuation, SoundBank) qua giao thức Wwise Authoring API (WAAPI) cho dự án Unreal, Unity và Godot.',
    technicalSubtitle: 'npx -y wwise-mcp · WAAPI ws://127.0.0.1:8080/waapi',
    category: 'vfx-video-daw-audio',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', 'wwise-mcp'],
    env: { WAAPI_URL: 'ws://127.0.0.1:8080/waapi' },
    facade: true,
    costTier: 'free-local',
    repoUrl: 'https://github.com/Audiokinetic/waapi-client-typescript',
    tags: ['wwise', 'fmod', 'waapi', 'spatial-audio', 'rtpc', 'soundbank', 'game-audio'],
    configFields: [
      {
        key: 'WAAPI_URL',
        label: 'WAAPI_URL',
        target: 'env',
        placeholder: 'ws://127.0.0.1:8080/waapi',
        defaultValue: 'ws://127.0.0.1:8080/waapi',
        hint: 'Bật Enable Wwise Authoring API trong User Preferences của Wwise (mặc định cổng 8080).',
      },
    ],
  },
] as const;
