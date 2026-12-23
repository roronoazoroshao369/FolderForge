import { useEffect, useState } from 'react';
import { ChevronDown, ChevronUp, Copy, Cpu, KeyRound, RotateCcw, ShieldCheck, Terminal, Zap } from 'lucide-react';
import { api, getToken, setToken } from '../api';
import { useAction, useApi } from '../hooks';
import { useI18n } from '../i18n';
import { OneClickMcpLauncher } from '../OneClickMcpLauncher';
import {
  Button,
  Card,
  Code,
  cx,
  ErrorNote,
  Field,
  Input,
  PageHeader,
  Select,
  useToast,
} from '../ui';
import type { FleetInstance, StatusSnapshot, TunnelRecord } from '../types';

const POLICY_MODES = ['readonly', 'safe', 'dev', 'danger'];
const DEFAULT_MCP_ENDPOINT = 'http://127.0.0.1:7410/mcp';

type ClientConfigFormat =
  | 'web-mcp'
  | 'claude-desktop'
  | 'cursor'
  | 'codex-cli'
  | 'parallel-sdk'
  | 'curl';

type ClientAuthMode = 'token' | 'api-key' | 'oauth' | 'none';

type ClientToolsPreset =
  | 'unrestricted'
  | 'full'
  | 'vibe'
  | 'vibe-lite'
  | 'godot'
  | 'readonly'
  | 'adaptive';

const CLIENT_FORMAT_ORDER: readonly ClientConfigFormat[] = [
  'web-mcp',
  'claude-desktop',
  'cursor',
  'codex-cli',
  'parallel-sdk',
  'curl',
];

const CLIENT_FORMAT_SHORT_LABELS: Record<ClientConfigFormat, string> = {
  'web-mcp': 'Web AI / ChatGPT',
  'claude-desktop': 'Claude Desktop',
  cursor: 'Cursor IDE',
  'codex-cli': 'Codex CLI',
  'parallel-sdk': 'Parallel SDK',
  curl: 'cURL Smoke',
};

const CLIENT_FORMAT_LABELS: Record<ClientConfigFormat, string> = {
  'web-mcp': 'Web AI Agent (HTTP MCP / ChatGPT / OpenAI)',
  'claude-desktop': 'Claude Desktop / Claude Code (JSON)',
  'cursor': 'Cursor IDE (JSON)',
  'codex-cli': 'Codex CLI (TOML)',
  'parallel-sdk': 'Multi-Agent Parallel Node.js (Promise.all)',
  curl: 'cURL JSON-RPC Smoke Check',
};

const CLIENT_AUTH_LABELS: Record<ClientAuthMode, string> = {
  token: 'Bearer Token',
  'api-key': 'API Key (X-API-Key)',
  oauth: 'OAuth 2.1 (PKCE / Metadata)',
  none: 'None (loopback only)',
};

const CLIENT_TOOLS_PRESETS: readonly ClientToolsPreset[] = [
  'unrestricted',
  'full',
  'vibe',
  'vibe-lite',
  'godot',
  'readonly',
  'adaptive',
];

const CLIENT_PRESET_DESCRIPTIONS: Record<ClientToolsPreset, { en: string; vi: string }> = {
  unrestricted: {
    en: 'Zero filtering — exposes 100% of native host organs, browser/desktop senses, and dynamic child MCP tools concurrently.',
    vi: 'Không giới hạn — mở toàn bộ 100% giác quan máy tính, trình duyệt và các công cụ MCP con song song.',
  },
  full: {
    en: 'Complete governed host catalog across filesystem, shell, git, browser, creative, and workflow groups.',
    vi: 'Trọn bộ công cụ quản trị tệp tin, terminal, git, trình duyệt, đồ họa sáng tạo và tự động hóa.',
  },
  vibe: {
    en: 'High-velocity full-stack software engineering, browser verification, git worktrees, and shell execution.',
    vi: 'Tối ưu lập trình tốc độ cao, kiểm thử trình duyệt trực tiếp, git worktree và chạy lệnh.',
  },
  'vibe-lite': {
    en: 'Compact file, search, code, and bounded terminal surface tuned for tight context windows.',
    vi: 'Bộ công cụ gọn nhẹ gồm đọc/ghi tệp, tìm kiếm mã nguồn và terminal giới hạn cho cửa sổ ngữ cảnh nhỏ.',
  },
  godot: {
    en: '3D & Game Cortex — Godot scene, GDScript, and headless runner tools paired with core project manipulation.',
    vi: 'Chuyên biệt làm Game & 3D — cảnh Godot, GDScript và trình chạy headless kết hợp thao tác dự án.',
  },
  readonly: {
    en: 'Non-mutating observation, search, audit inspection, and host telemetry without write operations.',
    vi: 'Chế độ chỉ đọc an toàn — quan sát, tìm kiếm và kiểm tra hệ thống, không cho phép ghi/sửa tệp.',
  },
  adaptive: {
    en: 'Context-aware dynamic tool projection matched to detected host capabilities and active workspace.',
    vi: 'Tự động chọn lọc công cụ thông minh dựa theo phần mềm sẵn có trên máy và thư mục đang mở.',
  },
};

