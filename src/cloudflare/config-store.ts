/**
 * Cloudflare account link & Zero Trust connector storage (ADR-0012, Phase 4+).
 *
 * Persisted at <projectRoot>/.folderforge/cloudflare.json and
 * <projectRoot>/.folderforge/cloudflare-connector.json with 0600 permissions.
 * API tokens and connector tokens are secrets: they are never audit-logged,
 * never returned by status reads (only a masked preview), and stay out of any
 * MCP-exposed path by living in the dot-dir alongside control.json.
 */

import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  CLOUDFLARE_CREATE_TOKEN_DEEPLINK,
  type CloudflareDiscoveredZone,
} from './api-client.js';

const PUBLIC_HOSTNAME_RE =
  /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/;

const CONNECTOR_TOKEN_RE = /eyJ[A-Za-z0-9+/=_-]{20,}/;

export interface CloudflareConfig {
  accountId: string;
  accountName?: string;
  zoneId: string;
  domain: string;
  apiToken: string;
  tokenType?: 'user' | 'account' | 'zones-verified';
  zones?: CloudflareDiscoveredZone[];
  linkedAt: string;
}

export interface CloudflareConnectorConfig {
  connectorToken: string;
  hostname?: string;
  tunnelId?: string;
  accountId?: string;
  linkedAt: string;
}

export interface CloudflareConnectorMasked {
  configured: boolean;
  hostname?: string;
  tunnelId?: string;
  accountId?: string;
  tokenPreview?: string;
  linkedAt?: string;
}

export interface CloudflareConfigMasked {
  configured: boolean;
  accountId?: string;
  accountName?: string;
  zoneId?: string;
  domain?: string;
  tokenPreview?: string;
  tokenType?: 'user' | 'account' | 'zones-verified';
  zones?: CloudflareDiscoveredZone[];
  linkedAt?: string;
  createTokenUrl: string;
  connector?: CloudflareConnectorMasked;
}

/**
 * Normalize a user-supplied hostname or pasted URL into a lowercase DNS hostname.
 * Strips protocol, path/query/hash, port, and trailing dots/slashes.
 */
export function normalizePublicHostname(raw: string): string | null {
  if (typeof raw !== 'string') return null;
  let cleaned = raw.trim();
  if (!cleaned) return null;
  cleaned = cleaned.replace(/^https?:\/\//i, '');
  const suffixStart = cleaned.search(/[/?#]/);
  if (suffixStart !== -1) {
    cleaned = cleaned.slice(0, suffixStart);
  }
  if (cleaned.includes('@')) return null;
  cleaned = cleaned.replace(/:\d+$/, '');
  cleaned = cleaned.trim().toLowerCase().replace(/[./]+$/, '');
  if (!cleaned || !PUBLIC_HOSTNAME_RE.test(cleaned)) {
    return null;
  }
  return cleaned;
}

/**
 * Extract a Cloudflare Zero Trust connector token (`eyJ...`) from a raw token
 * or a full pasted CLI command (`cloudflared service install eyJh...`,
 * `sudo cloudflared service install "eyJh..."`, `cloudflared tunnel run --token eyJh...`).
 */
export function extractCloudflareConnectorToken(
  rawInput: string,
): { token: string; accountId?: string; tunnelId?: string } | null {
  if (typeof rawInput !== 'string' || !rawInput.trim()) return null;
  const match = CONNECTOR_TOKEN_RE.exec(rawInput);
  const token = match?.[0];
  if (!token) return null;

  try {
    const normalizedB64 = token.replace(/-/g, '+').replace(/_/g, '/');
    const paddedB64 = normalizedB64.padEnd(
      normalizedB64.length + ((4 - (normalizedB64.length % 4)) % 4),
      '=',
    );
    const decoded = Buffer.from(paddedB64, 'base64').toString('utf8');
    const parsed: unknown = JSON.parse(decoded);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const obj = parsed as Record<string, unknown>;
      const accountId =
        typeof obj['a'] === 'string' && obj['a'].trim().length > 0
          ? obj['a'].trim()
          : undefined;
      const tunnelId =
        typeof obj['t'] === 'string' && obj['t'].trim().length > 0
          ? obj['t'].trim()
          : undefined;
      return {
        token,
        ...(accountId !== undefined ? { accountId } : {}),
        ...(tunnelId !== undefined ? { tunnelId } : {}),
      };
    }
  } catch {
    // Non-JSON or non-{a,t} token fixture is still accepted as a raw connector token.
  }

  return { token };
}

export function cloudflareConfigPath(projectRoot: string): string {
  return join(projectRoot, '.folderforge', 'cloudflare.json');
}

export function cloudflareConnectorConfigPath(projectRoot: string): string {
  return join(projectRoot, '.folderforge', 'cloudflare-connector.json');
}

export function saveCloudflareConfig(projectRoot: string, config: CloudflareConfig): void {
  const dir = join(projectRoot, '.folderforge');
  mkdirSync(dir, { recursive: true });
  const file = cloudflareConfigPath(projectRoot);
  writeFileSync(file, JSON.stringify(config, null, 2), 'utf8');
  chmodSync(file, 0o600);
}

function sanitizeStoredZones(rawZones: unknown): CloudflareDiscoveredZone[] | undefined {
  if (!Array.isArray(rawZones)) return undefined;
  const out: CloudflareDiscoveredZone[] = [];
  for (const item of rawZones) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const zoneId = typeof rec['zoneId'] === 'string' ? rec['zoneId'].trim() : '';
    const domain = typeof rec['domain'] === 'string' ? rec['domain'].trim().toLowerCase() : '';
    const accountId = typeof rec['accountId'] === 'string' ? rec['accountId'].trim() : '';
    if (!zoneId || !domain || !accountId) continue;
    const accountName =
      typeof rec['accountName'] === 'string' && rec['accountName'].trim().length > 0
        ? rec['accountName'].trim()
        : undefined;
    const status =
      typeof rec['status'] === 'string' && rec['status'].trim().length > 0
        ? rec['status'].trim()
        : undefined;
    out.push({
      zoneId,
      domain,
      accountId,
      ...(accountName !== undefined ? { accountName } : {}),
      ...(status !== undefined ? { status } : {}),
    });
  }
  return out;
}

export function loadCloudflareConfig(projectRoot: string): CloudflareConfig | null {
  const file = cloudflareConfigPath(projectRoot);
  if (!existsSync(file)) return null;
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    if (
      typeof raw['accountId'] !== 'string' ||
      typeof raw['zoneId'] !== 'string' ||
      typeof raw['domain'] !== 'string' ||
      typeof raw['apiToken'] !== 'string'
    ) {
      return null;
    }
    const accountName =
      typeof raw['accountName'] === 'string' && raw['accountName'].trim().length > 0
        ? raw['accountName'].trim()
        : undefined;
    const rawTokenType = raw['tokenType'];
    const tokenType =
      rawTokenType === 'user' || rawTokenType === 'account' || rawTokenType === 'zones-verified'
        ? rawTokenType
        : undefined;
    const zones = sanitizeStoredZones(raw['zones']);

    return {
      accountId: raw['accountId'],
      ...(accountName !== undefined ? { accountName } : {}),
      zoneId: raw['zoneId'],
      domain: raw['domain'],
      apiToken: raw['apiToken'],
      ...(tokenType !== undefined ? { tokenType } : {}),
      ...(zones !== undefined ? { zones } : {}),
      linkedAt: typeof raw['linkedAt'] === 'string' ? raw['linkedAt'] : '',
    };
  } catch {
    return null;
  }
}

