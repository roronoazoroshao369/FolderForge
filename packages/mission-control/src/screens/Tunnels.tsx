import { useMemo, useState } from 'react';
import {
  Check,
  Copy,
  MessageSquare,
  Pencil,
  Play,
  Plug,
  RefreshCw,
  Share2,
  Shield,
  Trash2,
  X,
  Zap,
} from 'lucide-react';
import { api } from '../api';
import { CloudflareQuickConnect } from '../CloudflareQuickConnect';
import { useAction, useApi } from '../hooks';
import { useI18n } from '../i18n';
import {
  TunnelProviderPicker,
  getTunnelProviderMeta,
  resolveTunnelProviders,
} from '../TunnelProviderPicker';
import { WebMcpConnectPanel } from '../WebMcpConnectPanel';
import {
  Banner,
  Button,
  Card,
  Code,
  DataTable,
  EmptyState,
  ErrorNote,
  Field,
  Input,
  Modal,
  PageHeader,
  SkeletonRows,
  StatePill,
  cx,
  useToast,
} from '../ui';
import type {
  CloudflareStatus,
  FleetInstance,
  OpenAiTunnelStatus,
  TunnelProviderId,
  TunnelProviderStatus,
  TunnelRecord,
} from '../types';

function parseTargetPort(raw: string): number | null {
  const trimmed = raw.trim();
  if (!/^\d{1,5}$/.test(trimmed)) return null;
  const numeric = Number(trimmed);
  if (!Number.isInteger(numeric) || numeric < 1 || numeric > 65535) return null;
  return numeric;
}

