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
  ./start-folderforge.sh
  ```
- **Hoặc gõ 1 lệnh duy nhất trên mọi hệ điều hành**:
  ```bash
  npm run quickstart
  ```

### Điều gì tự động diễn ra khi bạn bấm chạy? (User không cần cấu hình tay)
1. **Tự động cài đặt & biên dịch (chỉ ở lần mở đầu tiên)**: Script `scripts/quickstart.mjs` tự kiểm tra và cài đặt thư viện + biên dịch giao diện **Mission Control Dashboard** nếu chưa có; từ lần mở thứ 2 trở đi khởi động chỉ mất **~1 giây**.
2. **Tự động sinh & lưu khóa bảo mật (`0600`)**: Tự tạo mã token ngẫu nhiên 64 ký tự lưu an toàn tại `.folderforge/quickstart-auth.json` và dùng lại ổn định qua các lần khởi động lại.
3. **Tự động chọn cổng trống & chống chạy trùng**: Mặc định mở `http://127.0.0.1:7420/app` (Dashboard) và `http://127.0.0.1:7410/mcp` (Web/CLI MCP). Nếu bạn lỡ nháy đúp lần nữa khi ứng dụng đang chạy, hệ thống không báo lỗi trùng cổng mà tự mở lại tab Dashboard cho bạn.
4. **Tự động mở trình duyệt & đăng nhập sẵn**: Trình duyệt mặc định (Chrome, Edge, Safari, Firefox...) tự bật lên và đăng nhập thẳng vào **Mission Control Dashboard** mà không cần copy-paste token.
5. **Tự động nhận diện phần mềm & GPU trên máy thật**: Không cần chỉnh biến môi trường `PATH`, hệ thống tự dò thấy Chrome/Edge, LibreOffice, Blender, GIMP, Inkscape, Godot, FFmpeg và GPU (NVIDIA / AMD / Apple Silicon / Windows GPU) cài sẵn trong `C:\Program Files\...` hoặc `/Applications/...`.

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
   - Bảng **AI Sensory Organ Architecture** phân nhóm trực quan toàn bộ giác quan & tay chân của máy tính cho AI (**Vision & Eyes**, **Motor Hands & Shell**, **3D & Game Cortex**, **Memory & Governance**). Chế độ **`unrestricted`** mở khóa 100% toàn bộ **369 công cụ bản địa** cùng toàn bộ công cụ Child MCP động mà không lọc bỏ bất kỳ năng lực nào.
3. **Tạo cấu hình kết nối Đa AI Agent chỉ với 1 cú nhấp chuột**:
   - Vào mục **Settings & MCP -> Quick MCP Client Config**.
   - Chọn loại Client (**Web AI / ChatGPT**, **Claude Desktop**, **Cursor IDE**, **Codex CLI**, **Parallel SDK** cho dàn AI chạy đồng thời qua `Promise.all`, hoặc **cURL Smoke**), chọn chế độ xác thực (**Bearer Token**, **API Key**, **OAuth 2.1**) và nhóm công cụ (**unrestricted**, **full**, **vibe**, **vibe-lite**, **godot**, **readonly**, **adaptive**) -> bấm **Copy config**.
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
     - **Tạm dừng, Chạy lại 1-Chạm & Đổi cổng giữ nguyên tên miền**: Khi cần nghỉ tạm, bấm **`Tạm dừng (Stop)`** trên dòng Tunnel (chỉ dừng tiến trình trên máy, giữ nguyên bản ghi DNS trên Cloudflare). Khi cần dùng lại, chỉ cần bấm nút **`▶ Chạy lại`** ngay trên dòng đó (hoặc chọn cổng mới như `:7411` rồi bấm **`Bật HTTPS Cố Định`** với đúng subdomain cũ — hệ thống tự động tái sử dụng Tunnel & cập nhật cổng đích trong 1 giây mà không báo lỗi trùng tên miền, kể cả sau khi khởi động lại máy tính). Chỉ bấm **`Xoá Tunnel & DNS`** khi muốn gỡ hẳn tên miền khỏi Cloudflare.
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

## 6. Tổng hợp các năng lực chuyên sâu đã tích hợp sẵn (Wave 1 → Wave 4 + Boutique Studio & Unlimited Parallel AI)