export function clearCloudflareConfig(projectRoot: string): void {
  rmSync(cloudflareConfigPath(projectRoot), { force: true });
}

export function saveCloudflareConnectorConfig(
  projectRoot: string,
  config: CloudflareConnectorConfig,
): void {
  const dir = join(projectRoot, '.folderforge');
  mkdirSync(dir, { recursive: true });
  const file = cloudflareConnectorConfigPath(projectRoot);
  writeFileSync(file, JSON.stringify(config, null, 2), 'utf8');
  chmodSync(file, 0o600);
}

export function loadCloudflareConnectorConfig(
  projectRoot: string,
): CloudflareConnectorConfig | null {
  const file = cloudflareConnectorConfigPath(projectRoot);
  if (!existsSync(file)) return null;
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    const connectorToken =
      typeof raw['connectorToken'] === 'string' ? raw['connectorToken'].trim() : '';
    if (!connectorToken) return null;
    const hostname =
      typeof raw['hostname'] === 'string' && raw['hostname'].trim().length > 0
        ? raw['hostname'].trim().toLowerCase()
        : undefined;
    const tunnelId =
      typeof raw['tunnelId'] === 'string' && raw['tunnelId'].trim().length > 0
        ? raw['tunnelId'].trim()
        : undefined;
    const accountId =
      typeof raw['accountId'] === 'string' && raw['accountId'].trim().length > 0
        ? raw['accountId'].trim()
        : undefined;

    return {
      connectorToken,
      ...(hostname !== undefined ? { hostname } : {}),
      ...(tunnelId !== undefined ? { tunnelId } : {}),
      ...(accountId !== undefined ? { accountId } : {}),
      linkedAt: typeof raw['linkedAt'] === 'string' ? raw['linkedAt'] : '',
    };
  } catch {
    return null;
  }
}

export function clearCloudflareConnectorConfig(projectRoot: string): void {
  rmSync(cloudflareConnectorConfigPath(projectRoot), { force: true });
}

export function maskedCloudflareConfig(projectRoot: string): CloudflareConfigMasked {
  const config = loadCloudflareConfig(projectRoot);
  const connectorConfig = loadCloudflareConnectorConfig(projectRoot);
  const connector: CloudflareConnectorMasked = connectorConfig
    ? {
        configured: true,
        ...(connectorConfig.hostname !== undefined ? { hostname: connectorConfig.hostname } : {}),
        ...(connectorConfig.tunnelId !== undefined ? { tunnelId: connectorConfig.tunnelId } : {}),
        ...(connectorConfig.accountId !== undefined
          ? { accountId: connectorConfig.accountId }
          : {}),
        tokenPreview: `\u2026${connectorConfig.connectorToken.slice(-4)}`,
        linkedAt: connectorConfig.linkedAt,
      }
    : { configured: false };

  if (!config) {
    return {
      configured: false,
      createTokenUrl: CLOUDFLARE_CREATE_TOKEN_DEEPLINK,
      connector,
    };
  }
  return {
    configured: true,
    accountId: config.accountId,
    ...(config.accountName !== undefined ? { accountName: config.accountName } : {}),
    zoneId: config.zoneId,
    domain: config.domain,
    tokenPreview: `\u2026${config.apiToken.slice(-4)}`,
    ...(config.tokenType !== undefined ? { tokenType: config.tokenType } : {}),
    ...(config.zones !== undefined ? { zones: config.zones } : {}),
    linkedAt: config.linkedAt,
    createTokenUrl: CLOUDFLARE_CREATE_TOKEN_DEEPLINK,
    connector,
  };
}
