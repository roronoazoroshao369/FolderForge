/* Shared data shapes mirroring the governed dashboard API. */

export type FleetAuthMode = 'none' | 'token' | 'api-key' | 'oauth';

export interface FleetOAuthConfig {
  resource: string;
  issuer: string;
  scopes: string[];
  readScope: string;
  writeScope: string;
  clientRegistration?: 'cimd' | 'dcr' | 'predefined';
}

export interface FleetInstance {
  id: string;
  name: string;
  projectPath: string;
  port: number;
  toolsPreset: string;
  policyMode: string;
  /** Terminal profile for this MCP instance; trusted-host requires host-owned opt-in. */
  terminalExecution?: 'sandbox-required' | 'trusted-host';
  /** @deprecated Legacy compatibility field; danger mode itself bypasses approvals. */
  allowCriticalInDanger?: boolean;
  authMode: FleetAuthMode;
  allowPublicNoAuth?: boolean;
  oauth?: FleetOAuthConfig;
  openAiTunnel?: {
    tunnelId: string;
    apiKeyEnv: string;
    oauth: boolean;
    state: string;
    lastError?: string;
  };
  state: string;
  autoRestart?: boolean;
  lastError?: string;
  /** Live child pid while running (never persisted across restarts). */
  pid?: number;
  /** Per-start lease identity (fencing) while running. */
  leaseId?: string;
  sessionId?: string;
  /** Server-verified recovery for the current runtime generation. */
  runtimeRecovered?: true;
}

export type TunnelProviderId =
  | 'auto'
  | 'cloudflare'
  | 'localhost-run'
  | 'pinggy'
  | 'serveo'
  | 'localtunnel'
  | 'bore'
  | 'tailscale'
  | 'ngrok';

export interface TunnelProviderStatus {
  id: TunnelProviderId;
  label: string;
  badge: string;
  freeTierSummary: string;
  requiresAccount: boolean;
  protocol: 'https' | 'http';
  availability: 'ready' | 'auto-install' | 'needs-cli';
  binaryPath?: string;
  detail: string;
}

export interface TunnelRecord {
  id: string;
  kind?: 'quick' | 'named';
  provider?: TunnelProviderId;
  targetPort: number;
  targetUrl: string;
  publicUrl?: string;
  hostname?: string;
  cfTunnelId?: string;
  dnsRecordId?: string;
  authSource?: 'api-token' | 'connector-token';
  dnsUpserted?: boolean;
  autoReconnect?: boolean;
  reachabilityWarning?: string;
  providerCleanup?: 'pending' | 'acknowledged';
  state: string;
  lastError?: string;
}

/** Response shape of GET /openai-tunnel/status (no secret values, env-var NAME only). */
export interface OpenAiTunnelStatus {
  configured: boolean;
  tunnelId?: string;
  apiKeyEnv?: string;
  linkedAt?: string;
  running?: boolean;
  supervisorPid?: number;
  apiKeyPresent?: boolean;
  /** True when the operator pasted the key itself (stored 0600). */
  apiKeyStored?: boolean;
  /** Last-4 preview of a stored key, e.g. "…cret". */
  keyPreview?: string;
}

export interface CloudflareDiscoveredZone {
  zoneId: string;
  domain: string;
  accountId: string;
  accountName?: string;
  status?: string;
}

export interface CloudflareConnectorStatus {
  configured: boolean;
  hostname?: string;
  tunnelId?: string;
  accountId?: string;
  tokenPreview?: string;
  linkedAt?: string;
}

/** Response shape of GET /cloudflare/status (token is never returned). */
export interface CloudflareStatus {
  configured: boolean;
  accountId?: string;
  accountName?: string;
  zoneId?: string;
  domain?: string;
  tokenPreview?: string;
  tokenType?: 'user' | 'account' | 'zones-verified';
  zones?: CloudflareDiscoveredZone[];
  linkedAt?: string;
  connector?: CloudflareConnectorStatus;
  createTokenUrl?: string;
}

