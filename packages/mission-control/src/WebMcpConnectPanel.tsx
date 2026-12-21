import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type JSX,
} from 'react';
import {
  Check,
  Copy,
  Eye,
  EyeOff,
  Globe,
  KeyRound,
  LockOpen,
  RefreshCw,
  ShieldCheck,
  Terminal,
} from 'lucide-react';
import { api } from './api';
import { Banner, Button, Code, ErrorNote, cx, useToast } from './ui';

export interface WebMcpConnectInfo {
  targetLabel: string;
  port: number;
  authMode: 'none' | 'token' | 'api-key' | 'oauth';
  allowPublicNoAuth?: boolean;
  baseUrl: string;
  isPublicTunnel: boolean;
  tunnelProvider?: string;
  mcpEndpoint: string;
  builtinOAuth?: {
    clientId: string;
    clientSecret: string;
    authorizationUrl: string;
    tokenUrl: string;
    registrationUrl: string;
    discoveryUrl: string;
    scopes: string;
    approvalPin: string;
    pkceSupported: boolean;
    basicAuthSupported: boolean;
  };
  secretPathMcpUrl?: string;
  rawPublicNoAuthUrl?: string;
}

export interface WebMcpConnectPanelProps {
  /** Either a Fleet instance ID (fetches `/fleet/${encodeURIComponent(fleetId)}/web-connect`) or omit for root MCP (`/web-connect`). */
  fleetId?: string;
  /** Optional public tunnel URL override if parent already knows it (passed as `?publicUrl=...` query param so backend formats URLs with the live tunnel domain!). */
  publicUrl?: string;
  /** Optional desktop JSON fallback snippet for IDE clients. */
  desktopSnippet?: string;
  /** Optional callback to open Public Tunnel modal directly when `isPublicTunnel === false`. */
  onRequestStartTunnel?: () => void;
  /** Optional preloaded payload for SSR / tests or instant hydration before background refresh. */
  initialInfo?: WebMcpConnectInfo;
  /** Optional initial active tab override (`oauth` by default when `builtinOAuth` is present). */
  defaultTab?: 'oauth' | 'noauth' | 'desktop';
}

export interface PublicNoAuthConsentCardProps {
  checked: boolean;
  onChange: (checked: boolean) => void;
  trustedHostEnabled: boolean;
}

type ConnectTabId = 'oauth' | 'noauth' | 'desktop';

function resolveDefaultTab(
  data: WebMcpConnectInfo | null | undefined,
  preferred?: ConnectTabId,
): ConnectTabId {
  if (preferred) return preferred;
  if (!data) return 'oauth';
  if (data.builtinOAuth) return 'oauth';
  if (data.secretPathMcpUrl || data.rawPublicNoAuthUrl) return 'noauth';
  return 'desktop';
}

function normalizeServerKey(label: string): string {
  const normalized = label
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return normalized.length > 0 ? normalized : 'folderforge';
}

function buildFallbackDesktopSnippet(info: WebMcpConnectInfo): string {
  const serverKey = normalizeServerKey(info.targetLabel);
  const endpointUrl = info.secretPathMcpUrl ?? info.mcpEndpoint;

  const entry: Record<string, unknown> = {
    type: 'http',
    url: endpointUrl,
  };

  if (!info.secretPathMcpUrl) {
    if (info.authMode === 'token') {
      entry.headers = {
        Authorization: 'Bearer <YOUR_FOLDERFORGE_BEARER_TOKEN>',
      };
    } else if (info.authMode === 'api-key') {
      entry.headers = {
        'X-API-Key': '<YOUR_FOLDERFORGE_API_KEY>',
      };
    } else if (info.authMode === 'oauth') {
      entry.headers = {
        Authorization: 'Bearer <OAUTH_ACCESS_TOKEN_OR_AUTO_DISCOVERY>',
      };
    }
  }

  return JSON.stringify(
    {
      mcpServers: {
        [serverKey]: entry,
      },
    },
    null,
    2,
  );
}

function formatAuthModeBadge(authMode: WebMcpConnectInfo['authMode']): string {
  switch (authMode) {
    case 'oauth':
      return 'AUTH: OAUTH 2.0';
    case 'token':
      return 'AUTH: BEARER TOKEN';
    case 'api-key':
      return 'AUTH: API KEY';
    case 'none':
      return 'AUTH: NO AUTH';
  }
}

interface CopyFieldRowProps {
  stepNumber: string;
  viLabel: string;
  enLabel: string;
  value: string;
  displayValue?: string;
  copyId: string;
  copiedKey: string | null;
  onCopy: (key: string, value: string, label: string) => void;
  secretToggle?: {
    revealed: boolean;
    onToggle: () => void;
  };
}

