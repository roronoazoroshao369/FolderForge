import { useMemo, useState } from 'react';
import {
  CheckCircle2,
  Cloud,
  Download,
  Globe,
  RefreshCw,
  Share2,
  Shield,
  Sparkles,
  Terminal,
  Zap,
} from 'lucide-react';
import { api } from './api';
import { useApi } from './hooks';
import { Banner, Button, Code, ErrorNote, Field, Input, Modal, cx, useToast } from './ui';
import type {
  CloudflareStatus,
  FleetInstance,
  TunnelProviderId,
  TunnelProviderStatus,
} from './types';

export const DEFAULT_TUNNEL_PROVIDERS: readonly TunnelProviderStatus[] = [
  {
    id: 'auto',
    label: 'Smart Auto',
    badge: 'ZERO CONFIG · FAILOVER',
    freeTierSummary: 'Automatic multi-provider HTTPS selection & failover',
    requiresAccount: false,
    protocol: 'https',
    availability: 'ready',
    detail:
      'Probes available HTTPS transports in priority order (Cloudflare HTTP/2, OpenSSH relays, pure Node fallback) for 1-click exposure.',
  },
  {
    id: 'cloudflare',
    label: 'Cloudflare Quick',
    badge: 'FREE HTTPS · AUTO-INSTALL',
    freeTierSummary: 'Ephemeral *.trycloudflare.com URL over HTTP/2',
    requiresAccount: false,
    protocol: 'https',
    availability: 'auto-install',
    detail:
      'Edge TLS tunnel with zero Cloudflare account required; standalone cloudflared binary downloads automatically if missing.',
  },
  {
    id: 'localhost-run',
    label: 'localhost.run',
    badge: 'BUILT-IN SSH · HTTPS',
    freeTierSummary: 'Instant *.lhr.life HTTPS via system OpenSSH',
    requiresAccount: false,
    protocol: 'https',
    availability: 'ready',
    detail: 'Uses the built-in OS ssh client with zero extra binaries or registration.',
  },
  {
    id: 'pinggy',
    label: 'Pinggy.io',
    badge: 'PORT 443 · HTTPS',
    freeTierSummary: 'Firewall-resilient *.pinggy.link over TCP :443',
    requiresAccount: false,
    protocol: 'https',
    availability: 'ready',
    detail: 'Tunnels SSH over port 443 to traverse networks that block outbound port 22.',
  },
  {
    id: 'serveo',
    label: 'Serveo.net',
    badge: 'BUILT-IN SSH · HTTPS',
    freeTierSummary: 'Zero-install *.serveo.net reverse SSH relay',
    requiresAccount: false,
    protocol: 'https',
    availability: 'ready',
    detail: 'Lightweight OpenSSH reverse tunnel assigning an immediate public HTTPS endpoint.',
  },
  {
    id: 'localtunnel',
    label: 'Localtunnel',
    badge: 'PURE NODE · ZERO CLI',
    freeTierSummary: 'Native Node.js *.loca.lt + optional subdomain',
    requiresAccount: false,
    protocol: 'https',
    availability: 'ready',
    detail: 'Runs directly inside the Node.js runtime without external SSH or CLI binaries.',
  },
  {
    id: 'bore',
    label: 'Bore.pub',
    badge: 'OPEN-SOURCE RUST',
    freeTierSummary: 'Minimalist public port relay via bore.pub',
    requiresAccount: false,
    protocol: 'http',
    availability: 'auto-install',
    detail: 'Compact Rust tunnel client; standalone bore binary auto-downloads on demand.',
  },
  {
    id: 'tailscale',
    label: 'Tailscale Funnel',
    badge: 'TAILNET HTTPS',
    freeTierSummary: 'Stable *.ts.net Funnel TLS on your tailnet',
    requiresAccount: true,
    protocol: 'https',
    availability: 'needs-cli',
    detail: 'Publishes local port through an authenticated local Tailscale Funnel daemon.',
  },
  {
    id: 'ngrok',
    label: 'ngrok Free',
    badge: 'NGROK FREE',
    freeTierSummary: 'Global *.ngrok-free.app HTTPS ingress',
    requiresAccount: true,
    protocol: 'https',
    availability: 'needs-cli',
    detail: 'Uses local ngrok CLI with a configured or supplied free-tier authtoken.',
  },
];

