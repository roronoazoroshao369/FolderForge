import { useCallback, useEffect, useMemo, useRef, useState, type JSX } from 'react';
import {
  Check,
  Copy,
  Download,
  ExternalLink,
  FolderOpen,
  Globe,
  Laptop,
  RefreshCw,
  Sparkles,
  Terminal,
  Zap,
} from 'lucide-react';
import { api, getToken } from './api';
import { Banner, Button, Code, ErrorNote, cx, useToast } from './ui';

export type McpClientId =
  | 'claude-desktop'
  | 'cursor'
  | 'vscode'
  | 'windsurf'
  | 'claude-code'
  | 'gemini-cli'
  | 'codex-cli';

export interface McpClientStatusItem {
  id: McpClientId;
  label: string;
  kind: 'desktop-ide' | 'cli';
  configPath: string;
  parentDirExists: boolean;
  configFileExists: boolean;
  alreadyConfigured: boolean;
  currentUrl?: string | undefined;
  supportsNativeDeeplink: boolean;
  deeplinkUrl?: string | undefined;
}

export interface McpClientsStatusResponse {
  serverName: string;
  mcpUrl: string;
  geminiMcpUrl: string;
  secretPathMcpUrl?: string | undefined;
  geminiSecretPathMcpUrl?: string | undefined;
  approvalPin?: string | undefined;
  deeplinks: {
    cursorDeeplink: string;
    vscodeDeeplink: string;
    claudeWebConnectorsUrl: string;
    chatgptConnectorsUrl: string;
    geminiWebExtensionsUrl: string;
    webBridgeAutoFillHash: string;
  };
  webBridgeUnpackedDir: string;
  webBridgeMaterialized?: boolean | undefined;
  bookmarkletCode: string;
  clients: McpClientStatusItem[];
}

export interface AutoInstallResultItem {
  id: string;
  label: string;
  ok: boolean;
  action: 'installed' | 'updated' | 'skipped' | 'failed';
  configPath: string;
  backupPath?: string | undefined;
  messageVi: string;
  error?: string | undefined;
}

export interface AutoInstallResponse {
  ok: boolean;
  installedCount: number;
  results: AutoInstallResultItem[];
}

export interface OneClickMcpLauncherProps {
  fleetId?: string | undefined;
  publicUrl?: string | undefined;
  mcpEndpoint: string;
  secretPathMcpUrl?: string | undefined;
  geminiSecretPathMcpUrl?: string | undefined;
  approvalPin?: string | undefined;
  isPublicTunnel: boolean;
  onRequestStartTunnel?: (() => void) | undefined;
  onCopyField?: ((key: string, value: string, label: string) => void) | undefined;
  onCopyText?: ((key: string, value: string, label: string) => void) | undefined;
  onNotify?: ((message: string, tone?: 'ok' | 'err') => void) | undefined;
  copiedKey?: string | null | undefined;
}

type CallableApi = <T = unknown>(
  path: string,
  init?: {
    method?: string;
    body?: unknown;
    sensitive?: boolean;
    headers?: Record<string, string>;
  },
) => Promise<T>;

type ObjectMethodApi = {
  get?: <T = unknown>(path: string) => Promise<T>;
  post?: <T = unknown>(path: string, body?: unknown) => Promise<T>;
};

type CallableToast = (kind: 'success' | 'error', message: string) => void;
type ObjectToast = {
  push?: (message: string, tone?: 'ok' | 'err' | 'info') => void;
};

const FALLBACK_CLIENTS: ReadonlyArray<McpClientStatusItem> = [
  {
    id: 'claude-desktop',
    label: 'Claude Desktop',
    kind: 'desktop-ide',
    configPath: 'claude_desktop_config.json',
    parentDirExists: false,
    configFileExists: false,
    alreadyConfigured: false,
    supportsNativeDeeplink: false,
  },
  {
    id: 'cursor',
    label: 'Cursor',
    kind: 'desktop-ide',
    configPath: '~/.cursor/mcp.json',
    parentDirExists: false,
    configFileExists: false,
    alreadyConfigured: false,
    supportsNativeDeeplink: true,
  },
  {
    id: 'vscode',
    label: 'VS Code',
    kind: 'desktop-ide',
    configPath: 'mcp.json',
    parentDirExists: false,
    configFileExists: false,
    alreadyConfigured: false,
    supportsNativeDeeplink: true,
  },
  {
    id: 'windsurf',
    label: 'Windsurf',
    kind: 'desktop-ide',
    configPath: '~/.codeium/windsurf/mcp_config.json',
    parentDirExists: false,
    configFileExists: false,
    alreadyConfigured: false,
    supportsNativeDeeplink: false,
  },
  {
    id: 'claude-code',
    label: 'Claude Code',
    kind: 'cli',
    configPath: '~/.claude.json',
    parentDirExists: false,
    configFileExists: false,
    alreadyConfigured: false,
    supportsNativeDeeplink: false,
  },
  {
    id: 'gemini-cli',
    label: 'Gemini CLI',
    kind: 'cli',
    configPath: '~/.gemini/settings.json',
    parentDirExists: false,
    configFileExists: false,
    alreadyConfigured: false,
    supportsNativeDeeplink: false,
  },
  {
    id: 'codex-cli',
    label: 'Codex CLI',
    kind: 'cli',
    configPath: '~/.codex/config.toml',
    parentDirExists: false,
    configFileExists: false,
    alreadyConfigured: false,
    supportsNativeDeeplink: false,
  },
];

async function requestGet<T>(path: string): Promise<T> {
  const client = api as unknown as CallableApi & ObjectMethodApi;
  if (typeof client === 'function') {
    return client<T>(path, { sensitive: true });
  }
  if (typeof client.get === 'function') {
    return client.get<T>(path);
  }
  throw new Error('Không thể khởi tạo kết nối API tới máy chủ Mission Control.');
}

async function requestPost<T>(path: string, body: Record<string, unknown>): Promise<T> {
  const client = api as unknown as CallableApi & ObjectMethodApi;
  if (typeof client === 'function') {
    return client<T>(path, { method: 'POST', sensitive: true, body });
  }
  if (typeof client.post === 'function') {
    return client.post<T>(path, body);
  }
  throw new Error('Không thể gửi yêu cầu cấu hình tới máy chủ Mission Control.');
}