- **Không giới hạn số lượng AI dùng đồng thời & Không giới hạn giác quan (`unrestricted`)**: Streamable HTTP MCP `:7410/mcp` cho phép vô hạn phiên AI kết nối cùng lúc (stateful & stateless), nâng trần gói tin JSON-RPC lên `16 MB` (`FOLDERFORGE_MAX_MCP_BODY_BYTES`), nâng mặc định lập lịch công bằng đa dự án lên `64` luồng toàn cục / `32` luồng mỗi dự án, và cho phép tối đa `64` phiên chia sẻ màn hình bản địa đồng thời trên Windows/macOS (`FOLDERFORGE_MAX_NATIVE_CONCURRENT=64`).
- **Giao diện Boutique Studio ("Tactical Obsidian Forge")**: Thiết kế chuẩn studio chuyên nghiệp, 100% màu khai báo qua CSS Custom Properties theo tỷ lệ `60/30/10`, bộ 3 font cá tính (`Space Grotesk` + `Plus Jakarta Sans` + `JetBrains Mono`), đạt tương phản WCAG AA và hiển thị mượt từ mobile `375px` đến desktop `1440px`.
- **Multi-Project Gateway song song**: Tách riêng luồng SSE (`maxSseStreams`) không chặn lệnh `POST`/`DELETE`, hỗ trợ `toolsPreset`/`policyMode` (kể cả `unrestricted`) theo từng dự án và xác thực OAuth 2.1.
- **Browser song song & ổn định**: Tự động gom và lưu đệm `listTools()` (30 giây), truyền `AbortSignal` hủy tức thì, đổi kích thước khung nhìn qua `browser_resize` không làm sập phiên trình duyệt dùng chung, xử lý mượt ảnh chụp PNG độ phân giải cao.
- **Desktop Computer-Use & Xvfb Pool (`desktop_*`)**: Cấp màn hình ảo riêng `:100`–`:199` cho từng agent trên Linux/Docker (hoặc chia sẻ song song màn hình thật trên Windows/macOS), chụp ảnh màn hình/cửa sổ trả trực tiếp ảnh xem được cho Web AI, điều khiển chuột/phím/clipboard an toàn và đọc cây giao diện Accessibility.
- **Scoped Host Capability Broker (`capability_grant_*`)**: Cấp quyền truy cập màn hình, GPU, Blender, Godot, Docker có thời hạn (`ttlMs` tối đa 24h) và thu hồi tức thì.
- **Sáng tạo 3D, 2D & Xử lý Media/Office (`blender_*`, `creative_*`, `media_*`, `office_document_convert`)**: Dựng/chỉnh sửa `.blend`, render preview và xuất `.glb` qua Blender headless; tạo/sửa file `.svg` nhiều lớp theo `id` và xuất PNG/PDF qua Inkscape/GIMP; cắt/nén video bằng `ffmpeg`; chuyển đổi tài liệu song song không khóa profile bằng LibreOffice headless.
- **Godot 4 song song & Remote Child MCP**: Chạy nhiều phiên playtest Godot cùng lúc trên các cổng tự động với xác thực HMAC `FFG1` và độ chính xác UV chuẩn float32; gắn thêm bất kỳ MCP Server bên ngoài nào qua cả `stdio`, `http` và `sse`.

---

## 7. Xử lý sự cố thường gặp

- **Báo lỗi `401 Unauthorized` khi gọi `/mcp`**: Kiểm tra header `Authorization: Bearer <FOLDERFORGE_MCP_TOKEN>` hoặc cấu hình OAuth 2.1 khớp đúng `resource` URL.
- **Chế độ `danger` từ chối chạy lệnh `shell_exec`**: Theo thiết kế an toàn mặc định (`requireInDanger: true`), chế độ `danger` yêu cầu cấu hình sandbox `docker` hoặc `podman` (hoặc dùng chế độ `dev` khi làm việc bình thường).
- **Trình duyệt Chromium trong Docker bị thiếu bộ nhớ khi mở trang nặng**: Trong `docker-compose.yml` đã cấu hình sẵn `shm_size: "1gb"`; nếu chạy `docker run` thủ công, hãy thêm cờ `--shm-size=1g`.