const FALLBACK_BY_ID: Readonly<Record<TunnelProviderId, TunnelProviderStatus>> = {
  auto: DEFAULT_TUNNEL_PROVIDERS[0]!,
  cloudflare: DEFAULT_TUNNEL_PROVIDERS[1]!,
  'localhost-run': DEFAULT_TUNNEL_PROVIDERS[2]!,
  pinggy: DEFAULT_TUNNEL_PROVIDERS[3]!,
  serveo: DEFAULT_TUNNEL_PROVIDERS[4]!,
  localtunnel: DEFAULT_TUNNEL_PROVIDERS[5]!,
  bore: DEFAULT_TUNNEL_PROVIDERS[6]!,
  tailscale: DEFAULT_TUNNEL_PROVIDERS[7]!,
  ngrok: DEFAULT_TUNNEL_PROVIDERS[8]!,
};

export function resolveTunnelProviders(
  live?: readonly TunnelProviderStatus[] | null,
): TunnelProviderStatus[] {
  if (!live || live.length === 0) {
    return [...DEFAULT_TUNNEL_PROVIDERS];
  }
  const byId = new Map<TunnelProviderId, TunnelProviderStatus>();
  for (const item of live) {
    const base = FALLBACK_BY_ID[item.id];
    byId.set(item.id, base ? { ...base, ...item, badge: item.badge || base.badge } : item);
  }
  const merged: TunnelProviderStatus[] = DEFAULT_TUNNEL_PROVIDERS.map(
    (def) => byId.get(def.id) ?? def,
  );
  for (const item of live) {
    if (!merged.some((m) => m.id === item.id)) {
      merged.push(item);
    }
  }
  return merged;
}

export function getTunnelProviderMeta(
  providerId?: TunnelProviderId | string | null,
  live?: readonly TunnelProviderStatus[] | null,
): TunnelProviderStatus | null {
  if (!providerId) return null;
  if (live) {
    const found = live.find((item) => item.id === providerId);
    if (found) return found;
  }
  if (Object.prototype.hasOwnProperty.call(FALLBACK_BY_ID, providerId)) {
    return FALLBACK_BY_ID[providerId as TunnelProviderId];
  }
  return null;
}

function AvailabilityPill(props: { availability: TunnelProviderStatus['availability'] }) {
  if (props.availability === 'ready') {
    return (
      <span className="inline-flex items-center gap-1 rounded-[2px] border border-accent-border bg-accent-surface px-1.5 py-0.5 font-mono text-[10px] font-semibold tracking-[0.06em] text-accent">
        <span className="h-1.5 w-1.5 rounded-[2px] bg-accent" aria-hidden="true" />
        READY
      </span>
    );
  }
  if (props.availability === 'auto-install') {
    return (
      <span className="inline-flex items-center gap-1 rounded-[2px] border border-info-border bg-info-surface px-1.5 py-0.5 font-mono text-[10px] font-semibold tracking-[0.06em] text-blue">
        <span className="h-1.5 w-1.5 rounded-[2px] bg-blue" aria-hidden="true" />
        AUTO-SETUP
      </span>
    );
  }
  return (
    <span className="inline-flex items-center gap-1 rounded-[2px] border border-warn-border bg-warn-surface px-1.5 py-0.5 font-mono text-[10px] font-semibold tracking-[0.06em] text-warn">
      <span className="h-1.5 w-1.5 rounded-[2px] bg-warn" aria-hidden="true" />
      CLI REQUIRED
    </span>
  );
}