function CopyFieldRow(props: CopyFieldRowProps): JSX.Element {
  const isCopied = props.copiedKey === props.copyId;
  const shownText = props.displayValue ?? props.value;

  return (
    <div className="min-w-0 rounded-xl border border-border bg-well p-3 transition-colors hover:border-border-strong">
      <div className="flex flex-col gap-2.5 sm:flex-row sm:items-center sm:justify-between">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="inline-flex items-center rounded border border-border-soft bg-panel px-1.5 py-0.5 font-mono text-[10px] font-semibold text-muted">
              {props.stepNumber}
            </span>
            <span className="font-sans text-xs font-semibold text-fg">
              {props.viLabel}
            </span>
            <span className="font-sans text-[11px] text-muted">
              / {props.enLabel}
            </span>
          </div>
          <div className="mt-1.5 min-w-0 rounded-lg border border-border-soft bg-bg px-2.5 py-1.5">
            <Code className="block select-all break-all text-xs text-fg">
              {shownText}
            </Code>
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-1.5 self-end sm:self-center">
          {props.secretToggle ? (
            <Button
              variant="ghost"
              size="sm"
              onClick={props.secretToggle.onToggle}
            >
              {props.secretToggle.revealed ? (
                <EyeOff size={13} aria-hidden />
              ) : (
                <Eye size={13} aria-hidden />
              )}
              <span>{props.secretToggle.revealed ? 'Hide' : 'Show'}</span>
            </Button>
          ) : null}

          <Button
            variant={isCopied ? 'primary' : 'subtle'}
            size="sm"
            onClick={() =>
              props.onCopy(
                props.copyId,
                props.value,
                `${props.viLabel} (${props.enLabel})`,
              )
            }
          >
            {isCopied ? (
              <Check size={13} className="text-success" aria-hidden />
            ) : (
              <Copy size={13} aria-hidden />
            )}
            <span>{isCopied ? 'Đã chép' : 'Copy'}</span>
          </Button>
        </div>
      </div>
    </div>
  );
}

