import { spawnSync } from 'node:child_process';
import { lookup as dnsLookup } from 'node:dns/promises';
import * as http from 'node:http';
import * as https from 'node:https';
import { URL } from 'node:url';

export type TunnelUnreachableReason =
  | 'DNS_ISP_BLOCKED'
  | 'DNS_NOT_REGISTERED'
  | 'ORIGIN_UNREACHABLE'
  | 'TLS_OR_SOCKET_ERROR'
  | 'TIMEOUT'
  | 'INVALID_URL';

export interface DohLookupResult {
  resolved: boolean;
  ipv4?: string;
  hasCname?: boolean;
}

export interface TunnelReachabilityResult {
  reachable: boolean;
  checkedUrl: string;
  hostname: string;
  resolvedIp?: string;
  resolvedViaDoh?: boolean;
  localDnsPending?: boolean;
  statusCode?: number;
  latencyMs: number;
  instanceId?: string;
  reason?: TunnelUnreachableReason;
  messageVi: string;
  messageEn: string;
}

export interface VerifyTunnelReachabilityOptions {
  /** Path appended to publicUrl for health check (default: '/healthz'). */
  healthPath?: string;
  /** Per-attempt HTTP/DNS timeout in ms (default: 4000). */
  timeoutMs?: number;
  /** Number of retry attempts while waiting for newly created tunnel DNS to propagate (default: 1; pass e.g. 5 during tunnel startup). */
  retries?: number;
  /** Delay between retries in ms (default: 1000). */
  retryDelayMs?: number;
  /** Query public DoH first before calling OS dnsLookup so newly created records do not trigger negative DNS caching. */
  preferDohFirst?: boolean;
  /** Probe HTTP/HTTPS directly via DoH-resolved Cloudflare/edge IPv4 (with Host + TLS SNI) when local OS/ISP DNS lags. */
  allowDohEdgeFallback?: boolean;
  /** Optional custom DNS lookup override for deterministic unit testing. */
  lookupFn?: (hostname: string) => Promise<string>;
  /** Optional custom DoH check override for deterministic unit testing (returns true if 1.1.1.1/8.8.8.8 resolves hostname). */
  dohCheckFn?: (hostname: string) => Promise<boolean>;
  /** Optional custom structured DoH resolver override for deterministic unit testing. */
  dohResolveFn?: (hostname: string) => Promise<DohLookupResult>;
  /** Optional custom system DNS cache flush override for deterministic unit testing. */
  flushDnsFn?: () => void;
}

const DEFAULT_HEALTH_PATH = '/healthz';
const DEFAULT_TIMEOUT_MS = 4000;
const DEFAULT_RETRIES = 1;
const DEFAULT_RETRY_DELAY_MS = 1000;
const DOH_TIMEOUT_MS = 2500;
const MAX_DRAIN_BYTES = 8192;

const EPHEMERAL_TUNNEL_SUFFIXES: readonly string[] = [
  '.trycloudflare.com',
  '.pinggy.link',
  '.pinggy.io',
  '.lhr.life',
  '.localhost.run',
  '.loca.lt',
  '.serveo.net',
  '.bore.pub',
  '.ngrok-free.app',
  '.ngrok.io',
  '.ts.net',
];

const PROBE_HEADERS: Readonly<Record<string, string>> = {
  'User-Agent': 'FolderForge-ReachabilityProbe/3.2',
  'Accept': 'application/json',
  'bypass-tunnel-reminder': 'true',
  'ngrok-skip-browser-warning': 'true',
};

interface DohAnswerEntry {
  name?: string;
  type?: number;
  TTL?: number;
  data?: string;
}

interface DohResolvePayload {
  Status?: number;
  Answer?: DohAnswerEntry[];
}

interface HttpProbeOutcome {
  ok: true;
  statusCode: number;
  instanceId?: string;
}

interface HttpProbeError {
  ok: false;
  isTimeout: boolean;
  errorSummary: string;
}

type HttpProbeResult = HttpProbeOutcome | HttpProbeError;

