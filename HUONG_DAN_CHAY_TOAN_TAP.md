# HƯỚNG DẪN CHẠY & VẬN HÀNH TOÀN TẬP FOLDERFORGE (SELF-HOST + MISSION CONTROL + WEB/CLI MCP)

Tài liệu này hướng dẫn từng bước từ A đến Z để giải nén, kiểm thử, chạy **Self-Host FolderForge** trên **Windows, macOS và Linux**, mở **Mission Control Dashboard**, và kết nối với mọi **Web AI Agent** (ChatGPT, Claude Web, Custom MCP Host) cũng như **CLI / IDE Agent** (Claude Desktop, Cursor, Codex CLI).

---

## 1. Kiến trúc cổng dịch vụ mặc định

| Thành phần | Cổng mặc định | Địa chỉ truy cập | Chức năng chính |
| --- | --- | --- | --- |
| **Streamable HTTP MCP** | `7410` | `http://127.0.0.1:7410/mcp` | Điểm cuối giao thức MCP chuẩn cho Web AI Agent & CLI Agent |
| **Mission Control Dashboard** | `7420` | `http://127.0.0.1:7420` | Giao diện quản trị cấu hình policy, xem công cụ/giác quan máy host, quản lý Fleet & Tunnels, lấy cấu hình MCP 1-click |
| **Multi-Project Gateway** *(tùy chọn)* | Theo file cấu hình | `http://127.0.0.1:<port>/projects/<id>/mcp` | Cổng điều phối đa dự án độc lập hỗ trợ Bearer Token và OAuth 2.1 |

---

## 2. Cách 1 (Khuyên dùng — KHÔNG CẦN DOCKER) — Click chạy ngay 1 chạm trên Windows, macOS, Linux

FolderForge được thiết kế để **chạy trực tiếp 100% không cần Docker** trên cả **Windows, macOS và Linux** (sử dụng cơ chế cách ly tiến trình bản địa `sandbox.mode = process` kèm đầy đủ rào chắn đường dẫn, chặn lệnh nguy hiểm, quét khóa bí mật và nhật ký kiểm toán). Bạn chỉ cần cài **Node.js 22 LTS** một lần duy nhất (tải tại `https://nodejs.org/`), sau đó bấm chạy file khởi động tương ứng với hệ điều hành:

### Dành cho người dùng phổ thông (Click đúp là mở thẳng Dashboard)

Giải nén thư mục `FolderForge/` rồi mở trực tiếp theo hệ điều hành của bạn:

- **Trên Windows (10 / 11)**: Nháy đúp chuột vào file **`Start-FolderForge.bat`** ngay ngoài thư mục gốc.
- **Trên macOS (Apple Silicon / Intel)**: Nháy đúp chuột vào file **`Start-FolderForge.command`** trong Finder *(nếu macOS hỏi quyền mở lần đầu, bấm Chuột phải -> Open)*.
- **Trên Linux (Ubuntu / Debian / Fedora / Arch)**: Nháy đúp hoặc mở Terminal chạy:
  ```bash
  ./Start-FolderForge.sh
  ```
- **Hoặc gõ 1 lệnh duy nhất trên mọi hệ điều hành**:
  ```bash
  npm run quickstart
  ```