export function WebMcpConnectPanel(props: WebMcpConnectPanelProps): JSX.Element {
  const toast = useToast();
  const baseDomId = useId();

  const [info, setInfo] = useState<WebMcpConnectInfo | null>(
    () => props.initialInfo ?? null,
  );
  const [loading, setLoading] = useState<boolean>(() => !props.initialInfo);
  const [error, setError] = useState<string | null>(null);
  const [activeTab, setActiveTab] = useState<ConnectTabId>(() =>
    resolveDefaultTab(props.initialInfo, props.defaultTab),
  );
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [showClientSecret, setShowClientSecret] = useState<boolean>(false);

  const endpoint = useMemo(() => {
    const trimmedFleetId = props.fleetId?.trim();
    const basePath =
      trimmedFleetId && trimmedFleetId.length > 0
        ? `/fleet/${encodeURIComponent(trimmedFleetId)}/web-connect`
        : '/web-connect';
    const trimmedPublicUrl = props.publicUrl?.trim();
    if (trimmedPublicUrl && trimmedPublicUrl.length > 0) {
      return `${basePath}?publicUrl=${encodeURIComponent(trimmedPublicUrl)}`;
    }
    return basePath;
  }, [props.fleetId, props.publicUrl]);

  const userPickedTabRef = useRef<boolean>(Boolean(props.defaultTab));
  const initialSeededEndpointRef = useRef<string | null>(
    props.initialInfo ? endpoint : null,
  );
  const requestSeqRef = useRef<number>(0);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    if (!props.defaultTab) {
      userPickedTabRef.current = false;
    }
    setShowClientSecret(false);
  }, [props.fleetId, props.defaultTab]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const fetchConnectInfo = useCallback(async () => {
    const seq = ++requestSeqRef.current;
    setLoading(true);
    setError(null);

    try {
      const result = await api<WebMcpConnectInfo>(endpoint, { sensitive: true });
      if (seq !== requestSeqRef.current) return;

      setInfo(result);
      if (!userPickedTabRef.current) {
        setActiveTab(resolveDefaultTab(result));
      }
    } catch (err: unknown) {
      if (seq !== requestSeqRef.current) return;
      const msg =
        err instanceof Error && err.message.trim().length > 0
          ? err.message
          : 'Không thể tải thông tin kết nối Web MCP. Vui lòng kiểm tra trạng thái máy chủ.';
      setError(msg);
    } finally {
      if (seq === requestSeqRef.current) {
        setLoading(false);
      }
    }
  }, [endpoint]);

  useEffect(() => {
    if (initialSeededEndpointRef.current === endpoint) {
      return;
    }
    initialSeededEndpointRef.current = null;
    void fetchConnectInfo();
  }, [endpoint, fetchConnectInfo]);

  const handleCopy = useCallback(
    (key: string, value: string, label: string) => {
      const markCopied = () => {
        setCopiedKey(key);
        if (copyTimerRef.current !== null) {
          clearTimeout(copyTimerRef.current);
        }
        copyTimerRef.current = setTimeout(() => {
          setCopiedKey((current) => (current === key ? null : current));
        }, 2000);
        toast('success', `Đã sao chép ${label}`);
      };

      if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
        navigator.clipboard.writeText(value).then(markCopied, () => {
          toast('error', `Không thể sao chép ${label} vào bộ nhớ tạm.`);
        });
        return;
      }

      try {
        if (typeof document !== 'undefined') {
          const el = document.createElement('textarea');
          el.value = value;
          el.setAttribute('readonly', 'true');
          el.className = 'sr-only';
          document.body.appendChild(el);
          el.select();
          const copied = document.execCommand('copy');
          document.body.removeChild(el);
          if (copied) {
            markCopied();
            return;
          }
        }
        toast('error', `Trình duyệt không hỗ trợ sao chép tự động ${label}.`);
      } catch {
        toast('error', `Không thể sao chép ${label} vào bộ nhớ tạm.`);
      }
    },
    [toast],
  );

  const selectTab = (tab: ConnectTabId) => {
    userPickedTabRef.current = true;
    setActiveTab(tab);
  };

  const resolvedDesktopSnippet = useMemo(() => {
    if (props.desktopSnippet && props.desktopSnippet.trim().length > 0) {
      return props.desktopSnippet;
    }
    if (!info) return '';
    return buildFallbackDesktopSnippet(info);
  }, [info, props.desktopSnippet]);

  /* ---------- Loading State ---------- */
  if (loading && !info) {
    return (
      <section
        role="status"
        aria-busy="true"
        aria-live="polite"
        className="min-w-0 rounded-2xl border border-border bg-panel p-4 font-sans text-fg"
      >
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border-soft pb-3">
          <div className="flex items-center gap-2.5">
            <div className="h-8 w-8 rounded-lg border border-border bg-raised animate-pulse" />
            <div className="grid gap-1.5">
              <div className="h-3.5 w-44 rounded bg-raised animate-pulse" />
              <div className="h-2.5 w-56 rounded bg-well animate-pulse" />
            </div>
          </div>
          <span className="font-mono text-[11px] text-muted">
            ĐANG ĐỒNG BỘ WEB MCP...
          </span>
        </div>

        <div className="mt-3 grid grid-cols-1 gap-1.5 rounded-xl border border-border-soft bg-well p-1.5 lg:grid-cols-3">
          <div className="h-9 rounded-lg bg-raised animate-pulse" />
          <div className="h-9 rounded-lg bg-panel-2 animate-pulse" />
          <div className="h-9 rounded-lg bg-panel-2 animate-pulse" />
        </div>

        <div className="mt-3 grid gap-2.5">
          <div className="h-16 rounded-xl border border-border-soft bg-well animate-pulse" />
          <div className="h-16 rounded-xl border border-border-soft bg-well animate-pulse" />
          <div className="h-16 rounded-xl border border-border-soft bg-well animate-pulse" />
        </div>
      </section>
    );
  }

  /* ---------- Error State (without cached data) ---------- */
  if (error && !info) {
    return (
      <section className="min-w-0 rounded-2xl border border-danger-border bg-panel p-4 font-sans text-fg">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="min-w-0">
            <h3 className="m-0 font-display text-sm font-semibold text-fg">
              Không tải được cấu hình Web AI &amp; MCP
            </h3>
            <p className="m-0 mt-0.5 text-xs text-secondary">
              Điểm cuối truy vấn: <Code>{endpoint}</Code>
            </p>
          </div>
          <Button
            variant="primary"
            size="sm"
            busy={loading}
            onClick={() => void fetchConnectInfo()}
          >
            <RefreshCw size={13} aria-hidden />
            <span>Thử tải lại</span>
          </Button>
        </div>
        <ErrorNote message={error} />
      </section>
    );
  }

  if (!info) {
    return (
      <section className="min-w-0 rounded-2xl border border-border bg-panel p-4 font-sans text-fg">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <span className="text-xs text-secondary">
            Chưa nhận được cấu hình kết nối Web MCP.
          </span>
          <Button
            variant="subtle"
            size="sm"
            busy={loading}
            onClick={() => void fetchConnectInfo()}
          >
            <RefreshCw size={13} aria-hidden />
            <span>Tải lại</span>
          </Button>
        </div>
      </section>
    );
  }

  const builtinOAuth = info.builtinOAuth;

  const tabs: ReadonlyArray<{
    id: ConnectTabId;
    label: string;
    badge?: string;
    Icon: typeof ShieldCheck;
  }> = [
    {
      id: 'oauth',
      label: 'OAuth 2.0 (1-Click Web AI)',
      ...(builtinOAuth ? { badge: 'READY' } : {}),
      Icon: ShieldCheck,
    },
    {
      id: 'noauth',
      label: 'Chế độ "Không" (Non-Auth URL)',
      ...(info.secretPathMcpUrl
        ? { badge: 'SECRET PATH' }
        : info.rawPublicNoAuthUrl
          ? { badge: 'RAW OPEN' }
          : {}),
      Icon: LockOpen,
    },
    {
      id: 'desktop',
      label: 'IDE / Desktop JSON',
      Icon: Terminal,
    },
  ];

  return (
    <section className="grid min-w-0 gap-3.5 rounded-2xl border border-border bg-panel p-3.5 font-sans text-fg sm:p-4">
      {/* Top Telemetry Bar */}
      <header className="flex flex-col gap-2.5 border-b border-border-soft pb-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="m-0 font-display text-sm font-semibold tracking-tight text-fg sm:text-base">
              {info.targetLabel}
            </h3>
            <span className="inline-flex items-center rounded-md border border-border bg-well px-2 py-0.5 font-mono text-[11px] text-secondary">
              :{info.port}
            </span>
            <span className="inline-flex items-center rounded-md border border-border bg-raised px-2 py-0.5 font-mono text-[10px] font-semibold tracking-wide text-blue">
              {formatAuthModeBadge(info.authMode)}
            </span>
            {info.isPublicTunnel ? (
              <span className="inline-flex items-center gap-1 rounded-md border border-accent-border bg-accent-surface px-2 py-0.5 font-mono text-[10px] font-semibold text-accent-bright">
                <Globe size={11} aria-hidden />
                <span>
                  PUBLIC HTTPS
                  {info.tunnelProvider
                    ? ` · ${info.tunnelProvider.toUpperCase()}`
                    : ''}
                </span>
              </span>
            ) : (
              <span className="inline-flex items-center gap-1 rounded-md border border-warn-border bg-warn-surface px-2 py-0.5 font-mono text-[10px] font-semibold text-warn">
                <Globe size={11} aria-hidden />
                <span>LOCAL 127.0.0.1</span>
              </span>
            )}
          </div>
          <div className="mt-1 flex flex-wrap items-center gap-1.5 text-xs text-muted">
            <span>Origin:</span>
            <Code className="text-[11px] text-secondary">{info.baseUrl}</Code>
            {info.allowPublicNoAuth ? (
              <span className="inline-flex items-center rounded border border-warn-border bg-warn-surface px-1.5 py-0.5 font-mono text-[10px] text-warn">
                PUBLIC NO-AUTH UNLOCKED
              </span>
            ) : null}
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-2 self-end sm:self-center">
          <Button
            variant="ghost"
            size="sm"
            busy={loading}
            onClick={() => void fetchConnectInfo()}
          >
            <RefreshCw size={13} aria-hidden />
            <span>Làm mới</span>
          </Button>
        </div>
      </header>

      {error ? <ErrorNote message={error} /> : null}

      {/* Public Tunnel Warning Banner when isPublicTunnel === false */}
      {!info.isPublicTunnel ? (
        <Banner tone="warn">
          <div className="flex flex-col gap-2.5 sm:flex-row sm:items-center sm:justify-between">
            <div className="min-w-0 leading-relaxed">
              <div className="font-display text-xs font-semibold text-warn sm:text-[13px]">
                Cần bật HTTPS Public Tunnel cho Web AI (ChatGPT, Gemini, Claude
                Web)
              </div>
              <p className="m-0 mt-1 text-xs text-secondary">
                Các nền tảng Web AI trên đám mây yêu cầu địa chỉ{' '}
                <strong className="text-fg">HTTPS Public Tunnel URL</strong> và
                không thể truy cập vào địa chỉ nội bộ{' '}
                <Code className="text-warn">127.0.0.1</Code> (hiện tại:{' '}
                <Code className="text-warn">{info.baseUrl}</Code>).
              </p>
            </div>
            {props.onRequestStartTunnel ? (
              <div className="shrink-0">
                <Button
                  variant="primary"
                  size="sm"
                  onClick={props.onRequestStartTunnel}
                >
                  <Globe size={13} aria-hidden />
                  <span>Start Free Public Tunnel</span>
                </Button>
              </div>
            ) : null}
          </div>
        </Banner>
      ) : null}

      {/* 3 Segmented Tactical Tabs */}
      <div
        role="tablist"
        aria-label="Phương thức kết nối MCP"
        className="grid min-w-0 grid-cols-1 gap-1.5 rounded-xl border border-border bg-well p-1.5 lg:grid-cols-3"
      >
        {tabs.map((tab) => {
          const isSelected = activeTab === tab.id;
          const IconComponent = tab.Icon;
          return (
            <button
              key={tab.id}
              id={`${baseDomId}-tab-${tab.id}`}
              role="tab"
              type="button"
              aria-selected={isSelected}
              aria-controls={`${baseDomId}-panel-${tab.id}`}
              onClick={() => selectTab(tab.id)}
              className={cx(
                'flex min-w-0 items-center justify-between gap-2 rounded-lg border px-3 py-2 text-left transition-colors cursor-pointer',
                'focus-visible:outline-none focus-visible:border-accent-border',
                isSelected
                  ? 'border-accent-border bg-accent-surface text-accent-bright'
                  : 'border-border-soft bg-panel text-secondary hover:border-border-strong hover:bg-raised hover:text-fg',
              )}
            >
              <span className="flex min-w-0 items-center gap-2">
                <IconComponent
                  size={14}
                  className={cx(
                    'shrink-0',
                    isSelected ? 'text-accent' : 'text-muted',
                  )}
                  aria-hidden
                />
                <span className="truncate font-display text-xs font-semibold">
                  {tab.label}
                </span>
              </span>
              {tab.badge ? (
                <span
                  className={cx(
                    'shrink-0 rounded px-1.5 py-0.5 font-mono text-[10px] font-semibold',
                    isSelected
                      ? 'bg-accent-deep text-accent-bright'
                      : 'bg-subtle text-muted',
                  )}
                >
                  {tab.badge}
                </span>
              ) : null}
            </button>
          );
        })}
      </div>

      {/* TAB 1: OAuth 2.0 (1-Click Web AI) */}
      {activeTab === 'oauth' ? (
        <div
          id={`${baseDomId}-panel-oauth`}
          role="tabpanel"
          aria-labelledby={`${baseDomId}-tab-oauth`}
          className="grid min-w-0 gap-3"
        >
          {builtinOAuth ? (
            <>
              {/* Compact Status Header */}
              <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1.5 rounded-xl border border-accent-border bg-accent-surface px-3 py-2 font-mono text-[11px]">
                <span className="inline-flex items-center gap-1.5 font-semibold text-accent-bright">
                  <ShieldCheck size={14} className="text-accent" aria-hidden />
                  <span>BUILT-IN OAUTH 2.0 READY</span>
                </span>
                <span className="text-muted" aria-hidden>
                  ·
                </span>
                <span className="text-success">
                  {builtinOAuth.pkceSupported
                    ? 'PKCE (RFC 7636) ✓'
                    : 'PKCE OPTIONAL'}
                </span>
                <span className="text-muted" aria-hidden>
                  ·
                </span>
                <span className="text-success">
                  {builtinOAuth.basicAuthSupported
                    ? 'HTTP BASIC AUTH ✓'
                    : 'CLIENT SECRET POST ✓'}
                </span>
                <span className="text-muted" aria-hidden>
                  ·
                </span>
                <span className="text-accent">ZERO EXTERNAL IDP</span>
              </div>

              <div className="rounded-xl border border-border-soft bg-panel-2 px-3 py-2 text-xs text-secondary">
                Bảng sao chép <strong className="text-fg">1-đối-1</strong> khớp
                từng dòng của biểu mẫu{' '}
                <strong className="text-fg">
                  &ldquo;Thêm máy chủ MCP&rdquo; (Add MCP Server)
                </strong>{' '}
                trên Web AI để dán nhanh trong 10 giây:
              </div>

              {/* 1-to-1 Copy Grid */}
              <div className="grid min-w-0 gap-2">
                {/* 1. Server URL */}
                <CopyFieldRow
                  stepNumber="01"
                  viLabel="URL máy chủ MCP"
                  enLabel="Server URL"
                  value={info.mcpEndpoint}
                  copyId="oauth-server-url"
                  copiedKey={copiedKey}
                  onCopy={handleCopy}
                />

                {/* 2. Client ID */}
                <CopyFieldRow
                  stepNumber="02"
                  viLabel="ID ứng dụng"
                  enLabel="Client ID"
                  value={builtinOAuth.clientId}
                  copyId="oauth-client-id"
                  copiedKey={copiedKey}
                  onCopy={handleCopy}
                />

                {/* 3. Client Secret (masked by default + Show/Hide + Copy) */}
                <CopyFieldRow
                  stepNumber="03"
                  viLabel="Mật khẩu ứng dụng"
                  enLabel="Client Secret"
                  value={builtinOAuth.clientSecret}
                  displayValue={
                    showClientSecret
                      ? builtinOAuth.clientSecret
                      : '••••••••••••'
                  }
                  copyId="oauth-client-secret"
                  copiedKey={copiedKey}
                  onCopy={handleCopy}
                  secretToggle={{
                    revealed: showClientSecret,
                    onToggle: () => setShowClientSecret((prev) => !prev),
                  }}
                />

                {/* 4. Authorization URL */}
                <CopyFieldRow
                  stepNumber="04"
                  viLabel="URL Uỷ quyền"
                  enLabel="Authorization URL"
                  value={builtinOAuth.authorizationUrl}
                  copyId="oauth-auth-url"
                  copiedKey={copiedKey}
                  onCopy={handleCopy}
                />

                {/* 5. Auth URL Params (Leave blank badge) */}
                <div className="min-w-0 rounded-xl border border-border bg-well p-3">
                  <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="inline-flex items-center rounded border border-border-soft bg-panel px-1.5 py-0.5 font-mono text-[10px] font-semibold text-muted">
                        05
                      </span>
                      <span className="font-sans text-xs font-semibold text-fg">
                        Tham số URL uỷ quyền
                      </span>
                      <span className="font-sans text-[11px] text-muted">
                        / Auth URL Params
                      </span>
                    </div>
                    <span className="inline-flex w-fit items-center gap-1.5 rounded-lg border border-info-border bg-info-surface px-2.5 py-1 font-mono text-xs font-semibold text-blue">
                      <Check size={12} aria-hidden />
                      <span>Để trống (Leave blank — không cần điền)</span>
                    </span>
                  </div>
                </div>

                {/* 6. Token URL */}
                <CopyFieldRow
                  stepNumber="06"
                  viLabel="URL mã thông báo"
                  enLabel="Token URL"
                  value={builtinOAuth.tokenUrl}
                  copyId="oauth-token-url"
                  copiedKey={copiedKey}
                  onCopy={handleCopy}
                />

                {/* 7. Scopes */}
                <CopyFieldRow
                  stepNumber="07"
                  viLabel="Phạm vi"
                  enLabel="Scopes"
                  value={builtinOAuth.scopes}
                  copyId="oauth-scopes"
                  copiedKey={copiedKey}
                  onCopy={handleCopy}
                />

                {/* 8. PKCE & HTTP Basic Auth Compatibility Note */}
                <div className="min-w-0 rounded-xl border border-accent-border bg-accent-surface p-3">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="inline-flex items-center rounded border border-accent-border bg-accent-deep px-1.5 py-0.5 font-mono text-[10px] font-semibold text-accent-bright">
                      08
                    </span>
                    <span className="font-sans text-xs font-semibold text-fg">
                      Tùy chọn PKCE &amp; HTTP Basic Auth
                    </span>
                  </div>
                  <p className="m-0 mt-1.5 text-xs leading-relaxed text-secondary">
                    <strong className="text-accent-bright">
                      Bật hay tắt 2 ô PKCE / HTTP Basic Auth đều tương thích tự
                      động!
                    </strong>{' '}
                    Máy chủ OAuth 2.0 nội bộ của FolderForge tự động đàm phán cả
                    PKCE <Code className="text-accent">S256</Code>,{' '}
                    <Code className="text-accent">client_secret_basic</Code> và{' '}
                    <Code className="text-accent">client_secret_post</Code>.
                  </p>
                </div>

                {/* 9. Auto-Discovery / DCR Clients (Claude Web / ChatGPT Connectors) */}
                <div className="min-w-0 rounded-xl border border-border-strong bg-panel-2 p-3.5">
                  <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="inline-flex items-center rounded border border-border bg-well px-1.5 py-0.5 font-mono text-[10px] font-semibold text-muted">
                          09
                        </span>
                        <KeyRound
                          size={14}
                          className="shrink-0 text-accent"
                          aria-hidden
                        />
                        <span className="font-display text-xs font-semibold text-fg">
                          Auto-Discovery / DCR Clients (Claude Web / ChatGPT
                          Connectors)
                        </span>
                      </div>
                      <p className="m-0 mt-1 text-xs leading-relaxed text-secondary">
                        Dành cho các ứng dụng tự động đăng ký động mà không cần
                        điền Client ID / Secret thủ công — chỉ cần dán{' '}
                        <strong className="text-fg">Server URL</strong> và nhập{' '}
                        <strong className="text-fg">Approval PIN</strong> khi
                        màn hình phê duyệt xuất hiện:
                      </p>
                    </div>

                    <div className="flex shrink-0 flex-wrap items-center gap-2">
                      <div className="inline-flex items-center gap-2 rounded-xl border border-accent-border bg-accent-deep px-3 py-1.5">
                        <span className="font-mono text-[10px] uppercase tracking-wider text-secondary">
                          Approval PIN
                        </span>
                        <span className="select-all font-mono text-sm font-bold tracking-widest text-accent-bright">
                          {builtinOAuth.approvalPin}
                        </span>
                      </div>
                      <Button
                        variant={
                          copiedKey === 'oauth-approval-pin'
                            ? 'primary'
                            : 'subtle'
                        }
                        size="sm"
                        onClick={() =>
                          handleCopy(
                            'oauth-approval-pin',
                            builtinOAuth.approvalPin,
                            'Approval PIN',
                          )
                        }
                      >
                        {copiedKey === 'oauth-approval-pin' ? (
                          <Check
                            size={13}
                            className="text-success"
                            aria-hidden
                          />
                        ) : (
                          <Copy size={13} aria-hidden />
                        )}
                        <span>Copy PIN</span>
                      </Button>
                    </div>
                  </div>

                  <div className="mt-3 grid min-w-0 grid-cols-1 gap-2 border-t border-border-soft pt-2.5 md:grid-cols-2">
                    <div className="flex min-w-0 items-center justify-between gap-2 rounded-lg border border-border-soft bg-well px-2.5 py-1.5">
                      <div className="min-w-0">
                        <div className="font-mono text-[10px] text-muted">
                          Discovery Metadata (.well-known)
                        </div>
                        <Code className="block truncate text-[11px] text-secondary">
                          {builtinOAuth.discoveryUrl}
                        </Code>
                      </div>
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={() =>
                          handleCopy(
                            'oauth-discovery-url',
                            builtinOAuth.discoveryUrl,
                            'Discovery URL',
                          )
                        }
                      >
                        {copiedKey === 'oauth-discovery-url' ? (
                          <Check
                            size={12}
                            className="text-success"
                            aria-hidden
                          />
                        ) : (
                          <Copy size={12} aria-hidden />
                        )}
                        <span>Copy</span>
                      </Button>
                    </div>

                    <div className="flex min-w-0 items-center justify-between gap-2 rounded-lg border border-border-soft bg-well px-2.5 py-1.5">
                      <div className="min-w-0">
                        <div className="font-mono text-[10px] text-muted">
                          Dynamic Client Registration (RFC 7591)
                        </div>
                        <Code className="block truncate text-[11px] text-secondary">
                          {builtinOAuth.registrationUrl}
                        </Code>
                      </div>
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={() =>
                          handleCopy(
                            'oauth-registration-url',
                            builtinOAuth.registrationUrl,
                            'Registration URL',
                          )
                        }
                      >
                        {copiedKey === 'oauth-registration-url' ? (
                          <Check
                            size={12}
                            className="text-success"
                            aria-hidden
                          />
                        ) : (
                          <Copy size={12} aria-hidden />
                        )}
                        <span>Copy</span>
                      </Button>
                    </div>
                  </div>
                </div>
              </div>
            </>
          ) : (
            <Banner tone="info">
              <div className="grid gap-2">
                <div className="font-display text-xs font-semibold text-blue">
                  Phiên này hiện chưa kích hoạt thông số Built-in OAuth 2.0
                </div>
                <p className="m-0 text-xs leading-relaxed text-secondary">
                  Điểm cuối MCP hiện tại là{' '}
                  <Code className="text-fg">{info.mcpEndpoint}</Code> (chế độ{' '}
                  <Code className="text-fg">{info.authMode}</Code>). Hãy chuyển
                  sang tab{' '}
                  <strong className="text-fg">
                    Chế độ &ldquo;Không&rdquo; (Non-Auth URL)
                  </strong>{' '}
                  hoặc bật Built-in OAuth 2.0 trong cấu hình xác thực.
                </p>
              </div>
            </Banner>
          )}
        </div>
      ) : null}

      {/* TAB 2: Chế độ "Không" (Non-Auth URL) */}
      {activeTab === 'noauth' ? (
        <div
          id={`${baseDomId}-panel-noauth`}
          role="tabpanel"
          aria-labelledby={`${baseDomId}-tab-noauth`}
          className="grid min-w-0 gap-3"
        >
          <div className="rounded-xl border border-border-soft bg-panel-2 px-3.5 py-2.5 text-xs leading-relaxed text-secondary">
            Nếu trên Web AI bạn tích chọn mục{' '}
            <strong className="text-fg">
              Không (Điểm cuối MCP công khai, không cần thông tin đăng nhập)
            </strong>
            :
          </div>

          {/* Case A: Protected Secret-Path URL */}
          {info.secretPathMcpUrl ? (
            <div className="grid min-w-0 gap-3 rounded-xl border border-accent-border bg-well p-3.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <ShieldCheck
                    size={16}
                    className="shrink-0 text-accent"
                    aria-hidden
                  />
                  <span className="font-display text-xs font-semibold text-accent-bright sm:text-sm">
                    Protected Secret-Path URL
                  </span>
                </div>
                <span className="rounded-md border border-accent-border bg-accent-deep px-2 py-0.5 font-mono text-[10px] font-semibold text-accent-bright">
                  PROTECTED CAPABILITY PATH
                </span>
              </div>

              <div className="min-w-0 rounded-lg border border-border bg-bg p-3">
                <Code className="block select-all break-all text-xs text-accent-bright">
                  {info.secretPathMcpUrl}
                </Code>
              </div>

              <div className="flex flex-col gap-2.5 sm:flex-row sm:items-center sm:justify-between">
                <p className="m-0 text-xs leading-relaxed text-secondary">
                  Web AI kết nối trực tiếp với{' '}
                  <strong className="text-fg">zero login headers</strong>, trong
                  khi các bộ quét tự động truy cập vào{' '}
                  <Code className="text-fg">/mcp</Code> gốc vẫn bị chặn cứng{' '}
                  <Code className="text-danger-soft">401</Code>!
                </p>

                <div className="shrink-0">
                  <Button
                    variant="primary"
                    size="sm"
                    onClick={() =>
                      handleCopy(
                        'noauth-secret-path',
                        info.secretPathMcpUrl ?? '',
                        'Secret-Path URL cho mục "Không"',
                      )
                    }
                  >
                    {copiedKey === 'noauth-secret-path' ? (
                      <Check size={13} className="text-success" aria-hidden />
                    ) : (
                      <Copy size={13} aria-hidden />
                    )}
                    <span>
                      {copiedKey === 'noauth-secret-path'
                        ? 'Đã sao chép URL!'
                        : 'Copy URL cho mục "Không"'}
                    </span>
                  </Button>
                </div>
              </div>
            </div>
          ) : null}

          {/* Case B: Raw Public No-Auth URL */}
          {info.rawPublicNoAuthUrl ? (
            <div className="grid min-w-0 gap-3 rounded-xl border border-warn-border bg-warn-surface p-3.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <LockOpen
                    size={16}
                    className="shrink-0 text-warn"
                    aria-hidden
                  />
                  <span className="font-display text-xs font-semibold text-warn sm:text-sm">
                    Raw Public No-Auth URL (authMode: none)
                  </span>
                </div>
                <span className="rounded-md border border-danger-border bg-danger-surface px-2 py-0.5 font-mono text-[10px] font-semibold text-danger-soft">
                  WARNING: ANYONE WITH THIS URL CAN INVOKE TOOLS
                </span>
              </div>

              <div className="min-w-0 rounded-lg border border-warn-border bg-bg p-3">
                <Code className="block select-all break-all text-xs text-warn">
                  {info.rawPublicNoAuthUrl}
                </Code>
              </div>

              <div className="flex flex-col gap-2.5 sm:flex-row sm:items-center sm:justify-between">
                <p className="m-0 text-xs leading-relaxed text-secondary">
                  Điểm cuối <Code className="text-warn">/mcp</Code> đang mở công
                  khai không yêu cầu xác thực — bất kỳ ai có đường dẫn này đều
                  có thể gọi công cụ trực tiếp.
                </p>

                <div className="shrink-0">
                  <Button
                    variant={
                      copiedKey === 'noauth-raw-url' ? 'primary' : 'subtle'
                    }
                    size="sm"
                    onClick={() =>
                      handleCopy(
                        'noauth-raw-url',
                        info.rawPublicNoAuthUrl ?? '',
                        'Public No-Auth URL',
                      )
                    }
                  >
                    {copiedKey === 'noauth-raw-url' ? (
                      <Check size={13} className="text-success" aria-hidden />
                    ) : (
                      <Copy size={13} aria-hidden />
                    )}
                    <span>
                      {copiedKey === 'noauth-raw-url'
                        ? 'Đã sao chép!'
                        : 'Copy Public No-Auth URL'}
                    </span>
                  </Button>
                </div>
              </div>
            </div>
          ) : null}

          {/* Fallback when neither Secret-Path nor Raw No-Auth is available */}
          {!info.secretPathMcpUrl && !info.rawPublicNoAuthUrl ? (
            <Banner tone="warn">
              <div className="grid gap-1.5">
                <div className="font-display text-xs font-semibold text-warn">
                  Chưa có Non-Auth URL cho cấu hình hiện tại
                </div>
                <p className="m-0 text-xs leading-relaxed text-secondary">
                  Phiên đang dùng chế độ{' '}
                  <Code className="text-warn">{info.authMode}</Code> mà chưa mở
                  Secret-Path URL hoặc Public No-Auth. Khuyến nghị dùng tab{' '}
                  <strong className="text-fg">
                    OAuth 2.0 (1-Click Web AI)
                  </strong>{' '}
                  để kết nối bảo mật nhất.
                </p>
              </div>
            </Banner>
          ) : null}
        </div>
      ) : null}

      {/* TAB 3: IDE / Desktop JSON */}
      {activeTab === 'desktop' ? (
        <div
          id={`${baseDomId}-panel-desktop`}
          role="tabpanel"
          aria-labelledby={`${baseDomId}-tab-desktop`}
          className="grid min-w-0 gap-3"
        >
          <div className="flex min-w-0 flex-col gap-2.5 rounded-xl border border-border bg-well p-3.5">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border-soft pb-2.5">
              <div className="flex min-w-0 items-center gap-2">
                <Terminal
                  size={15}
                  className="shrink-0 text-blue"
                  aria-hidden
                />
                <div className="min-w-0">
                  <div className="font-display text-xs font-semibold text-fg">
                    Cấu hình <Code className="text-blue">mcpServers</Code> cho
                    IDE &amp; Desktop AI
                  </div>
                  <div className="text-[11px] text-muted">
                    Cursor · Claude Desktop · VS Code Copilot · Windsurf · Cline
                  </div>
                </div>
              </div>

              <Button
                variant={copiedKey === 'desktop-json' ? 'primary' : 'subtle'}
                size="sm"
                onClick={() =>
                  handleCopy(
                    'desktop-json',
                    resolvedDesktopSnippet,
                    'cấu hình mcpServers JSON',
                  )
                }
              >
                {copiedKey === 'desktop-json' ? (
                  <Check size={13} className="text-success" aria-hidden />
                ) : (
                  <Copy size={13} aria-hidden />
                )}
                <span>
                  {copiedKey === 'desktop-json' ? 'Đã chép JSON' : 'Copy JSON'}
                </span>
              </Button>
            </div>

            <pre className="m-0 max-w-full overflow-x-auto rounded-lg border border-border-soft bg-bg p-3 font-mono text-xs leading-relaxed text-fg">
              <code>{resolvedDesktopSnippet}</code>
            </pre>
          </div>
        </div>
      ) : null}
    </section>
  );
}

