/**
 * Per-folder MCP fleet provisioner (ADR-0012).
 *
 * Manages a bounded fleet of FolderForge MCP instances, one per project folder.
 * Instances and OpenAI tunnel supervisors are spawned through the existing
 * ProcessManager (injected here), so Mission Control containment and write-freeze
 * keep working unchanged.
 *
 * Lifecycle discipline (reconnect recovery, inspired by webcodex Runner leases):
 * every start mints a fresh `leaseId`, so exit callbacks from a previous start
 * generation can never touch the current record. `load()` reconciles persisted
 * pids against reality after a plane restart — dead pids are cleared, live pids
 * are fingerprinted via their command line: our orphans keep their pid so the
 * next start (or `shutdownAll`) can reap them, foreign processes are never
 * killed and produce an actionable error instead of EADDRINUSE.
 *
 * Secret discipline: static credentials are returned exactly once at creation,
 * rotation, or auth-mode change. Fleet state stores only SHA-256 fingerprints;
 * plaintext lives solely in the per-instance config file (mode 0600). OpenAI
 * control-plane API keys are referenced by environment-variable name; an
 * operator-pasted key may also be stored on the tunnel record (fleet state is
 * written 0600) and is injected into the supervised child's environment —
 * never into its command line.
 */

import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:net';
import {
  closeSync,
  fchmodSync,
  openSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, resolve } from 'node:path';
import { defaultFleetNameForPath } from '../core/os-root.js';
import { canonicalCandidatePath, canonicalExistingPath, samePath } from '../core/path-identity.js';
import { FleetProfileTransaction } from './fleet-profile-transaction.js';
import { FleetRuntimeProof, linuxFleetRuntimeEpoch, type FleetRuntimeEpoch } from './fleet-runtime-proof.js';
import { reconcilePassiveFleetInventory } from './fleet-passive-reconcile.js';
import { FleetIpcAuthority, FLEET_MANAGED_IPC_FLAG, type FleetAuthorizeManaged } from './fleet-ipc.js';
import type { ChildProcess } from 'node:child_process';
import type { ManagedWorkspaceLaunch } from '../workspace/workspace-context.js';
import type { TrustedHostConsentService, WorkspaceGrantContext } from '../operator/trusted-host-consent.js';
import type { FleetProfileTuple } from '../operator/trusted-host-scope.js';
import { fileURLToPath } from 'node:url';
import { processCommandLine, terminatePidTree } from '../core/process-tree.js';
import { redactSensitiveText } from '../chatgpt/lifecycle.js';
import { SecretPolicy } from '../policy/secret-policy.js';
import { assertOpenAiRuntimeKey, normalizeOpenAiRuntimeFileKey } from '../core/openai-runtime-key.js';
import { logger } from '../core/logger.js';

const RESTART_STOP_UNVERIFIED = 'FLEET_PROFILE_STOP_UNVERIFIED_AFTER_RESTART';
const TUNNEL_STOP_UNVERIFIED = 'OPENAI_TUNNEL_STOP_UNVERIFIED';
const TUNNEL_CHILD_EXIT_UNVERIFIED = 'OpenAI tunnel child exit could not be verified.';
const TUNNEL_CHILD_EXIT_RETAINED = 'OpenAI tunnel supervisor exited unexpectedly: ' + TUNNEL_CHILD_EXIT_UNVERIFIED;
function reportsUnverifiedTunnelChildExit(output: string): boolean {
  return output.slice(-65_536).split('\n').some(line => line.trim() === '✗ ' + TUNNEL_CHILD_EXIT_UNVERIFIED);
}

export type FleetInstanceState = 'stopped' | 'starting' | 'running' | 'stopping' | 'failed';
export type FleetAuthMode = 'none' | 'token' | 'api-key' | 'oauth';
export type FleetTerminalExecution = 'sandbox-required' | 'trusted-host';

export interface FleetOAuthConfig {
  resource: string;
  issuer: string;
  scopes: string[];
  readScope: string;
  writeScope: string;
  clientRegistration?: 'cimd' | 'dcr' | 'predefined';
  jwksUri?: string;
  trustedJwksHosts?: string[];
  algorithms?: string[];
  resourceDocumentation?: string;
}

export interface FleetOpenAiTunnel {
  tunnelId: string;
  apiKeyEnv: string;
  /**
   * Operator-pasted key value (fleet.json is written 0600 and matches the
   * default denied globs). Never surfaced by the dashboard API; an exported
   * environment variable always wins over this stored copy.
   */
  apiKey?: string;
  /**
   * Per-instance 0600 key-file PATH handed to the supervisor via
   * --api-key-file when a stored key exists and the env var is absent.
   * Holds a path only, never the key; stripped from public API copies.
   */
  apiKeyFile?: string;
  oauth: boolean;
  state: FleetInstanceState;
  sessionId?: string;
  pid?: number;
  /** Per-start lease identity (fencing): regenerated on every supervisor start. */
  leaseId?: string;
  updatedAt: string;
  lastError?: string;
}

export interface FleetInstance {
  id: string;
  name: string;
  projectPath: string;
  port: number;
  toolsPreset: string;
  policyMode: string;
  /** Per-instance operator setting; trusted-host requires a host-owned opt-in. */
  terminalExecution?: FleetTerminalExecution;
  /**
   * @deprecated Legacy Fleet state accepted for compatibility. It is ignored
   * and stripped on load/persist; danger mode itself bypasses approvals.
   */
  allowCriticalInDanger?: boolean | undefined;
  /** Operator-facing auth mode. `api-key` maps to core static-token auth + apiKeys. */
  authMode: FleetAuthMode;
  /** Explicit operator opt-in allowing authMode=none with trusted-host execution & public tunnel exposure. */
  allowPublicNoAuth?: boolean;
  /** Non-secret OAuth resource-server configuration. */
  oauth?: FleetOAuthConfig;
  /** SHA-256 of a static token/API key. Raw values are never stored in fleet.json. */
  tokenSha256?: string;
  /** Optional OpenAI Secure MCP Tunnel supervisor state/settings. */
  openAiTunnel?: FleetOpenAiTunnel;
  /** Restart automatically after an unexpected normal-instance exit (rate-limited). */
  autoRestart?: boolean;
  state: FleetInstanceState;
  sessionId?: string;
  pid?: number;
  /** Per-start lease identity (fencing): regenerated on every start. */
  leaseId?: string;
  createdAt: string;
  createdBy: string;
  updatedAt: string;
  lastError?: string;
  /** Reattached workspaces always require an exact owner grant, not legacy startup opt-in. */
  workspaceReattached?: true;
  /** Derived owner-visible status, never accepted as durable evidence. */
  runtimeRecovered?: true;
}

export interface FleetSpawnResult {
  sessionId: string;
  pid: number | undefined;
}

export type FleetSpawner = (
  command: string,
  cwd: string,
  /** Optional per-child env overlay (e.g. a pasted tunnel key); merged over process.env. */
  env?: Record<string, string>,
) => FleetSpawnResult;
/** Controller-owned direct executor launch. The private channel is never public metadata. */
export type FleetManagedSpawner = (
  executable: string, args: string[], cwd: string, displayCommand: string, env?: Record<string, string>,
) => FleetSpawnResult & { channel: ChildProcess };
export type FleetSessionStopper = (sessionId: string) => unknown;
export type FleetLogReader = (sessionId: string) => string;
/** Probe an instance endpoint; resolves true when it answers. */
export type FleetHealthProbe = (port: number) => Promise<boolean>;
/** Check whether a pid refers to a live process. */
export type FleetPidAlive = (pid: number) => boolean;
/** Subscribe to a managed session's exit; returns an unsubscribe function. */
export type FleetExitSubscribe = (sessionId: string, listener: () => void) => () => void;

export interface FleetHealth {
  id: string;
  state: FleetInstanceState;
  pidAlive: boolean;
  endpointOk: boolean;
  healthy: boolean;
}

export interface FleetManagerOptions {
  /** A managed executor is not a controller, even in its parent's own root. */
  disabled?: boolean;
  spawn?: FleetSpawner;
  spawnManaged?: FleetManagedSpawner;
  /** Runtime enables the private static trusted-host executor authority path. */
  requireManagedAuthority?: boolean;
  authorizeManaged?: FleetAuthorizeManaged;
  stopSession?: FleetSessionStopper;
  readSession?: FleetLogReader;
  peekTunnelSession?: FleetLogReader;
  probe?: FleetHealthProbe;
  isAlive?: FleetPidAlive;
  /** Trusted constructor dependency for host evidence; never a request or environment option. */
  runtimeEpoch?: () => FleetRuntimeEpoch | undefined;
  /** Runtime must attest effective control-state exclusions; absence refuses recovery. */
  runtimeProofProtected?: (id: string) => boolean;
  onExit?: FleetExitSubscribe;
  /** Entrypoint of the built runtime; defaults to <dist>/main.js. */
  mainJs?: string;
  portRange?: { start: number; end: number };
  /** Minimum delay between automatic restarts of the same instance. */
  autoRestartCooldownMs?: number;
  /** Read a pid's command line for orphan fingerprinting (undefined = unverifiable). */
  cmdlineOf?: (pid: number) => string | undefined;
  /** Kill a whole process tree by pid. Only ever called for fingerprint-verified orphans. */
  killPidTree?: (pid: number, force?: boolean) => void;
  /** Bounded wait for an orphan to die after SIGTERM (and again after SIGKILL). */
  reapGraceMs?: number;
  now?: () => number;
  /** Host-owned permit, set only by the control-plane startup configuration. */
  allowTrustedHostExecution?: boolean;
  /** Reload the scoped operator grant at start, including after parent restart. */
  resolveTrustedHostConsent?: () => TrustedHostConsentService | null;
}

export const FLEET_TOOLS_PRESETS = [
  'vibe',
  'vibe-lite',
  'readonly',
  'full',
  'unrestricted',
  'godot',
  'adaptive',
  'game-3d',
  'game-2d-pixel',
  'unity-pro',
  'audio-vfx',
] as const;
export const FLEET_POLICY_MODES = ['readonly', 'safe', 'dev', 'danger'] as const;
export const FLEET_AUTH_MODES = ['none', 'token', 'api-key', 'oauth'] as const;

const DEFAULT_PORT_START = 7410;
const OPENAI_TUNNEL_ID_RE = /^tunnel_[0-9a-f]{32}$/;
const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const EADDRINUSE_RE = /EADDRINUSE|address already in use/i;

function truncateCmdline(value: string): string {
  return value.length > 120 ? `${value.slice(0, 117)}...` : value;
}

/** States persisted mid-flight normalize to a settled state after a plane restart. */
function normalizeRestartState(state: FleetInstanceState): FleetInstanceState {
  if (state === 'running' || state === 'starting') return 'failed';
  if (state === 'stopping') return 'stopped';
  return state;
}

/** A supervisor's recorded STOPPING state or refusal marker is not termination proof. */
function tunnelStopUnverified(tunnel: FleetOpenAiTunnel | undefined): boolean {
  return tunnel?.state === 'stopping' ||
    tunnel?.lastError === TUNNEL_STOP_UNVERIFIED || tunnel?.lastError === TUNNEL_CHILD_EXIT_RETAINED;
}

function tunnelMayBeExecuting(tunnel: FleetOpenAiTunnel | undefined): boolean {
  return tunnel !== undefined && (
    tunnel.state === 'running' || tunnel.state === 'starting' ||
    tunnelStopUnverified(tunnel) || tunnel.pid !== undefined || tunnel.sessionId !== undefined
  );
}

function normalStopUnverified(record: FleetInstance): boolean {
  return /STOP_UNVERIFIED|STOP_UNCERTAIN|EXECUTION_UNCERTAIN/.test(record.lastError ?? '');
}

interface PersistedFleetState {
  schemaVersion: 1;
  instances: FleetInstance[];
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function generateToken(): string {
  return randomBytes(32).toString('base64url');
}

function generateApiKey(): string {
  return `ffk_${randomBytes(32).toString('base64url')}`;
}

/** JSON.stringify output is a valid YAML double-quoted scalar. */
function yamlString(value: string): string {
  return JSON.stringify(value);
}

function cloneOauth(value: FleetOAuthConfig | undefined): FleetOAuthConfig | undefined {
  if (!value) return undefined;
  return {
    ...value,
    scopes: [...value.scopes],
    ...(value.trustedJwksHosts ? { trustedJwksHosts: [...value.trustedJwksHosts] } : {}),
    ...(value.algorithms ? { algorithms: [...value.algorithms] } : {}),
  };
}

function cloneInstance(instance: FleetInstance): FleetInstance {
  const cloned: FleetInstance = { ...instance };
  if (instance.oauth) cloned.oauth = cloneOauth(instance.oauth)!;
  if (instance.openAiTunnel) cloned.openAiTunnel = { ...instance.openAiTunnel };
  return cloned;
}

/**
 * Instance shape safe to return from ANY API surface: identical to the record
 * except the pasted OpenAI key and the per-instance 0600 key-file path are
 * stripped (they stay in the 0600 fleet state only).
 */
export function publicFleetInstance(instance: FleetInstance): FleetInstance {
  const publicInstance = { ...instance };
  delete publicInstance.allowCriticalInDanger;
  if (!instance.openAiTunnel) {
    return publicInstance;
  }
  const publicTunnel = { ...instance.openAiTunnel };
  delete publicTunnel.apiKey;
  delete publicTunnel.apiKeyFile;
  return { ...publicInstance, openAiTunnel: publicTunnel };
}

function tunnelCrashMessage(output: string, port: number): string {
  if (output === TUNNEL_CHILD_EXIT_RETAINED || reportsUnverifiedTunnelChildExit(output)) return TUNNEL_CHILD_EXIT_RETAINED;
  const busy = `Port ${port} is already in use by a process this control plane does not manage. Free the port (or assign another) and start the tunnel again.`;
  // The supervisor checks an explicit --port before spawning the MCP server.
  const portRefusal = `✗ Port ${port} is already in use`;
  if (EADDRINUSE_RE.test(output) || output === busy ||
      output.split('\n').some(line => line.trim() === portRefusal)) return busy;
  // Only persist a fixed operator-facing diagnosis. The raw timeout or binary
  // error can contain local paths, endpoint details, or credentials.
  const prefix = 'OpenAI tunnel supervisor exited unexpectedly: ';
  const knownFailures = [
    ['Tunnel-client is not executable:', 'Tunnel-client is not executable. Check the configured binary and its permissions.'],
    ['tunnel-client not found (PATH, saved receipt,', 'Tunnel-client was not found. Install or select the managed binary.'],
    ['Incompatible tunnel-client at ', 'Tunnel-client is incompatible. Install a supported version.'],
    ['Built FolderForge CLI not found at ', 'FolderForge build was not found. Rebuild the installed version.'],
    ['Secure MCP Tunnel readiness timed out', 'Secure MCP Tunnel readiness timed out. Check connectivity and retry.'],
    ['FolderForge health check timed out (', 'The local MCP server did not become ready. Check its configuration and retry.'],
  ] as const;
  for (const [, message] of knownFailures) {
    if (output === prefix + message) return output; // Revalidate stored diagnoses.
  }
  const fatal = output.slice(-65_536).split('\n').map(line => line.trim()).reverse().find(line => line.startsWith('✗ '));
  if (fatal) {
    const diagnosis = knownFailures.find(([start]) => fatal.startsWith('✗ ' + start));
    if (diagnosis) return prefix + diagnosis[1];
  }
  const reasons = [
    'control plane API key is malformed',
    'No runtime API key found. Export CONTROL_PLANE_API_KEY or use --api-key-file.',
    'tunnel-client exited before readiness',
  ];
  const reason = reasons.find(message => output.includes(message)) ??
    (/tunnel-client exited unexpectedly with code 1\b/.test(output)
      ? 'tunnel-client exited unexpectedly with code 1' : undefined);
  return reason
    ? `OpenAI tunnel supervisor exited unexpectedly: ${reason}`
    : 'OpenAI tunnel supervisor exited unexpectedly.';
}

function normalizeUrl(value: string, label: string): string {
  const trimmed = value.trim();
  if (!trimmed) throw new Error(`${label} is required for OAuth auth.`);
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new Error(`${label} must be an absolute URL.`);
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new Error(`${label} must use http or https.`);
  }
  return url.toString().replace(/\/$/, '');
}

