/**
 * Minimal Cloudflare v4 API client for named tunnels, dual User/Account token
 * verification, zone auto-discovery, and safe CNAME upsert (ADR-0012, Phase 4+).
 *
 * Token-only: the operator links an API token with Tunnel+DNS edit rights;
 * no browser `cloudflared login` / cert.pem flow is required. The base URL is
 * overridable (env or option) so tests can point at a local fake.
 */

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

export class CloudflareApiError extends Error {
  readonly status: number;
  readonly errors: unknown;
  constructor(message: string, status: number, errors: unknown) {
    super(message);
    this.name = 'CloudflareApiError';
    this.status = status;
    this.errors = errors;
  }
}

export interface CloudflareClientOptions {
  baseUrl?: string;
  fetchImpl?: typeof fetch;
}

export interface CloudflareDiscoveredZone {
  zoneId: string;
  domain: string;
  accountId: string;
  accountName?: string;
  status?: string;
}

export interface CloudflareTokenVerifyResult {
  tokenType: 'user' | 'account' | 'zones-verified';
  status?: string;
}

export interface CloudflareDiscoveryResult {
  tokenType: 'user' | 'account' | 'zones-verified';
  tokenStatus?: string;
  zones: CloudflareDiscoveredZone[];
}

export interface CloudflareClient {
  verifyToken(accountIdHint?: string): Promise<CloudflareTokenVerifyResult>;
  resolveZoneId(domain: string): Promise<string>;
  discoverZones?: (accountIdHint?: string) => Promise<CloudflareDiscoveryResult>;
  createTunnel(
    accountId: string,
    name: string,
    secretB64: string,
  ): Promise<{ id: string; token: string }>;
  putTunnelIngress(
    accountId: string,
    tunnelId: string,
    hostname: string,
    service: string,
  ): Promise<void>;
  createDnsRecord(
    zoneId: string,
    hostname: string,
    tunnelId: string,
  ): Promise<{ id: string; upserted?: boolean }>;
  deleteDnsRecord(zoneId: string, recordId: string): Promise<void>;
  deleteTunnel(accountId: string, tunnelId: string): Promise<void>;
}

export interface CloudflareApiClient extends CloudflareClient {
  discoverZones(accountIdHint?: string): Promise<CloudflareDiscoveryResult>;
  createDnsRecord(
    zoneId: string,
    hostname: string,
    tunnelId: string,
  ): Promise<{ id: string; upserted: boolean }>;
}

export const CLOUDFLARE_API_BASE_URL_ENV = 'FOLDERFORGE_CF_API_BASE_URL';
const DEFAULT_BASE_URL = 'https://api.cloudflare.com/client/v4';
const MANAGED_DNS_COMMENT = 'Managed by FolderForge Mission Control';

function parseDiscoveredZones(
  rawZones: unknown,
  options: { accountIdHint?: string; requireAccountObject: boolean },
): CloudflareDiscoveredZone[] {
  if (!Array.isArray(rawZones)) return [];
  const hint = options.accountIdHint?.trim() ?? '';
  const zones: CloudflareDiscoveredZone[] = [];
  for (const entry of rawZones) {
    if (!entry || typeof entry !== 'object') continue;
    const z = entry as Record<string, unknown>;
    const rawId = z['id'];
    const rawName = z['name'];
    if (typeof rawId !== 'string' || rawId.length === 0) continue;
    if (typeof rawName !== 'string' || rawName.length === 0) continue;

    const rawAccount =
      z['account'] && typeof z['account'] === 'object'
        ? (z['account'] as Record<string, unknown>)
        : undefined;
    const rawAccountId = rawAccount?.['id'];
    if (options.requireAccountObject) {
      if (typeof rawAccountId !== 'string' || rawAccountId.length === 0) continue;
    }

    const accountId =
      typeof rawAccountId === 'string' && rawAccountId.length > 0
        ? rawAccountId
        : hint;
    if (!accountId) continue;

    const domain = rawName.trim().toLowerCase();
    if (!domain) continue;

    const rawAccountName = rawAccount?.['name'];
    const accountName =
      typeof rawAccountName === 'string' && rawAccountName.trim().length > 0
        ? rawAccountName.trim()
        : undefined;
    const rawStatus = z['status'];
    const status =
      typeof rawStatus === 'string' && rawStatus.trim().length > 0
        ? rawStatus.trim()
        : undefined;

    zones.push({
      zoneId: rawId,
      domain,
      accountId,
      ...(accountName !== undefined ? { accountName } : {}),
      ...(status !== undefined ? { status } : {}),
    });
  }
  return zones;
}

function isExplicitInvalidToken401(err: unknown): boolean {
  if (!(err instanceof CloudflareApiError) || err.status !== 401) return false;
  const combined = `${err.message} ${JSON.stringify(err.errors ?? '')}`;
  return /invalid.*token|authentication error|expired|revoked/i.test(combined);
}

