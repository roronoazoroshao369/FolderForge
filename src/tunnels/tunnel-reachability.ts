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

export interface TunnelReachabilityResult {
  reachable: boolean;
  checkedUrl: string;
  hostname: string;
  resolvedIp?: string;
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
  /** Optional custom DNS lookup override for deterministic unit testing. */
  lookupFn?: (hostname: string) => Promise<string>;
  /** Optional custom DoH check override for deterministic unit testing (returns true if 1.1.1.1/8.8.8.8 resolves hostname). */
  dohCheckFn?: (hostname: string) => Promise<boolean>;
}

const DEFAULT_HEALTH_PATH = '/healthz';
const DEFAULT_TIMEOUT_MS = 4000;
const DEFAULT_RETRIES = 1;
const DEFAULT_RETRY_DELAY_MS = 1000;
const DOH_TIMEOUT_MS = 2500;
const MAX_DRAIN_BYTES = 8192;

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

function isLoopbackHost(hostname: string): boolean {
  const normalized = hostname.trim().toLowerCase();
  return (
    normalized === '127.0.0.1' ||
    normalized === 'localhost' ||
    normalized === '::1' ||
    normalized === '[::1]'
  );
}

function stripIpv6Brackets(host: string): string {
  if (host.startsWith('[') && host.endsWith(']')) {
    return host.slice(1, -1);
  }
  return host;
}

function isIpLiteral(host: string): boolean {
  const bare = stripIpv6Brackets(host);
  if (bare.includes(':')) {
    return true;
  }
  return /^\d{1,3}(?:\.\d{1,3}){3}$/.test(bare);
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

function parseDohPayloadHasRecord(rawJson: string): { validResponse: boolean; resolved: boolean } {
  try {
    const parsed: unknown = JSON.parse(rawJson);
    if (parsed === null || typeof parsed !== 'object') {
      return { validResponse: false, resolved: false };
    }
    const payload = parsed as DohResolvePayload;
    if (typeof payload.Status !== 'number') {
      return { validResponse: false, resolved: false };
    }
    if (payload.Status !== 0 || !Array.isArray(payload.Answer)) {
      return { validResponse: true, resolved: false };
    }
    const hasAddressOrCname = payload.Answer.some(
      (entry) =>
        entry !== null &&
        typeof entry === 'object' &&
        (entry.type === 1 || entry.type === 5),
    );
    return { validResponse: true, resolved: hasAddressOrCname };
  } catch {
    return { validResponse: false, resolved: false };
  }
}

function queryDohEndpoint(
  endpointUrl: URL,
  timeoutMs: number,
  extraOptions?: https.RequestOptions,
): Promise<{ validResponse: boolean; resolved: boolean }> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result: { validResponse: boolean; resolved: boolean }): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };

    const req = https.request(
      endpointUrl,
      {
        method: 'GET',
        headers: {
          'Accept': 'application/dns-json, application/json',
          'User-Agent': PROBE_HEADERS['User-Agent'] ?? 'FolderForge-ReachabilityProbe/3.2',
        },
        ...extraOptions,
      },
      (res) => {
        const status = res.statusCode ?? 0;
        if (status < 200 || status >= 300) {
          res.resume();
          finish({ validResponse: false, resolved: false });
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
              finish(parseDohPayloadHasRecord(bodyText));
              res.destroy();
            }
          }
        });

        res.on('end', () => {
          const bodyText = Buffer.concat(chunks).toString('utf8');
          finish(parseDohPayloadHasRecord(bodyText));
        });

        res.on('error', () => {
          finish({ validResponse: false, resolved: false });
        });

        res.on('close', () => {
          if (!settled) {
            const bodyText = Buffer.concat(chunks).toString('utf8');
            finish(parseDohPayloadHasRecord(bodyText));
          }
        });
      },
    );

    const timer = setTimeout(() => {
      req.destroy();
      finish({ validResponse: false, resolved: false });
    }, timeoutMs);

    req.on('error', () => {
      finish({ validResponse: false, resolved: false });
    });

    req.end();
  });
}

/**
 * Checks whether public DNS-over-HTTPS (Google 8.8.8.8 `dns.google`, with direct IP fallback
 * to Cloudflare `1.1.1.1` if `dns.google` itself is blocked by local DNS) resolves `hostname`
 * with an A (`type === 1`) or CNAME (`type === 5`) record.
 */