function delay(ms: number): Promise<void> {
  if (ms <= 0) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function stripIpv6Brackets(host: string): string {
  if (host.startsWith('[') && host.endsWith(']')) {
    return host.slice(1, -1);
  }
  return host;
}

function isLoopbackHost(hostname: string): boolean {
  const normalized = hostname.trim().toLowerCase();
  return (
    normalized === '127.0.0.1' ||
    normalized === 'localhost' ||
    normalized === '::1' ||
    normalized === '[::1]'
  );
}

function isValidIpv4Literal(candidate: string): boolean {
  if (!/^\d{1,3}(?:\.\d{1,3}){3}$/.test(candidate)) {
    return false;
  }
  const parts = candidate.split('.');
  return parts.length === 4 && parts.every((part) => Number(part) <= 255);
}

function isIpLiteral(host: string): boolean {
  const bare = stripIpv6Brackets(host);
  if (bare.includes(':')) {
    return true;
  }
  return isValidIpv4Literal(bare);
}

/**
 * Returns `true` ONLY for temporary/free ephemeral tunnel domains
 * (`.trycloudflare.com`, `.pinggy.link`, `.pinggy.io`, `.lhr.life`, `.localhost.run`,
 * `.loca.lt`, `.serveo.net`, `.bore.pub`, `.ngrok-free.app`, `.ngrok.io`, `.ts.net`).
 */
export function isEphemeralTunnelHost(hostname: string): boolean {
  const normalized = stripIpv6Brackets(hostname.trim()).replace(/\.+$/, '').toLowerCase();
  if (normalized.length === 0 || normalized.startsWith('.')) {
    return false;
  }
  return EPHEMERAL_TUNNEL_SUFFIXES.some(
    (suffix) => normalized.endsWith(suffix) && normalized.length > suffix.length,
  );
}

/**
 * Best-effort OS DNS negative-cache flush across Windows, macOS, and Linux.
 * Never throws under any circumstance.
 */
export function flushSystemDnsCache(
  platform: NodeJS.Platform = process.platform,
): { flushed: boolean; method: string; detail: string } {
  try {
    if (platform === 'win32') {
      const res = spawnSync('ipconfig', ['/flushdns'], {
        encoding: 'utf8',
        timeout: 2500,
        windowsHide: true,
      });
      const flushed = res.status === 0;
      const combined = `${res.stdout ?? ''}\n${res.stderr ?? ''}`.trim();
      const detail =
        res.error !== undefined
          ? res.error.message || 'ipconfig /flushdns failed to spawn'
          : combined.length > 0
            ? combined
            : flushed
              ? 'Successfully flushed the Windows DNS Resolver Cache.'
              : `ipconfig /flushdns exited with code ${String(res.status)}`;
      return {
        flushed,
        method: 'ipconfig /flushdns',
        detail,
      };
    }

    if (platform === 'darwin') {
      const res = spawnSync('dscacheutil', ['-flushcache'], {
        encoding: 'utf8',
        timeout: 2500,
      });
      const flushed = res.status === 0;
      const combined = `${res.stdout ?? ''}\n${res.stderr ?? ''}`.trim();
      const detail =
        res.error !== undefined
          ? res.error.message || 'dscacheutil -flushcache failed to spawn'
          : combined.length > 0
            ? combined
            : flushed
              ? 'Flushed macOS directory service DNS cache.'
              : `dscacheutil -flushcache exited with code ${String(res.status)}`;
      return {
        flushed,
        method: 'dscacheutil -flushcache',
        detail,
      };
    }

    if (platform === 'linux') {
      const res = spawnSync('resolvectl', ['flush-caches'], {
        encoding: 'utf8',
        timeout: 2000,
      });
      if (res.status === 0) {
        const combined = `${res.stdout ?? ''}\n${res.stderr ?? ''}`.trim();
        return {
          flushed: true,
          method: 'resolvectl flush-caches',
          detail:
            combined.length > 0 ? combined : 'Flushed systemd-resolved DNS caches via resolvectl.',
        };
      }
      return {
        flushed: false,
        method: 'libc-dns',
        detail: 'Linux stub/libc resolver requires no manual flush',
      };
    }

    return {
      flushed: false,
      method: 'noop',
      detail: `No manual DNS cache flush required for platform ${platform}`,
    };
  } catch (err: unknown) {
    const fallbackMethod =
      platform === 'win32'
        ? 'ipconfig /flushdns'
        : platform === 'darwin'
          ? 'dscacheutil -flushcache'
          : platform === 'linux'
            ? 'libc-dns'
            : 'noop';
    const fallbackDetail =
      platform === 'linux'
        ? 'Linux stub/libc resolver requires no manual flush'
        : err instanceof Error
          ? err.message
          : String(err);
    return {
      flushed: false,
      method: fallbackMethod,
      detail: fallbackDetail,
    };
  }
}

function createTimeoutError(message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code: 'ETIMEDOUT' });
}

function formatErrorSummary(err: unknown): { code?: string; summary: string; isTimeout: boolean } {
  if (err instanceof Error) {
    const maybeCode = (err as { code?: unknown }).code;
    const code = typeof maybeCode === 'string' && maybeCode.length > 0 ? maybeCode : undefined;
    const msg = err.message || 'Unknown error';
    const isTimeout =
      code === 'ETIMEDOUT' ||
      code === 'ESOCKETTIMEDOUT' ||
      code === 'UND_ERR_CONNECT_TIMEOUT' ||
      code === 'ABORT_ERR' ||
      /timed?\s*out/i.test(msg);
    const summary = code && !msg.includes(code) ? `${code}: ${msg}` : msg;
    return {
      ...(code !== undefined ? { code } : {}),
      summary,
      isTimeout,
    };
  }
  const text = String(err || 'Unknown error');
  return {
    summary: text,
    isTimeout: /timed?\s*out/i.test(text),
  };
}