export function makeCloudflareClient(
  apiToken: string,
  options: CloudflareClientOptions = {},
): CloudflareApiClient {
  const baseUrl = (
    options.baseUrl ??
    process.env[CLOUDFLARE_API_BASE_URL_ENV] ??
    DEFAULT_BASE_URL
  ).replace(/\/+$/, '');
  const fetchImpl = options.fetchImpl ?? fetch;

  async function call(
    method: string,
    path: string,
    body?: unknown,
    deletion?: { id: string; accountId?: string },
  ): Promise<any> {
    const response = await fetchImpl(`${baseUrl}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${apiToken}`,
        'content-type': 'application/json',
      },
      body: body === undefined ? null : JSON.stringify(body),
    });
    const json: any = await response.json().catch(() => null);
    if (!response.ok || json?.success === false) {
      const first = Array.isArray(json?.errors) ? json.errors[0] : undefined;
      const message =
        (first && typeof first.message === 'string' && first.message) ||
        `Cloudflare API ${method} ${path} failed with HTTP ${response.status}.`;
      throw new CloudflareApiError(message, response.status, json?.errors);
    }
    if (
      deletion &&
      (json?.success !== true ||
        json?.result?.id !== deletion.id ||
        (deletion.accountId !== undefined &&
          json.result.account_tag !== undefined &&
          json.result.account_tag !== deletion.accountId))
    ) {
      throw new CloudflareApiError(
        'Cloudflare did not acknowledge deletion of the expected resource.',
        response.status,
        undefined,
      );
    }
    return json?.result;
  }

  async function verifyInternal(accountIdHint?: string): Promise<{
    verify: CloudflareTokenVerifyResult;
    prefetchedZones?: CloudflareDiscoveredZone[];
  }> {
    const hint = typeof accountIdHint === 'string' ? accountIdHint.trim() : '';
    try {
      const res = await call('GET', '/user/tokens/verify');
      const status = typeof res?.status === 'string' && res.status ? res.status : undefined;
      return {
        verify: {
          tokenType: 'user',
          ...(status !== undefined ? { status } : {}),
        },
      };
    } catch (userVerifyErr) {
      let hintVerifyErr: unknown;
      if (hint.length > 0) {
        try {
          const accRes = await call(
            'GET',
            `/accounts/${encodeURIComponent(hint)}/tokens/verify`,
          );
          const status =
            typeof accRes?.status === 'string' && accRes.status ? accRes.status : undefined;
          return {
            verify: {
              tokenType: 'account',
              ...(status !== undefined ? { status } : {}),
            },
          };
        } catch (err) {
          hintVerifyErr = err;
        }
      }

      let rawZones: unknown;
      try {
        rawZones = await call('GET', '/zones?status=active&per_page=50');
      } catch {
        throw userVerifyErr;
      }

      const strictZones = parseDiscoveredZones(rawZones, {
        requireAccountObject: true,
      });
      const firstZone = strictZones[0];
      if (!firstZone) {
        throw userVerifyErr;
      }

      if (hint.length > 0 && firstZone.accountId === hint && hintVerifyErr !== undefined) {
        if (isExplicitInvalidToken401(hintVerifyErr)) {
          throw hintVerifyErr;
        }
        return {
          verify: { tokenType: 'zones-verified', status: 'active' },
          prefetchedZones: strictZones,
        };
      }

      try {
        const accRes = await call(
          'GET',
          `/accounts/${encodeURIComponent(firstZone.accountId)}/tokens/verify`,
        );
        const status =
          typeof accRes?.status === 'string' && accRes.status ? accRes.status : undefined;
        return {
          verify: {
            tokenType: 'account',
            ...(status !== undefined ? { status } : {}),
          },
          prefetchedZones: strictZones,
        };
      } catch (accErr) {
        if (isExplicitInvalidToken401(accErr)) {
          throw accErr;
        }
        return {
          verify: { tokenType: 'zones-verified', status: 'active' },
          prefetchedZones: strictZones,
        };
      }
    }
  }

  return {
    async verifyToken(accountIdHint?: string): Promise<CloudflareTokenVerifyResult> {
      const outcome = await verifyInternal(accountIdHint);
      return outcome.verify;
    },

    async discoverZones(accountIdHint?: string): Promise<CloudflareDiscoveryResult> {
      const outcome = await verifyInternal(accountIdHint);
      let zones: CloudflareDiscoveredZone[];
      if (outcome.prefetchedZones !== undefined) {
        zones = outcome.prefetchedZones;
      } else {
        const rawZones = await call('GET', '/zones?status=active&per_page=50');
        zones = parseDiscoveredZones(rawZones, {
          ...(accountIdHint !== undefined ? { accountIdHint } : {}),
          requireAccountObject: false,
        });
      }
      return {
        tokenType: outcome.verify.tokenType,
        ...(outcome.verify.status !== undefined ? { tokenStatus: outcome.verify.status } : {}),
        zones,
      };
    },

    async resolveZoneId(domain: string): Promise<string> {
      const zones = await call(
        'GET',
        `/zones?name=${encodeURIComponent(domain)}&status=active`,
      );
      const zone = Array.isArray(zones) ? zones[0] : undefined;
      if (!zone?.id) {
        throw new CloudflareApiError(
          `No active Cloudflare zone found for "${domain}" on this account.`,
          404,
          undefined,
        );
      }
      return zone.id as string;
    },

    async createTunnel(accountId, name, secretB64) {
      const result = await call(
        'POST',
        `/accounts/${encodeURIComponent(accountId)}/cfd_tunnel`,
        {
          name,
          tunnel_secret: secretB64,
          config_src: 'cloudflare',
        },
      );
      if (!result?.id || !result?.token) {
        throw new CloudflareApiError(
          'Cloudflare did not return a tunnel id + token.',
          502,
          result,
        );
      }
      return { id: result.id as string, token: result.token as string };
    },

    async putTunnelIngress(accountId, tunnelId, hostname, service) {
      await call(
        'PUT',
        `/accounts/${encodeURIComponent(accountId)}/cfd_tunnel/${encodeURIComponent(tunnelId)}/configurations`,
        {
          config: {
            ingress: [{ hostname, service }, { service: 'http_status:404' }],
          },
        },
      );
    },

    async createDnsRecord(zoneId, hostname, tunnelId) {
      const targetContent = `${tunnelId}.cfargotunnel.com`;
      const encodedZoneId = encodeURIComponent(zoneId);
      try {
        const result = await call('POST', `/zones/${encodedZoneId}/dns_records`, {
          type: 'CNAME',
          name: hostname,
          content: targetContent,
          proxied: true,
          comment: MANAGED_DNS_COMMENT,
        });
        if (!result?.id) {
          throw new CloudflareApiError(
            'Cloudflare did not return a DNS record id.',
            502,
            result,
          );
        }
        return { id: String(result.id), upserted: false };
      } catch (err) {
        const shouldCheckExisting =
          err instanceof CloudflareApiError &&
          (err.status === 400 ||
            err.status === 409 ||
            /already exists|identical record|record with that host|81053|81057|81058/i.test(
              `${err.message} ${JSON.stringify(err.errors ?? '')}`,
            ));
        if (!shouldCheckExisting) {
          throw err;
        }

        const existingList = await call(
          'GET',
          `/zones/${encodedZoneId}/dns_records?name=${encodeURIComponent(hostname)}`,
        );
        const records = Array.isArray(existingList) ? existingList : [];
        const normalizedHost = hostname.toLowerCase();
        const matching = records.filter(
          (r: unknown): r is Record<string, unknown> =>
            Boolean(r) &&
            typeof r === 'object' &&
            typeof (r as Record<string, unknown>)['name'] === 'string' &&
            ((r as Record<string, unknown>)['name'] as string).toLowerCase() === normalizedHost,
        );

        const safeCname = matching.find((r) => {
          const recType = String(r['type'] ?? '').toUpperCase();
          const recContent = String(r['content'] ?? '').toLowerCase();
          const recComment = String(r['comment'] ?? '').toLowerCase();
          return (
            recType === 'CNAME' &&
            (recContent.endsWith('.cfargotunnel.com') || recComment.includes('folderforge'))
          );
        });

        const existing = safeCname ?? matching[0];
        if (!existing || typeof existing['id'] !== 'string' || existing['id'].length === 0) {
          throw err;
        }

        if (!safeCname) {
          const existingType = String(existing['type'] ?? 'DNS');
          const existingContent = String(existing['content'] ?? '');
          const rootDomain = hostname.split('.').slice(1).join('.') || hostname;
          throw new CloudflareApiError(
            `Tên miền phụ "${hostname}" đang trỏ tới bản ghi ${existingType} (${existingContent}) không thuộc Cloudflare Tunnel. Hãy chọn tên miền phụ khác (ví dụ mcp.${rootDomain}) để tránh ghi đè dịch vụ khác.`,
            409,
            undefined,
          );
        }

        const existingId = existing['id'];
        const existingContent = String(existing['content'] ?? '');
        if (
          existingContent.toLowerCase() === targetContent.toLowerCase() &&
          existing['proxied'] === true
        ) {
          return { id: existingId, upserted: true };
        }

        const updated = await call(
          'PUT',
          `/zones/${encodedZoneId}/dns_records/${encodeURIComponent(existingId)}`,
          {
            type: 'CNAME',
            name: hostname,
            content: targetContent,
            proxied: true,
            comment: MANAGED_DNS_COMMENT,
          },
        );
        return {
          id: String(updated?.id ?? existingId),
          upserted: true,
        };
      }
    },

    async deleteDnsRecord(zoneId, recordId) {
      await call(
        'DELETE',
        `/zones/${encodeURIComponent(zoneId)}/dns_records/${encodeURIComponent(recordId)}`,
        undefined,
        { id: recordId },
      );
    },

    async deleteTunnel(accountId, tunnelId) {
      await call(
        'DELETE',
        `/accounts/${encodeURIComponent(accountId)}/cfd_tunnel/${encodeURIComponent(tunnelId)}`,
        undefined,
        { id: tunnelId, accountId },
      );
    },
  };
}
