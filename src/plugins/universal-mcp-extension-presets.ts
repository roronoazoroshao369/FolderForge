/**
 * FolderForge Wave 8 — Universal MCP Hub Extension Categories & 16 Curated Presets.
 *
 * Every preset defaults to `facade: true` so each mounted MCP server consumes only
 * 2 advertised tool slots (`<id>__list_tools` + `<id>__call_tool`), preserving
 * Gemini Web's <=85/100 tool ceiling while unlocking full-spectrum DevOps, Cloud,
 * Data/SQL/OLAP, Knowledge Vaults, and Local LLM/Vision/RAG ecosystems.
 *
 * Secret tokens, API keys, and credential-bearing connection URLs are explicitly
 * marked `secret: true` for `0600` persistence and automatic browser UI redaction.
 */

export type UniversalMcpCategory =
  | 'devops-cloud'
  | 'data-bi-db'
  | 'productivity-knowledge'
  | 'local-llm-vision';

export type UniversalMcpTransport = 'stdio' | 'http';

export type UniversalMcpCostTier = 'free-local' | 'freemium';

export interface UniversalMcpCategoryMeta {
  readonly id: UniversalMcpCategory;
  readonly label: string;
  readonly tabLabel: string;
  readonly description: string;
}

export interface UniversalMcpConfigField {
  readonly key: string;
  readonly label: string;
  readonly target: 'url' | 'env' | 'header';
  readonly placeholder: string;
  readonly secret?: boolean;
  readonly defaultValue?: string;
  readonly hint?: string;
}

export interface UniversalMcpPreset {
  readonly id: string;
  readonly title: string;
  readonly subtitleVi: string;
  readonly technicalSubtitle: string;
  readonly category: UniversalMcpCategory;
  readonly transport: UniversalMcpTransport;
  readonly command?: string;
  readonly args?: readonly string[];
  readonly url?: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly headers?: Readonly<Record<string, string>>;
  readonly hostCapabilityId?: string;
  readonly facade: true;
  readonly costTier: UniversalMcpCostTier;
  readonly repoUrl: string;
  readonly tags: readonly string[];
  readonly configFields?: readonly UniversalMcpConfigField[];
}

export const UNIVERSAL_MCP_EXTENSION_CATEGORIES: readonly UniversalMcpCategoryMeta[] = [
  {
    id: 'devops-cloud',
    label: 'DevOps, Git & Cloud Infra',
    tabLabel: 'DevOps & Cloud',
    description:
      'Quản trị kho mã nguồn GitHub, điều phối container Docker/Compose, triển khai Cloudflare Workers/D1 và giám sát lỗi sản xuất Sentry.',
  },
  {
    id: 'data-bi-db',
    label: 'Databases, SQL, Vector & BI',
    tabLabel: 'Data & Database',
    description:
      'Khám phá lược đồ PostgreSQL/Supabase/RLS, phân tích OLAP triệu dòng với DuckDB/SQLite và kiểm tra không gian khóa Redis.',
  },
  {
    id: 'productivity-knowledge',
    label: 'Docs, Knowledge Vaults & Team Ops',
    tabLabel: 'Productivity & Docs',
    description:
      'Kết nối kho tri thức Markdown Obsidian, đồng bộ tài liệu Notion, điều phối luồng xử lý sự cố Slack và lộ trình sản phẩm Linear.',
  },
  {
    id: 'local-llm-vision',
    label: 'Local LLMs, Vision, RAG & Browser Agents',
    tabLabel: 'Local AI & Vision',
    description:
      'Định tuyến suy luận LLM/Vision cục bộ qua Ollama & LM Studio, nhận dạng giọng nói Faster-Whisper offline và bộ nhớ Hybrid RAG Qdrant.',
  },
] as const;

/** Alias for drop-in merging with existing catalog modules. */
export const UNIVERSAL_MCP_CATEGORIES: readonly UniversalMcpCategoryMeta[] =
  UNIVERSAL_MCP_EXTENSION_CATEGORIES;