export async function checkPublicDohResolves(
  hostname: string,
  timeoutMs: number = DOH_TIMEOUT_MS,
): Promise<boolean> {
  const cleanHost = stripIpv6Brackets(hostname.trim());
  if (!cleanHost) {
    return false;
  }

  const googleUrl = new URL(
    `https://dns.google/resolve?name=${encodeURIComponent(cleanHost)}&type=A`,
  );
  const primary = await queryDohEndpoint(googleUrl, timeoutMs);
  if (primary.validResponse) {
    return primary.resolved;
  }

  // Fallback directly to 1.1.1.1 IP literal (requires zero OS DNS resolution)
  const cloudflareIpUrl = new URL(
    `https://1.1.1.1/dns-query?name=${encodeURIComponent(cleanHost)}&type=A`,
  );
  const fallback = await queryDohEndpoint(cloudflareIpUrl, Math.min(timeoutMs, 1500), {
    servername: 'cloudflare-dns.com',
    headers: {
      'Host': 'cloudflare-dns.com',
      'Accept': 'application/dns-json',
      'User-Agent': PROBE_HEADERS['User-Agent'] ?? 'FolderForge-ReachabilityProbe/3.2',
    },
  });
  return fallback.resolved;
}

async function resolveHostnameWithTimeout(
  hostname: string,
  timeoutMs: number,
  lookupFn?: (host: string) => Promise<string>,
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

function extractInstanceId(headers: http.IncomingHttpHeaders, bodyBuffer: Buffer): string | undefined {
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

    const req = isHttps
      ? https.request(
          targetUrl,
          {
            method: 'GET',
            headers: requestHeaders,
            ...(customResolvedIp !== undefined
              ? {
                  hostname: stripIpv6Brackets(customResolvedIp),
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
            headers: requestHeaders,
            ...(customResolvedIp !== undefined
              ? { hostname: stripIpv6Brackets(customResolvedIp) }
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
 * - Local ISP DNS blocking/NXDOMAIN (`DNS_ISP_BLOCKED`) when edge DoH resolves the domain
 * - Unregistered/dead tunnel edge DNS (`DNS_NOT_REGISTERED`) when public DoH also fails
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
  const timeoutMs =
    options?.timeoutMs !== undefined && options.timeoutMs > 0
      ? options.timeoutMs
      : DEFAULT_TIMEOUT_MS;
  const maxRetries = Math.max(1, Math.floor(options?.retries ?? DEFAULT_RETRIES));
  const retryDelayMs = Math.max(0, options?.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS);
  const loopback = isLoopbackHost(hostname);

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

    if (loopback) {
      resolvedIp = '127.0.0.1';
    } else {
      try {
        resolvedIp = await resolveHostnameWithTimeout(hostname, timeoutMs, options?.lookupFn);
      } catch {
        if (attempt < maxRetries) {
          await delay(retryDelayMs);
          continue;
        }

        const dohCheck = options?.dohCheckFn ?? checkPublicDohResolves;
        let dohResolved = false;
        try {
          dohResolved = await dohCheck(stripIpv6Brackets(hostname));
        } catch {
          dohResolved = false;
        }

        const latencyMs = Math.max(0, Date.now() - attemptStart);
        const displayHost = stripIpv6Brackets(hostname);

        if (dohResolved) {
          return {
            reachable: false,
            checkedUrl,
            hostname: displayHost,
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
          latencyMs,
          reason: 'DNS_NOT_REGISTERED',
          messageVi: `Tên miền ${displayHost} chưa được đăng ký trên máy chủ Tunnel (cổng mạng 7844 có thể bị tường lửa chặn hoặc phiên Tunnel đã ngắt). Hãy chuyển sang chế độ Smart Auto / Pinggy (Port 443).`,
          messageEn: `Hostname ${displayHost} is not registered on the tunnel edge (port 7844 may be blocked by a firewall or the tunnel session disconnected). Switch to Smart Auto / Pinggy (Port 443).`,
        };
      }
    }

    const customIpForProbe = !loopback && options?.lookupFn !== undefined ? resolvedIp : undefined;
    const probe = await performHttpProbe(parsedTarget, timeoutMs, customIpForProbe);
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