export interface WorkspaceRecord {
  projectRoot?: string;
  path?: string;
  root?: string;
  current?: boolean;
  active?: boolean;
  isCurrent?: boolean;
}

export interface PluginRecord {
  id: string;
  version?: string;
  enabled?: boolean;
}

export interface MarketplaceEntry {
  id?: string;
  name?: string;
  publisher?: string;
  version?: string;
}

export interface ApprovalRecord {
  id: string;
  tool?: string;
  toolName?: string;
  risk?: string;
  status?: string;
  state?: string;
  summary?: string;
  reason?: string;
  requesterId?: string;
  args?: Record<string, unknown>;
  createdAt?: number;
  expiresAt?: number;
  scope?: 'once' | 'session';
  quickDecisionPath?: string;
}

export interface AuditRecord {
  id?: string;
  ts?: string;
  timestamp?: string;
  time?: string;
  type?: string;
  tool?: string;
  durationMs?: number;
  summary?: string;
  status?: string;
  risk?: string;
  args?: unknown;
  detail?: unknown;
}

export interface ToolRecord {
  name: string;
  group: string;
  risk: string;
  mutates: boolean;
  title?: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
}

export interface ToolsCatalog {
  tools?: ToolRecord[];
  presets?: Record<string, { groups: string[]; toolCount: number; note?: string }>;
}

export interface ActiveMcpClientSessionView {
  id: string;
  instanceId: string;
  authMode: string;
  clientName?: string;
  clientVersion?: string;
  connectedAt: string;
  lastUsedAt: string;
  activeRequests: number;
  totalRequests: number;
}

export interface McpConcurrencySnapshot {
  unlimitedSessions: boolean;
  unlimitedTools: boolean;
  maxBodyBytes: number;
  activeTransports: number;
  activeSessions: number;
  inFlightRequests: number;
  totalSessionsCreated: number;
  totalRequestsServed: number;
  sessions: ActiveMcpClientSessionView[];
}

export interface StatusSnapshot {
  policy?: { mode?: string };
  workspace?: { projectRoot?: string; allowedDirectories?: string[]; browsePoint?: string };
  server?: { name?: string; transport?: string; version?: string };
  tools?: { active?: number; total?: number };
  mcpRuntime?: McpConcurrencySnapshot;
  pendingApprovals?: number;
}

/** Response shape of POST /fs/browse. */
export interface BrowseResult {
  path: string;
  parent: string;
  canGoUp: boolean;
  home: string;
  osRoot?: string;
  osRoots?: string[];
  defaultFleetPath?: string;
  root: string;
  allowedRoots?: string[];
  directories: Array<{ name: string; path: string }>;
  total: number;
  offset: number;
  count: number;
  nextOffset: number | null;
  truncated: boolean;
}

export type CapabilityStatus = 'available' | 'missing' | 'degraded';

export type CapabilityCategory =
  | 'browser'
  | 'creative'
  | 'media'
  | 'office'
  | 'sandbox'
  | 'display'
  | 'compute';

export interface HostCapabilityEntry {
  id:
    | 'playwright'
    | 'chromium'
    | 'godot'
    | 'unity'
    | 'unreal'
    | 'blender'
    | 'blockbench'
    | 'aseprite'
    | 'krita'
    | 'tiled'
    | 'openscad'
    | 'gimp'
    | 'inkscape'
    | 'ffmpeg'
    | 'fluidsynth'
    | 'rhubarb'
    | 'comfyui'
    | 'libreoffice'
    | 'docker'
    | 'podman'
    | 'display'
    | 'xvfb'
    | 'gpu';
  label: string;
  category: CapabilityCategory;
  status: CapabilityStatus;
  available: boolean;
  version?: string;
  path?: string;
  detail?: string;
}

export interface CapabilityManifest {
  schemaVersion: 1;
  detectedAt: string;
  platform: string;
  arch: string;
  nodeVersion: string;
  summary: {
    total: number;
    available: number;
    degraded: number;
    missing: number;
    sensesReady: string[];
  };
  capabilities: HostCapabilityEntry[];
}