function normalizeOauth(input: Partial<FleetOAuthConfig> | undefined): FleetOAuthConfig {
  if (!input) throw new Error('oauth configuration is required when authMode=oauth.');
  const scopes = (input.scopes ?? ['folderforge:read', 'folderforge:write'])
    .map((scope) => String(scope).trim())
    .filter(Boolean);
  const readScope = String(input.readScope ?? 'folderforge:read').trim();
  const writeScope = String(input.writeScope ?? 'folderforge:write').trim();
  if (scopes.length === 0) throw new Error('OAuth scopes must contain at least one scope.');
  if (!readScope || !writeScope) throw new Error('OAuth readScope and writeScope are required.');
  const clientRegistration = input.clientRegistration ?? 'cimd';
  if (!['cimd', 'dcr', 'predefined'].includes(clientRegistration)) {
    throw new Error('OAuth clientRegistration must be cimd, dcr, or predefined.');
  }
  return {
    resource: normalizeUrl(String(input.resource ?? ''), 'OAuth resource'),
    issuer: normalizeUrl(String(input.issuer ?? ''), 'OAuth issuer'),
    scopes,
    readScope,
    writeScope,
    clientRegistration,
    ...(input.jwksUri ? { jwksUri: normalizeUrl(String(input.jwksUri), 'OAuth JWKS URI') } : {}),
    ...(input.trustedJwksHosts?.length
      ? { trustedJwksHosts: input.trustedJwksHosts.map((item) => String(item).trim()).filter(Boolean) }
      : {}),
    ...(input.algorithms?.length
      ? { algorithms: input.algorithms.map((item) => String(item).trim()).filter(Boolean) }
      : {}),
    ...(input.resourceDocumentation
      ? { resourceDocumentation: normalizeUrl(String(input.resourceDocumentation), 'OAuth documentation URL') }
      : {}),
  };
}

function yamlList(lines: string[], indent: string, key: string, values: string[]): void {
  lines.push(`${indent}${key}:`);
  for (const value of values) lines.push(`${indent}  - ${yamlString(value)}`);
}

function instanceConfigYaml(record: FleetInstance, credential?: string): string {
  const lines = [
    '# Generated by the FolderForge fleet provisioner. May contain static credential material.',
    '# Mode 0600; the path matches DEFAULT_DENIED_GLOBS so agent file tools cannot read it.',
    'server:',
    `  name: ${yamlString(`folderforge-fleet-${record.id}`)}`,
    '  transport: http',
    '  http:',
    '    host: "127.0.0.1"',
    `    port: ${record.port}`,
  ];

  if (record.authMode === 'none') {
    lines.push('    auth:', '      mode: "none"');
  } else if (record.authMode === 'token') {
    if (!credential) throw new Error('Token auth requires credential material.');
    lines.push(
      '    auth:',
      '      mode: "token"',
      `    token: ${yamlString(credential)}`,
      '    requireAuth: true',
    );
  } else if (record.authMode === 'api-key') {
    if (!credential) throw new Error('API-key auth requires credential material.');
    lines.push('    auth:', '      mode: "token"', '    apiKeys:', `      - ${yamlString(credential)}`, '    requireAuth: true');
  } else {
    const oauth = record.oauth;
    if (!oauth) throw new Error('OAuth auth requires oauth configuration.');
    lines.push('    auth:', '      mode: "oauth"', '      oauth:');
    lines.push(`        resource: ${yamlString(oauth.resource)}`);
    lines.push(`        issuer: ${yamlString(oauth.issuer)}`);
    yamlList(lines, '        ', 'scopes', oauth.scopes);
    lines.push(`        readScope: ${yamlString(oauth.readScope)}`);
    lines.push(`        writeScope: ${yamlString(oauth.writeScope)}`);
    lines.push(`        clientRegistration: ${yamlString(oauth.clientRegistration ?? 'cimd')}`);
    if (oauth.jwksUri) lines.push(`        jwksUri: ${yamlString(oauth.jwksUri)}`);
    if (oauth.trustedJwksHosts?.length) yamlList(lines, '        ', 'trustedJwksHosts', oauth.trustedJwksHosts);
    if (oauth.algorithms?.length) yamlList(lines, '        ', 'algorithms', oauth.algorithms);
    if (oauth.resourceDocumentation) {
      lines.push(`        resourceDocumentation: ${yamlString(oauth.resourceDocumentation)}`);
    }
  }

  lines.push(
    '  dashboard:',
    '    enabled: false',
    'workspace:',
    `  defaultProject: ${yamlString(record.projectPath)}`,
    '  allowedDirectories:',
    `    - ${yamlString(record.projectPath)}`,
    'policy:',
    `  defaultMode: ${yamlString(record.policyMode)}`,
    '',
    '# Fleet-managed terminal execution profile',
    'terminal:',
    '  sandbox:',
    '    mode: process',
    `    requireInDanger: ${record.terminalExecution === 'trusted-host' ? 'false' : 'true'}`,
    '',
  );
  return lines.join('\n');
}

/** Default endpoint probe: an MCP response or auth challenge means the server is up. */
async function defaultEndpointProbe(port: number): Promise<boolean> {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 0, method: 'initialize', params: {} }),
      signal: AbortSignal.timeout(3000),
    });
    return response.status === 200 || response.status === 400 || response.status === 401 || response.status === 403;
  } catch {
    return false;
  }
}

/** Default liveness check for a spawned pid. */
export function defaultPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // Only ESRCH proves the PID is absent. EPERM (and any unexpected OS error)
    // must retain an uncertain/alive status, never a false verified stop.
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

export class FleetManager {
  private readonly statePath: string;
  private readonly disabled: boolean;
  private readonly fleetDir: string;
  private readonly mainJs: string;
  private readonly portRange: FleetManagerOptions['portRange'];
  private readonly spawnFn: FleetSpawner | undefined;
  private readonly spawnManagedFn: FleetManagedSpawner | undefined;
  private readonly requireManagedAuthority: boolean;
  private readonly authorizeManagedFn: FleetAuthorizeManaged | undefined;
  private readonly managedAuthorities = new Map<string, FleetIpcAuthority>();
  private readonly stopFn: FleetSessionStopper | undefined;
  private readonly readFn: FleetLogReader | undefined;
  private readonly readTunnelFn: FleetLogReader | undefined;
  private readonly probeFn: FleetHealthProbe;
  private readonly isAliveFn: FleetPidAlive;
  private readonly onExitFn: FleetExitSubscribe | undefined;
  private readonly autoRestartCooldownMs: number;
  private readonly cmdlineFn: (pid: number) => string | undefined;
  private readonly killPidTreeFn: (pid: number, force?: boolean) => void;
  private readonly reapGraceMs: number;
  private readonly lastAutoRestart = new Map<string, number>();
  private readonly now: () => number;
  private instances: FleetInstance[] = [];
  // The last inventory actually read from or written to disk. Runtime
  // reconciliation on load can change state, PIDs, sessions and legacy defaults
  // in memory without a competing writer ever touching the persisted inventory.
  private persistedInventorySnapshot = '[]';
  private readonly allowTrustedHostExecution: boolean;
  private readonly profileTransaction: FleetProfileTransaction;
  private readonly runtimeProof: FleetRuntimeProof;
  private activeProfileAuthorization: ((id: string, tuple: FleetProfileTuple, digest: string) => void) | undefined;
  private trustedHostConsent: TrustedHostConsentService | undefined;
  private readonly consentResolver: (() => TrustedHostConsentService | null) | undefined;

  constructor(projectRoot: string, options: FleetManagerOptions = {}) {
    this.disabled = options.disabled === true;
    const stateDir = resolve(projectRoot, '.folderforge');
    this.statePath = resolve(stateDir, 'fleet.json');
    this.fleetDir = resolve(stateDir, 'fleet');
    this.runtimeProof = new FleetRuntimeProof(this.fleetDir,
      options.runtimeEpoch ?? (() => linuxFleetRuntimeEpoch(this.fleetDir)),
      options.runtimeProofProtected ?? (() => false));
    this.mainJs = options.mainJs ?? resolve(dirname(fileURLToPath(import.meta.url)), '..', 'main.js');
    this.portRange = options.portRange;
    this.spawnFn = options.spawn;
    this.spawnManagedFn = options.spawnManaged;
    this.requireManagedAuthority = options.requireManagedAuthority === true;
    this.authorizeManagedFn = options.authorizeManaged;
    this.stopFn = options.stopSession;
    this.readFn = options.readSession;
    this.readTunnelFn = options.peekTunnelSession ?? options.readSession;
    this.probeFn = options.probe ?? defaultEndpointProbe;
    this.isAliveFn = options.isAlive ?? defaultPidAlive;
    this.onExitFn = options.onExit;
    this.autoRestartCooldownMs = options.autoRestartCooldownMs ?? 60_000;
    this.cmdlineFn = options.cmdlineOf ?? processCommandLine;
    this.killPidTreeFn = options.killPidTree ?? terminatePidTree;
    this.reapGraceMs = options.reapGraceMs ?? 1_500;
    this.now = options.now ?? (() => Date.now());
    this.allowTrustedHostExecution = options.allowTrustedHostExecution === true;
    this.consentResolver = options.resolveTrustedHostConsent;
    this.profileTransaction = new FleetProfileTransaction({
      root: projectRoot,
      authorize: (id, tuple, digest) => {
        if (!this.activeProfileAuthorization) throw new Error('TRUSTED_HOST_CONSENT_REQUIRED');
        this.activeProfileAuthorization(id, tuple, digest);
      },
    });
    if (!this.disabled) {
      this.profileTransaction.recoverBeforeReadOrStart();
      this.load();
    }
  }

  private assertEnabled(): void {
    if (this.disabled) throw new Error('FLEET_CONTROL_DISABLED');
  }

  list(): FleetInstance[] {
    if (this.disabled) return [];
    this.recoverPendingProfile();
    return this.instances.map(record => this.runtimeView(record));
  }

  get(id: string): FleetInstance {
    return this.runtimeView(this.mutable(id));
  }

  /** Recovery evidence is server-derived and is never a field of the durable
   * Fleet record. A stale inventory or undecidable proof is a refusal. */
  private runtimeView(record: FleetInstance): FleetInstance {
    const copy = cloneInstance(record);
    delete copy.runtimeRecovered;
    if (this.hasVerifiedRuntimeRecovery(record.id)) copy.runtimeRecovered = true;
    return copy;
  }

  hasVerifiedRuntimeRecovery(id: string): boolean {
    if (this.disabled || this.managedAuthorities.has(id)) return false;
    const row = this.instances.find(value => value.id === id);
    if (!row || row.state !== 'stopped' || row.pid !== undefined || row.leaseId !== undefined ||
        row.sessionId !== undefined || normalStopUnverified(row) || tunnelMayBeExecuting(row.openAiTunnel) ||
        (row.openAiTunnel && (row.openAiTunnel.state !== 'stopped' || row.openAiTunnel.leaseId !== undefined)) ||
        !this.runtimeProof.verified(row)) return false;
    try {
      this.assertDeletionInventoryCurrent();
      const matches = (JSON.parse(this.persistedInventorySnapshot) as FleetInstance[]).filter(value => value.id === id);
      return matches.length === 1 && JSON.stringify(matches[0]) === JSON.stringify(row);
    } catch { return false; }
  }

  /** Owner-only legacy migration. The old supervisor may have forgotten a
   * still-running descendant. Neither a stopped status nor the occupant of a
   * TCP port proves anything about it. Never signal a PID, probe a foreign
   * listener, discard credentials or alter workspace grants here. */
  recoverRuntime(id: string, expectedPort: number): FleetInstance {
    this.assertEnabled();
    this.validatePortNumber(expectedPort);
    return this.withDeletionInventoryLock(() => {
      const cached = this.mutable(id);
      const matches = (JSON.parse(this.persistedInventorySnapshot) as FleetInstance[]).filter(item => item.id === id);
      const original = matches[0];
      if (!original || matches.length !== 1 || !/^flt_[0-9a-f]{8}$/.test(id)) {
        throw new Error('FLEET_INVENTORY_STALE_WRITER');
      }
      if (original.port !== expectedPort || cached.port !== expectedPort) throw new Error('FLEET_PORT_CHANGED');
      const eligible = (value: FleetInstance | FleetOpenAiTunnel) =>
        ['stopped', 'failed', 'stopping'].includes(value.state) &&
        value.pid === undefined && value.sessionId === undefined;
      if (this.managedAuthorities.has(id) || !eligible(cached) ||
          (cached.openAiTunnel && !eligible(cached.openAiTunnel)) ||
          original.projectPath !== cached.projectPath || original.openAiTunnel?.tunnelId !== cached.openAiTunnel?.tunnelId ||
          original.runtimeRecovered !== undefined || this.portAssigned(expectedPort, id)) {
        throw new Error('FLEET_RUNTIME_TEARDOWN_UNVERIFIED');
      }
      if (this.hasVerifiedRuntimeRecovery(id)) return this.runtimeView(cached);
      const next = cloneInstance(cached);
      const timestamp = new Date(this.now()).toISOString();
      for (const item of [next, next.openAiTunnel]) {
        if (!item) continue;
        item.state = 'stopped';
        item.updatedAt = timestamp;
        delete item.lastError;
        delete item.pid;
        delete item.sessionId;
        delete item.leaseId;
      }
      this.runtimeProof.recover(this.persistedInventorySnapshot, original, cached, next);
      this.instances[this.instances.indexOf(cached)] = next;
      this.recordProfileCommit(next);
      if (!this.hasVerifiedRuntimeRecovery(id)) throw new Error('FLEET_RUNTIME_TEARDOWN_UNVERIFIED');
      return this.runtimeView(next);
    });
  }

  /** Point-in-time read for a live executor. Never recover a journal or adopt another writer's state. */
  getCurrentForAuthorization(id: string): FleetInstance {
    this.assertEnabled();
    const folder = dirname(this.statePath);
    // The shared writer lock covers pre-PREPARED work as well as journaled
    // updates and deletion. The reclaim guard also fences lock transitions.
    // An authority read must never attempt recovery or steal either lock.
    const assertNoWriter = (): void => {
      for (const name of ['fleet-profile.journal', 'fleet-profile.lock', 'fleet-profile.lock.reclaim']) {
        if (lstatSync(resolve(folder, name), { throwIfNoEntry: false })) {
          throw new Error('FLEET_PROFILE_BUSY');
        }
      }
    };
    assertNoWriter();
    this.assertDeletionInventoryCurrent();
    const record = this.instances.find(instance => instance.id === id);
    const persisted = (JSON.parse(this.persistedInventorySnapshot) as FleetInstance[]).find(instance => instance.id === id);
    // Restart reconciliation may make persisted sessions unactionable in this
    // manager. Legacy fields normalized by load must never establish authority.
    if (!record || !persisted || JSON.stringify(record) !== JSON.stringify(persisted)) {
      throw new Error('FLEET_AUTHORITY_STALE');
    }
    assertNoWriter();
    return cloneInstance(record);
  }

  /** An opt-in service is never inherited from the Dashboard request or parent defaults. */
  bindTrustedHostConsent(service: TrustedHostConsentService): void {
    this.assertEnabled();
    this.trustedHostConsent = service;
  }

  effectiveExecutionStatus(id: string): {
    persistedProfile: FleetTerminalExecution;
    processState: FleetInstanceState;
    runtimeVerified: boolean;
  } {
    const record = this.mutable(id);
    return {
      persistedProfile: record.terminalExecution ?? 'sandbox-required',
      processState: record.state,
      // Only exact live private-channel READY proof qualifies. Desired configuration
      // or an old record cannot reconstruct this proof after controller restart.
      runtimeVerified: this.managedAuthorities.get(id)?.isReady() === true,
    };
  }

