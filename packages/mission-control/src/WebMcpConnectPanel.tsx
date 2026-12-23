import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type JSX,
  type ReactNode,
} from 'react';
import {
  Check,
  ChevronDown,
  Cloud,
  Copy,
  ExternalLink,
  Eye,
  EyeOff,
  Globe,
  KeyRound,
  LockOpen,
  Play,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Terminal,
  Wifi,
  WifiOff,
} from 'lucide-react';
import { api } from './api';
import { CloudflareQuickConnect } from './CloudflareQuickConnect';
import { CustomDomainDnsNoticeCard } from './cloudflare-ui-helpers';
import { OneClickMcpLauncher } from './OneClickMcpLauncher';
import { Banner, Button, Code, ErrorNote, cx, useToast } from './ui';

export interface TunnelReachabilitySnapshot {
  reachable: boolean;
  checkedUrl: string;
  hostname: string;
  resolvedIp?: string;
  resolvedViaDoh?: boolean;
  localDnsPending?: boolean;
  statusCode?: number;
  latencyMs: number;
  instanceId?: string;
  reason?: string;
  messageVi: string;
  messageEn: string;
}

export interface WebMcpConnectInfo {
  targetLabel: string;
  port: number;
  authMode: 'none' | 'token' | 'api-key' | 'oauth';
  allowPublicNoAuth?: boolean;
  fleetState?: 'running' | 'stopped' | 'starting' | 'stopping' | 'failed';
  baseUrl: string;
  isPublicTunnel: boolean;
  tunnelId?: string;
  tunnelKind?: 'quick' | 'named';
  tunnelState?: string;
  tunnelProvider?: string;
  tunnelLastError?: string;
  tunnelReachabilityWarning?: string;
  reachability?: TunnelReachabilitySnapshot;
  mcpEndpoint: string;
  geminiMcpEndpoint?: string;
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
  geminiSecretPathMcpUrl?: string;
  rawPublicNoAuthUrl?: string;
}

export interface WebMcpConnectPanelProps {
  fleetId?: string;
  publicUrl?: string;
  desktopSnippet?: string;
  onRequestStartTunnel?: () => void;
  onFleetMutated?: () => void;
  initialInfo?: WebMcpConnectInfo;
  defaultTab?: 'oauth' | 'noauth' | 'desktop';
}

export interface PublicNoAuthConsentCardProps {
  checked: boolean;
  onChange: (checked: boolean) => void;
  trustedHostEnabled: boolean;
}

type ConnectTabId = 'oauth' | 'noauth' | 'desktop';

interface AutoTunnelResponse {
  publicUrl?: string;
  url?: string;
  tunnel?: {
    publicUrl?: string;
    url?: string;
  };
}

