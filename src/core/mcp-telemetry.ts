export interface ActiveMcpClientSessionView {
  id: string;
  instanceId: string;
  authMode: string;
  clientName?: string | undefined;
  clientVersion?: string | undefined;
  connectedAt: string;
  lastUsedAt: string;
  activeRequests: number;
  totalRequests: number;
}

export interface HttpMcpTransportTelemetry {
  instanceId: string;
  maxBodyBytes: number;
  activeSessions: number;
  inFlightRequests: number;
  sessionsCreated: number;
  requestsServed: number;
  sessions: ActiveMcpClientSessionView[];
}

export interface HttpMcpSessionController {
  closeSession: (sessionId: string, reason: string) => Promise<boolean>;
  closeAllSessions: (reason: string) => Promise<number>;
}

export interface McpConcurrencySnapshot {
  unlimitedSessions: true;
  unlimitedTools: true;
  maxBodyBytes: number;
  activeTransports: number;
  activeSessions: number;
  inFlightRequests: number;
  totalSessionsCreated: number;
  totalRequestsServed: number;
  sessions: ActiveMcpClientSessionView[];
}

interface RegisteredTelemetryEntry {
  provider: () => HttpMcpTransportTelemetry;
  controller?: HttpMcpSessionController | undefined;
}

const DEFAULT_MAX_BODY_BYTES = 16 * 1024 * 1024;
const providers = new Map<string, RegisteredTelemetryEntry>();
let historicalSessionsCreated = 0;
let historicalRequestsServed = 0;

export function resolveMaxMcpBodyBytes(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.FOLDERFORGE_MAX_MCP_BODY_BYTES;
  if (raw !== undefined && raw.trim().length > 0) {
    const parsed = Number(raw);
    if (Number.isSafeInteger(parsed) && parsed >= 65_536 && parsed <= 256 * 1024 * 1024) {
      return parsed;
    }
  }
  return DEFAULT_MAX_BODY_BYTES;
}

export function registerHttpMcpTelemetryProvider(
  instanceId: string,
  provider: () => HttpMcpTransportTelemetry,
  controller?: HttpMcpSessionController,
): () => void {
  const entry: RegisteredTelemetryEntry = {
    provider,
    ...(controller !== undefined ? { controller } : {}),
  };
  providers.set(instanceId, entry);
  let unregistered = false;
  return () => {
    if (unregistered) return;
    unregistered = true;
    const current = providers.get(instanceId);
    if (current === entry) {
      try {
        const finalSnap = entry.provider();
        historicalSessionsCreated += finalSnap.sessionsCreated;
        historicalRequestsServed += finalSnap.requestsServed;
      } catch {
        /* ignore shutdown snapshot errors */
      }
      providers.delete(instanceId);
    }
  };
}

export async function disconnectHttpMcpSession(
  sessionId: string,
  reason = 'operator_disconnect',
): Promise<boolean> {
  const target = sessionId.trim();
  if (!target) return false;
  for (const entry of providers.values()) {
    if (!entry.controller) continue;
    try {
      const closed = await entry.controller.closeSession(target, reason);
      if (closed) return true;
    } catch {
      /* continue across transports */
    }
  }
  return false;
}

export async function disconnectAllHttpMcpSessions(
  reason = 'operator_panic_stop',
): Promise<number> {
  let closedTotal = 0;
  for (const entry of providers.values()) {
    if (!entry.controller) continue;
    try {
      closedTotal += await entry.controller.closeAllSessions(reason);
    } catch {
      /* continue across transports */
    }
  }
  return closedTotal;
}

export function getActiveHttpMcpSnapshot(): McpConcurrencySnapshot {
  let activeSessions = 0;
  let inFlightRequests = 0;
  let liveSessionsCreated = 0;
  let liveRequestsServed = 0;
  let maxBodyBytes = resolveMaxMcpBodyBytes();
  const allSessions: ActiveMcpClientSessionView[] = [];

  for (const entry of providers.values()) {
    const snap = entry.provider();
    activeSessions += snap.activeSessions;
    inFlightRequests += snap.inFlightRequests;
    liveSessionsCreated += snap.sessionsCreated;
    liveRequestsServed += snap.requestsServed;
    if (snap.maxBodyBytes > maxBodyBytes) {
      maxBodyBytes = snap.maxBodyBytes;
    }
    allSessions.push(...snap.sessions);
  }

  allSessions.sort((a, b) => b.lastUsedAt.localeCompare(a.lastUsedAt));

  return {
    unlimitedSessions: true,
    unlimitedTools: true,
    maxBodyBytes,
    activeTransports: providers.size,
    activeSessions,
    inFlightRequests,
    totalSessionsCreated: historicalSessionsCreated + liveSessionsCreated,
    totalRequestsServed: historicalRequestsServed + liveRequestsServed,
    sessions: allSessions.slice(0, 50),
  };
}
