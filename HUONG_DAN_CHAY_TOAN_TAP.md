# FolderForge • Hướng dẫn chạy và dùng Mission Control

FolderForge kết nối ứng dụng AI với thư mục dự án qua MCP. Bạn có thể thử đọc một tệp bằng dòng lệnh, kiểm tra công cụ khả dụng trên máy và theo dõi yêu cầu của AI trong Mission Control.

| Mục tiêu | Bắt đầu ở đâu | Dấu hiệu thành công |
| --- | --- | --- |
| Thử lần đầu trên dữ liệu mẫu | [Kiểm tra stdio](#stdio) | MCP đọc được tệp có tên Unicode |
| Xem và quản lý dự án | [Mission Control](#dashboard) | Bảng Tổng quan tải được trạng thái |
| Chạy Fleet hoặc dịch vụ HTTP | [Launcher và Docker](#hosting) | Client kết nối đúng cổng MCP và xác thực thành công |

<a id="stdio"></a>

## 1. Thử đọc tệp an toàn

Cài Git và Node.js 22 hoặc 24. Nếu đã tải dự án bằng Git, mở terminal ngay trong thư mục FolderForge và chạy hai dòng cuối. Script thiết lập dùng npm đi kèm Node để cài thư viện theo tệp khóa và build từ mã nguồn Git.

```sh
git clone https://github.com/roronoazoroshao369/FolderForge.git
cd FolderForge
node scripts/setup.mjs
node scripts/smoke-stdio.mjs
```

Tìm `"ok": true` và `"toolCall": "file_read"`. Bài thử tạo một kho Git tạm, gọi MCP để đọc tệp rồi tự dọn dữ liệu. Không cần tài khoản AI hay mở cổng mạng.

### Kết nối ứng dụng AI cục bộ

Trong mục cấu hình MCP của ứng dụng, chọn **stdio**. Dùng `node` làm lệnh và truyền từng đối số theo thứ tự dưới đây. Thay cả hai đường dẫn bằng đường dẫn tuyệt đối trên máy. Dùng một thư mục thử chỉ có tệp `hello.txt` chứa nội dung mẫu.

```json
{
  "mcpServers": {
    "folderforge": {
      "command": "node",
      "args": [
        "/path/to/FolderForge/dist/main.js",
        "--project", "/path/to/demo",
        "--stdio", "--policy", "readonly",
        "--tools-preset", "readonly", "--no-dashboard"
      ]
    }
  }
}
```

Trên Windows, có thể viết đường dẫn dạng `C:/Projects/demo`. Khởi động lại kết nối rồi yêu cầu AI **“Dùng file_read đọc hello.txt và trả về nội dung tệp.”** Đối chiếu với tệp mẫu và kiểm tra lịch sử gọi công cụ của client. Chạy thủ công ở terminal sẽ thấy tiến trình chờ đầu vào MCP. Dùng Ctrl+C để thoát.

<a id="dashboard"></a>

## 2. Mở Mission Control

Sau khi build cả giao diện, chạy từ thư mục gốc. Dấu `.` chọn chính thư mục hiện tại. Có thể thay bằng đường dẫn dự án thử ở **tất cả** lệnh `control`.

```sh
node dist/main.js control start --project . --auth token
node dist/main.js control status --project .
```

Mở liên kết đăng nhập do CLI cấp trên máy của bạn. Địa chỉ mặc định của giao diện là `http://127.0.0.1:7332/app`. Giữ kín liên kết có token, kể cả khi chụp màn hình. Phiên stdio dùng `--no-dashboard` ở bước trước chạy riêng.

### Đi một vòng giao diện

Chọn **VI** ở thanh trên cùng. Trên điện thoại, mở menu góc trên bên trái để chuyển màn hình.

| Máy tính · so sánh các bộ công cụ | Điện thoại · xem cùng màn hình |
| --- | --- |
| ![Các preset trong Tools & Senses](docs/images/tools.png) | <img src="docs/images/mobile.png" width="180" alt="Công cụ và Giác quan trên điện thoại"> |

**Nhật ký Audit** · Tìm `file_read` sau khi đọc tệp qua máy chủ đang xem. Đối chiếu dòng gọi công cụ (`tool_call`) và kết quả (`tool_result`). Ảnh dưới dùng tệp mẫu `README.md`.

![Nhật ký đọc README.md thành công](docs/images/audit.png)

**Chuỗi Tự Động & Undo** · Xem các bước trong từng thẻ trước khi chạy. Kiểm tra thư mục đầu ra và dùng bản sao dữ liệu khi thử.

![Các quy trình xử lý ảnh và tài nguyên game](docs/images/pipelines.png)

Trên máy tính, dùng thanh điều hướng bên trái. Trên màn hình hẹp, mở menu ở đầu trang. Các số bên dưới tương ứng với số trên thanh điều hướng.

| Bạn cần làm gì? | Chọn trên giao diện | Kiểm tra trước khi tiếp tục |
| --- | --- | --- |
| Xem trạng thái | **01 Tổng quan** → **05 Thư mục làm việc** | Đúng máy và đường dẫn dự án. Chỉ cấp quyền cho thư mục cần dùng. |
| Tìm công cụ | **03 Công cụ & Giác quan** → **Danh mục Công cụ Chi tiết** | Tìm `file_read`. Nếu thiếu phần mềm phụ trợ, xem **Phần mềm & Năng lực trên máy chủ** và chọn **Quét lại máy** sau khi cài. |
| Kết nối client | **02 Máy trạm Fleet** → **10 Cài đặt & MCP** | Xác định đúng máy trạm, endpoint và cơ chế xác thực của client. |
| Xem yêu cầu đang chờ | **08 Phê duyệt** → **09 Nhật ký Audit** | Đọc tên công cụ, tham số và phạm vi tác động trước khi quyết định. Đối chiếu kết quả trong nhật ký. |
| Mở rộng quy trình | **06 Kho Plugins & MCP** hoặc **07 Chuỗi Tự Động & Undo** | Kiểm tra phụ thuộc và thử trên bản sao dữ liệu. Không giả định mọi tác vụ đều hoàn tác được. |

Chỉ dùng **04 Cổng Tunnels** khi cần kết nối từ xa. Xác minh xác thực và quyền truy cập trước khi chia sẻ endpoint. Không công khai dashboard, token, `.env` hoặc `.folderforge/`.

Để mở lại hoặc dừng dịch vụ quản trị, chọn lệnh tương ứng.

```sh
node dist/main.js control open --project .
node dist/main.js control stop --project .
```

<a id="hosting"></a>

## 3. Chạy Fleet hoặc self-host qua HTTP

### Tạo máy trạm chỉ đọc

1. Trong **02 Máy trạm Fleet**, chọn thư mục mẫu và kiểm tra lại đường dẫn. Tránh chọn thư mục gốc ổ đĩa.
2. Mở phần thiết lập nâng cao (**Advanced**). Chọn `readonly` cho cả preset và policy, rồi chọn xác thực bằng token.
3. Bấm **Khởi tạo thủ công** (Provision manually), lưu thông tin xác thực ở nơi an toàn rồi bấm **Start local**. Dùng địa chỉ MCP của chính máy trạm này trong client.
4. Yêu cầu client đọc `README.md` có sẵn trong thư mục mẫu. Kiểm tra nội dung trả về và tìm `file_read` trong nhật ký của máy trạm.

Nút **Create & Start AI Fleet** chạy trực tiếp trên máy với quyền chủ máy. Khi thử chế độ chỉ đọc, hãy dùng luồng thủ công ở trên.

### Launcher trên máy cá nhân

**Chỉ dùng trên máy tin cậy.** [Script khởi động](scripts/quickstart.mjs) cấu hình policy `dev`, preset `unrestricted` và có thể cấp phạm vi đến thư mục gốc ổ đĩa. Nếu chỉ cần đọc một dự án, dùng [stdio](#stdio).

- Windows — mở `Start-FolderForge.bat`.
- macOS — mở `Start-FolderForge.command`.
- Linux — chạy `bash ./Start-FolderForge.sh` từ thư mục gốc.

Launcher có thể cài phụ thuộc, build và chọn cổng trống. Dùng địa chỉ thực tế do launcher thông báo. Cổng dự kiến của dashboard là `7420` với đường dẫn `/app`, còn Streamable HTTP MCP là `7410` với đường dẫn `/mcp`. Trong client HTTP, nhập endpoint MCP và cấu hình xác thực riêng. Không thêm `--http` vào lệnh stdio.

### Docker Compose v2

Đọc [cấu hình Compose](docker-compose.yml) trước khi chạy. Nếu chưa có `.env`, tạo từ [mẫu](.env.example). Đặt `FOLDERFORGE_MCP_TOKEN` và `FOLDERFORGE_DASHBOARD_TOKEN` bằng các giá trị ngẫu nhiên riêng, chọn `FOLDERFORGE_HOST_WORKSPACE` trỏ tới thư mục thử. Giữ địa chỉ bind ở loopback. Thư mục này được gắn vào `/workspace` và có thể bị ghi từ container.

```sh
docker compose up -d --build
docker compose ps
```

Kiểm tra trạng thái dịch vụ trước khi mở `http://127.0.0.1:7420/app` hoặc kết nối tới `http://127.0.0.1:7410/mcp` với cổng mặc định. Dừng bằng `docker compose down` để giữ volume trạng thái. Nếu Compose yêu cầu biến Cloudflare khi bạn chưa dùng tunnel, kiểm tra phần nội suy biến của profile trong tệp Compose trước khi tiếp tục.

Cần phục vụ nhiều dự án riêng biệt? Xem [hướng dẫn gateway](docs/multi-project-gateway.md) để cấu hình manifest và giới hạn quyền từng dự án.

## 4. Khoanh vùng sự cố

| Triệu chứng | Cách kiểm tra |
| --- | --- |
| Không thấy giao diện | Kiểm tra `dist/dashboard/app/index.html`. Nếu thiếu, cài phụ thuộc Mission Control rồi build lại ở thư mục gốc. |
| Dashboard từ chối truy cập | Kiểm tra đúng cổng, đúng dự án và dùng liên kết mới từ `control open` nếu chạy bằng `control`. Giữ xác thực bật. |
| Client không thấy công cụ | Kiểm tra transport, preset, quyền và bộ lọc. Trong danh mục, thử **Xoá bộ lọc**. |
| Tệp không đọc được | Xác nhận tệp nằm trong thư mục đã chọn bằng `--project` và tài khoản chạy Node có quyền đọc. |
| Không khởi động được hai dịch vụ | Launcher và Docker có thể tranh cùng cổng. Dừng đúng dịch vụ mình đã khởi chạy trước khi thử lại. |

Khi sửa mã, chạy `npm run verify` và `npm run docs:check` từ thư mục gốc. Xem [README](README.md#from-source) để đối chiếu cách build và [bàn giao hiện tại](docs/ai/README.md#current-handoff) để biết phần đã được kiểm chứng.
