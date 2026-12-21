import { useMemo, useState } from 'react';
import {
  Cloud,
  Copy,
  MessageSquare,
  Plug,
  RefreshCw,
  Share2,
  Shield,
  Trash2,
  Zap,
} from 'lucide-react';
import { api } from '../api';
import { useAction, useApi } from '../hooks';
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
  const toast = useToast();
  const tunnels = useApi<{ tunnels: TunnelRecord[] }>('/tunnels');
  const providersQuery = useApi<{ providers: TunnelProviderStatus[] }>('/tunnels/providers');
  const cf = useApi<CloudflareStatus>('/cloudflare/status');
  const fleet = useApi<{ instances: FleetInstance[] }>('/fleet');
  const action = useAction();

  // Free Tunnel Hub state
  const [port, setPort] = useState('');
  const [provider, setProvider] = useState<TunnelProviderId>('auto');
  const [subdomain, setSubdomain] = useState('');
  const [ngrokAuthtoken, setNgrokAuthtoken] = useState('');
  const [installBusy, setInstallBusy] = useState<'cloudflare' | 'bore' | null>(null);
  const [installError, setInstallError] = useState<string | null>(null);
  const [webConnectTunnel, setWebConnectTunnel] = useState<TunnelRecord | null>(null);

  // Collapsible Advanced Integrations state (auto-expands whenever configured or displaying errors)
  const [cfExpanded, setCfExpanded] = useState(false);
  const [gptExpanded, setGptExpanded] = useState(false);

  // Cloudflare Named DNS config state
  const [cfToken, setCfToken] = useState('');
  const [cfAccount, setCfAccount] = useState('');
  const [cfDomain, setCfDomain] = useState('');
  const [cfBusy, setCfBusy] = useState(false);
  const [cfError, setCfError] = useState<string | null>(null);

  // OpenAI Secure MCP Tunnel supervisor state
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

  const link = async () => {
    setCfBusy(true);
    setCfError(null);
    try {
      await api('/cloudflare/config', {
        method: 'POST',
        body: {
          apiToken: cfToken.trim(),
          accountId: cfAccount.trim(),
          domain: cfDomain.trim(),
        },
      });
      setCfToken('');
      setCfAccount('');
      setCfDomain('');
      cf.reload();
      toast('success', 'Cloudflare account linked — named tunnels unlocked');
    } catch (e) {
      setCfError(e instanceof Error ? e.message : String(e));
    } finally {
      setCfBusy(false);
    }
  };

  const unlink = async () => {
    setCfBusy(true);
    setCfError(null);
    try {
      await api('/cloudflare/config', { method: 'DELETE' });
      cf.reload();
      toast('success', 'Cloudflare account unlinked');
    } catch (e) {
      setCfError(e instanceof Error ? e.message : String(e));
    } finally {
      setCfBusy(false);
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
  const runningInstances = ((fleet.data && fleet.data.instances) || []).filter(
    (inst) => inst.state === 'running',
  );
  const selectedProviderMeta = getTunnelProviderMeta(provider, resolvedProviders);

  const showCfSetup = Boolean(cfExpanded || cfError || cf.error);
  const showGptSetup = Boolean(gptExpanded || gptError || gpt.error || gptVerify);

  return (
    <div className="grid gap-6 min-w-0">
      <PageHeader
        title="Tunnels"
        subtitle="Expose local MCP endpoints publicly in 1 click — 9 free instant tunnel providers with zero domain setup, plus optional Cloudflare custom DNS and OpenAI supervisor."
      />

      <Banner tone="warn">
        Tunnels expose a local port <strong>publicly</strong>. Only expose token-protected endpoints;
        starting one is a HIGH-risk, policy-gated action.
      </Banner>

      <Card
        title="Free Tunnel Hub — Start Public Tunnel"
        hint="9 free providers · zero domain required"
      >
        <div className="grid gap-4 min-w-0">
          <div className="flex flex-wrap items-center justify-between gap-2 pb-3 border-b border-border-soft">
            <div className="flex flex-wrap items-center gap-2 text-xs">
              <span className="inline-flex items-center gap-1.5 rounded-[2px] border border-accent-border bg-accent-surface px-2 py-0.5 font-mono text-[11px] text-accent">
                <Shield size={12} aria-hidden="true" />
                {readyCount} READY
              </span>
              <span className="inline-flex items-center gap-1.5 rounded-[2px] border border-info-border bg-info-surface px-2 py-0.5 font-mono text-[11px] text-blue">
                {autoSetupCount} AUTO-SETUP
              </span>
              <span className="text-muted">
                Pick a provider below, enter a local port, and launch an instant public MCP URL.
              </span>
            </div>

            <Button
              size="sm"
              variant="subtle"
              disabled={providersQuery.loading || installBusy !== null}
              onClick={() => {
                providersQuery.reload();
                tunnels.reload();
                toast('success', 'Re-checking local tunnel providers');
              }}
            >
              <RefreshCw size={12} aria-hidden="true" />
              Re-check providers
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

          <div className="rounded-[4px] border border-border bg-well p-3 grid gap-3">
            <div className="flex flex-wrap items-end gap-3">
              <Field label="Local port" className="w-full sm:w-56">
                <Input
                  name="target-port"
                  autoComplete="off"
                  spellCheck={false}
                  value={port}
                  onChange={(e) => setPort(e.target.value)}
                  placeholder="e.g. 4444 or 7410…"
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
                Start Free Tunnel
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
              <span>Quick select port:</span>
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

      <Card title="Tunnels" hint={`${records.length} tracked`}>
        {tunnels.loading ? (
          <SkeletonRows rows={2} />
        ) : (
          <DataTable
            head={['Tunnel', 'Kind / Provider', 'Target', 'Public URL', 'State', 'Action']}
            rows={records.map((t) => {
              const effectiveProviderId = t.provider ?? (t.kind === 'named' ? 'cloudflare' : undefined);
              const providerMeta = getTunnelProviderMeta(effectiveProviderId, resolvedProviders);
              const canDismiss =
                (t.state === 'stopped' || t.state === 'failed') &&
                !t.cfTunnelId &&
                !t.dnsRecordId &&
                t.providerCleanup !== 'pending';
              return [
                <Code key="id" className="whitespace-nowrap break-normal">{t.id}</Code>,
                <div key="k" className="flex flex-col items-start gap-1">
                  {t.kind === 'named' ? (
                    <span className="text-xs font-medium text-accent break-all">
                      named · {t.hostname}
                    </span>
                  ) : (
                    <span className="text-xs text-secondary">quick</span>
                  )}
                  {effectiveProviderId ? (
                    <span className="inline-flex items-center gap-1 rounded-[2px] border border-border-strong bg-subtle px-1.5 py-0.5 font-mono text-[10px] tracking-[0.05em] text-blue">
                      {effectiveProviderId}
                      {providerMeta ? (
                        <span className="text-muted">· {providerMeta.protocol.toUpperCase()}</span>
                      ) : null}
                    </span>
                  ) : null}
                </div>,
                <Code key="t">{t.targetUrl}</Code>,
                t.publicUrl ? (
                  <div key="u" className="flex flex-col gap-1.5">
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
                <div key="s" className="flex flex-col items-start gap-1 max-w-md">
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
                t.state === 'running' ||
                t.state === 'starting' ||
                t.state === 'stopping' ||
                (t.kind === 'named' && (t.cfTunnelId || t.dnsRecordId)) ? (
                  <div key="a" className="flex flex-wrap gap-1.5">
                    {t.state !== 'stopped' ? (
                      <Button
                        size="sm"
                        variant="danger"
                        disabled={action.busy}
                        onClick={() =>
                          void action
                            .run('/tunnels/' + encodeURIComponent(t.id) + '/stop')
                            .then((ok) => {
                              if (ok) {
                                tunnels.reload();
                                toast('success', t.id + ' stop requested — check state');
                              }
                            })
                        }
                      >
                        {t.state === 'stopping' ? 'Retry stop' : 'Stop'}
                      </Button>
                    ) : null}
                    {t.kind === 'named' && (t.cfTunnelId || t.dnsRecordId) ? (
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={action.busy}
                        title="Request deletion of the known DNS and Cloudflare tunnel resources"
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
                                  t.id + ' stop and provider cleanup requested — check state',
                                );
                              }
                            })
                        }
                      >
                        {t.providerCleanup === 'pending'
                          ? 'Retry provider cleanup'
                          : 'Stop + delete DNS'}
                      </Button>
                    ) : null}
                  </div>
                ) : canDismiss ? (
                  <Button
                    key="a"
                    size="sm"
                    variant="ghost"
                    onClick={() => void dismissTunnel(t.id)}
                  >
                    <Trash2 size={11} aria-hidden="true" /> Clear
                  </Button>
                ) : (
                  <span key="a" className="text-muted">—</span>
                ),
              ];
            })}
            empty={
              <EmptyState
                icon={<Share2 size={22} aria-hidden="true" />}
                title="No tunnels running"
                hint="Pick a free provider above for an instant public URL, or use Fleet → Public Tunnel on any running MCP instance."
              />
            }
          />
        )}
      </Card>

      <div className="grid gap-4 min-w-0">
        {cfData && cfData.configured ? (
          <Card title="Cloudflare account" hint="named tunnels + DNS enabled">
            <div className="grid gap-2 text-sm">
              <div className="flex flex-wrap items-center gap-x-6 gap-y-1">
                <span className="text-muted">Domain</span>
                <Code>{cfData.domain}</Code>
                <span className="text-muted">Account</span>
                <Code>{cfData.accountId}</Code>
                <span className="text-muted">Token</span>
                <Code>{cfData.tokenPreview}</Code>
              </div>
              <p className="text-xs text-muted">
                Fleet → Public Tunnel now offers a <strong>named tunnel</strong>: pick a subdomain
                like <Code>mcp1.{cfData.domain}</Code> and FolderForge creates the Cloudflare
                tunnel, the DNS CNAME, and starts cloudflared — the URL is stable across restarts.
              </p>
              <div>
                <Button
                  size="sm"
                  variant="danger"
                  disabled={cfBusy}
                  busy={cfBusy}
                  onClick={() => void unlink()}
                >
                  Unlink account
                </Button>
              </div>
              <ErrorNote message={cfError} />
            </div>
          </Card>
        ) : (
          <Card title="Link Cloudflare account" hint="optional — unlocks stable subdomains + DNS">
            <div className="grid gap-3">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <p className="m-0 text-xs text-secondary max-w-2xl">
                  Own a domain on Cloudflare? Link an API token once to provision persistent named
                  subdomains (<Code>mcp1.yourdomain.com</Code>) with automated CNAME creation and
                  cleanup. Not required for Free Tunnel Hub providers above.
                </p>
                <Button
                  size="sm"
                  variant="subtle"
                  onClick={() => setCfExpanded((prev) => !prev)}
                >
                  <Cloud size={12} aria-hidden="true" />
                  {showCfSetup ? 'Hide setup' : 'Configure custom domain'}
                </Button>
              </div>

              {showCfSetup ? (
                <div className="pt-3 border-t border-border-soft animate-fade-in">
                  <div className="flex flex-wrap items-end gap-3">
                    <Field label="API token" className="w-full sm:w-72">
                      <Input
                        type="password"
                        name="cloudflare-api-token"
                        autoComplete="off"
                        spellCheck={false}
                        value={cfToken}
                        onChange={(e) => setCfToken(e.target.value)}
                        placeholder="Token with Tunnel:Edit + DNS:Edit…"
                        aria-label="Cloudflare API token"
                      />
                    </Field>
                    <Field label="Account ID" className="w-full sm:w-64">
                      <Input
                        name="cloudflare-account-id"
                        autoComplete="off"
                        spellCheck={false}
                        value={cfAccount}
                        onChange={(e) => setCfAccount(e.target.value)}
                        placeholder="dash.cloudflare.com → account ID…"
                        aria-label="Cloudflare account ID"
                      />
                    </Field>
                    <Field label="Domain" className="w-full sm:w-56">
                      <Input
                        name="cloudflare-domain"
                        autoComplete="off"
                        spellCheck={false}
                        value={cfDomain}
                        onChange={(e) => setCfDomain(e.target.value)}
                        placeholder="example.com…"
                        aria-label="Cloudflare zone domain"
                      />
                    </Field>
                    <Button
                      variant="primary"
                      disabled={
                        !cfToken.trim() || !cfAccount.trim() || !cfDomain.trim() || cfBusy
                      }
                      busy={cfBusy}
                      onClick={() => void link()}
                    >
                      <Cloud size={13} aria-hidden="true" /> Link account
                    </Button>
                  </div>
                  <p className="mt-2 text-xs text-muted">
                    The token is verified against the Cloudflare API, then stored locally at{' '}
                    <Code>.folderforge/cloudflare.json</Code> (0600) — never logged, never returned
                    by the API.
                  </p>
                  <ErrorNote message={cfError ?? cf.error ?? null} />
                </div>
              ) : null}
            </div>
          </Card>
        )}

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