async function downloadAuthenticatedFile(path: string, fallbackFilename: string): Promise<void> {
  const url = new URL(path, location.origin);
  const token = getToken();
  const headers: Record<string, string> = {};
  if (token) {
    headers['Authorization'] = `Bearer ${token}`;
  }
  const response = await fetch(url.toString(), {
    method: 'GET',
    headers: Object.keys(headers).length > 0 ? headers : undefined,
  });
  if (!response.ok) {
    let message = `Tải gói thất bại (HTTP ${response.status})`;
    try {
      const errJson = (await response.json()) as { message?: unknown; error?: unknown };
      if (typeof errJson.message === 'string' && errJson.message.trim().length > 0) {
        message = errJson.message;
      } else if (typeof errJson.error === 'string' && errJson.error.trim().length > 0) {
        message = errJson.error;
      }
    } catch {
      // Ignore non-JSON error body
    }
    throw new Error(message);
  }
  const disp = response.headers.get('content-disposition') ?? '';
  const nameMatch = /filename="?([^";]+)"?/i.exec(disp);
  const filename = nameMatch && nameMatch[1] ? nameMatch[1].trim() : fallbackFilename;
  const blob = await response.blob();
  const blobUrl = URL.createObjectURL(blob);
  try {
    const anchor = document.createElement('a');
    anchor.href = blobUrl;
    anchor.download = filename;
    anchor.style.display = 'none';
    document.body.appendChild(anchor);
    anchor.click();
    document.body.removeChild(anchor);
  } finally {
    setTimeout(() => URL.revokeObjectURL(blobUrl), 1500);
  }
}

function buildClientsQuerySuffix(fleetId?: string, publicUrl?: string): string {
  const params = new URLSearchParams();
  const cleanFleet = fleetId?.trim();
  const cleanPublic = publicUrl?.trim();
  if (cleanFleet && cleanFleet.length > 0) {
    params.set('fleetId', cleanFleet);
  }
  if (cleanPublic && cleanPublic.length > 0) {
    params.set('publicUrl', cleanPublic);
  }
  const encoded = params.toString();
  return encoded.length > 0 ? `?${encoded}` : '';
}