const PARALLEL_AGENT_ROSTER = [
  'architect-planner',
  'fullstack-coder',
  'vision-qa-browser',
  'godot-3d-cortex',
  'security-auditor',
  'asset-pipeline',
  'test-runner',
  'release-ops',
] as const;

function buildClientConfigSnippet(options: {
  format: ClientConfigFormat;
  endpoint: string;
  authMode: ClientAuthMode;
  preset: ClientToolsPreset;
  parallelCount: number;
}): string {
  const url = options.endpoint.trim() || DEFAULT_MCP_ENDPOINT;
  let origin = 'http://127.0.0.1:7410';
  try {
    origin = new URL(url).origin;
  } catch {
    /* keep fallback origin */
  }

  const headers: Record<string, string> = {};
  if (options.authMode === 'token') {
    headers.Authorization = 'Bearer <YOUR_MCP_TOKEN>';
  } else if (options.authMode === 'api-key') {
    headers['X-API-Key'] = '<YOUR_API_KEY>';
  }

  if (options.format === 'web-mcp') {
    const payload: Record<string, unknown> = {
      url,
      transport: 'streamable-http',
      toolsPreset: options.preset,
    };
    if (Object.keys(headers).length > 0) {
      payload.headers = headers;
    } else if (options.authMode === 'oauth') {
      payload.auth = {
        type: 'oauth2',
        flow: 'authorization_code_pkce',
        metadataUrl: `${origin}/.well-known/oauth-protected-resource`,
      };
    }
    return JSON.stringify(payload, null, 2);
  }

  if (options.format === 'claude-desktop') {
    const entry: Record<string, unknown> = {
      url,
      transport: 'streamable-http',
      env: { FOLDERFORGE_TOOLS_PRESET: options.preset },
    };
    if (Object.keys(headers).length > 0) {
      entry.headers = headers;
    } else if (options.authMode === 'oauth') {
      entry.auth = {
        type: 'oauth2',
        metadataUrl: `${origin}/.well-known/oauth-protected-resource`,
      };
    }
    return JSON.stringify({ mcpServers: { folderforge: entry } }, null, 2);
  }

  if (options.format === 'cursor') {
    const entry: Record<string, unknown> = {
      url,
      type: 'http',
      toolsPreset: options.preset,
    };
    if (Object.keys(headers).length > 0) {
      entry.headers = headers;
    } else if (options.authMode === 'oauth') {
      entry.auth = {
        type: 'oauth2',
        metadataUrl: `${origin}/.well-known/oauth-protected-resource`,
      };
    }
    return JSON.stringify({ mcpServers: { folderforge: entry } }, null, 2);
  }

  if (options.format === 'codex-cli') {
    const lines = [
      '[mcp_servers.folderforge]',
      `url = ${JSON.stringify(url)}`,
      'transport = "streamable-http"',
      `# Start FolderForge with: --tools-preset ${options.preset}`,
    ];
    if (options.authMode === 'token') {
      lines.push('bearer_token_env_var = "FOLDERFORGE_MCP_TOKEN"');
      lines.push('# export FOLDERFORGE_MCP_TOKEN="<YOUR_MCP_TOKEN>"');
    } else if (options.authMode === 'api-key') {
      lines.push('http_headers = { "X-API-Key" = "<YOUR_API_KEY>" }');
    } else if (options.authMode === 'oauth') {
      lines.push(`# OAuth 2.1 PKCE discovery: ${origin}/.well-known/oauth-protected-resource`);
    }
    return lines.join('\n');
  }

  if (options.format === 'parallel-sdk') {
    const agents = PARALLEL_AGENT_ROSTER.slice(0, options.parallelCount);
    const authHeaderLine =
      options.authMode === 'token'
        ? "      Authorization: `Bearer ${process.env.FOLDERFORGE_MCP_TOKEN ?? '<YOUR_MCP_TOKEN>'}`,\n"
        : options.authMode === 'api-key'
          ? "      'X-API-Key': process.env.FOLDERFORGE_API_KEY ?? '<YOUR_API_KEY>',\n"
          : options.authMode === 'oauth'
            ? "      Authorization: `Bearer ${process.env.FOLDERFORGE_OAUTH_TOKEN ?? '<YOUR_OAUTH_ACCESS_TOKEN>'}`,\n"
            : '';

    return [
      `// Concurrent multi-agent swarm (${agents.length} parallel brains · preset: ${options.preset})`,
      `const ENDPOINT = ${JSON.stringify(url)};`,
      `const AGENTS = ${JSON.stringify(agents)};`,
      '',
      'async function connectAgentBrain(agentName, index) {',
      '  const response = await fetch(ENDPOINT, {',
      "    method: 'POST',",
      '    headers: {',
      "      'Content-Type': 'application/json',",
      "      Accept: 'application/json, text/event-stream',",
      `      'X-FolderForge-Tools-Preset': ${JSON.stringify(options.preset)},`,
      authHeaderLine + '    },',
      '    body: JSON.stringify({',
      "      jsonrpc: '2.0',",
      '      id: index + 1,',
      "      method: 'initialize',",
      paramsLine(),
      '  });',
      "  return { agentName, sessionId: response.headers.get('mcp-session-id'), status: response.status };",
      '}',
      '',
      'const sessions = await Promise.all(AGENTS.map(connectAgentBrain));',
      'console.table(sessions);',
    ].join('\n');
  }

  const curlLines = [
    `# Tools preset on server: --tools-preset ${options.preset}`,
    `curl -sS -X POST ${JSON.stringify(url)} \\`,
    '  -H "Content-Type: application/json" \\',
    '  -H "Accept: application/json, text/event-stream" \\',
  ];
  if (options.authMode === 'token') {
    curlLines.push('  -H "Authorization: Bearer <YOUR_MCP_TOKEN>" \\');
  } else if (options.authMode === 'api-key') {
    curlLines.push('  -H "X-API-Key: <YOUR_API_KEY>" \\');
  } else if (options.authMode === 'oauth') {
    curlLines.push(
      `  # Fetch OAuth metadata first: curl -sS ${JSON.stringify(`${origin}/.well-known/oauth-protected-resource`)}`,
    );
    curlLines.push('  -H "Authorization: Bearer <YOUR_OAUTH_ACCESS_TOKEN>" \\');
  }
  curlLines.push(
    '  -d \'{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"smoke-check","version":"1.0.0"}}}\'',
  );
  return curlLines.join('\n');
}

