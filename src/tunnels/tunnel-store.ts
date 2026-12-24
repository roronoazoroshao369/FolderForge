import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { TunnelProviderId } from './tunnel-providers.js';

export interface PersistedTunnelEntry {
  id: string;
  kind: 'named';
  provider: TunnelProviderId;
  authSource: 'api-token' | 'connector-token';
  targetPort: number;
  targetUrl: string;
  hostname?: string;
  publicUrl?: string;
  zoneId?: string;
  cfTunnelId?: string;
  dnsRecordId?: string;
  dnsUpserted?: boolean;
  providerCleanup?: 'pending' | 'acknowledged';
  autoReconnect?: boolean;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

interface PersistedTunnelStoreFile {
  schemaVersion: 1;
  updatedAt: string;
  tunnels: PersistedTunnelEntry[];
}

export function tunnelStorePath(projectRoot: string): string {
  return join(projectRoot, '.folderforge', 'tunnels.json');
}

export function loadPersistedTunnels(projectRoot: string): PersistedTunnelEntry[] {
  const filePath = tunnelStorePath(projectRoot);
  if (!existsSync(filePath)) return [];
  try {
    const raw = JSON.parse(readFileSync(filePath, 'utf8')) as Partial<PersistedTunnelStoreFile>;
    if (!Array.isArray(raw.tunnels)) return [];
    const entries: PersistedTunnelEntry[] = [];
    for (const item of raw.tunnels) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as unknown as Record<string, unknown>;
      const id = typeof rec['id'] === 'string' ? rec['id'].trim() : '';
      const targetPort = typeof rec['targetPort'] === 'number' ? rec['targetPort'] : NaN;
      if (!id || !Number.isInteger(targetPort) || targetPort < 1024 || targetPort > 65535) continue;
      if (rec['providerCleanup'] === 'acknowledged') continue;
      const authSource = rec['authSource'] === 'connector-token' ? 'connector-token' : 'api-token';
      const hostname = typeof rec['hostname'] === 'string' && rec['hostname'].trim() ? rec['hostname'].trim() : undefined;
      const publicUrl = typeof rec['publicUrl'] === 'string' && rec['publicUrl'].trim()
        ? rec['publicUrl'].trim()
        : (hostname ? `https://${hostname}` : undefined);
      entries.push({
        id,
        kind: 'named',
        provider: 'cloudflare',
        authSource,
        targetPort,
        targetUrl: `http://127.0.0.1:${targetPort}`,
        ...(hostname !== undefined ? { hostname } : {}),
        ...(publicUrl !== undefined ? { publicUrl } : {}),
        ...(typeof rec['zoneId'] === 'string' && rec['zoneId'].trim() ? { zoneId: rec['zoneId'].trim() } : {}),
        ...(typeof rec['cfTunnelId'] === 'string' && rec['cfTunnelId'].trim() ? { cfTunnelId: rec['cfTunnelId'].trim() } : {}),
        ...(typeof rec['dnsRecordId'] === 'string' && rec['dnsRecordId'].trim() ? { dnsRecordId: rec['dnsRecordId'].trim() } : {}),
        ...(rec['dnsUpserted'] === true ? { dnsUpserted: true } : {}),
        ...(rec['providerCleanup'] === 'pending' ? { providerCleanup: 'pending' } : {}),
        ...(typeof rec['autoReconnect'] === 'boolean' ? { autoReconnect: rec['autoReconnect'] } : {}),
        createdBy: typeof rec['createdBy'] === 'string' && rec['createdBy'].trim() ? rec['createdBy'].trim() : 'owner',
        createdAt: typeof rec['createdAt'] === 'string' ? rec['createdAt'] : new Date().toISOString(),
        updatedAt: typeof rec['updatedAt'] === 'string' ? rec['updatedAt'] : new Date().toISOString(),
      });
    }
    return entries;
  } catch {
    return [];
  }
}

export function savePersistedTunnels(projectRoot: string, entries: readonly PersistedTunnelEntry[]): void {
  const dir = join(projectRoot, '.folderforge');
  mkdirSync(dir, { recursive: true });
  const filePath = tunnelStorePath(projectRoot);
  const tmpPath = `${filePath}.${process.pid}.tmp`;
  const payload: PersistedTunnelStoreFile = {
    schemaVersion: 1,
    updatedAt: new Date().toISOString(),
    tunnels: entries.filter((e) => e.providerCleanup !== 'acknowledged'),
  };
  writeFileSync(tmpPath, JSON.stringify(payload, null, 2) + '\n', {
    encoding: 'utf8',
    mode: 0o600,
  });
  try {
    chmodSync(tmpPath, 0o600);
  } catch {
    // Windows ACLs inherit profile permissions
  }
  renameSync(tmpPath, filePath);
}