### Điều gì tự động diễn ra khi bạn bấm chạy? (User không cần cấu hình tay)
1. **Tự động cài đặt & biên dịch (chỉ ở lần mở đầu tiên)**: Script `scripts/quickstart.mjs` tự kiểm tra và cài đặt thư viện + biên dịch giao diện **Mission Control Dashboard** nếu chưa có; từ lần mở thứ 2 trở đi khởi động chỉ mất **~1 giây**.
2. **Tự động sinh & lưu khóa bảo mật (`0600`)**: Tự tạo mã token ngẫu nhiên 64 ký tự lưu an toàn tại `.folderforge/quickstart-auth.json` và dùng lại ổn định qua các lần khởi động lại.
3. **Tự động mở Default Fleet tại Thư mục gốc Hệ điều hành (`C:\` trên Windows · `/` trên Linux & macOS)**: Ngay lần chạy đầu tiên (khi chưa có Fleet nào), hệ thống tự động mở quyền truy cập toàn bộ ổ đĩa gốc (`C:\`, `D:\`... trên Windows; `/` trên Linux & macOS — vẫn khóa cứng kho xác thực nội bộ `operator-consent` và thư mục nhạy cảm `.ssh`/`.aws`/`.gnupg`) và khởi tạo sẵn **Default OS-Root Fleet** để AI làm việc xuyên suốt mọi thư mục dự án mà không cần tạo lại từng folder lẻ.
4. **Tự động chọn cổng trống & chống chạy trùng**: Mặc định mở `http://127.0.0.1:7420/app` (Dashboard) và `http://127.0.0.1:7410/mcp` (Web/CLI MCP). Nếu bạn lỡ nháy đúp lần nữa khi ứng dụng đang chạy, hệ thống không báo lỗi trùng cổng mà tự mở lại tab Dashboard cho bạn.
5. **Tự động mở trình duyệt & đăng nhập sẵn + Tự nối lại Tunnel cố định (`AUTO-START ON`)**: Trình duyệt mặc định tự bật lên và đăng nhập thẳng vào **Mission Control Dashboard**, đồng thời tự động khôi phục các Named/Connector Tunnel đã lưu tại `.folderforge/tunnels.json` có bật cờ `AUTO-START ON`.
6. **Tự động nhận diện phần mềm Đồ họa, Âm thanh & Game Engine trên máy thật**: Không cần chỉnh biến môi trường `PATH`, hệ thống tự dò thấy Chrome/Edge, LibreOffice, Blender, Unity Hub/Editor, Unreal Engine 5, Godot, Blockbench, Aseprite/LibreSprite, Krita, Tiled, GIMP, Inkscape, OpenSCAD, FluidSynth, Rhubarb Lip-Sync, ComfyUI, FFmpeg và GPU cài sẵn trên Windows, macOS và Linux.

---

## 3. Cách 2 (Tùy chọn) — Chạy đóng gói bằng Docker Compose

Nếu bạn chạy trên máy chủ VPS hoặc muốn đóng gói sẵn môi trường container Linux độc lập kèm Chromium + màn hình ảo Xvfb, bạn có thể dùng Docker Compose.

### Yêu cầu trước khi chạy Docker
- **Windows**: Docker Desktop (bật WSL 2 backend).
- **macOS**: Docker Desktop, OrbStack hoặc Colima.
- **Linux**: Docker Engine 24+ và Docker Compose v2.

### Các bước khởi chạy Docker Compose

1. Tạo tệp `.env` từ mẫu:
   ```bash
   cp .env.example .env
   ```
2. Điền khóa `FOLDERFORGE_MCP_TOKEN` (tối thiểu 32 ký tự) và thư mục làm việc `FOLDERFORGE_HOST_WORKSPACE` vào `.env`.
3. Khởi chạy container:
   ```bash
   docker compose up -d --build
   ```
   Sau khi container chạy, mở trình duyệt tại `http://localhost:7420`.

### Chạy dòng lệnh chuyên sâu cho quản trị viên (Advanced CLI)

Nếu muốn tự truyền cờ dòng lệnh tùy biến (không qua `quickstart`):
```bash
node dist/main.js doctor --json
node dist/main.js control start --port 7420
```

---

## 4. Cách chạy bộ kiểm thử toàn diện (`npm run verify`)

Trước hoặc sau khi chỉnh sửa mã nguồn, bạn có thể chạy toàn bộ cổng kiểm định chất lượng bằng:

```bash
npm ci
npm --prefix packages/mission-control ci
npm run verify
```

Lệnh `npm run verify` thực thi tuần tự 4 cổng bắt buộc:
1. `npm run typecheck`: Kiểm tra kiểu tĩnh TypeScript trên cả `adapter-godot` và toàn bộ `src/`.
2. `npm run lint`: Kiểm tra ESLint nghiêm ngặt (`--max-warnings=0`).
3. `npm run architecture:check`: Kiểm tra đồ thị kiến trúc (0 vòng lặp phụ thuộc, 0 vi phạm biên package).
4. `npm test`: Biên dịch toàn bộ (`pretest`) và chạy bộ kiểm thử đơn vị + tích hợp Vitest.

Ngoài ra có thể kiểm tra thêm tài liệu và độ phủ Goalmap:
```bash
npm run docs:check
node scripts/check-roadmap-coverage.mjs
```

---

## 5. Quản trị trên Mission Control Dashboard & Kết nối AI Agent

1. **Đăng nhập & Theo dõi Đa Tác tử AI Song song (Neural Bus)**:
   - Mở `http://localhost:7420/app/` (hoặc nhấp đúp trình khởi chạy 1 chạm — hệ thống tự gắn sẵn token xác thực!).
   - Ngay tại trang **Overview**, bảng **Neural Concurrency & Sensory Plane** hiển thị trực tiếp số lượng AI Agent đang kết nối đồng thời (`UNLIMITED` — không giới hạn số phiên MCP), số lệnh đang thực thi song song (`In-flight parallel calls`), trần gói tin `16 MB`, và danh sách trực tiếp từng AI Client đang kết nối (`chatgpt-web`, `claude-desktop`, `cursor-ide`, `codex-cli`, ...).
2. **Xem trạng thái công cụ & Kiến trúc Giác quan AI**:
   - Vào mục **Tools & Senses** -> thẻ **Host Capabilities & Senses** hiển thị rõ công cụ nào đang `available`, `degraded`, hoặc `missing` kèm nút **Re-scan**.
   - Bảng **AI Sensory Organ Architecture** phân nhóm trực quan toàn bộ giác quan & tay chân của máy tính cho AI (**Vision & Eyes**, **Motor Hands & Shell**, **3D & Game Cortex**, **Memory & Governance**). Chế độ **`unrestricted`** mở khóa 100% toàn bộ **379 công cụ bản địa** cùng toàn bộ công cụ Child MCP động mà không lọc bỏ bất kỳ năng lực nào; chế độ **`adaptive`** kết hợp **`mcp_tool_search`** (tìm kiếm ngữ nghĩa BM25 song ngữ Việt – Anh) tiết kiệm **93%** token `tools/list` và không bao giờ vượt trần `<=100` công cụ của Google Gemini.
3. **Tạo cấu hình kết nối Đa AI Agent chỉ với 1 cú nhấp chuột**:
   - Vào mục **Settings & MCP -> Quick MCP Client Config**.
   - Chọn loại Client (**Web AI / ChatGPT**, **Claude Desktop**, **Cursor IDE**, **Codex CLI**, **Parallel SDK** cho dàn AI chạy đồng thời qua `Promise.all`, hoặc **cURL Smoke**), chọn chế độ xác thực (**Bearer Token**, **API Key**, **OAuth 2.1**) và nhóm công cụ (**unrestricted**, **full**, **vibe**, **vibe-lite**, **godot**, **game-3d**, **game-2d-pixel**, **unity-pro**, **audio-vfx**, **readonly**, **adaptive**) -> bấm **Copy config**.
4. **Mở kết nối ra Internet miễn phí cho Web AI Agent (ChatGPT / Claude Web) — Free Tunnel Hub**:
   - **Cách A — Free Tunnel Hub 1 chạm (Không cần tài khoản, không cần cài đặt thủ công)**:
     - Ngay trên thẻ Fleet đang chạy (bấm nút **Public Tunnel**) hoặc vào tab **Tunnels**, chọn một trong **9 chế độ Tunnel miễn phí**:
       - **Smart Auto (Khuyên dùng)**: Tự động thử lần lượt **Cloudflare Quick Tunnel** -> **localhost.run** -> **Pinggy.io** -> **Serveo.net** -> **Localtunnel** để đảm bảo luôn lấy được link HTTPS công khai kể cả khi nhà mạng chặn một dịch vụ.
       - **Cloudflare Quick Tunnel (`*.trycloudflare.com`)**: Nếu máy Windows/macOS/Linux chưa có `cloudflared`, FolderForge **tự động tải bản chính thức vào bộ nhớ đệm riêng** ngay lần bấm đầu tiên và chạy qua HTTP/2 vượt tường lửa UDP.
       - **localhost.run (`*.lhr.life`)**, **Pinggy.io (`*.pinggy.link` qua cổng HTTPS 443)**, **Serveo.net (`*.serveo.net`)**: Dùng trực tiếp OpenSSH (`ssh`) có sẵn trên Windows 10/11, macOS và Linux (tự sinh khóa phiên nội bộ, không hỏi mật khẩu).
       - **Localtunnel (`*.loca.lt`)**: Cầu nối thuần Node.js tích hợp sẵn bên trong FolderForge (chạy được ngay cả khi máy không có `ssh` hay `cloudflared`).
       - **Bore.pub** (tự tải binary Rust mã nguồn mở), **Tailscale Funnel (`*.ts.net`)** và **ngrok Free (`*.ngrok-free.app`)**.
   - **Cách B — Tên miền riêng cố định 1-Chạm (Cloudflare Fixed Domain / Zero Trust Connector / OpenAI Secure Tunnel)**:
     - **Luồng 1 — Wizard 1-Chạm Tự Động Tìm Tên Miền & Gắn DNS (Khuyên dùng cho Non-Tech)**: Ngay tại trang **Tunnels** hoặc ngay bên trong hộp thoại **Public Tunnel** / **Connect Web AI** trên thẻ **Fleet**, bấm nút **Mở trang tạo Token tích sẵn quyền** (Cloudflare tự tích sẵn đủ 3 quyền `Cloudflare Tunnel: Edit`, `DNS: Edit`, `Zone: Read` và đặt sẵn tên `FolderForge MCP Tunnel`) -> bấm *Continue to summary -> Create Token -> Copy* rồi dán vào **1 ô duy nhất** trên FolderForge. Hệ thống tự động dò `Account ID` và toàn bộ danh sách tên miền đang hoạt động (hỗ trợ cả *User API Token* và *Account API Token*, tự liên kết ngay nếu chỉ có 1 tên miền hoặc cho chọn/đổi tên miền 1 chạm bất kỳ lúc nào), gợi ý sẵn subdomain (`mcp.<domain>`, `ai.<domain>`, `gemini.<domain>`, `agent.<domain>`), tự động cập nhật an toàn bản ghi CNAME cũ của FolderForge (Safe Upsert) và kiểm tra kết nối sống HTTPS 200 tức thì.
     - **Luồng 2 — Dán Thẳng Tunnel Connector Có Sẵn (`eyJh...`)**: Nếu đã tạo sẵn Tunnel trên bảng điều khiển Cloudflare Zero Trust, chuyển sang tab **Zero Trust Connector (`eyJh...`)**, dán mã `eyJh...` (hoặc dán nguyên câu lệnh `cloudflared service install eyJh...` hệ thống sẽ tự bóc tách) kèm hostname công khai (ví dụ `mcp.tenmiencuaban.com`) để chạy ngay `cloudflared` qua HTTP/2 và lấy trọn bộ thông số OAuth 2.0 (`01 -> 08`) mà không cần tạo API Token mới.
     - **Lưu bền vững qua các lần tắt máy (`.folderforge/tunnels.json`), Tự khởi động (`AUTO-START ON`) & Chạy lại 1-Chạm**: Mọi Named/Connector Tunnel đều được lưu an toàn trên đĩa (`0600`). Khi tắt máy bật lại, nếu nút **`AUTO-START ON`** đang sáng thì FolderForge tự động bật lại tên miền cố định; nếu đang tạm dừng (`Tạm dừng (Stop)`), chỉ cần bấm **`▶ Chạy lại`** ngay trên dòng đó (hoặc đổi cổng mới rồi bấm **`Bật HTTPS Cố Định`** với đúng subdomain cũ). Chỉ bấm **`Xoá Tunnel & DNS`** khi muốn gỡ hẳn tên miền khỏi Cloudflare.
     - Ngoài ra vẫn hỗ trợ liên kết **OpenAI Secure MCP Tunnel** ngay trên trang **Tunnels**.
   - **Cách C — Qua Docker Compose Cloudflare Profile / OAuth 2.1**: Điền `CLOUDFLARE_TUNNEL_TOKEN` vào `.env` và chạy `docker compose --profile cloudflare up -d`, hoặc bật `FOLDERFORGE_AUTH_MODE=oauth` cho OAuth 2.1 Resource Server.
5. **Kết nối hộp thoại "Thêm máy chủ MCP" trên Web AI (Gemini / ChatGPT / Claude Web) trong 10 giây**:
   - Ngay khi mở Public Tunnel, bấm nút **`Web AI / OAuth 2.0`** (hoặc **`Connect`**) trên thẻ Fleet / dòng Tunnel:
     - **Tùy chọn 1 — Chọn `OAuth 2.0` trên Web AI (Khuyên dùng, không cần tạo tài khoản Auth0)**:
       FolderForge tích hợp sẵn **Built-in OAuth 2.0 Authorization Server** ngay trên cổng MCP. Chỉ cần bấm nút `[Copy]` cho từng ô tương ứng trên màn hình **Thêm máy chủ MCP**:
       - **URL máy chủ MCP**: `https://<link-tunnel>/mcp`
       - **ID ứng dụng (`Client ID`)**: `ff_client_...` *(tự sinh sẵn)*
       - **Mật khẩu ứng dụng (`Client Secret`)**: `ffs_...` *(tự sinh sẵn)*
       - **URL Uỷ quyền (`Authorization URL`)**: `https://<link-tunnel>/oauth/authorize`
       - **Tham số URL uỷ quyền**: *(Để trống)*
       - **URL mã thông báo (`Token URL`)**: `https://<link-tunnel>/oauth/token`
       - **Phạm vi (`Scopes`)**: `folderforge.mcp.read folderforge.mcp.write`
       - **PKCE (RFC 7636) & HTTP Basic Auth**: Bật hay tắt đều tương thích 100%! Khi bấm Kết nối, trình duyệt mở trang xác nhận của FolderForge -> bấm **Cho phép kết nối AI (Approve)** là xong.
     - **Tùy chọn 2 — Chọn `Không` (Điểm cuối công khai, không cần đăng nhập) trên Web AI**:
       - **Cách an toàn nhất (`Secret-Path URL`)**: Chuyển sang tab **`Chế độ "Không" (Non-Auth URL)`** -> bấm Copy đường dẫn dạng `https://<link-tunnel>/mcp/k_<khoa-bi-mat>` và dán vào Web AI (vẫn chọn mục **`Không`**). Web AI gọi trực tiếp không cần thông tin đăng nhập, trong khi người lạ truy cập `/mcp` gốc vẫn bị chặn `401`!
       - **Cách mở khóa `/mcp` trần hoàn toàn (`No auth` + `Allow Public No-Auth`)**: Vào **Fleet -> Auth**, chọn chế độ **`No auth`**, tích chọn ô ***"Cho phép mở Public Tunnel & thực thi máy thật ở chế độ No Auth (Chấp nhận rủi ro)"*** rồi bấm **Apply auth**.

---

## 6. Tổng hợp các năng lực chuyên sâu đã tích hợp sẵn (Wave 1 → Wave 9: 394 Công Cụ Gốc + 64 Creative/DCC/Game & Universal MCP Hub + 11 AI Clients + Autonomous Nervous System)

- **Hệ Sinh Thái Đồ Họa, Adobe CC, AAA 3D DCC, CAD, VFX/Video, DAW Audio & Game Omniverse Toàn Diện (Wave 9 — `wave9-creative-game-dcc-omniverse`)**:
  - **Mở rộng Universal MCP Hub từ 32 lên 64 Presets qua 12 Danh Mục Chuyên Sâu (`Plugins` — Chuẩn Facade BM25 `2` slot/server)**:
    - *Photoshop · Adobe · Figma (8)*: **Adobe Photoshop 127-Tool MCP**, **Adobe Creative Cloud Unified Pipeline MCP (72 Tools: PS/AI/AE/Premiere/InDesign/Character Animator)**, **Adobe Illustrator Vector MCP**, **Figma Developer MCP**, **Figma Official Cloud HTTP MCP**, **Inkscape Vector SVG MCP**, **Spine 2D / DragonBones Rigging MCP**, **Canva Design & Steam Capsule MCP**.
    - *Substance · Houdini · Maya · CAD (8)*: **Substance 3D Painter (79 Tools UDIM/Bake)**, **Substance 3D Designer (`.sbs/.sbsar`)**, **SideFX Houdini (215 Tools SOP/DOP/VEX/OpenUSD)**, **Autodesk Maya Rigging/Animation**, **Maxon Cinema 4D & Redshift**, **Maxon ZBrush Sculpt**, **FreeCAD Parametric B-Rep CAD**, **KiCad Schematic/PCB**.
    - *UE5 Blueprint · Roblox · 2D/XR (8)*: **UE5 Deep Python/Blueprint/Niagara/PCG MCP**, **Roblox Studio Live DataModel/Luau MCP**, **Godot 4 External Editor CLI MCP**, **GameMaker (`.yyp`/GML) MCP**, **Defold Lua 2D MCP**, **Three.js / R3F / Shadertoy GLSL/WGSL MCP**, **Meshy 3D AI Text/Image-to-Rigged-GLB MCP**, **DCC-MCP Core Studio Gateway (3ds Max · Nuke · Katana · RenderDoc)**.
    - *Resolve · AE · OBS · DAW/Wwise (8)*: **DaVinci Resolve Studio (NLE/Color/Fusion/Fairlight)**, **Adobe After Effects Motion/Flipbook VFX**, **OBS Studio WebSocket Capture/Stream**, **TouchDesigner Real-Time Node Shaders**, **REAPER Game Audio DAW**, **Ableton Live MIDI/Synth**, **Audacity 144-Tool Local Mastering**, **Audiokinetic Wwise WAAPI / FMOD**.
  - **2 Siêu Công Cụ Đồ Họa & VFX Nội Sinh Thuần TypeScript (`394` Công Cụ Khóa Cứng — Chạy Ngay Không Cần Cài App)**:
    - `psd_gimp_layer_inspect_and_raster`: Bộ giải mã nhị phân chuẩn `8BPS` đọc trực tiếp tệp **Adobe Photoshop (`.psd`/`.psb`)** (tên Layer tiếng Việt Unicode `luni`, Blend Mode, Opacity, Group/Text), giải nén kênh **Raw & Apple PackBits RLE** để tách từng Layer thành ảnh `.png` trong suốt kèm tọa độ `psd-layers-manifest.json` hoặc gộp ảnh xem trước **mà không cần cài Photoshop trên máy**; đồng thời đọc header **GIMP `.xcf`** và gọi an toàn batch Script-Fu GIMP.
    - `shader_and_vfx_author`: Phân tích tĩnh & cảnh báo tương thích shader đa engine (**Godot 4 `.gdshader`**, **GLSL**, **WGSL WebGPU/Bevy**, **HLSL Unity URP/UE5**), sinh mẫu shader sản xuất (`dissolve_burn`, `hologram_scanline`, `water_caustics_stylized`, `toon_cel_outline`, `hit_flash_damage`, `crt_retro_postfx`), và kết xuất **Spritesheet hiệu ứng VFX Flipbook đa khung hình** (`fireball_explosion`, `magic_portal_swirl`, `electric_spark_arc`, `healing_aura_ring`, `smoke_shockwave`, `sword_slash_arc`) ra `.png` + `.vfx.json` + Godot 4 `SpriteFrames` `.tres`.
  - **Tự Động Dò 40 Phần Mềm Đồ Họa, Dựng Phim, Âm Thanh & Game Engine Trên Máy Chủ (`detectHostCapabilities` + `detectCreativeHostCapabilities`)**: Bổ sung nhận diện tự động đa nền tảng (`win32`, `darwin`, `linux`) cho Photoshop, Illustrator, After Effects, Premiere Pro, Substance 3D Painter, Substance 3D Designer, Houdini, Maya, Cinema 4D, DaVinci Resolve, REAPER, Audacity, OBS Studio, FreeCAD, KiCad, Roblox Studio và Ollama.
- **Hệ Thần Kinh Tự Chủ, Duyệt Nhanh Di Động & Quan Sát Trực Tiếp (Wave 8 — Autonomous Nervous System)**:
  - **Streamable HTTP/SSE Keepalive (`20s`) & Graceful Web AI Session Auto-Recovery**: Giữ sống kết nối SSE xuyên qua Cloudflare Tunnel (`100s` idle timeout), tự động phục hồi phiên đọc trạng thái phi trạng thái cho Web AI và ưu tiên slot Facade MCP con trên cổng `/mcp/gemini` (`<=85` tools).
  - **Bền vững Phản Xạ Tự Động (`rehydrateAutonomySchedules`) & Đa Shell Chuẩn UTF-8**: Tự động khôi phục các bộ hẹn giờ và trình canh tệp `fs.watch` ngay khi khởi động lại máy chủ; chuẩn hóa `shell_exec` đa shell (`powershell`, `pwsh`, `bash`, `cmd`) kèm mã hóa UTF-8 và chạy tiến trình nền tách rời (`detachedBackground`); bổ sung 2 công cụ nội sinh **`archive_bundle`** (đóng gói/giải nén `.zip` & `.tar.gz` thuần Node chống Zip-Slip + truyền mảnh nhị phân Base64 vượt WAF) và **`desktop_ground_and_act`** (nhận diện cây Accessibility + OCR co giãn DPI và thao tác click/nhập phím trong 1 lượt gọi).
  - **Approvals 2.0, Live SSE Console (`/events`), Phòng Thử Nghiệm Công Cụ & Bác Sĩ Tự Chữa Lành**: Hiển thị đầy đủ tham số `args` đã lọc khóa mật, lý do, người gọi, đồng hồ TTL, nút **Cho phép cả phiên (`Allow session`)**, huy hiệu chờ duyệt trực tiếp trên thanh điều hướng và liên kết **Duyệt Nhanh Di Động ký HMAC 1 lần** (`/approvals/quick/:token`); bảng **Live Agent Activity Console** xem trực tiếp luồng gọi công cụ theo thời gian thực; **Interactive Tool Playground** chạy thử công cụ ngay trên trình duyệt; và **Semantic Brain, Reflex & Self-Healing Doctor Studio** quản trị ký ức SQLite WAL FTS5 + sửa lỗi cấu hình/quyền `0600`/OS-Root chỉ với 1 chạm.
- **Giao Diện "Airy Tactical Forge" Mượt Mà, Không Chồng Lấn & Song Ngữ `VI | EN` 1-Chạm (Wave 7)**:
  - **Đồng bộ Tiếng Việt tự nhiên toàn hệ thống & Nút chuyển nhanh `VI | EN`**: Mặc định hiển thị Tiếng Việt thống nhất xuyên suốt cả 9 màn hình (**Tổng quan**, **Máy trạm Fleet**, **Công cụ & Giác quan**, **Cổng Tunnels**, **Thư mục làm việc**, **Kho Plugins & MCP**, **Phê duyệt**, **Nhật ký Audit**, **Cài đặt & MCP**), kèm nút gạt **`VI | EN`** trên thanh Topbar để đổi ngôn ngữ tức thì.
  - **Bố cục phân tầng thông minh (*Progressive Disclosure*) & Chống chồng lấn 100%**: Khung kết nối **Web AI / OAuth 2.0** đưa 4 chế độ (`Gắn 1-Chạm`, `OAuth 2.0 01→08`, `Chế độ "Không"`, `IDE / JSON Thủ Công`) lên ngay đầu hộp thoại không cần cuộn dài; trang **Tunnels** tự động thu gọn khung thiết lập Cloudflare thành thanh trạng thái 1 dòng ngay khi tên miền cố định đã chạy ổn định; hệ thống thông báo `Toast` tự động gộp trùng, giới hạn tối đa 2 thẻ ở góc dưới không bao giờ che khuất thanh điều hướng hay nút đóng.
- **1-Click MCP Auto-Installer cho 11 Ứng Dụng AI & Chrome/Edge Web Bridge (`Web AI / OAuth 2.0` & `Cài đặt & MCP` -> `1-Click MCP Hub`)**:
  - **Nhóm 11 AI cài trên máy (`Claude Desktop`, `Cursor`, `VS Code`, `Windsurf`, `Cline`, `Roo Code`, `Zed`, `Antigravity`, `Claude Code`, `Gemini CLI`, `Codex CLI`)**: Bấm **`Tự gắn vào tất cả AI trên máy`** để tự tạo bản sao lưu `.folderforge.bak` và ghi cấu hình MCP an toàn (`0600`) không cần sửa tay JSON/TOML, hoặc mở thẳng giao thức `cursor://`, `vscode:`, gói `.mcpb`.
  - **Nhóm Web AI (`Google Gemini Web`, `Claude.ai`, `ChatGPT`)**: Cổng chuyên biệt **`/mcp/gemini`** (và **`/mcp/gemini/k_<secret>`**) tự động giới hạn quảng bá `<=85` tools kèm Gateway tới toàn bộ `394` tools (giúp Gemini Web không bao giờ vướng trần `100` tools), đi kèm tiện ích **`FolderForge-1Click-Web-Bridge.zip`** đồng bộ nhận diện **Signal Emerald (`#3be29a`)** (khởi tạo thư mục giải nén sẵn `0700`/`0600` tại `~/.folderforge/web-bridge-extension`, không lộ khóa qua URL hay `web_accessible_resources`) tự động điền sạch 8 ô OAuth chỉ với 1 cú nhấp.
- **Default OS-Root Fleet Đa nền tảng (`win32`, `linux`, `darwin`)**: Mặc định mở thư mục gốc hệ điều hành (`C:\` + khám phá ổ đĩa `D:\..Z:\` trên Windows; `/` trên Linux & macOS), tương thích đầy đủ các mount point con mà vẫn bảo vệ nghiêm ngặt kho `operator-consent` và khóa cá nhân `.ssh`/`.aws`.
- **Giác Quan, Đôi Tay Văn Phòng, Phản Xạ Tự Động & Trí Nhớ Dài Hạn Cho Cơ Thể AI (Wave 6 → Wave 8 — Đa Nền Tảng Windows / macOS / Linux)**:
  - `vision_ocr` & `desktop_ground_and_act`: Đôi mắt nhận diện chữ (OCR tiếng Việt & Anh qua `tesseract` / Windows WinRT `Windows.Media.Ocr` / fallback lưới tương phản PNG) kết hợp cây Accessibility co giãn HiDPI để định vị & bấm/gõ chính xác `{ clickX, clickY }`.
  - `archive_bundle`: Đóng gói/giải nén `.zip` & `.tar.gz` thuần Node.js chống Zip-Slip và truyền tải tệp nhị phân theo mảnh Base64 kiểm chứng SHA-256.
  - `web_search` & `web_fetch_clean`: Tìm kiếm Internet tốc độ cao (DuckDuckGo / SearXNG) và đọc trang web sạch sang Markdown có tường lửa chống SSRF & DNS Rebinding.
  - `pdf_read_deep` & `office_workbook_pro`: Đọc sâu PDF đa trang (3 tầng `pdftotext` / `pypdf` / thuần TypeScript) và đọc/ghi trực tiếp Excel `.xlsx` (kèm công thức `=SUM(...)`) + Word `.docx` (tiêu đề, đoạn văn, bảng biểu) thuần TypeScript không phụ thuộc LibreOffice.
  - `tts_speak`, `audio_listen` & `stt_transcribe`: Phát giọng nói tự nhiên trên Windows SAPI / macOS `say` / Linux `espeak-ng` (kèm fallback sóng âm `.wav` `AudioContent`), thu âm micro/loopback qua `ffmpeg`, và nhận diện giọng nói offline (Whisper / Windows SpeechRecognition / VAD).
  - `os_notify`, `autonomy_schedule` & `memory_semantic_search`: Bắn thông báo nổi hệ điều hành + Webhook HTTPS (nâng cấp phê duyệt `HIGH`-risk và chống SSRF khi gửi ra ngoài), hẹn giờ định kỳ + canh sự kiện tệp `fs.watch` tự khôi phục qua khởi động lại, và trí nhớ ngữ nghĩa dài hạn liên dự án (`~/.folderforge/brain.sqlite` kết nối WAL bền vững dùng `node:sqlite` FTS5 BM25 song ngữ Việt – Anh).
- **10 Công cụ Đồ họa 2D/3D, Photoshop/GIMP, Shader/VFX, Tài nguyên CC0, Âm thanh SFX & Thiết kế Game Thuần TypeScript (Chạy Offline 100% — Không cần cài Python/C++)**:
  - `psd_gimp_layer_inspect_and_raster` & `shader_and_vfx_author` *(Mới tại Wave 9)*: Tách lớp nhị phân Adobe Photoshop `.psd` (`8BPS`/PackBits RLE/Unicode `luni`) sang `.png`, đọc GIMP `.xcf`, phân tích/sinh Shader đa engine và kết xuất Flipbook VFX PNG + Godot `.tres`.
  - `sprite_atlas_pack`: Đóng gói Sprite Sheet thuật toán MaxRects, cắt viền trong suốt (`trimAlpha`), viền chống lem màu (`extrude`), tâm chân nhân vật, 9-slice UI, xuất `.png` + JSON Phaser/PixiJS + Godot 4 `SpriteFrames` (`.tres`).
  - `pbr_map_from_image`: Sinh bản đồ vật liệu 2.5D PBR (`Normal Map` Scharr+Sobel hỗ trợ chuẩn OpenGL `+Y` & DirectX `-Y`, `Roughness`, `Cavity AO`, `Height`) và Godot `CanvasTexture` `.tres` trực tiếp từ ảnh `.png`.
  - `ldtk_level_edit`: Đọc/sửa file màn chơi `.ldtk` v1.5.3 và tự sinh hầm ngục (`bsp_rooms`, `cellular_caves`, `wfc_corridors`) kèm cổng kiểm chứng đường đi BFS/A* đảm bảo 100% chơi qua màn được + xuất ảnh minimap `.png`.
  - `sfx_synthesize`: Tổng hợp hiệu ứng âm thanh game PCM 16-bit `.wav` tốc độ `<10ms` (12 preset cổ điển, phối đa lớp sóng âm & xuất batch biến thể ngẫu nhiên cho Godot/Unity kèm luồng nghe thử `AudioContent` trực tiếp trên MCP).
  - `asset_gltf_optimize`: Phân tích cấu trúc nhị phân `.glb` / `.gltf` 2.0, kiểm định ngân sách đa giác & VRAM GPU cho `godot_mobile`, `godot_desktop`, `unity_urp`, `web_threejs`, `vr_quest`, và nén dọn node/material thừa không suy hao.
  - `cc0_asset_fetch`: Tìm kiếm & tải trực tiếp tài nguyên 3D / PBR / HDRI miễn phí bản quyền `CC0-1.0` từ Poly Haven, ambientCG và Kenney kèm sổ cái chứng nhận bản quyền `cc0-manifest.json` (SHA-256).
  - `game_balance_sim`: Mô phỏng Monte Carlo có hạt giống cố định kiểm định cân bằng chiến đấu (`combat_ttk`, ma trận tỉ lệ thắng, DPS thực tế) và đường cong kinh tế (`economy_curve` P10/P50/P90, phát hiện điểm nghẽn cày cuốc & lạm phát).
  - `narrative_audit`: Kiểm định tĩnh đồ thị hội thoại `.ink` và `.yarn` (phát hiện nhánh cụt `deadEndNodes`, node mồ côi `unreachableNodes`, lỗi lựa chọn một lần tại hub lặp và xuất bảng dịch thuật `.csv`).
- **Universal 64-Preset MCP Hub qua 12 Lĩnh Vực (`Plugins` — Chuẩn Facade BM25)**: Gắn chỉ với 1 cú nhấp chuột cho cả **Adobe/Figma/Inkscape/Spine 2D**, **Substance 3D/Houdini/Maya/Cinema 4D/ZBrush/FreeCAD/KiCad**, **UE5 Blueprint/Roblox/Godot/GameMaker/Defold/Three.js/Meshy/DCC-MCP**, **DaVinci Resolve/After Effects/OBS/TouchDesigner/REAPER/Ableton/Audacity/Wwise**, **DevOps & Cloud** (`GitHub`, `Docker/Compose`, `Cloudflare Workers/D1`, `Sentry`), **Data & Database** (`PostgreSQL/Supabase`, `SQLite`, `DuckDB/Parquet`, `Redis/Upstash`), **Productivity & Docs** (`Obsidian`, `Notion`, `Slack`, `Linear`), **Local AI & Vision** (`Ollama`, `LM Studio`, `Faster-Whisper`, `Qdrant`), cùng **Blender Live**, **Blockbench**, **MagicaVoxel**, **Asset-Gate 75k+ CC0**, **OpenSCAD**, **Unity MCP**, **Unreal Engine 5**, **Bevy BRP**, **PlayCanvas**, **Aseprite/LibreSprite**, **Tiled**, **Krita**, **GIMP 3**, **Penpot/Rive UI**, **ComfyUI Local**, **Kokoro-82M Offline Voice** — mỗi MCP chỉ tốn đúng 2 slot Facade `<id>__list_tools` + `<id>__call_tool`.
- **Không giới hạn số lượng AI dùng đồng thời & Không giới hạn giác quan (`unrestricted` — `394` công cụ gốc)**: Streamable HTTP MCP `:7410/mcp` (và `:7410/mcp/gemini` `<=85` tools cho Gemini Web) cho phép vô hạn phiên AI kết nối cùng lúc, trần gói tin JSON-RPC `16 MB`, cùng đầy đủ **Desktop Computer-Use (`desktop_*`)**, **Scoped Host Capability Broker (`capability_grant_*`)**, **Blender Headless (`blender_*`)**, **Media/Office (`media_*`, `office_document_convert`)** và **Godot 4 (`game_*`)**.

---

## 7. Xử lý sự cố thường gặp

- **Báo lỗi `401 Unauthorized` khi gọi `/mcp`**: Kiểm tra header `Authorization: Bearer <FOLDERFORGE_MCP_TOKEN>` hoặc cấu hình OAuth 2.1 khớp đúng `resource` URL.
- **Chế độ `danger` từ chối chạy lệnh `shell_exec`**: Theo thiết kế an toàn mặc định (`requireInDanger: true`), chế độ `danger` yêu cầu cấu hình sandbox `docker` hoặc `podman` (hoặc dùng chế độ `dev` khi làm việc bình thường).
- **Trình duyệt Chromium trong Docker bị thiếu bộ nhớ khi mở trang nặng**: Trong `docker-compose.yml` đã cấu hình sẵn `shm_size: "1gb"`; nếu chạy `docker run` thủ công, hãy thêm cờ `--shm-size=1g`.