function ProviderIcon(props: { id: TunnelProviderId; active: boolean }) {
  const tone = props.active ? 'text-accent' : 'text-secondary';
  switch (props.id) {
    case 'auto':
      return <Sparkles size={14} className={props.active ? 'text-accent' : 'text-blue'} aria-hidden="true" />;
    case 'cloudflare':
      return <Cloud size={14} className={tone} aria-hidden="true" />;
    case 'localhost-run':
    case 'serveo':
      return <Terminal size={14} className={tone} aria-hidden="true" />;
    case 'pinggy':
    case 'tailscale':
      return <Shield size={14} className={tone} aria-hidden="true" />;
    case 'localtunnel':
    case 'bore':
      return <Zap size={14} className={tone} aria-hidden="true" />;
    case 'ngrok':
      return <Globe size={14} className={tone} aria-hidden="true" />;
  }
}

export interface TunnelProviderPickerProps {
  value: TunnelProviderId;
  onChange: (provider: TunnelProviderId) => void;
  providers?: readonly TunnelProviderStatus[] | null | undefined;
  subdomain?: string | undefined;
  onSubdomainChange?: ((value: string) => void) | undefined;
  ngrokAuthtoken?: string | undefined;
  onNgrokAuthtokenChange?: ((value: string) => void) | undefined;
  compact?: boolean | undefined;
  disabled?: boolean | undefined;
  installingProvider?: 'cloudflare' | 'bore' | null | undefined;
  onInstallBinary?: ((provider: 'cloudflare' | 'bore') => void) | undefined;
}