export function TunnelsScreen() {
  const { locale, tx } = useI18n();
  const toast = useToast();
  const tunnels = useApi<{ tunnels: TunnelRecord[] }>('/tunnels');
  const providersQuery = useApi<{ providers: TunnelProviderStatus[] }>('/tunnels/providers');
  const cf = useApi<CloudflareStatus>('/cloudflare/status');
  const fleet = useApi<{ instances: FleetInstance[] }>('/fleet');
  const action = useAction();

  // Cloudflare Fixed Domain Card target selection (:7410 root MCP, running Fleet, or custom port)
  const [cfTargetKey, setCfTargetKey] = useState<string>('root:7410');
  const [cfCustomPort, setCfCustomPort] = useState<string>('');

  // Live hostname editing for running connector-token tunnels
  const [editingTunnelId, setEditingTunnelId] = useState<string | null>(null);
  const [editingHostname, setEditingHostname] = useState<string>('');
  const [hostnameBusy, setHostnameBusy] = useState<boolean>(false);

  // Free Tunnel Hub state
  const [port, setPort] = useState('');
  const [provider, setProvider] = useState<TunnelProviderId>('auto');
  const [subdomain, setSubdomain] = useState('');
  const [ngrokAuthtoken, setNgrokAuthtoken] = useState('');
  const [installBusy, setInstallBusy] = useState<'cloudflare' | 'bore' | null>(null);
  const [installError, setInstallError] = useState<string | null>(null);
  const [webConnectTunnel, setWebConnectTunnel] = useState<TunnelRecord | null>(null);

  // Collapsible OpenAI Secure MCP Tunnel state
  const [gptExpanded, setGptExpanded] = useState(false);
  const gpt = useApi<OpenAiTunnelStatus>('/openai-tunnel/status');
  const staleSupervisor = gpt.error !== null && gpt.data?.configured === true;
  const supervisorState = gpt.data?.running ? 'running' : 'not observed running';
  const [gptTunnelId, setGptTunnelId] = useState('');
  const [gptKeyEnv, setGptKeyEnv] = useState('CONTROL_PLANE_API_KEY');
  const [gptKey, setGptKey] = useState('');
  const [gptBusy, setGptBusy] = useState(false);
  const [gptError, setGptError] = useState<string | null>(null);
  const [gptVerify, setGptVerify] = useState<{ ok: boolean; text: string } | null>(null);

  const resolvedProviders = useMemo(
    () => resolveTunnelProviders(providersQuery.data?.providers),
    [providersQuery.data?.providers],
  );

  const readyCount = useMemo(
    () => resolvedProviders.filter((p) => p.availability === 'ready').length,
    [resolvedProviders],
  );
  const autoSetupCount = useMemo(
    () => resolvedProviders.filter((p) => p.availability === 'auto-install').length,
    [resolvedProviders],
  );

  const parsedPort = parseTargetPort(port);
  const portInvalidHint =
    port.trim().length > 0 && parsedPort === null
      ? 'Enter a valid TCP port between 1 and 65535.'
      : null;

  const runningInstances = useMemo(
    () => ((fleet.data && fleet.data.instances) || []).filter((inst) => inst.state === 'running'),
    [fleet.data],
  );

  const resolvedCfTarget = useMemo(() => {
    if (cfTargetKey === 'root:7410') {
      return {
        fleetId: undefined as string | undefined,
        contextName: undefined as string | undefined,
        targetPort: 7410 as number | null,
      };
    }
    if (cfTargetKey.startsWith('fleet:')) {
      const id = cfTargetKey.slice('fleet:'.length);
      const found = runningInstances.find((inst) => inst.id === id);
      if (found) {
        return {
          fleetId: found.id,
          contextName: found.name || found.id,
          targetPort: found.port,
        };
      }
      return {
        fleetId: undefined,
        contextName: undefined,
        targetPort: 7410,
      };
    }
    return {
      fleetId: undefined,
      contextName: undefined,
      targetPort: parseTargetPort(cfCustomPort),
    };
  }, [cfCustomPort, cfTargetKey, runningInstances]);

  const installProviderBinary = async (target: 'cloudflare' | 'bore') => {
    setInstallBusy(target);
    setInstallError(null);
    try {
      await api('/tunnels/providers/install', {
        method: 'POST',
        body: { provider: target },
      });
      providersQuery.reload();
      toast('success', `${target} standalone binary installed and ready`);
    } catch (e) {
      setInstallError(e instanceof Error ? e.message : String(e));
    } finally {
      setInstallBusy(null);
    }
  };

  const start = async () => {
    if (parsedPort === null) return;
    const cleanSub = subdomain.trim().toLowerCase();
    const cleanNgrok = ngrokAuthtoken.trim();
    const ok = await action.run('/tunnels', {
      targetPort: parsedPort,
      provider,
      ...(provider === 'localtunnel' && cleanSub ? { subdomain: cleanSub } : {}),
      ...(provider === 'ngrok' && cleanNgrok ? { ngrokAuthtoken: cleanNgrok } : {}),
    });
    if (ok) {
      setPort('');
      setSubdomain('');
      tunnels.reload();
      providersQuery.reload();
      toast('success', `Public tunnel (${provider}) active — copy your MCP endpoint below`);
    }
  };

  const dismissTunnel = async (id: string) => {
    try {
      await api(`/tunnels/${encodeURIComponent(id)}`, { method: 'DELETE' });
      tunnels.reload();
      toast('success', `Cleared settled tunnel ${id}`);
    } catch (e) {
      toast('error', e instanceof Error ? e.message : String(e));
    }
  };

  const [resumingId, setResumingId] = useState<string | null>(null);
  const resumeTunnel = async (t: TunnelRecord) => {
    if (resumingId !== null || action.busy) return;
    setResumingId(t.id);
    try {
      const res = await api<{
        ok?: boolean;
        publicUrl?: string;
        data?: TunnelRecord;
        tunnel?: TunnelRecord;
        message?: string;
        error?: string;
      }>(`/tunnels/${encodeURIComponent(t.id)}/start`, {
        method: 'POST',
        body: {},
      });
      if (res.ok === false) {
        throw new Error(res.message ?? res.error ?? `Không thể chạy lại tunnel ${t.id}.`);
      }
      tunnels.reload();
      cf.reload();
      const revived = res.data ?? res.tunnel;
      const url = res.publicUrl ?? revived?.publicUrl ?? t.publicUrl;
      toast('success', `Đã chạy lại ${url ?? t.id} thành công!`);
      if (revived && revived.publicUrl) {
        setWebConnectTunnel(revived);
      }
    } catch (e) {
      toast('error', e instanceof Error ? e.message : String(e));
    } finally {
      setResumingId(null);
    }
  };

  const [togglingAutoId, setTogglingAutoId] = useState<string | null>(null);
  const toggleAutoReconnect = async (t: TunnelRecord) => {
    if (togglingAutoId !== null) return;
    const nextValue = t.autoReconnect === false;
    setTogglingAutoId(t.id);
    try {
      await api(`/tunnels/${encodeURIComponent(t.id)}/auto-reconnect`, {
        method: 'POST',
        body: { autoReconnect: nextValue },
      });
      tunnels.reload();
      toast(
        'success',
        nextValue
          ? `Đã bật Tự khởi động khi mở máy cho ${t.hostname ?? t.id}`
          : `Đã tắt Tự khởi động cho ${t.hostname ?? t.id}`,
      );
    } catch (e) {
      toast('error', e instanceof Error ? e.message : String(e));
    } finally {
      setTogglingAutoId(null);
    }
  };

  const saveTunnelHostname = async (tunnelId: string) => {
    const cleaned = editingHostname
      .trim()
      .toLowerCase()
      .replace(/^https?:\/\//, '')
      .split('/')[0]!
      .replace(/\.+$/, '');
    if (!cleaned || hostnameBusy) return;
    setHostnameBusy(true);
    try {
      await api(`/tunnels/${encodeURIComponent(tunnelId)}/hostname`, {
        method: 'POST',
        body: { hostname: cleaned },
      });
      setEditingTunnelId(null);
      setEditingHostname('');
      tunnels.reload();
      cf.reload();
      toast('success', `Đã cập nhật Public Hostname sang ${cleaned}`);
    } catch (e) {
      toast('error', e instanceof Error ? e.message : String(e));
    } finally {
      setHostnameBusy(false);
    }
  };

  const saveGpt = async () => {
    setGptBusy(true);
    setGptError(null);
    setGptVerify(null);
    try {
      await api('/openai-tunnel/config', {
        method: 'POST',
        body: {
          tunnelId: gptTunnelId.trim(),
          apiKeyEnv: gptKeyEnv.trim() || 'CONTROL_PLANE_API_KEY',
          ...(gptKey.trim() ? { apiKey: gptKey.trim() } : {}),
        },
      });
      setGptTunnelId('');
      setGptKey('');
      gpt.reload();
      toast('success', 'ChatGPT tunnel config saved');
    } catch (e) {
      setGptError(e instanceof Error ? e.message : String(e));
    } finally {
      setGptBusy(false);
    }
  };

  // Verify probes the OpenAI API with the pasted key (or the saved/env one)
  // without persisting anything — answers "is this key actually valid?".
  const verifyGpt = async () => {
    setGptBusy(true);
    setGptVerify(null);
    try {
      const result = await api<{ ok: boolean; scope?: string; message?: string }>(
        '/openai-tunnel/verify',
        { method: 'POST', body: gptKey.trim() ? { apiKey: gptKey.trim() } : {} },
      );
      setGptVerify({ ok: true, text: result.message ?? 'Key authenticated with OpenAI' });
    } catch (e) {
      setGptVerify({ ok: false, text: e instanceof Error ? e.message : String(e) });
    } finally {
      setGptBusy(false);
    }
  };

  const unlinkGpt = async () => {
    setGptBusy(true);
    setGptError(null);
    try {
      await api('/openai-tunnel/config', { method: 'DELETE' });
      gpt.reload();
      toast('success', 'ChatGPT tunnel config unlinked');
    } catch (e) {
      setGptError(e instanceof Error ? e.message : String(e));
    } finally {
      setGptBusy(false);
    }
  };

  const startGpt = async () => {
    const ok = await action.run('/openai-tunnel/start');
    if (ok) {
      gpt.reload();
      toast('success', 'ChatGPT tunnel supervisor started');
    }
  };

  const stopGpt = async () => {
    const ok = await action.run('/openai-tunnel/stop');
    if (ok) {
      gpt.reload();
      toast('success', 'ChatGPT tunnel supervisor stop requested; process exit unverified.');
    }
  };

  const records = (tunnels.data && tunnels.data.tunnels) || [];
  const cfData = cf.data;
  const selectedProviderMeta = getTunnelProviderMeta(provider, resolvedProviders);
  const showGptSetup = Boolean(gptExpanded || gptError || gpt.error || gptVerify);

  const cfPortSelectorSlot = (
    <div className="grid gap-2 min-w-0">
      <div className="flex flex-wrap items-center gap-1.5 text-xs min-w-0">
        <span className="font-mono text-[11px] uppercase tracking-[0.06em] text-secondary mr-1">
          Chọn cổng MCP cần gắn tên miền:
        </span>
        <button
          type="button"
          onClick={() => setCfTargetKey('root:7410')}
          className={cx(
            'inline-flex items-center gap-1.5 rounded-[4px] border px-2.5 py-1 font-mono text-[11px] transition-colors cursor-pointer',
            cfTargetKey === 'root:7410'
              ? 'border-accent-border bg-accent-surface text-accent font-semibold'
              : 'border-border bg-panel text-fg hover:border-border-strong hover:bg-raised',
          )}
        >
          <span>:7410</span>
          <span className="text-muted">(root MCP)</span>
        </button>

        {runningInstances.map((inst) => {
          const key = `fleet:${inst.id}`;
          const active = cfTargetKey === key;
          return (
            <button
              key={key}
              type="button"
              onClick={() => setCfTargetKey(key)}
              className={cx(
                'inline-flex items-center gap-1.5 rounded-[4px] border px-2.5 py-1 font-mono text-[11px] transition-colors cursor-pointer max-w-full',
                active
                  ? 'border-accent-border bg-accent-surface text-accent font-semibold'
                  : 'border-border bg-panel text-fg hover:border-border-strong hover:bg-raised',
              )}
            >
              <span>:{inst.port}</span>
              <span className="text-muted truncate">({inst.name || inst.id})</span>
            </button>
          );
        })}

        <button
          type="button"
          onClick={() => setCfTargetKey('custom')}
          className={cx(
            'inline-flex items-center gap-1 rounded-[4px] border px-2.5 py-1 font-mono text-[11px] transition-colors cursor-pointer',
            cfTargetKey === 'custom'
              ? 'border-accent-border bg-accent-surface text-accent font-semibold'
              : 'border-border bg-panel text-fg hover:border-border-strong hover:bg-raised',
          )}
        >
          <span>Cổng tuỳ chỉnh…</span>
        </button>
      </div>

      {cfTargetKey === 'custom' ? (
        <div className="flex flex-wrap items-center gap-2 max-w-xs animate-fade-in">
          <Input
            name="cloudflare-custom-port"
            autoComplete="off"
            spellCheck={false}
            inputMode="numeric"
            value={cfCustomPort}
            onChange={(e) => setCfCustomPort(e.target.value)}
            placeholder="Nhập cổng TCP (ví dụ: 4444)…"
            aria-label="Cổng TCP nội bộ cần gắn tên miền cố định"
            className="font-mono text-xs"
          />
          {cfCustomPort.trim().length > 0 && resolvedCfTarget.targetPort === null ? (
            <span className="font-mono text-[11px] text-warn">
              Nhập số cổng hợp lệ từ 1 đến 65535.
            </span>
          ) : null}
        </div>
      ) : null}
    </div>
  );

  const activeFixedTunnel = records.find(
    (t) => (t.kind === 'named' || t.authSource === 'connector-token') && t.state === 'running',
  );
  const [cfExpandedManual, setCfExpandedManual] = useState<boolean | null>(null);
  const showFullCfWizard =
    cfExpandedManual !== null ? cfExpandedManual : !activeFixedTunnel;

  return (
    <div className="grid gap-6 min-w-0">
      <PageHeader
        title="Tunnels"
        subtitle={tx(
          'Mở đường dẫn HTTPS công khai 1-chạm cho MCP — tên miền Cloudflare cố định, Zero Trust Connector và 9 nhà cung cấp miễn phí tức thì.',
          'Expose local MCP endpoints publicly in 1 click — fixed Cloudflare custom domains & Zero Trust connectors, 9 free instant tunnel providers, plus OpenAI supervisor.',
        )}
      />

      <Banner tone="warn">
        {locale === 'vi' ? (
          <>
            Cổng Tunnel mở truy cập ra <strong>Internet công khai</strong>. Chỉ mở cho các máy chủ đã bật xác thực bảo mật (Token / OAuth 2.0); mọi thao tác đều được ghi nhật ký kiểm soát.
          </>
        ) : (
          <>
            Tunnels expose a local port <strong>publicly</strong>. Only expose token-protected endpoints;
            starting one is a HIGH-risk, policy-gated action.
          </>
        )}
      </Banner>

      {/* First-Class Cloudflare Fixed Domain & Zero Trust Connector Card (Smart Auto-Collapse when running!) */}
      <Card
        title={tx(
          'Tên Miền Cố Định Cloudflare (HTTPS Vĩnh Viễn · Không Đổi Khi Tắt Máy)',
          'Cloudflare Fixed Domain & Zero Trust Tunnel (Permanent HTTPS)',
        )}
        hint={
          cfData?.configured
            ? tx(`đã liên kết · ${cfData.domain}`, `linked · ${cfData.domain}`)
            : cfData?.connector?.configured
              ? `Zero Trust · ${cfData.connector.hostname ?? 'connector saved'}`
              : tx('1-Click API Token hoặc Zero Trust eyJh…', '1-Click API Token or Zero Trust eyJh…')
        }
        actions={
          activeFixedTunnel ? (
            <Button
              size="sm"
              variant={showFullCfWizard ? 'ghost' : 'subtle'}
              onClick={() => setCfExpandedManual(!showFullCfWizard)}
            >
              <span>
                {showFullCfWizard
                  ? tx('Thu gọn khung thiết lập', 'Collapse setup')
                  : tx('+ Tạo thêm / Đổi tên miền Cloudflare', 'Configure custom domain')}
              </span>
            </Button>
          ) : null
        }
      >
        {!showFullCfWizard && activeFixedTunnel ? (
          <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between min-w-0">
            <div className="flex flex-wrap items-center gap-2.5 min-w-0">
              <span className="inline-flex items-center gap-1.5 rounded-[4px] border border-accent-border bg-accent-surface px-2.5 py-1 font-mono text-xs font-semibold text-accent">
                <span className="w-2 h-2 rounded-full bg-accent animate-pulse-dot" aria-hidden="true" />
                <span>{tx('Đang chạy ổn định', 'Active HTTPS')}</span>
              </span>
              {activeFixedTunnel.publicUrl ? (
                <Code className="text-fg font-semibold">
                  {activeFixedTunnel.publicUrl.replace(/\/+$/, '')}/mcp
                </Code>
              ) : null}
              <span className="text-xs text-muted">
                {tx(
                  '— Bảng quản lý Tunnel đang hiển thị ngay bên dưới.',
                  '— Manage active tunnels directly in the table below.',
                )}
              </span>
            </div>
            <div className="flex flex-wrap items-center gap-2 shrink-0">
              <Button
                size="sm"
                variant="primary"
                onClick={() => setWebConnectTunnel(activeFixedTunnel)}
              >
                <Plug size={12} aria-hidden="true" />
                <span>Web AI / OAuth 2.0</span>
              </Button>
              <Button
                size="sm"
                variant="subtle"
                onClick={() => setCfExpandedManual(true)}
              >
                <span>{tx('Mở thiết lập / Gắn thêm cổng', 'Open setup')}</span>
              </Button>
            </div>
          </div>
        ) : (
          <CloudflareQuickConnect
            cf={cfData}
            cfLoading={cf.loading}
            cfError={cf.error}
            onCfMutated={() => {
              cf.reload();
              tunnels.reload();
            }}
            fleetId={resolvedCfTarget.fleetId}
            contextName={resolvedCfTarget.contextName}
            targetPort={resolvedCfTarget.targetPort}
            portSelectorSlot={cfPortSelectorSlot}
            onTunnelStarted={(publicUrl, record) => {
              cf.reload();
              tunnels.reload();
              fleet.reload();
              setCfExpandedManual(false);
              const portUsed = record?.targetPort ?? resolvedCfTarget.targetPort ?? 7410;
              setWebConnectTunnel(
                record ?? {
                  id: 'cf-named-live',
                  kind: 'named',
                  provider: 'cloudflare',
                  targetPort: portUsed,
                  targetUrl: `http://127.0.0.1:${portUsed}`,
                  publicUrl,
                  state: 'running',
                },
              );
            }}
          />
        )}
      </Card>

      <Card
        title={tx('Danh sách Tunnel đang quản lý', 'Tunnels')}
        hint={tx(`${records.length} kết nối`, `${records.length} tracked`)}
      >
        {tunnels.loading ? (
          <SkeletonRows rows={2} />
        ) : (
          <DataTable
            head={['Tunnel', 'Kind / Provider', 'Target', 'Public URL', 'State', 'Action']}
            rows={records.map((t) => {
              const effectiveProviderId = t.provider ?? (t.kind === 'named' ? 'cloudflare' : undefined);
              const providerMeta = getTunnelProviderMeta(effectiveProviderId, resolvedProviders);
              const isConnectorToken = t.authSource === 'connector-token';
              const isApiManagedNamed =
                t.kind === 'named' &&
                !isConnectorToken &&
                Boolean(t.cfTunnelId || t.dnsRecordId);
              const canDismiss =
                (t.state === 'stopped' || t.state === 'failed') &&
                !isApiManagedNamed &&
                t.providerCleanup !== 'pending';
              const isEditingThisHost = editingTunnelId === t.id;

              return [
                <Code key="id" className="whitespace-nowrap break-normal">{t.id}</Code>,
                <div key="k" className="flex flex-col items-start gap-1 min-w-0">
                  {isConnectorToken ? (
                    <div className="flex flex-wrap items-center gap-1.5 min-w-0">
                      <span className="text-xs font-medium text-accent break-all">
                        connector · {t.hostname || 'unassigned'}
                      </span>
                      <button
                        type="button"
                        onClick={() => {
                          setEditingTunnelId(t.id);
                          setEditingHostname(t.hostname ?? '');
                        }}
                        title="Cập nhật Public Hostname cho Zero Trust Connector này"
                        className="inline-flex items-center gap-1 rounded-[2px] border border-border bg-panel px-1.5 py-0.5 font-mono text-[10px] text-secondary hover:border-border-strong hover:text-fg transition-colors cursor-pointer"
                      >
                        <Pencil size={10} aria-hidden="true" />
                        <span>Sửa host</span>
                      </button>
                    </div>
                  ) : t.kind === 'named' ? (
                    <span className="text-xs font-medium text-accent break-all">
                      named · {t.hostname}
                    </span>
                  ) : (
                    <span className="text-xs text-secondary">quick</span>
                  )}

                  {isEditingThisHost ? (
                    <div className="flex flex-wrap items-center gap-1 pt-0.5 min-w-0 animate-fade-in">
                      <Input
                        value={editingHostname}
                        onChange={(e) => setEditingHostname(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') {
                            e.preventDefault();
                            void saveTunnelHostname(t.id);
                          } else if (e.key === 'Escape') {
                            setEditingTunnelId(null);
                          }
                        }}
                        placeholder="mcp.yourdomain.com"
                        aria-label="Public hostname mới cho Connector"
                        className="w-44 py-1 px-2 font-mono text-xs"
                      />
                      <Button
                        size="sm"
                        variant="primary"
                        busy={hostnameBusy}
                        disabled={!editingHostname.trim() || hostnameBusy}
                        onClick={() => void saveTunnelHostname(t.id)}
                      >
                        <Check size={11} aria-hidden="true" />
                        <span>Lưu</span>
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={hostnameBusy}
                        onClick={() => setEditingTunnelId(null)}
                      >
                        <X size={11} aria-hidden="true" />
                      </Button>
                    </div>
                  ) : null}

                  <div className="flex flex-wrap items-center gap-1">
                    {effectiveProviderId ? (
                      <span className="inline-flex items-center gap-1 rounded-[2px] border border-border-strong bg-subtle px-1.5 py-0.5 font-mono text-[10px] tracking-[0.05em] text-blue">
                        {effectiveProviderId}
                        {providerMeta ? (
                          <span className="text-muted">· {providerMeta.protocol.toUpperCase()}</span>
                        ) : null}
                      </span>
                    ) : null}
                    {t.dnsUpserted ? (
                      <span className="inline-flex items-center rounded-[2px] border border-accent-border bg-accent-surface px-1.5 py-0.5 font-mono text-[10px] font-semibold tracking-[0.05em] text-accent">
                        CNAME UPSERTED
                      </span>
                    ) : null}
                    {t.kind === 'named' && t.providerCleanup !== 'acknowledged' ? (
                      <button
                        type="button"
                        disabled={togglingAutoId === t.id}
                        onClick={() => void toggleAutoReconnect(t)}
                        title={
                          t.autoReconnect !== false
                            ? 'Đang bật Tự khởi động khi mở máy — bấm để tắt'
                            : 'Đang tắt Tự khởi động khi mở máy — bấm để bật'
                        }
                        className={cx(
                          'inline-flex items-center gap-1 rounded-[2px] border px-1.5 py-0.5 font-mono text-[10px] tracking-[0.04em] transition-colors cursor-pointer',
                          t.autoReconnect !== false
                            ? 'border-accent-border bg-accent-surface text-accent font-semibold'
                            : 'border-border bg-panel text-muted hover:text-fg hover:border-border-strong',
                        )}
                      >
                        <Zap size={10} aria-hidden="true" />
                        <span>{t.autoReconnect !== false ? 'AUTO-START ON' : 'AUTO-START OFF'}</span>
                      </button>
                    ) : null}
                  </div>
                </div>,
                <Code key="t">{t.targetUrl}</Code>,
                t.publicUrl ? (
                  <div key="u" className="flex flex-col gap-1.5 min-w-0">
                    <a
                      href={t.publicUrl}
                      target="_blank"
                      rel="noreferrer"
                      className="text-blue hover:underline font-mono text-xs break-all"
                    >
                      {t.publicUrl}
                    </a>
                    <div className="flex flex-wrap gap-1.5">
                      <Button
                        size="sm"
                        variant="primary"
                        onClick={() => setWebConnectTunnel(t)}
                      >
                        <Plug size={11} aria-hidden="true" /> Web AI / OAuth 2.0
                      </Button>
                      <Button
                        size="sm"
                        variant="subtle"
                        onClick={() => {
                          const mcpUrl = `${(t.publicUrl ?? '').replace(/\/+$/, '')}/mcp`;
                          void navigator.clipboard
                            .writeText(mcpUrl)
                            .then(() => toast('success', 'Copied MCP URL'))
                            .catch(() => toast('error', 'Failed to copy MCP URL'));
                        }}
                      >
                        <Copy size={11} aria-hidden="true" /> Copy MCP URL
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={() => {
                          const mcpUrl = `${(t.publicUrl ?? '').replace(/\/+$/, '')}/mcp`;
                          const snippet = JSON.stringify(
                            {
                              url: mcpUrl,
                              transport: 'streamable-http',
                              headers: { Authorization: 'Bearer <YOUR_MCP_TOKEN>' },
                            },
                            null,
                            2,
                          );
                          void navigator.clipboard
                            .writeText(snippet)
                            .then(() => toast('success', 'Copied Web MCP JSON'))
                            .catch(() => toast('error', 'Failed to copy Web MCP JSON'));
                        }}
                      >
                        <Copy size={11} aria-hidden="true" /> Copy Web MCP JSON
                      </Button>
                    </div>
                  </div>
                ) : (
                  <span key="u" className="text-muted">—</span>
                ),
                <div key="s" className="flex flex-col items-start gap-1 max-w-md min-w-0">
                  <StatePill value={t.state} />
                  {t.lastError ? (
                    <div
                      role="status"
                      className={cx(
                        'rounded-[4px] border px-2 py-1 font-mono text-[11px] leading-snug break-words w-full',
                        t.state === 'failed'
                          ? 'border-danger-border bg-danger-surface text-danger-soft'
                          : 'border-warn-border bg-warn-surface text-warn',
                      )}
                    >
                      {t.lastError}
                    </div>
                  ) : null}
                  {t.providerCleanup ? (
                    <span className="text-xs text-muted">
                      Provider deletion: {t.providerCleanup}
                    </span>
                  ) : null}
                  {t.state === 'stopping' ||
                  t.state === 'stopped' ||
                  t.providerCleanup ||
                  (t.state === 'failed' && (t.publicUrl || t.cfTunnelId || t.dnsRecordId)) ? (
                    <span className="text-xs text-muted">External exposure unverified</span>
                  ) : null}
                </div>,
                <div key="a" className="flex flex-wrap gap-1.5">
                  {(t.state === 'stopped' || t.state === 'failed') &&
                  !(t.kind === 'named' && t.providerCleanup === 'acknowledged') ? (
                    <Button
                      size="sm"
                      variant="primary"
                      busy={resumingId === t.id}
                      disabled={action.busy || resumingId !== null}
                      title={
                        t.hostname
                          ? `Chạy lại ngay tên miền cố định https://${t.hostname} (giữ nguyên cấu hình DNS Cloudflare)`
                          : `Khởi chạy lại Tunnel trên cổng :${t.targetPort}`
                      }
                      onClick={() => void resumeTunnel(t)}
                    >
                      <Play size={11} aria-hidden="true" />
                      <span>Chạy lại</span>
                    </Button>
                  ) : null}

                  {t.state !== 'stopped' && t.state !== 'failed' ? (
                    <Button
                      size="sm"
                      variant="danger"
                      disabled={action.busy || resumingId !== null}
                      title="Tạm dừng kết nối trên máy tính (giữ nguyên tên miền & DNS trên Cloudflare để lần sau bấm Chạy lại trong 1 giây)"
                      onClick={() =>
                        void action
                          .run('/tunnels/' + encodeURIComponent(t.id) + '/stop')
                          .then((ok) => {
                            if (ok) {
                              tunnels.reload();
                              toast(
                                'success',
                                `${t.hostname ?? t.id} đã tạm dừng — bấm "Chạy lại" bất kỳ lúc nào để bật tiếp!`,
                              );
                            }
                          })
                      }
                    >
                      {t.state === 'stopping' ? 'Retry stop' : 'Tạm dừng (Stop)'}
                    </Button>
                  ) : null}

                  {isApiManagedNamed ? (
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={action.busy || resumingId !== null}
                      title="Xoá hoàn toàn cả Tunnel lẫn bản ghi DNS CNAME này khỏi tài khoản Cloudflare"
                      onClick={() =>
                        void action
                          .run('/tunnels/' + encodeURIComponent(t.id) + '/stop', {
                            cleanup: true,
                          })
                          .then((ok) => {
                            if (ok) {
                              tunnels.reload();
                              toast(
                                'success',
                                t.id + ' đã gửi yêu cầu xoá Tunnel & DNS trên Cloudflare',
                              );
                            }
                          })
                      }
                    >
                      {t.providerCleanup === 'pending'
                        ? 'Xoá hẳn trên Cloudflare'
                        : 'Xoá Tunnel & DNS'}
                    </Button>
                  ) : canDismiss ? (
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={resumingId !== null}
                      onClick={() => void dismissTunnel(t.id)}
                    >
                      <Trash2 size={11} aria-hidden="true" /> Clear
                    </Button>
                  ) : null}
                </div>,
              ];
            })}
            empty={
              <EmptyState
                icon={<Share2 size={22} aria-hidden="true" />}
                title={tx('Chưa có Tunnel nào đang chạy', 'No tunnels running')}
                hint={tx(
                  'Gắn tên miền Cloudflare cố định phía trên hoặc chọn 1 trong 9 cổng Free Tunnel bên dưới để mở kết nối công khai.',
                  'Bind a fixed Cloudflare custom domain above or launch one of the 9 free instant tunnel providers below.',
                )}
              />
            }
          />
        )}
      </Card>

      <Card
        title={tx(
          'Cổng Tunnel Miễn Phí Tức Thì (Không Cần Tên Miền Riêng)',
          'Free Tunnel Hub — Start Public Tunnel',
        )}
        hint={tx(
          '9 nhà cung cấp miễn phí · bật ngay trong 1 giây',
          '9 free providers · zero domain required',
        )}
      >
        <div className="grid gap-4 min-w-0">
          <div className="flex flex-wrap items-center justify-between gap-2 pb-3 border-b border-border-soft">
            <div className="flex flex-wrap items-center gap-2 text-xs">
              <span className="inline-flex items-center gap-1.5 rounded-[4px] bg-accent-surface px-2.5 py-0.5 font-mono text-[11px] font-medium text-accent">
                <Shield size={12} aria-hidden="true" />
                {readyCount} {tx('SẴN SÀNG', 'READY')}
              </span>
              <span className="inline-flex items-center gap-1.5 rounded-[4px] bg-info-surface px-2.5 py-0.5 font-mono text-[11px] font-medium text-blue">
                {autoSetupCount} AUTO-SETUP
              </span>
              <span className="text-muted">
                {tx(
                  'Chọn nhà cung cấp bên dưới, chọn cổng nội bộ và bật đường dẫn MCP công khai tạm thời.',
                  'Pick a provider below, enter a local port, and launch an instant public MCP URL.',
                )}
              </span>
            </div>

            <Button
              size="sm"
              variant="subtle"
              disabled={providersQuery.loading || installBusy !== null}
              onClick={() => {
                providersQuery.reload();
                tunnels.reload();
                toast('success', tx('Đang quét lại các công cụ Tunnel trên máy', 'Re-checking local tunnel providers'));
              }}
            >
              <RefreshCw size={12} aria-hidden="true" />
              {tx('Quét lại công cụ', 'Re-check providers')}
            </Button>
          </div>

          <TunnelProviderPicker
            value={provider}
            onChange={setProvider}
            providers={providersQuery.data?.providers}
            subdomain={subdomain}
            onSubdomainChange={setSubdomain}
            ngrokAuthtoken={ngrokAuthtoken}
            onNgrokAuthtokenChange={setNgrokAuthtoken}
            disabled={action.busy}
            installingProvider={installBusy}
            onInstallBinary={(target) => void installProviderBinary(target)}
          />

          <div className="rounded-[6px] border border-border/70 bg-well/80 p-3.5 grid gap-3">
            <div className="flex flex-wrap items-end gap-3">
              <Field label={tx('Cổng nội bộ (Local port)', 'Local port')} className="w-full sm:w-56">
                <Input
                  name="target-port"
                  autoComplete="off"
                  spellCheck={false}
                  value={port}
                  onChange={(e) => setPort(e.target.value)}
                  placeholder={tx('Ví dụ: 7410 hoặc 17411…', 'e.g. 4444 or 7410…')}
                  inputMode="numeric"
                  aria-label="Local port to expose publicly"
                />
              </Field>

              <Button
                variant="primary"
                disabled={parsedPort === null || action.busy}
                busy={action.busy}
                onClick={() => void start()}
              >
                <Zap size={14} aria-hidden="true" />
                {tx('Bật Tunnel miễn phí', 'Start Free Tunnel')}
              </Button>

              {parsedPort !== null && selectedProviderMeta ? (
                <span className="font-mono text-xs text-secondary pb-2">
                  127.0.0.1:{parsedPort} → {selectedProviderMeta.label}
                </span>
              ) : null}
            </div>

            {portInvalidHint ? (
              <p className="m-0 text-xs text-warn font-mono">{portInvalidHint}</p>
            ) : null}

            <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted pt-1 border-t border-border-soft">
              <span>{tx('Chọn nhanh cổng:', 'Quick select port:')}</span>
              <button
                type="button"
                onClick={() => setPort('7410')}
                className={cx(
                  'inline-flex items-center gap-1.5 rounded-[4px] border px-2 py-0.5 font-mono text-[11px] transition-colors cursor-pointer',
                  port.trim() === '7410'
                    ? 'border-accent-border bg-accent-surface text-accent'
                    : 'border-border bg-panel text-fg hover:border-border-strong hover:bg-raised',
                )}
              >
                <span>:7410</span>
                <span className="text-muted">(root MCP)</span>
              </button>
              {runningInstances.map((inst) => {
                const selectedPort = port.trim() === String(inst.port);
                return (
                  <button
                    key={`${inst.id}-${inst.port}`}
                    type="button"
                    onClick={() => setPort(String(inst.port))}
                    className={cx(
                      'inline-flex items-center gap-1.5 rounded-[4px] border px-2 py-0.5 font-mono text-[11px] transition-colors cursor-pointer',
                      selectedPort
                        ? 'border-accent-border bg-accent-surface text-accent'
                        : 'border-border bg-panel text-fg hover:border-border-strong hover:bg-raised',
                    )}
                  >
                    <span>:{inst.port}</span>
                    <span className="text-muted">({inst.name || inst.id})</span>
                  </button>
                );
              })}
            </div>
          </div>

          <ErrorNote
            message={installError ?? providersQuery.error ?? action.error ?? tunnels.error ?? null}
          />
        </div>
      </Card>

      <div className="grid gap-4 min-w-0">
        {gpt.data && gpt.data.configured ? (
          <Card title="ChatGPT tunnel" hint="OpenAI Secure MCP Tunnel — no Cloudflare involved">
            {staleSupervisor ? (
              <p role="status" className="mt-0 text-sm text-muted">
                Refresh failed. Showing last known tunnel settings.
              </p>
            ) : null}
            <div className="grid gap-2 text-sm">
              <div className="flex flex-wrap items-center gap-x-6 gap-y-1">
                <span className="text-muted">Tunnel</span>
                <Code>{gpt.data.tunnelId}</Code>
                <span className="text-muted">API key env</span>
                <Code>{gpt.data.apiKeyEnv}</Code>
                <span className="text-muted">Key in env</span>
                <StatePill value={gpt.data.apiKeyPresent ? 'set' : 'missing'} />
                {gpt.data.apiKeyStored ? (
                  <>
                    <span className="text-muted">Stored key</span>
                    <Code>{gpt.data.keyPreview}</Code>
                  </>
                ) : null}
                <span className="text-muted">Supervisor</span>
                <StatePill
                  value={staleSupervisor ? `Last known: ${supervisorState}` : supervisorState}
                />
              </div>
              <p className="text-xs text-muted">
                Starts the OpenAI tunnel supervisor for this control-plane project (loopback MCP
                server + the official tunnel client). Export the key (
                <Code>{gpt.data.apiKeyEnv}</Code>) into the Mission Control process before starting
                the plane — only the variable name is stored.
              </p>
              <div className="flex flex-wrap gap-1.5">
                {gpt.data.running ? (
                  <Button
                    size="sm"
                    variant="danger"
                    disabled={action.busy || staleSupervisor}
                    busy={action.busy}
                    onClick={() => void stopGpt()}
                  >
                    Stop tunnel
                  </Button>
                ) : (
                  <Button
                    size="sm"
                    variant="primary"
                    disabled={action.busy || staleSupervisor || !gpt.data.apiKeyPresent}
                    busy={action.busy}
                    onClick={() => void startGpt()}
                  >
                    Start tunnel
                  </Button>
                )}
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={gptBusy}
                  busy={gptBusy}
                  onClick={() => void verifyGpt()}
                >
                  Verify key
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={gptBusy}
                  busy={gptBusy}
                  onClick={() => void unlinkGpt()}
                >
                  Unlink config
                </Button>
              </div>
              {gptVerify?.ok ? (
                <p className="text-xs text-accent">{gptVerify.text}</p>
              ) : (
                <ErrorNote message={gptVerify?.text ?? null} />
              )}
              <ErrorNote message={gptError ?? action.error ?? null} />
            </div>
          </Card>
        ) : (
          <Card
            title="ChatGPT tunnel (OpenAI)"
            hint="optional — OpenAI Secure MCP Tunnel supervisor"
          >
            <div className="grid gap-3">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <p className="m-0 text-xs text-secondary max-w-2xl">
                  Connecting directly through OpenAI&apos;s proprietary tunnel client? Save a{' '}
                  <Code>tunnel_*</Code> ID and verify your API key locally without exposing a public
                  HTTP URL.
                </p>
                <Button
                  size="sm"
                  variant="subtle"
                  onClick={() => setGptExpanded((prev) => !prev)}
                >
                  <MessageSquare size={12} aria-hidden="true" />
                  {showGptSetup ? 'Hide setup' : 'Configure OpenAI tunnel'}
                </Button>
              </div>

              {showGptSetup ? (
                <div className="pt-3 border-t border-border-soft animate-fade-in">
                  <div className="flex flex-wrap items-end gap-3">
                    <Field label="Tunnel ID" className="w-full sm:w-80">
                      <Input
                        name="openai-tunnel-id"
                        autoComplete="off"
                        spellCheck={false}
                        value={gptTunnelId}
                        onChange={(e) => setGptTunnelId(e.target.value)}
                        placeholder="tunnel_<32 hex> — platform.openai.com → tunnels…"
                        aria-label="OpenAI tunnel ID"
                      />
                    </Field>
                    <Field label="API key env var" className="w-full sm:w-64">
                      <Input
                        name="openai-api-key-env"
                        autoComplete="off"
                        spellCheck={false}
                        value={gptKeyEnv}
                        onChange={(e) => setGptKeyEnv(e.target.value)}
                        placeholder="CONTROL_PLANE_API_KEY…"
                        aria-label="OpenAI API key environment variable name"
                      />
                    </Field>
                    <Field label="API key (optional)" className="w-full sm:w-72">
                      <Input
                        type="password"
                        name="openai-api-key"
                        autoComplete="off"
                        spellCheck={false}
                        value={gptKey}
                        onChange={(e) => setGptKey(e.target.value)}
                        placeholder="sk-… — stored 0600, or export env var"
                        aria-label="OpenAI API key value (stored locally, optional)"
                      />
                    </Field>
                    <Button
                      variant="primary"
                      disabled={!gptTunnelId.trim() || gptBusy}
                      busy={gptBusy}
                      onClick={() => void saveGpt()}
                    >
                      <MessageSquare size={13} aria-hidden="true" /> Save config
                    </Button>
                    <Button
                      variant="ghost"
                      disabled={!gptKey.trim() || gptBusy}
                      busy={gptBusy}
                      onClick={() => void verifyGpt()}
                    >
                      Verify key
                    </Button>
                  </div>
                  <p className="mt-2 text-xs text-muted">
                    Saved at <Code>.folderforge/openai-tunnel-config.json</Code> (0600). Paste the
                    key itself (stored like the Cloudflare token, later shown only as …last4) or
                    export the env var before starting the plane. Verify probes the OpenAI API
                    without saving.
                  </p>
                  {gptVerify?.ok ? (
                    <p className="mt-2 text-xs text-accent">{gptVerify.text}</p>
                  ) : (
                    <ErrorNote message={gptVerify?.text ?? null} />
                  )}
                  <ErrorNote message={gptError ?? gpt.error ?? null} />
                </div>
              ) : null}
            </div>
          </Card>
        )}
      </div>

      {webConnectTunnel ? (
        <Modal
          open
          size="xl"
          title={`Web AI (OAuth 2.0 & Non-Auth) — :${webConnectTunnel.targetPort}`}
          onClose={() => setWebConnectTunnel(null)}
        >
          <div className="grid gap-3 min-w-0">
            <WebMcpConnectPanel
              fleetId={
                (fleet.data?.instances ?? []).find(
                  (inst) => inst.port === webConnectTunnel.targetPort,
                )?.id
              }
              publicUrl={webConnectTunnel.publicUrl}
              onFleetMutated={() => {
                tunnels.reload();
                fleet.reload();
                cf.reload();
              }}
            />
            <div className="flex justify-end border-t border-border-soft pt-2.5">
              <Button size="sm" variant="ghost" onClick={() => setWebConnectTunnel(null)}>
                Đóng (Done)
              </Button>
            </div>
          </div>
        </Modal>
      ) : null}
    </div>
  );
}
