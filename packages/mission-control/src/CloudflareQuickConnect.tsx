import { useCallback, useEffect, useMemo, useState, type JSX, type ReactNode } from 'react';
import {
  CheckCircle2,
  ClipboardPaste,
  Cloud,
  ExternalLink,
  Eye,
  EyeOff,
  Globe,
  KeyRound,
  RefreshCw,
  Rocket,
  Save,
  ShieldCheck,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react';
import { api } from './api';
import { Banner, Button, Code, ErrorNote, Field, Input, SkeletonRows, cx, useToast } from './ui';
import type {
  CloudflareDiscoveredZone,
  CloudflareStatus,
  TunnelRecord,
} from './types';

export const CLOUDFLARE_CREATE_TOKEN_DEEPLINK =
  'https://dash.cloudflare.com/profile/api-tokens?permissionGroupKeys=' +
  encodeURIComponent(
    JSON.stringify([
      { key: 'argotunnel', type: 'edit' },
      { key: 'dns', type: 'edit' },
      { key: 'zone', type: 'read' },
    ]),
  ) +
  '&name=' +
  encodeURIComponent('FolderForge MCP Tunnel') +
  '&accountId=*&zoneId=all';

function decodeBase64Segment(segment: string): string | null {
  const normalized = segment.replace(/-/g, '+').replace(/_/g, '/');
  const remainder = normalized.length % 4;
  const padded =
    remainder === 0 ? normalized : normalized + '='.repeat(4 - remainder);
  try {
    if (typeof atob === 'function') {
      return atob(padded);
    }
    const g = globalThis as {
      Buffer?: { from(input: string, encoding: string): { toString(enc: string): string } };
    };
    if (g.Buffer) {
      return g.Buffer.from(padded, 'base64').toString('utf8');
    }
  } catch {
    return null;
  }
  return null;
}

export function previewConnectorToken(raw: string): {
  valid: boolean;
  tunnelId?: string;
  accountId?: string;
} {
  if (!raw || typeof raw !== 'string') {
    return { valid: false };
  }
  const match = /eyJ[A-Za-z0-9+/=_-]{20,}/.exec(raw);
  if (!match) {
    return { valid: false };
  }
  const token = match[0];
  const candidates = token.includes('.') ? [token, token.split('.')[1] ?? ''] : [token];
  for (const candidate of candidates) {
    if (!candidate) continue;
    const decoded = decodeBase64Segment(candidate);
    if (!decoded) continue;
    try {
      const parsed = JSON.parse(decoded) as Record<string, unknown>;
      if (parsed && typeof parsed === 'object') {
        const tunnelId =
          typeof parsed.t === 'string' && parsed.t.trim()
            ? parsed.t.trim()
            : typeof parsed.tid === 'string' && parsed.tid.trim()
              ? parsed.tid.trim()
              : undefined;
        const accountId =
          typeof parsed.a === 'string' && parsed.a.trim()
            ? parsed.a.trim()
            : undefined;
        return {
          valid: true,
          ...(tunnelId ? { tunnelId } : {}),
          ...(accountId ? { accountId } : {}),
        };
      }
    } catch {
      // Token matched eyJ... pattern; continue checking alternate segment or accept opaque token
    }
  }
  return { valid: true };
}

export function buildSmartSubdomainSuggestions(
  domain: string,
  contextName?: string,
): string[] {
  const cleanDomain = domain.trim().toLowerCase().replace(/^\.+|\.+$/g, '');
  const baseLabels = ['mcp', 'ai', 'gemini', 'agent'];
  const result: string[] = [];

  const pushUnique = (candidate: string) => {
    const label = candidate.trim().toLowerCase();
    if (
      label.length > 0 &&
      label.length <= 63 &&
      /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(label) &&
      label !== cleanDomain &&
      !result.includes(label)
    ) {
      result.push(label);
    }
  };

  pushUnique('mcp');

  if (contextName && contextName.trim().length > 0) {
    let rawCtx = contextName.trim().toLowerCase();
    if (cleanDomain && rawCtx.endsWith(`.${cleanDomain}`)) {
      rawCtx = rawCtx.slice(0, -(cleanDomain.length + 1));
    }
    const sanitized = rawCtx
      .replace(/^flt[_-]+/, '')
      .replace(/[^a-z0-9-]+/g, '-')
      .replace(/-{2,}/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 28)
      .replace(/-+$/g, '');
    if (
      sanitized &&
      sanitized.length >= 2 &&
      sanitized !== 'root' &&
      sanitized !== 'default' &&
      sanitized !== 'folderforge'
    ) {
      pushUnique(sanitized);
    }
  }

  for (const item of baseLabels) {
    pushUnique(item);
  }

  return result;
}

function resolveNamedHostname(
  rawInput: string,
  domain: string | undefined,
): { normalizedSub: string; hostname: string | null; hintError: string | null } {
  const cleanDomain = (domain ?? '').trim().toLowerCase().replace(/^\.+|\.+$/g, '');
  if (!cleanDomain) {
    return { normalizedSub: '', hostname: null, hintError: null };
  }
  let cleaned = rawInput
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .split('/')[0]!
    .replace(/\.+$/, '');

  if (!cleaned) {
    return { normalizedSub: '', hostname: null, hintError: null };
  }

  if (cleaned === cleanDomain) {
    return {
      normalizedSub: '',
      hostname: cleanDomain,
      hintError: null,
    };
  }

  if (cleaned.endsWith(`.${cleanDomain}`)) {
    cleaned = cleaned.slice(0, -(cleanDomain.length + 1));
  }

  const labels = cleaned.split('.');
  const valid = labels.every((lbl) =>
    /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(lbl),
  );
  if (!valid) {
    return {
      normalizedSub: cleaned,
      hostname: null,
      hintError:
        'Subdomain chỉ dùng chữ thường a-z, số 0-9 và dấu gạch ngang (-) ở giữa (ví dụ: mcp hoặc ai-mcp).',
    };
  }
  return {
    normalizedSub: cleaned,
    hostname: `${cleaned}.${cleanDomain}`,
    hintError: null,
  };
}

function normalizeFullHostname(rawInput: string): {
  hostname: string | null;
  hintError: string | null;
} {
  const cleaned = rawInput
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .split('/')[0]!
    .split('?')[0]!
    .replace(/\.+$/, '');
  if (!cleaned) {
    return { hostname: null, hintError: null };
  }
  const parts = cleaned.split('.');
  const valid =
    parts.length >= 2 &&
    parts.every((lbl) => /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(lbl));
  if (!valid) {
    return {
      hostname: null,
      hintError:
        'Nhập tên miền đầy đủ hợp lệ đã cấu hình trên Cloudflare Zero Trust (ví dụ: mcp.yourdomain.com).',
    };
  }
  return { hostname: cleaned, hintError: null };
}

interface CloudflareDiscoverResponse {
  ok?: boolean;
  tokenType?: 'user' | 'account' | 'zones-verified';
  zones?: CloudflareDiscoveredZone[];
  autoLinked?: boolean;
  status?: CloudflareStatus;
  error?: string;
  message?: string;
}

interface CloudflareMutationResponse {
  ok?: boolean;
  status?: CloudflareStatus;
  domain?: string;
  accountId?: string;
  zoneId?: string;
  error?: string;
  message?: string;
}

interface TunnelStartResponse {
  ok?: boolean;
  publicUrl?: string;
  url?: string;
  data?: TunnelRecord;
  tunnel?: TunnelRecord;
  error?: string;
  message?: string;
}

export interface CloudflareTunnelLaunchInput {
  hostname: string;
  connectorToken?: string;
  useSavedConnector?: boolean;
}

export interface CloudflareQuickConnectProps {
  cf?: CloudflareStatus | null | undefined;
  cfLoading?: boolean | undefined;
  cfError?: string | null | undefined;
  onCfMutated?: ((nextStatus?: CloudflareStatus | null) => void) | undefined;
  fleetId?: string | undefined;
  contextName?: string | undefined;
  targetPort?: number | null | undefined;
  portSelectorSlot?: ReactNode | undefined;
  onTunnelStarted?: ((publicUrl: string, record?: TunnelRecord) => void) | undefined;
  onRequestStartTunnel?: ((input: CloudflareTunnelLaunchInput) => void) | undefined;
  externalBusy?: boolean | undefined;
  compact?: boolean | undefined;
  defaultTab?: 'api-token' | 'connector' | undefined;
}

type WizardTab = 'api-token' | 'connector';

export function CloudflareQuickConnect(props: CloudflareQuickConnectProps): JSX.Element {
  const toast = useToast();

  // Standalone status fetch when parent does not pass `cf` (e.g. inside WebMcpConnectPanel)
  const isExternallyPolled = props.cf !== undefined;
  const [internalCf, setInternalCf] = useState<CloudflareStatus | null>(null);
  const [internalLoading, setInternalLoading] = useState<boolean>(!isExternallyPolled);
  const [internalFetchError, setInternalFetchError] = useState<string | null>(null);
  const [optimisticCf, setOptimisticCf] = useState<CloudflareStatus | null | undefined>(undefined);

  useEffect(() => {
    setOptimisticCf(undefined);
  }, [props.cf]);

  const refreshInternalCf = useCallback(async (): Promise<CloudflareStatus | null> => {
    try {
      const fresh = await api<CloudflareStatus>('/cloudflare/status', { sensitive: true });
      setInternalCf(fresh);
      setOptimisticCf(fresh);
      setInternalFetchError(null);
      return fresh;
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      setInternalFetchError(msg);
      return null;
    } finally {
      setInternalLoading(false);
    }
  }, []);

  useEffect(() => {
    if (isExternallyPolled) return;
    let active = true;
    setInternalLoading(true);
    void api<CloudflareStatus>('/cloudflare/status', { sensitive: true })
      .then((res) => {
        if (!active) return;
        setInternalCf(res);
        setInternalFetchError(null);
      })
      .catch((err: unknown) => {
        if (!active) return;
        setInternalFetchError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (active) setInternalLoading(false);
      });
    return () => {
      active = false;
    };
  }, [isExternallyPolled]);

  const effectiveCf =
    optimisticCf !== undefined
      ? optimisticCf
      : isExternallyPolled
        ? (props.cf ?? null)
        : internalCf;

  const isStatusLoading = isExternallyPolled
    ? Boolean(props.cfLoading && !effectiveCf)
    : Boolean(internalLoading && !effectiveCf);

  const [activeTab, setActiveTab] = useState<WizardTab>(() => {
    if (props.defaultTab) return props.defaultTab;
    if (props.cf?.connector?.configured && !props.cf?.configured) return 'connector';
    return 'api-token';
  });

  // Tab 1 state (1-Click API Token + Domain Discovery + Named Tunnel Launcher)
  const [apiTokenInput, setApiTokenInput] = useState('');
  const [showApiToken, setShowApiToken] = useState(false);
  const [replacingToken, setReplacingToken] = useState(false);
  const [pendingToken, setPendingToken] = useState('');
  const [discoveredZones, setDiscoveredZones] = useState<CloudflareDiscoveredZone[]>([]);
  const [emptyDiscoveryNotice, setEmptyDiscoveryNotice] = useState<string | null>(null);
  const [subdomainInput, setSubdomainInput] = useState('mcp');

  // Tab 2 state (Zero Trust Connector Token eyJh... + Public Hostname)
  const [connectorInput, setConnectorInput] = useState('');
  const [showConnectorToken, setShowConnectorToken] = useState(false);
  const [connectorHostnameInput, setConnectorHostnameInput] = useState('');
  const [connectorHostEdited, setConnectorHostEdited] = useState(false);

  // Shared mutation / launch busy & error states
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [localError, setLocalError] = useState<string | null>(null);
  const [successBanner, setSuccessBanner] = useState<string | null>(null);

  useEffect(() => {
    if (!connectorHostEdited) {
      if (effectiveCf?.connector?.hostname) {
        setConnectorHostnameInput(effectiveCf.connector.hostname);
      } else if (effectiveCf?.domain) {
        setConnectorHostnameInput(`mcp.${effectiveCf.domain}`);
      }
    }
  }, [connectorHostEdited, effectiveCf?.connector?.hostname, effectiveCf?.domain]);

  const suggestions = useMemo(
    () => buildSmartSubdomainSuggestions(effectiveCf?.domain ?? '', props.contextName),
    [effectiveCf?.domain, props.contextName],
  );

  const namedResolution = useMemo(
    () => resolveNamedHostname(subdomainInput, effectiveCf?.domain),
    [subdomainInput, effectiveCf?.domain],
  );

  const connectorPreview = useMemo(
    () => previewConnectorToken(connectorInput),
    [connectorInput],
  );

  const connectorHostResolution = useMemo(
    () => normalizeFullHostname(connectorHostnameInput),
    [connectorHostnameInput],
  );

  const hasLaunchTarget =
    Boolean(props.fleetId && props.fleetId.trim().length > 0) ||
    (typeof props.targetPort === 'number' &&
      Number.isInteger(props.targetPort) &&
      props.targetPort >= 1 &&
      props.targetPort <= 65535);

  const isAnyBusy = busyAction !== null || Boolean(props.externalBusy);

  const syncAfterCfMutation = useCallback(
    async (returnedStatus?: CloudflareStatus | null) => {
      if (returnedStatus) {
        setOptimisticCf(returnedStatus);
        if (!isExternallyPolled) setInternalCf(returnedStatus);
        props.onCfMutated?.(returnedStatus);
        return;
      }
      const fetched = await refreshInternalCf();
      props.onCfMutated?.(fetched);
    },
    [isExternallyPolled, props, refreshInternalCf],
  );

  const handlePasteText = async (onValue: (val: string) => void) => {
    setLocalError(null);
    if (typeof navigator !== 'undefined' && navigator.clipboard?.readText) {
      try {
        const text = await navigator.clipboard.readText();
        if (text && text.trim().length > 0) {
          onValue(text.trim());
          return;
        }
        toast('error', 'Bộ nhớ tạm (Clipboard) hiện đang trống.');
      } catch {
        toast('error', 'Trình duyệt chặn đọc Clipboard tự động — hãy bấm Ctrl+V trực tiếp vào ô.');
      }
    } else {
      toast('error', 'Hãy bấm Ctrl+V trực tiếp vào ô nhập.');
    }
  };

  /* ---------- Tab 1 Actions ---------- */

  const handleDiscoverAndConnect = async () => {
    const trimmed = apiTokenInput.trim();
    if (!trimmed || isAnyBusy) return;
    setBusyAction('discover');
    setLocalError(null);
    setSuccessBanner(null);
    setEmptyDiscoveryNotice(null);

    try {
      const res = await api<CloudflareDiscoverResponse>('/cloudflare/discover', {
        method: 'POST',
        sensitive: true,
        body: { apiToken: trimmed, autoSave: true },
      });
      if (res.ok === false) {
        throw new Error(res.message ?? res.error ?? 'Không thể xác thực Cloudflare API Token.');
      }
      const zones = res.zones ?? [];
      if (res.autoLinked && (res.status?.configured || zones.length === 1)) {
        const linkedDomain = res.status?.domain ?? zones[0]?.domain ?? '';
        setApiTokenInput('');
        setPendingToken('');
        setDiscoveredZones([]);
        setReplacingToken(false);
        await syncAfterCfMutation(res.status);
        const msg = linkedDomain
          ? `Đã tự động tìm thấy & kết nối tên miền ${linkedDomain}!`
          : 'Đã tự động kết nối tài khoản Cloudflare!';
        setSuccessBanner(msg);
        toast('success', msg);
        return;
      }

      if (zones.length === 0) {
        setDiscoveredZones([]);
        setPendingToken('');
        setEmptyDiscoveryNotice(
          'Token hợp lệ nhưng chưa có tên miền (Zone) nào đang Active trên tài khoản Cloudflare này. Hãy thêm tên miền vào Cloudflare Dashboard rồi bấm thử lại.',
        );
        return;
      }

      setPendingToken(trimmed);
      setDiscoveredZones(zones);
      toast(
        'success',
        `Tìm thấy ${zones.length} tên miền trên Cloudflare — chạm 1 lần để chọn tên miền bạn muốn dùng.`,
      );
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      setLocalError(msg);
    } finally {
      setBusyAction(null);
    }
  };

  const handlePickDiscoveredZone = async (zone: CloudflareDiscoveredZone) => {
    const tokenToSave = pendingToken || apiTokenInput.trim();
    if (!tokenToSave || isAnyBusy) return;
    setBusyAction(`pick:${zone.zoneId}`);
    setLocalError(null);
    setSuccessBanner(null);

    try {
      const res = await api<CloudflareMutationResponse & Partial<CloudflareStatus>>(
        '/cloudflare/config',
        {
          method: 'POST',
          sensitive: true,
          body: {
            apiToken: tokenToSave,
            domain: zone.domain,
            zoneId: zone.zoneId,
            accountId: zone.accountId,
            ...(zone.accountName ? { accountName: zone.accountName } : {}),
            ...(discoveredZones.length > 0 ? { zones: discoveredZones } : {}),
          },
        },
      );
      if (res.ok === false) {
        throw new Error(res.message ?? res.error ?? `Không thể liên kết tên miền ${zone.domain}.`);
      }
      const nextStatus: CloudflareStatus | undefined =
        res.status ??
        (typeof res.configured === 'boolean' ? (res as CloudflareStatus) : undefined);
      setApiTokenInput('');
      setPendingToken('');
      setDiscoveredZones([]);
      setReplacingToken(false);
      await syncAfterCfMutation(nextStatus);
      const msg = `Đã liên kết tên miền ${zone.domain} thành công!`;
      setSuccessBanner(msg);
      toast('success', msg);
    } catch (err: unknown) {
      setLocalError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(null);
    }
  };

  const handleSwitchSavedDomain = async (zone: CloudflareDiscoveredZone) => {
    if (isAnyBusy || zone.domain === effectiveCf?.domain) return;
    setBusyAction(`switch:${zone.zoneId}`);
    setLocalError(null);
    setSuccessBanner(null);

    try {
      const res = await api<CloudflareMutationResponse & Partial<CloudflareStatus>>(
        '/cloudflare/config',
        {
          method: 'POST',
          sensitive: true,
          body: {
            domain: zone.domain,
            zoneId: zone.zoneId,
          },
        },
      );
      if (res.ok === false) {
        throw new Error(res.message ?? res.error ?? `Không thể chuyển sang tên miền ${zone.domain}.`);
      }
      const nextStatus: CloudflareStatus | undefined =
        res.status ??
        (typeof res.configured === 'boolean' ? (res as CloudflareStatus) : undefined);
      await syncAfterCfMutation(nextStatus);
      toast('success', `Đã chuyển tên miền hoạt động sang ${zone.domain}`);
    } catch (err: unknown) {
      setLocalError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(null);
    }
  };

  const handleRefreshZones = async () => {
    if (isAnyBusy) return;
    setBusyAction('refresh-zones');
    setLocalError(null);

    try {
      const res = await api<CloudflareDiscoverResponse>('/cloudflare/discover', {
        method: 'POST',
        sensitive: true,
        body: { autoSave: false },
      });
      if (res.ok === false) {
        throw new Error(res.message ?? res.error ?? 'Không thể quét lại danh sách tên miền.');
      }
      const nextZones = res.zones ?? [];
      setDiscoveredZones(nextZones);
      if (res.status) {
        await syncAfterCfMutation({
          ...res.status,
          zones: nextZones.length > 0 ? nextZones : res.status.zones,
        });
      } else if (effectiveCf) {
        await syncAfterCfMutation({ ...effectiveCf, zones: nextZones });
      } else {
        await syncAfterCfMutation();
      }
      toast('success', `Đã quét lại ${nextZones.length} tên miền từ tài khoản Cloudflare.`);
    } catch (err: unknown) {
      setLocalError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(null);
    }
  };

  const handleUnlinkApiToken = async () => {
    if (isAnyBusy) return;
    setBusyAction('unlink');
    setLocalError(null);
    setSuccessBanner(null);

    try {
      await api('/cloudflare/config', { method: 'DELETE', sensitive: true });
      setDiscoveredZones([]);
      setReplacingToken(false);
      await syncAfterCfMutation();
      toast('success', 'Đã ngắt kết nối API Token Cloudflare.');
    } catch (err: unknown) {
      setLocalError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(null);
    }
  };

  const handleLaunchNamedTunnel = async () => {
    const hostname = namedResolution.hostname;
    if (!hostname || !hasLaunchTarget || isAnyBusy) return;

    if (props.onRequestStartTunnel) {
      props.onRequestStartTunnel({ hostname });
      return;
    }

    setBusyAction('launch-named');
    setLocalError(null);
    setSuccessBanner(null);

    try {
      const endpoint = props.fleetId
        ? `/fleet/${encodeURIComponent(props.fleetId)}/tunnel`
        : '/tunnels';
      const body = props.fleetId
        ? { hostname, autoStart: true, replaceExisting: true }
        : { targetPort: props.targetPort, hostname, replaceExisting: true };

      const res = await api<TunnelStartResponse>(endpoint, {
        method: 'POST',
        body,
      });
      if (res.ok === false) {
        throw new Error(res.message ?? res.error ?? `Không thể bật HTTPS cố định cho ${hostname}.`);
      }
      const record = res.data ?? res.tunnel;
      const publicUrl = (
        res.publicUrl ??
        res.url ??
        record?.publicUrl ??
        `https://${hostname}`
      )
        .trim()
        .replace(/\/+$/, '');

      const msg = `Đã bật HTTPS cố định ${publicUrl} thành công!`;
      setSuccessBanner(msg);
      toast('success', msg);
      props.onTunnelStarted?.(publicUrl, record);
    } catch (err: unknown) {
      setLocalError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(null);
    }
  };

  /* ---------- Tab 2 Actions (Zero Trust Connector Token) ---------- */

  const hasSavedConnector = Boolean(effectiveCf?.connector?.configured);
  const rawConnectorTrimmed = connectorInput.trim();
  const canUseConnectorAuth =
    (rawConnectorTrimmed.length > 0 && connectorPreview.valid) ||
    (rawConnectorTrimmed.length === 0 && hasSavedConnector);

  const handleSaveConnectorOnly = async () => {
    if (!canUseConnectorAuth || isAnyBusy) return;
    if (connectorHostnameInput.trim() && !connectorHostResolution.hostname) return;

    setBusyAction('save-connector');
    setLocalError(null);
    setSuccessBanner(null);

    try {
      const res = await api<CloudflareMutationResponse>('/cloudflare/connector', {
        method: 'POST',
        sensitive: true,
        body: {
          ...(rawConnectorTrimmed ? { connectorToken: rawConnectorTrimmed } : {}),
          ...(connectorHostResolution.hostname
            ? { hostname: connectorHostResolution.hostname }
            : {}),
        },
      });
      if (res.ok === false) {
        throw new Error(res.message ?? res.error ?? 'Không thể lưu cấu hình Zero Trust Connector.');
      }
      setConnectorInput('');
      await syncAfterCfMutation(res.status);
      const msg = 'Đã lưu cấu hình Zero Trust Connector an toàn (0600).';
      setSuccessBanner(msg);
      toast('success', msg);
    } catch (err: unknown) {
      setLocalError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(null);
    }
  };

  const handleDeleteSavedConnector = async () => {
    if (isAnyBusy) return;
    setBusyAction('delete-connector');
    setLocalError(null);
    setSuccessBanner(null);

    try {
      await api('/cloudflare/connector', { method: 'DELETE', sensitive: true });
      await syncAfterCfMutation();
      toast('success', 'Đã xoá cấu hình Zero Trust Connector đã lưu.');
    } catch (err: unknown) {
      setLocalError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(null);
    }
  };

  const handleLaunchConnectorTunnel = async () => {
    const hostname = connectorHostResolution.hostname;
    if (!canUseConnectorAuth || !hostname || !hasLaunchTarget || isAnyBusy) return;

    const useSaved = rawConnectorTrimmed.length === 0 && hasSavedConnector;

    if (props.onRequestStartTunnel) {
      props.onRequestStartTunnel({
        hostname,
        ...(rawConnectorTrimmed ? { connectorToken: rawConnectorTrimmed } : {}),
        ...(useSaved ? { useSavedConnector: true } : {}),
      });
      return;
    }

    setBusyAction('launch-connector');
    setLocalError(null);
    setSuccessBanner(null);

    try {
      const endpoint = props.fleetId
        ? `/fleet/${encodeURIComponent(props.fleetId)}/tunnel`
        : '/tunnels';
      const body = {
        ...(props.fleetId ? { autoStart: true } : { targetPort: props.targetPort }),
        ...(rawConnectorTrimmed
          ? { connectorToken: rawConnectorTrimmed }
          : { useSavedConnector: true }),
        hostname,
        replaceExisting: true,
      };

      const res = await api<TunnelStartResponse>(endpoint, {
        method: 'POST',
        body,
      });
      if (res.ok === false) {
        throw new Error(
          res.message ?? res.error ?? `Không thể khởi chạy Zero Trust Connector cho ${hostname}.`,
        );
      }
      const record = res.data ?? res.tunnel;
      const publicUrl = (
        res.publicUrl ??
        res.url ??
        record?.publicUrl ??
        `https://${hostname}`
      )
        .trim()
        .replace(/\/+$/, '');

      setConnectorInput('');
      await syncAfterCfMutation();
      const msg = `Connector đang chạy tại ${publicUrl} — thông số OAuth 01→08 đã sẵn sàng!`;
      setSuccessBanner(msg);
      toast('success', msg);
      props.onTunnelStarted?.(publicUrl, record);
    } catch (err: unknown) {
      setLocalError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(null);
    }
  };

  const availableZones = useMemo(() => {
    const fromCf = effectiveCf?.zones ?? [];
    return fromCf.length > 0 ? fromCf : discoveredZones;
  }, [discoveredZones, effectiveCf?.zones]);

  const createTokenHref = effectiveCf?.createTokenUrl ?? CLOUDFLARE_CREATE_TOKEN_DEEPLINK;
  const tokenBadgeLabel =
    effectiveCf?.tokenType === 'user'
      ? 'USER TOKEN'
      : effectiveCf?.tokenType === 'account'
        ? 'ACCOUNT TOKEN'
        : 'ZONES VERIFIED';

  if (isStatusLoading) {
    return (
      <div className="grid gap-2.5 min-w-0" aria-busy="true">
        <SkeletonRows rows={2} />
      </div>
    );
  }

  return (
    <div className={cx('grid min-w-0', props.compact ? 'gap-3' : 'gap-3.5')}>
      {/* Segmented Mode Tabs */}
      <div
        role="tablist"
        aria-label="Phương thức kết nối Cloudflare tên miền cố định"
        className="grid grid-cols-1 sm:grid-cols-2 gap-2 min-w-0"
      >
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'api-token'}
          onClick={() => {
            setActiveTab('api-token');
            setLocalError(null);
          }}
          className={cx(
            'flex flex-col justify-between gap-1 rounded-[4px] border border-l-2 p-2.5 text-left transition-colors cursor-pointer min-w-0',
            activeTab === 'api-token'
              ? 'border-accent-border border-l-accent bg-accent-surface'
              : 'border-border border-l-border-strong bg-well hover:border-border-strong hover:bg-raised',
          )}
        >
          <div className="flex flex-wrap items-center justify-between gap-1.5 min-w-0">
            <span className="inline-flex items-center gap-1.5 min-w-0">
              <Sparkles
                size={13}
                className={activeTab === 'api-token' ? 'text-accent shrink-0' : 'text-blue shrink-0'}
                aria-hidden="true"
              />
              <span className="font-display text-xs font-semibold text-fg truncate">
                Tự động 1-Ô (API Token · Khuyên dùng)
              </span>
            </span>
            {effectiveCf?.configured ? (
              <span className="inline-flex items-center gap-1 rounded-[2px] border border-accent-border bg-accent-deep px-1.5 py-0.5 font-mono text-[9px] font-semibold uppercase tracking-[0.06em] text-accent shrink-0">
                ✓ {effectiveCf.domain}
              </span>
            ) : (
              <span className="rounded-[2px] border border-border bg-panel px-1.5 py-0.5 font-mono text-[9px] font-semibold uppercase tracking-[0.06em] text-secondary shrink-0">
                AUTO DNS CNAME
              </span>
            )}
          </div>
          <span className="font-sans text-[11px] text-secondary leading-snug">
            Tự tìm tên miền, tự tạo Tunnel &amp; tự trỏ bản ghi DNS CNAME chỉ với 1 lần dán.
          </span>
        </button>

        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'connector'}
          onClick={() => {
            setActiveTab('connector');
            setLocalError(null);
          }}
          className={cx(
            'flex flex-col justify-between gap-1 rounded-[4px] border border-l-2 p-2.5 text-left transition-colors cursor-pointer min-w-0',
            activeTab === 'connector'
              ? 'border-accent-border border-l-accent bg-accent-surface'
              : 'border-border border-l-border-strong bg-well hover:border-border-strong hover:bg-raised',
          )}
        >
          <div className="flex flex-wrap items-center justify-between gap-1.5 min-w-0">
            <span className="inline-flex items-center gap-1.5 min-w-0">
              <KeyRound
                size={13}
                className={activeTab === 'connector' ? 'text-accent shrink-0' : 'text-secondary shrink-0'}
                aria-hidden="true"
              />
              <span className="font-display text-xs font-semibold text-fg truncate">
                Dán thẳng Zero Trust Token (eyJh…)
              </span>
            </span>
            {hasSavedConnector ? (
              <span className="inline-flex items-center gap-1 rounded-[2px] border border-accent-border bg-accent-deep px-1.5 py-0.5 font-mono text-[9px] font-semibold uppercase tracking-[0.06em] text-accent shrink-0">
                ✓ ĐÃ LƯU TOKEN
              </span>
            ) : (
              <span className="rounded-[2px] border border-border bg-panel px-1.5 py-0.5 font-mono text-[9px] font-semibold uppercase tracking-[0.06em] text-secondary shrink-0">
                ZERO TRUST
              </span>
            )}
          </div>
          <span className="font-sans text-[11px] text-secondary leading-snug">
            Dành cho Tunnel tạo sẵn trong bảng điều khiển Cloudflare Zero Trust.
          </span>
        </button>
      </div>

      {/* Inline Success Confirmation */}
      {successBanner ? (
        <div
          role="status"
          className="flex flex-wrap items-center justify-between gap-2 rounded-[4px] border border-l-2 border-accent-border border-l-accent bg-accent-surface px-3 py-2 text-xs text-accent animate-fade-in"
        >
          <span className="inline-flex items-center gap-1.5 min-w-0 break-words font-medium">
            <CheckCircle2 size={14} className="shrink-0" aria-hidden="true" />
            <span>{successBanner}</span>
          </span>
          <button
            type="button"
            onClick={() => setSuccessBanner(null)}
            aria-label="Đóng thông báo"
            className="rounded-[2px] p-0.5 text-accent hover:bg-accent-deep transition-colors cursor-pointer shrink-0"
          >
            <X size={13} aria-hidden="true" />
          </button>
        </div>
      ) : null}

      {/* =====================================================================
          TAB 1: 1-BOX API TOKEN + AUTO DOMAIN DISCOVERY + NAMED DNS LAUNCHER
         ===================================================================== */}
      {activeTab === 'api-token' ? (
        !effectiveCf?.configured || replacingToken ? (
          <div role="tabpanel" className="grid gap-3 min-w-0 animate-fade-in">
            {replacingToken && effectiveCf?.configured ? (
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-[4px] border border-border bg-subtle px-3 py-2 text-xs">
                <span className="text-secondary min-w-0 break-words">
                  Đang liên kết với <Code>{effectiveCf.domain}</Code> — dán API Token mới bên dưới hoặc huỷ để giữ nguyên.
                </span>
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={isAnyBusy}
                  onClick={() => {
                    setReplacingToken(false);
                    setDiscoveredZones([]);
                    setPendingToken('');
                    setLocalError(null);
                  }}
                >
                  Giữ Token hiện tại
                </Button>
              </div>
            ) : null}

            {/* Step 1: 1-Click Deep-Link Card */}
            <div className="rounded-[6px] border border-border bg-subtle p-3.5 grid gap-3 min-w-0">
              <div className="flex flex-wrap items-start justify-between gap-3 min-w-0">
                <div className="grid gap-1 min-w-0">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="rounded-[2px] border border-accent-border bg-accent-surface px-1.5 py-0.5 font-mono text-[10px] font-semibold uppercase tracking-[0.06em] text-accent">
                      1-CLICK DEEP LINK
                    </span>
                    <span className="font-display text-xs font-semibold text-fg">
                      Tạo mã Cloudflare API Token tự động tích sẵn quyền
                    </span>
                  </div>
                  <p className="m-0 text-xs text-secondary leading-relaxed">
                    Không cần tự tìm Account ID hay tự chọn quyền phức tạp. Link bên dưới mở thẳng trang tạo Token đã điền sẵn tên{' '}
                    <Code>FolderForge MCP Tunnel</Code> và đủ 3 quyền chuẩn:
                  </p>
                  <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                    <span className="rounded-[2px] border border-border bg-panel px-1.5 py-0.5 font-mono text-[10px] text-blue">
                      Cloudflare Tunnel: Edit
                    </span>
                    <span className="rounded-[2px] border border-border bg-panel px-1.5 py-0.5 font-mono text-[10px] text-blue">
                      DNS: Edit
                    </span>
                    <span className="rounded-[2px] border border-border bg-panel px-1.5 py-0.5 font-mono text-[10px] text-blue">
                      Zone: Read
                    </span>
                  </div>
                </div>

                <a
                  href={createTokenHref}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex items-center justify-center gap-1.5 rounded-[4px] border border-accent-border bg-accent-surface px-3 py-2 font-display text-xs font-semibold text-accent no-underline transition-colors hover:bg-accent-deep shrink-0"
                >
                  <Cloud size={14} aria-hidden="true" />
                  <span>Mở Cloudflare — Đã tích sẵn 3 quyền ↗</span>
                  <ExternalLink size={12} aria-hidden="true" />
                </a>
              </div>

              {/* 3-Step Visual Micro-Guide */}
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 pt-2 border-t border-border-soft min-w-0">
                <div className="flex items-start gap-2 rounded-[4px] border border-border-soft bg-well px-2.5 py-2 min-w-0">
                  <span className="inline-flex shrink-0 items-center rounded-[2px] border border-accent-border bg-accent-surface px-1.5 py-0.5 font-mono text-[10px] font-semibold text-accent">
                    01
                  </span>
                  <span className="text-[11px] text-secondary leading-snug min-w-0">
                    Bấm nút <strong className="text-fg">Mở Cloudflare</strong> phía trên và đăng nhập tài khoản.
                  </span>
                </div>
                <div className="flex items-start gap-2 rounded-[4px] border border-border-soft bg-well px-2.5 py-2 min-w-0">
                  <span className="inline-flex shrink-0 items-center rounded-[2px] border border-accent-border bg-accent-surface px-1.5 py-0.5 font-mono text-[10px] font-semibold text-accent">
                    02
                  </span>
                  <span className="text-[11px] text-secondary leading-snug min-w-0">
                    Cuộn xuống bấm <strong className="text-fg">Continue to summary → Create Token</strong>.
                  </span>
                </div>
                <div className="flex items-start gap-2 rounded-[4px] border border-border-soft bg-well px-2.5 py-2 min-w-0">
                  <span className="inline-flex shrink-0 items-center rounded-[2px] border border-accent-border bg-accent-surface px-1.5 py-0.5 font-mono text-[10px] font-semibold text-accent">
                    03
                  </span>
                  <span className="text-[11px] text-secondary leading-snug min-w-0">
                    Copy mã vừa hiện và dán vào <strong className="text-fg">1 ô duy nhất</strong> bên dưới.
                  </span>
                </div>
              </div>
            </div>

            {/* Step 2: Single API Token Input Box */}
            <div className="rounded-[6px] border border-border bg-well p-3.5 grid gap-3 min-w-0">
              <Field label="Chỉ dán 1 ô API Token duy nhất (Không cần nhập Account ID hay Domain)">
                <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2 min-w-0">
                  <div className="relative flex-1 min-w-0">
                    <Input
                      type={showApiToken ? 'text' : 'password'}
                      name="cloudflare-single-api-token"
                      autoComplete="off"
                      spellCheck={false}
                      disabled={isAnyBusy}
                      value={apiTokenInput}
                      onChange={(e) => {
                        setApiTokenInput(e.target.value);
                        if (emptyDiscoveryNotice) setEmptyDiscoveryNotice(null);
                      }}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' && apiTokenInput.trim()) {
                          e.preventDefault();
                          void handleDiscoverAndConnect();
                        }
                      }}
                      placeholder="Dán mã Cloudflare API Token vừa tạo vào đây…"
                      aria-label="Chỉ dán 1 ô API Token duy nhất"
                      className="pr-20 font-mono text-xs"
                    />
                    <div className="absolute right-1.5 top-1/2 -translate-y-1/2 flex items-center gap-1">
                      <button
                        type="button"
                        onClick={() => setShowApiToken((prev) => !prev)}
                        title={showApiToken ? 'Ẩn API Token' : 'Hiện API Token'}
                        aria-label={showApiToken ? 'Ẩn API Token' : 'Hiện API Token'}
                        className="rounded-[2px] p-1 text-muted hover:bg-raised hover:text-fg transition-colors cursor-pointer"
                      >
                        {showApiToken ? <EyeOff size={13} /> : <Eye size={13} />}
                      </button>
                      {apiTokenInput.length > 0 ? (
                        <button
                          type="button"
                          onClick={() => {
                            setApiTokenInput('');
                            setDiscoveredZones([]);
                            setPendingToken('');
                          }}
                          title="Xoá ô nhập"
                          aria-label="Xoá ô nhập"
                          className="rounded-[2px] p-1 text-muted hover:bg-raised hover:text-fg transition-colors cursor-pointer"
                        >
                          <X size={13} />
                        </button>
                      ) : (
                        <button
                          type="button"
                          onClick={() => void handlePasteText(setApiTokenInput)}
                          title="Dán nhanh từ Clipboard"
                          aria-label="Dán nhanh từ Clipboard"
                          className="rounded-[2px] p-1 text-muted hover:bg-raised hover:text-fg transition-colors cursor-pointer"
                        >
                          <ClipboardPaste size={13} />
                        </button>
                      )}
                    </div>
                  </div>

                  <Button
                    variant="primary"
                    busy={busyAction === 'discover'}
                    disabled={!apiTokenInput.trim() || isAnyBusy}
                    onClick={() => void handleDiscoverAndConnect()}
                    className="shrink-0"
                  >
                    <Sparkles size={14} aria-hidden="true" />
                    <span>Tự động tìm Tên miền &amp; Kết nối</span>
                  </Button>
                </div>
              </Field>

              <p className="m-0 text-[11px] text-muted leading-relaxed">
                Mã Token chỉ lưu cục bộ trên máy của bạn tại <Code>.folderforge/cloudflare.json</Code> (quyền <Code>0600</Code>) — không bao giờ ghi log hay gửi đi nơi khác.
              </p>

              {/* Empty Zones State */}
              {emptyDiscoveryNotice ? (
                <Banner tone="warn">{emptyDiscoveryNotice}</Banner>
              ) : null}

              {/* Multi-Zone 1-Tap Domain Picker Cards */}
              {discoveredZones.length > 1 ? (
                <div className="grid gap-2 pt-2 border-t border-border-soft animate-fade-in min-w-0">
                  <div className="font-display text-xs font-semibold text-fg">
                    Tìm thấy {discoveredZones.length} tên miền trên tài khoản — Chạm 1 lần để chọn tên miền chính:
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 min-w-0">
                    {discoveredZones.map((zone) => {
                      const pickingThis = busyAction === `pick:${zone.zoneId}`;
                      return (
                        <button
                          key={zone.zoneId}
                          type="button"
                          disabled={isAnyBusy}
                          onClick={() => void handlePickDiscoveredZone(zone)}
                          className={cx(
                            'flex items-center justify-between gap-2 rounded-[4px] border border-l-2 border-border-strong border-l-accent bg-panel p-3 text-left transition-colors cursor-pointer min-w-0',
                            'hover:border-accent-border hover:bg-accent-surface disabled:opacity-50 disabled:cursor-not-allowed',
                          )}
                        >
                          <div className="min-w-0 grid gap-0.5">
                            <span className="font-mono text-xs font-semibold text-fg truncate">
                              {zone.domain}
                            </span>
                            <span className="font-mono text-[10px] text-muted truncate">
                              {zone.accountName || zone.accountId}
                            </span>
                          </div>
                          <span className="inline-flex items-center gap-1 rounded-[2px] border border-accent-border bg-accent-surface px-1.5 py-0.5 font-mono text-[10px] font-semibold uppercase text-accent shrink-0">
                            {pickingThis ? 'LINKING…' : zone.status ? zone.status.toUpperCase() : 'ACTIVE'}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              ) : null}
            </div>
          </div>
        ) : (
          /* Linked API Token State + Anytime 1-Tap Domain Switcher + Named Tunnel Launcher */
          <div role="tabpanel" className="grid gap-3 min-w-0 animate-fade-in">
            <div className="rounded-[6px] border border-border bg-subtle p-3.5 grid gap-3 min-w-0">
              <div className="flex flex-wrap items-center justify-between gap-2 min-w-0">
                <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 text-xs min-w-0">
                  <span className="inline-flex items-center gap-1.5 rounded-[2px] border border-accent-border bg-accent-surface px-2 py-0.5 font-mono text-[10px] font-semibold uppercase text-accent">
                    <ShieldCheck size={12} aria-hidden="true" />
                    <span>{tokenBadgeLabel}</span>
                  </span>
                  <span className="inline-flex items-center gap-1.5 min-w-0">
                    <span className="text-muted">Domain:</span>
                    <Code className="font-semibold text-accent">{effectiveCf.domain}</Code>
                  </span>
                  {effectiveCf.accountId ? (
                    <span className="inline-flex items-center gap-1.5 min-w-0">
                      <span className="text-muted">Account:</span>
                      <Code className="text-secondary">
                        {effectiveCf.accountName
                          ? `${effectiveCf.accountName} (${effectiveCf.accountId})`
                          : effectiveCf.accountId}
                      </Code>
                    </span>
                  ) : null}
                  {effectiveCf.tokenPreview ? (
                    <span className="inline-flex items-center gap-1.5 min-w-0">
                      <span className="text-muted">Token:</span>
                      <Code className="text-secondary">{effectiveCf.tokenPreview}</Code>
                    </span>
                  ) : null}
                </div>

                <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                  <Button
                    size="sm"
                    variant="subtle"
                    busy={busyAction === 'refresh-zones'}
                    disabled={isAnyBusy}
                    onClick={() => void handleRefreshZones()}
                    title="Quét lại danh sách tên miền từ Cloudflare mà không cần nhập lại API Token"
                  >
                    <RefreshCw size={12} aria-hidden="true" />
                    <span>Quét lại tên miền</span>
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={isAnyBusy}
                    onClick={() => {
                      setReplacingToken(true);
                      setLocalError(null);
                    }}
                  >
                    <span>Đổi Token mới</span>
                  </Button>
                  <Button
                    size="sm"
                    variant="danger"
                    busy={busyAction === 'unlink'}
                    disabled={isAnyBusy}
                    onClick={() => void handleUnlinkApiToken()}
                  >
                    <Trash2 size={12} aria-hidden="true" />
                    <span>Ngắt kết nối</span>
                  </Button>
                </div>
              </div>

              {/* Anytime 1-Tap Domain Switcher (when multiple zones exist) */}
              {availableZones.length > 1 ? (
                <div className="grid gap-1.5 pt-2.5 border-t border-border-soft min-w-0">
                  <span className="font-mono text-[10px] uppercase tracking-[0.06em] text-muted">
                    Đổi nhanh tên miền hoạt động (1-Chạm · Không cần nhập lại Token):
                  </span>
                  <div className="flex flex-wrap items-center gap-1.5 min-w-0">
                    {availableZones.map((zone) => {
                      const isCurrent = zone.domain === effectiveCf.domain;
                      const isSwitching = busyAction === `switch:${zone.zoneId}`;
                      return (
                        <button
                          key={zone.zoneId}
                          type="button"
                          disabled={isAnyBusy || isCurrent}
                          onClick={() => void handleSwitchSavedDomain(zone)}
                          className={cx(
                            'inline-flex items-center gap-1.5 rounded-[4px] border px-2.5 py-1 font-mono text-xs transition-colors min-w-0',
                            isCurrent
                              ? 'border-accent-border bg-accent-surface text-accent font-semibold cursor-default'
                              : 'border-border bg-well text-fg hover:border-border-strong hover:bg-raised cursor-pointer disabled:opacity-50',
                          )}
                        >
                          {isCurrent ? (
                            <CheckCircle2 size={12} className="shrink-0 text-accent" aria-hidden="true" />
                          ) : (
                            <Globe size={12} className="shrink-0 text-muted" aria-hidden="true" />
                          )}
                          <span className="truncate">{zone.domain}</span>
                          {isSwitching ? (
                            <span className="text-[10px] text-accent">…</span>
                          ) : null}
                        </button>
                      );
                    })}
                  </div>
                </div>
              ) : null}
            </div>

            {/* Inline Named Tunnel Launcher */}
            {hasLaunchTarget || props.portSelectorSlot ? (
              <div className="rounded-[6px] border border-border bg-well p-3.5 grid gap-3 min-w-0">
                {props.portSelectorSlot ? (
                  <div className="pb-2.5 border-b border-border-soft min-w-0">
                    {props.portSelectorSlot}
                  </div>
                ) : null}

                <div className="grid gap-2 min-w-0">
                  <div className="flex flex-wrap items-center justify-between gap-2 min-w-0">
                    <span className="font-mono text-[11px] uppercase tracking-[0.06em] text-secondary">
                      Chọn nhanh Subdomain gợi ý (1-Chạm) hoặc tự đặt tên:
                    </span>
                    <div className="flex flex-wrap items-center gap-1.5">
                      {suggestions.map((chip) => {
                        const selectedChip = namedResolution.normalizedSub === chip;
                        return (
                          <button
                            key={chip}
                            type="button"
                            disabled={isAnyBusy}
                            onClick={() => setSubdomainInput(chip)}
                            className={cx(
                              'rounded-[4px] border px-2 py-0.5 font-mono text-[11px] transition-colors cursor-pointer',
                              selectedChip
                                ? 'border-accent-border bg-accent-surface text-accent font-semibold'
                                : 'border-border bg-panel text-fg hover:border-border-strong hover:bg-raised',
                            )}
                          >
                            {chip}.{effectiveCf.domain}
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2 min-w-0">
                    <div className="flex flex-1 items-center gap-1.5 min-w-0">
                      <Input
                        name="cloudflare-quick-subdomain"
                        autoComplete="off"
                        spellCheck={false}
                        disabled={isAnyBusy}
                        value={subdomainInput}
                        onChange={(e) => setSubdomainInput(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' && namedResolution.hostname && hasLaunchTarget) {
                            e.preventDefault();
                            void handleLaunchNamedTunnel();
                          }
                        }}
                        placeholder="mcp"
                        aria-label="Subdomain cho tên miền cố định Cloudflare"
                        className="font-mono text-xs min-w-0"
                      />
                      <span className="shrink-0 rounded-[4px] border border-border bg-panel px-2.5 py-2 font-mono text-xs text-secondary">
                        .{effectiveCf.domain}
                      </span>
                    </div>

                    <Button
                      variant="primary"
                      busy={busyAction === 'launch-named' || Boolean(props.externalBusy)}
                      disabled={!namedResolution.hostname || !hasLaunchTarget || isAnyBusy}
                      onClick={() => void handleLaunchNamedTunnel()}
                      className="shrink-0"
                    >
                      <Rocket size={14} aria-hidden="true" />
                      <span>
                        {namedResolution.hostname
                          ? `Bật HTTPS Cố Định (https://${namedResolution.hostname}) ngay`
                          : 'Bật HTTPS Cố Định ngay'}
                      </span>
                    </Button>
                  </div>

                  {namedResolution.hintError ? (
                    <p className="m-0 font-mono text-xs text-warn">{namedResolution.hintError}</p>
                  ) : namedResolution.hostname ? (
                    <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-secondary min-w-0">
                      <span className="min-w-0 break-words">
                        Endpoint MCP cố định:{' '}
                        <Code className="text-accent">https://{namedResolution.hostname}/mcp</Code>
                      </span>
                      <span className="text-[11px] text-muted">
                        Tự động tạo Tunnel + cập nhật an toàn DNS CNAME (không sợ lỗi trùng bản ghi cũ) + kiểm tra kết nối HTTPS thực tế.
                      </span>
                    </div>
                  ) : (
                    <p className="m-0 text-xs text-muted">
                      Tự động tạo Tunnel + cập nhật an toàn DNS CNAME (không sợ lỗi trùng bản ghi cũ) + kiểm tra kết nối HTTPS thực tế.
                    </p>
                  )}
                </div>
              </div>
            ) : null}
          </div>
        )
      ) : null}

      {/* =====================================================================
          TAB 2: DIRECT ZERO TRUST CONNECTOR TOKEN (eyJh...) + PUBLIC HOSTNAME
         ===================================================================== */}
      {activeTab === 'connector' ? (
        <div role="tabpanel" className="grid gap-3 min-w-0 animate-fade-in">
          {hasSavedConnector && effectiveCf?.connector ? (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-[6px] border border-accent-border bg-accent-surface px-3.5 py-2.5 text-xs min-w-0">
              <div className="flex flex-wrap items-center gap-x-4 gap-y-1 min-w-0">
                <span className="font-mono font-semibold text-accent">
                  ✓ ZERO TRUST CONNECTOR ĐÃ LƯU
                </span>
                {effectiveCf.connector.tokenPreview ? (
                  <span>
                    <span className="text-secondary">Token: </span>
                    <Code>{effectiveCf.connector.tokenPreview}</Code>
                  </span>
                ) : null}
                {effectiveCf.connector.tunnelId ? (
                  <span>
                    <span className="text-secondary">Tunnel ID: </span>
                    <Code>{effectiveCf.connector.tunnelId}</Code>
                  </span>
                ) : null}
                {effectiveCf.connector.hostname ? (
                  <span>
                    <span className="text-secondary">Hostname: </span>
                    <Code>{effectiveCf.connector.hostname}</Code>
                  </span>
                ) : null}
              </div>

              <Button
                size="sm"
                variant="danger"
                busy={busyAction === 'delete-connector'}
                disabled={isAnyBusy}
                onClick={() => void handleDeleteSavedConnector()}
              >
                <Trash2 size={12} aria-hidden="true" />
                <span>Xoá Connector</span>
              </Button>
            </div>
          ) : null}

          <div className="rounded-[6px] border border-border bg-well p-3.5 grid gap-3 min-w-0">
            {props.portSelectorSlot ? (
              <div className="pb-2.5 border-b border-border-soft min-w-0">
                {props.portSelectorSlot}
              </div>
            ) : null}

            <Field
              label={
                hasSavedConnector
                  ? 'Câu lệnh hoặc mã Connector Token (eyJh...) — Để trống nếu dùng lại mã đã lưu'
                  : 'Câu lệnh hoặc mã Connector Token (eyJh...)'
              }
            >
              <div className="relative min-w-0">
                <Input
                  type={showConnectorToken ? 'text' : 'password'}
                  name="cloudflare-connector-token"
                  autoComplete="off"
                  spellCheck={false}
                  disabled={isAnyBusy}
                  value={connectorInput}
                  onChange={(e) => setConnectorInput(e.target.value)}
                  placeholder={
                    hasSavedConnector
                      ? `Đang dùng sẵn ${effectiveCf?.connector?.tokenPreview ?? 'eyJh…'} — dán mới nếu muốn thay thế…`
                      : 'Dán nguyên câu lệnh cloudflared.exe service install eyJhIjoi... hoặc chuỗi eyJh...'
                  }
                  aria-label="Câu lệnh hoặc mã Connector Token (eyJh...)"
                  className="pr-20 font-mono text-xs"
                />
                <div className="absolute right-1.5 top-1/2 -translate-y-1/2 flex items-center gap-1">
                  <button
                    type="button"
                    onClick={() => setShowConnectorToken((prev) => !prev)}
                    title={showConnectorToken ? 'Ẩn Connector Token' : 'Hiện Connector Token'}
                    aria-label={showConnectorToken ? 'Ẩn Connector Token' : 'Hiện Connector Token'}
                    className="rounded-[2px] p-1 text-muted hover:bg-raised hover:text-fg transition-colors cursor-pointer"
                  >
                    {showConnectorToken ? <EyeOff size={13} /> : <Eye size={13} />}
                  </button>
                  {connectorInput.length > 0 ? (
                    <button
                      type="button"
                      onClick={() => setConnectorInput('')}
                      title="Xoá ô nhập"
                      aria-label="Xoá ô nhập"
                      className="rounded-[2px] p-1 text-muted hover:bg-raised hover:text-fg transition-colors cursor-pointer"
                    >
                      <X size={13} />
                    </button>
                  ) : (
                    <button
                      type="button"
                      onClick={() => void handlePasteText(setConnectorInput)}
                      title="Dán nhanh câu lệnh từ Clipboard"
                      aria-label="Dán nhanh câu lệnh từ Clipboard"
                      className="rounded-[2px] p-1 text-muted hover:bg-raised hover:text-fg transition-colors cursor-pointer"
                    >
                      <ClipboardPaste size={13} />
                    </button>
                  )}
                </div>
              </div>
            </Field>

            {/* Instant Client-Side Token Extraction Badge */}
            {rawConnectorTrimmed.length > 0 ? (
              connectorPreview.valid ? (
                <div className="flex flex-wrap items-center gap-2 rounded-[4px] border border-accent-border bg-accent-surface px-2.5 py-1.5 font-mono text-[11px] text-accent animate-fade-in">
                  <span>✓ Đã bóc tách mã Tunnel tự động</span>
                  {connectorPreview.tunnelId ? (
                    <span className="text-fg">· Tunnel ID: {connectorPreview.tunnelId}</span>
                  ) : null}
                  {connectorPreview.accountId ? (
                    <span className="text-secondary">
                      · Account: {connectorPreview.accountId.slice(0, 10)}…
                    </span>
                  ) : null}
                </div>
              ) : (
                <div className="rounded-[4px] border border-warn-border bg-warn-surface px-2.5 py-1.5 font-mono text-[11px] text-warn animate-fade-in">
                  Chưa phát hiện chuỗi mã bắt đầu bằng eyJ… hợp lệ. Hãy copy câu lệnh Install connector từ Cloudflare Zero Trust → Networks → Tunnels.
                </div>
              )
            ) : null}

            <Field label="Tên miền Public Hostname đã trỏ trên Zero Trust">
              <div className="grid gap-1.5 min-w-0">
                <Input
                  name="cloudflare-connector-hostname"
                  autoComplete="off"
                  spellCheck={false}
                  disabled={isAnyBusy}
                  value={connectorHostnameInput}
                  onChange={(e) => {
                    setConnectorHostEdited(true);
                    setConnectorHostnameInput(e.target.value);
                  }}
                  placeholder="mcp.yourdomain.com"
                  aria-label="Tên miền Public Hostname đã trỏ trên Zero Trust"
                  className="font-mono text-xs"
                />
                {effectiveCf?.domain && connectorHostnameInput.trim() !== `mcp.${effectiveCf.domain}` ? (
                  <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-muted">
                    <span>Gợi ý theo tên miền đã liên kết:</span>
                    <button
                      type="button"
                      onClick={() => {
                        setConnectorHostEdited(true);
                        setConnectorHostnameInput(`mcp.${effectiveCf.domain}`);
                      }}
                      className="rounded-[2px] border border-border bg-panel px-1.5 py-0.5 font-mono text-[10px] text-blue hover:border-border-strong cursor-pointer"
                    >
                      mcp.{effectiveCf.domain}
                    </button>
                  </div>
                ) : null}
                {connectorHostResolution.hintError ? (
                  <p className="m-0 font-mono text-xs text-warn">
                    {connectorHostResolution.hintError}
                  </p>
                ) : connectorHostResolution.hostname ? (
                  <p className="m-0 text-xs text-secondary">
                    Đảm bảo trong mục <strong>Public Hostname</strong> trên Cloudflare Zero Trust bạn đã trỏ{' '}
                    <Code>{connectorHostResolution.hostname}</Code> về{' '}
                    <Code>
                      http://127.0.0.1:{props.targetPort ?? 7410}
                    </Code>
                    .
                  </p>
                ) : null}
              </div>
            </Field>

            <div className="flex flex-wrap items-center gap-2 pt-1">
              {hasLaunchTarget ? (
                <>
                  <Button
                    variant="primary"
                    busy={busyAction === 'launch-connector' || Boolean(props.externalBusy)}
                    disabled={!canUseConnectorAuth || !connectorHostResolution.hostname || isAnyBusy}
                    onClick={() => void handleLaunchConnectorTunnel()}
                  >
                    <Rocket size={14} aria-hidden="true" />
                    <span>Chạy Connector &amp; Lấy Thông Số OAuth 01→08 Ngay</span>
                  </Button>
                  <Button
                    variant="subtle"
                    busy={busyAction === 'save-connector'}
                    disabled={
                      !canUseConnectorAuth ||
                      Boolean(connectorHostnameInput.trim() && !connectorHostResolution.hostname) ||
                      isAnyBusy
                    }
                    onClick={() => void handleSaveConnectorOnly()}
                  >
                    <Save size={13} aria-hidden="true" />
                    <span>Lưu cấu hình Connector</span>
                  </Button>
                </>
              ) : (
                <Button
                  variant="primary"
                  busy={busyAction === 'save-connector'}
                  disabled={
                    !canUseConnectorAuth ||
                    Boolean(connectorHostnameInput.trim() && !connectorHostResolution.hostname) ||
                    isAnyBusy
                  }
                  onClick={() => void handleSaveConnectorOnly()}
                >
                  <Save size={14} aria-hidden="true" />
                  <span>Lưu cấu hình Connector</span>
                </Button>
              )}
            </div>
          </div>
        </div>
      ) : null}

      <ErrorNote message={localError ?? props.cfError ?? internalFetchError ?? null} />
    </div>
  );
}
