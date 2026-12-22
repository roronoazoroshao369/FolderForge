import * as React from 'react';
import {
  ArrowRightLeft,
  CheckCircle2,
  Globe,
  RefreshCw,
  Settings2,
  ShieldAlert,
} from 'lucide-react';

const BOILERPLATE_SUBDOMAIN_PATTERNS: readonly RegExp[] = [
  /^folderforge(-|$)/,
  /ready-to-run/,
  /quickstart/,
  /canonical/,
  /hotfix/,
  /self-host/,
  /source-?tree/,
  /^(root|default|main|master|app|src|dist|workspace|project|projects|repo|server|client|desktop|downloads|documents|users|home|admin|test|temp|tmp)$/,
  /^[0-9a-f]{6,}$/,
];

const DEFAULT_FALLBACK_SUBDOMAINS: readonly string[] = ['ai', 'gemini', 'agent'];

function normalizeBaseDomain(domain: string): string {
  return domain
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/\/.*$/, '')
    .replace(/:\d+$/, '')
    .replace(/^\.+|\.+$/g, '');
}

function sanitizeSubdomainContext(cleanDomain: string, contextName: string): string {
  let candidate = contextName.trim().toLowerCase();

  if (/^https?:\/\//.test(candidate)) {
    candidate = candidate.replace(/^https?:\/\//, '').replace(/\/.*$/, '');
  }

  candidate = candidate.replace(/^\.+|\.+$/g, '').replace(/^(?:flt[_-]+)+/, '');

  if (cleanDomain.length > 0) {
    if (candidate === cleanDomain) {
      candidate = '';
    } else if (candidate.endsWith(`.${cleanDomain}`)) {
      candidate = candidate.slice(0, -(cleanDomain.length + 1));
    }
  }

  return candidate
    .replace(/^(?:flt[_-]+)+/, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function isRejectedSubdomainCandidate(sanitized: string): boolean {
  if (sanitized.length < 2 || sanitized.length > 20) {
    return true;
  }
  for (const pattern of BOILERPLATE_SUBDOMAIN_PATTERNS) {
    if (pattern.test(sanitized)) {
      return true;
    }
  }
  return false;
}

/**
 * Builds clean, human-meaningful Cloudflare custom subdomain suggestions.
 * Always places `'mcp'` first, rejects unzipped repo/archive boilerplate and hex fleet IDs,
 * and appends deduplicated `'ai'`, `'gemini'`, `'agent'` suggestions.
 */
export function buildSmartSubdomainSuggestions(
  domain: string,
  contextName?: string | undefined,
): string[] {
  const seen = new Set<string>(['mcp']);
  const cleanDomain = normalizeBaseDomain(domain);

  if (typeof contextName === 'string' && contextName.trim().length > 0) {
    const sanitized = sanitizeSubdomainContext(cleanDomain, contextName);
    if (!isRejectedSubdomainCandidate(sanitized)) {
      seen.add(sanitized);
    }
  }

  for (const fallback of DEFAULT_FALLBACK_SUBDOMAINS) {
    seen.add(fallback);
  }

  return Array.from(seen);
}

export interface CustomDomainDnsNoticeProps {
  baseUrl: string;
  hostname: string;
  port: number;
  statusCode?: number | undefined;
  latencyMs?: number | undefined;
  resolvedIp?: string | undefined;
  localDnsPending?: boolean | undefined;
  reachable: boolean;
  reason?: string | undefined;
  messageVi: string;
  flushingDns: boolean;
  verifying: boolean;
  switchingTunnel?: boolean | undefined;
  onFlushDnsAndVerify: () => void;
  onVerifyOnly: () => void;
  onFallbackAutoTunnel?: (() => void) | undefined;
  onOpenTunnelPicker?: (() => void) | undefined;
}

/**
 * Renders non-destructive, tactical status & DNS guidance for Custom Fixed Cloudflare Domains.
 * Prevents users from accidentally wiping out their fixed custom domain when only local ISP DNS
 * on Windows is lagging behind Cloudflare Edge (1.1.1.1).
 */
export function CustomDomainDnsNoticeCard(
  props: CustomDomainDnsNoticeProps,
): React.ReactElement {
  const {
    baseUrl,
    hostname,
    port,
    statusCode,
    latencyMs,
    resolvedIp,
    localDnsPending,
    reachable,
    reason,
    messageVi,
    flushingDns,
    verifying,
    switchingTunnel,
    onFlushDnsAndVerify,
    onVerifyOnly,
    onFallbackAutoTunnel,
    onOpenTunnelPicker,
  } = props;

  const isDnsBusy = flushingDns || verifying;
  const isSwitchBusy = Boolean(switchingTunnel);
  const isAnyBusy = isDnsBusy || isSwitchBusy;

  const trimmedIp = typeof resolvedIp === 'string' ? resolvedIp.trim() : '';
  const edgeTarget =
    trimmedIp.length > 0 ? `Cloudflare Edge ${trimmedIp}` : 'Cloudflare Edge';
  const edgeHeadline = `✓ TÊN MIỀN CỐ ĐỊNH ĐÃ THÔNG SUỐT TRÊN INTERNET · HTTPS ${statusCode ?? 200} (${latencyMs ?? 0}ms · ${edgeTarget})`;
  const trimmedReason = typeof reason === 'string' ? reason.trim() : '';

  if (reachable) {
    return (
      <React.Fragment>
        <section
          aria-label="Trạng thái tên miền cố định Cloudflare"
          data-state={localDnsPending ? 'edge-ready-local-dns-pending' : 'edge-ready'}
          className="w-full rounded-[6px] border border-accent-border bg-panel p-3 font-sans"
        >
          {/* Top Green Tactical Header Bar */}
          <div className="rounded-[4px] border border-accent-border bg-accent-surface p-2.5">
            <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
              <div className="flex min-w-0 items-start gap-2">
                <CheckCircle2
                  size={16}
                  aria-hidden={true}
                  className="mt-0.5 shrink-0 text-accent"
                />
                <div className="min-w-0 space-y-1">
                  <p className="font-display text-xs font-semibold tracking-wide text-accent">
                    {edgeHeadline}
                  </p>
                  <div className="flex flex-wrap items-center gap-2 text-xs">
                    <span className="inline-flex items-center gap-1 rounded-[4px] bg-well px-2 py-0.5 font-mono text-[12px] text-accent break-all select-all">
                      <Globe size={12} aria-hidden={true} className="shrink-0" />
                      {baseUrl}
                    </span>
                    <span className="rounded-[4px] bg-well px-1.5 py-0.5 font-mono text-[11px]">
                      {hostname} → 127.0.0.1:{port}
                    </span>
                    {trimmedReason.length > 0 ? (
                      <span className="rounded-[4px] bg-subtle px-1.5 py-0.5 font-mono text-[11px]">
                        {trimmedReason}
                      </span>
                    ) : null}
                  </div>
                </div>
              </div>

              <div className="flex shrink-0 items-center gap-2">
                <button
                  type="button"
                  onClick={onVerifyOnly}
                  disabled={isAnyBusy}
                  aria-busy={verifying}
                  className="inline-flex min-h-[32px] cursor-pointer items-center gap-1.5 rounded-[4px] border border-accent-border bg-well px-2.5 py-1 font-sans text-xs font-medium text-accent transition-colors duration-150 hover:bg-subtle disabled:cursor-not-allowed disabled:opacity-60"
                >
                  <RefreshCw
                    size={13}
                    aria-hidden={true}
                    className={verifying ? 'shrink-0 animate-spin' : 'shrink-0'}
                  />
                  <span>Kiểm tra lại</span>
                </button>
              </div>
            </div>
          </div>

          {/* Embedded Tactical Amber Guidance Sub-Panel when Windows/ISP DNS lags */}
          {localDnsPending === true ? (
            <div
              role="status"
              className="mt-2.5 rounded-[4px] border border-warn-border bg-warn-surface p-3"
            >
              <div className="space-y-1.5 text-xs leading-relaxed">
                <p>
                  <strong className="font-semibold text-warn">
                    Gemini / Claude Web / ChatGPT trên đám mây kết nối được ngay bây giờ!
                  </strong>{' '}
                  Bạn có thể sao chép bộ thông số{' '}
                  <code className="rounded-[4px] bg-well px-1.5 py-0.5 font-mono text-[11px] text-accent">
                    01 → 08
                  </code>{' '}
                  bên dưới ngay lập tức.
                </p>
                <p>
                  <strong className="font-semibold text-warn">
                    Lưu ý nhỏ trên trình duyệt máy bạn
                  </strong>
                  : DNS nhà mạng trên Windows đang cập nhật bản ghi mới nên mở trực tiếp{' '}
                  <code className="rounded-[4px] bg-well px-1.5 py-0.5 font-mono text-[11px] break-all">
                    {baseUrl}
                  </code>{' '}
                  trên máy này có thể tạm báo{' '}
                  <code className="rounded-[4px] bg-well px-1.5 py-0.5 font-mono text-[11px] text-warn">
                    ERR_NAME_NOT_RESOLVED
                  </code>{' '}
                  trong 1–3 phút. Bấm nút{' '}
                  <strong className="font-semibold">
                    Làm mới DNS máy tính &amp; Kiểm tra lại
                  </strong>{' '}
                  bên dưới (hoặc bật <em>Secure DNS 1.1.1.1</em> trong cài đặt Chrome/Edge) để
                  mở trang phê duyệt OAuth ngay tức thì!
                </p>
              </div>

              <div className="mt-2.5 flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={onFlushDnsAndVerify}
                  disabled={isAnyBusy}
                  aria-busy={isDnsBusy}
                  data-busy={isDnsBusy ? 'true' : 'false'}
                  className="inline-flex min-h-[34px] cursor-pointer items-center gap-1.5 rounded-[4px] border border-warn-border bg-well px-3 py-1.5 font-sans text-xs font-semibold text-warn transition-colors duration-150 hover:bg-subtle disabled:cursor-not-allowed disabled:opacity-60"
                >
                  <RefreshCw
                    size={13}
                    aria-hidden={true}
                    className={isDnsBusy ? 'shrink-0 animate-spin' : 'shrink-0'}
                  />
                  <span>Làm mới DNS máy tính &amp; Kiểm tra lại</span>
                </button>
                {flushingDns ? (
                  <span className="font-mono text-[11px] text-warn">
                    Đang xóa cache DNS máy tính…
                  </span>
                ) : verifying ? (
                  <span className="font-mono text-[11px] text-warn">
                    Đang kiểm tra kết nối…
                  </span>
                ) : null}
              </div>
            </div>
          ) : null}
        </section>
      </React.Fragment>
    );
  }

  // State B: reachable === false on a custom fixed domain (Amber/Warn, NEVER destructive red)
  return (
    <React.Fragment>
      <section
        role="status"
        aria-label="Tên miền cố định đang chờ đồng bộ DNS"
        data-state="custom-domain-dns-syncing"
        className="w-full rounded-[6px] border border-warn-border bg-warn-surface p-3.5 font-sans"
      >
        <div className="flex items-start gap-2.5">
          <ShieldAlert
            size={18}
            aria-hidden={true}
            className="mt-0.5 shrink-0 text-warn"
          />
          <div className="min-w-0 flex-1 space-y-2">
            <div className="space-y-1">
              <h4 className="font-display text-sm font-semibold leading-snug text-warn break-all sm:break-normal">
                {`Tên miền cố định ${hostname} đang chờ đồng bộ DNS nhà mạng`}
              </h4>
              <div className="flex flex-wrap items-center gap-2 text-xs">
                <span className="inline-flex items-center gap-1 rounded-[4px] bg-well px-2 py-0.5 font-mono text-[12px] break-all select-all">
                  <Globe size={12} aria-hidden={true} className="shrink-0 text-warn" />
                  {baseUrl}
                </span>
                <span className="rounded-[4px] bg-well px-1.5 py-0.5 font-mono text-[11px]">
                  127.0.0.1:{port}
                </span>
                {trimmedReason.length > 0 ? (
                  <span className="rounded-[4px] border border-info-border bg-info-surface px-1.5 py-0.5 font-mono text-[11px] text-blue">
                    {trimmedReason}
                  </span>
                ) : null}
              </div>
            </div>

            <p className="text-xs leading-relaxed">{messageVi}</p>

            <div className="flex flex-wrap items-center gap-2 pt-1">
              {/* Primary CTA: Flush local DNS & re-verify (keeps custom fixed domain intact!) */}
              <button
                type="button"
                onClick={onFlushDnsAndVerify}
                disabled={isAnyBusy}
                aria-busy={isDnsBusy}
                data-busy={isDnsBusy ? 'true' : 'false'}
                className="inline-flex min-h-[34px] cursor-pointer items-center gap-1.5 rounded-[4px] border border-accent-border bg-accent-surface px-3 py-1.5 font-sans text-xs font-semibold text-accent transition-colors duration-150 hover:bg-subtle disabled:cursor-not-allowed disabled:opacity-60"
              >
                <RefreshCw
                  size={13}
                  aria-hidden={true}
                  className={isDnsBusy ? 'shrink-0 animate-spin' : 'shrink-0'}
                />
                <span>Làm mới DNS máy tính &amp; Kiểm tra lại</span>
              </button>

              {/* Secondary Subtle Button: Verify only */}
              <button
                type="button"
                onClick={onVerifyOnly}
                disabled={isAnyBusy}
                aria-busy={verifying}
                className="inline-flex min-h-[34px] cursor-pointer items-center gap-1.5 rounded-[4px] border border-warn-border bg-subtle px-3 py-1.5 font-sans text-xs font-medium transition-colors duration-150 hover:bg-well disabled:cursor-not-allowed disabled:opacity-60"
              >
                <RefreshCw
                  size={13}
                  aria-hidden={true}
                  className={verifying ? 'shrink-0 animate-spin' : 'shrink-0'}
                />
                <span>Kiểm tra lại</span>
              </button>

              {/* Optional Tertiary Ghost Button: Open Tunnel Picker */}
              {typeof onOpenTunnelPicker === 'function' ? (
                <button
                  type="button"
                  onClick={onOpenTunnelPicker}
                  disabled={isAnyBusy}
                  className="inline-flex min-h-[34px] cursor-pointer items-center gap-1.5 rounded-[4px] px-2.5 py-1.5 font-sans text-xs font-medium transition-colors duration-150 hover:bg-subtle disabled:cursor-not-allowed disabled:opacity-60"
                >
                  <Settings2 size={13} aria-hidden={true} className="shrink-0" />
                  <span>Đổi cấu hình Tunnel…</span>
                </button>
              ) : null}

              {/* Optional Ghost Fallback Button: Temporary Free Tunnel (NEVER primary!) */}
              {typeof onFallbackAutoTunnel === 'function' ? (
                <button
                  type="button"
                  onClick={onFallbackAutoTunnel}
                  disabled={isAnyBusy}
                  aria-busy={isSwitchBusy}
                  data-variant="ghost"
                  className="inline-flex min-h-[34px] cursor-pointer items-center gap-1.5 rounded-[4px] px-2.5 py-1.5 font-sans text-xs font-medium opacity-80 transition-opacity duration-150 hover:bg-subtle hover:opacity-100 disabled:cursor-not-allowed disabled:opacity-50"
                >
                  <ArrowRightLeft size={13} aria-hidden={true} className="shrink-0" />
                  <span>Tạm dùng Free Tunnel khác</span>
                </button>
              ) : null}
            </div>
          </div>
        </div>
      </section>
    </React.Fragment>
  );
}