function parseDohPayload(rawJson: string): { validResponse: boolean; result: DohLookupResult } {
  try {
    const parsed: unknown = JSON.parse(rawJson);
    if (parsed === null || typeof parsed !== 'object') {
      return { validResponse: false, result: { resolved: false } };
    }
    const payload = parsed as DohResolvePayload;
    if (typeof payload.Status !== 'number') {
      return { validResponse: false, result: { resolved: false } };
    }
    if (payload.Status !== 0 || !Array.isArray(payload.Answer)) {
      return { validResponse: true, result: { resolved: false } };
    }

    let ipv4: string | undefined;
    let hasCname = false;

    for (const entry of payload.Answer) {
      if (entry === null || typeof entry !== 'object') {
        continue;
      }
      if (
        ipv4 === undefined &&
        entry.type === 1 &&
        typeof entry.data === 'string' &&
        /^\d{1,3}(?:\.\d{1,3}){3}$/.test(entry.data.trim())
      ) {
        const trimmedIp = entry.data.trim();
        if (isValidIpv4Literal(trimmedIp)) {
          ipv4 = trimmedIp;
        }
      }
      if (entry.type === 5) {
        hasCname = true;
      }
    }

    const resolved = Boolean(ipv4 || hasCname);
    return {
      validResponse: true,
      result: {
        resolved,
        ...(ipv4 !== undefined ? { ipv4 } : {}),
        ...(hasCname ? { hasCname: true } : {}),
      },
    };
  } catch {
    return { validResponse: false, result: { resolved: false } };
  }
}

function queryDohEndpoint(
  endpointUrl: URL,
  timeoutMs: number,
  extraOptions?: {
    servername?: string;
    headers?: Readonly<Record<string, string>>;
  },
): Promise<{ validResponse: boolean; result: DohLookupResult }> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (outcome: { validResponse: boolean; result: DohLookupResult }): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      resolve(outcome);
    };

    const reqOptions = {
      method: 'GET',
      headers: {
        'Accept': 'application/dns-json, application/json',
        'Connection': 'close',
        'User-Agent': PROBE_HEADERS['User-Agent'] ?? 'FolderForge-ReachabilityProbe/3.2',
        ...(extraOptions?.headers !== undefined ? extraOptions.headers : {}),
      },
      ...(extraOptions?.servername !== undefined ? { servername: extraOptions.servername } : {}),
    };
    const req = (endpointUrl.protocol === 'http:' ? http.request : https.request)(
      endpointUrl,
      reqOptions,
      (res) => {
        const status = res.statusCode ?? 0;
        if (status < 200 || status >= 300) {
          res.resume();
          finish({ validResponse: false, result: { resolved: false } });
          return;
        }

        const chunks: Buffer[] = [];
        let totalBytes = 0;

        res.on('data', (chunk: Buffer | Uint8Array) => {
          const buf: Buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          if (totalBytes < MAX_DRAIN_BYTES) {
            const remaining = MAX_DRAIN_BYTES - totalBytes;
            if (buf.length <= remaining) {
              chunks.push(buf);
              totalBytes += buf.length;
            } else {
              chunks.push(buf.subarray(0, remaining));
              totalBytes = MAX_DRAIN_BYTES;
              const bodyText = Buffer.concat(chunks).toString('utf8');
              finish(parseDohPayload(bodyText));
              res.destroy();
            }
          }
        });

        res.on('end', () => {
          const bodyText = Buffer.concat(chunks).toString('utf8');
          finish(parseDohPayload(bodyText));
        });

        res.on('error', () => {
          finish({ validResponse: false, result: { resolved: false } });
        });

        res.on('close', () => {
          if (!settled) {
            const bodyText = Buffer.concat(chunks).toString('utf8');
            finish(parseDohPayload(bodyText));
          }
        });
      },
    );

    const timer = setTimeout(() => {
      req.destroy();
      finish({ validResponse: false, result: { resolved: false } });
    }, timeoutMs);

    req.on('error', () => {
      finish({ validResponse: false, result: { resolved: false } });
    });

    req.end();
  });
}

/**
 * Resolves `hostname` via public DNS-over-HTTPS (`https://dns.google/resolve`, with direct
 * IP-literal fallback to Cloudflare `https://1.1.1.1/dns-query` requiring zero OS DNS resolution),
 * returning structured IPv4 (`type === 1`) and CNAME (`type === 5`) resolution details.
 */
export async function resolveViaPublicDoh(
  hostname: string,
  timeoutMs?: number,
): Promise<DohLookupResult> {
  const cleanHost = stripIpv6Brackets(hostname.trim());
  if (!cleanHost) {
    return { resolved: false };
  }

  const effectiveTimeoutMs =
    timeoutMs !== undefined && timeoutMs > 0 ? timeoutMs : DOH_TIMEOUT_MS;

  const customDohBase = process.env['FOLDERFORGE_DOH_JSON_URL']?.trim();
  if (customDohBase) {
    const customUrl = new URL(customDohBase);
    customUrl.searchParams.set('name', cleanHost);
    customUrl.searchParams.set('type', 'A');
    const customOut = await queryDohEndpoint(customUrl, effectiveTimeoutMs);
    return customOut.result;
  }

  const googleUrl = new URL(
    `https://dns.google/resolve?name=${encodeURIComponent(cleanHost)}&type=A`,
  );
  const primary = await queryDohEndpoint(googleUrl, effectiveTimeoutMs);
  if (primary.validResponse && primary.result.resolved && primary.result.ipv4 !== undefined) {
    return primary.result;
  }

  // Fallback directly to 1.1.1.1 IP literal (requires zero OS DNS resolution and sees newly created Cloudflare records fastest)
  const cloudflareIpUrl = new URL(
    `https://1.1.1.1/dns-query?name=${encodeURIComponent(cleanHost)}&type=A`,
  );
  const fallback = await queryDohEndpoint(cloudflareIpUrl, Math.min(effectiveTimeoutMs, 2000), {
    servername: 'cloudflare-dns.com',
    headers: {
      'Host': 'cloudflare-dns.com',
      'Accept': 'application/dns-json',
    },
  });

  if (fallback.validResponse && fallback.result.resolved) {
    return fallback.result;
  }

  return primary.validResponse ? primary.result : fallback.result;
}