function isTemporaryOrLoopbackOrigin(baseUrl: string, isPublicTunnel: boolean): boolean {
  if (!isPublicTunnel) return true;
  try {
    const host = new URL(baseUrl).hostname.toLowerCase();
    if (
      host === 'localhost' ||
      host === '127.0.0.1' ||
      host === '::1' ||
      host.endsWith('.trycloudflare.com') ||
      host.endsWith('.pinggy.link') ||
      host.endsWith('.pinggy.io') ||
      host.endsWith('.lhr.life') ||
      host.endsWith('.localhost.run') ||
      host.endsWith('.loca.lt') ||
      host.endsWith('.serveo.net') ||
      host.endsWith('.bore.pub') ||
      host.endsWith('.ngrok-free.app') ||
      host.endsWith('.ngrok.io')
    ) {
      return true;
    }
    return false;
  } catch {
    return true;
  }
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

function buildWebConnectUrl(
  basePath: string,
  publicUrl: string | undefined,
  verify: boolean,
): string {
  const params = new URLSearchParams();
  const trimmedPublicUrl = publicUrl?.trim();
  if (trimmedPublicUrl && trimmedPublicUrl.length > 0) {
    params.set('publicUrl', trimmedPublicUrl);
  }
  if (verify) {
    params.set('verify', '1');
  }
  const query = params.toString();
  return query.length > 0 ? `${basePath}?${query}` : basePath;
}

function resolveDefaultTab(
  info: WebMcpConnectInfo | null | undefined,
  defaultTab: ConnectTabId | undefined,
): ConnectTabId {
  if (defaultTab) {
    return defaultTab;
  }
  if (!info) {
    return 'oauth';
  }
  if (info.builtinOAuth) {
    return 'oauth';
  }
  if (info.secretPathMcpUrl || info.rawPublicNoAuthUrl) {
    return 'noauth';
  }
  return 'desktop';
}

function extractErrorMessage(err: unknown, fallback: string): string {
  if (err instanceof Error && err.message.trim().length > 0) {
    return err.message;
  }
  return fallback;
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
  const isMaskedSecret =
    Boolean(props.secretToggle) && !props.secretToggle?.revealed;
  const shownText = props.displayValue ?? props.value;
  const hoverTitle = isMaskedSecret
    ? 'Đang ẩn mật khẩu ứng dụng — bấm Show để xem hoặc bấm Copy để sao chép trực tiếp'
    : props.value;

  return (
    <div className="grid grid-cols-1 gap-2 rounded-[6px] border border-border bg-well px-3.5 py-2.5 transition-colors hover:border-border-strong sm:grid-cols-[210px_minmax(0,1fr)_auto] sm:items-center sm:gap-3">
      <div className="min-w-0">
        <div className="flex items-center gap-1.5">
          <span className="inline-flex shrink-0 items-center rounded-[4px] border border-border-soft bg-panel px-1.5 py-0.5 font-mono text-[10px] font-semibold text-accent">
            {props.stepNumber}
          </span>
          <span className="truncate font-sans text-xs font-semibold text-fg">
            {props.viLabel}
          </span>
        </div>
        <div className="mt-0.5 pl-7 font-sans text-[11px] text-muted">
          {props.enLabel}
        </div>
      </div>

      <div
        title={hoverTitle}
        className="min-w-0 truncate rounded-[4px] border border-border-soft bg-bg px-2.5 py-1.5 font-mono text-xs text-fg select-all"
      >
        {shownText}
      </div>

      <div className="flex shrink-0 items-center justify-end gap-1.5">
        {props.secretToggle ? (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={props.secretToggle.onToggle}
            title={
              props.secretToggle.revealed
                ? 'Ẩn mật khẩu ứng dụng (Hide)'
                : 'Hiện mật khẩu ứng dụng (Show)'
            }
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
          type="button"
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
            <Check size={13} className="text-accent" aria-hidden />
          ) : (
            <Copy size={13} aria-hidden />
          )}
          <span>{isCopied ? 'Đã chép' : 'Copy'}</span>
        </Button>
      </div>
    </div>
  );
}

interface StaticGuidanceRowProps {
  stepNumber: string;
  viLabel: string;
  enLabel: string;
  pill: ReactNode;
  tone?: 'muted' | 'accent';
}

function StaticGuidanceRow(props: StaticGuidanceRowProps): JSX.Element {
  return (
    <div className="grid grid-cols-1 gap-2 rounded-[6px] border border-border bg-well px-3.5 py-2.5 sm:grid-cols-[210px_minmax(0,1fr)] sm:items-center sm:gap-3">
      <div className="min-w-0">
        <div className="flex items-center gap-1.5">
          <span className="inline-flex shrink-0 items-center rounded-[4px] border border-border-soft bg-panel px-1.5 py-0.5 font-mono text-[10px] font-semibold text-muted">
            {props.stepNumber}
          </span>
          <span className="font-sans text-xs font-semibold text-fg">
            {props.viLabel}
          </span>
        </div>
        <div className="mt-0.5 pl-7 font-sans text-[11px] text-muted">
          {props.enLabel}
        </div>
      </div>

      <div className="min-w-0">
        <span
          className={cx(
            'inline-flex max-w-full flex-wrap items-center gap-1.5 rounded-[4px] border px-2.5 py-1 font-sans text-xs font-medium',
            props.tone === 'accent'
              ? 'border-accent-border bg-accent-surface text-accent'
              : 'border-border-soft bg-panel-2 text-secondary',
          )}
        >
          {props.pill}
        </span>
      </div>
    </div>
  );
}

interface StackedEndpointRowProps {
  label: string;
  codeHint: string;
  value: string;
  copyId: string;
  copiedKey: string | null;
  onCopy: (key: string, value: string, label: string) => void;
}

function StackedEndpointRow(props: StackedEndpointRowProps): JSX.Element {
  const isCopied = props.copiedKey === props.copyId;

  return (
    <div className="grid grid-cols-1 gap-1.5 rounded-[6px] border border-border-soft bg-well p-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="font-sans text-xs font-semibold text-fg">
            {props.label}
          </span>
          <Code className="text-[11px] text-muted">{props.codeHint}</Code>
        </div>

        <Button
          type="button"
          variant={isCopied ? 'primary' : 'subtle'}
          size="sm"
          onClick={() => props.onCopy(props.copyId, props.value, props.label)}
        >
          {isCopied ? (
            <Check size={13} className="text-accent" aria-hidden />
          ) : (
            <Copy size={13} aria-hidden />
          )}
          <span>{isCopied ? 'Đã chép' : 'Copy'}</span>
        </Button>
      </div>

      <div
        title={props.value}
        className="min-w-0 truncate rounded-[4px] border border-border-soft bg-bg px-2.5 py-1.5 font-mono text-xs text-fg select-all"
      >
        {props.value}
      </div>
    </div>
  );
}

export function WebMcpConnectPanel(props: WebMcpConnectPanelProps): JSX.Element {
  const toast = useToast();

  const [info, setInfo] = useState<WebMcpConnectInfo | null>(
    () => props.initialInfo ?? null,
  );
  const [loading, setLoading] = useState<boolean>(() => !props.initialInfo);
  const [error, setError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [verifyingReachability, setVerifyingReachability] =
    useState<boolean>(false);
  const [startingFleet, setStartingFleet] = useState<boolean>(false);
  const [switchingTunnel, setSwitchingTunnel] = useState<boolean>(false);
  const [localPublicUrlOverride, setLocalPublicUrlOverride] = useState<
    string | undefined
  >(undefined);
  const [showCloudflareWizard, setShowCloudflareWizard] =
    useState<boolean>(false);
  const [activeTab, setActiveTab] = useState<ConnectTabId>(() =>
    resolveDefaultTab(props.initialInfo, props.defaultTab),
  );
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [showClientSecret, setShowClientSecret] = useState<boolean>(false);

  const userPickedTabRef = useRef<boolean>(Boolean(props.defaultTab));
  const requestSeqRef = useRef<number>(0);
  const verifySeqRef = useRef<number>(0);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const trimmedFleetId = useMemo(() => {
    const raw = props.fleetId?.trim();
    return raw && raw.length > 0 ? raw : undefined;
  }, [props.fleetId]);

  const basePath = useMemo(
    () =>
      trimmedFleetId
        ? `/fleet/${encodeURIComponent(trimmedFleetId)}/web-connect`
        : '/web-connect',
    [trimmedFleetId],
  );

  const effectivePublicUrl = localPublicUrlOverride ?? props.publicUrl;

  useEffect(() => {
    setLocalPublicUrlOverride(undefined);
  }, [props.fleetId, props.publicUrl]);

  useEffect(() => {
    userPickedTabRef.current = Boolean(props.defaultTab);
    setShowClientSecret(false);
    setShowCloudflareWizard(false);
    setActionError(null);
    if (props.defaultTab) {
      setActiveTab(props.defaultTab);
    }
  }, [props.defaultTab, props.fleetId]);

  useEffect(() => {
    return () => {
      requestSeqRef.current += 1;
      verifySeqRef.current += 1;
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const runReachabilityCheck = useCallback(
    async (options?: {
      publicUrlOverride?: string;
      notifyToast?: boolean;
    }): Promise<void> => {
      const vSeq = ++verifySeqRef.current;
      setVerifyingReachability(true);

      const urlToCheck = buildWebConnectUrl(
        basePath,
        options?.publicUrlOverride ?? effectivePublicUrl,
        true,
      );

      try {
        const verified = await api<WebMcpConnectInfo>(urlToCheck, {
          sensitive: true,
        });
        if (vSeq !== verifySeqRef.current) {
          return;
        }
        setInfo(verified);

        if (options?.notifyToast) {
          if (verified.reachability?.reachable) {
            toast(
              'success',
              `Tunnel hoạt động tốt (${verified.reachability.latencyMs}ms).`,
            );
          } else if (verified.reachability) {
            toast('error', verified.reachability.messageVi);
          } else {
            toast('success', 'Đã cập nhật trạng thái đường dẫn kết nối.');
          }
        }
      } catch (err: unknown) {
        if (vSeq !== verifySeqRef.current) {
          return;
        }
        if (options?.notifyToast) {
          const msg = extractErrorMessage(
            err,
            'Không thể kiểm tra trạng thái kết nối Internet của Public Tunnel.',
          );
          setActionError(msg);
          toast('error', msg);
        }
      } finally {
        if (vSeq === verifySeqRef.current) {
          setVerifyingReachability(false);
        }
      }
    },
    [basePath, effectivePublicUrl, toast],
  );

  const fetchConnectInfo = useCallback(
    async (options?: {
      forceVerify?: boolean;
      publicUrlOverride?: string;
    }): Promise<void> => {
      const seq = ++requestSeqRef.current;
      verifySeqRef.current += 1;
      setVerifyingReachability(false);
      setLoading(true);
      setError(null);

      const targetPublicUrl = options?.publicUrlOverride ?? effectivePublicUrl;
      const requestUrl = buildWebConnectUrl(basePath, targetPublicUrl, false);

      try {
        const result = await api<WebMcpConnectInfo>(requestUrl, {
          sensitive: true,
        });
        if (seq !== requestSeqRef.current) {
          return;
        }

        setInfo(result);
        if (!userPickedTabRef.current) {
          setActiveTab(resolveDefaultTab(result, props.defaultTab));
        }

        if (
          result.isPublicTunnel &&
          (!result.reachability || options?.forceVerify)
        ) {
          void runReachabilityCheck({
            publicUrlOverride: targetPublicUrl,
            notifyToast: false,
          });
        }
      } catch (err: unknown) {
        if (seq !== requestSeqRef.current) {
          return;
        }
        const msg = extractErrorMessage(
          err,
          'Không thể tải thông tin kết nối Web MCP. Vui lòng kiểm tra trạng thái máy chủ.',
        );
        setError(msg);
      } finally {
        if (seq === requestSeqRef.current) {
          setLoading(false);
        }
      }
    },
    [basePath, effectivePublicUrl, props.defaultTab, runReachabilityCheck],
  );

  useEffect(() => {
    void fetchConnectInfo();
  }, [fetchConnectInfo]);

  const handleStartFleet = useCallback(async (): Promise<void> => {
    if (!trimmedFleetId) {
      return;
    }
    setStartingFleet(true);
    setActionError(null);

    try {
      await api(`/fleet/${encodeURIComponent(trimmedFleetId)}/start`, {
        method: 'POST',
      });
      props.onFleetMutated?.();
      toast('success', 'Đã bật máy chủ Fleet thành công.');
      await fetchConnectInfo({ forceVerify: true });
    } catch (err: unknown) {
      const msg = extractErrorMessage(
        err,
        'Không thể khởi động máy chủ Fleet. Vui lòng kiểm tra cấu hình cổng hoặc nhật ký hệ thống.',
      );
      setActionError(msg);
      toast('error', msg);
    } finally {
      setStartingFleet(false);
    }
  }, [fetchConnectInfo, props, toast, trimmedFleetId]);

  const handleAutoStartOrSwitchTunnel = useCallback(async (): Promise<void> => {
    if (!info) {
      return;
    }
    setSwitchingTunnel(true);
    setActionError(null);

    try {
      let nextPublicUrl: string | undefined;

      if (trimmedFleetId) {
        const autoRes = await api<AutoTunnelResponse>(
          `/fleet/${encodeURIComponent(trimmedFleetId)}/tunnel/auto`,
          { method: 'POST' },
        );
        nextPublicUrl =
          autoRes?.publicUrl ??
          autoRes?.url ??
          autoRes?.tunnel?.publicUrl ??
          autoRes?.tunnel?.url;
      } else {
        if (info.tunnelId) {
          try {
            await api(`/tunnels/${encodeURIComponent(info.tunnelId)}/stop`, {
              method: 'POST',
            });
          } catch {
            try {
              await api(`/tunnels/${encodeURIComponent(info.tunnelId)}`, {
                method: 'DELETE',
              });
            } catch {
              // Ignore cleanup failures when replacing an unreachable tunnel
            }
          }
        }
        const created = await api<AutoTunnelResponse>('/tunnels', {
          method: 'POST',
          body: { targetPort: info.port, provider: 'auto' },
        });
        nextPublicUrl =
          created?.publicUrl ??
          created?.url ??
          created?.tunnel?.publicUrl ??
          created?.tunnel?.url;
      }

      const cleanNextUrl = nextPublicUrl?.trim();
      if (cleanNextUrl && cleanNextUrl.length > 0) {
        setLocalPublicUrlOverride(cleanNextUrl);
      }

      props.onFleetMutated?.();
      toast('success', 'Đã kích hoạt Smart Auto HTTPS Tunnel thành công.');
      await fetchConnectInfo({
        forceVerify: true,
        publicUrlOverride: cleanNextUrl,
      });
    } catch (err: unknown) {
      const msg = extractErrorMessage(
        err,
        'Không thể tự động bật hoặc đổi cổng Public Tunnel. Hãy thử chọn nhà cung cấp thủ công.',
      );
      setActionError(msg);
      toast('error', msg);
    } finally {
      setSwitchingTunnel(false);
    }
  }, [fetchConnectInfo, info, props, toast, trimmedFleetId]);

  const handleManualVerify = useCallback((): void => {
    setActionError(null);
    void runReachabilityCheck({ notifyToast: true });
  }, [runReachabilityCheck]);

  const [flushingDns, setFlushingDns] = useState<boolean>(false);
  const handleFlushDnsAndVerify = useCallback(async (): Promise<void> => {
    setFlushingDns(true);
    setActionError(null);
    try {
      await api('/tunnels/flush-dns', { method: 'POST', sensitive: true });
    } catch {
      // Best-effort OS DNS cache flush before re-verifying reachability
    } finally {
      setFlushingDns(false);
    }
    await runReachabilityCheck({ notifyToast: true });
  }, [runReachabilityCheck]);

  const handleCopy = useCallback(
    (key: string, value: string, label: string): void => {
      const markCopied = (): void => {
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

  const selectTab = (tab: ConnectTabId): void => {
    userPickedTabRef.current = true;
    setActiveTab(tab);
  };

  const resolvedDesktopSnippet = useMemo(() => {
    if (props.desktopSnippet && props.desktopSnippet.trim().length > 0) {
      if (localPublicUrlOverride && info) {
        const cleanOverride = `${localPublicUrlOverride.replace(/\/+$/, '')}/mcp`;
        const oldCandidates = [
          props.publicUrl ? `${props.publicUrl.replace(/\/+$/, '')}/mcp` : '',
          `http://127.0.0.1:${info.port}/mcp`,
        ].filter((u) => u.length > 0);
        let patched = props.desktopSnippet;
        for (const oldUrl of oldCandidates) {
          if (patched.includes(oldUrl)) {
            patched = patched.replaceAll(oldUrl, cleanOverride);
          }
        }
        return patched;
      }
      return props.desktopSnippet;
    }
    if (!info) {
      return '';
    }
    return buildFallbackDesktopSnippet(info);
  }, [info, localPublicUrlOverride, props.desktopSnippet, props.publicUrl]);

  /* ---------- Loading Skeleton (zero outer card clutter) ---------- */
  if (loading && !info) {
    return (
      <section
        aria-busy="true"
        aria-live="polite"
        className="grid min-w-0 gap-4 font-sans text-fg"
      >
        <div className="flex items-center justify-between gap-3 border-b border-border-soft pb-3">
          <div className="flex items-center gap-2.5">
            <div className="h-8 w-8 rounded-[6px] border border-border bg-raised animate-pulse" />
            <div className="grid gap-1.5">
              <div className="h-3.5 w-44 rounded-[4px] bg-raised animate-pulse" />
              <div className="h-2.5 w-60 rounded-[4px] bg-well animate-pulse" />
            </div>
          </div>
          <span className="font-mono text-[11px] text-muted">
            SYNCING WEB MCP...
          </span>
        </div>

        <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
          <div className="h-12 rounded-[6px] border border-border-soft bg-raised animate-pulse" />
          <div className="h-12 rounded-[6px] border border-border-soft bg-panel-2 animate-pulse" />
          <div className="h-12 rounded-[6px] border border-border-soft bg-panel-2 animate-pulse" />
        </div>

        <div className="grid gap-2">
          <div className="h-12 rounded-[6px] border border-border-soft bg-well animate-pulse" />
          <div className="h-12 rounded-[6px] border border-border-soft bg-well animate-pulse" />
          <div className="h-12 rounded-[6px] border border-border-soft bg-well animate-pulse" />
        </div>
      </section>
    );
  }

  /* ---------- Error State (without cached data) ---------- */
  if (error && !info) {
    const failedUrl = buildWebConnectUrl(basePath, effectivePublicUrl, false);
    return (
      <section className="grid min-w-0 gap-4 font-sans text-fg">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border-soft pb-3">
          <div className="min-w-0">
            <h3 className="m-0 font-display text-sm font-semibold text-fg">
              Không thể tải thông số kết nối Web AI &amp; MCP
            </h3>
            <p className="m-0 mt-1 text-xs text-secondary">
              Điểm cuối cấu hình <Code>{failedUrl}</Code> hiện chưa phản hồi.
            </p>
          </div>
          <Button
            type="button"
            variant="primary"
            size="sm"
            busy={loading}
            onClick={() => void fetchConnectInfo({ forceVerify: true })}
          >
            <RefreshCw size={13} aria-hidden />
            <span>Làm mới</span>
          </Button>
        </div>
        <ErrorNote message={error} />
      </section>
    );
  }

  if (!info) {
    return (
      <section className="grid min-w-0 gap-4 font-sans text-fg">
        <ErrorNote message="Không nhận được dữ liệu cấu hình Web MCP từ máy chủ." />
      </section>
    );
  }

  const builtinOAuth = info.builtinOAuth;
  const reachability = info.reachability;
  const isFleetNotRunning = Boolean(
    trimmedFleetId && info.fleetState && info.fleetState !== 'running',
  );
  const isEphemeralOrLoopback = isTemporaryOrLoopbackOrigin(
    info.baseUrl,
    info.isPublicTunnel,
  );
  const canExposePublicly =
    info.authMode !== 'none' || info.allowPublicNoAuth === true;

  const tabs: ReadonlyArray<{
    id: ConnectTabId;
    label: string;
    badge?: string;
    Icon: typeof ShieldCheck;
  }> = [
    {
      id: 'oauth',
      label: 'OAuth 2.0 (Gemini / Web AI)',
      badge: '1-CLICK',
      Icon: ShieldCheck,
    },
    {
      id: 'noauth',
      label: 'Chế độ "Không" (1-Link)',
      badge: info.secretPathMcpUrl ? 'SECRET URL' : 'NO AUTH',
      Icon: LockOpen,
    },
    {
      id: 'desktop',
      label: 'IDE / Desktop JSON',
      Icon: Terminal,
    },
  ];

  return (
    <section className="grid min-w-0 gap-4 font-sans text-fg">
      {/* Alert #1 — Stopped Fleet Guard */}
      {isFleetNotRunning ? (
        <Banner tone="danger">
          <div className="grid gap-2.5">
            <div className="flex items-start gap-2">
              <ShieldAlert
                size={15}
                className="mt-0.5 shrink-0 text-danger"
                aria-hidden
              />
              <div className="min-w-0">
                <div className="font-display text-xs font-semibold text-danger-soft sm:text-[13px]">
                  {`Máy chủ Fleet đang ở trạng thái "${info.fleetState}" — Cần bật lên trước khi kết nối Gemini / Web AI!`}
                </div>
                <p className="m-0 mt-1 text-xs leading-relaxed text-fg">
                  Cổng nội bộ <Code>{`:${info.port}`}</Code> hiện chưa lắng nghe
                  nên mọi đường dẫn Public Tunnel hay OAuth 2.0 sẽ báo lỗi không
                  truy cập được.
                </p>
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                variant="primary"
                size="sm"
                busy={startingFleet}
                onClick={() => void handleStartFleet()}
              >
                <Play size={13} aria-hidden />
                <span>Bật máy chủ Fleet ngay</span>
              </Button>
            </div>
          </div>
        </Banner>
      ) : null}

      {/* Header Telemetry & Quick Self-Check Controls */}
      <header className="flex flex-col gap-2.5 border-b border-border-soft pb-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="m-0 font-display text-sm font-semibold tracking-tight text-fg sm:text-base">
              {info.targetLabel}
            </h3>
            <span className="inline-flex items-center rounded-[4px] border border-border bg-well px-2 py-0.5 font-mono text-[11px] text-secondary">
              :{info.port}
            </span>
            <span className="inline-flex items-center rounded-[4px] border border-border bg-raised px-2 py-0.5 font-mono text-[10px] font-semibold tracking-wide text-blue">
              {formatAuthModeBadge(info.authMode)}
            </span>
            {info.fleetState ? (
              <span
                className={cx(
                  'inline-flex items-center rounded-[4px] border px-2 py-0.5 font-mono text-[10px] font-semibold uppercase',
                  info.fleetState === 'running'
                    ? 'border-accent-border bg-accent-surface text-accent'
                    : 'border-danger-border bg-danger-surface text-danger-soft',
                )}
              >
                FLEET: {info.fleetState}
              </span>
            ) : null}
            {info.isPublicTunnel ? (
              <span className="inline-flex items-center gap-1 rounded-[4px] border border-accent-border bg-accent-surface px-2 py-0.5 font-mono text-[10px] font-semibold text-accent">
                <Wifi size={11} aria-hidden />
                <span>
                  PUBLIC HTTPS
                  {info.tunnelProvider
                    ? ` · ${info.tunnelProvider.toUpperCase()}`
                    : ''}
                </span>
              </span>
            ) : (
              <span className="inline-flex items-center gap-1 rounded-[4px] border border-warn-border bg-warn-surface px-2 py-0.5 font-mono text-[10px] font-semibold text-warn">
                <Globe size={11} aria-hidden />
                <span>LOOPBACK ONLY</span>
              </span>
            )}
          </div>

          <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted">
            <span>Origin:</span>
            <Code className="max-w-full truncate text-[11px] text-secondary">
              {info.baseUrl}
            </Code>
            {verifyingReachability ? (
              <span className="inline-flex items-center gap-1 font-sans text-[11px] text-blue">
                <RefreshCw size={11} className="animate-spin" aria-hidden />
                <span>Đang kiểm tra kết nối Internet thật...</span>
              </span>
            ) : null}
            {info.allowPublicNoAuth ? (
              <span className="inline-flex items-center rounded-[4px] border border-warn-border bg-warn-surface px-1.5 py-0.5 font-mono text-[10px] text-warn">
                PUBLIC NO-AUTH UNLOCKED
              </span>
            ) : null}
          </div>
        </div>

        <div className="flex shrink-0 flex-wrap items-center gap-1.5 self-end sm:self-center">
          {info.isPublicTunnel ? (
            <Button
              type="button"
              variant="subtle"
              size="sm"
              busy={verifyingReachability}
              onClick={handleManualVerify}
              title="Kiểm tra phân giải DNS và kết nối HTTPS thực tế tới Public Tunnel"
            >
              <Wifi size={13} aria-hidden />
              <span>Kiểm tra link</span>
            </Button>
          ) : null}

          <Button
            type="button"
            variant="ghost"
            size="sm"
            busy={loading}
            onClick={() => void fetchConnectInfo({ forceVerify: true })}
            title="Làm mới thông tin kết nối và kiểm tra lại đường truyền"
          >
            <RefreshCw size={13} aria-hidden />
            <span>Làm mới</span>
          </Button>
        </div>
      </header>

      {error ? <ErrorNote message={error} /> : null}
      {actionError ? <ErrorNote message={actionError} /> : null}

      {/* Alert #2 — Live Public Tunnel Reachability Card */}
      {!info.isPublicTunnel ? (
        <Banner tone="warn">
          <div className="grid gap-2.5">
            <div className="flex items-start gap-2">
              <WifiOff
                size={15}
                className="mt-0.5 shrink-0 text-warn"
                aria-hidden
              />
              <div className="min-w-0">
                <div className="font-display text-xs font-semibold text-warn sm:text-[13px]">
                  Cần bật HTTPS Public Tunnel để kết nối Gemini, Claude Web
                  &amp; ChatGPT
                </div>
                <p className="m-0 mt-1 text-xs leading-relaxed text-secondary">
                  Các dịch vụ AI trên đám mây không thể gọi vào địa chỉ nội bộ{' '}
                  <Code>{`127.0.0.1:${info.port}`}</Code> trên máy bạn và bắt
                  buộc cần một đường dẫn công khai chuẩn <Code>https://</Code>.
                  {info.tunnelLastError
                    ? ` (Lỗi Tunnel gần nhất: ${info.tunnelLastError})`
                    : ''}
                </p>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                variant="primary"
                size="sm"
                busy={switchingTunnel}
                onClick={() => void handleAutoStartOrSwitchTunnel()}
              >
                <Sparkles size={13} aria-hidden />
                <span>Bật Smart Auto HTTPS Tunnel (1-Chạm)</span>
              </Button>
              {props.onRequestStartTunnel ? (
                <Button
                  type="button"
                  variant="subtle"
                  size="sm"
                  onClick={props.onRequestStartTunnel}
                >
                  Chọn nhà cung cấp thủ công…
                </Button>
              ) : null}
            </div>
          </div>
        </Banner>
      ) : verifyingReachability ? (
        <div
          role="status"
          aria-live="polite"
          className="flex flex-wrap items-center justify-between gap-2 rounded-[6px] border border-info-border bg-info-surface px-3.5 py-2.5"
        >
          <div className="flex min-w-0 items-center gap-2 text-xs text-fg">
            <RefreshCw
              size={14}
              className="shrink-0 animate-spin text-blue"
              aria-hidden
            />
            <span className="font-medium">
              Đang kiểm tra phân giải DNS &amp; phản hồi HTTPS thực tế từ máy
              bạn...
            </span>
          </div>
          <Code className="max-w-full truncate text-[11px] text-secondary">
            {info.baseUrl}
          </Code>
        </div>
      ) : (!isEphemeralOrLoopback || info.tunnelKind === 'named') &&
        reachability &&
        (reachability.localDnsPending === true || !reachability.reachable) ? (
        <CustomDomainDnsNoticeCard
          baseUrl={info.baseUrl}
          hostname={
            reachability.hostname ||
            (() => {
              try {
                return new URL(info.baseUrl).hostname;
              } catch {
                return info.baseUrl;
              }
            })()
          }
          port={info.port}
          statusCode={reachability.statusCode}
          latencyMs={reachability.latencyMs}
          resolvedIp={reachability.resolvedIp}
          localDnsPending={reachability.localDnsPending}
          reachable={reachability.reachable}
          reason={reachability.reason}
          messageVi={reachability.messageVi}
          flushingDns={flushingDns}
          verifying={verifyingReachability}
          switchingTunnel={switchingTunnel}
          onFlushDnsAndVerify={() => void handleFlushDnsAndVerify()}
          onVerifyOnly={handleManualVerify}
          onFallbackAutoTunnel={() => void handleAutoStartOrSwitchTunnel()}
          onOpenTunnelPicker={props.onRequestStartTunnel}
        />
      ) : reachability?.reachable === true ? (
        <div className="grid gap-2 rounded-[6px] border border-accent-border bg-accent-surface px-3.5 py-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="inline-flex flex-wrap items-center gap-1.5 font-mono text-xs font-semibold text-accent">
              {`✓ TUNNEL HOẠT ĐỘNG TỐT · ${info.baseUrl.startsWith('https:') ? 'HTTPS' : 'HTTP'} ${reachability.statusCode ?? 200} (${reachability.latencyMs}ms)`}
            </span>
            <span className="font-mono text-[11px] text-secondary">
              {info.tunnelProvider
                ? info.tunnelProvider.toUpperCase()
                : 'PUBLIC TUNNEL'}
              {reachability.resolvedIp
                ? ` · DNS ${reachability.resolvedIp}`
                : ''}
            </span>
          </div>

          <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
            <div
              title={info.baseUrl}
              className="min-w-0 truncate font-mono text-xs text-fg select-all"
            >
              {info.baseUrl}
            </div>

            <div className="flex shrink-0 flex-wrap items-center gap-1.5">
              <a
                href={info.baseUrl}
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center gap-1 rounded-[4px] border border-border bg-panel px-2.5 py-1 font-sans text-xs font-medium text-fg no-underline transition-colors hover:border-border-strong hover:bg-raised"
              >
                <span>Mở trang kiểm tra ↗</span>
                <ExternalLink size={12} aria-hidden />
              </a>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                busy={verifyingReachability}
                onClick={handleManualVerify}
              >
                Kiểm tra lại
              </Button>
              {props.onRequestStartTunnel ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={props.onRequestStartTunnel}
                >
                  Đổi cổng khác
                </Button>
              ) : null}
            </div>
          </div>
        </div>
      ) : reachability && !reachability.reachable ? (
        <Banner tone="danger">
          <div className="grid gap-2.5">
            <div className="flex items-start gap-2">
              <ShieldAlert
                size={15}
                className="mt-0.5 shrink-0 text-danger"
                aria-hidden
              />
              <div className="min-w-0">
                <div className="font-display text-xs font-semibold text-danger-soft sm:text-[13px]">
                  Đường dẫn Public Tunnel hiện không phản hồi trên Internet!
                </div>
                <p className="m-0 mt-1 text-xs leading-relaxed text-fg">
                  {reachability.messageVi}
                </p>
                <div className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 font-mono text-[11px] text-muted">
                  <span>Host: {reachability.hostname}</span>
                  {reachability.reason ? (
                    <span>{`· Lỗi: ${reachability.reason}`}</span>
                  ) : null}
                  {typeof reachability.statusCode === 'number' ? (
                    <span>{`· HTTP ${reachability.statusCode}`}</span>
                  ) : null}
                  {info.tunnelLastError ? (
                    <span>{`· ${info.tunnelLastError}`}</span>
                  ) : null}
                </div>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                variant="primary"
                size="sm"
                busy={switchingTunnel}
                onClick={() => void handleAutoStartOrSwitchTunnel()}
              >
                <Sparkles size={13} aria-hidden />
                <span>Tự động đổi sang cổng Tunnel khác hoạt động ngay</span>
              </Button>
              <Button
                type="button"
                variant="subtle"
                size="sm"
                busy={verifyingReachability}
                onClick={handleManualVerify}
              >
                Kiểm tra lại
              </Button>
              {props.onRequestStartTunnel ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={props.onRequestStartTunnel}
                >
                  Chọn nhà cung cấp thủ công…
                </Button>
              ) : null}
            </div>
          </div>
        </Banner>
      ) : (
        <div className="flex flex-col gap-2 rounded-[6px] border border-border bg-well px-3.5 py-2.5 sm:flex-row sm:items-center sm:justify-between">
          <div className="min-w-0">
            <div className="font-sans text-xs font-semibold text-fg">
              Public HTTPS Tunnel đang bật
            </div>
            <div
              title={info.baseUrl}
              className="mt-0.5 truncate font-mono text-xs text-secondary select-all"
            >
              {info.baseUrl}
            </div>
          </div>
          <div className="flex shrink-0 flex-wrap items-center gap-1.5">
            <a
              href={info.baseUrl}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1 rounded-[4px] border border-border bg-panel px-2.5 py-1 font-sans text-xs font-medium text-fg no-underline transition-colors hover:border-border-strong hover:bg-raised"
            >
              <span>Mở trang kiểm tra ↗</span>
              <ExternalLink size={12} aria-hidden />
            </a>
            <Button
              type="button"
              variant="subtle"
              size="sm"
              busy={verifyingReachability}
              onClick={handleManualVerify}
            >
              Kiểm tra link
            </Button>
            {props.onRequestStartTunnel ? (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={props.onRequestStartTunnel}
              >
                Đổi cổng khác
              </Button>
            ) : null}
          </div>
        </div>
      )}

      {/* Fixed Custom Domain Upgrade / Quick-Switch Bar */}
      {canExposePublicly ? (
        <div
          className={cx(
            'grid gap-3 rounded-[6px] border px-3.5 py-2.5 min-w-0 transition-colors',
            isEphemeralOrLoopback
              ? 'border-border-strong bg-subtle'
              : 'border-accent-border bg-well',
          )}
        >
          <div className="flex flex-wrap items-center justify-between gap-2.5 min-w-0">
            <div className="flex items-start gap-2 min-w-0">
              <Cloud
                size={15}
                className={cx(
                  'mt-0.5 shrink-0',
                  isEphemeralOrLoopback ? 'text-blue' : 'text-accent',
                )}
                aria-hidden="true"
              />
              <div className="min-w-0">
                <div className="font-display text-xs font-semibold text-fg">
                  {isEphemeralOrLoopback
                    ? 'Tên miền HTTPS cố định vĩnh viễn — Không phải nhập lại OAuth trên Gemini khi tắt máy'
                    : 'Đang chạy tên miền HTTPS cố định riêng'}
                </div>
                <p className="m-0 mt-0.5 text-[11px] text-secondary leading-snug break-words">
                  {isEphemeralOrLoopback
                    ? info.isPublicTunnel
                      ? 'Đường dẫn tạm thời đổi mỗi lần khởi động lại máy. Gắn domain Cloudflare riêng để cố định trọn bộ thông số 01→08 mãi mãi.'
                      : 'Có sẵn tên miền trên Cloudflare? Gắn trực tiếp ngay tại đây để tự sinh thông số HTTPS 01→08 cố định.'
                    : `Mọi thông số OAuth 01→08 và Secret URL bên dưới đều gắn cố định theo ${info.baseUrl}.`}
                </p>
              </div>
            </div>

            <Button
              type="button"
              size="sm"
              variant={showCloudflareWizard ? 'ghost' : isEphemeralOrLoopback ? 'primary' : 'subtle'}
              onClick={() => setShowCloudflareWizard((prev) => !prev)}
              className="shrink-0"
            >
              <Cloud size={13} aria-hidden="true" />
              <span>
                {showCloudflareWizard
                  ? 'Thu gọn cài đặt Cloudflare'
                  : isEphemeralOrLoopback
                    ? 'Gắn tên miền riêng cố định (Cloudflare 1-Chạm / Zero Trust eyJh…)'
                    : 'Đổi tên miền Cloudflare cố định'}
              </span>
            </Button>
          </div>

          {showCloudflareWizard ? (
            <div className="pt-2.5 border-t border-border-soft min-w-0 animate-fade-in">
              <CloudflareQuickConnect
                compact
                fleetId={trimmedFleetId}
                contextName={info.targetLabel}
                targetPort={info.port}
                onCfMutated={() => props.onFleetMutated?.()}
                onTunnelStarted={(newPublicUrl) => {
                  const cleanUrl = newPublicUrl.trim().replace(/\/+$/, '');
                  setLocalPublicUrlOverride(cleanUrl);
                  setShowCloudflareWizard(false);
                  props.onFleetMutated?.();
                  void fetchConnectInfo({
                    forceVerify: true,
                    publicUrlOverride: cleanUrl,
                  });
                }}
              />
            </div>
          ) : null}
        </div>
      ) : null}

      {/* Wave 6: 1-Click Auto-Connect Command Deck (Desktop IDEs/CLIs + Web AI Auto-Fill Bridge) */}
      <OneClickMcpLauncher
        fleetId={trimmedFleetId}
        publicUrl={effectivePublicUrl}
        mcpEndpoint={info.mcpEndpoint}
        secretPathMcpUrl={info.secretPathMcpUrl}
        geminiSecretPathMcpUrl={info.geminiSecretPathMcpUrl}
        approvalPin={builtinOAuth?.approvalPin}
        isPublicTunnel={info.isPublicTunnel}
        onRequestStartTunnel={props.onRequestStartTunnel}
        onCopyField={handleCopy}
        copiedKey={copiedKey}
      />

      {/* 3 Clean Segmented Tabs — Zero Label Truncation at 768px–820px */}
      <div
        role="tablist"
        aria-label="Phương thức kết nối Web AI & MCP"
        className="grid grid-cols-1 gap-2 sm:grid-cols-3"
      >
        {tabs.map((tab) => {
          const selected = activeTab === tab.id;
          const Icon = tab.Icon;
          return (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={selected}
              onClick={() => selectTab(tab.id)}
              className={cx(
                'flex cursor-pointer items-center justify-between gap-2 rounded-[6px] border px-3 py-2 text-left transition-colors sm:flex-col sm:items-start sm:justify-between sm:gap-1.5 min-w-0',
                selected
                  ? 'border-accent-border bg-accent-surface text-fg'
                  : 'border-border bg-well text-secondary hover:border-border-strong hover:bg-raised hover:text-fg',
              )}
            >
              <div className="flex items-center gap-2 sm:w-full sm:justify-between">
                <Icon
                  size={14}
                  className={cx(
                    'shrink-0',
                    selected ? 'text-accent' : 'text-muted',
                  )}
                  aria-hidden
                />
                {tab.badge ? (
                  <span
                    className={cx(
                      'hidden rounded-[4px] border px-1.5 py-0.5 font-mono text-[9px] font-semibold tracking-wider sm:inline-flex',
                      selected
                        ? 'border-accent-border bg-accent-deep text-accent'
                        : 'border-border-soft bg-panel text-muted',
                    )}
                  >
                    {tab.badge}
                  </span>
                ) : null}
              </div>

              <span className="font-sans text-xs font-semibold leading-snug">
                {tab.label}
              </span>

              {tab.badge ? (
                <span
                  className={cx(
                    'inline-flex shrink-0 rounded-[4px] border px-1.5 py-0.5 font-mono text-[9px] font-semibold tracking-wider sm:hidden',
                    selected
                      ? 'border-accent-border bg-accent-deep text-accent'
                      : 'border-border-soft bg-panel text-muted',
                  )}
                >
                  {tab.badge}
                </span>
              ) : null}
            </button>
          );
        })}
      </div>

      {/* TAB 1: OAuth 2.0 (Gemini / Web AI) */}
      {activeTab === 'oauth' ? (
        builtinOAuth ? (
          <div role="tabpanel" className="grid min-w-0 gap-3">
            <Banner tone="info">
              <div className="grid gap-1.5">
                <p className="m-0 text-xs leading-relaxed text-fg">
                  Mở hộp thoại <strong>Thêm máy chủ MCP</strong> trên Gemini →
                  chọn <strong>OAuth 2.0</strong> → dùng tiện ích{' '}
                  <strong>1-Click Web Bridge</strong> phía trên để tự điền, hoặc
                  bấm <strong>Copy</strong> từng dòng 01 → 07 bên dưới:
                </p>
                <div className="flex flex-wrap items-center gap-1.5 font-mono text-[10px] text-secondary">
                  <span className="rounded-[4px] border border-border-soft bg-panel px-1.5 py-0.5 text-accent">
                    BUILT-IN OAUTH 2.0 READY
                  </span>
                  <span className="rounded-[4px] border border-border-soft bg-panel px-1.5 py-0.5">
                    {builtinOAuth.pkceSupported ? 'PKCE S256 ✓' : 'PKCE OPT'}
                  </span>
                  <span className="rounded-[4px] border border-border-soft bg-panel px-1.5 py-0.5">
                    {builtinOAuth.basicAuthSupported
                      ? 'HTTP BASIC AUTH ✓'
                      : 'CLIENT BODY AUTH'}
                  </span>
                  <span className="rounded-[4px] border border-border-soft bg-panel px-1.5 py-0.5">
                    GEMINI &lt;=85 GATEWAY ✓
                  </span>
                </div>
              </div>
            </Banner>

            <div className="grid min-w-0 gap-2">
              <CopyFieldRow
                stepNumber="01"
                viLabel="URL máy chủ MCP (Chuẩn / Claude / ChatGPT)"
                enLabel="Server URL (Full Catalog)"
                value={info.mcpEndpoint}
                copyId="oauth-01-mcp-url"
                copiedKey={copiedKey}
                onCopy={handleCopy}
              />

              <CopyFieldRow
                stepNumber="01G"
                viLabel="URL tối ưu cho Gemini Web (<=85 tools + Gateway)"
                enLabel="Gemini Server URL (/mcp/gemini)"
                value={info.geminiMcpEndpoint ?? `${info.baseUrl}/mcp/gemini`}
                copyId="oauth-01g-gemini-url"
                copiedKey={copiedKey}
                onCopy={handleCopy}
              />

              <CopyFieldRow
                stepNumber="02"
                viLabel="ID ứng dụng"
                enLabel="Client ID"
                value={builtinOAuth.clientId}
                copyId="oauth-02-client-id"
                copiedKey={copiedKey}
                onCopy={handleCopy}
              />

              <CopyFieldRow
                stepNumber="03"
                viLabel="Mật khẩu ứng dụng"
                enLabel="Client Secret"
                value={builtinOAuth.clientSecret}
                displayValue={
                  showClientSecret
                    ? builtinOAuth.clientSecret
                    : '••••••••••••••••••••••••'
                }
                copyId="oauth-03-client-secret"
                copiedKey={copiedKey}
                onCopy={handleCopy}
                secretToggle={{
                  revealed: showClientSecret,
                  onToggle: () => setShowClientSecret((prev) => !prev),
                }}
              />

              <CopyFieldRow
                stepNumber="04"
                viLabel="URL Uỷ quyền"
                enLabel="Authorization URL"
                value={builtinOAuth.authorizationUrl}
                copyId="oauth-04-auth-url"
                copiedKey={copiedKey}
                onCopy={handleCopy}
              />

              <StaticGuidanceRow
                stepNumber="05"
                viLabel="Tham số URL uỷ quyền"
                enLabel="Auth URL Params"
                pill="Để trống — không điền gì"
                tone="muted"
              />

              <CopyFieldRow
                stepNumber="06"
                viLabel="URL mã thông báo"
                enLabel="Token URL"
                value={builtinOAuth.tokenUrl}
                copyId="oauth-06-token-url"
                copiedKey={copiedKey}
                onCopy={handleCopy}
              />

              <CopyFieldRow
                stepNumber="07"
                viLabel="Phạm vi"
                enLabel="Scopes"
                value={builtinOAuth.scopes}
                copyId="oauth-07-scopes"
                copiedKey={copiedKey}
                onCopy={handleCopy}
              />

              <StaticGuidanceRow
                stepNumber="08"
                viLabel="2 ô tích PKCE & Xác thực cơ bản qua HTTP"
                enLabel="PKCE & HTTP Basic Auth"
                pill="Tích chọn cả 2 ô (hoặc để trống đều tương thích tự động)"
                tone="accent"
              />
            </div>

            {/* 09 · Collapsible Advanced DCR Accordion — 100% Full-Width Vertical Stack */}
            <details className="group rounded-[6px] border border-border bg-panel-2 p-3">
              <summary className="flex cursor-pointer list-none items-center justify-between gap-2 select-none [&::-webkit-details-marker]:hidden">
                <div className="flex min-w-0 items-center gap-2">
                  <span className="inline-flex shrink-0 items-center rounded-[4px] border border-border-soft bg-panel px-1.5 py-0.5 font-mono text-[10px] font-semibold text-muted">
                    09
                  </span>
                  <KeyRound
                    size={13}
                    className="shrink-0 text-accent"
                    aria-hidden
                  />
                  <span className="font-sans text-xs font-semibold text-fg">
                    Nâng cao: Dành cho Claude Web / ChatGPT (Auto-Discovery DCR
                    &amp; Approval PIN)
                  </span>
                </div>
                <ChevronDown
                  size={15}
                  className="shrink-0 text-muted transition-transform duration-150 group-open:rotate-180"
                  aria-hidden
                />
              </summary>

              <div className="mt-3 grid gap-3 border-t border-border-soft pt-3">
                <p className="m-0 text-xs leading-relaxed text-secondary">
                  Với các nền tảng hỗ trợ tự động khám phá cấu hình OAuth (Auto
                  Discovery &amp; Dynamic Client Registration) như Claude Web
                  hoặc ChatGPT Connectors, bạn chỉ cần dán duy nhất{' '}
                  <strong>URL máy chủ MCP</strong> ở dòng <Code>01</Code> mà
                  không cần điền thủ công Client ID hay Client Secret. Khi cửa
                  sổ xác thực FolderForge bật lên trên trình duyệt, hãy nhập mã{' '}
                  <strong>Approval PIN</strong> dưới đây để cấp quyền truy cập:
                </p>

                <div className="flex flex-wrap items-center justify-between gap-2.5 rounded-[6px] border border-accent-border bg-accent-surface px-3.5 py-2.5">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-mono text-xs font-semibold tracking-wider text-fg">
                      {`APPROVAL PIN: ${builtinOAuth.approvalPin}`}
                    </span>
                  </div>

                  <Button
                    type="button"
                    variant={copiedKey === 'oauth-09-pin' ? 'primary' : 'subtle'}
                    size="sm"
                    onClick={() =>
                      handleCopy(
                        'oauth-09-pin',
                        builtinOAuth.approvalPin,
                        'Approval PIN',
                      )
                    }
                  >
                    {copiedKey === 'oauth-09-pin' ? (
                      <Check size={13} className="text-accent" aria-hidden />
                    ) : (
                      <Copy size={13} aria-hidden />
                    )}
                    <span>
                      {copiedKey === 'oauth-09-pin'
                        ? 'Đã chép PIN'
                        : 'Copy PIN'}
                    </span>
                  </Button>
                </div>

                <div className="grid grid-cols-1 gap-2">
                  <StackedEndpointRow
                    label="Discovery Metadata"
                    codeHint=".well-known"
                    value={builtinOAuth.discoveryUrl}
                    copyId="oauth-09-discovery"
                    copiedKey={copiedKey}
                    onCopy={handleCopy}
                  />

                  <StackedEndpointRow
                    label="Dynamic Client Registration"
                    codeHint="/oauth/register"
                    value={builtinOAuth.registrationUrl}
                    copyId="oauth-09-dcr"
                    copiedKey={copiedKey}
                    onCopy={handleCopy}
                  />
                </div>
              </div>
            </details>
          </div>
        ) : (
          <div role="tabpanel" className="grid gap-3">
            <Banner tone="warn">
              <div className="grid gap-2">
                <div className="font-display text-xs font-semibold text-warn">
                  Máy chủ hiện chưa bật thông tin Built-in OAuth 2.0
                </div>
                <p className="m-0 text-xs leading-relaxed text-secondary">
                  Điểm cuối này đang chạy ở chế độ{' '}
                  <Code>{info.authMode.toUpperCase()}</Code>. Bạn có thể chuyển
                  sang tab <strong>Chế độ &quot;Không&quot; (1-Link)</strong> để
                  lấy đường dẫn kết nối 1-Link hoặc bật chế độ xác thực bảo vệ
                  trên máy chủ.
                </p>
                <div>
                  <Button
                    type="button"
                    variant="subtle"
                    size="sm"
                    onClick={() => selectTab('noauth')}
                  >
                    <span>Mở tab Chế độ &quot;Không&quot; (1-Link)</span>
                  </Button>
                </div>
              </div>
            </Banner>
          </div>
        )
      ) : null}

      {/* TAB 2: Chế độ "Không" (1-Link) */}
      {activeTab === 'noauth' ? (
        <div role="tabpanel" className="grid min-w-0 gap-3">
          <Banner tone="info">
            <p className="m-0 text-xs leading-relaxed text-fg">
              Nếu trên giao diện Gemini / Web AI bạn chọn mục xác thực{' '}
              <strong>
                Không (Điểm cuối MCP công khai, không cần thông tin đăng nhập)
              </strong>
              , hãy sao chép duy nhất đường dẫn dưới đây dán vào ô{' '}
              <strong>URL máy chủ MCP</strong>:
            </p>
          </Banner>

          {info.secretPathMcpUrl ? (
            <div className="grid gap-3 rounded-[6px] border border-accent-border bg-well p-3.5">
              <div className="flex flex-wrap items-center gap-2">
                <span className="inline-flex items-center gap-1.5 rounded-[4px] border border-accent-border bg-accent-surface px-2 py-0.5 font-mono text-[10px] font-semibold text-accent">
                  <ShieldCheck size={12} aria-hidden />
                  <span>PROTECTED SECRET-PATH URL · KHUYÊN DÙNG</span>
                </span>
              </div>

              <p className="m-0 text-xs leading-relaxed text-secondary">
                Khoá bí mật đã được gắn trực tiếp vào hậu tố đường dẫn URL. Web
                AI kết nối ngay lập tức với <strong>0 header đăng nhập</strong>,
                trong khi mọi truy cập trái phép hoặc bot dò quét vào đường dẫn
                gốc <Code>/mcp</Code> vẫn bị chặn hoàn toàn (<Code>HTTP 401</Code>
                ).
              </p>

              <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
                <div
                  title={info.secretPathMcpUrl}
                  className="min-w-0 flex-1 truncate rounded-[4px] border border-border-soft bg-bg px-3 py-2 font-mono text-xs text-fg select-all"
                >
                  {info.secretPathMcpUrl}
                </div>

                <Button
                  type="button"
                  variant={
                    copiedKey === 'noauth-secret-url' ? 'primary' : 'subtle'
                  }
                  size="sm"
                  onClick={() =>
                    handleCopy(
                      'noauth-secret-url',
                      info.secretPathMcpUrl ?? '',
                      'Secret-Path URL cho mục "Không"',
                    )
                  }
                >
                  {copiedKey === 'noauth-secret-url' ? (
                    <Check size={13} className="text-accent" aria-hidden />
                  ) : (
                    <Copy size={13} aria-hidden />
                  )}
                  <span>
                    {copiedKey === 'noauth-secret-url'
                      ? 'Đã chép link'
                      : 'Copy URL cho mục "Không"'}
                  </span>
                </Button>
              </div>

              {info.geminiSecretPathMcpUrl ? (
                <div className="grid gap-2 rounded-[4px] border border-border-soft bg-panel p-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-mono text-[10px] font-semibold tracking-wider text-accent">
                      GOOGLE GEMINI WEB · /mcp/gemini (&lt;=100 TOOLS) · SECRET-PATH
                    </span>
                  </div>
                  <p className="m-0 text-xs leading-relaxed text-secondary">
                    Dành riêng cho <strong>Google Gemini Web</strong> khi chọn xác thực{' '}
                    <strong>Không</strong> (giới hạn &lt;=100 công cụ trực tiếp + tự khám phá trọn bộ 390 công cụ qua <Code>mcp_tool_search</Code>):
                  </p>
                  <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
                    <div
                      title={info.geminiSecretPathMcpUrl}
                      className="min-w-0 flex-1 truncate rounded-[4px] border border-border-soft bg-bg px-3 py-2 font-mono text-xs text-accent select-all"
                    >
                      {info.geminiSecretPathMcpUrl}
                    </div>
                    <Button
                      type="button"
                      variant={
                        copiedKey === 'noauth-gemini-secret-url' ? 'primary' : 'subtle'
                      }
                      size="sm"
                      onClick={() =>
                        handleCopy(
                          'noauth-gemini-secret-url',
                          info.geminiSecretPathMcpUrl ?? '',
                          'Gemini Secret-Path URL (<=100 tools)',
                        )
                      }
                    >
                      {copiedKey === 'noauth-gemini-secret-url' ? (
                        <Check size={13} className="text-accent" aria-hidden />
                      ) : (
                        <Copy size={13} aria-hidden />
                      )}
                      <span>
                        {copiedKey === 'noauth-gemini-secret-url'
                          ? 'Đã chép link Gemini'
                          : 'Copy URL Gemini'}
                      </span>
                    </Button>
                  </div>
                </div>
              ) : null}
            </div>
          ) : null}

          {info.rawPublicNoAuthUrl ? (
            <div className="grid gap-3 rounded-[6px] border border-warn-border bg-well p-3.5">
              <div className="flex flex-wrap items-center gap-2">
                <span className="inline-flex items-center gap-1.5 rounded-[4px] border border-warn-border bg-warn-surface px-2 py-0.5 font-mono text-[10px] font-semibold text-warn">
                  <LockOpen size={12} aria-hidden />
                  <span>RAW PUBLIC NO-AUTH URL · KHÔNG KHOÁ BẢO VỆ</span>
                </span>
              </div>

              <p className="m-0 text-xs leading-relaxed text-secondary">
                Máy chủ đang mở ở chế độ <Code>No Auth</Code> hoàn toàn. Bất kỳ
                ai có được đường dẫn Public Tunnel này đều có thể gọi trực tiếp
                các công cụ MCP trên máy của bạn mà không cần xác thực.
              </p>

              <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
                <div
                  title={info.rawPublicNoAuthUrl}
                  className="min-w-0 flex-1 truncate rounded-[4px] border border-border-soft bg-bg px-3 py-2 font-mono text-xs text-fg select-all"
                >
                  {info.rawPublicNoAuthUrl}
                </div>

                <Button
                  type="button"
                  variant={copiedKey === 'noauth-raw-url' ? 'primary' : 'subtle'}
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
                    <Check size={13} className="text-accent" aria-hidden />
                  ) : (
                    <Copy size={13} aria-hidden />
                  )}
                  <span>
                    {copiedKey === 'noauth-raw-url'
                      ? 'Đã chép link'
                      : 'Copy Public No-Auth URL'}
                  </span>
                </Button>
              </div>
            </div>
          ) : null}

          {!info.secretPathMcpUrl && !info.rawPublicNoAuthUrl ? (
            <Banner tone="warn">
              <div className="grid gap-2">
                <div className="font-display text-xs font-semibold text-warn">
                  Chưa có đường dẫn 1-Link không cần đăng nhập cho cấu hình hiện
                  tại
                </div>
                <p className="m-0 text-xs leading-relaxed text-secondary">
                  Hãy sử dụng tab <strong>OAuth 2.0 (Gemini / Web AI)</strong>{' '}
                  để kết nối an toàn chỉ với vài cú nhấp Copy.
                </p>
              </div>
            </Banner>
          ) : null}
        </div>
      ) : null}

      {/* TAB 3: IDE / Desktop JSON */}
      {activeTab === 'desktop' ? (
        <div role="tabpanel" className="grid min-w-0 gap-3">
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-[6px] border border-border bg-well px-3.5 py-2.5">
            <div className="min-w-0 text-xs leading-relaxed text-secondary">
              Dán đoạn cấu hình <Code>mcpServers</Code> dưới đây vào tệp cấu
              hình của Cursor, Claude Desktop (<Code>claude_desktop_config.json</Code>
              ), VS Code hoặc Windsurf:
            </div>

            <Button
              type="button"
              variant={copiedKey === 'desktop-json' ? 'primary' : 'subtle'}
              size="sm"
              onClick={() =>
                handleCopy(
                  'desktop-json',
                  resolvedDesktopSnippet,
                  'cấu hình IDE / Desktop JSON',
                )
              }
            >
              {copiedKey === 'desktop-json' ? (
                <Check size={13} className="text-accent" aria-hidden />
              ) : (
                <Copy size={13} aria-hidden />
              )}
              <span>
                {copiedKey === 'desktop-json' ? 'Đã chép JSON' : 'Copy JSON'}
              </span>
            </Button>
          </div>

          <pre className="m-0 max-h-72 overflow-x-auto rounded-[6px] border border-border bg-bg p-3.5 font-mono text-xs leading-relaxed text-fg select-all">
            {resolvedDesktopSnippet}
          </pre>
        </div>
      ) : null}
    </section>
  );
}

export function PublicNoAuthConsentCard(
  props: PublicNoAuthConsentCardProps,
): JSX.Element {
  return (
    <div className="grid min-w-0 gap-3 font-sans text-fg">
      {!props.checked ? (
        <Banner tone="warn">
          <div className="grid gap-1.5">
            <div className="font-display text-xs font-semibold text-warn">
              Chế độ No Auth mặc định chỉ giới hạn ở cổng nội bộ 127.0.0.1
            </div>
            <p className="m-0 text-xs leading-relaxed text-secondary">
              Để bảo vệ máy tính của bạn, chế độ <Code>No auth</Code> mặc định
              chặn mở Public Tunnel ra Internet
              {props.trustedHostEnabled
                ? ' và không cho phép chạy cùng quyền thực thi máy thật (Trusted-Host AI Execution) đang bật'
                : ''}
              . Nếu bạn muốn kết nối Gemini / Web AI ở mục{' '}
              <strong>&quot;Không&quot;</strong> hoặc{' '}
              <strong>&quot;OAuth 2.0&quot;</strong> một cách an toàn hơn, hãy
              giữ chế độ xác thực có bảo vệ rồi dùng{' '}
              <strong>Secret-Path URL</strong> hoặc{' '}
              <strong>Built-in 1-Click OAuth 2.0</strong> trong cửa sổ Connect.
            </p>
          </div>
        </Banner>
      ) : (
        <Banner tone="danger">
          <div className="grid gap-1.5">
            <div className="font-display text-xs font-semibold text-danger-soft">
              Đã mở khoá Public No-Auth — Mọi người có URL đều gọi được công cụ
              MCP!
            </div>
            <p className="m-0 text-xs leading-relaxed text-fg">
              Khi bật tuỳ chọn này, điểm cuối <Code>/mcp</Code> qua Public
              Tunnel sẽ không yêu cầu bất kỳ khoá hay mã thông báo nào
              {props.trustedHostEnabled
                ? ' ngay cả khi quyền thực thi trực tiếp trên máy thật (Trusted-Host) đang kích hoạt'
                : ''}
              . Chỉ bật trong phiên thử nghiệm ngắn và tắt Public Tunnel ngay
              sau khi sử dụng xong.
            </p>
          </div>
        </Banner>
      )}

      <label
        className={cx(
          'flex cursor-pointer items-start gap-2.5 rounded-[6px] border p-3 transition-colors',
          props.checked
            ? 'border-danger-border bg-danger-surface'
            : 'border-border bg-well hover:border-border-strong',
        )}
      >
        <input
          type="checkbox"
          checked={props.checked}
          onChange={(event) => props.onChange(event.target.checked)}
          className="mt-0.5 h-4 w-4 shrink-0 cursor-pointer accent-current"
        />
        <span className="min-w-0 text-xs leading-relaxed text-fg">
          <strong className="font-semibold">
            Cho phép mở Public Tunnel &amp; thực thi máy thật ở chế độ No Auth
            (Chấp nhận rủi ro)
          </strong>
          <span className="mt-0.5 block text-[11px] text-secondary">
            Bỏ qua rào chắn an toàn mặc định trên cổng nội bộ để cho phép truy
            cập trực tiếp không xác thực từ bên ngoài.
          </span>
        </span>
      </label>
    </div>
  );
}