function paramsLine(): string {
  return [
    '      params: {',
    "        protocolVersion: '2025-03-26',",
    '        capabilities: {},',
    "        clientInfo: { name: agentName, version: '1.0.0' },",
    '      },',
    '    }),',
  ].join('\n');
}

interface EndpointSuggestion {
  label: string;
  url: string;
  isPublic?: boolean;
}

interface RuntimeSettingsView {
  terminal: {
    defaultTimeoutMs: number;
    maxOutputBytes: number;
    envPolicy: string;
    sandbox: { mode: string; requireInDanger: boolean };
  };
  updatedAt?: string;
}

export function SettingsScreen() {
  const { locale, tx } = useI18n();
  const toast = useToast();
  const status = useApi<StatusSnapshot>('/status');
  const runtime = useApi<RuntimeSettingsView>('/runtime/settings');
  const action = useAction();

  const [token, setTokenValue] = useState(getToken());
  const [draftMode, setMode] = useState<string>();
  const [draftTimeout, setTimeout] = useState<string>();
  const [draftOutput, setOutputBytes] = useState<string>();

  const [clientFormat, setClientFormat] = useState<ClientConfigFormat>('web-mcp');
  const [clientEndpoint, setClientEndpoint] = useState(DEFAULT_MCP_ENDPOINT);
  const [clientAuth, setClientAuth] = useState<ClientAuthMode>('token');
  const [clientPreset, setClientPreset] = useState<ClientToolsPreset>('unrestricted');
  const [parallelCount, setParallelCount] = useState<number>(4);
  const [endpointSuggestions, setEndpointSuggestions] = useState<EndpointSuggestion[]>([]);
  const [showAdvancedSnippets, setShowAdvancedSnippets] = useState<boolean>(() => typeof window === 'undefined');

  const reported = status.data?.policy?.mode;
  const observedMode = reported && POLICY_MODES.includes(reported) ? reported : '';
  const policyReady = !!observedMode && status.error === null;
  const mode = policyReady ? draftMode ?? observedMode : observedMode;

  const limits = runtime.data?.terminal;
  const terminal =
    limits &&
    Number.isSafeInteger(limits.defaultTimeoutMs) &&
    limits.defaultTimeoutMs > 0 &&
    Number.isSafeInteger(limits.maxOutputBytes) &&
    limits.maxOutputBytes > 0 &&
    ['redact', 'passthrough'].includes(limits.envPolicy) &&
    ['process', 'docker', 'podman'].includes(limits.sandbox?.mode) &&
    typeof limits.sandbox.requireInDanger === 'boolean'
      ? limits
      : null;

  const stale = terminal !== null && runtime.error !== null;
  const timeout = (!stale ? draftTimeout : undefined) ?? String(terminal?.defaultTimeoutMs ?? '');
  const outputBytes = (!stale ? draftOutput : undefined) ?? String(terminal?.maxOutputBytes ?? '');

  useEffect(() => {
    setMode(undefined);
  }, [observedMode]);
  useEffect(() => {
    setTimeout(undefined);
    setOutputBytes(undefined);
  }, [terminal?.defaultTimeoutMs, terminal?.maxOutputBytes, runtime.data?.updatedAt]);

  useEffect(() => {
    let cancelled = false;
    void Promise.allSettled([
      api<{ instances?: FleetInstance[] }>('/fleet'),
      api<{ tunnels?: TunnelRecord[] }>('/tunnels'),
    ]).then(([fleetRes, tunnelsRes]) => {
      if (cancelled) return;
      const suggestions: EndpointSuggestion[] = [];
      const seen = new Set<string>();
      if (tunnelsRes.status === 'fulfilled' && Array.isArray(tunnelsRes.value?.tunnels)) {
        for (const t of tunnelsRes.value.tunnels) {
          if (t.publicUrl && t.state === 'running') {
            const url = `${t.publicUrl.replace(/\/+$/, '')}/mcp`;
            if (!seen.has(url)) {
              seen.add(url);
              suggestions.push({
                label: t.hostname ? `tunnel · ${t.hostname}` : `tunnel · :${t.targetPort}`,
                url,
                isPublic: true,
              });
            }
          }
        }
      }
      if (fleetRes.status === 'fulfilled' && Array.isArray(fleetRes.value?.instances)) {
        for (const inst of fleetRes.value.instances) {
          if (inst.state === 'running' && Number.isFinite(inst.port)) {
            const url = `http://127.0.0.1:${inst.port}/mcp`;
            if (!seen.has(url)) {
              seen.add(url);
              suggestions.push({ label: `${inst.name} (:${inst.port})`, url });
            }
          }
        }
      }
      setEndpointSuggestions(suggestions);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  const activePublicSuggestion = endpointSuggestions.find((s) => s.isPublic);
  const launcherPublicOrigin = activePublicSuggestion
    ? activePublicSuggestion.url.replace(/\/mcp\/?$/, '')
    : undefined;

  const generatedConfig = buildClientConfigSnippet({
    format: clientFormat,
    endpoint: clientEndpoint,
    authMode: clientAuth,
    preset: clientPreset,
    parallelCount,
  });

  const copyConfig = async () => {
    try {
      await navigator.clipboard.writeText(generatedConfig);
      toast('success', tx(`Đã chép cấu hình ${CLIENT_FORMAT_LABELS[clientFormat]}`, `Copied ${CLIENT_FORMAT_LABELS[clientFormat]} config`));
    } catch {
      toast('error', tx('Không thể ghi vào bộ nhớ tạm — hãy bôi đen và chép thủ công', 'Clipboard write failed — copy manually from the preview'));
    }
  };

  const resetEndpoint = () => {
    setClientEndpoint(DEFAULT_MCP_ENDPOINT);
    toast('success', tx(`Đã đặt lại địa chỉ về ${DEFAULT_MCP_ENDPOINT}`, `Endpoint reset to ${DEFAULT_MCP_ENDPOINT}`));
  };

  return (
    <div className="grid gap-6 min-w-0">
      <PageHeader
        title={tx('Cài đặt & Kết nối MCP', 'Settings')}
        subtitle={tx(
          'Gắn tự động 1-chạm vào các ứng dụng AI, quản lý chế độ bảo mật và giới hạn thực thi trên máy chủ.',
          'Manage persistent policy, bounded terminal limits, and multi-agent parallel MCP client configurations.',
        )}
      />

      {/* First-Class 1-Click Auto-Connect Hub directly inside Settings & MCP (Client Browser Sessions) */}
      {typeof window !== 'undefined' ? (
        <OneClickMcpLauncher
          publicUrl={launcherPublicOrigin}
          mcpEndpoint={activePublicSuggestion?.url ?? DEFAULT_MCP_ENDPOINT}
          isPublicTunnel={Boolean(launcherPublicOrigin)}
        />
      ) : null}

      <div className="grid grid-cols-1 gap-6 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.15fr)] items-start min-w-0">
        <div className="grid gap-6 min-w-0">
          <Card
            title={tx('Mã xác thực Dashboard (Bearer Token)', 'Dashboard bearer token')}
            hint={
              <span className="inline-flex items-center gap-1 font-mono text-[11px] text-muted">
                <KeyRound size={11} aria-hidden="true" />
                localStorage
              </span>
            }
            className="border-l-2 border-l-blue"
          >
            <div className="flex flex-wrap gap-2.5 min-w-0">
              <div className="flex-1 min-w-52">
                <Input
                  type="password"
                  name="dashboard-bearer-token"
                  autoComplete="off"
                  spellCheck={false}
                  value={token}
                  onChange={(e) => setTokenValue(e.target.value)}
                  placeholder={tx('Nhập mã Bearer token…', 'Bearer token…')}
                  aria-label="Dashboard bearer token"
                />
              </div>
              <Button
                variant="primary"
                onClick={() => {
                  setToken(token.trim());
                  location.reload();
                }}
              >
                {tx('Lưu & tải lại', 'Save & reload')}
              </Button>
              <Button
                variant="ghost"
                onClick={() => {
                  setToken('');
                  location.reload();
                }}
              >
                {tx('Xoá', 'Clear')}
              </Button>
            </div>
            <p className="mt-3 mb-0 text-xs text-muted leading-relaxed">
              {tx(
                'Truy cập nội bộ trên máy (loopback) không yêu cầu nhập lại mã; mã này bắt buộc khi mở Dashboard qua Tunnel từ xa.',
                'Loopback binds skip auth; the token is required when the dashboard is reached through a tunnel or a non-loopback bind.',
              )}
            </p>
          </Card>

          <Card
            title={tx('Chế độ chính sách (Policy mode)', 'Policy mode')}
            hint={
              <span className="inline-flex items-center gap-1 font-mono text-[11px] text-muted">
                <ShieldCheck size={11} aria-hidden="true" />
                {tx('quản trị · lưu cố định', 'admin · persisted')}
              </span>
            }
            className={cx(
              'border-l-2',
              mode === 'danger' ? 'border-l-danger' : 'border-l-accent',
            )}
          >
            <div className="flex flex-wrap items-end gap-3">
              <Field label={tx('Chính sách thực thi', 'Runtime policy')} className="w-full sm:w-56">
                <Select
                  value={mode}
                  disabled={!policyReady}
                  onChange={(e) => setMode(e.target.value)}
                  aria-label="Policy mode"
                >
                  {observedMode ? (
                    POLICY_MODES.map((m) => (
                      <option key={m} value={m}>
                        {m}
                      </option>
                    ))
                  ) : (
                    <option value="">
                      {status.loading
                        ? tx('Đang tải…', 'Loading…')
                        : tx('Không khả dụng', 'Unavailable')}
                    </option>
                  )}
                </Select>
              </Field>
              <Button
                variant="primary"
                disabled={action.busy || !policyReady}
                busy={action.busy}
                onClick={() =>
                  void action.run('/policy/mode', { mode }).then((ok) => {
                    if (ok) {
                      status.reload();
                      toast('success', tx(`Đã đổi chế độ chính sách → ${mode}`, `Policy mode → ${mode}`));
                    }
                  })
                }
              >
                {tx('Áp dụng', 'Apply')}
              </Button>
            </div>
            {observedMode && !policyReady ? (
              <p role="status" className="mt-2 mb-0 text-xs text-warn">
                {tx(
                  'Làm mới thất bại. Đang hiển thị chế độ chính sách ghi nhận gần nhất.',
                  'Refresh failed. Showing the last known policy.',
                )}
              </p>
            ) : null}
            <ErrorNote message={status.error} />
            <ErrorNote message={action.error} />
          </Card>

          <Card
            title={tx('Giới hạn thực thi Terminal', 'Terminal execution')}
            hint={
              terminal
                ? stale
                  ? tx('cấu hình ghi nhận gần nhất', 'last known runtime configuration')
                  : tx('cấu hình đang áp dụng', 'effective runtime configuration')
                : undefined
            }
            className="border-l-2 border-l-warn"
          >
            {runtime.error ? <ErrorNote message={runtime.error} /> : null}
            {terminal ? (
              <div className="grid gap-4 min-w-0">
                <div className="rounded-[6px] bg-well p-3.5 text-sm grid gap-2">
                  <div className="flex items-center justify-between gap-2 text-xs">
                    <span className="inline-flex items-center gap-1.5 text-muted">
                      <Terminal size={12} aria-hidden="true" />
                      {tx('Cơ chế cô lập (Sandbox)', 'Sandbox engine')}
                    </span>
                    <Code className="font-semibold text-fg">{terminal.sandbox.mode}</Code>
                  </div>
                  <div className="flex items-center justify-between gap-2 text-xs">
                    <span className="text-muted">
                      {tx('Bắt buộc Sandbox ở chế độ danger', 'Required for danger mode')}
                    </span>
                    <Code className="font-semibold text-fg">
                      {terminal.sandbox.requireInDanger
                        ? tx('Có', 'Yes')
                        : tx('Không', 'No')}
                    </Code>
                  </div>
                  <div className="flex items-center justify-between gap-2 text-xs">
                    <span className="text-muted">
                      {tx('Chính sách biến môi trường', 'Environment policy')}
                    </span>
                    <Code className="font-semibold text-fg">{terminal.envPolicy}</Code>
                  </div>
                  {mode === 'danger' &&
                  terminal.sandbox.mode === 'process' &&
                  terminal.sandbox.requireInDanger ? (
                    <p className="m-0 mt-1.5 rounded-[4px] border border-danger-border bg-danger-surface px-2.5 py-2 text-xs text-danger">
                      {tx(
                        'Lệnh shell trong chế độ danger đang bị chặn cho tới khi cấu hình Docker/Podman sandbox.',
                        'Danger-mode shell commands are blocked until a Docker/Podman sandbox is configured. Changing policy mode alone does not disable containment.',
                      )}
                    </p>
                  ) : null}
                </div>

                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <Field label={tx('Thời gian chờ lệnh mặc định (ms)', 'Default command timeout (ms)')}>
                    <Input
                      type="number"
                      name="default-timeout-ms"
                      disabled={stale}
                      min={1000}
                      max={1800000}
                      step={1000}
                      value={timeout}
                      onChange={(event) => setTimeout(event.target.value)}
                      aria-label="Terminal timeout in milliseconds"
                      className="font-mono tabular-nums"
                    />
                  </Field>
                  <Field label={tx('Giới hạn đầu ra tối đa (bytes)', 'Maximum captured output (bytes)')}>
                    <Input
                      type="number"
                      name="max-output-bytes"
                      disabled={stale}
                      min={1024}
                      max={2000000}
                      step={1024}
                      value={outputBytes}
                      onChange={(event) => setOutputBytes(event.target.value)}
                      aria-label="Terminal output limit in bytes"
                      className="font-mono tabular-nums"
                    />
                  </Field>
                </div>

                <div className="flex flex-wrap items-center gap-3">
                  <Button
                    variant="primary"
                    busy={action.busy}
                    disabled={action.busy || stale}
                    onClick={() =>
                      void action
                        .run('/runtime/settings', {
                          defaultTimeoutMs: Number(timeout),
                          maxOutputBytes: Number(outputBytes),
                        })
                        .then((ok) => {
                          if (ok) {
                            runtime.reload();
                            toast('success', tx('Đã lưu giới hạn Terminal', 'Terminal preferences saved'));
                          }
                        })
                    }
                  >
                    {tx('Lưu giới hạn Terminal', 'Save terminal limits')}
                  </Button>
                  <p className="m-0 text-xs text-muted">
                    {tx(
                      'Thiết lập được giữ nguyên sau khi khởi động lại máy.',
                      'Saved preferences survive process restarts.',
                    )}
                  </p>
                </div>

                <p className="m-0 text-xs text-muted leading-relaxed">
                  {tx(
                    'Cơ chế Sandbox được khoá từ lúc khởi động máy chủ để bảo vệ an toàn từ xa. Các quy tắc chặn lệnh phá hoại và nhật ký Audit luôn được kích hoạt.',
                    'The sandbox engine and its containment requirement are configured at server startup, not through this remote-accessible page. To change them, update the trusted host configuration and restart the service. Hard command denies, workspace authorization and audit remain enforced.',
                  )}
                </p>
              </div>
            ) : (
              <p role="status" className="m-0 text-sm text-muted">
                {runtime.loading
                  ? tx('Đang tải cấu hình thực thi…', 'Loading runtime configuration…')
                  : tx('Không tải được cấu hình thực thi', 'Runtime configuration unavailable')}
              </p>
            )}
            <ErrorNote message={action.error} />
          </Card>
        </div>

        <Card
          title={tx('Trình tạo mã cấu hình nâng cao (JSON / CLI / SDK)', 'Quick MCP Client Config')}
          hint={
            <span className="inline-flex items-center gap-1.5 rounded-[4px] border border-accent-border bg-accent-surface px-2 py-0.5 font-mono text-[11px] text-accent">
              <Cpu size={11} aria-hidden="true" />
              {tx('dành cho kỹ sư', 'multi-agent hub')}
            </span>
          }
          className="border-l-2 border-l-accent min-w-0"
          actions={
            <div className="flex flex-wrap items-center gap-1.5">
              {typeof window !== 'undefined' ? (
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => setShowAdvancedSnippets((v) => !v)}
                >
                  {showAdvancedSnippets ? (
                    <>
                      <ChevronUp size={13} aria-hidden="true" />
                      <span>{tx('Thu gọn', 'Collapse')}</span>
                    </>
                  ) : (
                    <>
                      <ChevronDown size={13} aria-hidden="true" />
                      <span>{tx('Mở trình tạo mã', 'Expand generator')}</span>
                    </>
                  )}
                </Button>
              ) : null}
              {showAdvancedSnippets ? (
                <>
                  <Button size="sm" variant="subtle" onClick={resetEndpoint}>
                    <RotateCcw size={12} aria-hidden="true" /> {tx('Đặt lại URL', 'Reset endpoint')}
                  </Button>
                  <Button size="sm" variant="primary" onClick={() => void copyConfig()}>
                    <Copy size={12} aria-hidden="true" /> {tx('Chép cấu hình', 'Copy config')}
                  </Button>
                </>
              ) : null}
            </div>
          }
        >
          {!showAdvancedSnippets ? (
            <div className="flex flex-wrap items-center justify-between gap-3 text-xs text-secondary">
              <div className="flex items-center gap-2 min-w-0">
                <Zap size={14} className="shrink-0 text-accent" aria-hidden="true" />
                <span>
                  {tx(
                    'Bạn đã có thể gắn tự động 1-chạm ở khung phía trên mà không cần sửa file tay. Bấm "Mở trình tạo mã" nếu cần lấy đoạn mã JSON, TOML, Node.js SDK hoặc cURL thủ công.',
                    'Use the 1-Click Auto-Connect hub above for instant setup, or expand this generator for custom JSON, TOML, Parallel SDK, and cURL snippets.',
                  )}
                </span>
              </div>
              <Button size="sm" variant="subtle" onClick={() => setShowAdvancedSnippets(true)}>
                {tx('Mở trình tạo mã thủ công', 'Open snippet generator')}
              </Button>
            </div>
          ) : (
            <div className="grid gap-4 min-w-0">
              <div
                className="grid grid-cols-2 gap-1.5 sm:grid-cols-3"
                role="group"
                aria-label="MCP client format tabs"
              >
                {CLIENT_FORMAT_ORDER.map((key) => {
                  const selected = clientFormat === key;
                  return (
                    <button
                      key={key}
                      type="button"
                      onClick={() => setClientFormat(key)}
                      className={cx(
                        'rounded-[4px] border px-2.5 py-1.5 text-left font-mono text-[11px] transition-colors truncate cursor-pointer',
                        selected
                          ? 'border-accent-border bg-accent-deep text-accent font-semibold'
                          : 'border-border bg-well text-secondary hover:border-border-strong hover:bg-raised hover:text-fg',
                      )}
                    >
                      {CLIENT_FORMAT_SHORT_LABELS[key]}
                    </button>
                  );
                })}
              </div>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                <Field label={tx('Định dạng ứng dụng', 'Client format')}>
                  <Select
                    value={clientFormat}
                    onChange={(e) => setClientFormat(e.target.value as ClientConfigFormat)}
                    aria-label="MCP client format"
                  >
                    {CLIENT_FORMAT_ORDER.map((key) => (
                      <option key={key} value={key}>
                        {CLIENT_FORMAT_LABELS[key]}
                      </option>
                    ))}
                  </Select>
                </Field>
                <Field label={tx('Phương thức xác thực', 'Auth mode')}>
                  <Select
                    value={clientAuth}
                    onChange={(e) => setClientAuth(e.target.value as ClientAuthMode)}
                    aria-label="MCP auth mode"
                  >
                    {(Object.keys(CLIENT_AUTH_LABELS) as ClientAuthMode[]).map((key) => (
                      <option key={key} value={key}>
                        {CLIENT_AUTH_LABELS[key]}
                      </option>
                    ))}
                  </Select>
                </Field>
                <Field label={tx('Bộ công cụ (Preset)', 'Tools preset')}>
                  <Select
                    value={clientPreset}
                    onChange={(e) => setClientPreset(e.target.value as ClientToolsPreset)}
                    aria-label="MCP tools preset"
                  >
                    {CLIENT_TOOLS_PRESETS.map((preset) => (
                      <option key={preset} value={preset}>
                        {preset}
                      </option>
                    ))}
                  </Select>
                </Field>
              </div>

              <div
                className={cx(
                  'rounded-[6px] px-3.5 py-2.5 text-xs border-l-2',
                  clientPreset === 'unrestricted' || clientPreset === 'full'
                    ? 'bg-accent-surface border-l-accent text-secondary'
                    : 'bg-well border-l-blue text-muted',
                )}
              >
                <span className="font-mono font-semibold text-fg">{clientPreset}</span>
                {' — '}
                {locale === 'vi'
                  ? CLIENT_PRESET_DESCRIPTIONS[clientPreset].vi
                  : CLIENT_PRESET_DESCRIPTIONS[clientPreset].en}
              </div>

              {clientFormat === 'parallel-sdk' ? (
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-[6px] bg-well px-3.5 py-2.5">
                  <span className="text-xs text-secondary">
                    {tx('Số lượng tác tử chạy song song', 'Concurrent agent swarm size')} (<Code>Promise.all</Code>):
                  </span>
                  <div className="flex items-center gap-1.5">
                    {[2, 4, 8].map((n) => (
                      <button
                        key={n}
                        type="button"
                        onClick={() => setParallelCount(n)}
                        className={cx(
                          'rounded-[4px] border px-2.5 py-1 font-mono text-[11px] tabular-nums transition-colors cursor-pointer',
                          parallelCount === n
                            ? 'border-accent-border bg-accent-deep text-accent font-semibold'
                            : 'border-border bg-panel text-secondary hover:border-border-strong hover:text-fg',
                        )}
                      >
                        {n} brains
                      </button>
                    ))}
                  </div>
                </div>
              ) : null}

              <Field label={tx('Địa chỉ Endpoint MCP', 'Endpoint URL')}>
                <Input
                  type="url"
                  name="mcp-endpoint-url"
                  autoComplete="off"
                  spellCheck={false}
                  value={clientEndpoint}
                  onChange={(e) => setClientEndpoint(e.target.value)}
                  placeholder="http://127.0.0.1:7410/mcp…"
                  aria-label="MCP endpoint URL"
                  className="font-mono text-xs"
                />
              </Field>

              {endpointSuggestions.length > 0 ? (
                <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted">
                  <span>{tx('Cổng đang hoạt động:', 'Detected endpoints:')}</span>
                  {endpointSuggestions.map((item) => (
                    <button
                      key={item.url}
                      type="button"
                      onClick={() => setClientEndpoint(item.url)}
                      className={cx(
                        'rounded-[4px] border px-2 py-0.5 font-mono text-[11px] transition-colors break-all cursor-pointer',
                        clientEndpoint === item.url
                          ? 'border-accent-border bg-accent-deep text-accent'
                          : 'border-border bg-well text-fg hover:border-border-strong hover:bg-raised',
                      )}
                    >
                      {item.label}
                    </button>
                  ))}
                </div>
              ) : null}

              <pre className="m-0 overflow-x-auto rounded-[6px] border border-border/70 bg-well p-3.5 font-mono text-xs text-fg leading-relaxed">
                {generatedConfig}
              </pre>

              <p className="m-0 text-xs text-muted leading-relaxed">
                {tx(
                  'Khoá bí mật không bao giờ bị chèn lộ trong đoạn mã mẫu — hãy thay thế ',
                  'Secrets are never embedded in generated snippets — replace placeholders like ',
                )}
                <Code className="whitespace-nowrap break-normal">&lt;YOUR_MCP_TOKEN&gt;</Code>
                {tx(' hoặc ', ' or ')}
                <Code className="whitespace-nowrap break-normal">&lt;YOUR_API_KEY&gt;</Code>
                {tx(' trong ứng dụng của bạn.', ' in your client.')}
              </p>
            </div>
          )}
        </Card>
      </div>
    </div>
  );
}