  /** A legacy startup opt-in does not authorize the expanded vibe-lite
   * surface. Exact persisted owner consent must cover every such launch. */
  private requiresTrustedHostGrant(record: FleetInstance): boolean {
    return !this.allowTrustedHostExecution || record.workspaceReattached === true ||
      record.toolsPreset === 'vibe-lite';
  }

  private requiresManagedAuthorityFor(record: FleetInstance): boolean {
    return this.requireManagedAuthority && record.terminalExecution === 'trusted-host' &&
      (record.authMode === 'token' || record.authMode === 'api-key');
  }

  private releaseManagedAuthority(id: string): void {
    const authority = this.managedAuthorities.get(id);
    this.managedAuthorities.delete(id);
    authority?.dispose();
  }

  private assertManagedLaunchCurrent(launch: ManagedWorkspaceLaunch, consent: TrustedHostConsentService, configSha256: string): void {
    // Private launch closure supplies the instance and lease, never IPC payload or a request header.
    const assertRecord = (): void => {
      const current = this.getCurrentForAuthorization(launch.instanceId);
      if (current.state !== 'running' || current.leaseId !== launch.leaseId || current.sessionId !== launch.executorSessionId ||
          current.pid !== launch.pid || current.tokenSha256 !== launch.tokenSha256 || current.authMode !== launch.authMode ||
          current.terminalExecution !== launch.terminalExecution || current.toolsPreset !== launch.toolsPreset || current.policyMode !== launch.policyMode) {
        throw new Error('FLEET_MANAGED_LAUNCH_STALE');
      }
    };
    assertRecord();
    const grant = consent.resolveWorkspaceGrant(launch.instanceId, {
      toolsPreset: launch.toolsPreset, policyMode: launch.policyMode, terminalExecution: launch.terminalExecution,
    }, true);
    if (grant.grantId !== launch.grantId || grant.grantRevision !== launch.grantRevision ||
        grant.canonicalRoot !== launch.canonicalRoot || grant.workspaceFingerprint !== launch.workspaceFingerprint) {
      throw new Error('FLEET_MANAGED_LAUNCH_STALE');
    }
    if (createHash('sha256').update(readFileSync(this.configPathFor(launch.instanceId))).digest('hex') !== configSha256) {
      throw new Error('FLEET_MANAGED_LAUNCH_STALE');
    }
    assertRecord();
  }

  /** Desired configuration must not hide a still-running host-capable child
   * from grant supervision or pretend that its credentials were rotated. */
  private assertHostAuthorityQuiescent(record: FleetInstance, next = record.terminalExecution): void {
    if (record.terminalExecution !== 'trusted-host' && next !== 'trusted-host') return;
    if (record.state === 'running' || record.state === 'starting' || record.state === 'stopping' ||
        record.pid !== undefined || record.sessionId !== undefined || record.leaseId !== undefined ||
        normalStopUnverified(record) || tunnelMayBeExecuting(record.openAiTunnel) ||
        record.openAiTunnel?.leaseId !== undefined) {
      throw new Error('FLEET_CHILD_TERMINATION_UNVERIFIED');
    }
  }

  /** Detect revoked on-host grants and supervise previously running children. */
  reconcileRevokedTrustedHosts(): string[] {
    const candidates = this.instances.filter((item) =>
      (this.requiresTrustedHostGrant(item) || (this.requiresManagedAuthorityFor(item) &&
        (item.state === 'running' || item.state === 'starting' || item.state === 'stopping' ||
          item.pid !== undefined || item.sessionId !== undefined))) &&
      item.terminalExecution === 'trusted-host' &&
      (item.state === 'running' || item.state === 'starting' || item.state === 'stopping' ||
        (item.state === 'failed' && (item.lastError === 'REVOKED_EXECUTION_UNCERTAIN_AFTER_RESTART' ||
          item.lastError === 'TRUSTED_HOST_STOP_UNCERTAIN_AFTER_RESTART')) ||
        (item.openAiTunnel !== undefined &&
          (['running', 'starting', 'stopping'].includes(item.openAiTunnel.state) ||
           (item.openAiTunnel.state !== 'stopped' && item.openAiTunnel.pid !== undefined)))),
    );
    if (candidates.length === 0) return [];
    const consent = this.trustedHostConsent ?? this.consentResolver?.();
    const affected: string[] = [];
    for (const record of candidates) {
      let authorized = false;
      try {
        consent?.assertAuthorized(record.id, {
          toolsPreset: record.toolsPreset,
          policyMode: record.policyMode,
          terminalExecution: 'trusted-host',
        });
        authorized = consent !== undefined && consent !== null;
      } catch { /* A revoked/invalid grant must fail closed. */ }
      if (authorized && this.requiresManagedAuthorityFor(record) && record.state === 'running') {
        try {
          const authority = this.managedAuthorities.get(record.id);
          if (!authority) throw new Error('FLEET_MANAGED_IPC_UNAVAILABLE');
          authority.assertLaunchCurrent();
        } catch (error) {
          // A transient cooperating writer denies requests while held; wait
          // for its settlement rather than race its lock with a stop write.
          if (error instanceof Error && error.message === 'FLEET_PROFILE_BUSY') continue;
          authorized = false;
        }
      }
      const tunnel = record.openAiTunnel;
      if (authorized && record.state !== 'stopping' && tunnel?.state !== 'stopping') continue;
      // A tunnel is a *separate* host-command-capable MCP server. A revoked
      // Fleet grant must terminate its supervisor as well as a local Fleet
      // child; otherwise a remote ChatGPT session retains stale privileges.
      if (tunnel && (['running', 'starting', 'stopping'].includes(tunnel.state) ||
          (tunnel.state !== 'stopped' && tunnel.pid !== undefined))) {
        if (tunnel.state !== 'stopping') {
          tunnel.state = 'stopping';
          tunnel.lastError = 'TRUSTED_HOST_REVOKED_STOP_PENDING';
          this.persist();
          if (tunnel.sessionId && this.stopFn) {
            try { this.stopFn(tunnel.sessionId); } catch { /* Verify PID before converging. */ }
          }
        }
        affected.push(record.id);
        // A managed exit callback can have settled the current lease during
        // stop, or restored its fence after a persistence failure.
        const pending = record.openAiTunnel!;
        if (tunnelMayBeExecuting(pending)) {
          if (pending.pid === undefined || this.isAliveFn(pending.pid)) {
            if (pending.lastError !== TUNNEL_STOP_UNVERIFIED) {
              pending.lastError = 'REVOKED_EXECUTION_UNCERTAIN';
            }
            this.persist();
            continue;
          }
          this.settleOpenAiTunnelStopped(record, pending);
        }
        if (record.state !== 'running' && record.state !== 'starting' &&
            record.state !== 'stopping') continue;
      }
      if (record.state !== 'stopping') {
        record.state = 'stopping';
        record.lastError = 'TRUSTED_HOST_REVOKED_STOP_PENDING';
        this.persist(); // Durable stop intent before signaling a child.
        this.releaseManagedAuthority(record.id);
        if (record.sessionId && this.stopFn) {
          try { this.stopFn(record.sessionId); } catch { /* Verify the PID below. */ }
        }
      }
      affected.push(record.id);
      if (record.pid === undefined || this.isAliveFn(record.pid)) {
        record.lastError = 'REVOKED_EXECUTION_UNCERTAIN';
        this.persist();
        continue;
      }
      this.settleInstanceStopped(record, 'TRUSTED_HOST_REVOKED_VERIFIED_STOP');
    }
    return affected;
  }

  /** Ensure generated config cannot grant privileges that authoritative Fleet state denies. */
  private assertSavedProfile(record: FleetInstance): void {
    const file = this.configPathFor(record.id);
    const config = readFileSync(file, 'utf8');
    const marker = '# Fleet-managed terminal execution profile';
    const block = config.slice(config.indexOf(marker));
    const expected = record.terminalExecution === 'trusted-host' ? 'false' : 'true';
    if (!config.includes(marker) || !/^ {4}mode: process$/m.test(block) ||
        !new RegExp('^    requireInDanger: ' + expected + '$', 'm').test(block)) {
      throw new Error('FLEET_PROFILE_MISMATCH');
    }
  }

  /** Coherent, synchronous all-or-nothing application; the startup grant is checked separately. */
  updateProfileAtomically(id: string, tuple: FleetProfileTuple, consent: TrustedHostConsentService): FleetInstance {
    const record = this.mutable(id);
    if (record.pid !== undefined || record.sessionId !== undefined ||
        record.leaseId !== undefined || normalStopUnverified(record)) {
      throw new Error('FLEET_CHILD_TERMINATION_UNVERIFIED');
    }
    if (record.state === 'running' || record.state === 'starting' || record.state === 'stopping' ||
        tunnelMayBeExecuting(record.openAiTunnel)) {
      throw new Error('FLEET_INSTANCE_ACTIVE');
    }
    const identity = consent.authorizationDigest(id, tuple);
    this.activeProfileAuthorization = (actualId, actualTuple, digest) => {
      if (actualId !== id || digest !== identity) throw new Error('CONSENT_SCOPE_MISMATCH');
      consent.assertAuthorizedForDigest(actualId, actualTuple, digest);
    };
    try {
      const updated = this.profileTransaction.commit(id, tuple, identity);
      Object.assign(record, updated);
      this.recordProfileCommit(updated);
      return cloneInstance(record);
    } finally {
      this.activeProfileAuthorization = undefined;
    }
  }

  /**
   * Generate a credential for an anonymous Fleet child within the same
   * crash-recoverable journal as its new full/danger/trusted-host profile.
   * The static token is returned once to the authenticated owner UI, never
   * placed in Fleet's public JSON or process argv.
   */
  enableSecureProfileAtomically(
    id: string, tuple: FleetProfileTuple, consent: TrustedHostConsentService,
  ): { instance: FleetInstance; token: string } {
    const record = this.mutable(id);
    if (record.authMode !== 'none') throw new Error('FLEET_AUTH_ALREADY_CONFIGURED');
    if (record.pid !== undefined || record.sessionId !== undefined ||
        record.leaseId !== undefined || normalStopUnverified(record)) {
      throw new Error('FLEET_CHILD_TERMINATION_UNVERIFIED');
    }
    if (record.state === 'running' || record.state === 'starting' || record.state === 'stopping' ||
        tunnelMayBeExecuting(record.openAiTunnel)) {
      throw new Error('FLEET_INSTANCE_ACTIVE');
    }
    const token = generateToken();
    const identity = consent.authorizationDigest(id, tuple, true);
    this.activeProfileAuthorization = (actualId, actualTuple, digest) => {
      if (actualId !== id || digest !== identity) throw new Error('CONSENT_SCOPE_MISMATCH');
      consent.assertAuthorizedForDigest(actualId, actualTuple, digest);
    };
    try {
      const updated = this.profileTransaction.commit(id, tuple, identity, {
        token, tokenSha256: sha256(token),
        renderYaml: instanceConfigYaml,
      });
      Object.assign(record, updated);
      this.recordProfileCommit(updated);
      return { instance: cloneInstance(record), token };
    } finally {
      this.activeProfileAuthorization = undefined;
    }
  }