function deriveGeminiFallbackUrl(mcpEndpoint: string): string {
  const trimmed = mcpEndpoint.trim().replace(/\/+$/, '');
  if (trimmed.endsWith('/mcp/gemini') || trimmed.includes('/mcp/gemini/')) {
    return trimmed;
  }
  const secretMatch = /^(.*)\/mcp\/(k_[^/?#]+)$/.exec(trimmed);
  if (secretMatch && secretMatch[1] && secretMatch[2]) {
    return `${secretMatch[1]}/mcp/gemini/${secretMatch[2]}`;
  }
  if (trimmed.endsWith('/mcp')) {
    return `${trimmed}/gemini`;
  }
  return `${trimmed}/mcp/gemini`;
}

function buildSafeBridgeTriggerUrl(
  candidateBaseUrl: string | undefined,
  fallbackBaseUrl: string,
): string {
  const base = (candidateBaseUrl?.trim() || fallbackBaseUrl).trim();
  if (base.includes('ff_bridge=1')) {
    return base;
  }
  const joiner = base.includes('#') ? '&' : '#';
  return `${base}${joiner}ff_bridge=1`;
}

function openExternalTab(url: string): void {
  if (typeof window !== 'undefined' && typeof window.open === 'function') {
    window.open(url, '_blank', 'noopener,noreferrer');
  }
}

export function OneClickMcpLauncher(props: OneClickMcpLauncherProps): JSX.Element {
  const toast = useToast();

  const [status, setStatus] = useState<McpClientsStatusResponse | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [refreshing, setRefreshing] = useState<boolean>(false);
  const [fetchError, setFetchError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const [installingTarget, setInstallingTarget] = useState<string | null>(null);
  const [downloadingAsset, setDownloadingAsset] = useState<'mcpb' | 'zip' | 'unpacked' | null>(
    null,
  );
  const [installSummary, setInstallSummary] = useState<{
    headline: string;
    ok: boolean;
    details: AutoInstallResultItem[];
  } | null>(null);

  const [showBridgeGuide, setShowBridgeGuide] = useState<boolean>(false);
  const [localCopiedKey, setLocalCopiedKey] = useState<string | null>(null);

  const fetchSeqRef = useRef<number>(0);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const querySuffix = useMemo(
    () => buildClientsQuerySuffix(props.fleetId, props.publicUrl),
    [props.fleetId, props.publicUrl],
  );

  const bundleMcpbHref = `/mcp-clients/bundle.mcpb${querySuffix}`;
  const chromeExtensionZipHref = `/mcp-clients/chrome-extension.zip${querySuffix}`;

  const notify = useCallback(
    (message: string, tone: 'ok' | 'err' = 'ok') => {
      if (props.onNotify) {
        props.onNotify(message, tone);
        return;
      }
      const rawToast = toast as unknown as CallableToast & ObjectToast;
      if (typeof rawToast === 'function') {
        rawToast(tone === 'err' ? 'error' : 'success', message);
        return;
      }
      if (rawToast && typeof rawToast.push === 'function') {
        rawToast.push(message, tone);
      }
    },
    [props.onNotify, toast],
  );

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const fetchStatus = useCallback(
    async (opts?: { silent?: boolean }) => {
      const seq = ++fetchSeqRef.current;
      if (opts?.silent) {
        setRefreshing(true);
      } else {
        setLoading(true);
      }
      setFetchError(null);

      try {
        const result = await requestGet<McpClientsStatusResponse>(
          `/mcp-clients/status${querySuffix}`,
        );
        if (seq !== fetchSeqRef.current) return;
        setStatus(result);
      } catch (err: unknown) {
        if (seq !== fetchSeqRef.current) return;
        const message =
          err instanceof Error && err.message.trim().length > 0
            ? err.message
            : 'Không thể kiểm tra trạng thái kết nối 1-chạm từ máy chủ.';
        setFetchError(message);
      } finally {
        if (seq === fetchSeqRef.current) {
          setLoading(false);
          setRefreshing(false);
        }
      }
    },
    [querySuffix],
  );

  useEffect(() => {
    setInstallSummary(null);
    setActionError(null);
    void fetchStatus();
  }, [fetchStatus]);

  const markLocalCopied = useCallback((key: string) => {
    setLocalCopiedKey(key);
    if (copyTimerRef.current !== null) {
      clearTimeout(copyTimerRef.current);
    }
    copyTimerRef.current = setTimeout(() => {
      setLocalCopiedKey((prev) => (prev === key ? null : prev));
    }, 2200);
  }, []);

  const copyValue = useCallback(
    (key: string, value: string, label: string) => {
      markLocalCopied(key);
      const externalCopy = props.onCopyField ?? props.onCopyText;
      if (externalCopy) {
        externalCopy(key, value, label);
        return;
      }

      if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
        navigator.clipboard.writeText(value).then(
          () => notify(`Đã sao chép ${label}`, 'ok'),
          () => notify(`Không thể sao chép ${label} vào bộ nhớ tạm.`, 'err'),
        );
        return;
      }

      try {
        if (typeof document !== 'undefined') {
          const textarea = document.createElement('textarea');
          textarea.value = value;
          textarea.setAttribute('readonly', 'true');
          textarea.className = 'sr-only';
          document.body.appendChild(textarea);
          textarea.select();
          const ok = document.execCommand('copy');
          document.body.removeChild(textarea);
          if (ok) {
            notify(`Đã sao chép ${label}`, 'ok');
            return;
          }
        }
        notify(`Trình duyệt không hỗ trợ sao chép tự động ${label}.`, 'err');
      } catch {
        notify(`Không thể sao chép ${label} vào bộ nhớ tạm.`, 'err');
      }
    },
    [markLocalCopied, notify, props.onCopyField, props.onCopyText],
  );

  const isCopied = useCallback(
    (key: string): boolean => props.copiedKey === key || localCopiedKey === key,
    [localCopiedKey, props.copiedKey],
  );

  const clients = useMemo<ReadonlyArray<McpClientStatusItem>>(() => {
    if (status && status.clients.length > 0) {
      return status.clients;
    }
    return FALLBACK_CLIENTS;
  }, [status]);

  const counts = useMemo(() => {
    let configured = 0;
    let detected = 0;
    for (const item of clients) {
      if (item.alreadyConfigured) {
        configured += 1;
        detected += 1;
      } else if (item.configFileExists || item.parentDirExists) {
        detected += 1;
      }
    }
    return { configured, detected, total: clients.length };
  }, [clients]);

  const buildAutoInstallPayload = useCallback(
    (extra: { clients?: string[]; createIfMissing?: boolean }): Record<string, unknown> => {
      const payload: Record<string, unknown> = {};
      const cleanFleet = props.fleetId?.trim();
      const cleanPublic = props.publicUrl?.trim();
      if (cleanFleet && cleanFleet.length > 0) {
        payload.fleetId = cleanFleet;
      }
      if (cleanPublic && cleanPublic.length > 0) {
        payload.publicUrl = cleanPublic;
      }
      if (extra.clients && extra.clients.length > 0) {
        payload.clients = extra.clients;
      }
      if (typeof extra.createIfMissing === 'boolean') {
        payload.createIfMissing = extra.createIfMissing;
      }
      return payload;
    },
    [props.fleetId, props.publicUrl],
  );

  const handleDownloadMcpb = useCallback(async () => {
    if (downloadingAsset !== null) return;
    setDownloadingAsset('mcpb');
    setActionError(null);
    try {
      const fallbackName = `${status?.serverName ?? 'folderforge'}.mcpb`;
      await downloadAuthenticatedFile(bundleMcpbHref, fallbackName);
      notify('Đã tải gói .mcpb cho Claude Desktop!', 'ok');
    } catch (err: unknown) {
      const msg =
        err instanceof Error && err.message.trim().length > 0
          ? err.message
          : 'Không thể tải gói .mcpb từ máy chủ.';
      setActionError(msg);
      notify(msg, 'err');
    } finally {
      setDownloadingAsset(null);
    }
  }, [bundleMcpbHref, downloadingAsset, notify, status?.serverName]);

  const handleDownloadExtensionZip = useCallback(async () => {
    if (downloadingAsset !== null) return;
    setDownloadingAsset('zip');
    setActionError(null);
    setShowBridgeGuide(true);
    try {
      await downloadAuthenticatedFile(
        chromeExtensionZipHref,
        'FolderForge-1Click-Web-Bridge.zip',
      );
      notify('Đã tải gói tiện ích Chrome/Edge Auto-Fill Bridge (.zip)!', 'ok');
    } catch (err: unknown) {
      const msg =
        err instanceof Error && err.message.trim().length > 0
          ? err.message
          : 'Không thể tải gói tiện ích Chrome/Edge (.zip).';
      setActionError(msg);
      notify(msg, 'err');
    } finally {
      setDownloadingAsset(null);
    }
  }, [chromeExtensionZipHref, downloadingAsset, notify]);

  const handlePrepareUnpackedDir = useCallback(
    async (copyAfterPrepare: boolean) => {
      if (downloadingAsset !== null) return;
      setDownloadingAsset('unpacked');
      setActionError(null);
      try {
        const res = await requestPost<{ ok: boolean; webBridgeUnpackedDir: string }>(
          '/mcp-clients/materialize-web-bridge',
          buildAutoInstallPayload({}),
        );
        const dirPath = res.webBridgeUnpackedDir || status?.webBridgeUnpackedDir || '';
        setStatus((prev) =>
          prev
            ? {
                ...prev,
                webBridgeUnpackedDir: dirPath || prev.webBridgeUnpackedDir,
                webBridgeMaterialized: true,
              }
            : prev,
        );
        if (copyAfterPrepare && dirPath) {
          copyValue(
            'launcher:unpacked-dir',
            dirPath,
            'đường dẫn thư mục tiện ích giải nén sẵn',
          );
        }
      } catch (err: unknown) {
        const msg =
          err instanceof Error && err.message.trim().length > 0
            ? err.message
            : 'Không thể khởi tạo thư mục tiện ích giải nén sẵn.';
        setActionError(msg);
        notify(msg, 'err');
      } finally {
        setDownloadingAsset(null);
      }
    },
    [buildAutoInstallPayload, copyValue, downloadingAsset, notify, status?.webBridgeUnpackedDir],
  );

  const handleInstallAll = useCallback(async () => {
    if (installingTarget !== null) return;
    setInstallingTarget('all');
    setActionError(null);

    try {
      const shouldCreateIfZeroDetected = counts.detected === 0;
      const response = await requestPost<AutoInstallResponse>(
        '/mcp-clients/auto-install',
        buildAutoInstallPayload({
          ...(shouldCreateIfZeroDetected ? { createIfMissing: true } : {}),
        }),
      );

      const hasBackup = response.results.some(
        (item) => typeof item.backupPath === 'string' && item.backupPath.length > 0,
      );
      const relevantDetails = response.results.filter(
        (item) => item.action !== 'skipped' || !item.ok,
      );
      const headline =
        response.installedCount > 0
          ? `Đã gắn tự động vào ${response.installedCount} ứng dụng${hasBackup ? ' (có sao lưu .bak)' : ''}`
          : response.ok
            ? 'Tất cả ứng dụng phát hiện trên máy đã ở cấu hình mới nhất.'
            : 'Không thể tự động gắn vào một số ứng dụng AI trên máy.';

      setInstallSummary({
        headline,
        ok: response.ok,
        details: relevantDetails,
      });
      notify(headline, response.ok ? 'ok' : 'err');
      await fetchStatus({ silent: true });
    } catch (err: unknown) {
      const msg =
        err instanceof Error && err.message.trim().length > 0
          ? err.message
          : 'Không thể tự động gắn cấu hình MCP vào các ứng dụng trên máy.';
      setActionError(msg);
      notify(msg, 'err');
    } finally {
      setInstallingTarget(null);
    }
  }, [buildAutoInstallPayload, counts.detected, fetchStatus, installingTarget, notify]);

  const handleInstallClient = useCallback(
    async (client: McpClientStatusItem) => {
      if (installingTarget !== null) return;
      setInstallingTarget(client.id);
      setActionError(null);

      try {
        const response = await requestPost<AutoInstallResponse>(
          '/mcp-clients/auto-install',
          buildAutoInstallPayload({
            clients: [client.id],
            createIfMissing: true,
          }),
        );

        const singleResult = response.results[0];
        const hasBackup = Boolean(singleResult?.backupPath);
        if (singleResult && !singleResult.ok) {
          const failMsg =
            singleResult.error ??
            singleResult.messageVi ??
            `Không thể gắn MCP vào ${client.label}.`;
          setActionError(failMsg);
          notify(failMsg, 'err');
          return;
        }

        const headline =
          singleResult?.messageVi && singleResult.messageVi.trim().length > 0
            ? singleResult.messageVi
            : `Đã gắn MCP vào ${client.label}${hasBackup ? ' (có sao lưu .bak)' : ''}`;

        setInstallSummary({
          headline,
          ok: response.ok,
          details: response.results.filter((item) => item.action !== 'skipped' || !item.ok),
        });
        notify(headline, 'ok');
        await fetchStatus({ silent: true });
      } catch (err: unknown) {
        const msg =
          err instanceof Error && err.message.trim().length > 0
            ? err.message
            : `Không thể gắn MCP vào ${client.label}.`;
        setActionError(msg);
        notify(msg, 'err');
      } finally {
        setInstallingTarget(null);
      }
    },
    [buildAutoInstallPayload, fetchStatus, installingTarget, notify],
  );

  /* ---------- Loading Skeleton State ---------- */
  if (loading && !status) {
    return (
      <section
        aria-busy="true"
        aria-live="polite"
        className="grid gap-3 rounded-[6px] border border-border bg-panel p-3.5 font-sans text-fg sm:p-4"
      >
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border-soft pb-2.5">
          <div className="flex items-center gap-2">
            <span className="inline-flex h-6 w-6 items-center justify-center rounded-[4px] border border-accent-border bg-accent-surface text-accent">
              <RefreshCw size={13} className="animate-spin" aria-hidden />
            </span>
            <div className="grid gap-1">
              <div className="h-3.5 w-48 rounded-[4px] bg-raised animate-pulse" />
              <div className="h-2.5 w-64 rounded-[4px] bg-well animate-pulse" />
            </div>
          </div>
          <span className="rounded-[2px] border border-border-soft bg-well px-2 py-0.5 font-mono text-[10px] font-semibold tracking-wider text-muted">
            SCANNING 1-CLICK CLIENTS...
          </span>
        </div>

        <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
          <div className="grid gap-2.5 rounded-[6px] border border-border-soft bg-well p-3">
            <div className="h-4 w-44 rounded-[4px] bg-raised animate-pulse" />
            <div className="h-9 rounded-[4px] bg-panel-2 animate-pulse" />
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              <div className="h-16 rounded-[4px] bg-panel animate-pulse" />
              <div className="h-16 rounded-[4px] bg-panel animate-pulse" />
              <div className="h-16 rounded-[4px] bg-panel animate-pulse" />
              <div className="h-16 rounded-[4px] bg-panel animate-pulse" />
            </div>
          </div>
          <div className="grid gap-2.5 rounded-[6px] border border-border-soft bg-well p-3">
            <div className="h-4 w-44 rounded-[4px] bg-raised animate-pulse" />
            <div className="h-20 rounded-[4px] bg-panel animate-pulse" />
            <div className="h-16 rounded-[4px] bg-panel animate-pulse" />
            <div className="h-16 rounded-[4px] bg-panel animate-pulse" />
          </div>
        </div>
      </section>
    );
  }

  /* ---------- Fatal Fetch Error State ---------- */
  if (fetchError && !status) {
    return (
      <section className="grid gap-2.5 rounded-[6px] border border-danger-border bg-panel p-3.5 font-sans text-fg sm:p-4">
        <div className="flex flex-wrap items-center justify-between gap-2.5">
          <div className="min-w-0">
            <div className="flex items-center gap-1.5">
              <Zap size={14} className="text-danger shrink-0" aria-hidden />
              <h3 className="m-0 font-display text-sm font-semibold text-fg">
                Không tải được bộ khởi chạy MCP 1-Chạm
              </h3>
            </div>
            <p className="m-0 mt-0.5 text-xs text-secondary">
              Kiểm tra kết nối máy chủ Mission Control rồi bấm thử quét lại danh sách ứng dụng AI.
            </p>
          </div>
          <Button
            variant="primary"
            size="sm"
            busy={loading}
            onClick={() => void fetchStatus()}
          >
            <RefreshCw size={13} aria-hidden />
            <span>Thử quét lại</span>
          </Button>
        </div>
        <ErrorNote message={fetchError} />
      </section>
    );
  }

  const effectiveMcpUrl = status?.mcpUrl || props.mcpEndpoint;
  const effectiveGeminiMcpUrl =
    status?.geminiMcpUrl || deriveGeminiFallbackUrl(props.mcpEndpoint);
  const derivedGeminiSecretFallback = props.secretPathMcpUrl
    ? deriveGeminiFallbackUrl(props.secretPathMcpUrl)
    : undefined;
  const effectiveGeminiCopyUrl =
    status?.geminiSecretPathMcpUrl ??
    props.geminiSecretPathMcpUrl ??
    derivedGeminiSecretFallback ??
    effectiveGeminiMcpUrl;
  const effectiveApprovalPin = status?.approvalPin ?? props.approvalPin;

  const geminiLaunchUrl = buildSafeBridgeTriggerUrl(
    status?.deeplinks.geminiWebExtensionsUrl,
    'https://gemini.google.com/app',
  );
  const claudeLaunchUrl = buildSafeBridgeTriggerUrl(
    status?.deeplinks.claudeWebConnectorsUrl,
    'https://claude.ai/settings/connectors',
  );
  const chatgptLaunchUrl = buildSafeBridgeTriggerUrl(
    status?.deeplinks.chatgptConnectorsUrl,
    'https://chatgpt.com/#settings/Connectors',
  );

  return (
    <section
      aria-label="1-Click Zero-Friction MCP Launcher"
      className="grid gap-3 rounded-[6px] border border-border bg-panel p-3.5 font-sans text-fg sm:p-4"
    >
      {/* Launcher Telemetry Header */}
      <header className="flex flex-col gap-2 border-b border-border-soft pb-2.5 sm:flex-row sm:items-center sm:justify-between">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <span className="inline-flex items-center gap-1 rounded-[4px] border border-accent-border bg-accent-surface px-1.5 py-0.5 font-mono text-[10px] font-semibold tracking-wider text-accent">
              <Zap size={11} aria-hidden />
              <span>1-CLICK MCP HUB</span>
            </span>
            <h3 className="m-0 font-display text-sm font-semibold tracking-tight text-fg sm:text-[15px]">
              Kết Nối Nhanh 1-Chạm (Máy Tính &amp; Web AI)
            </h3>
            {status?.serverName ? (
              <Code className="rounded-[4px] border border-border-soft bg-well px-1.5 py-0.5 text-[11px] text-secondary">
                {status.serverName}
              </Code>
            ) : null}
          </div>
          <p className="m-0 mt-0.5 text-xs text-secondary">
            Tự động cấu hình Desktop/CLI không cần sửa JSON tay và tự điền biểu mẫu Web AI trong 1 cú nhấp.
          </p>
        </div>

        <div className="flex shrink-0 flex-wrap items-center gap-2 self-start sm:self-center">
          <span className="inline-flex items-center gap-1 rounded-[4px] border border-border bg-well px-2 py-0.5 font-mono text-[10px] text-secondary tabular-nums">
            <span className="text-accent font-semibold">{counts.configured}</span>
            <span>/{counts.total} ĐÃ GẮN</span>
          </span>
          <Button
            variant="ghost"
            size="sm"
            busy={refreshing}
            disabled={installingTarget !== null}
            onClick={() => void fetchStatus({ silent: true })}
            title="Quét lại trạng thái các ứng dụng AI trên máy"
          >
            <RefreshCw size={12} aria-hidden />
            <span>Quét lại</span>
          </Button>
        </div>
      </header>

      {actionError ?? fetchError ? (
        <ErrorNote message={actionError ?? fetchError ?? null} />
      ) : null}

      {/* Two Crisp Tactical Sub-Panels */}
      <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
        {/* ================= KHỐI A: DESKTOP & CLI ================= */}
        <div className="flex min-w-0 flex-col gap-3 rounded-[6px] border border-border border-l-2 border-l-accent bg-well p-3 sm:p-3.5">
          <div className="flex flex-col gap-1">
            <div className="flex flex-wrap items-center justify-between gap-1.5">
              <span className="inline-flex items-center gap-1 rounded-[2px] border border-accent-border bg-accent-surface px-1.5 py-0.5 font-mono text-[10px] font-semibold tracking-wider text-accent">
                <Laptop size={11} aria-hidden />
                <span>LOCAL DESKTOP &amp; CLI · ZERO JSON EDIT</span>
              </span>
              <span className="font-mono text-[10px] text-muted tabular-nums">
                PHÁT HIỆN {counts.detected}/{counts.total} MÁY
              </span>
            </div>
            <h4 className="m-0 font-display text-[13px] font-semibold text-fg sm:text-sm">
              Khối A — Gắn 1-Chạm Vào AI Trên Máy Tính (Tự Động 100% · Không Sửa File Tay)
            </h4>
          </div>

          {/* Primary 1-Click Auto-Install CTA */}
          <div className="flex flex-col gap-2.5 rounded-[6px] border border-border bg-panel p-3">
            <div className="flex flex-col gap-2.5">
              <div className="min-w-0 text-xs leading-relaxed text-secondary">
                Tự chèn endpoint MCP vào toàn bộ IDE/CLI trên máy và giữ nguyên cấu hình cũ (tự tạo bản sao lưu <Code className="text-[11px] text-fg">.bak</Code>).
              </div>
              <Button
                variant="primary"
                size="md"
                className="w-full justify-center"
                busy={installingTarget === 'all'}
                disabled={installingTarget !== null}
                onClick={() => void handleInstallAll()}
              >
                <Zap size={14} aria-hidden />
                <span>Tự gắn vào tất cả AI trên máy</span>
              </Button>
            </div>

            {installSummary ? (
              <div
                role="status"
                aria-live="polite"
                className={cx(
                  'rounded-[4px] border px-2.5 py-2 text-xs',
                  installSummary.ok
                    ? 'border-accent-border bg-accent-surface text-fg'
                    : 'border-warn-border bg-warn-surface text-fg',
                )}
              >
                <div className="flex items-center gap-1.5 font-semibold">
                  <Check
                    size={13}
                    className={cx(
                      'shrink-0',
                      installSummary.ok ? 'text-accent' : 'text-warn',
                    )}
                    aria-hidden
                  />
                  <span>{installSummary.headline}</span>
                </div>
                {installSummary.details.length > 0 ? (
                  <div className="mt-1.5 flex flex-wrap gap-1.5">
                    {installSummary.details.map((item) => (
                      <span
                        key={item.id}
                        title={item.error ?? item.configPath}
                        className={cx(
                          'inline-flex max-w-full items-center gap-1 rounded-[4px] border px-1.5 py-0.5 font-mono text-[10px]',
                          item.ok
                            ? 'border-accent-border bg-bg text-secondary'
                            : 'border-danger-border bg-danger-surface text-danger-soft',
                        )}
                      >
                        <span className="font-semibold text-fg">{item.label}:</span>
                        <span className="truncate">
                          {item.ok ? item.messageVi : item.error ?? item.messageVi}
                        </span>
                      </span>
                    ))}
                  </div>
                ) : null}
              </div>
            ) : null}
          </div>

          {/* Quick Protocol Deeplink & Bundle Bar */}
          <div className="flex flex-wrap items-center gap-1.5">
            {status?.deeplinks.cursorDeeplink ? (
              <a
                href={status.deeplinks.cursorDeeplink}
                className="inline-flex items-center gap-1.5 rounded-[4px] border border-border bg-panel px-2.5 py-1.5 font-sans text-xs font-medium text-fg no-underline transition-colors hover:border-border-strong hover:bg-hover"
              >
                <ExternalLink size={12} className="text-blue shrink-0" aria-hidden />
                <span>Mở &amp; Cài vào Cursor</span>
              </a>
            ) : null}

            {status?.deeplinks.vscodeDeeplink ? (
              <a
                href={status.deeplinks.vscodeDeeplink}
                className="inline-flex items-center gap-1.5 rounded-[4px] border border-border bg-panel px-2.5 py-1.5 font-sans text-xs font-medium text-fg no-underline transition-colors hover:border-border-strong hover:bg-hover"
              >
                <ExternalLink size={12} className="text-blue shrink-0" aria-hidden />
                <span>Mở &amp; Cài vào VS Code</span>
              </a>
            ) : null}

            <button
              type="button"
              disabled={downloadingAsset !== null}
              onClick={() => void handleDownloadMcpb()}
              className="inline-flex cursor-pointer items-center gap-1.5 rounded-[4px] border border-accent-border bg-accent-surface px-2.5 py-1.5 font-sans text-xs font-medium text-accent transition-colors hover:bg-accent-deep disabled:cursor-not-allowed disabled:opacity-60"
            >
              <Download size={12} className="shrink-0" aria-hidden />
              <span>
                {downloadingAsset === 'mcpb'
                  ? 'Đang tải .mcpb...'
                  : 'Tải gói .mcpb (Claude Desktop)'}
              </span>
            </button>
          </div>

          {/* Empty Local Detection Notice (Still interactive for force-create) */}
          {counts.detected === 0 ? (
            <Banner tone="info">
              <span className="text-xs text-secondary">
                Chưa phát hiện sẵn thư mục cấu hình AI trên máy — bạn vẫn có thể bấm{' '}
                <strong className="text-fg">Gắn ngay</strong> ở bất kỳ ứng dụng nào bên dưới để tự khởi tạo sẵn tệp cấu hình chuẩn.
              </span>
            </Banner>
          ) : null}

          {/* 7-Client Interactive Status List */}
          <div className="grid grid-cols-1 gap-2">
            {clients.map((client) => {
              const isDetectedOnMachine =
                client.configFileExists || client.parentDirExists;
              const KindIcon = client.kind === 'cli' ? Terminal : Laptop;
              const isBusyThis = installingTarget === client.id;

              return (
                <div
                  key={client.id}
                  className={cx(
                    'flex min-w-0 flex-col justify-between gap-2 rounded-[4px] border bg-panel p-2.5 transition-colors hover:border-border-strong',
                    client.alreadyConfigured
                      ? 'border-accent-border'
                      : 'border-border',
                  )}
                >
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center justify-between gap-1.5">
                      <div className="flex min-w-0 items-center gap-1.5">
                        <KindIcon
                          size={13}
                          className={cx(
                            'shrink-0',
                            client.alreadyConfigured ? 'text-accent' : 'text-secondary',
                          )}
                          aria-hidden
                        />
                        <span className="truncate font-display text-xs font-semibold text-fg">
                          {client.label}
                        </span>
                      </div>

                      {client.alreadyConfigured ? (
                        <span className="inline-flex shrink-0 items-center rounded-[2px] border border-accent-border bg-accent-surface px-1.5 py-0.5 font-mono text-[10px] font-semibold text-accent">
                          ĐÃ GẮN ✓
                        </span>
                      ) : isDetectedOnMachine ? (
                        <span className="inline-flex shrink-0 items-center rounded-[2px] border border-info-border bg-info-surface px-1.5 py-0.5 font-mono text-[10px] font-semibold text-blue">
                          PHÁT HIỆN MÁY
                        </span>
                      ) : (
                        <span className="inline-flex shrink-0 items-center rounded-[2px] border border-border-soft bg-subtle px-1.5 py-0.5 font-mono text-[10px] font-semibold text-muted">
                          CHƯA CÀI
                        </span>
                      )}
                    </div>

                    <div
                      title={client.configPath}
                      className="mt-1 truncate font-mono text-[10px] text-muted"
                    >
                      {client.configPath}
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center justify-between gap-1.5 pt-0.5">
                    <span className="font-mono text-[10px] uppercase text-muted">
                      {client.kind === 'cli' ? 'CLI AGENT' : 'DESKTOP IDE'}
                    </span>

                    <div className="flex items-center gap-1.5">
                      {client.supportsNativeDeeplink && client.deeplinkUrl ? (
                        <a
                          href={client.deeplinkUrl}
                          title={`Mở ${client.label} qua giao thức Deeplink`}
                          className="inline-flex items-center gap-1 rounded-[4px] border border-border-soft bg-well px-1.5 py-1 font-mono text-[10px] text-blue no-underline transition-colors hover:border-info-border hover:bg-hover"
                        >
                          <ExternalLink size={11} aria-hidden />
                          <span>Mở</span>
                        </a>
                      ) : null}

                      <Button
                        variant={client.alreadyConfigured ? 'subtle' : 'primary'}
                        size="sm"
                        busy={isBusyThis}
                        disabled={installingTarget !== null}
                        onClick={() => void handleInstallClient(client)}
                      >
                        {client.alreadyConfigured ? (
                          <RefreshCw size={11} aria-hidden />
                        ) : (
                          <Zap size={11} aria-hidden />
                        )}
                        <span>{client.alreadyConfigured ? 'Cập nhật' : 'Gắn ngay'}</span>
                      </Button>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        </div>

        {/* ================= KHỐI B: WEB AI BRIDGE ================= */}
        <div className="flex min-w-0 flex-col gap-3 rounded-[6px] border border-border border-l-2 border-l-blue bg-well p-3 sm:p-3.5">
          <div className="flex flex-col gap-1">
            <div className="flex flex-wrap items-center justify-between gap-1.5">
              <span className="inline-flex items-center gap-1 rounded-[2px] border border-info-border bg-info-surface px-1.5 py-0.5 font-mono text-[10px] font-semibold tracking-wider text-blue">
                <Globe size={11} aria-hidden />
                <span>WEB AI BRIDGE · TỐI GIẢN THAO TÁC</span>
              </span>
              <span
                className={cx(
                  'rounded-[2px] border px-1.5 py-0.5 font-mono text-[10px] font-semibold',
                  props.isPublicTunnel
                    ? 'border-accent-border bg-accent-surface text-accent'
                    : 'border-warn-border bg-warn-surface text-warn',
                )}
              >
                {props.isPublicTunnel ? 'HTTPS PUBLIC LIVE' : 'LOOPBACK LOCAL'}
              </span>
            </div>
            <h4 className="m-0 font-display text-[13px] font-semibold text-fg sm:text-sm">
              Khối B — Gắn Nhanh Lên Web AI (Google Gemini · Claude.ai · ChatGPT)
            </h4>
          </div>

          {/* 1-Line Warning Action Bar when Public Tunnel is OFF */}
          {!props.isPublicTunnel && props.onRequestStartTunnel ? (
            <Banner tone="warn">
              <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
                <span className="min-w-0 text-xs text-secondary">
                  <strong className="text-warn">Cần HTTPS Public Tunnel:</strong> Các nền tảng Web AI đám mây không gọi được cổng nội bộ <Code className="text-[11px]">127.0.0.1</Code>.
                </span>
                <div className="shrink-0">
                  <Button
                    variant="primary"
                    size="sm"
                    onClick={props.onRequestStartTunnel}
                  >
                    <Globe size={12} aria-hidden />
                    <span>Bật HTTPS Tunnel ngay</span>
                  </Button>
                </div>
              </div>
            </Banner>
          ) : null}

          {/* Platform Card 1: Google Gemini Web */}
          <div className="flex min-w-0 flex-col gap-2.5 rounded-[6px] border border-accent-border bg-panel p-3">
            <div className="flex flex-wrap items-center justify-between gap-1.5">
              <div className="flex min-w-0 items-center gap-1.5">
                <Sparkles size={14} className="shrink-0 text-accent" aria-hidden />
                <span className="font-display text-xs font-semibold text-fg sm:text-[13px]">
                  Google Gemini Web
                </span>
              </div>
              <span className="rounded-[2px] border border-accent-border bg-accent-surface px-1.5 py-0.5 font-mono text-[10px] font-semibold text-accent tabular-nums">
                /mcp/gemini · &lt;=100 TOOLS
              </span>
            </div>

            <p className="m-0 text-xs leading-relaxed text-secondary">
              Tự động gom 390+ công cụ qua cổng <Code className="text-[11px] text-accent">/mcp/gemini</Code> (<Code className="text-[11px]">&lt;=100</Code> tools) để Gemini Web không bao giờ báo lỗi quá tải công cụ.
            </p>

            <div className="flex min-w-0 items-center justify-between gap-2 rounded-[4px] border border-border-soft bg-bg px-2.5 py-1.5">
              <Code
                title={effectiveGeminiMcpUrl}
                className="min-w-0 flex-1 truncate text-[11px] text-accent"
              >
                {effectiveGeminiMcpUrl}
              </Code>
              <button
                type="button"
                onClick={() =>
                  copyValue(
                    'launcher:gemini-endpoint',
                    effectiveGeminiMcpUrl,
                    'URL cổng /mcp/gemini',
                  )
                }
                title="Sao chép đường dẫn /mcp/gemini"
                className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-[4px] border border-border bg-panel px-2 py-1 font-mono text-[10px] text-secondary transition-colors hover:border-border-strong hover:bg-hover hover:text-fg"
              >
                {isCopied('launcher:gemini-endpoint') ? (
                  <Check size={11} className="text-accent" aria-hidden />
                ) : (
                  <Copy size={11} aria-hidden />
                )}
                <span>{isCopied('launcher:gemini-endpoint') ? 'Đã chép' : 'Copy'}</span>
              </button>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <Button
                variant="primary"
                size="sm"
                onClick={() => {
                  copyValue(
                    'launcher:gemini-launch',
                    effectiveGeminiCopyUrl,
                    'URL Gemini MCP (1-Link)',
                  );
                  openExternalTab(geminiLaunchUrl);
                }}
              >
                {isCopied('launcher:gemini-launch') ? (
                  <Check size={13} aria-hidden />
                ) : (
                  <Zap size={13} aria-hidden />
                )}
                <span>Copy URL Gemini + Mở Gemini</span>
                <ExternalLink size={12} aria-hidden />
              </Button>

              <button
                type="button"
                disabled={downloadingAsset !== null}
                onClick={() => void handleDownloadExtensionZip()}
                className="inline-flex cursor-pointer items-center gap-1.5 rounded-[4px] border border-border bg-raised px-2.5 py-1.5 font-sans text-xs font-medium text-fg transition-colors hover:border-border-strong hover:bg-hover disabled:cursor-not-allowed disabled:opacity-60"
              >
                <Download size={12} className="text-accent shrink-0" aria-hidden />
                <span>
                  {downloadingAsset === 'zip'
                    ? 'Đang tải Bridge (.zip)...'
                    : 'Tải Chrome/Edge Auto-Fill Bridge (.zip)'}
                </span>
              </button>

              <button
                type="button"
                aria-expanded={showBridgeGuide}
                onClick={() => {
                  const nextOpen = !showBridgeGuide;
                  setShowBridgeGuide(nextOpen);
                  if (nextOpen && !status?.webBridgeMaterialized) {
                    void handlePrepareUnpackedDir(false);
                  }
                }}
                className="inline-flex cursor-pointer items-center gap-1 rounded-[4px] border border-border-soft bg-well px-2 py-1.5 font-mono text-[10px] font-medium text-secondary transition-colors hover:border-border-strong hover:text-fg"
              >
                <FolderOpen size={11} className="text-blue shrink-0" aria-hidden />
                <span>{showBridgeGuide ? 'Ẩn hướng dẫn 5s' : 'Mở thư mục giải nén sẵn (5s)'}</span>
              </button>
            </div>

            {showBridgeGuide ? (
              <div className="grid gap-2 rounded-[4px] border border-border bg-well p-2.5 text-xs">
                <div className="flex items-start gap-2">
                  <span className="inline-flex shrink-0 items-center rounded-[2px] border border-border bg-panel px-1.5 py-0.5 font-mono text-[10px] font-semibold text-accent tabular-nums">
                    01
                  </span>
                  <div className="min-w-0 text-secondary">
                    Mở <Code className="text-[11px] text-fg">chrome://extensions</Code> (hoặc{' '}
                    <Code className="text-[11px] text-fg">edge://extensions</Code>) → bật{' '}
                    <strong className="text-fg">Developer mode</strong> → bấm{' '}
                    <strong className="text-fg">Load unpacked</strong>.
                  </div>
                </div>

                <div className="flex items-start gap-2">
                  <span className="inline-flex shrink-0 items-center rounded-[2px] border border-border bg-panel px-1.5 py-0.5 font-mono text-[10px] font-semibold text-accent tabular-nums">
                    02
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="text-secondary">
                      Dán thẳng đường dẫn thư mục tiện ích đã giải nén sẵn trên máy để tự điền cả 8 ô OAuth:
                    </div>
                    {status?.webBridgeUnpackedDir ? (
                      <div className="mt-1.5 flex flex-col gap-1.5 rounded-[4px] border border-border-soft bg-bg p-2 sm:flex-row sm:items-center sm:justify-between">
                        <div className="flex min-w-0 items-center gap-1.5">
                          <FolderOpen size={13} className="shrink-0 text-accent" aria-hidden />
                          <Code
                            title={status.webBridgeUnpackedDir}
                            className="min-w-0 truncate text-[11px] text-fg"
                          >
                            {status.webBridgeUnpackedDir}
                          </Code>
                        </div>
                        <div className="shrink-0">
                          <Button
                            variant={isCopied('launcher:unpacked-dir') ? 'primary' : 'subtle'}
                            size="sm"
                            busy={downloadingAsset === 'unpacked'}
                            onClick={() => void handlePrepareUnpackedDir(true)}
                          >
                            {isCopied('launcher:unpacked-dir') ? (
                              <Check size={12} aria-hidden />
                            ) : (
                              <Copy size={12} aria-hidden />
                            )}
                            <span>Copy đường dẫn thư mục giải nén sẵn</span>
                          </Button>
                        </div>
                      </div>
                    ) : null}

                    {status?.bookmarkletCode ? (
                      <div className="mt-1.5 flex flex-wrap items-center justify-between gap-1.5">
                        <span className="text-[11px] text-muted">
                          Hoặc dùng mã Bookmarklet tự điền không cần cài Extension:
                        </span>
                        <button
                          type="button"
                          onClick={() =>
                            copyValue(
                              'launcher:bookmarklet',
                              status.bookmarkletCode,
                              'mã Bookmarklet tự điền',
                            )
                          }
                          className="inline-flex cursor-pointer items-center gap-1 rounded-[4px] border border-border bg-panel px-2 py-0.5 font-mono text-[10px] text-secondary transition-colors hover:border-border-strong hover:text-fg"
                        >
                          {isCopied('launcher:bookmarklet') ? (
                            <Check size={11} className="text-accent" aria-hidden />
                          ) : (
                            <Copy size={11} aria-hidden />
                          )}
                          <span>Copy Bookmarklet</span>
                        </button>
                      </div>
                    ) : null}
                  </div>
                </div>
              </div>
            ) : null}
          </div>

          {/* Platform Card 2: Claude.ai Web */}
          <div className="flex min-w-0 flex-col gap-2 rounded-[6px] border border-border bg-panel p-3">
            <div className="flex flex-wrap items-center justify-between gap-1.5">
              <span className="font-display text-xs font-semibold text-fg sm:text-[13px]">
                Claude.ai Web (1-Ô URL Tự Động Khám Phá OAuth DCR)
              </span>
              <span className="rounded-[2px] border border-info-border bg-info-surface px-1.5 py-0.5 font-mono text-[10px] font-semibold text-blue">
                AUTO OAUTH DCR
              </span>
            </div>

            <p className="m-0 text-xs text-secondary">
              Chỉ cần dán 1 đường dẫn MCP duy nhất — Claude tự động khám phá OAuth 2.0 &amp; đăng ký phiên kết nối.
            </p>

            <div className="flex flex-wrap items-center justify-between gap-2">
              <Button
                variant="subtle"
                size="sm"
                onClick={() => {
                  copyValue('launcher:claude-url', effectiveMcpUrl, '1-Link MCP cho Claude.ai');
                  openExternalTab(claudeLaunchUrl);
                }}
              >
                {isCopied('launcher:claude-url') ? (
                  <Check size={13} className="text-accent" aria-hidden />
                ) : (
                  <Zap size={13} className="text-blue" aria-hidden />
                )}
                <span>Copy 1-Link &amp; Mở Claude Connectors</span>
                <ExternalLink size={12} aria-hidden />
              </Button>

              {effectiveApprovalPin ? (
                <button
                  type="button"
                  onClick={() =>
                    copyValue('launcher:claude-pin', effectiveApprovalPin, 'mã Approval PIN')
                  }
                  title="Bấm để sao chép mã Approval PIN"
                  className="inline-flex cursor-pointer items-center gap-1.5 rounded-[4px] border border-accent-border bg-accent-surface px-2 py-1 font-mono text-[11px] font-semibold text-accent tabular-nums transition-colors hover:bg-accent-deep"
                >
                  <span>PIN: {effectiveApprovalPin}</span>
                  {isCopied('launcher:claude-pin') ? (
                    <Check size={11} aria-hidden />
                  ) : (
                    <Copy size={11} aria-hidden />
                  )}
                </button>
              ) : null}
            </div>
          </div>

          {/* Platform Card 3: ChatGPT Web */}
          <div className="flex min-w-0 flex-col gap-2 rounded-[6px] border border-border bg-panel p-3">
            <div className="flex flex-wrap items-center justify-between gap-1.5">
              <span className="font-display text-xs font-semibold text-fg sm:text-[13px]">
                ChatGPT Web (1-Ô URL Connectors / Developer Mode)
              </span>
              <span className="rounded-[2px] border border-border-strong bg-subtle px-1.5 py-0.5 font-mono text-[10px] font-semibold text-secondary">
                DEV CONNECTORS
              </span>
            </div>

            <p className="m-0 text-xs text-secondary">
              Dán trực tiếp 1-Link MCP vào mục Connectors của ChatGPT rồi nhập mã PIN xác nhận khi cửa sổ uỷ quyền hiện lên.
            </p>

            <div className="flex flex-wrap items-center justify-between gap-2">
              <Button
                variant="subtle"
                size="sm"
                onClick={() => {
                  copyValue('launcher:chatgpt-url', effectiveMcpUrl, '1-Link MCP cho ChatGPT');
                  openExternalTab(chatgptLaunchUrl);
                }}
              >
                {isCopied('launcher:chatgpt-url') ? (
                  <Check size={13} className="text-accent" aria-hidden />
                ) : (
                  <Zap size={13} className="text-accent" aria-hidden />
                )}
                <span>Copy 1-Link &amp; Mở ChatGPT Connectors</span>
                <ExternalLink size={12} aria-hidden />
              </Button>

              {effectiveApprovalPin ? (
                <button
                  type="button"
                  onClick={() =>
                    copyValue('launcher:chatgpt-pin', effectiveApprovalPin, 'mã Approval PIN')
                  }
                  title="Sao chép mã PIN xác nhận cho ChatGPT OAuth"
                  className="inline-flex cursor-pointer items-center gap-1.5 rounded-[4px] border border-border bg-well px-2 py-1 font-mono text-[11px] text-secondary tabular-nums transition-colors hover:border-border-strong hover:text-fg"
                >
                  <span>Nhắc PIN:</span>
                  <strong className="text-accent">{effectiveApprovalPin}</strong>
                  {isCopied('launcher:chatgpt-pin') ? (
                    <Check size={11} className="text-accent" aria-hidden />
                  ) : (
                    <Copy size={11} aria-hidden />
                  )}
                </button>
              ) : null}
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}

export default OneClickMcpLauncher;
