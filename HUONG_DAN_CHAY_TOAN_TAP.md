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

## 2. Cách 1 — Chạy nhanh bằng Docker Compose (Khuyên dùng trên mọi hệ điều hành)

Phù hợp nhất khi bạn muốn dựng nhanh **Mission Control Dashboard + HTTP MCP + Trình duyệt Chromium + Xvfb** chỉ với vài lệnh.

### Yêu cầu trước khi chạy Docker
- **Windows**: Cài đặt Docker Desktop (bật WSL 2 backend).
- **macOS**: Cài đặt Docker Desktop, OrbStack hoặc Colima.
- **Linux**: Cài đặt Docker Engine 24+ và Docker Compose v2.

### Các bước khởi chạy Docker Compose

**Bước 1: Tạo tệp cấu hình `.env`**

Mở Terminal (hoặc PowerShell trên Windows) tại thư mục gốc `FolderForge` vừa giải nén:

```bash
cp .env.example .env
```

**Bước 2: Sinh khóa bảo mật `FOLDERFORGE_MCP_TOKEN` (tối thiểu 32 ký tự)**

- Trên **Linux / macOS**:
  ```bash
  openssl rand -hex 32
  ```
- Trên **Windows (PowerShell)**:
  ```powershell
  -join ((1..32) | ForEach-Object { '{0:x2}' -f (Get-Random -Maximum 256) })
  ```

Mở tệp `.env` vừa tạo và điền 2 thông số quan trọng nhất:
1. `FOLDERFORGE_MCP_TOKEN=<chuỗi_64_ký_tự_hex_vừa_sinh>`
2. `FOLDERFORGE_HOST_WORKSPACE=<đường_dẫn_thư_mục_làm_việc_trên_máy_bạn>`
   - Ví dụ Windows: `C:/Users/TenBan/Projects`
   - Ví dụ macOS: `/Users/TenBan/Projects`
   - Ví dụ Linux: `/home/tenban/projects`
   *(Nếu muốn bật sẵn FFmpeg, LibreOffice và Inkscape bên trong container, đổi `INSTALL_MEDIA_TOOLS=true` trong `.env`).*

**Bước 3: Dựng và chạy container**

```bash
docker compose up -d --build
```

Kiểm tra trạng thái hoạt động:

```bash
docker compose ps
docker compose logs -f folderforge
```

Khi thấy dòng báo dịch vụ lắng nghe ở cổng `7410` và `7420`, mở trình duyệt tại **`http://localhost:7420`**.

---

## 3. Cách 2 — Chạy trực tiếp trên máy thật (Native Host Mode)

Chế độ này giúp AI Agent tận dụng **100% phần cứng và phần mềm cài trực tiếp trên máy chủ của bạn**: GPU vật lý, Docker/Podman cục bộ, Blender, Godot 4, GIMP, Inkscape, FFmpeg, LibreOffice và điều khiển màn hình Desktop.

### Yêu cầu cho Native Host Mode
- **Node.js `>= 22.0.0`** và `npm >= 10` (kiểm tra bằng `node -v`).

### Cài đặt & Biên dịch lần đầu

```bash
npm ci
npm --prefix packages/mission-control ci
npm run build
```

### Kiểm tra tự động năng lực & giác quan của máy (`CapabilityManifest`)

```bash
node dist/main.js doctor --json
```

Lệnh trên sẽ dò tự động toàn bộ 13 năng lực trên máy (`playwright`, `chromium`, `godot`, `blender`, `gimp`, `inkscape`, `ffmpeg`, `libreoffice`, `docker`, `podman`, `display`, `xvfb`, `gpu`).

### Khởi chạy Server MCP + Mission Control Dashboard

- **Trên Linux / macOS (Bash / Zsh)**:
  ```bash
  export FOLDERFORGE_MCP_TOKEN="$(openssl rand -hex 32)"
  echo "Token cua ban: $FOLDERFORGE_MCP_TOKEN"

  node dist/main.js --http \
    --host 127.0.0.1 \
    --port 7410 \
    --dashboard-port 7420 \
    --policy-mode dev \
    --tools-preset full \
    --require-auth \
    --token "$FOLDERFORGE_MCP_TOKEN"
  ```

- **Trên Windows (PowerShell)**:
  ```powershell
  $env:FOLDERFORGE_MCP_TOKEN = -join ((1..32) | ForEach-Object { '{0:x2}' -f (Get-Random -Maximum 256) })
  Write-Host "Token cua ban: $env:FOLDERFORGE_MCP_TOKEN"

  node dist/main.js --http `
    --host 127.0.0.1 `
    --port 7410 `
    --dashboard-port 7420 `
    --policy-mode dev `
    --tools-preset full `
    --require-auth `
    --token $env:FOLDERFORGE_MCP_TOKEN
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

1. **Đăng nhập Dashboard**:
   - Mở `http://localhost:7420` -> vào mục **Settings** ở thanh bên trái.
   - Dán `FOLDERFORGE_MCP_TOKEN` vào ô **Dashboard bearer token** -> bấm **Save & reload**.