export function PublicNoAuthConsentCard(
  props: PublicNoAuthConsentCardProps,
): JSX.Element {
  const checkboxId = useId();
  const descriptionId = useId();

  return (
    <div
      className={cx(
        'grid min-w-0 gap-3 rounded-xl border p-3.5 font-sans transition-colors',
        props.checked
          ? 'border-danger-border bg-danger-surface'
          : 'border-warn-border bg-warn-surface',
      )}
    >
      {!props.checked ? (
        <Banner tone="warn">
          <div className="flex items-start gap-2.5">
            <LockOpen
              size={16}
              className="mt-0.5 shrink-0 text-warn"
              aria-hidden
            />
            <div className="min-w-0 text-xs leading-relaxed text-secondary">
              <div className="font-display font-semibold text-warn">
                Chế độ No Auth mặc định chỉ cho phép kết nối cục bộ 127.0.0.1
              </div>
              <p className="m-0 mt-1">
                Theo mặc định, <Code className="text-warn">No auth</Code> bị
                khóa chặt ở địa chỉ loopback nội bộ{' '}
                <Code className="text-warn">127.0.0.1</Code> và{' '}
                <strong className="text-fg">
                  không được phép chạy cùng thực thi máy thật (Trusted-Host AI
                  execution) hoặc Public Tunnel
                </strong>
                .
                {props.trustedHostEnabled
                  ? ' Phiên này đang bật thực thi máy thật (Trusted-Host), cần tích xác nhận rủi ro bên dưới nếu muốn mở khóa.'
                  : ''}
              </p>
            </div>
          </div>
        </Banner>
      ) : (
        <Banner tone="danger">
          <div className="flex items-start gap-2.5">
            <LockOpen
              size={16}
              className="mt-0.5 shrink-0 text-danger"
              aria-hidden
            />
            <div className="min-w-0 text-xs leading-relaxed text-secondary">
              <div className="font-display font-semibold text-danger-soft">
                Đã mở khóa Raw No Auth cho Public Tunnel &amp; thực thi máy thật
              </div>
              <p className="m-0 mt-1">
                Điểm cuối <Code className="text-danger-soft">/mcp</Code> công
                khai sẽ cho phép gọi công cụ trực tiếp không cần thông tin đăng
                nhập
                {props.trustedHostEnabled
                  ? ' (kèm quyền thực thi máy thật Trusted-Host đang bật)'
                  : ''}
                .
              </p>
            </div>
          </div>
        </Banner>
      )}

      <label
        htmlFor={checkboxId}
        className={cx(
          'flex cursor-pointer items-start gap-3 rounded-lg border p-3 transition-colors',
          props.checked
            ? 'border-danger-border bg-panel text-fg'
            : 'border-border bg-panel text-fg hover:border-border-strong',
        )}
      >
        <input
          id={checkboxId}
          type="checkbox"
          checked={props.checked}
          aria-describedby={descriptionId}
          onChange={(e) => props.onChange(e.target.checked)}
          className="peer sr-only"
        />
        <span
          aria-hidden
          className={cx(
            'mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded border transition-colors',
            'peer-focus-visible:border-accent-border',
            props.checked
              ? 'border-danger-border bg-danger-surface text-danger-soft'
              : 'border-border-strong bg-well text-muted',
          )}
        >
          {props.checked ? <Check size={12} /> : null}
        </span>
        <span className="grid min-w-0 gap-1">
          <span className="font-display text-xs font-semibold leading-snug text-fg sm:text-[13px]">
            Cho phép mở Public Tunnel &amp; thực thi máy thật ở chế độ No Auth
            (Chấp nhận rủi ro)
          </span>
          <span
            id={descriptionId}
            className="text-xs leading-relaxed text-secondary"
          >
            Khuyến nghị an toàn hơn cho Web AI: mở hộp thoại{' '}
            <strong className="text-fg">Connect</strong> và sử dụng{' '}
            <strong className="text-accent-bright">Secret-Path URL</strong> (cho
            mục <strong className="text-fg">&ldquo;Không&rdquo;</strong> mà vẫn
            chặn quét trộm <Code>/mcp</Code>) hoặc{' '}
            <strong className="text-accent-bright">
              Built-in 1-Click OAuth 2.0
            </strong>{' '}
            (cho mục <strong className="text-fg">&ldquo;OAuth 2.0&rdquo;</strong>
            ). Chỉ tích ô này khi bạn muốn mở hoàn toàn <Code>No auth</Code> gốc.
          </span>
        </span>
      </label>
    </div>
  );
}