export const UNIVERSAL_MCP_EXTENSION_PRESETS: readonly UniversalMcpPreset[] = [
  // ===========================================================================
  // 1. devops-cloud — DevOps, Git & Cloud Infra (4 presets)
  // ===========================================================================
  {
    id: 'github-official-mcp',
    title: 'GitHub Official MCP',
    subtitleVi:
      'Quản lý Pull Request, Issue, GitHub Actions CI/CD và tìm kiếm mã nguồn trực tiếp trên các kho lưu trữ GitHub.',
    technicalSubtitle:
      'npx -y @modelcontextprotocol/server-github · GITHUB_PERSONAL_ACCESS_TOKEN',
    category: 'devops-cloud',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-github'],
    facade: true,
    costTier: 'freemium',
    repoUrl: 'https://github.com/github/github-mcp-server',
    tags: [
      'github',
      'git',
      'pull-request',
      'issues',
      'github-actions',
      'code-search',
      'quan-ly-ma-nguon',
    ],
    configFields: [
      {
        key: 'GITHUB_PERSONAL_ACCESS_TOKEN',
        label: 'GITHUB_PERSONAL_ACCESS_TOKEN',
        target: 'env',
        placeholder: 'github_pat_...',
        secret: true,
        hint: 'Personal Access Token (fine-grained hoặc classic); được lưu bảo mật 0600 và tự động che dấu trên trình duyệt.',
      },
    ],
  },
  {
    id: 'docker-compose-mcp',
    title: 'Docker & Compose Runtime MCP',
    subtitleVi:
      'Điều khiển vòng đời container Docker, theo dõi log thời gian thực, kiểm tra volume, mạng cầu nối và cụm Docker Compose cục bộ.',
    technicalSubtitle:
      'uvx mcp-server-docker · Containers, Logs, Volumes & Networks',
    category: 'devops-cloud',
    transport: 'stdio',
    command: 'uvx',
    args: ['mcp-server-docker'],
    hostCapabilityId: 'docker',
    facade: true,
    costTier: 'free-local',
    repoUrl: 'https://github.com/ckreiling/mcp-server-docker',
    tags: [
      'docker',
      'docker-compose',
      'containers',
      'logs',
      'volumes',
      'networks',
      'ao-hoa-container',
    ],
    configFields: [
      {
        key: 'DOCKER_HOST',
        label: 'DOCKER_HOST (Tùy chọn)',
        target: 'env',
        placeholder: 'unix:///var/run/docker.sock',
        hint: 'Để trống để tự động dùng socket Docker Desktop / Docker Engine mặc định của hệ điều hành.',
      },
    ],
  },
  {
    id: 'cloudflare-workers-mcp',
    title: 'Cloudflare Workers, KV, D1 & Observability MCP',
    subtitleVi:
      'Triển khai hàm biên Cloudflare Workers, truy vấn cơ sở dữ liệu D1/KV/R2 và phân tích nhật ký quan sát toàn cầu.',
    technicalSubtitle:
      'npx -y @cloudflare/mcp-server-cloudflare · CLOUDFLARE_API_TOKEN',
    category: 'devops-cloud',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', '@cloudflare/mcp-server-cloudflare'],
    facade: true,
    costTier: 'freemium',
    repoUrl: 'https://github.com/cloudflare/mcp-server-cloudflare',
    tags: [
      'cloudflare',
      'workers',
      'kv',
      'd1',
      'r2',
      'observability',
      'dien-toan-bien',
    ],
    configFields: [
      {
        key: 'CLOUDFLARE_API_TOKEN',
        label: 'CLOUDFLARE_API_TOKEN',
        target: 'env',
        placeholder: 'cf_api_tok_...',
        secret: true,
        hint: 'API Token Cloudflare cấp quyền Workers/D1/KV; được bảo vệ 0600 và ẩn giá trị nhạy cảm.',
      },
      {
        key: 'CLOUDFLARE_ACCOUNT_ID',
        label: 'CLOUDFLARE_ACCOUNT_ID (Tùy chọn)',
        target: 'env',
        placeholder: '0123456789abcdef0123456789abcdef',
        hint: 'Mã định danh tài khoản Cloudflare mặc định khi thao tác Workers và D1.',
      },
    ],
  },
  {
    id: 'sentry-telemetry-mcp',
    title: 'Sentry Error & Performance Triage MCP',
    subtitleVi:
      'Phân loại lỗi sản xuất, giải mã stack trace, kiểm tra chuỗi sự kiện breadcrumb và chẩn đoán suy giảm hiệu năng trên Sentry.',
    technicalSubtitle: 'npx -y @sentry/mcp-server · SENTRY_AUTH_TOKEN',
    category: 'devops-cloud',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', '@sentry/mcp-server'],
    facade: true,
    costTier: 'freemium',
    repoUrl: 'https://github.com/getsentry/sentry-mcp',
    tags: [
      'sentry',
      'telemetry',
      'error-triage',
      'stacktrace',
      'performance',
      'giam-sat-loi',
    ],
    configFields: [
      {
        key: 'SENTRY_AUTH_TOKEN',
        label: 'SENTRY_AUTH_TOKEN',
        target: 'env',
        placeholder: 'sntrys_...',
        secret: true,
        hint: 'Auth Token Sentry có quyền đọc Project/Issue/Event; tự động che dấu khi xuất ra UI.',
      },
      {
        key: 'SENTRY_HOST',
        label: 'SENTRY_HOST (Tùy chọn)',
        target: 'env',
        placeholder: 'https://sentry.io',
        defaultValue: 'https://sentry.io',
        hint: 'Đổi tên miền nếu đội ngũ vận hành máy chủ Sentry Self-Hosted riêng.',
      },
    ],
  },

  // ===========================================================================
  // 2. data-bi-db — Databases, SQL, Vector & BI (4 presets)
  // ===========================================================================
  {
    id: 'postgres-supabase-mcp',
    title: 'PostgreSQL & Supabase Schema/RLS/EXPLAIN MCP',
    subtitleVi:
      'Kiểm tra lược đồ bảng PostgreSQL & Supabase, xác thực chính sách bảo mật RLS, tối ưu chỉ mục và phân tích cây EXPLAIN.',
    technicalSubtitle:
      'npx -y @modelcontextprotocol/server-postgres · DATABASE_URL',
    category: 'data-bi-db',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-postgres'],
    facade: true,
    costTier: 'freemium',
    repoUrl: 'https://github.com/crystaldba/postgres-mcp',
    tags: [
      'postgres',
      'postgresql',
      'supabase',
      'sql',
      'rls',
      'explain',
      'co-so-du-lieu',
    ],
    configFields: [
      {
        key: 'DATABASE_URL',
        label: 'DATABASE_URL',
        target: 'env',
        placeholder: 'postgresql://postgres:password@127.0.0.1:5432/app_db',
        secret: true,
        hint: 'Chuỗi kết nối PostgreSQL hoặc Supabase Connection Pooler chứa thông tin xác thực bảo mật.',
      },
    ],
  },
  {
    id: 'sqlite-local-mcp',
    title: 'SQLite Local Analytics & Schema Explorer MCP',
    subtitleVi:
      'Khám phá cấu trúc bảng, khóa ngoại, truy vấn phân tích BI nhanh và tổng hợp thống kê trên tệp SQLite nội bộ.',
    technicalSubtitle: 'uvx mcp-server-sqlite · SQLITE_DB_PATH',
    category: 'data-bi-db',
    transport: 'stdio',
    command: 'uvx',
    args: ['mcp-server-sqlite'],
    env: { SQLITE_DB_PATH: './data/local.sqlite' },
    facade: true,
    costTier: 'free-local',
    repoUrl: 'https://github.com/modelcontextprotocol/servers',
    tags: [
      'sqlite',
      'sql',
      'local-database',
      'schema-explorer',
      'analytics',
      'phan-tich-du-lieu',
    ],
    configFields: [
      {
        key: 'SQLITE_DB_PATH',
        label: 'SQLITE_DB_PATH',
        target: 'env',
        placeholder: './data/local.sqlite',
        defaultValue: './data/local.sqlite',
        hint: 'Đường dẫn tệp cơ sở dữ liệu .sqlite / .db trên máy chủ cục bộ.',
      },
    ],
  },
  {
    id: 'duckdb-parquet-mcp',
    title: 'DuckDB CSV/Parquet/JSON OLAP Engine MCP',
    subtitleVi:
      'Truy vấn phân tích OLAP hàng triệu bản ghi trực tiếp trên tệp Parquet, CSV và JSONL bằng động cơ cột DuckDB siêu tốc.',
    technicalSubtitle:
      'uvx mcp-server-motherduck --db-path :memory: · DuckDB OLAP',
    category: 'data-bi-db',
    transport: 'stdio',
    command: 'uvx',
    args: ['mcp-server-motherduck', '--db-path', ':memory:'],
    facade: true,
    costTier: 'free-local',
    repoUrl: 'https://github.com/motherduckdb/mcp-server-motherduck',
    tags: [
      'duckdb',
      'parquet',
      'csv',
      'jsonl',
      'olap',
      'bi',
      'phan-tich-cot',
    ],
    configFields: [
      {
        key: 'DUCKDB_PATH',
        label: 'DUCKDB_PATH (Tùy chọn)',
        target: 'env',
        placeholder: ':memory:',
        defaultValue: ':memory:',
        hint: 'Dùng :memory: cho phiên OLAP tức thời hoặc chỉ định đường dẫn tệp .duckdb lưu trữ lâu dài.',
      },
    ],
  },
  {
    id: 'redis-upstash-mcp',
    title: 'Redis & Cache Keyspace Inspector MCP',
    subtitleVi:
      'Kiểm tra không gian khóa Redis và Upstash, theo dõi TTL bộ nhớ đệm, hàng đợi Redis Streams và chẩn đoán hiệu năng cache.',
    technicalSubtitle: 'npx -y @modelcontextprotocol/server-redis · REDIS_URL',
    category: 'data-bi-db',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-redis'],
    facade: true,
    costTier: 'freemium',
    repoUrl: 'https://github.com/redis/mcp-redis',
    tags: [
      'redis',
      'upstash',
      'cache',
      'keyspace',
      'streams',
      'bo-nho-dem',
    ],
    configFields: [
      {
        key: 'REDIS_URL',
        label: 'REDIS_URL',
        target: 'env',
        placeholder: 'redis://default:password@127.0.0.1:6379',
        secret: true,
        hint: 'URI kết nối Redis cục bộ hoặc Upstash TLS (rediss://...); mật khẩu trong URI được tự động che dấu.',
      },
    ],
  },

  // ===========================================================================
  // 3. productivity-knowledge — Docs, Knowledge Vaults & Team Ops (4 presets)
  // ===========================================================================
  {
    id: 'obsidian-markdown-mcp',
    title: 'Obsidian & Local Markdown Second-Brain Vault MCP',
    subtitleVi:
      'Tra cứu toàn văn, duyệt liên kết hai chiều [[wikilinks]], đọc ghi thẻ frontmatter YAML và tổng hợp kho ghi chú Obsidian cục bộ.',
    technicalSubtitle: 'npx -y mcp-obsidian · OBSIDIAN_VAULT_PATH',
    category: 'productivity-knowledge',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', 'mcp-obsidian'],
    env: { OBSIDIAN_VAULT_PATH: './vault' },
    facade: true,
    costTier: 'free-local',
    repoUrl: 'https://github.com/smithery-ai/mcp-obsidian',
    tags: [
      'obsidian',
      'markdown',
      'second-brain',
      'vault',
      'wikilinks',
      'kho-tri-thuc',
    ],
    configFields: [
      {
        key: 'OBSIDIAN_VAULT_PATH',
        label: 'OBSIDIAN_VAULT_PATH',
        target: 'env',
        placeholder: './vault',
        defaultValue: './vault',
        hint: 'Đường dẫn thư mục gốc chứa kho ghi chú Markdown / Obsidian trên máy tính của bạn.',
      },
    ],
  },
  {
    id: 'notion-workspace-mcp',
    title: 'Notion Pages, Databases & Wiki Sync MCP',
    subtitleVi:
      'Tìm kiếm, biên tập và đồng bộ hóa trang tài liệu kỹ thuật, bảng dữ liệu dự án cùng kho Wiki trên Notion Workspace.',
    technicalSubtitle: 'npx -y @notionhq/notion-mcp-server · NOTION_TOKEN',
    category: 'productivity-knowledge',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', '@notionhq/notion-mcp-server'],
    facade: true,
    costTier: 'freemium',
    repoUrl: 'https://github.com/makenotion/notion-mcp-server',
    tags: [
      'notion',
      'wiki',
      'pages',
      'databases',
      'documentation',
      'tai-lieu-nhom',
    ],
    configFields: [
      {
        key: 'NOTION_TOKEN',
        label: 'NOTION_TOKEN',
        target: 'env',
        placeholder: 'ntn_...',
        secret: true,
        hint: 'Internal Integration Secret cấp từ cổng Notion Developers; được lưu trữ 0600 an toàn.',
      },
    ],
  },
  {
    id: 'slack-team-mcp',
    title: 'Slack Channels, Threads & Incident Triage MCP',
    subtitleVi:
      'Đọc ngữ cảnh thảo luận nhóm, tóm tắt chuỗi hội thoại kỹ thuật và điều phối phản ứng sự cố trực tiếp trên kênh Slack.',
    technicalSubtitle:
      'npx -y @modelcontextprotocol/server-slack · SLACK_BOT_TOKEN',
    category: 'productivity-knowledge',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-slack'],
    facade: true,
    costTier: 'freemium',
    repoUrl: 'https://github.com/modelcontextprotocol/servers',
    tags: [
      'slack',
      'channels',
      'threads',
      'incident-triage',
      'team-chat',
      'dieu-phoi-nhom',
    ],
    configFields: [
      {
        key: 'SLACK_BOT_TOKEN',
        label: 'SLACK_BOT_TOKEN',
        target: 'env',
        placeholder: 'xoxb-...',
        secret: true,
        hint: 'Bot User OAuth Token (xoxb-...) của Slack App; tự động ẩn ký tự nhạy cảm trên giao diện web.',
      },
      {
        key: 'SLACK_TEAM_ID',
        label: 'SLACK_TEAM_ID (Tùy chọn)',
        target: 'env',
        placeholder: 'T0123456789',
        hint: 'Mã Workspace Slack (bắt đầu bằng chữ T) giúp định tuyến chính xác không gian làm việc.',
      },
    ],
  },
  {
    id: 'linear-tracker-mcp',
    title: 'Linear Issues, Cycles & Roadmap Sync MCP',
    subtitleVi:
      'Tạo và phân loại tác vụ kỹ thuật, theo dõi tiến độ Cycle hàng tuần và đồng bộ mục tiêu lộ trình sản phẩm trên Linear.',
    technicalSubtitle: 'npx -y linear-mcp-server · LINEAR_API_KEY',
    category: 'productivity-knowledge',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', 'linear-mcp-server'],
    facade: true,
    costTier: 'freemium',
    repoUrl: 'https://github.com/jerhadf/linear-mcp-server',
    tags: [
      'linear',
      'issues',
      'cycles',
      'roadmap',
      'issue-tracker',
      'quan-ly-du-an',
    ],
    configFields: [
      {
        key: 'LINEAR_API_KEY',
        label: 'LINEAR_API_KEY',
        target: 'env',
        placeholder: 'lin_api_...',
        secret: true,
        hint: 'Personal API Key tạo từ mục Security & Access trên Linear; bảo vệ quyền đọc/ghi 0600.',
      },
    ],
  },

  // ===========================================================================
  // 4. local-llm-vision — Local LLMs, Vision, RAG & Browser Agents (4 presets)
  // ===========================================================================
  {
    id: 'ollama-local-mcp',
    title: 'Ollama Local LLM, Embeddings & Vision Router MCP',
    subtitleVi:
      'Định tuyến suy luận mô hình ngôn ngữ cục bộ, tạo vector embedding và phân tích hình ảnh Vision hoàn toàn offline qua Ollama.',
    technicalSubtitle:
      'npx -y ollama-mcp-server · http://127.0.0.1:11434 (OLLAMA_HOST)',
    category: 'local-llm-vision',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', 'ollama-mcp-server'],
    env: { OLLAMA_HOST: 'http://127.0.0.1:11434' },
    hostCapabilityId: 'ollama',
    facade: true,
    costTier: 'free-local',
    repoUrl: 'https://github.com/ollama/ollama',
    tags: [
      'ollama',
      'local-llm',
      'embeddings',
      'vision',
      'offline-ai',
      'mo-hinh-cuc-bo',
    ],
    configFields: [
      {
        key: 'OLLAMA_HOST',
        label: 'OLLAMA_HOST',
        target: 'env',
        placeholder: 'http://127.0.0.1:11434',
        defaultValue: 'http://127.0.0.1:11434',
        hint: 'Địa chỉ máy chủ Ollama chạy trên máy cục bộ hoặc máy trạm GPU trong mạng nội bộ.',
      },
    ],
  },
  {
    id: 'lmstudio-openai-mcp',
    title: 'LM Studio Local GGUF/MLX Reasoning Server MCP',
    subtitleVi:
      'Kết nối máy chủ OpenAI-compatible nội bộ của LM Studio để suy luận mô hình lượng tử hóa GGUF/MLX tốc độ cao trên GPU và Apple Silicon.',
    technicalSubtitle:
      'uvx lmstudio-mcp · http://127.0.0.1:1234/v1 (LMSTUDIO_BASE_URL)',
    category: 'local-llm-vision',
    transport: 'stdio',
    command: 'uvx',
    args: ['lmstudio-mcp'],
    env: { LMSTUDIO_BASE_URL: 'http://127.0.0.1:1234/v1' },
    facade: true,
    costTier: 'free-local',
    repoUrl: 'https://github.com/lmstudio-ai/lmstudio-js',
    tags: [
      'lmstudio',
      'gguf',
      'mlx',
      'reasoning',
      'openai-compatible',
      'suy-luan-offline',
    ],
    configFields: [
      {
        key: 'LMSTUDIO_BASE_URL',
        label: 'LMSTUDIO_BASE_URL',
        target: 'env',
        placeholder: 'http://127.0.0.1:1234/v1',
        defaultValue: 'http://127.0.0.1:1234/v1',
        hint: 'Endpoint API chuẩn OpenAI v1 của LM Studio Local Server (mặc định cổng 1234).',
      },
    ],
  },
  {
    id: 'whisper-faster-mcp',
    title: 'Local Faster-Whisper Multilingual Offline STT Server MCP',
    subtitleVi:
      'Nhận dạng giọng nói đa ngôn ngữ (Việt, Anh, Nhật...) kèm mốc thời gian chuẩn xác hoàn toàn offline qua máy chủ Faster-Whisper.',
    technicalSubtitle:
      'uvx mcp-faster-whisper · WHISPER_SERVER_URL=http://127.0.0.1:8000',
    category: 'local-llm-vision',
    transport: 'stdio',
    command: 'uvx',
    args: ['mcp-faster-whisper'],
    env: { WHISPER_SERVER_URL: 'http://127.0.0.1:8000' },
    facade: true,
    costTier: 'free-local',
    repoUrl: 'https://github.com/SYSTRAN/faster-whisper',
    tags: [
      'whisper',
      'faster-whisper',
      'stt',
      'speech-to-text',
      'multilingual',
      'nhan-dang-giong-noi',
    ],
    configFields: [
      {
        key: 'WHISPER_SERVER_URL',
        label: 'WHISPER_SERVER_URL',
        target: 'env',
        placeholder: 'http://127.0.0.1:8000',
        defaultValue: 'http://127.0.0.1:8000',
        hint: 'Địa chỉ máy chủ Faster-Whisper / Speaches nội bộ phục vụ chuyển âm thanh thành văn bản.',
      },
    ],
  },
  {
    id: 'qdrant-vector-mcp',
    title: 'Qdrant Local Vector Search & Hybrid RAG Memory MCP',
    subtitleVi:
      'Lưu trữ và truy hồi bộ nhớ ngữ nghĩa tốc độ cao kết hợp lọc siêu dữ liệu Hybrid RAG trên cơ sở dữ liệu vector Qdrant.',
    technicalSubtitle:
      'uvx mcp-server-qdrant · http://127.0.0.1:6333 (QDRANT_URL)',
    category: 'local-llm-vision',
    transport: 'stdio',
    command: 'uvx',
    args: ['mcp-server-qdrant'],
    env: { QDRANT_URL: 'http://127.0.0.1:6333' },
    facade: true,
    costTier: 'free-local',
    repoUrl: 'https://github.com/qdrant/mcp-server-qdrant',
    tags: [
      'qdrant',
      'vector-search',
      'hybrid-rag',
      'semantic-memory',
      'embeddings',
      'co-so-du-lieu-vector',
    ],
    configFields: [
      {
        key: 'QDRANT_URL',
        label: 'QDRANT_URL',
        target: 'env',
        placeholder: 'http://127.0.0.1:6333',
        defaultValue: 'http://127.0.0.1:6333',
        hint: 'Địa chỉ HTTP của máy chủ Qdrant cục bộ (mặc định 6333) hoặc cụm Qdrant Cloud.',
      },
      {
        key: 'QDRANT_API_KEY',
        label: 'QDRANT_API_KEY (Tùy chọn)',
        target: 'env',
        placeholder: 'qdr_secret_...',
        secret: true,
        hint: 'Khóa xác thực Qdrant (bắt buộc với Qdrant Cloud); được lưu bảo mật 0600 và tự động che dấu.',
      },
    ],
  },
] as const;

/** Alias for drop-in merging with existing catalog modules. */
export const UNIVERSAL_MCP_PRESETS: readonly UniversalMcpPreset[] =
  UNIVERSAL_MCP_EXTENSION_PRESETS;

const UNIVERSAL_PRESET_BY_ID = new Map<string, UniversalMcpPreset>(
  UNIVERSAL_MCP_EXTENSION_PRESETS.map((preset) => [preset.id, preset]),
);

export function isUniversalMcpCategory(value: unknown): value is UniversalMcpCategory {
  return (
    value === 'devops-cloud' ||
    value === 'data-bi-db' ||
    value === 'productivity-knowledge' ||
    value === 'local-llm-vision'
  );
}

export function getUniversalMcpPreset(presetId: string): UniversalMcpPreset | undefined {
  return UNIVERSAL_PRESET_BY_ID.get(presetId.trim());
}

export function listUniversalMcpPresetsByCategory(
  category?: UniversalMcpCategory | 'all',
): UniversalMcpPreset[] {
  if (category === undefined || category === 'all') {
    return [...UNIVERSAL_MCP_EXTENSION_PRESETS];
  }
  return UNIVERSAL_MCP_EXTENSION_PRESETS.filter((preset) => preset.category === category);
}