  /** Owner service only: stopped, directory-bound static Fleet. Never start a child here. */
  reattachWorkspace(
    id: string, projectPath: string,
    authorize: (before: FleetInstance, after: FleetInstance) => () => string,
  ): { instance: FleetInstance; credential: string } {
    this.recoverPendingProfile();
    const cached = this.instances.find(item => item.id === id);
    if (!cached) throw new Error('UNKNOWN_FLEET_INSTANCE');
    let credential = '';
    const updated = this.profileTransaction.commitReattachment(id, this.persistedInventorySnapshot,
      (record, beforeYaml, inventory) => {
        if (JSON.stringify(cached) !== JSON.stringify(record)) throw new Error('FLEET_AUTHORITY_STALE');
        if (record.state !== 'stopped' || record.pid !== undefined || record.sessionId !== undefined ||
            record.leaseId !== undefined || record.openAiTunnel !== undefined ||
            record.lastError?.includes('UNCERTAIN') || record.lastError?.includes('UNVERIFIED')) {
          throw new Error('FLEET_REATTACHMENT_NOT_QUIESCENT');
        }
        if (record.terminalExecution !== 'trusted-host' ||
            (record.authMode !== 'token' && record.authMode !== 'api-key')) {
          throw new Error('FLEET_REATTACHMENT_UNSUPPORTED');
        }
        try {
          lstatSync(record.projectPath);
          throw new Error('FLEET_OLD_WORKSPACE_EXISTS');
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        }
        if (resolve(projectPath) !== projectPath ||
            !samePath(canonicalExistingPath(projectPath), projectPath)) throw new Error('CONSENT_WORKSPACE_CHANGED');
        if (inventory.some(row => row.id !== id &&
            samePath(canonicalCandidatePath(row.projectPath), projectPath))) throw new Error('FLEET_WORKSPACE_ALREADY_ATTACHED');
        // Do not silently replace customized/ambiguous config or credentials.
        const match = record.authMode === 'token'
          ? /^ {4}token: ("(?:[^"\\]|\\.)*")$/m.exec(beforeYaml)
          : /^ {6}- ("(?:[^"\\]|\\.)*")$/m.exec(beforeYaml);
        const oldCredential = match ? JSON.parse(match[1]!) as string : undefined;
        if (!oldCredential || sha256(oldCredential) !== record.tokenSha256 ||
            instanceConfigYaml(record, oldCredential) !== beforeYaml) throw new Error('UNMANAGED_FLEET_YAML');
        credential = record.authMode === 'token' ? generateToken() : generateApiKey();
        const next: FleetInstance = {
          ...record, projectPath, tokenSha256: sha256(credential), workspaceReattached: true,
          updatedAt: new Date(this.now()).toISOString(),
        };
        const approvedDigest = authorize(record, next);
        return {
          updated: next, afterYaml: instanceConfigYaml(next, credential),
          approvedDigest, fenceBefore: { ...record, workspaceReattached: true },
        };
      });
    Object.assign(cached, updated);
    this.recordProfileCommit(updated);
    return { instance: cloneInstance(updated), credential };
  }

  private recoverPendingProfile(): void {
    this.assertEnabled();
    if (!existsSync(resolve(dirname(this.statePath), 'fleet-profile.journal'))) return;
    this.profileTransaction.recoverBeforeReadOrStart();
    this.load();
  }

  create(input: Parameters<FleetManager['createUnlocked']>[0]): ReturnType<FleetManager['createUnlocked']> {
    this.recoverPendingProfile();
    return this.profileTransaction.runGuardedMutation(() => {
      this.assertInventoryBeforePersist();
      return this.createUnlocked(input);
    });
  }

  private createUnlocked(input: {
    projectPath: string;
    name?: string;
    port?: number;
    toolsPreset?: string;
    policyMode?: string;
    terminalExecution?: FleetTerminalExecution;
    /** @deprecated Compatibility input; ignored because danger mode is autonomous. */
    allowCriticalInDanger?: boolean;
    authMode?: FleetAuthMode;
    allowPublicNoAuth?: boolean;
    apiKey?: string;
    oauth?: Partial<FleetOAuthConfig>;
    actor?: string;
  }): { instance: FleetInstance; token: string; apiKey?: string } {
    this.recoverPendingProfile();
    const projectPath = resolve(input.projectPath);
    if (!existsSync(projectPath) || !statSync(projectPath).isDirectory()) {
      throw new Error(`Not a project folder: ${projectPath}`);
    }
    const canonicalNew = canonicalExistingPath(projectPath);
    if (this.instances.some((instance) =>
        samePath(instance.projectPath, projectPath) ||
        (existsSync(instance.projectPath) && samePath(canonicalExistingPath(instance.projectPath), canonicalNew)))) {
      throw new Error(`Folder already provisioned: ${projectPath}`);
    }
    const port = input.port ?? this.allocatePort();
    this.assertPort(port);
    const toolsPreset = input.toolsPreset ?? 'vibe';
    if (!(FLEET_TOOLS_PRESETS as readonly string[]).includes(toolsPreset)) {
      throw new Error(`Unknown tools preset: ${toolsPreset} (allowed: ${FLEET_TOOLS_PRESETS.join(', ')})`);
    }
    const policyMode = input.policyMode ?? 'dev';
    if (!(FLEET_POLICY_MODES as readonly string[]).includes(policyMode)) {
      throw new Error(`Unknown policy mode: ${policyMode} (allowed: ${FLEET_POLICY_MODES.join(', ')})`);
    }
    // Legacy allowCriticalInDanger input is intentionally ignored. Danger mode
    // now defines the autonomous approval-bypass contract by itself.
    const authMode = input.authMode ?? 'token';
    if (!(FLEET_AUTH_MODES as readonly string[]).includes(authMode)) {
      throw new Error(`Unknown auth mode: ${authMode} (allowed: ${FLEET_AUTH_MODES.join(', ')})`);
    }
    const allowPublicNoAuth = authMode === 'none' && input.allowPublicNoAuth === true;

    const terminalExecution = input.terminalExecution ??
      (this.allowTrustedHostExecution ? 'trusted-host' : 'sandbox-required');
    if (terminalExecution !== 'sandbox-required' && terminalExecution !== 'trusted-host') {
      throw new Error('Invalid Fleet terminal execution profile.');
    }
    if (terminalExecution === 'trusted-host' && !this.allowTrustedHostExecution) {
      throw new Error('Trusted host execution requires operator startup opt-in: terminal.sandbox.mode=process and requireInDanger=false.');
    }
    if (terminalExecution === 'trusted-host' && authMode === 'none' && !allowPublicNoAuth) {
      throw new Error('Trusted host execution requires authenticated MCP access.');
    }

    const id = `flt_${randomUUID().slice(0, 8)}`;
    let credential: string | undefined;
    let token = '';
    let apiKey: string | undefined;
    let oauth: FleetOAuthConfig | undefined;
    if (authMode === 'token') {
      token = generateToken();
      credential = token;
    } else if (authMode === 'api-key') {
      apiKey = input.apiKey?.trim() || generateApiKey();
      credential = apiKey;
    } else if (authMode === 'oauth') {
      oauth = normalizeOauth(input.oauth);
    }

    const timestamp = new Date(this.now()).toISOString();
    const instance: FleetInstance = {
      id,
      name: input.name?.trim() || defaultFleetNameForPath(projectPath),
      projectPath,
      port,
      toolsPreset,
      policyMode,
      terminalExecution,
      authMode,
      ...(allowPublicNoAuth ? { allowPublicNoAuth: true } : {}),
      ...(oauth ? { oauth } : {}),
      ...(credential ? { tokenSha256: sha256(credential) } : {}),
      state: 'stopped',
      createdAt: timestamp,
      createdBy: input.actor?.trim() || 'unknown',
      updatedAt: timestamp,
    };

    mkdirSync(this.fleetDir, { recursive: true });
    writeFileSync(this.configPathFor(id), instanceConfigYaml(instance, credential), { mode: 0o600 });
    this.instances.push(instance);
    this.persist();
    return { instance: cloneInstance(instance), token, ...(apiKey ? { apiKey } : {}) };
  }

  start(id: string): FleetInstance {
    return this.withFleetProfileLock(id, () => this.startUnlocked(id));
  }

  private startUnlocked(id: string): FleetInstance {
    const record = this.mutable(id);
    if (tunnelMayBeExecuting(record.openAiTunnel)) {
      throw new Error(`Stop the OpenAI tunnel for ${id} before starting the normal Fleet instance.`);
    }
    if (record.state === 'running' || record.state === 'starting') {
      throw new Error(`Instance ${id} is already ${record.state}.`);
    }
    if (record.lastError?.startsWith(RESTART_STOP_UNVERIFIED) && record.pid === undefined) {
      throw new Error(RESTART_STOP_UNVERIFIED);
    }
    if (record.state === 'stopping' && record.terminalExecution !== 'trusted-host') {
      throw new Error('FLEET_INSTANCE_STOPPING');
    }
    if (record.terminalExecution === 'trusted-host' &&
        (record.state === 'stopping' || normalStopUnverified(record))) {
      throw new Error(`Instance ${id} cannot start while execution termination is unverified.`);
    }
    const managed = this.requiresManagedAuthorityFor(record);
    this.assertSpawnReady(managed);
    this.assertSavedProfile(record);
    let managedConsent: TrustedHostConsentService | undefined;
    let managedGrant: WorkspaceGrantContext | undefined;
    let managedConfigSha256: string | undefined;
    if (record.terminalExecution === 'trusted-host') {
      if (record.authMode === 'none' && record.allowPublicNoAuth !== true) throw new Error('TRUSTED_HOST_AUTH_REQUIRED');
      if (managed || this.requiresTrustedHostGrant(record)) {
        const consent = this.trustedHostConsent ?? this.consentResolver?.();
        if (!consent) throw new Error('TRUSTED_HOST_CONSENT_REQUIRED');
        const tuple = {
          toolsPreset: record.toolsPreset,
          policyMode: record.policyMode,
          terminalExecution: 'trusted-host' as const,
        };
        if (managed) {
          if (!record.tokenSha256 || !/^[0-9a-f]{64}$/.test(record.tokenSha256)) {
            throw new Error('FLEET_MANAGED_CREDENTIAL_REQUIRED');
          }
          if (!consent.usesFleet(this)) throw new Error('WORKSPACE_REGISTRY_MISMATCH');
          managedConfigSha256 = this.assertManagedConfig(record);
          managedConsent = consent;
          managedGrant = consent.resolveWorkspaceGrant(record.id, tuple);
        } else consent.assertAuthorized(record.id, tuple);
      }
    }
    // Reconnect recovery: a pid left over from a previous plane life is either
    // a fingerprint-verified orphan to reap or a foreign process to refuse.
    this.runtimeProof.invalidate(id);
    this.reapInstanceOrphan(record);
    const leaseId = `lse_${randomUUID().slice(0, 12)}`;
    record.leaseId = leaseId;
    record.state = 'starting';
    delete record.lastError;
    this.persist();
    try {
      const env = { FOLDERFORGE_LEASE_ID: leaseId };
      const session = managed ? this.spawnManagedFn!(process.execPath, this.startArgv(record),
        record.projectPath, this.startCommand(record) + ' ' + FLEET_MANAGED_IPC_FLAG, env)
        : this.spawnFn!(this.startCommand(record), record.projectPath, env);
      record.state = 'running';
      record.sessionId = session.sessionId;
      if (session.pid !== undefined) record.pid = session.pid;
      if (managed) {
        const managedSession = session as ReturnType<FleetManagedSpawner>;
        if (session.pid === undefined || !managedGrant || !managedConsent || !managedConfigSha256) throw new Error('FLEET_MANAGED_IPC_UNAVAILABLE');
        const launch: ManagedWorkspaceLaunch = Object.freeze({
          instanceId: id, leaseId, executorSessionId: session.sessionId, pid: session.pid,
          canonicalRoot: managedGrant.canonicalRoot, workspaceFingerprint: managedGrant.workspaceFingerprint,
          grantId: managedGrant.grantId, grantRevision: managedGrant.grantRevision,
          tokenSha256: record.tokenSha256!, authMode: record.authMode as 'token' | 'api-key',
          toolsPreset: record.toolsPreset, policyMode: record.policyMode, terminalExecution: 'trusted-host',
        });
        this.releaseManagedAuthority(id);
        this.managedAuthorities.set(id, new FleetIpcAuthority(managedSession.channel, launch, record.port, managedConfigSha256,
          () => this.assertManagedLaunchCurrent(launch, managedConsent!, managedConfigSha256!), this.authorizeManagedFn!));
      }
      if (this.onExitFn) {
        this.onExitFn(session.sessionId, () => this.handleExit(id, session.sessionId, leaseId));
      }
    } catch (error) {
      // A subscription failure after spawn does not prove that the host
      // supervisor exited. Preserve the lease/session even if no PID was
      // returned, and fence new starts until its termination is observed.
      const hostSpawned = record.terminalExecution === 'trusted-host' && record.sessionId !== undefined;
      record.state = hostSpawned ? 'stopping' : 'failed';
      record.lastError = hostSpawned ? 'TRUSTED_HOST_STOP_UNCERTAIN' :
        (error instanceof Error ? error.message : String(error));
      this.persist();
      this.releaseManagedAuthority(id);
      throw error;
    }
    this.touch(record);
    this.persist();
    return cloneInstance(record);
  }

  stop(id: string): FleetInstance {
    const record = this.mutable(id);
    // Ordinary Stop must not erase the PID/fence owned by an in-flight
    // verified transition, even if a second browser clicks Stop.
    if (record.state === 'stopping' &&
        record.lastError?.startsWith('FLEET_PROFILE_STOP_')) return cloneInstance(record);
    if (record.lastError?.startsWith(RESTART_STOP_UNVERIFIED) && record.pid === undefined) return cloneInstance(record);
    if (record.terminalExecution === 'trusted-host' && record.state !== 'stopped' &&
        (record.state === 'running' || record.state === 'starting' || record.state === 'stopping' ||
          record.pid !== undefined || record.sessionId !== undefined || record.leaseId !== undefined ||
          normalStopUnverified(record))) {
      // Fence the old authority durably before any signal, including orphan
      // recovery. Crash/reload must never normalize an ambiguous stop to safe.
      record.state = 'stopping';
      record.lastError = 'TRUSTED_HOST_STOP_UNCERTAIN';
      this.touch(record);
      this.persist();
      this.releaseManagedAuthority(record.id);
    }
    // No live session but a recorded pid: an orphan from a previous plane
    // life — reap it (fingerprint-gated, best-effort) before converging.
    if (record.sessionId === undefined && record.state !== 'stopped') {
      this.reapRecordedInstanceOrphan(record);
    }
    // A restart can lose the actionable session or ability to identify a
    // live PID. Ordinary Stop must not erase that evidence.
    if (record.lastError?.startsWith(RESTART_STOP_UNVERIFIED)) {
      if (record.pid === undefined || this.isAliveFn(record.pid)) return cloneInstance(record);
      delete record.lastError; // a previously recorded PID is now absent
    }
    if (record.state === 'stopped') return cloneInstance(record);
    if (record.sessionId && this.stopFn) {
      record.state = 'stopping';
      try {
        this.stopFn(record.sessionId);
      } catch {
        // The session may already be gone; the record still converges to stopped.
      }
    }
    // A trusted-host child may still execute as the parent OS account even
    // if the process supervisor throws or fails to supply a stop handler.
    // Never erase its PID or claim stopped without observed PID absence.
    if (record.terminalExecution === 'trusted-host' && record.pid !== undefined &&
        this.isAliveFn(record.pid)) {
      record.state = 'stopping';
      record.lastError = 'TRUSTED_HOST_STOP_UNCERTAIN';
      this.touch(record);
      this.persist();
      return cloneInstance(record);
    }
    if (record.terminalExecution === 'trusted-host' && record.pid === undefined &&
        (record.sessionId !== undefined || record.leaseId !== undefined || normalStopUnverified(record))) {
      record.state = 'stopping';
      record.lastError = 'TRUSTED_HOST_STOP_UNCERTAIN';
      this.touch(record);
      this.persist();
      return cloneInstance(record);
    }
    this.settleInstanceStopped(record, normalStopUnverified(record) ? undefined : record.lastError);
    return cloneInstance(record);
  }

  private settleInstanceStopped(record: FleetInstance, lastError: string | undefined): void {
    const before = { ...record };
    record.state = 'stopped';
    delete record.sessionId;
    delete record.pid;
    delete record.leaseId;
    if (lastError === undefined) delete record.lastError;
    else record.lastError = lastError;
    this.touch(record);
    try {
      this.persist();
      this.releaseManagedAuthority(record.id);
    } catch (error) {
      // An observed PID exit is not authority to overwrite a concurrently
      // changed registry. Keep the exact cached stop fence for recovery.
      Object.assign(record, before);
      if (before.lastError === undefined) delete record.lastError;
      throw error;
    }
  }

  /**
   * One-click mode switch from a RUNNING sandbox to trusted-host.
   * Stop is never evidence of termination by itself: a sandboxed child
   * may outlive its supervisor. Preserve the original PID and an explicit
   * uncertain state until the host OS confirms that process exited.
   */
  async stopForTrustedHostTransition(
    id: string,
    opts: { timeoutMs?: number; verifyInventory?: boolean } = {},
  ): Promise<void> {
    const timeoutMs = opts.timeoutMs ?? 1_500;
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 10_000) {
      throw new Error('INVALID_FLEET_TRANSITION_TIMEOUT');
    }
    // Bulk deletion checks the full persisted inventory under the existing
    // profile writer lock at *each* write phase, including after awaiting
    // termination. Do not hold a synchronous filesystem lock across await.
    const mutate = <T>(write: () => T): T => opts.verifyInventory
      ? this.withDeletionInventoryLock(write)
      : write();
    const pending = mutate(() => {
      const record = this.mutable(id);
      if (tunnelMayBeExecuting(record.openAiTunnel)) {
        throw new Error('OPENAI_TUNNEL_TRANSITION_UNSUPPORTED');
      }
      // A restart may have converted STOPPING to FAILED while retaining an
      // old process PID. NEVER treat either state as proof of termination.
      if (record.state === 'stopped' || record.state === 'failed' ||
          record.state === 'stopping') {
        if (record.pid !== undefined && this.isAliveFn(record.pid)) {
          throw new Error('FLEET_PROFILE_STOP_UNVERIFIED');
        }
        if (record.pid === undefined && (record.sessionId !== undefined ||
            record.leaseId !== undefined || normalStopUnverified(record))) {
          throw new Error('FLEET_PROFILE_STOP_UNVERIFIED');
        }
        if (record.pid !== undefined || record.state === 'stopping' ||
            record.lastError?.startsWith('FLEET_PROFILE_STOP_UNVERIFIED')) {
          this.settleInstanceStopped(record, undefined);
        }
        return undefined;
      }
      if (record.state !== 'running' && record.state !== 'starting') {
        throw new Error('FLEET_PROFILE_STOP_UNVERIFIED');
      }
      const originalPid = record.pid;
      const originalSession = record.sessionId;
      const originalLease = record.leaseId;
      // A session without a PID cannot be independently proven terminated.
      if (originalPid === undefined || originalSession === undefined || !this.stopFn) {
        record.state = 'stopping';
        record.lastError = 'FLEET_PROFILE_STOP_UNVERIFIED';
        this.persist();
        throw new Error('FLEET_PROFILE_STOP_UNVERIFIED');
      }
      // Publish the durable STOPPING fence *before* sending a stop signal.
      // Using stop() here would mark a sandbox child "stopped" immediately
      // without waiting for its PID, exposing a concurrent start race.
      record.state = 'stopping';
      record.lastError = 'FLEET_PROFILE_STOP_PENDING';
      this.touch(record);
      this.persist();
      this.releaseManagedAuthority(record.id);
      return { originalPid, originalSession, originalLease };
    });
    if (!pending) return;
    const { originalPid, originalSession, originalLease } = pending;
    try {
      this.stopFn!(originalSession);
    } catch {
      // A failed supervisor signal is not proof of exit. The PID check below
      // is still authoritative and either converges or fails closed.
    }
    // Monotonic loop bound must not depend on Fleet's injected event clock:
    // test clocks and clock adjustments can otherwise extend a stop forever.
    const start = performance.now();
    while (this.isAliveFn(originalPid) && performance.now() - start < timeoutMs) {
      await new Promise<void>(resolve => setTimeout(resolve, 25));
    }
    mutate(() => {
      const latestRecord = this.mutable(id);
      // A second in-process mutation must not transfer the stopped result
      // from the old process to a new generation, even on the ordinary
      // profile-transition path without the optional deletion inventory lock.
      if (latestRecord.state !== 'stopping' || latestRecord.pid !== originalPid ||
          latestRecord.sessionId !== originalSession || latestRecord.leaseId !== originalLease) {
        throw new Error('FLEET_PROFILE_STOP_UNVERIFIED');
      }
      if (this.isAliveFn(originalPid)) {
        latestRecord.lastError = 'FLEET_PROFILE_STOP_UNVERIFIED';
        this.touch(latestRecord);
        this.persist();
        throw new Error('FLEET_PROFILE_STOP_UNVERIFIED');
      }
      this.settleInstanceStopped(latestRecord, undefined);
    });
  }

  setAuth(id: string, input: Parameters<FleetManager['setAuthUnlocked']>[1]): ReturnType<FleetManager['setAuthUnlocked']> {
    return this.withFleetProfileLock(id, () => this.setAuthUnlocked(id, input));
  }

  private setAuthUnlocked(
    id: string,
    input: { mode: FleetAuthMode; allowPublicNoAuth?: boolean; apiKey?: string; oauth?: Partial<FleetOAuthConfig> },
  ): { instance: FleetInstance; token?: string; apiKey?: string; restartRequired: boolean } {
    const record = this.mutable(id);
    if (tunnelStopUnverified(record.openAiTunnel)) throw new Error(TUNNEL_STOP_UNVERIFIED);
    this.assertHostAuthorityQuiescent(record);
    if (!(FLEET_AUTH_MODES as readonly string[]).includes(input.mode)) {
      throw new Error(`Unknown auth mode: ${input.mode} (allowed: ${FLEET_AUTH_MODES.join(', ')})`);
    }
    let credential: string | undefined;
    let token: string | undefined;
    let apiKey: string | undefined;
    let oauth: FleetOAuthConfig | undefined;
    if (input.mode === 'token') {
      token = generateToken();
      credential = token;
    } else if (input.mode === 'api-key') {
      apiKey = input.apiKey?.trim() || generateApiKey();
      credential = apiKey;
    } else if (input.mode === 'oauth') {
      oauth = normalizeOauth(input.oauth);
    }

    const allowPublicNoAuth = input.mode === 'none' && input.allowPublicNoAuth === true;
    if (input.mode === 'none' && record.terminalExecution === 'trusted-host' && !allowPublicNoAuth) {
      throw new Error('Cannot disable authentication while trusted host execution is enabled.');
    }
    record.authMode = input.mode;
    if (allowPublicNoAuth) record.allowPublicNoAuth = true;
    else delete record.allowPublicNoAuth;
    if (oauth) record.oauth = oauth;
    else delete record.oauth;
    if (credential) record.tokenSha256 = sha256(credential);
    else delete record.tokenSha256;
    writeFileSync(this.configPathFor(id), instanceConfigYaml(record, credential), { mode: 0o600 });
    this.touch(record);
    this.persist();
    return {
      instance: cloneInstance(record),
      ...(token ? { token } : {}),
      ...(apiKey ? { apiKey } : {}),
      restartRequired: record.state === 'running' || record.state === 'starting',
    };
  }

  /**
   * Read the primary static credential stored in the mode-0600 Fleet YAML so
   * owner-authenticated Dashboard Web-MCP connection endpoints can derive
   * Built-in OAuth 2.0 & Secret-Path URL credentials without exposing the raw token.
   */
  readPrimaryCredentialForOwner(id: string): string | undefined {
    const record = this.mutable(id);
    if (record.authMode !== 'token' && record.authMode !== 'api-key') return undefined;
    try {
      const yaml = readFileSync(this.configPathFor(id), 'utf8');
      const match = record.authMode === 'token'
        ? /^ {4}token: ("(?:[^"\\]|\\.)*")$/m.exec(yaml)
        : /^ {6}- ("(?:[^"\\]|\\.)*")$/m.exec(yaml);
      if (!match?.[1]) return undefined;
      const parsed = JSON.parse(match[1]) as unknown;
      if (typeof parsed !== 'string' || !parsed) return undefined;
      if (record.tokenSha256 && sha256(parsed) !== record.tokenSha256) return undefined;
      return parsed;
    } catch {
      return undefined;
    }
  }

  rotateToken(id: string): { instance: FleetInstance; token: string; restartRequired: boolean } {
    const record = this.mutable(id);
    if (record.authMode !== 'token') {
      throw new Error(`Instance ${id} uses authMode=${record.authMode}; rotate-token only applies to token auth.`);
    }
    const updated = this.setAuth(id, { mode: 'token' });
    return { instance: updated.instance, token: updated.token!, restartRequired: updated.restartRequired };
  }

  rotateCredential(id: string): {
    instance: FleetInstance;
    kind: 'token' | 'api-key';
    credential: string;
    restartRequired: boolean;
  } {
    const record = this.mutable(id);
    if (record.authMode !== 'token' && record.authMode !== 'api-key') {
      throw new Error(`Instance ${id} has no rotatable static credential (authMode=${record.authMode}).`);
    }
    const updated = this.setAuth(id, { mode: record.authMode });
    const credential = record.authMode === 'token' ? updated.token : updated.apiKey;
    if (!credential) throw new Error('Credential rotation failed to issue a credential.');
    return {
      instance: updated.instance,
      kind: record.authMode,
      credential,
      restartRequired: updated.restartRequired,
    };
  }

  startOpenAiTunnel(
    id: string,
    input: { tunnelId: string; apiKeyEnv?: string; oauth?: boolean; apiKey?: string },
  ): FleetInstance {
    return this.withFleetProfileLock(id, () => this.startOpenAiTunnelUnlocked(id, input));
  }

  /** Network-facing start checks the assigned loopback port before creating a
   * tunnel intent. Once the probe socket is released, another process can still
   * win the bind; the existing supervisor/termination fences handle that case. */
  async startOpenAiTunnelWithAvailablePort(
    id: string,
    input: Parameters<FleetManager['startOpenAiTunnel']>[1],
    revalidateScope: (projectPath: string) => void,
  ): Promise<FleetInstance> {
    const observed = this.withFleetProfileLock(id, () => {
      const record = this.mutable(id);
      revalidateScope(record.projectPath);
      return { port: record.port, projectPath: record.projectPath, inventory: this.persistedInventorySnapshot };
    });
    if (!await this.checkPortAvailability(observed.port, id)) {
      throw new Error(`FLEET_PORT_BUSY: MCP port ${observed.port} is in use. Choose another MCP port before starting the tunnel. No listener was stopped.`);
    }
    return this.withFleetProfileLock(id, () => {
      const record = this.mutable(id);
      if (this.persistedInventorySnapshot !== observed.inventory ||
          record.port !== observed.port || record.projectPath !== observed.projectPath) {
        throw new Error('FLEET_INVENTORY_STALE_WRITER');
      }
      revalidateScope(observed.projectPath);
      return this.startOpenAiTunnelUnlocked(id, input);
    });
  }

  private startOpenAiTunnelUnlocked(
    id: string,
    input: { tunnelId: string; apiKeyEnv?: string; oauth?: boolean; apiKey?: string },
  ): FleetInstance {
    const record = this.mutable(id);
    if (record.state === 'running' || record.state === 'starting' || record.state === 'stopping') {
      throw new Error(`Stop instance ${id} before starting its OpenAI tunnel supervisor.`);
    }
    if (record.terminalExecution === 'trusted-host' &&
        (record.pid !== undefined || record.sessionId !== undefined || record.leaseId !== undefined || normalStopUnverified(record))) {
      throw new Error(`Instance ${id} cannot start its OpenAI tunnel while execution termination is unverified.`);
    }
    if (record.openAiTunnel?.state === 'running' || record.openAiTunnel?.state === 'starting') {
      throw new Error(`OpenAI tunnel for ${id} is already ${record.openAiTunnel.state}.`);
    }
    if (tunnelStopUnverified(record.openAiTunnel) || record.openAiTunnel?.sessionId !== undefined) {
      throw new Error(`OpenAI tunnel for ${id} cannot start while supervisor termination is unverified.`);
    }
    // The tunnel supervisor spawns a second MCP server (not the local Fleet
    // process). Revalidate scoped host permission before inheriting its YAML.
    this.assertSavedProfile(record);
    if (record.terminalExecution === 'trusted-host' && this.requiresTrustedHostGrant(record)) {
      const consent = this.trustedHostConsent ?? this.consentResolver?.();
      if (!consent) throw new Error('TRUSTED_HOST_CONSENT_REQUIRED');
      consent.assertAuthorized(record.id, {
        toolsPreset: record.toolsPreset,
        policyMode: record.policyMode,
        terminalExecution: 'trusted-host',
      });
    }
    const tunnelId = input.tunnelId.trim();
    if (!OPENAI_TUNNEL_ID_RE.test(tunnelId)) {
      throw new Error('OpenAI tunnel ID must be tunnel_ followed by 32 lowercase hexadecimal characters.');
    }
    const apiKeyEnv = (input.apiKeyEnv?.trim() || 'CONTROL_PLANE_API_KEY');
    if (!ENV_NAME_RE.test(apiKeyEnv)) throw new Error('apiKeyEnv must be a valid environment variable name.');
    // A key pasted in Mission Control (stored on the record; fleet.json is
    // written 0600) satisfies the check when the env var itself was not
    // exported. Pasting again replaces the stored copy.
    const pastedKey = input.apiKey === undefined ? undefined : normalizeOpenAiRuntimeFileKey(input.apiKey);
    const savedKey = record.openAiTunnel?.apiKey;
    const apiKey = pastedKey || (savedKey && normalizeOpenAiRuntimeFileKey(savedKey));
    const envKey = process.env[apiKeyEnv];
    if (input.apiKey && pastedKey !== undefined) assertOpenAiRuntimeKey(pastedKey);
    if (envKey) assertOpenAiRuntimeKey(envKey);
    else if (apiKey) assertOpenAiRuntimeKey(apiKey);
    if (!envKey && !apiKey) {
      throw new Error(
        `Environment variable ${apiKeyEnv} is not set in the Mission Control process and no key is saved. Restart control with that variable exported, or paste the key in the OpenAI tunnel dialog.`,
      );
    }
    this.assertSpawnReady();
    // Reap a fingerprint-verified orphan supervisor from a previous plane life
    // before minting the new tunnel record (the fingerprint needs the old one).
    this.runtimeProof.invalidate(id);
    this.reapTunnelOrphan(record);
    const previousTunnel = record.openAiTunnel;
    const previousUpdatedAt = record.updatedAt;
    const oauth = input.oauth ?? record.authMode === 'oauth';
    const leaseId = `lse_${randomUUID().slice(0, 12)}`;
    const timestamp = new Date(this.now()).toISOString();
    const stagedKey = !envKey && apiKey ? this.stageOpenAiTunnelKeyFile(record.id, apiKey) : undefined;
    record.openAiTunnel = {
      tunnelId,
      apiKeyEnv,
      ...(apiKey ? { apiKey } : {}),
      ...(stagedKey ? { apiKeyFile: stagedKey.file } : {}),
      oauth,
      state: 'starting',
      leaseId,
      updatedAt: timestamp,
    };
    record.updatedAt = timestamp;
    const intent = record.openAiTunnel;
    let persisted = false;
    try {
      this.persist();
      persisted = true;
      if (stagedKey) renameSync(stagedKey.temporary, stagedKey.file);
    } catch (error) {
      // The supervisor has not spawned. Preserve the old key inode and restore
      // only this record, using the same guarded inventory writer as startup.
      if (previousTunnel) record.openAiTunnel = previousTunnel;
      else delete record.openAiTunnel;
      record.updatedAt = previousUpdatedAt;
      try {
        if (persisted) this.persist();
      } catch (rollbackError) {
        // Disk still has the start intent; keep the same fence in memory.
        record.openAiTunnel = intent;
        record.updatedAt = timestamp;
        throw rollbackError;
      } finally {
        if (stagedKey) rmSync(stagedKey.temporary, { force: true });
      }
      throw error;
    }

    try {
      // A stored key is delivered through a per-instance 0600 key file the
      // supervisor reads once at startup (--api-key-file) — never argv, never
      // the child env, where /proc/<pid>/environ would expose it for the
      // supervisor's whole lifetime. An exported env var always wins over
      // the stored copy (then no file is written).
      const env: Record<string, string> = { FOLDERFORGE_LEASE_ID: leaseId };
      const session = this.spawnFn!(
        this.openAiTunnelCommand(record, record.openAiTunnel),
        record.projectPath,
        env,
      );
      record.openAiTunnel.state = 'running';
      record.openAiTunnel.sessionId = session.sessionId;
      if (session.pid !== undefined) record.openAiTunnel.pid = session.pid;
      record.openAiTunnel.updatedAt = new Date(this.now()).toISOString();
      if (this.onExitFn) {
        this.onExitFn(session.sessionId, () =>
          this.handleOpenAiTunnelExit(id, session.sessionId, leaseId),
        );
      }
    } catch (error) {
      // An exit-subscription failure can occur AFTER spawn returned a
      // supervisor session. Preserve that identity and deny reconfiguration
      // until termination is verified, even when spawn supplied no PID.
      const spawned = record.openAiTunnel.sessionId !== undefined;
      record.openAiTunnel.state = spawned ? 'stopping' : 'failed';
      record.openAiTunnel.lastError = spawned ? TUNNEL_STOP_UNVERIFIED :
        (error instanceof Error ? error.message : String(error));
      record.openAiTunnel.updatedAt = new Date(this.now()).toISOString();
      this.persist();
      throw error;
    }
    this.touch(record);
    this.persist();
    return cloneInstance(record);
  }

  stopOpenAiTunnel(id: string): FleetInstance {
    // Refuse stale writers before publishing STOPPING or signaling a child.
    return this.withDeletionInventoryLock(() => this.stopOpenAiTunnelUnlocked(id));
  }

  private stopOpenAiTunnelUnlocked(id: string): FleetInstance {
    const record = this.mutable(id);
    const tunnel = record.openAiTunnel;
    if (!tunnel || (tunnel.state === 'stopped' && !tunnelMayBeExecuting(tunnel))) {
      return cloneInstance(record);
    }
    if (tunnel.lastError === TUNNEL_CHILD_EXIT_RETAINED) {
      // The supervisor PID alone cannot certify its children terminated.
      throw new Error(TUNNEL_CHILD_EXIT_RETAINED);
    }
    if (tunnelMayBeExecuting(tunnel)) {
      // Persist the fence before the signal, so a crash cannot turn the old
      // supervisor into a falsely stopped or reusable record.
      tunnel.state = 'stopping';
      tunnel.lastError = TUNNEL_STOP_UNVERIFIED;
      tunnel.updatedAt = new Date(this.now()).toISOString();
      this.touch(record);
      this.persist();
      if (tunnel.sessionId && this.stopFn) {
        try {
          this.stopFn(tunnel.sessionId);
        } catch {
          // Stop acknowledgement/failure alone proves nothing about PID exit.
        }
      } else if (tunnel.sessionId === undefined && tunnel.pid !== undefined &&
          this.isAliveFn(tunnel.pid)) {
        // Reap only THIS fingerprint-verified orphan, never a normal Fleet
        // child or an unidentified/reused supervisor PID.
        const cmdline = this.cmdlineFn(tunnel.pid);
        if (cmdline !== undefined &&
            ['--openai-tunnel', tunnel.tunnelId, record.projectPath].every(part => cmdline.includes(part))) {
          this.reapVerifiedOrphan(tunnel.pid);
        }
      }
      if (tunnel.pid === undefined || this.isAliveFn(tunnel.pid)) {
        return cloneInstance(record);
      }
    }
    this.settleOpenAiTunnelStopped(record, tunnel);
    return cloneInstance(record);
  }

  private settleOpenAiTunnelStopped(record: FleetInstance, tunnel: FleetOpenAiTunnel): void {
    const before = { ...tunnel };
    const updatedAt = record.updatedAt;
    tunnel.state = 'stopped';
    delete tunnel.sessionId;
    delete tunnel.pid;
    delete tunnel.leaseId;
    delete tunnel.lastError;
    tunnel.updatedAt = new Date(this.now()).toISOString();
    this.touch(record);
    try {
      this.persist();
    } catch (error) {
      // A failed state commit cannot erase the in-memory fence or identity.
      // Restore exactly the record this manager held; never adopt disk state.
      record.openAiTunnel = before;
      record.updatedAt = updatedAt;
      throw error;
    }
  }

  /**
   * Control-plane shutdown path: stop every instance and tunnel supervisor,
   * and reap any fingerprint-verified orphan left by a previous plane life.
   * Best-effort per record so one bad stop never blocks the rest.
   */
  shutdownAll(): void {
    // A Fleet runtime can use the control root itself. Its separate manager
    // must not write a stale inventory over the parent's STOPPING fence when
    // the parent signals it. An empty manager never has state to flush.
    if (this.instances.length === 0) return;
    try {
      this.withDeletionInventoryLock(() => {
        for (const record of this.instances) {
          // Do not erase the observed generation by manufacturing a stop
          // during normal plane shutdown. No session or PID is skipped.
          if (!this.managedAuthorities.has(record.id) && record.pid === undefined &&
              record.sessionId === undefined && record.openAiTunnel?.pid === undefined &&
              record.openAiTunnel?.sessionId === undefined && this.runtimeProof.pending(record)) continue;
          try {
            this.stop(record.id);
          } catch {
            // Converge: remaining instances still get their stop.
          }
          try {
            this.stopOpenAiTunnelUnlocked(record.id);
          } catch {
            // Converge: remaining instances still get their stop.
          }
        }
        this.persist();
      });
    } catch (error) {
      // The runtime's ProcessManager shutdown backstop still stops its own
      // sessions. Never signal or persist a stale Fleet inventory.
      const reason = error instanceof Error ? error.message : '';
      if (reason === 'FLEET_INVENTORY_STALE_WRITER' || reason === 'FLEET_PROFILE_BUSY') {
        logger.warn({ reason: reason === 'FLEET_PROFILE_BUSY' ? reason : 'FLEET_INVENTORY_STALE_WRITER' },
          'Fleet inventory shutdown skipped; another writer owns the current state');
        return;
      }
      throw error;
    }
  }

  openAiTunnelLogs(id: string): string {
    const record = this.mutable(id);
    const tunnel = record.openAiTunnel;
    if (!tunnel) return '';
    if (tunnel.lastError === TUNNEL_CHILD_EXIT_RETAINED) return TUNNEL_CHILD_EXIT_RETAINED;
    if (!tunnel.sessionId) {
      if (tunnel.state !== 'failed' || !tunnel.lastError) return '';
      const diagnosis = tunnelCrashMessage(tunnel.lastError, record.port);
      return diagnosis === tunnel.lastError ? diagnosis : '';
    }
    return this.safeTunnelOutput(tunnel, this.readExitOutput(tunnel.sessionId));
  }

  assertDestroyable(id: string): void {
    const record = this.mutable(id);
    if (record.state !== 'stopped' && record.state !== 'failed') {
      throw new Error(`Stop instance ${id} before destroying it (state: ${record.state}).`);
    }
    if (
      record.openAiTunnel &&
      record.openAiTunnel.state !== 'stopped' &&
      record.openAiTunnel.state !== 'failed'
    ) {
      throw new Error(`Stop the OpenAI tunnel for ${id} before destroying the instance.`);
    }
    if (record.sessionId !== undefined || (record.pid !== undefined && this.isAliveFn(record.pid)) ||
        record.lastError?.includes('STOP_UNVERIFIED') || record.lastError?.includes('STOP_UNCERTAIN') || record.lastError?.includes('EXECUTION_UNCERTAIN') ||
        tunnelMayBeExecuting(record.openAiTunnel)) {
      throw new Error('Fleet termination has not been verified; Fleet retained.');
    }
    if (record.openAiTunnel && !this.hasVerifiedRuntimeRecovery(id)) {
      throw new Error('OpenAI tunnel teardown is not verified; Fleet retained.');
    }
  }

  /** Refuse deletion if another manager has changed any persisted record. */
  assertDeletionInventoryCurrent(): void {
    this.assertEnabled();
    let raw: string;
    try { raw = readFileSync(this.statePath, 'utf8'); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new Error('FLEET_INVENTORY_STALE_WRITER');
      throw error;
    }
    const saved = JSON.parse(raw) as PersistedFleetState;
    if (saved.schemaVersion !== 1 || !Array.isArray(saved.instances) ||
        JSON.stringify(saved.instances) !== this.persistedInventorySnapshot) {
      throw new Error('FLEET_INVENTORY_STALE_WRITER');
    }
  }

  // The full persisted inventory CAS is stronger than the profile-only
  // comparison against a normalized in-memory record. Use the SAME writer
  // lock at every deletion phase without the redundant cache comparison.
  private withDeletionInventoryLock<T>(action: () => T): T {
    this.assertEnabled();
    return this.profileTransaction.runGuardedMutation(() => {
      this.assertDeletionInventoryCurrent();
      return action();
    });
  }

  destroy(id: string, beforeDelete?: () => void): { destroyed: string } {
    return this.withDeletionInventoryLock(() => {
      this.assertDestroyable(id);
      beforeDelete?.();
      // Only unlink exact managed files; never traverse the Fleet project path.
      const unlinkManaged = (path: string) => {
        try { unlinkSync(path); } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        }
      };
      const oldInstances = this.instances;
      this.instances = this.instances.filter(instance => instance.id !== id);
      // Preserve the record on write failure; do not delete its credentials
      // first. If cleanup fails, restore the record for a visible retry.
      try {
        this.persist();
      } catch (error) {
        this.instances = oldInstances;
        throw error;
      }
      try {
        this.runtimeProof.invalidate(id);
        unlinkManaged(this.openAiTunnelKeyPathFor(id));
        unlinkManaged(this.configPathFor(id));
      } catch (error) {
        this.instances = oldInstances;
        this.persist();
        throw error;
      }
      return { destroyed: id };
    });
  }

  logs(id: string): string {
    const record = this.mutable(id);
    if (!record.sessionId || !this.readFn) return '';
    return this.readFn(record.sessionId);
  }

  /** Probe one normal instance: state, pid liveness, and HTTP responsiveness. */
  async health(id: string): Promise<FleetHealth> {
    const record = this.mutable(id);
    const pidAlive = record.pid !== undefined ? this.isAliveFn(record.pid) : false;
    const endpointOk = record.state === 'running' ? await this.probeFn(record.port) : false;
    return {
      id: record.id,
      state: record.state,
      pidAlive,
      endpointOk,
      healthy: record.state === 'running' && pidAlive && endpointOk,
    };
  }

  /** Restart a normal instance: graceful stop followed by start. */
  restart(id: string): FleetInstance {
    this.stop(id);
    return this.start(id);
  }

  /** Enable or disable automatic restart after an unexpected normal-instance exit. */
  /** Prevent a legacy setter from overwriting another process's committed
   * Fleet tuple. The same exclusive lock fences the PREPARED/COMMITTED window.
   * Scope comparison intentionally excludes in-memory runtime-only fields.
   */
  private withFleetProfileLock<T>(id: string, action: () => T): T {
    this.assertEnabled();
    return this.profileTransaction.runGuardedMutation(() => {
      const saved = JSON.parse(readFileSync(this.statePath, 'utf8')) as PersistedFleetState;
      const recorded = saved.instances.find((item) => item.id === id);
      const cached = this.instances.find((item) => item.id === id);
      const fingerprint = (value: FleetInstance) => JSON.stringify([
        value.toolsPreset, value.policyMode, value.terminalExecution,
        value.authMode, value.allowPublicNoAuth, value.updatedAt, value.autoRestart, value.tokenSha256,
        value.oauth, value.projectPath, value.workspaceReattached,
      ]);
      if (!cached) throw new Error(`Unknown fleet instance: ${id}`);
      if (!recorded || fingerprint(recorded) !== fingerprint(cached)) {
        throw new Error('FLEET_PROFILE_STALE_WRITER');
      }
      this.assertDeletionInventoryCurrent();
      return action();
    });
  }

  /** Explicitly refresh an inactive controller before the operator retries.
   * Never run a mutation or reauthorize an action on the operator's behalf. */
  reloadPassiveInventory(): { instances: FleetInstance[] } {
    this.assertEnabled();
    return this.profileTransaction.readInventoryForPassiveReload(raw => {
      const next = reconcilePassiveFleetInventory(this.instances, this.persistedInventorySnapshot, raw, {
        toolsPresets: FLEET_TOOLS_PRESETS, policyModes: FLEET_POLICY_MODES, authModes: FLEET_AUTH_MODES,
      });
      const instances = next.instances.map(record => publicFleetInstance(cloneInstance(record)));
      this.instances = next.instances;
      this.persistedInventorySnapshot = next.observedSnapshot;
      return { instances };
    });
  }

  /** Hold the requested socket across the synchronous, journaled commit.
   * Never signal or contact a listener occupying the previous endpoint. */
  async updatePort(
    id: string, port: number, expectedPort: number, revalidateOwner: () => boolean,
  ): Promise<FleetInstance> {
    this.assertEnabled();
    this.validatePortNumber(port);
    this.validatePortNumber(expectedPort);
    const current = this.getCurrentForAuthorization(id);
    if (current.port !== expectedPort) throw new Error('FLEET_INVENTORY_STALE_WRITER');
    if (this.portAssigned(port, id)) throw new Error('FLEET_PORT_BUSY');
    const reservation = await this.reserveLoopbackPort(port);
    if (!reservation) throw new Error('FLEET_PORT_BUSY');
    try {
      const cached = this.instances.find(item => item.id === id);
      if (!cached || JSON.stringify(cached) !== JSON.stringify(current)) throw new Error('FLEET_AUTHORITY_STALE');
      const updatedAt = new Date(this.now()).toISOString();
      const updated = this.profileTransaction.commitPort(
        id, this.persistedInventorySnapshot, expectedPort, port, updatedAt,
        (record, yaml) => {
          if (JSON.stringify(record) !== JSON.stringify(cached)) throw new Error('FLEET_AUTHORITY_STALE');
          // A legacy supervisor's stopped/failed status does not attest the
          // exit of its children. Do not move that endpoint or erase evidence.
          const recovered = this.hasVerifiedRuntimeRecovery(id);
          if (record.openAiTunnel !== undefined && !recovered) throw new Error('FLEET_TUNNEL_TEARDOWN_UNVERIFIED');
          if (record.state !== 'stopped' || record.pid !== undefined || record.sessionId !== undefined ||
              record.leaseId !== undefined || this.managedAuthorities.has(id) ||
              /UNVERIFIED|UNCERTAIN|STOP_PENDING|RECOVERY_REQUIRED/.test(record.lastError ?? '')) {
            throw new Error('FLEET_PORT_NOT_QUIESCENT');
          }
          // Reject customized YAML instead of rewriting or logging credentials.
          // A legacy policy change can leave a prior valid default in the file.
          let credential: string | undefined;
          if (record.authMode === 'token' || record.authMode === 'api-key') {
            const match = record.authMode === 'token'
              ? /^ {4}token: ("(?:[^"\\]|\\.)*")$/m.exec(yaml)
              : /^ {6}- ("(?:[^"\\]|\\.)*")$/m.exec(yaml);
            try { credential = match ? JSON.parse(match[1]!) as string : undefined; }
            catch { throw new Error('UNMANAGED_FLEET_YAML'); }
            if (!credential || sha256(credential) !== record.tokenSha256) throw new Error('UNMANAGED_FLEET_YAML');
          }
          if (!FLEET_POLICY_MODES.some(policyMode => instanceConfigYaml({ ...record, policyMode }, credential) === yaml)) {
            throw new Error('UNMANAGED_FLEET_YAML');
          }
          if (!revalidateOwner()) return false;
          if (recovered) this.runtimeProof.preparePort(record, yaml, port, updatedAt);
          return true;
        },
      );
      Object.assign(cached, updated);
      this.recordProfileCommit(updated);
      return this.runtimeView(updated);
    } finally {
      await this.releaseLoopbackPort(reservation);
    }
  }

  setAutoRestart(id: string, enabled: boolean): FleetInstance {
    return this.withFleetProfileLock(id, () => {
      const record = this.mutable(id);
      record.autoRestart = enabled;
      this.touch(record);
      this.persist();
      return cloneInstance(record);
    });
  }

  setToolsPreset(id: string, preset: string): FleetInstance {
    return this.withFleetProfileLock(id, () => {
      if (!(FLEET_TOOLS_PRESETS as readonly string[]).includes(preset)) {
        throw new Error(`Invalid tools preset: ${preset} (expected one of ${FLEET_TOOLS_PRESETS.join(', ')}).`);
      }
      const record = this.mutable(id);
      if (tunnelStopUnverified(record.openAiTunnel)) throw new Error(TUNNEL_STOP_UNVERIFIED);
      if (record.terminalExecution === 'trusted-host' && record.toolsPreset !== preset &&
          (record.toolsPreset === 'vibe-lite' || preset === 'vibe-lite')) {
        throw new Error('TRUSTED_HOST_CONSENT_REQUIRED');
      }
      if (record.toolsPreset !== preset) this.assertHostAuthorityQuiescent(record);
      record.toolsPreset = preset;
      this.touch(record);
      this.persist();
      return cloneInstance(record);
    });
  }

  setPolicyMode(id: string, mode: string): FleetInstance {
    return this.withFleetProfileLock(id, () => {
      if (!(FLEET_POLICY_MODES as readonly string[]).includes(mode)) {
        throw new Error(`Invalid policy mode: ${mode} (expected one of ${FLEET_POLICY_MODES.join(', ')}).`);
      }
      const record = this.mutable(id);
      if (tunnelStopUnverified(record.openAiTunnel)) throw new Error(TUNNEL_STOP_UNVERIFIED);
      if (record.terminalExecution === 'trusted-host' && record.toolsPreset === 'vibe-lite' &&
          record.policyMode !== mode) {
        throw new Error('TRUSTED_HOST_CONSENT_REQUIRED');
      }
      if (record.policyMode !== mode) this.assertHostAuthorityQuiescent(record);
      record.policyMode = mode;
      // Strip the retired escape hatch whenever the record is touched.
      delete record.allowCriticalInDanger;
      this.touch(record);
      this.persist();
      return cloneInstance(record);
    });
  }

  setTerminalExecution(id: string, profile: FleetTerminalExecution): FleetInstance {
    return this.withFleetProfileLock(id, () => {
      if (profile !== 'sandbox-required' && profile !== 'trusted-host') {
        throw new Error('Invalid Fleet terminal execution profile.');
      }
      const record = this.mutable(id);
      if (tunnelStopUnverified(record.openAiTunnel)) throw new Error(TUNNEL_STOP_UNVERIFIED);
      if (profile === 'trusted-host' && record.toolsPreset === 'vibe-lite') {
        throw new Error('TRUSTED_HOST_CONSENT_REQUIRED');
      }
      if (profile === 'sandbox-required' && record.terminalExecution === 'trusted-host' &&
          record.toolsPreset === 'vibe-lite' &&
          (record.state !== 'stopped' || record.pid !== undefined || record.sessionId !== undefined ||
           record.lastError?.includes('STOP_UNCERTAIN') || record.lastError?.startsWith(RESTART_STOP_UNVERIFIED) ||
           (record.openAiTunnel !== undefined &&
             (record.openAiTunnel.state !== 'stopped' || record.openAiTunnel.pid !== undefined ||
              record.openAiTunnel.sessionId !== undefined)))) {
        // Do not hide a still-running or unverified host child from the consent
        // monitor by changing only the desired profile.
        throw new Error('TRUSTED_HOST_CONSENT_REQUIRED');
      }
      if (record.terminalExecution !== profile) this.assertHostAuthorityQuiescent(record, profile);
      if (profile === 'trusted-host' && !this.allowTrustedHostExecution) {
        throw new Error('Trusted host execution requires operator startup opt-in: terminal.sandbox.mode=process and requireInDanger=false.');
      }
      if (profile === 'trusted-host' && record.authMode === 'none' && record.allowPublicNoAuth !== true) {
        throw new Error('Trusted host execution requires authenticated MCP access.');
      }
      const file = this.configPathFor(id);
      const original = readFileSync(file, 'utf8');
      const marker = '# Fleet-managed terminal execution profile';
      const at = original.indexOf(marker);
      if (at < 0 && /^terminal:/m.test(original)) {
        throw new Error('Refusing to replace an unmanaged terminal configuration.');
      }
      const block = [
        marker,
        'terminal:',
        '  sandbox:',
        '    mode: process',
        `    requireInDanger: ${profile === 'trusted-host' ? 'false' : 'true'}`,
        '',
      ].join('\n');
      const next = (at >= 0 ? original.slice(0, at) : original.trimEnd() + '\n\n') + block;
      const temp = `${file}.${randomUUID().slice(0, 8)}.tmp`;
      writeFileSync(temp, next, { mode: 0o600 });
      renameSync(temp, file);
      record.terminalExecution = profile;
      this.touch(record);
      this.persist();
      return cloneInstance(record);
    });
  }

  /**
   * @deprecated Compatibility no-op. Touching this setting removes any legacy
   * persisted field; danger mode itself controls autonomous execution.
   */
  setAllowCriticalInDanger(id: string, _allow: boolean): FleetInstance {
    return this.withFleetProfileLock(id, () => {
      const record = this.mutable(id);
      delete record.allowCriticalInDanger;
      this.touch(record);
      this.persist();
      return cloneInstance(record);
    });
  }

  private handleExit(id: string, sessionId: string, leaseId?: string): void {
    const record = this.instances.find((instance) => instance.id === id);
    if (!record || record.sessionId !== sessionId) return;
    // Lease fencing: an exit callback from a previous start generation must
    // never touch the state of the current one.
    if (leaseId !== undefined && record.leaseId !== leaseId) return;
    this.releaseManagedAuthority(id);
    if (record.state !== 'running') return;
    record.state = 'failed';
    const portBusy = this.exitLogMatches(sessionId, EADDRINUSE_RE);
    if (portBusy) {
      record.lastError = `Port ${record.port} is already in use by a process this control plane does not manage. Free the port (or assign another) and start again.`;
    } else {
      const fatalReason = this.exitFatalReason(sessionId);
      record.lastError = fatalReason
        ? `Process exited unexpectedly: ${fatalReason}`
        : 'Process exited unexpectedly.';
    }
    delete record.sessionId;
    delete record.pid;
    delete record.leaseId;
    this.touch(record);
    this.persist();
    if (!record.autoRestart) return;
    // A busy port is a deterministic failure: restarting would only flap.
    if (portBusy) return;
    const last = this.lastAutoRestart.get(id) ?? 0;
    if (this.now() - last < this.autoRestartCooldownMs) return;
    this.lastAutoRestart.set(id, this.now());
    try {
      this.start(id);
    } catch {
      // start() captures the failure.
    }
  }

  private handleOpenAiTunnelExit(id: string, sessionId: string, leaseId?: string): void {
    const record = this.instances.find((instance) => instance.id === id);
    const tunnel = record?.openAiTunnel;
    if (!record || !tunnel || tunnel.sessionId !== sessionId) return;
    // Lease fencing: an exit callback from a previous start generation must
    // never touch the state of the current one.
    if (leaseId !== undefined && tunnel.leaseId !== leaseId) return;
    const output = this.readExitOutput(sessionId);
    if ((tunnel.state === 'running' || tunnel.state === 'stopping') && reportsUnverifiedTunnelChildExit(output)) {
      const retain = () => {
        tunnel.state = 'stopping';
        tunnel.lastError = TUNNEL_CHILD_EXIT_RETAINED;
        tunnel.updatedAt = new Date(this.now()).toISOString();
        this.touch(record);
        this.persist();
      };
      try {
        if (this.profileTransaction.mutationLockHeld) retain();
        else this.withDeletionInventoryLock(retain);
      } catch {
        // Keep uncertainty in memory, even if another writer prevents persistence.
        tunnel.state = 'stopping';
        tunnel.lastError = TUNNEL_CHILD_EXIT_RETAINED;
        logger.warn({ id }, 'OpenAI tunnel child exit uncertainty could not persist');
      }
      return;
    }
    if (tunnel.state === 'stopping') {
      // ProcessManager.stop signals asynchronously. The matching exit event
      // can settle only the recorded supervisor PID, not its descendants.
      if (tunnel.pid === undefined || this.isAliveFn(tunnel.pid)) return;
      try {
        const settle = () => this.settleOpenAiTunnelStopped(record, tunnel);
        if (this.profileTransaction.mutationLockHeld) settle();
        else this.withDeletionInventoryLock(settle);
      } catch {
        // A concurrent owner/failed state write is not authority to overwrite
        // the record. Leave recovery to the next guarded stop/reconciliation.
        logger.warn({ id }, 'OpenAI tunnel stop settlement could not persist state');
      }
      return;
    }
    if (tunnel.state !== 'running') return;
    tunnel.state = 'failed';
    // Never copy arbitrary child output into fleet.json or public status.
    tunnel.lastError = tunnelCrashMessage(output, record.port);
    delete tunnel.sessionId;
    delete tunnel.pid;
    delete tunnel.leaseId;
    tunnel.updatedAt = new Date(this.now()).toISOString();
    this.touch(record);
    this.persist();
  }

  private readExitOutput(sessionId: string): string {
    try {
      return this.readTunnelFn?.(sessionId) ?? '';
    } catch {
      return '';
    }
  }

  private safeTunnelOutput(tunnel: FleetOpenAiTunnel, output: string): string {
    for (const key of [tunnel.apiKey, process.env[tunnel.apiKeyEnv]]) {
      if (key) output = output.split(key).join('[REDACTED]');
    }
    return new SecretPolicy().redact(redactSensitiveText(output));
  }

  /** True when the session's buffered output matches the pattern (EADDRINUSE). */
  private exitLogMatches(sessionId: string, pattern: RegExp): boolean {
    if (!this.readFn) return false;
    try {
      return pattern.test(this.readFn(sessionId));
    } catch {
      return false;
    }
  }

  /**
   * Extracts the child's fatal startup reason from its buffered output, so the
   * dashboard shows the real cause (e.g. the unauthenticated-tunnel refusal)
   * instead of a bare "Process exited unexpectedly.".
   */
  private exitFatalReason(sessionId: string): string | undefined {
    if (!this.readFn) return undefined;
    let output: string;
    try {
      output = this.readFn(sessionId);
    } catch {
      return undefined;
    }
    const lines = output.split('\n');
    for (let index = lines.length - 1; index >= 0; index -= 1) {
      const line = lines[index]!.trim();
      // The OpenAI tunnel supervisor reports fatals as plain "✗ <message>"
      // sink lines rather than pino JSON — recognize those too.
      if (line.startsWith('✗ ')) {
        const cleaned = line.slice(2).trim();
        if (cleaned.length > 0) {
          return cleaned.length > 240 ? `${cleaned.slice(0, 237)}...` : cleaned;
        }
      }
      if (!line.startsWith('{')) continue;
      try {
        const parsed = JSON.parse(line) as { level?: unknown; err?: unknown };
        const level = typeof parsed.level === 'number' ? parsed.level : 0;
        if (level >= 50 && typeof parsed.err === 'string' && parsed.err.length > 0) {
          const [firstLine] = parsed.err.split('\n');
          const cleaned = firstLine!.replace(/^Error:\s*/, '').trim();
          return cleaned.length > 240 ? `${cleaned.slice(0, 237)}...` : cleaned;
        }
      } catch {
        // Not a JSON log line; keep scanning upwards.
      }
    }
    return undefined;
  }

  /**
   * Reap the pid recorded on an instance before a fresh start. A live pid is
   * only killed when its command line fingerprints it as THIS instance's own
   * child (same generated config path and project path); anything else is a
   * foreign process and produces an actionable error instead of a kill.
   */
  private reapInstanceOrphan(record: FleetInstance): void {
    // Sessions belong to a previous plane process; they never survive a start.
    delete record.sessionId;
    const pid = record.pid;
    if (pid === undefined) return;
    if (!this.isAliveFn(pid)) {
      delete record.pid;
      delete record.leaseId;
      return;
    }
    const cmdline = this.cmdlineFn(pid);
    const ours =
      cmdline !== undefined &&
      cmdline.includes(this.configPathFor(record.id)) &&
      cmdline.includes(record.projectPath);
    if (!ours) {
      const reason =
        cmdline === undefined
          ? 'its command line cannot be verified on this platform'
          : `it is an unrelated process (${truncateCmdline(cmdline)})`;
      throw new Error(
        `Instance ${record.id} cannot start on port ${record.port}: recorded pid ${pid} is still alive but ${reason}. Refusing to kill a foreign process — free the port yourself or assign another port.`,
      );
    }
    if (!this.reapVerifiedOrphan(pid)) {
      throw new Error(
        `Instance ${record.id}: orphaned fleet process ${pid} did not die after SIGTERM+SIGKILL. Kill it manually and start again.`,
      );
    }
    delete record.pid;
    delete record.leaseId;
  }

  /** Same reap gate for an OpenAI tunnel supervisor (fingerprint: tunnel flags). */
  private reapTunnelOrphan(record: FleetInstance): void {
    const tunnel = record.openAiTunnel;
    if (!tunnel) return;
    delete tunnel.sessionId;
    const pid = tunnel.pid;
    if (pid === undefined) return;
    if (!this.isAliveFn(pid)) {
      delete tunnel.pid;
      delete tunnel.leaseId;
      return;
    }
    const cmdline = this.cmdlineFn(pid);
    const ours =
      cmdline !== undefined &&
      cmdline.includes('--openai-tunnel') &&
      cmdline.includes(tunnel.tunnelId) &&
      cmdline.includes(record.projectPath);
    if (!ours) {
      const reason =
        cmdline === undefined
          ? 'its command line cannot be verified on this platform'
          : `it is an unrelated process (${truncateCmdline(cmdline)})`;
      throw new Error(
        `OpenAI tunnel for ${record.id} cannot start: recorded supervisor pid ${pid} is still alive but ${reason}. Refusing to kill a foreign process — free it yourself first.`,
      );
    }
    if (!this.reapVerifiedOrphan(pid)) {
      throw new Error(
        `OpenAI tunnel for ${record.id}: orphaned supervisor ${pid} did not die after SIGTERM+SIGKILL. Kill it manually and start again.`,
      );
    }
    delete tunnel.pid;
    delete tunnel.leaseId;
  }

  /** Best-effort normal-child orphan reap; tunnel stop owns its own fence. */
  private reapRecordedInstanceOrphan(record: FleetInstance): void {
    const pid = record.pid;
    if (pid === undefined || !this.isAliveFn(pid)) return;
    const cmdline = this.cmdlineFn(pid);
    const parts = [this.configPathFor(record.id), record.projectPath];
    if (cmdline === undefined || !parts.every((part) => cmdline.includes(part))) return;
    this.reapVerifiedOrphan(pid);
  }

  /** Kill a fingerprint-verified orphan tree; true once the pid is gone. */
  private reapVerifiedOrphan(pid: number): boolean {
    this.killPidTreeFn(pid, false);
    if (this.waitForDeath(pid, this.reapGraceMs)) return true;
    this.killPidTreeFn(pid, true);
    return this.waitForDeath(pid, this.reapGraceMs);
  }

  /** Bounded synchronous wait for a pid to die (start/shutdown paths only). */
  private waitForDeath(pid: number, timeoutMs: number): boolean {
    const deadline = Date.now() + Math.max(0, timeoutMs);
    const signal = new Int32Array(new SharedArrayBuffer(4));
    // Wall clock, not the injectable now(): a fake clock in tests must never
    // be able to spin this loop forever.
    while (Date.now() < deadline) {
      if (!this.isAliveFn(pid)) return true;
      Atomics.wait(signal, 0, 0, 25);
    }
    return !this.isAliveFn(pid);
  }

  private mutable(id: string): FleetInstance {
    this.recoverPendingProfile();
    const record = this.instances.find((instance) => instance.id === id);
    if (!record) throw new Error(`Unknown fleet instance: ${id}`);
    return record;
  }

  /**
   * Network-facing creation owns a temporary loopback reservation until the
   * synchronous inventory commit finishes. Stopped records reserve an
   * inventory port, not a permanent OS socket: startup must still bind it.
   */
  async createWithAvailablePort(
    input: Parameters<FleetManager['createUnlocked']>[0],
    revalidateScope: () => void,
    isTunnelTarget: (port: number) => boolean,
  ): Promise<ReturnType<FleetManager['createUnlocked']>> {
    this.assertEnabled();
    const busy = new Set<number>();
    for (;;) {
      revalidateScope();
      const port = input.port ?? this.allocatePort(busy);
      if (input.port !== undefined) this.assertPort(port);
      // A stopped/failed mapping is not proof that external exposure ended.
      // Consult the current host inventory again after asynchronous bind.
      const excluded = () => {
        if (!isTunnelTarget(port)) return false;
        if (input.port !== undefined) {
          throw new Error(`Port ${port} is already referenced by a Cloudflare tunnel. Choose a different port.`);
        }
        busy.add(port);
        return true;
      };
      if (excluded()) continue;
      const reservation = await this.reserveLoopbackPort(port);
      if (!reservation) {
        if (input.port !== undefined) {
          throw new Error(`Port ${port} is already in use by another loopback listener. Choose a different port.`);
        }
        busy.add(port);
        continue;
      }
      try {
        // Another request may have committed while this probe awaited the
        // kernel. Re-read the local inventory, then apply the durable writer
        // guard in create(); never retry a stale/uncertain inventory mutation.
        if (input.port === undefined && this.portAssigned(port)) {
          busy.add(port);
          continue;
        }
        revalidateScope();
        if (excluded()) continue;
        return this.create({ ...input, port });
      } finally {
        await this.releaseLoopbackPort(reservation);
      }
    }
  }

  /** An advisory point-in-time probe, not a lease or a startup guarantee. */
  async checkPortAvailability(port: number, exceptId?: string): Promise<boolean> {
    this.assertEnabled();
    this.validatePortNumber(port);
    this.assertInventoryBeforePersist();
    if (this.portAssigned(port, exceptId)) return false;
    const reservation = await this.reserveLoopbackPort(port);
    if (!reservation) return false;
    await this.releaseLoopbackPort(reservation);
    this.assertInventoryBeforePersist();
    return !this.portAssigned(port, exceptId);
  }

  async availablePort(excluded: (port: number) => boolean = () => false): Promise<number> {
    this.assertEnabled();
    const busy = new Set<number>();
    for (;;) {
      const port = this.allocatePort(busy);
      if (!excluded(port) && await this.checkPortAvailability(port) && !excluded(port)) return port;
      busy.add(port);
    }
  }

  private reserveLoopbackPort(port: number): Promise<Server | undefined> {
    return new Promise((resolvePort, reject) => {
      const probe = createServer(socket => socket.destroy());
      probe.once('error', (error: NodeJS.ErrnoException) => {
        if (error.code === 'EADDRINUSE') resolvePort(undefined);
        else reject(error);
      });
      probe.listen({ host: '127.0.0.1', port, exclusive: true }, () => resolvePort(probe));
    });
  }

  private releaseLoopbackPort(reservation: Server): Promise<void> {
    return new Promise(resolveClose => reservation.close(() => resolveClose()));
  }

  private allocatePort(busy = new Set<number>()): number {
    const used = new Set(this.instances.map((instance) => instance.port));
    // Preserve the familiar automatic starting port, then use the remaining
    // unprivileged TCP port space rather than imposing an instance-count cap.
    const ranges = this.portRange
      ? [this.portRange]
      : [{ start: DEFAULT_PORT_START, end: 65535 }, { start: 1024, end: DEFAULT_PORT_START - 1 }];
    for (const range of ranges) {
      for (let port = range.start; port <= range.end; port += 1) {
        if (!used.has(port) && !busy.has(port)) return port;
      }
    }
    throw new Error('No unassigned fleet port in the configured allocation range.');
  }

  private validatePortNumber(port: number): void {
    if (!Number.isInteger(port) || port < 1024 || port > 65535) {
      throw new Error(`Invalid port: ${port} (expected an integer in 1024-65535).`);
    }
  }

  private portAssigned(port: number, exceptId?: string): boolean {
    return this.instances.some(instance => instance.port === port && instance.id !== exceptId);
  }

  private assertPort(port: number): void {
    this.validatePortNumber(port);
    if (this.portAssigned(port)) throw new Error(`Port ${port} is already assigned to another fleet instance.`);
  }

  private assertSpawnReady(managed = false): void {
    if (managed) {
      if (!this.spawnManagedFn || !this.authorizeManagedFn || !this.onExitFn || !this.stopFn) {
        throw new Error('FLEET_MANAGED_AUTHORITY_UNAVAILABLE');
      }
    } else if (!this.spawnFn) throw new Error('No process spawner is wired; fleet start is unavailable.');
    if (!existsSync(this.mainJs)) {
      throw new Error('FolderForge runtime entrypoint not found; run `npm run build` first.');
    }
  }

  private startCommand(record: FleetInstance): string {
    return [
      JSON.stringify(process.execPath),
      JSON.stringify(this.mainJs),
      '--project',
      JSON.stringify(record.projectPath),
      '--config',
      JSON.stringify(this.configPathFor(record.id)),
      '--http',
      '--port',
      String(record.port),
      '--no-dashboard',
      '--policy',
      record.policyMode,
      '--tools-preset',
      record.toolsPreset,
      ...(record.authMode === 'none' && record.allowPublicNoAuth === true
        ? ['--allow-unauthenticated-tunnel']
        : []),
    ].join(' ');
  }

  private startArgv(record: FleetInstance): string[] {
    return [this.mainJs, '--project', record.projectPath, '--config', this.configPathFor(record.id),
      '--http', '--port', String(record.port), '--no-dashboard', '--policy', record.policyMode,
      '--tools-preset', record.toolsPreset, FLEET_MANAGED_IPC_FLAG];
  }

  /** Validate exact generated static YAML before a managed launch. Do not
   * attest arbitrary config with modified hard-denies, adapters or root scope. */
  private assertManagedConfig(record: FleetInstance): string {
    try {
      const raw = readFileSync(this.configPathFor(record.id));
      const yaml = raw.toString('utf8');
      const match = record.authMode === 'token'
        ? /^ {4}token: ("(?:[^"\\]|\\.)*")$/m.exec(yaml)
        : /^ {6}- ("(?:[^"\\]|\\.)*")$/m.exec(yaml);
      const credential = match ? JSON.parse(match[1]!) as unknown : undefined;
      // Legacy setPolicyMode changes the desired record and CLI override only;
      // the generated YAML may contain any prior valid default policy. Every
      // other byte must match the canonical generator and current credential.
      if (typeof credential === 'string' && credential.length > 0 && sha256(credential) === record.tokenSha256 &&
          Buffer.from(yaml).equals(raw) && FLEET_POLICY_MODES.some(policyMode =>
            instanceConfigYaml({ ...record, policyMode }, credential) === yaml)) {
        return createHash('sha256').update(raw).digest('hex');
      }
    } catch { /* Never surface contents or parser diagnostics from credential YAML. */ }
    throw new Error('UNMANAGED_FLEET_YAML');
  }

  private openAiTunnelCommand(record: FleetInstance, tunnel: FleetOpenAiTunnel): string {
    return [
      JSON.stringify(process.execPath),
      JSON.stringify(this.mainJs),
      'connect',
      'chatgpt',
      '--openai-tunnel',
      '--tunnel-id',
      JSON.stringify(tunnel.tunnelId),
      // Key-file delivery when a stored key was written (env var absent);
      // otherwise the supervisor resolves the named env var itself.
      ...(tunnel.apiKeyFile !== undefined
        ? ['--api-key-file', JSON.stringify(tunnel.apiKeyFile)]
        : ['--api-key-env', JSON.stringify(tunnel.apiKeyEnv)]),
      '--project',
      JSON.stringify(record.projectPath),
      '--config',
      JSON.stringify(this.configPathFor(record.id)),
      '--port',
      String(record.port),
      '--no-dashboard',
      '--no-open',
      '--policy',
      record.policyMode,
      '--tools-preset',
      record.toolsPreset,
      tunnel.oauth ? '--oauth' : '--no-oauth',
    ].join(' ');
  }

  private configPathFor(id: string): string {
    return resolve(this.fleetDir, `${id}.yaml`);
  }

  private openAiTunnelKeyPathFor(id: string): string {
    return resolve(this.fleetDir, `${id}.openai-key`);
  }

  /**
   * Write the stored OpenAI key to the per-instance 0600 key file the
   * supervisor reads once at startup via --api-key-file. The content is the
   * raw key (no trailing newline); a pre-existing symlink is never followed.
   */
  private stageOpenAiTunnelKeyFile(id: string, apiKey: string): { file: string; temporary: string } {
    const file = this.openAiTunnelKeyPathFor(id);
    try {
      if (!lstatSync(file).isFile()) {
        throw new Error('Refusing to replace a non-regular OpenAI tunnel key file (including a symlink).');
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    const temporary = `${file}.${randomUUID()}.tmp`;
    const fd = openSync(temporary, 'wx', 0o600);
    try {
      try {
        writeFileSync(fd, apiKey, 'utf8');
        fchmodSync(fd, 0o600);
      } finally {
        closeSync(fd);
      }
    } catch (error) {
      unlinkSync(temporary);
      throw error;
    }
    return { file, temporary };
  }

  private touch(record: FleetInstance): void {
    record.updatedAt = new Date(this.now()).toISOString();
  }

  private load(): void {
    if (!existsSync(this.statePath)) return;
    const parsed = JSON.parse(readFileSync(this.statePath, 'utf8')) as PersistedFleetState;
    if (parsed.schemaVersion !== 1 || !Array.isArray(parsed.instances)) {
      throw new Error(`Unsupported fleet state schema in ${this.statePath}.`);
    }
    this.persistedInventorySnapshot = JSON.stringify(parsed.instances);
    this.instances = parsed.instances.map((instance) => {
      const wasActive = instance.state === 'running' || instance.state === 'starting';
      const revokedUncertain = instance.terminalExecution === 'trusted-host' &&
        instance.state === 'stopping' &&
        (instance.lastError === 'REVOKED_EXECUTION_UNCERTAIN' ||
          instance.lastError === 'TRUSTED_HOST_REVOKED_STOP_PENDING' ||
          instance.lastError === 'TRUSTED_HOST_STOP_UNCERTAIN');
      const transitionUncertain = (instance.state === 'stopping' &&
        (instance.lastError === 'FLEET_PROFILE_STOP_UNVERIFIED' ||
          instance.lastError === 'FLEET_PROFILE_STOP_PENDING')) ||
        instance.lastError?.startsWith(RESTART_STOP_UNVERIFIED) === true;
      const normalized: FleetInstance = {
        ...instance,
        authMode: instance.authMode ?? 'token',
        // Never report a pre-crash revocation or a sandbox-to-host transition
        // as stopped until the original child PID is proven absent.
        state: revokedUncertain || transitionUncertain
          ? 'failed' : normalizeRestartState(instance.state),
      };
      if (instance.oauth) normalized.oauth = cloneOauth(instance.oauth)!;
      // Accept legacy state but ensure JSON persistence omits the retired field.
      normalized.allowCriticalInDanger = undefined;
      delete normalized.runtimeRecovered;
      // Sessions belong to the previous plane process and are never actionable.
      delete normalized.sessionId;
      if (wasActive) {
        normalized.lastError = 'Control plane restarted while instance state was active.';
      }
      if (transitionUncertain) {
        const pid = normalized.pid;
        if (pid !== undefined && !this.isAliveFn(pid)) {
          normalized.state = 'stopped';
          delete normalized.pid;
          delete normalized.leaseId;
          delete normalized.lastError;
        } else {
          // A missing PID is not proof of process exit. Keep the explicit
          // unsafe state and deny profile changes/start until resolved.
          normalized.lastError = instance.lastError?.startsWith(RESTART_STOP_UNVERIFIED)
            ? instance.lastError : RESTART_STOP_UNVERIFIED;
        }
      } else if (revokedUncertain) {
        const pid = normalized.pid;
        if (pid !== undefined && !this.isAliveFn(pid)) {
          normalized.state = 'stopped';
          delete normalized.pid;
          delete normalized.leaseId;
          normalized.lastError = 'TRUSTED_HOST_REVOKED_VERIFIED_STOP';
        } else {
          // Parent restart loses the session handle. Preserve an explicit
          // uncertain status, not a false stopped claim or blind PID kill.
          normalized.lastError = instance.lastError === 'TRUSTED_HOST_STOP_UNCERTAIN'
            ? 'TRUSTED_HOST_STOP_UNCERTAIN_AFTER_RESTART'
            : 'REVOKED_EXECUTION_UNCERTAIN_AFTER_RESTART';
        }
      } else if ((wasActive || instance.state === 'stopping' || instance.sessionId !== undefined) &&
          instance.pid === undefined) {
        // Starting is persisted before the child is spawned; a crash could
        // have lost the PID before the next durable write. No PID is not
        // evidence that the old child terminated.
        normalized.state = 'failed';
        normalized.lastError = RESTART_STOP_UNVERIFIED + ': prior session has no observed PID.';
      } else {
        this.reconcileInstancePid(normalized, wasActive);
      }
      if (instance.openAiTunnel) {
        const tunnelWasActive =
          instance.openAiTunnel.state === 'running' ||
          instance.openAiTunnel.state === 'starting';
        normalized.openAiTunnel = {
          ...instance.openAiTunnel,
          state: normalizeRestartState(instance.openAiTunnel.state),
        };
        delete normalized.openAiTunnel.sessionId;
        if (tunnelWasActive) {
          normalized.openAiTunnel.lastError =
            'Control plane restarted while OpenAI tunnel supervisor state was active.';
        }
        const tunnel = normalized.openAiTunnel;
        if (instance.openAiTunnel.lastError === TUNNEL_CHILD_EXIT_RETAINED) {
          // The stored diagnostic means the supervisor could not prove child exit.
          // Do not replace that evidence with supervisor PID absence on restart.
          tunnel.state = 'stopping';
          tunnel.lastError = TUNNEL_CHILD_EXIT_RETAINED;
        } else if (tunnelStopUnverified(instance.openAiTunnel) ||
            ((tunnelWasActive || instance.openAiTunnel.sessionId !== undefined) &&
              tunnel.pid === undefined)) {
          if (tunnel.pid !== undefined && !this.isAliveFn(tunnel.pid)) {
            tunnel.state = 'stopped';
            delete tunnel.pid;
            delete tunnel.leaseId;
            delete tunnel.lastError;
          } else {
            tunnel.state = 'stopping';
            tunnel.lastError = TUNNEL_STOP_UNVERIFIED;
          }
        } else {
          this.reconcileTunnelPid(normalized, tunnelWasActive);
        }
      }
      return normalized;
    });
  }

  /**
   * Reconcile a recorded pid with reality after a plane restart. Nothing is
   * killed here: a live pid is only CLASSIFIED (our orphan vs foreign), and
   * only an orphan keeps its pid so the next start() can reap it.
   */
  private reconcileInstancePid(record: FleetInstance, wasActive: boolean): void {
    const pid = record.pid;
    if (pid === undefined) return;
    if (!this.isAliveFn(pid)) {
      delete record.pid;
      delete record.leaseId;
      if (wasActive) {
        record.lastError = `Control plane restarted while the instance was active; recorded pid ${pid} is no longer running.`;
      }
      return;
    }
    const cmdline = this.cmdlineFn(pid);
    const ours =
      cmdline !== undefined &&
      cmdline.includes(this.configPathFor(record.id)) &&
      cmdline.includes(record.projectPath);
    if (ours) {
      record.state = 'failed';
      record.lastError =
        `Orphaned fleet process ${pid} survived a control-plane restart and may still hold ` +
        `port ${record.port}; starting the instance again will reap it automatically.`;
      return;
    }
    if (cmdline === undefined) {
      // A live, unidentified process is not evidence of Fleet shutdown.
      // Retain its PID and refusal marker; never signal it without a matching
      // fingerprint. Persisting another Fleet must not erase this evidence.
      record.state = 'failed';
      record.lastError = RESTART_STOP_UNVERIFIED + `: recorded pid ${pid} is unverifiable on this platform.`;
      return;
    }
    delete record.pid;
    delete record.leaseId;
    if (wasActive || record.state === 'failed') {
      record.lastError = `Recorded pid ${pid} is now an unrelated process; the previous run is gone. If port ${record.port} is busy, free it before starting.`;
    }
  }

  /** Tunnel-side pid reconciliation; same classify-only contract. */
  private reconcileTunnelPid(record: FleetInstance, wasActive: boolean): void {
    const tunnel = record.openAiTunnel;
    if (!tunnel) return;
    const pid = tunnel.pid;
    if (pid === undefined) return;
    if (!this.isAliveFn(pid)) {
      delete tunnel.pid;
      delete tunnel.leaseId;
      if (wasActive) {
        tunnel.lastError = `Control plane restarted while the OpenAI tunnel supervisor was active; recorded pid ${pid} is no longer running.`;
      }
      return;
    }
    const cmdline = this.cmdlineFn(pid);
    const ours =
      cmdline !== undefined &&
      cmdline.includes('--openai-tunnel') &&
      cmdline.includes(tunnel.tunnelId) &&
      cmdline.includes(record.projectPath);
    if (ours) {
      tunnel.state = 'failed';
      tunnel.lastError =
        `Orphaned OpenAI tunnel supervisor ${pid} survived a control-plane restart; ` +
        'starting the tunnel again will reap it automatically.';
      return;
    }
    if (cmdline === undefined) {
      // As for normal Fleet children, an unidentified live PID is not proof
      // that the process exited. Keep it and deny reuse, without signaling it.
      tunnel.state = 'stopping';
      tunnel.lastError = TUNNEL_STOP_UNVERIFIED;
      return;
    }
    delete tunnel.pid;
    delete tunnel.leaseId;
    if (wasActive || tunnel.state === 'failed') {
      tunnel.lastError = `Recorded supervisor pid ${pid} is now an unrelated process; the previous tunnel run is gone.`;
    }
  }

  private recordProfileCommit(updated: FleetInstance): void {
    // A journaled profile commit updates exactly one persisted record. Advance
    // only that record in the observed snapshot; never adopt unrelated writes
    // from a fresh disk read, since our cached inventory may predate them.
    const observed = JSON.parse(this.persistedInventorySnapshot) as FleetInstance[];
    this.persistedInventorySnapshot = JSON.stringify(
      observed.map(record => record.id === updated.id ? updated : record),
    );
  }

  private assertInventoryBeforePersist(): void {
    if (this.persistedInventorySnapshot === '[]' && !lstatSync(this.statePath, { throwIfNoEntry: false })) return;
    this.assertDeletionInventoryCurrent();
  }

  private persist(): void {
    this.assertEnabled();
    if (this.profileTransaction.mutationLockHeld) return this.persistLocked();
    this.profileTransaction.runGuardedMutation(() => this.persistLocked());
  }

  private persistLocked(): void {
    this.assertInventoryBeforePersist();
    mkdirSync(dirname(this.statePath), { recursive: true });
    const tmp = `${this.statePath}.${randomUUID().slice(0, 8)}.tmp`;
    const state: PersistedFleetState = { schemaVersion: 1, instances: this.instances };
    writeFileSync(tmp, JSON.stringify(state, null, 2), { mode: 0o600 });
    renameSync(tmp, this.statePath);
    this.persistedInventorySnapshot = JSON.stringify(state.instances);
  }
}