export function TunnelProviderPicker(props: TunnelProviderPickerProps) {
  const catalog = useMemo(() => resolveTunnelProviders(props.providers), [props.providers]);
  const selected =
    catalog.find((item) => item.id === props.value) ??
    FALLBACK_BY_ID[props.value] ??
    DEFAULT_TUNNEL_PROVIDERS[0]!;
  const canPreInstall =
    Boolean(props.onInstallBinary) &&
    (selected.id === 'cloudflare' || selected.id === 'bore') &&
    selected.availability === 'auto-install';

  return (
    <div className="grid gap-3 min-w-0">
      <div
        role="radiogroup"
        aria-label="Free public tunnel providers"
        className={cx(
          'grid min-w-0',
          props.compact
            ? 'grid-cols-1 sm:grid-cols-2 gap-2'
            : 'grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2.5',
        )}
      >
        {catalog.map((item) => {
          const active = item.id === props.value;
          const recommended = item.id === 'auto';
          return (
            <button
              key={item.id}
              type="button"
              role="radio"
              aria-checked={active}
              disabled={Boolean(props.disabled)}
              onClick={() => props.onChange(item.id)}
              className={cx(
                'group relative flex flex-col justify-between gap-2 rounded-[4px] border border-l-2 text-left transition-colors duration-150 cursor-pointer min-w-0',
                'disabled:opacity-50 disabled:cursor-not-allowed',
                props.compact ? 'p-2.5' : 'p-3',
                active
                  ? 'border-accent-border border-l-accent bg-accent-surface'
                  : recommended
                    ? 'border-border-strong border-l-blue bg-subtle hover:border-accent-border hover:bg-raised'
                    : 'border-border border-l-border-strong bg-well hover:border-border-strong hover:bg-raised',
              )}
            >
              <div className="grid gap-1.5 min-w-0">
                <div className="flex flex-wrap items-center justify-between gap-1.5 min-w-0">
                  <span className="inline-flex items-center gap-1.5 min-w-0">
                    <ProviderIcon id={item.id} active={active} />
                    <span className="font-display text-[13px] font-semibold tracking-tight text-fg truncate">
                      {item.label}
                    </span>
                  </span>
                  <span className="inline-flex items-center gap-1 shrink-0">
                    {recommended ? (
                      <span className="rounded-[2px] border border-accent-border bg-accent-deep px-1.5 py-0.5 font-mono text-[9px] font-semibold uppercase tracking-[0.08em] text-accent">
                        RECOMMENDED
                      </span>
                    ) : null}
                    {active ? (
                      <CheckCircle2 size={14} className="text-accent shrink-0" aria-hidden="true" />
                    ) : null}
                  </span>
                </div>

                <div className="flex flex-wrap items-center gap-1.5">
                  <AvailabilityPill availability={item.availability} />
                  <span className="rounded-[2px] border border-border bg-panel px-1.5 py-0.5 font-mono text-[10px] tracking-[0.05em] text-secondary">
                    {item.badge}
                  </span>
                </div>
              </div>

              <div className="flex items-center justify-between gap-2 pt-0.5 border-t border-border-soft min-w-0">
                <span className="text-xs text-muted leading-snug line-clamp-2 min-w-0">
                  {item.freeTierSummary}
                </span>
                <span
                  className={cx(
                    'shrink-0 font-mono text-[10px] uppercase tracking-[0.06em]',
                    item.protocol === 'https' ? 'text-accent' : 'text-warn',
                  )}
                >
                  {item.protocol}
                </span>
              </div>
            </button>
          );
        })}
      </div>

      <div className="rounded-[4px] border border-border bg-subtle px-3 py-2.5 grid gap-2 min-w-0">
        <div className="flex flex-wrap items-center justify-between gap-2 min-w-0">
          <div className="flex flex-wrap items-center gap-2 text-xs min-w-0">
            <span className="font-display font-semibold text-fg">{selected.label}</span>
            <AvailabilityPill availability={selected.availability} />
            <span className="font-mono text-[11px] text-muted">
              {selected.requiresAccount ? 'Requires CLI / account' : 'No signup or domain required'}
            </span>
          </div>

          {canPreInstall && (selected.id === 'cloudflare' || selected.id === 'bore') ? (
            <Button
              size="sm"
              variant="subtle"
              busy={props.installingProvider === selected.id}
              disabled={Boolean(props.disabled) || props.installingProvider !== null && props.installingProvider !== undefined}
              onClick={() => props.onInstallBinary?.(selected.id as 'cloudflare' | 'bore')}
              title="Download and verify the official standalone client ahead of time"
            >
              <Download size={12} aria-hidden="true" />
              Pre-install binary
            </Button>
          ) : null}
        </div>

        <p className="m-0 text-xs text-secondary leading-relaxed break-words">
          {selected.detail}
          {selected.binaryPath ? (
            <>
              {' '}
              Binary: <Code>{selected.binaryPath}</Code>
            </>
          ) : null}
        </p>

        {props.value === 'localtunnel' && props.onSubdomainChange ? (
          <div className="pt-1 border-t border-border-soft animate-fade-in">
            <Field label="Preferred subdomain (optional)" className="max-w-sm">
              <div className="flex items-center gap-1.5 min-w-0">
                <Input
                  name="localtunnel-subdomain"
                  autoComplete="off"
                  spellCheck={false}
                  disabled={Boolean(props.disabled)}
                  value={props.subdomain ?? ''}
                  onChange={(e) => props.onSubdomainChange?.(e.target.value)}
                  placeholder="my-folderforge-mcp…"
                  aria-label="Preferred subdomain (optional)"
                />
                <span className="shrink-0 font-mono text-xs text-muted">.loca.lt</span>
              </div>
            </Field>
          </div>
        ) : null}

        {props.value === 'ngrok' && props.onNgrokAuthtokenChange ? (
          <div className="pt-1 border-t border-border-soft animate-fade-in">
            <Field label="ngrok Authtoken (optional if already configured)" className="max-w-md">
              <Input
                type="password"
                name="ngrok-authtoken"
                autoComplete="off"
                spellCheck={false}
                disabled={Boolean(props.disabled)}
                value={props.ngrokAuthtoken ?? ''}
                onChange={(e) => props.onNgrokAuthtokenChange?.(e.target.value)}
                placeholder="2abc… — leave blank if ngrok config already has a token"
                aria-label="ngrok Authtoken (optional if already configured)"
              />
            </Field>
          </div>
        ) : null}
      </div>
    </div>
  );
}

export interface FleetPublicTunnelStartInput {
  provider?: TunnelProviderId | undefined;
  hostname?: string | undefined;
  subdomain?: string | undefined;
  ngrokAuthtoken?: string | undefined;
}