2. **Xem trạng thái công cụ & giác quan**:
   - Vào mục **Tools** -> thẻ **Host Capabilities & Senses** ở trên cùng hiển thị rõ công cụ nào đang `available` (xanh), `degraded` (vàng), hoặc `missing` (xám), kèm nút **Re-scan** để quét lại tức thì.
   - Bên dưới là danh mục đầy đủ **369 công cụ bản địa** được phân nhóm rõ ràng.
3. **Tạo cấu hình kết nối MCP chỉ với 1 cú nhấp chuột**:
   - Vào mục **Settings -> Quick MCP Client Config**.
   - Chọn loại Client (**Web AI Agent / ChatGPT**, **Claude Desktop**, **Cursor**, **Codex CLI**, hoặc **cURL**), chọn chế độ xác thực (**Bearer Token**, **API Key**, **OAuth 2.1**) và nhóm công cụ (**full**, **coding**, **web**, **creative**, **readonly**) -> bấm **Copy config**.
4. **Mở kết nối ra Internet cho Web AI Agent (ChatGPT / Claude Web)**:
   - **Cách A — Qua tab Tunnels trên Dashboard**: Vào mục **Tunnels**, khởi tạo Quick Tunnel (`trycloudflare.com`), liên kết tài khoản Cloudflare để tạo tên miền phụ cố định (`mcp.tenmiencuaban.com`), hoặc liên kết **OpenAI Secure MCP Tunnel**. Sau khi tunnel chạy, bấm **Copy MCP URL** hoặc **Copy Web MCP JSON** ngay trên dòng tunnel đó.
   - **Cách B — Qua Docker Compose Cloudflare Profile**: Điền `CLOUDFLARE_TUNNEL_TOKEN` vào `.env` và chạy:
     ```bash
     docker compose --profile cloudflare up -d
     ```
   - **Cách C — Bật OAuth 2.1 Resource Server**: Đặt `FOLDERFORGE_AUTH_MODE=oauth`, `FOLDERFORGE_OAUTH_ISSUER`, `FOLDERFORGE_OAUTH_RESOURCE` trong `.env` (hỗ trợ cả chế độ đơn dự án lẫn Multi-Project Gateway qua `/.well-known/oauth-protected-resource`).

---

## 6. Tổng hợp các năng lực chuyên sâu đã tích hợp sẵn (Wave 1 → Wave 4)

- **Multi-Project Gateway song song**: Tách riêng luồng SSE (`maxSseStreams`) không chặn lệnh `POST`/`DELETE`, hỗ trợ `toolsPreset`/`policyMode` theo từng dự án và xác thực OAuth 2.1.
- **Browser song song & ổn định**: Tự động gom và lưu đệm `listTools()` (30 giây), truyền `AbortSignal` hủy tức thì, đổi kích thước khung nhìn qua `browser_resize` không làm sập phiên trình duyệt dùng chung, xử lý mượt ảnh chụp PNG độ phân giải cao.
- **Desktop Computer-Use & Xvfb Pool (`desktop_*`)**: Cấp màn hình ảo riêng `:100`–`:199` cho từng agent trên Linux/Docker, chụp ảnh màn hình/cửa sổ trả trực tiếp ảnh xem được cho Web AI, điều khiển chuột/phím/clipboard an toàn và đọc cây giao diện Accessibility.
- **Scoped Host Capability Broker (`capability_grant_*`)**: Cấp quyền truy cập màn hình, GPU, Blender, Godot, Docker có thời hạn (`ttlMs` tối đa 24h) và thu hồi tức thì.
- **Sáng tạo 3D, 2D & Xử lý Media/Office (`blender_*`, `creative_*`, `media_*`, `office_document_convert`)**: Dựng/chỉnh sửa `.blend`, render preview và xuất `.glb` qua Blender headless; tạo/sửa file `.svg` nhiều lớp theo `id` và xuất PNG/PDF qua Inkscape/GIMP; cắt/nén video bằng `ffmpeg`; chuyển đổi tài liệu song song không khóa profile bằng LibreOffice headless.
- **Godot 4 song song & Remote Child MCP**: Chạy nhiều phiên playtest Godot cùng lúc trên các cổng tự động với xác thực HMAC `FFG1` và độ chính xác UV chuẩn float32; gắn thêm bất kỳ MCP Server bên ngoài nào qua cả `stdio`, `http` và `sse`.

---

## 7. Xử lý sự cố thường gặp

- **Báo lỗi `401 Unauthorized` khi gọi `/mcp`**: Kiểm tra header `Authorization: Bearer <FOLDERFORGE_MCP_TOKEN>` hoặc cấu hình OAuth 2.1 khớp đúng `resource` URL.
- **Chế độ `danger` từ chối chạy lệnh `shell_exec`**: Theo thiết kế an toàn mặc định (`requireInDanger: true`), chế độ `danger` yêu cầu cấu hình sandbox `docker` hoặc `podman` (hoặc dùng chế độ `dev` khi làm việc bình thường).
- **Trình duyệt Chromium trong Docker bị thiếu bộ nhớ khi mở trang nặng**: Trong `docker-compose.yml` đã cấu hình sẵn `shm_size: "1gb"`; nếu chạy `docker run` thủ công, hãy thêm cờ `--shm-size=1g`.