/**
 * Checks whether public DNS-over-HTTPS (Google 8.8.8.8 `dns.google`, with direct IP fallback
 * to Cloudflare `1.1.1.1` if `dns.google` itself is blocked by local DNS) resolves `hostname`
 * with an A (`type === 1`) or CNAME (`type === 5`) record.
 */
export async function checkPublicDohResolves(
  hostname: string,
  timeoutMs?: number,
): Promise<boolean> {
  const result =
    timeoutMs !== undefined
      ? await resolveViaPublicDoh(hostname, timeoutMs)
      : await resolveViaPublicDoh(hostname);
  return result.resolved;
}

async function resolveHostnameWithTimeout(
  hostname: string,
  timeoutMs: number,
  lookupFn: ((host: string) => Promise<string>) | undefined,
): Promise<string> {
  const cleanHost = stripIpv6Brackets(hostname);
  let timer: ReturnType<typeof setTimeout> | undefined;

  const lookupPromise = (async (): Promise<string> => {
    if (lookupFn !== undefined) {
      return await lookupFn(cleanHost);
    }
    const resolved = await dnsLookup(cleanHost);
    return resolved.address;
  })();

  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(createTimeoutError(`DNS lookup timed out after ${timeoutMs}ms`));
    }, timeoutMs);
  });

  try {
    return await Promise.race([lookupPromise, timeoutPromise]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

function extractInstanceId(
  headers: http.IncomingHttpHeaders,
  bodyBuffer: Buffer,
): string | undefined {
  const rawHeader = headers['x-folderforge-instance-id'];
  const headerValue = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;
  if (typeof headerValue === 'string' && headerValue.trim().length > 0) {
    return headerValue.trim();
  }

  if (bodyBuffer.length > 0) {
    try {
      const parsed: unknown = JSON.parse(bodyBuffer.toString('utf8'));
      if (parsed !== null && typeof parsed === 'object') {
        const candidate = (parsed as { instanceId?: unknown }).instanceId;
        if (typeof candidate === 'string' && candidate.trim().length > 0) {
          return candidate.trim();
        }
      }
    } catch {
      // Ignore non-JSON health payloads
    }
  }

  return undefined;
}

function performHttpProbe(
  targetUrl: URL,
  timeoutMs: number,
  customResolvedIp?: string,
): Promise<HttpProbeResult> {
  return new Promise((resolve) => {
    let settled = false;
    let timedOut = false;

    const finish = (result: HttpProbeResult): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };

    const isHttps = targetUrl.protocol === 'https:';
    const rawHost = stripIpv6Brackets(targetUrl.hostname);

    const requestHeaders: Record<string, string> = {
      ...PROBE_HEADERS,
      ...(customResolvedIp !== undefined ? { Host: targetUrl.host } : {}),
    };

    const onResponse = (res: http.IncomingMessage): void => {
      const statusCode = res.statusCode ?? 0;
      const chunks: Buffer[] = [];
      let totalBytes = 0;

      const completeSuccess = (): void => {
        const bodyBuf = Buffer.concat(chunks);
        const instanceId = extractInstanceId(res.headers, bodyBuf);
        finish({
          ok: true,
          statusCode,
          ...(instanceId !== undefined ? { instanceId } : {}),
        });
      };

      res.on('data', (chunk: Buffer | Uint8Array) => {
        const buf: Buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        if (totalBytes < MAX_DRAIN_BYTES) {
          const remaining = MAX_DRAIN_BYTES - totalBytes;
          if (buf.length <= remaining) {
            chunks.push(buf);
            totalBytes += buf.length;
          } else {
            chunks.push(buf.subarray(0, remaining));
            totalBytes = MAX_DRAIN_BYTES;
            completeSuccess();
            res.destroy();
          }
        }
      });

      res.on('end', () => {
        completeSuccess();
      });

      res.on('error', (err: unknown) => {
        const info = formatErrorSummary(err);
        finish({
          ok: false,
          isTimeout: timedOut || info.isTimeout,
          errorSummary: info.summary,
        });
      });

      res.on('close', () => {
        if (!settled) {
          completeSuccess();
        }
      });
    };

    const customLookup =
      customResolvedIp !== undefined
        ? (
            _hostname: string,
            lookupOpts: unknown,
            callback: (
              err: NodeJS.ErrnoException | null,
              address: string | Array<{ address: string; family: number }>,
              family?: number,
            ) => void,
          ): void => {
            const cleanIp = stripIpv6Brackets(customResolvedIp);
            const family = cleanIp.includes(':') ? 6 : 4;
            if (
              lookupOpts !== null &&
              typeof lookupOpts === 'object' &&
              (lookupOpts as { all?: boolean }).all === true
            ) {
              callback(null, [{ address: cleanIp, family }]);
              return;
            }
            callback(null, cleanIp, family);
          }
        : undefined;

    const req = isHttps
      ? https.request(
          targetUrl,
          {
            method: 'GET',
            headers: { ...requestHeaders, Connection: 'close' },
            ...(customLookup !== undefined
              ? {
                  lookup: customLookup as NonNullable<https.RequestOptions['lookup']>,
                  ...(!isIpLiteral(rawHost) ? { servername: rawHost } : {}),
                }
              : {}),
          },
          onResponse,
        )
      : http.request(
          targetUrl,
          {
            method: 'GET',
            headers: { ...requestHeaders, Connection: 'close' },
            ...(customLookup !== undefined
              ? {
                  lookup: customLookup as NonNullable<http.RequestOptions['lookup']>,
                }
              : {}),
          },
          onResponse,
        );

    const timer = setTimeout(() => {
      timedOut = true;
      const timeoutErr = createTimeoutError(`HTTP probe timed out after ${timeoutMs}ms`);
      req.destroy(timeoutErr);
      finish({
        ok: false,
        isTimeout: true,
        errorSummary: timeoutErr.message,
      });
    }, timeoutMs);

    req.on('error', (err: unknown) => {
      const info = formatErrorSummary(err);
      finish({
        ok: false,
        isTimeout: timedOut || info.isTimeout,
        errorSummary: info.summary,
      });
    });

    req.end();
  });
}

/**
 * Verifies end-to-end public tunnel reachability from the host machine, distinguishing between:
 * - Live Cloudflare/Edge reachability via DoH IPv4 fallback while local OS/ISP DNS catches up (`resolvedViaDoh` + `localDnsPending`)
 * - Local ISP DNS blocking/NXDOMAIN (`DNS_ISP_BLOCKED`) when edge DoH resolves the domain
 * - Unregistered/propagating tunnel edge DNS (`DNS_NOT_REGISTERED`) when public DoH also fails
 * - Broken/stopped local origin behind a live tunnel (`ORIGIN_UNREACHABLE` on HTTP 5xx)
 * - TLS/socket or timeout failures (`TLS_OR_SOCKET_ERROR`, `TIMEOUT`)
 */
export async function verifyTunnelReachability(
  publicUrl: string,
  options?: VerifyTunnelReachabilityOptions,
): Promise<TunnelReachabilityResult> {
  const rawInput = typeof publicUrl === 'string' ? publicUrl.trim() : '';
  const rawHealthPath = options?.healthPath ?? DEFAULT_HEALTH_PATH;
  const normalizedHealthPath =
    rawHealthPath.length === 0
      ? DEFAULT_HEALTH_PATH
      : rawHealthPath.startsWith('/')
        ? rawHealthPath
        : `/${rawHealthPath}`;

  const base = rawInput.replace(/\/+$/, '');
  if (base.length === 0) {
    return {
      reachable: false,
      checkedUrl: rawInput,
      hostname: '',
      latencyMs: 0,
      reason: 'INVALID_URL',
      messageVi: 'URL Tunnel trống hoặc không hợp lệ. Vui lòng cung cấp URL http:// hoặc https://.',
      messageEn: 'Tunnel URL is empty or invalid. Please provide a valid http:// or https:// URL.',
    };
  }

  let parsedBase: URL;
  let parsedTarget: URL;
  try {
    parsedBase = new URL(base);
    parsedTarget = new URL(`${base}${normalizedHealthPath}`);
  } catch {
    return {
      reachable: false,
      checkedUrl: `${base}${normalizedHealthPath}`,
      hostname: '',
      latencyMs: 0,
      reason: 'INVALID_URL',
      messageVi: `URL Tunnel không hợp lệ ("${rawInput}"). Chỉ hỗ trợ định dạng http:// hoặc https://.`,
      messageEn: `Malformed tunnel URL ("${rawInput}"). Only valid http:// or https:// URLs are supported.`,
    };
  }

  if (
    (parsedBase.protocol !== 'http:' && parsedBase.protocol !== 'https:') ||
    parsedBase.hostname.length === 0
  ) {
    return {
      reachable: false,
      checkedUrl: parsedTarget.toString(),
      hostname: parsedBase.hostname,
      latencyMs: 0,
      reason: 'INVALID_URL',
      messageVi: `Giao thức URL Tunnel không được hỗ trợ ("${parsedBase.protocol}"). Chỉ chấp nhận http: hoặc https:.`,
      messageEn: `Unsupported tunnel URL protocol ("${parsedBase.protocol}"). Only http: and https: are supported.`,
    };
  }

  const checkedUrl = `${base}${normalizedHealthPath}`;
  const hostname = parsedBase.hostname;
  const displayHost = stripIpv6Brackets(hostname);
  const timeoutMs =
    options?.timeoutMs !== undefined && options.timeoutMs > 0
      ? options.timeoutMs
      : DEFAULT_TIMEOUT_MS;
  const maxRetries = Math.max(1, Math.floor(options?.retries ?? DEFAULT_RETRIES));
  const retryDelayMs = Math.max(0, options?.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS);
  const loopback = isLoopbackHost(hostname);

  const runDohResolve = async (cleanHost: string): Promise<DohLookupResult> => {
    try {
      if (options?.dohResolveFn !== undefined) {
        return await options.dohResolveFn(cleanHost);
      }
      if (options?.dohCheckFn !== undefined) {
        const ok = await options.dohCheckFn(cleanHost);
        return { resolved: ok };
      }
      return await resolveViaPublicDoh(cleanHost);
    } catch {
      return { resolved: false };
    }
  };

  let didFlushDns = false;

  let lastResult: TunnelReachabilityResult = {
    reachable: false,
    checkedUrl,
    hostname,
    latencyMs: 0,
    reason: 'TLS_OR_SOCKET_ERROR',
    messageVi: `Không thể kiểm tra kết nối tới ${checkedUrl}.`,
    messageEn: `Unable to verify tunnel reachability for ${checkedUrl}.`,
  };

  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    const attemptStart = Date.now();
    let resolvedIp: string;
    let dohForAttempt: DohLookupResult | undefined;

    if (loopback) {
      resolvedIp = '127.0.0.1';
    } else {
      if (options?.preferDohFirst === true) {
        dohForAttempt = await runDohResolve(displayHost);
        if (!dohForAttempt.resolved && attempt < maxRetries) {
          await delay(retryDelayMs);
          continue;
        }
      }

      const osLookupBudgetMs =
        options?.preferDohFirst === true &&
        options?.allowDohEdgeFallback === true &&
        dohForAttempt?.resolved === true &&
        dohForAttempt.ipv4 !== undefined
          ? Math.min(timeoutMs, 1200)
          : timeoutMs;

      let osResolvedIp: string | undefined;
      try {
        osResolvedIp = await resolveHostnameWithTimeout(
          hostname,
          osLookupBudgetMs,
          options?.lookupFn,
        );
      } catch {
        if (!options?.preferDohFirst && attempt < maxRetries) {
          await delay(retryDelayMs);
          continue;
        }

        if (
          options?.preferDohFirst === true &&
          !didFlushDns &&
          (process.platform === 'win32' || options?.flushDnsFn !== undefined)
        ) {
          didFlushDns = true;
          try {
            (options?.flushDnsFn ??
              ((): void => {
                flushSystemDnsCache();
              }))();
          } catch {
            // Never fail verification if DNS flush hook throws
          }

          try {
            osResolvedIp = await resolveHostnameWithTimeout(
              hostname,
              osLookupBudgetMs,
              options?.lookupFn,
            );
          } catch {
            osResolvedIp = undefined;
          }
        }
      }

      if (osResolvedIp !== undefined) {
        resolvedIp = osResolvedIp;
      } else {
        const doh = dohForAttempt ?? (await runDohResolve(displayHost));

        if (
          options?.allowDohEdgeFallback === true &&
          doh.resolved &&
          doh.ipv4 !== undefined &&
          doh.ipv4.length > 0
        ) {
          const probe = await performHttpProbe(parsedTarget, timeoutMs, doh.ipv4);
          const latencyMs = Math.max(0, Date.now() - attemptStart);

          if (probe.ok && probe.statusCode >= 200 && probe.statusCode < 500) {
            return {
              reachable: true,
              checkedUrl,
              hostname: displayHost,
              resolvedIp: doh.ipv4,
              resolvedViaDoh: true,
              localDnsPending: true,
              statusCode: probe.statusCode,
              latencyMs,
              ...(probe.instanceId !== undefined ? { instanceId: probe.instanceId } : {}),
              messageVi: `Tunnel cố định ${displayHost} đã thông suốt trên Internet (Cloudflare Edge HTTP ${probe.statusCode}) — Gemini / Claude Web / ChatGPT kết nối được ngay! Lưu ý: DNS nhà mạng trên máy bạn đang cập nhật bản ghi mới (bấm 'Làm mới DNS máy tính' hoặc dùng DNS 1.1.1.1 nếu trình duyệt báo ERR_NAME_NOT_RESOLVED).`,
              messageEn: `Fixed tunnel ${displayHost} is live on Cloudflare Edge (HTTP ${probe.statusCode}) — Web AI can connect immediately while local ISP DNS finishes updating.`,
            };
          }

          if (probe.ok && probe.statusCode >= 500) {
            return {
              reachable: false,
              checkedUrl,
              hostname: displayHost,
              resolvedIp: doh.ipv4,
              resolvedViaDoh: true,
              localDnsPending: true,
              statusCode: probe.statusCode,
              latencyMs,
              ...(probe.instanceId !== undefined ? { instanceId: probe.instanceId } : {}),
              reason: 'ORIGIN_UNREACHABLE',
              messageVi: `Tunnel trả lỗi HTTP ${probe.statusCode} — Máy chủ Fleet MCP nội bộ đang DỪNG hoặc chưa lắng nghe trên cổng đích. Hãy bấm 'Khởi động Fleet ngay'!`,
              messageEn: `Tunnel returned HTTP ${probe.statusCode} — The local Fleet MCP server is STOPPED or not listening on the target port. Click 'Start Fleet Now'!`,
            };
          }
        }

        const latencyMs = Math.max(0, Date.now() - attemptStart);

        if (doh.resolved) {
          if (isEphemeralTunnelHost(displayHost) || options?.dohCheckFn !== undefined) {
            return {
              reachable: false,
              checkedUrl,
              hostname: displayHost,
              ...(doh.ipv4 !== undefined ? { resolvedIp: doh.ipv4 } : {}),
              latencyMs,
              reason: 'DNS_ISP_BLOCKED',
              messageVi: `DNS nhà mạng trên máy tính của bạn đang chặn phân giải tên miền ${displayHost} (ERR_NAME_NOT_RESOLVED), khiến trình duyệt không mở được trang OAuth 2.0. Hãy bấm 'Đổi sang cổng Tunnel khác' (Pinggy Port 443 / localhost.run / Localtunnel) hoặc đổi DNS máy sang 1.1.1.1 / 8.8.8.8.`,
              messageEn: `Your local ISP DNS is blocking resolution for ${displayHost} (ERR_NAME_NOT_RESOLVED), preventing browsers from opening the OAuth 2.0 page. Click 'Switch Tunnel Provider' (Pinggy Port 443 / localhost.run / Localtunnel) or change your system DNS to 1.1.1.1 / 8.8.8.8.`,
            };
          }

          return {
            reachable: false,
            checkedUrl,
            hostname: displayHost,
            ...(doh.ipv4 !== undefined ? { resolvedIp: doh.ipv4 } : {}),
            resolvedViaDoh: true,
            localDnsPending: true,
            latencyMs,
            reason: 'DNS_ISP_BLOCKED',
            messageVi: `Tên miền cố định ${displayHost} đã có bản ghi trên DNS quốc tế (1.1.1.1 / 8.8.8.8) nhưng DNS nhà mạng trên máy tính của bạn đang lưu đệm cũ (ERR_NAME_NOT_RESOLVED). Máy chủ Web AI (Gemini / Claude / ChatGPT) vẫn gọi được bình thường — hãy bấm 'Làm mới DNS máy tính' hoặc đổi DNS trình duyệt/máy sang 1.1.1.1 / 8.8.8.8.`,
            messageEn: `Custom domain ${displayHost} has a public DNS record (1.1.1.1 / 8.8.8.8), but your local ISP DNS is serving a stale cache entry (ERR_NAME_NOT_RESOLVED). Web AI servers (Gemini / Claude / ChatGPT) can already connect — click 'Flush System DNS' or switch your browser/system DNS to 1.1.1.1 / 8.8.8.8.`,
          };
        }

        if (isEphemeralTunnelHost(displayHost)) {
          return {
            reachable: false,
            checkedUrl,
            hostname: displayHost,
            latencyMs,
            reason: 'DNS_NOT_REGISTERED',
            messageVi: `Tên miền ${displayHost} chưa được đăng ký trên máy chủ Tunnel (cổng mạng 7844 có thể bị tường lửa chặn hoặc phiên Tunnel đã ngắt). Hãy chuyển sang chế độ Smart Auto / Pinggy (Port 443).`,
            messageEn: `Hostname ${displayHost} is not registered on the tunnel edge (port 7844 may be blocked by a firewall or the tunnel session disconnected). Switch to Smart Auto / Pinggy (Port 443).`,
          };
        }

        return {
          reachable: false,
          checkedUrl,
          hostname: displayHost,
          latencyMs,
          reason: 'DNS_NOT_REGISTERED',
          messageVi: `Bản ghi DNS của tên miền ${displayHost} đang được đồng bộ lên máy chủ tên miền Cloudflare (thường mất 5–30 giây). Hãy bấm 'Kiểm tra lại' sau ít giây.`,
          messageEn: `DNS record for ${displayHost} is currently syncing to Cloudflare nameservers (typically takes 5–30 seconds). Click 'Re-check' in a few seconds.`,
        };
      }
    }

    const customIpForProbe = !loopback && options?.lookupFn !== undefined ? resolvedIp : undefined;
    const probe =
      customIpForProbe !== undefined
        ? await performHttpProbe(parsedTarget, timeoutMs, customIpForProbe)
        : await performHttpProbe(parsedTarget, timeoutMs);
    const latencyMs = Math.max(0, Date.now() - attemptStart);

    if (probe.ok) {
      const { statusCode, instanceId } = probe;
      if (statusCode >= 200 && statusCode < 500) {
        return {
          reachable: true,
          checkedUrl,
          hostname,
          resolvedIp,
          statusCode,
          latencyMs,
          ...(instanceId !== undefined ? { instanceId } : {}),
          messageVi: `Kết nối Public Tunnel thông suốt (${statusCode}, ${latencyMs}ms).`,
          messageEn: `Public tunnel verified reachable (${statusCode}, ${latencyMs}ms).`,
        };
      }

      if (statusCode >= 500) {
        lastResult = {
          reachable: false,
          checkedUrl,
          hostname,
          resolvedIp,
          statusCode,
          latencyMs,
          ...(instanceId !== undefined ? { instanceId } : {}),
          reason: 'ORIGIN_UNREACHABLE',
          messageVi: `Tunnel trả lỗi HTTP ${statusCode} — Máy chủ Fleet MCP nội bộ đang DỪNG hoặc chưa lắng nghe trên cổng đích. Hãy bấm 'Khởi động Fleet ngay'!`,
          messageEn: `Tunnel returned HTTP ${statusCode} — The local Fleet MCP server is STOPPED or not listening on the target port. Click 'Start Fleet Now'!`,
        };

        if (attempt < maxRetries) {
          await delay(retryDelayMs);
          continue;
        }
        return lastResult;
      }

      lastResult = {
        reachable: false,
        checkedUrl,
        hostname,
        resolvedIp,
        statusCode,
        latencyMs,
        ...(instanceId !== undefined ? { instanceId } : {}),
        reason: 'TLS_OR_SOCKET_ERROR',
        messageVi: `Phản hồi HTTP không hợp lệ (${statusCode}) từ ${checkedUrl}. Hãy thử đổi sang cổng Tunnel khác.`,
        messageEn: `Unexpected HTTP status (${statusCode}) from ${checkedUrl}. Try switching to another tunnel provider.`,
      };

      if (attempt < maxRetries) {
        await delay(retryDelayMs);
        continue;
      }
      return lastResult;
    }

    if (!loopback && options?.allowDohEdgeFallback === true) {
      const dohFallback = dohForAttempt ?? (await runDohResolve(displayHost));
      if (
        dohFallback.resolved &&
        dohFallback.ipv4 !== undefined &&
        dohFallback.ipv4.length > 0 &&
        dohFallback.ipv4 !== resolvedIp
      ) {
        const edgeProbe = await performHttpProbe(parsedTarget, timeoutMs, dohFallback.ipv4);
        const edgeLatencyMs = Math.max(0, Date.now() - attemptStart);
        if (edgeProbe.ok && edgeProbe.statusCode >= 200 && edgeProbe.statusCode < 500) {
          return {
            reachable: true,
            checkedUrl,
            hostname: displayHost,
            resolvedIp: dohFallback.ipv4,
            resolvedViaDoh: true,
            localDnsPending: true,
            statusCode: edgeProbe.statusCode,
            latencyMs: edgeLatencyMs,
            ...(edgeProbe.instanceId !== undefined ? { instanceId: edgeProbe.instanceId } : {}),
            messageVi: `Tunnel cố định ${displayHost} đã thông suốt trên Internet (Cloudflare Edge HTTP ${edgeProbe.statusCode}) — Gemini / Claude Web / ChatGPT kết nối được ngay! Lưu ý: DNS nhà mạng trên máy bạn đang cập nhật hoặc trỏ đệm cũ (bấm 'Làm mới DNS máy tính' hoặc dùng DNS 1.1.1.1 nếu trình duyệt báo lỗi).`,
            messageEn: `Fixed tunnel ${displayHost} is live on Cloudflare Edge (HTTP ${edgeProbe.statusCode}) — Web AI can connect immediately while local ISP DNS finishes updating.`,
          };
        }
        if (edgeProbe.ok && edgeProbe.statusCode >= 500) {
          return {
            reachable: false,
            checkedUrl,
            hostname: displayHost,
            resolvedIp: dohFallback.ipv4,
            resolvedViaDoh: true,
            localDnsPending: true,
            statusCode: edgeProbe.statusCode,
            latencyMs: edgeLatencyMs,
            ...(edgeProbe.instanceId !== undefined ? { instanceId: edgeProbe.instanceId } : {}),
            reason: 'ORIGIN_UNREACHABLE',
            messageVi: `Tunnel trả lỗi HTTP ${edgeProbe.statusCode} — Máy chủ Fleet MCP nội bộ đang DỪNG hoặc chưa lắng nghe trên cổng đích. Hãy bấm 'Khởi động Fleet ngay'!`,
            messageEn: `Tunnel returned HTTP ${edgeProbe.statusCode} — The local Fleet MCP server is STOPPED or not listening on the target port. Click 'Start Fleet Now'!`,
          };
        }
      }
    }

    if (probe.isTimeout) {
      lastResult = {
        reachable: false,
        checkedUrl,
        hostname,
        resolvedIp,
        latencyMs,
        reason: 'TIMEOUT',
        messageVi: `Quá thời gian chờ (${timeoutMs}ms) khi kiểm tra kết nối tới ${checkedUrl}. Máy chủ Tunnel hoặc mạng phản hồi quá chậm — hãy thử lại hoặc đổi sang cổng Tunnel khác.`,
        messageEn: `Timed out (${timeoutMs}ms) while probing ${checkedUrl}. The tunnel edge or network is responding too slowly — retry or switch to another tunnel provider.`,
      };
    } else {
      lastResult = {
        reachable: false,
        checkedUrl,
        hostname,
        resolvedIp,
        latencyMs,
        reason: 'TLS_OR_SOCKET_ERROR',
        messageVi: `Lỗi kết nối TLS/Socket tới ${checkedUrl} (${probe.errorSummary}). Hãy kiểm tra tường lửa/chứng chỉ mạng hoặc đổi sang cổng Tunnel khác.`,
        messageEn: `TLS or socket error while connecting to ${checkedUrl} (${probe.errorSummary}). Check firewall/TLS interception settings or switch to another tunnel provider.`,
      };
    }

    if (attempt < maxRetries) {
      await delay(retryDelayMs);
      continue;
    }
    return lastResult;
  }

  return lastResult;
}