export interface FleetPublicTunnelModalProps {
  open?: boolean | undefined;
  instance: Pick<FleetInstance, 'id' | 'port' | 'authMode'>;
  cf: CloudflareStatus | null;
  busy: boolean;
  error: string | null;
  onClose: () => void;
  onStart: (input: FleetPublicTunnelStartInput) => void;
}

export function FleetPublicTunnelModal(props: FleetPublicTunnelModalProps) {
  const isOpen = props.open ?? true;
  if (!isOpen) return null;
  return <OpenFleetPublicTunnelModal {...props} />;
}

function OpenFleetPublicTunnelModal(props: FleetPublicTunnelModalProps) {
  const toast = useToast();
  const providersQuery = useApi<{ providers: TunnelProviderStatus[] }>('/tunnels/providers');
  const [mode, setMode] = useState<'free' | 'named'>('free');
  const [provider, setProvider] = useState<TunnelProviderId>('auto');
  const [subdomain, setSubdomain] = useState('');
  const [ngrokAuthtoken, setNgrokAuthtoken] = useState('');
  const [namedSub, setNamedSub] = useState('');
  const [installBusy, setInstallBusy] = useState<'cloudflare' | 'bore' | null>(null);
  const [installError, setInstallError] = useState<string | null>(null);

  const domain = props.cf?.configured ? props.cf.domain : undefined;
  const subClean = namedSub.trim().toLowerCase();
  const subValid = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(subClean);
  const hostname = mode === 'named' && domain && subValid ? `${subClean}.${domain}` : undefined;

  const installBinary = async (target: 'cloudflare' | 'bore') => {
    setInstallBusy(target);
    setInstallError(null);
    try {
      await api('/tunnels/providers/install', {
        method: 'POST',
        body: { provider: target },
      });
      providersQuery.reload();
      toast('success', `${target} standalone binary ready`);
    } catch (e) {
      setInstallError(e instanceof Error ? e.message : String(e));
    } finally {
      setInstallBusy(null);
    }
  };

  const handleStart = () => {
    if (mode === 'named') {
      if (!hostname) return;
      props.onStart({ provider: 'cloudflare', hostname });
      return;
    }
    const cleanSub = subdomain.trim().toLowerCase();
    const cleanNgrok = ngrokAuthtoken.trim();
    props.onStart({
      provider,
      ...(provider === 'localtunnel' && cleanSub ? { subdomain: cleanSub } : {}),
      ...(provider === 'ngrok' && cleanNgrok ? { ngrokAuthtoken: cleanNgrok } : {}),
    });
  };

  return (
    <Modal open size="lg" title={`Public tunnel exposure — ${props.instance.id}`} onClose={props.onClose}>
      <div className="grid gap-3 min-w-0">
        <Banner tone="warn">
          Public exposure preserves instance authentication (<Code>{props.instance.authMode}</Code> on port{' '}
          <Code>:{props.instance.port}</Code>). No-auth Fleet instances cannot be published.
        </Banner>

        <div
          role="tablist"
          aria-label="Tunnel exposure mode"
          className="grid grid-cols-1 sm:grid-cols-2 gap-2"
        >
          <button
            type="button"
            role="tab"
            aria-selected={mode === 'free'}
            onClick={() => setMode('free')}
            className={cx(
              'rounded-[4px] border border-l-2 p-2.5 text-left transition-colors cursor-pointer min-w-0',
              mode === 'free'
                ? 'border-accent-border border-l-accent bg-accent-surface'
                : 'border-border border-l-border-strong bg-well hover:border-border-strong hover:bg-raised',
            )}
          >
            <span className="block font-display text-xs font-semibold text-fg">
              Free Instant Tunnel
            </span>
            <span className="block font-mono text-[10px] text-secondary mt-0.5">
              9 Providers — No Domain Needed
            </span>
          </button>

          <button
            type="button"
            role="tab"
            aria-selected={mode === 'named'}
            onClick={() => setMode('named')}
            className={cx(
              'rounded-[4px] border border-l-2 p-2.5 text-left transition-colors cursor-pointer min-w-0',
              mode === 'named'
                ? 'border-accent-border border-l-accent bg-accent-surface'
                : 'border-border border-l-border-strong bg-well hover:border-border-strong hover:bg-raised',
            )}
          >
            <span className="block font-display text-xs font-semibold text-fg">
              Cloudflare Named + DNS
            </span>
            <span className="block font-mono text-[10px] text-secondary mt-0.5 truncate">
              {domain ? `Stable *.${domain}` : 'Custom domain (link on Tunnels)'}
            </span>
          </button>
        </div>

        {mode === 'free' ? (
          <div className="grid gap-2.5 min-w-0 animate-fade-in">
            <div className="flex items-center justify-between gap-2">
              <span className="font-mono text-[10px] uppercase tracking-[0.08em] text-muted">
                Select tunnel transport
              </span>
              <Button
                size="sm"
                variant="ghost"
                disabled={providersQuery.loading || installBusy !== null}
                onClick={() => providersQuery.reload()}
              >
                <RefreshCw size={11} aria-hidden="true" />
                Re-check
              </Button>
            </div>

            <TunnelProviderPicker
              compact
              value={provider}
              onChange={setProvider}
              providers={providersQuery.data?.providers}
              subdomain={subdomain}
              onSubdomainChange={setSubdomain}
              ngrokAuthtoken={ngrokAuthtoken}
              onNgrokAuthtokenChange={setNgrokAuthtoken}
              disabled={props.busy}
              installingProvider={installBusy}
              onInstallBinary={(target) => void installBinary(target)}
            />
          </div>
        ) : domain ? (
          <div className="grid gap-2.5 rounded-[4px] border border-border bg-subtle p-3 animate-fade-in">
            <Field label="Custom subdomain">
              <div className="flex flex-wrap items-center gap-1.5">
                <Input
                  name="cloudflare-named-subdomain"
                  autoComplete="off"
                  spellCheck={false}
                  value={namedSub}
                  onChange={(event) => setNamedSub(event.target.value)}
                  placeholder="mcp1…"
                  aria-label="Cloudflare named tunnel subdomain"
                  className="w-40"
                />
                <span className="font-mono text-xs text-secondary">.{domain}</span>
              </div>
            </Field>
            <p className="m-0 text-xs text-muted">
              {hostname ? (
                <>
                  Creates Cloudflare tunnel + DNS CNAME for{' '}
                  <Code>https://{hostname}/mcp</Code>.
                </>
              ) : (
                'Enter a lowercase DNS label (letters, digits, hyphens) to provision a persistent HTTPS endpoint.'
              )}
            </p>
          </div>
        ) : (
          <div className="grid gap-2.5 rounded-[4px] border border-warn-border bg-warn-surface p-3 text-xs text-warn animate-fade-in">
            <p className="m-0 leading-relaxed">
              No Cloudflare domain is linked yet. Open the <strong>Tunnels</strong> screen and expand{' '}
              <strong>Link Cloudflare account</strong> with a <Code>Tunnel:Edit</Code> +{' '}
              <Code>DNS:Edit</Code> API token, or use a Free Instant Tunnel right now without a domain.
            </p>
            <div>
              <Button size="sm" variant="subtle" onClick={() => setMode('free')}>
                Use Free Instant Tunnel instead
              </Button>
            </div>
          </div>
        )}

        <ErrorNote message={installError ?? providersQuery.error ?? props.error ?? null} />

        <div className="flex flex-wrap justify-end gap-2 pt-1 border-t border-border">
          <Button variant="ghost" disabled={props.busy} onClick={props.onClose}>
            Cancel
          </Button>
          <Button
            variant="primary"
            busy={props.busy}
            disabled={mode === 'named' && !hostname}
            onClick={handleStart}
          >
            <Share2 size={13} aria-hidden="true" />
            {mode === 'named' ? 'Start Named Tunnel' : 'Start Public Tunnel'}
          </Button>
        </div>
      </div>
    </Modal>
  );
}
