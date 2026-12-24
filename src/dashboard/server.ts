import { spawn } from "node:child_process";
import { createServer as createTcpServer } from "node:net";
import {
  createServer,
  type Server as HttpServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import {
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  statSync,
} from "node:fs";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { dirname, join, resolve, sep } from "node:path";
import {
  executeChatGptCli,
  readConnectionReceipt,
  refreshChatGptLifecycle,
} from "../chatgpt/cli.js";
import {
  PREDEFINED_CLIENT_GUIDANCE,
  deriveChatGptLifecycle,
  redactSensitive,
  redactSensitiveText,
  type ChatGptLifecycleSnapshot,
} from "../chatgpt/lifecycle.js";
import type { Container } from "../runtime/container.js";
import type { SshSessionBroker } from "../operator/ssh-session-broker.js";
import type { FleetProfileTuple } from "../operator/trusted-host-scope.js";
import { SshOperatorWebSessions } from "./ssh-operator-session.js";
import { summarizeDashboardCapsules } from "./capsule-summary.js";
import { projectTunnelStopRequestedEvent } from "./project-tunnel-stop-audit.js";
import type { ToolRegistry } from "../tools/registry.js";
import type { PolicyMode, ToolPrincipal } from "../core/types.js";
import { adminPrincipalFromCredential } from "../core/principal.js";
import { canonicalCandidatePath, isPathWithin } from "../core/path-identity.js";
import { ApprovalResolutionError, type ApprovalRequest } from "../policy/approvals.js";
import {
  CLOUDFLARE_CREATE_TOKEN_DEEPLINK,
  makeCloudflareClient,
  type CloudflareDiscoveredZone,
} from "../cloudflare/api-client.js";
import {
  clearCloudflareConfig,
  clearCloudflareConnectorConfig,
  extractCloudflareConnectorToken,
  loadCloudflareConfig,
  loadCloudflareConnectorConfig,
  maskedCloudflareConfig,
  normalizePublicHostname,
  saveCloudflareConfig,
  saveCloudflareConnectorConfig,
  type CloudflareConfig,
} from "../cloudflare/config-store.js";
import {
  ENV_NAME_PATTERN,
  TUNNEL_ID_PATTERN,
} from "../chatgpt/openai-tunnel.js";
import {
  clearOpenAiTunnelConfig,
  loadOpenAiTunnelConfig,
  maskedOpenAiTunnelKeyPreview,
  setOpenAiTunnelSupervisorPid,
  upsertOpenAiTunnelConfig,
} from "../control/openai-tunnel-store.js";
import { verifyOpenAiKey } from "../control/openai-verify.js";
import { defaultPidAlive, publicFleetInstance } from "../provisioner/fleet-manager.js";
import { deriveWebMcpCredentials } from "../server/auth/builtin-oauth.js";
import {
  flushSystemDnsCache,
  isEphemeralTunnelHost,
} from "../tunnels/tunnel-reachability.js";
import { logger } from "../core/logger.js";
import { MISSION_CONTROL_OPERATOR_ROLE } from "../operator/mission-control.js";
import {
  cancelAutonomyScheduleDirect,
  getAutonomyDashboardSnapshot,
  GROUP_PRESETS,
  resolveActiveTools,
} from "../tools/index.js";
import { paginate } from "../tools/pagination.js";
import { readFolderForgeVersion } from "../core/version.js";
import {
  disconnectAllHttpMcpSessions,
  disconnectHttpMcpSession,
  getActiveHttpMcpSnapshot,
} from "../core/mcp-telemetry.js";
import {
  detectCreativeHostCapabilities,
  detectHostCapabilities,
  type CapabilityEntry,
  type CapabilityManifest,
} from "../doctor/capability-manifest.js";
import { healDoctorIssues, runDoctor } from "../doctor/index.js";
import { discoverOsRoots, resolveOsRoot } from "../core/os-root.js";
import { buildAdapterToolsFor, buildFacadeTools } from "../tools/adapter-tools.js";
import {
  buildAdapterDefForMountedRecord,
  publicMcpHubSnapshot,
  removeMountedMcp,
  upsertMountedMcpPreset,
  type UpsertMountedMcpInput,
} from "../plugins/creative-mcp-catalog.js";
import {
  DCC_COMPANION_GUIDES,
  MACRO_HUB_DOMAINS,
  probeDccCompanionEndpoint,
  STUDIO_STACK_BUNDLES,
} from "../plugins/dcc-companion-guides.js";
import {
  captureUndoSnapshot,
  listUndoSnapshots,
  restoreUndoSnapshot,
} from "../workspace/undo-vault.js";
import {
  listStudioPipelineRuns,
  runStudioPipelineRecipe,
  STUDIO_PIPELINE_RECIPES,
  type StudioRecipeId,
} from "../workflows/studio-recipes.js";
import {
  ALL_LOCAL_MCP_CLIENT_IDS,
  autoInstallLocalMcpClients,
  buildBookmarkletScript,
  buildClaudeDesktopMcpbBundle,
  buildMcpProtocolDeeplinks,
  buildWebBridgeExtensionZip,
  inspectLocalMcpClients,
  materializeWebBridgeExtensionDir,
  type LocalMcpClientId,
  type McpConnectionTarget,
} from "../setup/mcp-client-installer.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const CAPABILITIES_CACHE_TTL_MS = 30_000;
const SSE_KEEPALIVE_MS = 20_000;
const EPHEMERAL_QUICK_APPROVAL_KEY = randomBytes(32);

let capabilitiesCache: {
  manifest: CapabilityManifest;
  creative: CapabilityEntry[];
  expiresAt: number;
} | null = null;

function deriveQuickApprovalSecret(opts: DashboardOptions, projectRoot: string): Buffer {
  const seed = opts.token && opts.token.length > 0
    ? `token:${opts.token}`
    : `ephemeral:${EPHEMERAL_QUICK_APPROVAL_KEY.toString("hex")}:${projectRoot}`;
  return createHmac("sha256", seed)
    .update("folderforge:quick-approval-secret:v1")
    .digest();
}

function mintQuickApprovalToken(item: ApprovalRequest, secret: Buffer): string {
  const sig = createHmac("sha256", secret)
    .update(`folderforge:quick-approve:v1:${item.id}:${item.expiresAt}:${item.argsFingerprint ?? ""}`)
    .digest("base64url");
  return `${item.id}.${item.expiresAt}.${sig}`;
}

function verifyQuickApprovalToken(
  rawToken: string,
  container: Container,
  secret: Buffer,
): { ok: true; approval: ApprovalRequest } | { ok: false; status: number; message: string } {
  const parts = rawToken.split(".");
  if (parts.length !== 3) {
    return { ok: false, status: 400, message: "Malformed quick-approval token." };
  }
  const [approvalId, rawExpires, presentedSig] = parts;
  const expiresAt = Number(rawExpires);
  if (!approvalId || !presentedSig || !Number.isSafeInteger(expiresAt)) {
    return { ok: false, status: 400, message: "Malformed quick-approval token fields." };
  }
  const approval = container.policy.approvals.get(approvalId);
  if (!approval) {
    return { ok: false, status: 404, message: "Approval request not found." };
  }
  const expectedSig = createHmac("sha256", secret)
    .update(`folderforge:quick-approve:v1:${approval.id}:${approval.expiresAt}:${approval.argsFingerprint ?? ""}`)
    .digest("base64url");
  if (expiresAt !== approval.expiresAt || !timingSafeEqualStr(presentedSig, expectedSig)) {
    return { ok: false, status: 403, message: "Invalid quick-approval signature." };
  }
  if (Date.now() >= approval.expiresAt || approval.state === "expired") {
    return { ok: false, status: 410, message: "This approval request has expired." };
  }
  return { ok: true, approval };
}

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

export interface DashboardOptions {
  /** Enabled only by the host-owned SSH helper runtime; absent by default. */
  sshOperatorBroker?: SshSessionBroker;
  host: string;
  port: number;
  /**
   * Bearer token required on every request when the bind host is NOT loopback.
   * Loopback binds (127.0.0.1, ::1, localhost) skip auth. If omitted for a
   * non-loopback bind, one is generated by the caller.
   */
  token?: string;
  /**
   * Force credential auth even on a loopback bind (Mission Control control
   * plane started with `--auth token|api-key`). Defaults to the historic
   * behavior: required only for non-loopback binds.
   */
  requireAuth?: boolean;
}

const HTML_SESSION_COOKIE = 'ff_dashboard_html';
const HTML_SESSION_LIFETIME_SECONDS = 7 * 24 * 60 * 60;

// Only an authenticated GET of the SPA HTML can issue this read-only session
// ticket. Its HMAC is bound to the Dashboard admin credential, so restarting
// the server preserves reloadability, but rotating that credential revokes it.
// A valid HTML ticket NEVER authenticates API requests or owner permissions.
function htmlSessionTicket(adminToken: string, expiresAt: number): string {
  const signature = createHmac('sha256', adminToken)
    .update(`folderforge:dashboard-html:v1:${expiresAt}`)
    .digest('base64url');
  return `${expiresAt}.${signature}`;
}

function validHtmlSessionTicket(req: IncomingMessage, adminToken: string): boolean {
  const cookie = req.headers.cookie?.split(';').map(part => part.trim())
    .find(part => part.startsWith(HTML_SESSION_COOKIE + '='))
    ?.slice(HTML_SESSION_COOKIE.length + 1);
  if (!cookie) return false;
  const period = cookie.indexOf('.');
  if (period < 1) return false;
  const expires = Number(cookie.slice(0, period));
  const now = Math.floor(Date.now() / 1000);
  if (!Number.isSafeInteger(expires) || expires <= now ||
      expires > now + HTML_SESSION_LIFETIME_SECONDS) return false;
  return timingSafeEqualStr(cookie, htmlSessionTicket(adminToken, expires));
}

/** True when the bind host is loopback-only and therefore safe without a token. */
export function isLoopbackHost(host: string): boolean {
  return host === "127.0.0.1" || host === "::1" || host === "localhost";
}

/**
 * A signed Control Dashboard admin session may be delegated exact workspace
 * host access without a VS Code extension. Auth=none, URL query credentials,
 * public binds and non-loopback peers are NEVER elevation authority.
 * This is an explicit privilege of the OS-owner-created 0600 admin token.
 */
function validFleetPort(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1024 && value <= 65535;
}

function fleetPortError(error: unknown): { error: string; message: string } {
  const code = error instanceof Error ? error.message : '';
  switch (code) {
    case 'FLEET_PORT_BUSY':
      return { error: code, message: 'MCP port is in use or assigned to another Fleet. Choose another port.' };
    case 'FLEET_PROFILE_BUSY':
    case 'FLEET_INVENTORY_STALE_WRITER':
    case 'FLEET_PROFILE_STALE_WRITER':
    case 'FLEET_AUTHORITY_STALE':
      return { error: code, message: 'Fleet inventory changed or is busy. Reload and review before saving again.' };
    case 'FLEET_TUNNEL_TEARDOWN_UNVERIFIED':
      return { error: code, message: 'Cannot verify that all prior OpenAI tunnel processes have stopped. Port and tunnel settings were retained.' };
    case 'FLEET_CLOUDFLARE_EXPOSURE_UNVERIFIED':
      return { error: code, message: 'A Cloudflare tunnel still references the old or new port. Verify teardown before editing.' };
    case 'FLEET_PORT_NOT_QUIESCENT':
    case 'FLEET_RELOAD_ACTIVE_OR_UNCERTAIN':
    case 'FLEET_RELOAD_LOCAL_STATE_CHANGED':
      return { error: code, message: 'Stop Fleet instances and tunnels and verify their sessions have ended before retrying.' };
    case 'FLEET_WRITE_FROZEN':
      return { error: code, message: 'Fleet changes are frozen.' };
    case 'UNMANAGED_FLEET_YAML':
      return { error: code, message: 'Fleet configuration is not the expected generated file. Inspect it before editing.' };
    default:
      return { error: 'FLEET_SETTINGS_UNAVAILABLE', message: 'Cannot verify Fleet settings. Check local inventory and configuration.' };
  }
}

function fleetRuntimeRecoveryError(error: unknown): { error: string; message: string } {
  const code = error instanceof Error ? error.message : '';
  switch (code) {
    case 'FLEET_RUNTIME_BOOT_WITNESS_RECORDED':
      return { error: code, message: 'Fleet retained. A host boot observation was recorded. Retry Recover after this same host’s next normal reboot; restarting only FolderForge is not sufficient.' };
    case 'FLEET_RUNTIME_TEARDOWN_UNVERIFIED':
      return { error: code, message: 'Fleet retained. Cannot verify that its earlier managed processes have ended.' };
    case 'FLEET_PORT_CHANGED':
    case 'FLEET_PROFILE_BUSY':
    case 'FLEET_INVENTORY_STALE_WRITER':
    case 'FLEET_PROFILE_STALE_WRITER':
    case 'FLEET_AUTHORITY_STALE':
      return { error: code, message: 'Fleet inventory changed or is busy. Reload and review before recovering again.' };
    case 'FLEET_CLOUDFLARE_EXPOSURE_UNVERIFIED':
      return { error: code, message: 'Fleet retained. A Cloudflare tunnel still references this MCP port.' };
    case 'FLEET_RECOVERY_SCOPE_DENIED':
      return { error: code, message: 'Fleet retained. Its workspace is not in the configured allowed directories.' };
    case 'FLEET_WRITE_FROZEN':
      return { error: code, message: 'Fleet changes are frozen.' };
    default:
      return { error: 'FLEET_RUNTIME_RECOVERY_UNAVAILABLE', message: 'Fleet retained. Cannot verify its saved runtime state.' };
  }
}

/** Strict browser origin check for signed-owner mutations (no URL tokens). */
function sameOriginOperatorMutation(req: IncomingMessage): boolean {
  const origin = req.headers.origin;
  const host = req.headers.host;
  if (typeof origin !== 'string' || typeof host !== 'string') return false;
  const site = req.headers['sec-fetch-site'];
  if (site && site !== 'same-origin' && site !== 'none') return false;
  try {
    const url = new URL(origin);
    return (url.protocol === 'http:' || url.protocol === 'https:') &&
      url.host.toLowerCase() === host.toLowerCase() &&
      url.pathname === '/' && url.search === '' && url.hash === '';
  } catch { return false; }
}

function authenticatedLoopbackDashboardOwner(req: IncomingMessage, opts: DashboardOptions): boolean {
  if (opts.requireAuth !== true || !opts.token || !isLoopbackHost(opts.host) ||
      !isLoopbackHost(req.socket.remoteAddress ?? '')) return false;
  const bearer = req.headers.authorization;
  return typeof bearer === 'string' && bearer.startsWith('Bearer ') &&
    timingSafeEqualStr(bearer.slice(7).trim(), opts.token);
}

/**
 * Local control-plane dashboard. Read-only views plus approval actions.
 *
 * Endpoints:
 *   GET  /            -> 308 redirect to /app/ (Mission Control SPA)
 *   GET  /app         -> Mission Control SPA (packages/mission-control build, when present)
 *   GET  /status      -> server + workspace + policy snapshot
 *   GET  /audit       -> recent audit events
 *   GET  /processes   -> managed long-running processes
 *   GET  /approvals   -> pending + resolved approval requests
 *   POST /approvals/:id/approve  -> approve (body: { scope?: 'once'|'session' })
 *   POST /approvals/:id/deny     -> deny
 *   POST /policy/mode             -> change persistent runtime policy mode (admin only)
 *   GET/POST /runtime/settings    -> read/change persistent, bounded terminal limits (admin only)
 *   GET  /fleet                    -> provisioned per-folder MCP instances
 *   POST /fleet                    -> provision a folder (preset/policy + none|token|api-key|oauth auth)
 *   POST /fleet/:id/start|stop|restart -> local instance lifecycle (governed via provision_* tools)
 *   POST /fleet/port/check         -> advisory check or suggestion (signed owner)
 *   POST /fleet/:id/port           -> guarded stopped-instance port edit (signed owner)
 *   POST /fleet/reload             -> passive inventory refresh, never retries writes
 *   POST /fleet/:id/recover        -> evidence-gated runtime recovery (signed owner)
 *   POST /fleet/:id/auto-restart   -> toggle auto-restart (body: { enabled: boolean })
 *   POST /fleet/:id/preset         -> change tool preset (body: { toolsPreset }); applies on next start
 *   POST /fleet/:id/policy         -> change policy mode; danger mode is autonomous; applies on next start
 *   POST /fleet/:id/terminal       -> set host-gated terminal execution profile (next start)
 *   POST /fleet/:id/auth           -> change authentication mode; static credentials returned once
 *   POST /fleet/:id/rotate-token|rotate-credential -> rotate static credentials (HIGH; returned once)
 *   POST /fleet/:id/reattach       -> signed loopback owner reattaches a renamed workspace (stays stopped)
 *   POST /fleet/:id/tunnel         -> expose an authenticated running instance via Cloudflare (HIGH)
 *   POST /fleet/:id/openai-tunnel/start|stop -> supervise OpenAI Secure MCP Tunnel lifecycle
 *   GET  /fleet/:id/openai-tunnel/logs -> redacted OpenAI tunnel supervisor output
 *   GET  /fleet/:id/logs           -> non-consuming tail of the local instance process log
 *   GET  /tools                    -> tool catalog with groups, risk, and preset coverage
 *   GET  /plugins                  -> installed plugins (via plugin_list)
 *   GET  /marketplace              -> marketplace index entries (via marketplace_list)
 *   POST /plugins/:id/enable|disable -> plugin lifecycle (governed via plugin_enable/disable)
 *   GET  /workspaces               -> activated workspaces (via workspace_list)
 *   POST /workspaces/switch        -> switch current workspace (body: { path })
 *   POST /workspaces/activate      -> activate a folder as a workspace (body: { path })
 *   POST /fs/browse                -> list subdirectories under the widest governable dir (body: { path? })
 *   POST /fs/mkdir                 -> create a directory under that same bound (body: { path, name })
 *   GET  /tunnels                  -> quick tunnels (via tunnel_list)
 *   POST /tunnels                  -> expose a port publicly (body: { targetPort }) HIGH risk
 *   POST /tunnels/:id/stop         -> close a tunnel; body { cleanup: true } also deletes the Cloudflare DNS record + tunnel for named ones
 *   GET  /cloudflare/status        -> linked Cloudflare account (masked; the token is never returned)
 *   POST /cloudflare/config        -> link an account: { apiToken, accountId, domain } (token verified, zone resolved, stored 0600)
 *   DELETE /cloudflare/config      -> unlink the account
 *   GET  /openai-tunnel/status     -> saved ChatGPT tunnel config (env-var NAME only) + supervisor state
 *   POST /openai-tunnel/config     -> save tunnel id + API-key env name (0600; no secret values)
 *   DELETE /openai-tunnel/config   -> unlink the ChatGPT tunnel config
 *   POST /openai-tunnel/start|stop -> supervise the ChatGPT tunnel from the app (OpenAI instead of Cloudflare)
 */
export function startDashboard(
  container: Container,
  registry: ToolRegistry,
  opts: DashboardOptions,
): HttpServer {
  // Auth is enforced only when bound to a non-loopback address, unless the
  // caller explicitly requires it (control plane with --auth token|api-key).
  const requireAuth = opts.requireAuth ?? !isLoopbackHost(opts.host);
  if (requireAuth && !opts.token) {
    throw new Error("Dashboard bound to a non-loopback host requires a token");
  }

  const quickApprovalSecret = deriveQuickApprovalSecret(opts, container.projectRoot());
  const sshOperatorWebSessions = opts.sshOperatorBroker
    ? new SshOperatorWebSessions(opts.sshOperatorBroker) : null;
  const server = createServer((req, res) => {
    // Built Vite <script>/<link> URLs do not inherit the signed /app/?token=
    // query. Serve ONLY public, filename-scoped immutable frontend build
    // assets anonymously; all HTML, APIs and host-execution writes still pass
    // through the credential gate below. This is not an owner grant.
    const requestPath = new URL(req.url ?? '/', 'http://localhost').pathname;
    if (req.method === 'GET' &&
        /^\/app\/assets\/[a-zA-Z0-9][a-zA-Z0-9._-]*\.(?:js|css|svg|png|jpe?g|gif|webp|ico|woff2?|ttf|otf|wasm)$/.test(requestPath)) {
      serveMissionControlApp(res, requestPath);
      return;
    }
    const quickApprovalMatch = /^\/approvals\/quick\/([A-Za-z0-9._-]{12,256})$/.exec(requestPath);
    if (quickApprovalMatch && (req.method === 'GET' || req.method === 'POST')) {
      handleQuickApprovalRoute(req, res, container, quickApprovalMatch[1]!, quickApprovalSecret).catch((err) => {
        logger.error({ err: String(err) }, "Quick approval route failed");
        if (!res.headersSent) sendJson(res, 500, { error: "internal_error", message: String(err) });
      });
      return;
    }
    const credential = extractDashboardCredential(req);
    const validBearer = Boolean(credential && opts.token &&
      timingSafeEqualStr(credential, opts.token));
    const htmlNavigation = req.method === 'GET' &&
      (requestPath === '/app' ||
       (requestPath.startsWith('/app/') && !requestPath.startsWith('/app/assets/')));
    // Ticket has a single purpose: permit HTML reload after the SPA strips
    // ?token= from history. It cannot authorize any REST, MCP or Fleet route.
    const validHtmlTicket = Boolean(requireAuth && htmlNavigation && opts.token &&
      validHtmlSessionTicket(req, opts.token));
    if (
      requireAuth &&
      !validBearer && !validHtmlTicket
    ) {
      res.writeHead(401, {
        "content-type": "application/json; charset=utf-8",
        "www-authenticate": 'Bearer realm="folderforge-dashboard"',
      });
      res.end(
        JSON.stringify({
          error: "unauthorized",
          message: "Valid bearer token required.",
        }),
      );
      return;
    }
    if (requireAuth && htmlNavigation && (validBearer || validHtmlTicket)) {
      res.setHeader('cache-control', 'no-store');
      if (validBearer) {
        const expires = Math.floor(Date.now() / 1000) + HTML_SESSION_LIFETIME_SECONDS;
        res.setHeader('set-cookie', `${HTML_SESSION_COOKIE}=${htmlSessionTicket(opts.token!, expires)}; HttpOnly; SameSite=Strict; Path=/app; Max-Age=${HTML_SESSION_LIFETIME_SECONDS}`);
      }
    }
    if (sshOperatorWebSessions?.isRoute(req)) {
      // This route never recognizes ordinary Dashboard credentials as SSH
      // authority. The proof must come from a live server-owned SSH lease.
      sshOperatorWebSessions.handle(req, res).catch((err) => {
        logger.error({ err: String(err) }, "SSH operator session request failed");
        if (!res.headersSent) sendJson(res, 500, { error: 'SSH_SESSION_INTERNAL_ERROR' });
      });
      return;
    }
    const principal = dashboardPrincipal(req, credential, requireAuth);
    handle(req, res, container, registry, principal, opts, sshOperatorWebSessions, quickApprovalSecret).catch((err) => {
      logger.error({ err: String(err) }, "Dashboard request failed");
      sendJson(res, 500, { error: "internal_error", message: String(err) });
    });
  });

  server.listen(opts.port, opts.host, () => {
    logger.info(
      { host: opts.host, port: opts.port, authRequired: requireAuth },
      "Dashboard listening",
    );
  });

  return server;
}

/**
 * Accept the credential via `Authorization: Bearer <cred>`, an `X-API-Key`
 * header (api-key mode), or a `?token=` query parameter (handy for opening the
 * dashboard in a browser). Comparison is constant-time to avoid leaking the
 * credential length/prefix via timing.
 */
function extractDashboardCredential(req: IncomingMessage): string | undefined {
  const header = req.headers["authorization"];
  if (typeof header === "string" && header.startsWith("Bearer ")) {
    const credential = header.slice("Bearer ".length).trim();
    if (credential) return credential;
  }
  // `api-key` mode: the same credential delivered via the X-API-Key header.
  const apiKey = req.headers["x-api-key"];
  if (typeof apiKey === "string" && apiKey.trim()) return apiKey.trim();
  const url = new URL(req.url ?? "/", "http://localhost");
  return url.searchParams.get("token") ?? undefined;
}

/**
 * Preserve remote client/session/task correlation on dashboard API calls.
 * These headers are metadata only; authentication still comes from the
 * dashboard credential. Invalid or oversized values are ignored rather than
 * becoming durable binding keys.
 */
function dashboardPrincipal(
  req: IncomingMessage,
  credential: string | undefined,
  requireAuth: boolean,
): ToolPrincipal {
  const base = adminPrincipalFromCredential(
    requireAuth ? credential : undefined,
  );
  const clientId = dashboardContextHeader(req, "x-client-id");
  const sessionId = dashboardContextHeader(req, "x-session-id");
  const taskId = dashboardContextHeader(req, "x-task-id");
  return {
    ...base,
    ...(clientId ? { oauthClientId: clientId } : {}),
    ...(sessionId ? { sessionId } : {}),
    ...(taskId ? { taskId } : {}),
  };
}

function dashboardContextHeader(
  req: IncomingMessage,
  name: string,
): string | undefined {
  const value = req.headers[name];
  if (typeof value !== "string") return undefined;
  const normalized = value.trim();
  return normalized.length > 0 && normalized.length <= 256
    ? normalized
    : undefined;
}

/** All directories the operator lets this control plane govern (resolved). */
function fsAllowedRoots(container: Container): string[] {
  const dirs = container.config.workspace.allowedDirectories ?? [];
  if (dirs.length > 0) return dirs.map((d) => resolve(d));
  try {
    return [defaultBrowsePoint()];
  } catch {
    return [container.projectRoot()];
  }
}

/** Display root for the SPA picker: the primary governable directory. */
function fsBrowsePoint(container: Container): string {
  return fsAllowedRoots(container)[0] ?? container.projectRoot();
}

/** Best-effort default: ~/Desktop when it exists, else the home directory. */
function defaultBrowsePoint(): string {
  const desktop = join(homedir(), "Desktop");
  return existsSync(desktop) && statSync(desktop).isDirectory()
    ? desktop
    : homedir();
}

/** True when `target` equals or sits inside `root`. */
function isWithinDir(root: string, target: string): boolean {
  return isPathWithin(resolve(root), resolve(target));
}

/** Keep display roots lexical, but authorize against the pinned canonical grants. */
function canonicalBrowseTarget(container: Container, roots: string[], target: string): string | undefined {
  if (!roots.some(root => isWithinDir(root, target))) return undefined;
  try {
    const canonical = canonicalCandidatePath(target);
    return container.policy.path.isInsideAllowed(canonical) ? canonical : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Serve the Mission Control SPA (built from packages/mission-control) under
 * /app. Prefers the packaged build output (dist/dashboard/app) and falls back
 * to the in-repo package dist when running from a checkout. 404 with build
 * instructions when the SPA has not been built.
 */
function serveMissionControlApp(res: ServerResponse, path: string): void {
  const relative =
    path === "/app" || path === "/app/"
      ? "index.html"
      : path.slice("/app/".length);
  if (relative.includes("..")) {
    res.writeHead(400, { "content-type": "text/plain" });
    res.end("bad path");
    return;
  }
  const roots = [
    join(__dirname, "app"),
    join(process.cwd(), "packages", "mission-control", "dist"),
  ];
  for (const rootDir of roots) {
    const file = join(rootDir, relative);
    if (existsSync(file) && statSync(file).isFile()) {
      const type = relative.endsWith(".js")
        ? "text/javascript"
        : relative.endsWith(".css")
          ? "text/css"
          : relative.endsWith(".svg")
            ? "image/svg+xml"
            : relative.endsWith(".png")
              ? "image/png"
              : relative.endsWith(".jpg") || relative.endsWith(".jpeg")
                ? "image/jpeg"
                : relative.endsWith(".webp")
                  ? "image/webp"
                  : relative.endsWith(".gif")
                    ? "image/gif"
                    : relative.endsWith(".ico")
                      ? "image/x-icon"
                      : relative.endsWith(".woff2")
                        ? "font/woff2"
                        : relative.endsWith(".woff")
                          ? "font/woff"
                          : relative.endsWith(".ttf")
                            ? "font/ttf"
                            : relative.endsWith(".otf")
                              ? "font/otf"
                              : relative.endsWith(".wasm")
                                ? "application/wasm"
                                : relative.endsWith(".json")
                                  ? "application/json"
                                  : "text/html; charset=utf-8";
      res.writeHead(200, { "content-type": type, "x-content-type-options": "nosniff" });
      res.end(readFileSync(file));
      return;
    }
  }
  // Never respond with a misleading 200 HTML fallback for a missing script.
  if (path.startsWith('/app/assets/')) {
    res.writeHead(404, { "content-type": "text/plain; charset=utf-8",
      "x-content-type-options": "nosniff" });
    res.end('asset not found');
    return;
  }
  // Client-side routes (e.g. /app/fleet) have no asset file: fall back to the SPA shell.
  if (!/\.[a-z0-9]+$/i.test(relative)) {
    for (const rootDir of roots) {
      const file = join(rootDir, "index.html");
      if (existsSync(file) && statSync(file).isFile()) {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(readFileSync(file));
        return;
      }
    }
  }
  // Keep the control plane navigable even when optional Mission Control
  // frontend dependencies are unavailable. A real built asset always wins
  // above; this bounded shell preserves the API entry point and gives the
  // operator an actionable diagnostic instead of a misleading 404.
  const fallback = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>Mission Control</title>
    <style>
      :root { color-scheme: dark; font-family: system-ui, sans-serif; }
      body { margin: 0; min-height: 100vh; background: #10131a; color: #e7eaf0; }
      main { max-width: 760px; margin: 12vh auto; padding: 32px; }
      h1 { margin-bottom: 8px; }
      code { color: #a7f3d0; }
      .card { border: 1px solid #303746; border-radius: 12px; padding: 20px; background: #171b24; }
    </style>
  </head>
  <body>
    <main id="root">
      <h1>Mission Control</h1>
      <div class="card">
        <p>The dashboard API is online, but the optional frontend bundle is not installed.</p>
        <p>Install dependencies and rebuild with <code>npm --prefix packages/mission-control install && npm run build:mission-control</code>.</p>
      </div>
    </main>
  </body>
</html>`;
  res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
  res.end(fallback);
}

function timingSafeEqualStr(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
}

interface DashboardChatGptAction {
  id: string;
  label: string;
  mode: "automatic" | "manual" | "client";
  command?: string;
  explanation?: string;
}

interface DashboardChatGptStatus {
  configured: boolean;
  status: ChatGptLifecycleSnapshot["overall"] | "unconfigured";
  state: ChatGptLifecycleSnapshot["state"];
  summary: string;
  mcpUrl?: string;
  timeline: ChatGptLifecycleSnapshot["timeline"];
  diagnostics: ChatGptLifecycleSnapshot["diagnostics"];
  actions: DashboardChatGptAction[];
  configuration: Record<string, unknown>;
  lastChecked: string;
}

function processAlive(pid?: number): boolean {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function quoteCliPath(path: string): string {
  return JSON.stringify(path);
}

function actionDescriptor(
  action: string,
  projectRoot: string,
): DashboardChatGptAction {
  const project = quoteCliPath(projectRoot);
  const definitions: Record<string, DashboardChatGptAction> = {
    start_server: {
      id: "start_server",
      label: "Start server",
      mode: "manual",
      command: `folderforge chatgpt start --project ${project}`,
      explanation:
        "Starting or replacing the process that serves this dashboard must be done from a terminal.",
    },
    restart_server: {
      id: "restart_server",
      label: "Restart server",
      mode: "manual",
      command: `folderforge chatgpt start --project ${project}`,
      explanation:
        "Restarting this process from its own dashboard would interrupt the response.",
    },
    restart_tunnel: {
      id: "restart_tunnel",
      label: "Restart tunnel",
      mode: "manual",
      command: `folderforge chatgpt repair --project ${project}`,
      explanation:
        "A temporary tunnel restart can change the MCP resource URL and requires a new ChatGPT DCR client.",
    },
    repair_auth0: {
      id: "repair_auth0",
      label: "Repair Auth0",
      mode: "automatic",
    },
    enable_login_connection: {
      id: "enable_login_connection",
      label: "Enable login connection",
      mode: "automatic",
    },
    repair_user_grant: {
      id: "repair_user_grant",
      label: "Repair user grant",
      mode: "automatic",
    },
    review_predefined_client: {
      id: "review_predefined_client",
      label: "Review predefined OAuth client",
      mode: "manual",
      explanation: PREDEFINED_CLIENT_GUIDANCE,
    },
    wait_for_dcr_client: {
      id: "wait_for_dcr_client",
      label: "Wait for DCR client",
      mode: "automatic",
      explanation: "Click Connect in ChatGPT while this action is running.",
    },
    rerun_verification: {
      id: "rerun_verification",
      label: "Re-run verification",
      mode: "automatic",
    },
    copy_mcp_url: {
      id: "copy_mcp_url",
      label: "Copy MCP URL",
      mode: "client",
    },
  };
  return (
    definitions[action] ?? {
      id: action,
      label: action.replace(/_/g, " "),
      mode: "manual",
    }
  );
}

function lifecycleSummary(snapshot: ChatGptLifecycleSnapshot): string {
  if (snapshot.overall === "connected")
    return "Matching OAuth-client MCP tool-call attempts were observed; successful action and client-visible result are not verified.";
  if (snapshot.state === "READY_TO_COMPLETE_LOGIN") {
    return "OAuth is ready. Return to ChatGPT and complete sign-in.";
  }
  if (snapshot.state === "WAITING_FOR_CHATGPT_CLIENT") {
    if (snapshot.actions.includes("review_predefined_client")) return PREDEFINED_CLIENT_GUIDANCE;
    return "Waiting for ChatGPT to register an OAuth client.";
  }
  if (snapshot.overall === "stopped")
    return "The local server or public tunnel is stopped.";
  return "The ChatGPT connection needs attention. Review diagnostics and run the suggested repair.";
}

function unconfiguredChatGptStatus(
  container: Container,
): DashboardChatGptStatus {
  const snapshot = deriveChatGptLifecycle({
    receiptExists: false,
    serverAlive: false,
    tunnelRequired: false,
    tunnelAlive: false,
    checks: {},
  });
  return {
    configured: false,
    status: "unconfigured",
    state: snapshot.state,
    summary: "ChatGPT is not configured. Run `folderforge connect chatgpt`.",
    timeline: snapshot.timeline,
    diagnostics: snapshot.diagnostics,
    actions: [
      {
        id: "connect_chatgpt",
        label: "Connect ChatGPT",
        mode: "manual",
        command: `folderforge connect chatgpt --project ${quoteCliPath(container.projectRoot())}`,
      },
    ],
    configuration: {
      projectRoot: container.projectRoot(),
      policyMode: container.policy.getMode(),
      enabledAdapters: Object.entries(container.config.adapters)
        .filter(([, value]) => Boolean(value?.enabled))
        .map(([name]) => name),
    },
    lastChecked: new Date().toISOString(),
  };
}

function chatGptStatus(container: Container): DashboardChatGptStatus {
  const receiptPath = join(
    container.projectRoot(),
    ".folderforge",
    "chatgpt-connection.json",
  );
  if (!existsSync(receiptPath)) return unconfiguredChatGptStatus(container);
  const receipt = readConnectionReceipt(receiptPath);
  const serverAlive = processAlive(receipt.processes.serverPid);
  const tunnelAlive =
    receipt.connectivity.kind !== "cloudflared-quick" ||
    processAlive(receipt.processes.tunnelPid);
  const snapshot = refreshChatGptLifecycle(receipt, serverAlive, tunnelAlive);
  const actionIds = new Set(snapshot.actions);
  actionIds.add("copy_mcp_url");
  if (serverAlive) actionIds.add("restart_server");
  const localPort = (() => {
    try {
      return Number(new URL(receipt.connectivity.localUrl).port) || null;
    } catch {
      return null;
    }
  })();
  return redactSensitive({
    configured: true,
    status: snapshot.overall,
    state: snapshot.state,
    summary: lifecycleSummary(snapshot),
    mcpUrl: receipt.mcpUrl,
    timeline: snapshot.timeline,
    diagnostics: snapshot.diagnostics,
    actions: [...actionIds].map((action) =>
      actionDescriptor(action, receipt.projectRoot),
    ),
    configuration: {
      projectRoot: receipt.projectRoot,
      port: localPort,
      publicUrl: receipt.connectivity.publicUrl,
      tenant: receipt.tenant,
      profile: receipt.runtime?.profile ?? null,
      policyMode: receipt.runtime?.policyMode ?? container.policy.getMode(),
      resourcePolicy: receipt.runtime?.dcrClientPolicy ?? null,
      toolPreset: receipt.runtime?.toolsPreset ?? null,
      enabledAdapters: receipt.runtime?.adapters ?? [],
      loginConnections: receipt.runtime?.loginConnections ?? [],
      registration: receipt.registration,
      connectivity: receipt.connectivity.kind,
    },
    lastChecked: snapshot.updatedAt,
  });
}

function boundedLogTail(
  path: string,
  projectRoot: string,
  limit: number,
): string[] {
  const root = resolve(projectRoot);
  const target = resolve(path);
  if (target !== root && !target.startsWith(`${root}${sep}`)) {
    throw new Error("Log path is outside the active project boundary.");
  }
  if (!existsSync(target)) return [];
  const size = statSync(target).size;
  const bytesToRead = Math.min(size, 256 * 1024);
  const buffer = Buffer.alloc(bytesToRead);
  const fd = openSync(target, "r");
  try {
    readSync(fd, buffer, 0, bytesToRead, Math.max(0, size - bytesToRead));
  } finally {
    closeSync(fd);
  }
  return buffer
    .toString("utf8")
    .split("\n")
    .slice(size > bytesToRead ? 1 : 0)
    .filter(Boolean)
    .slice(-limit)
    .map(redactSensitiveText);
}

async function runChatGptDashboardAction(
  action: string,
  container: Container,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const root = container.projectRoot();
  if (
    action === "start_server" ||
    action === "restart_server" ||
    action === "restart_tunnel"
  ) {
    const descriptor = actionDescriptor(action, root);
    return {
      status: 202,
      body: {
        accepted: false,
        requiresTerminal: true,
        action: descriptor,
      },
    };
  }
  const commandArgs: Record<string, string[]> = {
    rerun_verification: ["status", "--project", root, "--json"],
    repair_auth0: [
      "repair",
      "--project",
      root,
      "--no-start",
      "--no-wait",
      "--json",
    ],
    enable_login_connection: [
      "repair",
      "--project",
      root,
      "--no-start",
      "--no-wait",
      "--json",
    ],
    repair_user_grant: [
      "repair",
      "--project",
      root,
      "--no-start",
      "--no-wait",
      "--json",
    ],
    wait_for_dcr_client: [
      "repair",
      "--project",
      root,
      "--no-start",
      "--wait",
      "--wait-timeout",
      "60",
      "--poll-interval",
      "2",
      "--json",
    ],
  };
  const args = commandArgs[action];
  if (!args) {
    return { status: 404, body: { error: "unknown_chatgpt_action", action } };
  }
  const result = await executeChatGptCli(args, { cwd: root });
  return {
    status: result.exitCode === 0 ? 200 : 409,
    body: redactSensitive({
      ok: result.exitCode === 0,
      output: result.output,
      status: result.receipt?.lifecycleSnapshot ?? null,
    }),
  };
}

async function runOperatorTool(
  registry: ToolRegistry,
  container: Container,
  principal: ToolPrincipal,
  tool: string,
  args: Record<string, unknown>,
) {
  const actionPrincipal: ToolPrincipal = {
    ...principal,
    id: `${principal.id}:operator-action`,
    roles: [
      ...new Set([
        ...(principal.roles ?? [principal.role]),
        MISSION_CONTROL_OPERATOR_ROLE,
      ]),
    ],
    sessionId: `${principal.id}:dashboard-session`,
  };
  let result = await registry.call(tool, args, { principal: actionPrincipal });
  if (result.approvalId) {
    const approval = container.policy.approvals.approve(
      result.approvalId,
      "once",
      principal.id,
    );
    container.audit.record({
      type: "approval_resolved",
      summary: `operator approve ${result.approvalId} (once)`,
      detail: {
        approvalId: result.approvalId,
        approverId: principal.id,
        requesterId: approval?.requesterId,
        binding: approval?.binding,
      },
    });
    result = await registry.call(tool, args, { principal: actionPrincipal });
  }
  return result;
}

const CF_RAW_CONNECTOR_TOKEN_RE =
  /\beyJ[A-Za-z0-9+/=_-]{20,}(?![.][A-Za-z0-9_-])/g;

function redactDashboardText(value: string): string {
  return redactSensitiveText(value).replace(
    CF_RAW_CONNECTOR_TOKEN_RE,
    "[REDACTED_TUNNEL_TOKEN]",
  );
}

function redactDashboardSensitive<T>(value: T): T {
  const redacted = redactSensitive(value);
  const scrub = (entry: unknown): unknown => {
    if (typeof entry === "string") {
      return entry.includes("eyJ")
        ? entry.replace(CF_RAW_CONNECTOR_TOKEN_RE, "[REDACTED_TUNNEL_TOKEN]")
        : entry;
    }
    if (Array.isArray(entry)) return entry.map(scrub);
    if (entry && typeof entry === "object") {
      return Object.fromEntries(
        Object.entries(entry).map(([k, v]) => [k, scrub(v)]),
      );
    }
    return entry;
  };
  return scrub(redacted) as T;
}

// A stop request can set status to "killed" before the tracked supervisor exits.
// This observation says nothing about descendants or listening endpoints.
function dashboardProcesses(processes: Container["processes"]) {
  return processes.list().map((session) => ({
    ...session,
    command: session.command.includes("eyJ")
      ? redactDashboardText(session.command)
      : session.command,
    terminalObserved: processes.hasObservedExit(session.sessionId),
  }));
}

function missionControlSnapshot(
  container: Container,
  registry: ToolRegistry,
  principal: ToolPrincipal,
  taskOffset: number,
  verificationOffset: number,
): Record<string, unknown> {
  const allTasks = container.workflows.listAll(principal);
  const { items: tasks, ...taskPage } = paginate(allTasks, taskOffset, 100);
  const capsules = container.capsules.list();
  const isolations = container.isolation.listObserved();
  const processes = dashboardProcesses(container.processes);
  const approvals = container.policy.approvals.pending();
  const allVerifications = container.verifications.listAll(principal);
  const { items: verifications, ...verificationPage } = paginate(allVerifications, verificationOffset, 100);
  const activeCalls = registry.listActiveCalls();
  const recentActivity = container.audit
    .recent(100)
    .filter((event) =>
      [
        "tool_call",
        "tool_result",
        "tool_error",
        "policy_deny",
        "process_event",
        "task_event",
      ].includes(event.type),
    )
    .slice(0, 50);
  const { activeCapsules, summary: capsuleSummary } = summarizeDashboardCapsules(capsules, Date.now());
  const proofPackCount = allTasks.reduce(
    (count, task) => count + task.proofPacks.length,
    0,
  );
  return redactDashboardSensitive({
    generatedAt: new Date().toISOString(),
    control: container.missionControl.describe(),
    workspace: {
      root: container.projectRoot(),
      active: container.workspace.getActive(),
      startupError: container.workspaceStartupError,
    },
    summary: {
      activeCalls: activeCalls.length,
      ...capsuleSummary,
      tasks: allTasks.length,
      runningTasks: allTasks.filter((task) => task.state === "running").length,
      pausedTasks: allTasks.filter((task) => task.state === "paused").length,
      pendingApprovals: approvals.length,
      managedProcesses: processes.length,
      activeProcesses: processes.filter(
        (process) => process.status === "running",
      ).length,
      isolations: isolations.length,
      proofPacks: proofPackCount,
      verificationRuns: allVerifications.length,
      runningVerifications: allVerifications.filter(
        (run) => run.state === "running",
      ).length,
      verificationIssues: allVerifications.filter(
        (run) => run.overall === "failed" || run.overall === "unavailable",
      ).length,
    },
    activeCalls,
    authorizedSessions: activeCapsules.map((capsule) => ({
      id: capsule.id,
      principalId: capsule.principalId,
      clientId: capsule.clientId,
      sessionId: capsule.sessionId,
      taskId: capsule.taskId,
      profile: capsule.profile,
      workspaceRoot: capsule.workspaceRoot,
      expiresAt: capsule.expiresAt,
      usage: capsule.usage,
      authorityRestriction: capsule.authorityRestriction,
    })),
    tasks,
    taskPage,
    approvals,
    verifications,
    verificationPage,
    processes,
    isolations,
    recentActivity,
  }) as Record<string, unknown>;
}

async function handle(
  req: IncomingMessage,
  res: ServerResponse,
  container: Container,
  registry: ToolRegistry,
  principal: ToolPrincipal,
  opts: DashboardOptions,
  sshOperatorWebSessions: SshOperatorWebSessions | null,
  quickApprovalSecret: Buffer,
): Promise<void> {
  const method = req.method ?? "GET";
  const url = new URL(req.url ?? "/", "http://localhost");
  const path = url.pathname;

  if (method === "GET" && path === "/events") {
    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    });
    const initialEntries = redactDashboardSensitive({
      entries: container.audit.recent(25),
    });
    res.write(`event: snapshot\ndata: ${JSON.stringify(initialEntries)}\n\n`);

    const unsubscribe = container.audit.subscribe((ev) => {
      if (res.writableEnded || res.destroyed) return;
      try {
        res.write(`event: audit\ndata: ${JSON.stringify(redactDashboardSensitive(ev))}\n\n`);
      } catch {
        /* client disconnected */
      }
    });

    const keepaliveTimer = setInterval(() => {
      if (res.writableEnded || res.destroyed) return;
      try {
        res.write(": keepalive\n\n");
      } catch {
        /* ignore */
      }
    }, SSE_KEEPALIVE_MS);
    if (typeof keepaliveTimer.unref === "function") {
      keepaliveTimer.unref();
    }

    let cleaned = false;
    const cleanupSse = () => {
      if (cleaned) return;
      cleaned = true;
      clearInterval(keepaliveTimer);
      unsubscribe();
    };
    req.once("close", cleanupSse);
    res.once("close", cleanupSse);
    res.once("error", cleanupSse);
    return;
  }

  // Accessible without the optional VS Code extension, but deliberately not
  // available to an unauthenticated, PORTS-forwarded browser session.
  if (method === 'GET' && path === '/fleet/owner-capability') {
    const ready = authenticatedLoopbackDashboardOwner(req, opts);
    res.setHeader('cache-control', 'no-store');
    return sendJson(res, 200, {
      ready, mode: ready ? 'dashboard-admin' : 'setup-required',
    });
  }

  // Elevated Fleet intents require a bearer admin when Dashboard auth is
  // configured. A tokenless, loopback-only Control Panel may stage the same
  // immutable intent without an extra credential, but it cannot grant host
  // execution: that still requires a separate host-local operator approval.
  // URL query tokens never authorize these privileged routes.
  const profileRoute = /^\/fleet\/(flt_[0-9a-f]{8})\/profile-intents(?:\/(req_[A-Za-z0-9_-]{3,72})(?:\/(apply))?)?$/.exec(path);
  const authorityRoute = /^\/fleet\/(flt_[0-9a-f]{8})\/execution-authority$/.exec(path);
  const oneClickRoute = /^\/fleet\/(flt_[0-9a-f]{8})\/one-click-trusted-host$/.exec(path);
  const reattachRoute = /^\/fleet\/(flt_[0-9a-f]{8})\/reattach$/.exec(path);
  // Same protected owner session as single-Fleet enrollment, but creates and
  // starts a NEW Fleet in one browser action. Ordinary PORTS tabs cannot use it.
  const quickStartRoute = path === '/fleet/quickstart';
  if (profileRoute || authorityRoute || oneClickRoute || quickStartRoute || reattachRoute) {
    if (reattachRoute) res.setHeader('cache-control', 'no-store');
    const authorization = req.headers.authorization;
    const presented = typeof authorization === 'string' && authorization.startsWith('Bearer ')
      ? authorization.slice(7).trim() : '';
    const verifiedBearer = Boolean(opts.token && presented &&
      timingSafeEqualStr(presented, opts.token));
    const tokenlessLocalOperator = !opts.token && opts.requireAuth !== true &&
      isLoopbackHost(opts.host) && isLoopbackHost(req.socket.remoteAddress ?? '');
    if (!verifiedBearer && !tokenlessLocalOperator) {
      return sendJson(res, 401, { error: 'UNAUTHORIZED' });
    }
    const host = req.headers.host;
    const origin = req.headers.origin;
    let validOrigin = false;
    try {
      if (typeof origin === 'string' && typeof host === 'string') {
        const parsed = new URL(origin);
        validOrigin = (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
          parsed.host.toLowerCase() === host.toLowerCase();
      }
    } catch { /* Missing/malformed origin fails closed. */ }
    const fetchSite = req.headers['sec-fetch-site'];
    // Same-origin browser GET requests commonly omit Origin. Fetch Metadata
    // is browser-controlled; permit that read-only form, never a POST/DELETE.
    const sameOriginBrowserRead = method === 'GET' &&
      origin === undefined && fetchSite === 'same-origin';
    if ((!validOrigin && !sameOriginBrowserRead) ||
        (fetchSite && fetchSite !== 'same-origin' && fetchSite !== 'none')) {
      return sendJson(res, 403, { error: 'HOST_OPERATOR_ORIGIN_DENIED' });
    }
    // Reattachment is deliberately limited to a signed loopback Dashboard
    // owner, even when the other consent routes support a verified SSH lease.
    if (reattachRoute) {
      if (!authenticatedLoopbackDashboardOwner(req, opts)) {
        return sendJson(res, 403, { error: 'VERIFIED_OWNER_SESSION_REQUIRED' });
      }
      if (method !== 'POST') return sendJson(res, 405, { error: 'METHOD_NOT_ALLOWED' });
      if (!sameOriginOperatorMutation(req)) {
        return sendJson(res, 403, { error: 'HOST_OPERATOR_ORIGIN_DENIED' });
      }
    }
    const service = container.trustedHostConsentService();
    if (!service) return sendJson(res, 503, { error: 'LOCAL_CONFIRMATION_UNAVAILABLE' });
    const instanceId = (profileRoute?.[1] ?? authorityRoute?.[1] ?? oneClickRoute?.[1] ?? reattachRoute?.[1])!;
    const requestId = profileRoute?.[2];
    const isApply = profileRoute?.[3] === 'apply';
    const operator = {
      id: adminPrincipalFromCredential(verifiedBearer ? presented : undefined).id,
      role: 'admin',
    };
    // One-click paths accept either (a) a signed, explicit token-authenticated
    // loopback Control Dashboard, or (b) a live owner-verified SSH session.
    // The request's Origin and Fetch Metadata were checked above.
    const dashboardOwner = authenticatedLoopbackDashboardOwner(req, opts);
    let verifiedSshAuthority: ReturnType<SshOperatorWebSessions['requirePrivilegedWrite']> | null = null;
    if ((oneClickRoute || quickStartRoute) && (method === 'POST' || method === 'DELETE') &&
        !dashboardOwner) {
      if (!sshOperatorWebSessions || !opts.sshOperatorBroker) {
        return sendJson(res, 403, { error: 'VERIFIED_OWNER_SESSION_REQUIRED' });
      }
      try {
        verifiedSshAuthority = sshOperatorWebSessions.requirePrivilegedWrite(req);
      } catch {
        return sendJson(res, 403, { error: 'VERIFIED_OWNER_SESSION_REQUIRED' });
      }
    }
    const applyOwnerProfile = (
      id: string, tuple: FleetProfileTuple,
      commit: (approved: FleetProfileTuple, upgradeAuth: boolean) => void,
    ) => dashboardOwner
      ? service.applyAuthenticatedDashboardProfile(id, tuple, operator, commit)
      : service.applyVerifiedSshProfile(id, tuple, operator, opts.sshOperatorBroker!,
          verifiedSshAuthority!, commit);
    try {
      if (reattachRoute) {
        if ((req.headers['content-type'] ?? '').toString().split(';')[0]?.trim().toLowerCase() !== 'application/json') {
          return sendJson(res, 415, { error: 'INVALID_CONTENT_TYPE' });
        }
        const body = await readJsonBody(req);
        if (!body || Array.isArray(body) || Object.keys(body).length !== 2 ||
            typeof body.previousRequestId !== 'string' ||
            !/^req_[A-Za-z0-9_-]{3,72}$/.test(body.previousRequestId) ||
            typeof body.projectPath !== 'string' || !body.projectPath.trim()) {
          return sendJson(res, 400, { error: 'INVALID_FLEET_REATTACHMENT_REQUEST' });
        }
        // Match the Fleet deletion guard: a separate quick/named Cloudflare
        // record on this port is not proof of teardown, including "stopped"
        // or "failed". Inspect only; never stop or delete exposure here.
        const current = container.fleet.getCurrentForAuthorization(instanceId);
        const hasCloudflareExposure = () => container.tunnels.list().some(tunnel => tunnel.targetPort === current.port);
        if (hasCloudflareExposure()) {
          return sendJson(res, 409, { error: 'FLEET_CLOUDFLARE_EXPOSURE_UNVERIFIED' });
        }
        // As in Fleet deletion, a legacy stopped record is not proof that
        // its listener or managed process exited. Probe by exclusive bind,
        // never by contacting the MCP endpoint or signalling a process.
        const portFree = await new Promise<boolean>(resolvePort => {
          const probe = createTcpServer(socket => socket.destroy());
          probe.once('error', () => resolvePort(false));
          probe.listen({ host: '127.0.0.1', port: current.port, exclusive: true }, () => {
            probe.close(error => resolvePort(!error));
          });
        });
        if (!portFree || container.processes.list().some(session =>
          session.command.includes(`${instanceId}.yaml`) &&
          (session.status === 'running' || (session.pid !== undefined && defaultPidAlive(session.pid))))) {
          return sendJson(res, 409, { error: 'FLEET_EXECUTOR_TERMINATION_UNVERIFIED' });
        }
        // The probe awaited I/O: recheck persisted inventory and exposure
        // immediately before the synchronous service transaction.
        const latest = container.fleet.getCurrentForAuthorization(instanceId);
        if (JSON.stringify(latest) !== JSON.stringify(current)) {
          return sendJson(res, 409, { error: 'FLEET_AUTHORITY_STALE' });
        }
        if (hasCloudflareExposure()) {
          return sendJson(res, 409, { error: 'FLEET_CLOUDFLARE_EXPOSURE_UNVERIFIED' });
        }
        // Exact persisted authority and the old/new directory identity are
        // verified by the service, never by claims in the request body.
        const result = service.reattachAuthenticatedDashboard(
          instanceId, body.previousRequestId, body.projectPath, operator,
        );
        return sendJson(res, 200, {
          instance: publicFleetInstance(result.instance),
          credential: result.credential,
          grantId: result.grantId,
        });
      }
      if (quickStartRoute && method === 'POST') {
        // No future/project-global host grant: all privileges remain scoped to
        // the freshly provisioned Fleet identity, exact real path, and tuple.
        if (!(req.headers['content-type'] ?? '').toString().startsWith('application/json')) {
          return sendJson(res, 415, { error: 'INVALID_CONTENT_TYPE' });
        }
        const body = await readJsonBody(req);
        if (!body || Object.keys(body).some(key => key !== 'projectPath' && key !== 'port') ||
            (body.port !== undefined && !validFleetPort(body.port)) ||
            typeof body.projectPath !== 'string' || !body.projectPath.trim()) {
          return sendJson(res, 400, { error: 'INVALID_QUICKSTART_REQUEST' });
        }
        const created = await runOperatorTool(registry, container, principal, 'provision_create', {
          projectPath: body.projectPath.trim(),
          ...(body.port !== undefined ? { port: body.port } : {}),
          toolsPreset: 'full',
          policyMode: 'danger',
          terminalExecution: 'sandbox-required',
          authMode: 'token',
        });
        if (!created.ok) return sendJson(res, 409, {
          ...created, ...(body.port !== undefined && /^Port [0-9]+ is already/.test(created.error ?? '')
            ? fleetPortError(new Error('FLEET_PORT_BUSY')) : {}),
        });
        const provisioned = created.data as { id?: unknown; token?: unknown } | undefined;
        if (typeof provisioned?.id !== 'string' || typeof provisioned.token !== 'string') {
          return sendJson(res, 500, { error: 'FLEET_CREATE_RESULT_INVALID' });
        }
        const newId = provisioned.id;
        const tuple = {
          toolsPreset: 'full', policyMode: 'danger', terminalExecution: 'trusted-host' as const,
        };
        try {
          applyOwnerProfile(
            newId, tuple,
            (approved, upgradeAuth) => {
              if (upgradeAuth) throw new Error('UNEXPECTED_AUTH_UPGRADE');
              container.fleet.updateProfileAtomically(newId, approved, service);
            },
          );
        } catch (error) {
          // The Fleet remains sandbox-required, never silently host-authorized.
          // Preserve its new token in this owner-only, no-store response for recovery.
          res.setHeader('cache-control', 'no-store');
          return sendJson(res, 409, {
            ok: false, error: 'QUICKSTART_PROFILE_NOT_GRANTED',
            message: error instanceof Error ? error.message : 'HOST_CONSENT_FAILED',
            data: { id: newId, token: provisioned.token },
          });
        }
        let activation: { status: 'start_requested' | 'failed'; message?: string };
        try {
          // The leased owner channel must still be live immediately before spawn.
          if (!dashboardOwner) opts.sshOperatorBroker!.assertAuthorityLive(verifiedSshAuthority!);
          container.fleet.start(newId);
          activation = { status: 'start_requested' };
        } catch (error) {
          activation = {
            status: 'failed',
            message: error instanceof Error ? error.message : 'INSTANCE_START_FAILED',
          };
        }
        res.setHeader('cache-control', 'no-store');
        return sendJson(res, 201, {
          ok: true,
          data: {
            id: newId, token: provisioned.token,
            instance: publicFleetInstance(container.fleet.get(newId)),
            activation,
          },
        });
      }
      if (method === 'GET' && oneClickRoute) {
        return sendJson(res, 200, {
          ...service.status(instanceId),
          runtime: container.fleet.effectiveExecutionStatus(instanceId),
        });
      }
      if (method === 'DELETE' && oneClickRoute) {
        // Same verified owner/cookie-CSRF as grant issuance. Revocation takes
        // precedence over any process-stop outcome; never advertise stopped
        // until the Fleet PID/session reconciliation can verify it.
        service.revokeFromLocal(instanceId);
        const affected = container.fleet.reconcileRevokedTrustedHosts();
        return sendJson(res, 200, {
          status: 'revoked',
          stopAffected: affected.includes(instanceId),
          runtime: container.fleet.effectiveExecutionStatus(instanceId),
        });
      }
      if (method === 'POST' && oneClickRoute) {
        if (!(req.headers['content-type'] ?? '').toString().startsWith('application/json')) {
          return sendJson(res, 415, { error: 'INVALID_CONTENT_TYPE' });
        }
        const body = await readJsonBody(req);
        if (!body || Object.keys(body).length !== 3 ||
            typeof body.toolsPreset !== 'string' || typeof body.policyMode !== 'string' ||
            body.terminalExecution !== 'trusted-host') {
          return sendJson(res, 400, { error: 'INVALID_FLEET_PROFILE' });
        }
        const tuple = {
          toolsPreset: body.toolsPreset,
          policyMode: body.policyMode,
          terminalExecution: 'trusted-host' as const,
        };
        const before = container.fleet.get(instanceId);
        const sameSavedTuple =
          before.toolsPreset === tuple.toolsPreset &&
          before.policyMode === tuple.policyMode &&
          before.terminalExecution === tuple.terminalExecution;
        let alreadyGranted = false;
        if (sameSavedTuple) {
          try {
            service.assertAuthorized(instanceId, tuple);
            alreadyGranted = true;
          } catch { /* Do not trust the saved tuple without a live scoped grant. */ }
        }
        // A deliberate owner click may need to transition an older running
        // sandbox child. Never elevate while the old PID remains alive or the
        // stop outcome cannot be verified. Already-enabled children are left
        // untouched to keep one-click retry idempotent.
        if (!alreadyGranted &&
            (['running', 'starting', 'stopping'].includes(before.state) ||
              before.pid !== undefined || before.sessionId !== undefined ||
              before.lastError?.startsWith('FLEET_PROFILE_STOP_UNVERIFIED'))) {
          await container.fleet.stopForTrustedHostTransition(instanceId);
        }
        let oneTimeToken: string | undefined;
        const result = applyOwnerProfile(
          instanceId, tuple,
          (approved, upgradeAuth) => {
            if (upgradeAuth) {
              const enrolled = container.fleet.enableSecureProfileAtomically(
                instanceId, approved, service,
              );
              oneTimeToken = enrolled.token;
            } else {
              container.fleet.updateProfileAtomically(instanceId, approved, service);
            }
          },
        );
        // The owner's ONE enable action should start a stopped Fleet child,
        // not require another manual "Start local" step. Persisted authority
        // is independent of startup success: never claim a running process
        // if spawn, lifecycle or health verification fails.
        const current = container.fleet.get(instanceId);
        let activation: { status: 'start_requested' | 'not_started' | 'failed'; message?: string } =
          { status: 'not_started' };
        if (current.state === 'stopped' || current.state === 'failed') {
          try {
            container.fleet.start(instanceId);
            activation = { status: 'start_requested' };
          } catch (error) {
            activation = {
              status: 'failed',
              message: error instanceof Error ? error.message : 'INSTANCE_START_FAILED',
            };
          }
        }
        res.setHeader('cache-control', 'no-store');
        return sendJson(res, 200, {
          status: 'persisted', newlyApproved: result.newlyApproved,
          activation,
          ...(oneTimeToken ? { credential: { kind: 'token', value: oneTimeToken } } : {}),
          instance: publicFleetInstance(container.fleet.get(instanceId)),
          runtime: container.fleet.effectiveExecutionStatus(instanceId),
        });
      }
      if (method === 'POST' && profileRoute && !requestId) {
        if (!(req.headers['content-type'] ?? '').toString().startsWith('application/json')) {
          return sendJson(res, 415, { error: 'INVALID_CONTENT_TYPE' });
        }
        const body = await readJsonBody(req);
        if (!body || Object.keys(body).length !== 3 ||
            typeof body.toolsPreset !== 'string' || typeof body.policyMode !== 'string' ||
            body.terminalExecution !== 'trusted-host') {
          return sendJson(res, 400, { error: 'INVALID_FLEET_PROFILE' });
        }
        const result = service.requestProfile(instanceId, {
          toolsPreset: body.toolsPreset, policyMode: body.policyMode,
          terminalExecution: 'trusted-host',
        }, operator);
        return sendJson(res, result.status === 'pending' ? 202 : 200, result);
      }
      if (method === 'POST' && requestId && isApply) {
        const applied = service.applyApprovedProfile(instanceId, requestId, (tuple) =>
          container.fleet.updateProfileAtomically(instanceId, tuple, service));
        return sendJson(res, 200, {
          status: 'persisted',
          instance: publicFleetInstance(applied),
          runtime: container.fleet.effectiveExecutionStatus(instanceId),
        });
      }
      if (method === 'GET' && requestId && !isApply) return sendJson(res, 200, service.status(instanceId, requestId));
      if (method === 'DELETE' && requestId) {
        service.cancelPending(instanceId, requestId, operator);
        return sendJson(res, 200, { status: 'cancelled' });
      }
      if (method === 'GET' && !requestId) {
        return sendJson(res, 200, {
          authority: 'local-operator-only',
          ...service.status(instanceId),
          runtime: container.fleet.effectiveExecutionStatus(instanceId),
        });
      }
    } catch (error) {
      // Reattachment handles a newly minted credential. Never echo raw
      // transaction errors or sensitive serialized state from this route.
      if (reattachRoute) return sendJson(res, 409, { error: 'FLEET_REATTACHMENT_FAILED' });
      return sendJson(res, 409, {
        error: error instanceof Error ? error.message : 'HOST_CONSENT_FAILED',
      });
    }
    return sendJson(res, 405, { error: 'METHOD_NOT_ALLOWED' });
  }

  if (method === "GET" && path === "/app") {
    // The canonical mount has a trailing slash so the SPA's relative assets
    // resolve under /app/. Preserve the query string (?token= flows through).
    res.writeHead(308, { location: `/app/${url.search}` });
    res.end();
    return;
  }

  if (method === "GET" && (path === "/app/" || path.startsWith("/app/"))) {
    return serveMissionControlApp(res, path);
  }

  // Directory browsing for the SPA folder picker, restricted to the widest
  // directory the operator lets this control plane govern.
  if (method === "POST" && path === "/fs/browse") {
    const body = await readJsonBody(req);
    const roots = fsAllowedRoots(container);
    const osRoot = resolveOsRoot();
    const osRoots = discoverOsRoots().filter(
      (r) => canonicalBrowseTarget(container, roots, resolve(r)) !== undefined,
    );
    const defaultFleetPath =
      canonicalBrowseTarget(container, roots, resolve(osRoot)) !== undefined
        ? resolve(osRoot)
        : roots[0]!;
    const target = resolve(
      typeof body?.path === "string" && body.path.length > 0
        ? body.path
        : defaultFleetPath,
    );
    const canonicalTarget = canonicalBrowseTarget(container, roots, target);
    if (!canonicalTarget) {
      return sendJson(res, 403, {
        error: "forbidden",
        message: `Browsing is restricted to the allowed roots: ${roots.join(", ")}`,
      });
    }
    let entries;
    try {
      entries = readdirSync(canonicalTarget, { withFileTypes: true });
    } catch {
      return sendJson(res, 404, {
        error: "not_found",
        message: "Not a readable directory.",
      });
    }
    const directories = entries
      .filter((e) => {
        if (!e.isDirectory()) return false;
        if (e.name === "node_modules" || e.name.startsWith(".")) return false;
        try {
          return !lstatSync(join(canonicalTarget, e.name)).isSymbolicLink();
        } catch {
          return false;
        }
      })
      .map((e) => ({ name: e.name, path: join(target, e.name) }))
      .sort((a, b) => a.name.localeCompare(b.name));
    const offset = body?.offset ?? 0;
    if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0) {
      return sendJson(res, 400, { error: 'invalid_offset' });
    }
    const { items: folderPage, ...page } = paginate(directories, offset, 200);
    return sendJson(res, 200, {
      path: target,
      parent: dirname(target),
      canGoUp:
        dirname(target) !== target &&
        canonicalBrowseTarget(container, roots, dirname(target)) !== undefined,
      home: homedir(),
      osRoot: resolve(osRoot),
      osRoots,
      defaultFleetPath,
      root: roots.find((r) => isWithinDir(r, target)) ?? roots[0],
      allowedRoots: roots,
      directories: folderPage,
      ...page,
    });
  }

  if (method === "POST" && path === "/fs/mkdir") {
    const body = await readJsonBody(req);
    const roots = fsAllowedRoots(container);
    const parent = resolve(String(body?.path ?? ""));
    const name = String(body?.name ?? "").trim();
    if (
      !name ||
      name.includes("/") ||
      name.includes("\\") ||
      name === "." ||
      name === ".."
    ) {
      return sendJson(res, 400, {
        error: "invalid_request",
        message: "Invalid folder name.",
      });
    }
    const target = join(parent, name);
    const canonicalTarget = canonicalBrowseTarget(container, roots, target);
    if (!canonicalTarget) {
      return sendJson(res, 403, {
        error: "forbidden",
        message: `Creating folders is restricted to the allowed roots: ${roots.join(", ")}`,
      });
    }
    try {
      mkdirSync(canonicalTarget, { recursive: true });
    } catch (err) {
      return sendJson(res, 409, {
        error: "mkdir_failed",
        message: String(err),
      });
    }
    container.audit.record({
      type: "dashboard_action",
      summary: `mkdir ${target} (principal ${principal.id})`,
    });
    return sendJson(res, 200, { ok: true, path: target });
  }

  if (method === "GET" && (path === "/" || path === "/index.html")) {
    // The Mission Control SPA is the primary UI: root goes straight to it.
    res.writeHead(308, { location: `/app/${url.search}` });
    res.end();
    return;
  }

  if (method === "GET" && path === "/status") {
    const active = container.workspace.getActive();
    return sendJson(res, 200, {
      server: {
        name: container.config.server.name,
        transport: container.config.server.transport,
        version: readFolderForgeVersion(),
      },
      workspace: {
        active: Boolean(active),
        projectRoot: container.projectRoot(),
        name: active?.name ?? null,
        languageHints: active?.languageHints ?? [],
        startupError: container.workspaceStartupError,
        allowedDirectories: container.config.workspace.allowedDirectories,
        browsePoint: fsBrowsePoint(container),
      },
      policy: container.policy.describe(),
      runtimeSettings: container.runtimeSettings.describe(),
      capsules: container.capsules.describe(),
      isolation: container.isolation.describe(),
      missionControl: container.missionControl.describe(),
      tools: {
        active: registry.listActive().length,
        total: registry.listAll().length,
      },
      mcpRuntime: getActiveHttpMcpSnapshot(),
      pendingApprovals: container.policy.approvals.pending().length,
    });
  }

  if (method === "GET" && path === "/mission-control") {
    const taskOffset = Number(url.searchParams.get("taskOffset") ?? 0);
    const verificationOffset = Number(url.searchParams.get("verificationOffset") ?? 0);
    if (![taskOffset, verificationOffset].every(offset => Number.isSafeInteger(offset) && offset >= 0)) {
      return sendJson(res, 400, { error: "invalid_offset" });
    }
    return sendJson(
      res,
      200,
      missionControlSnapshot(container, registry, principal, taskOffset, verificationOffset),
    );
  }

  if (method === "POST" && path === "/mission-control/write-freeze") {
    const body = await readJsonBody(req);
    if (typeof body?.enabled !== "boolean") {
      return sendJson(res, 400, {
        error: "invalid_write_freeze",
        message: "enabled must be a boolean.",
      });
    }
    const before = container.missionControl.describe();
    const control = container.missionControl.setWriteFreeze(
      body.enabled,
      principal.id,
    );
    container.audit.record({
      type: "policy_change",
      summary: body.enabled
        ? "mission_control_write_freeze_enabled"
        : "mission_control_write_freeze_disabled",
      detail: { actorId: principal.id, before, after: control },
    });
    return sendJson(res, 200, { control });
  }

  const missionTaskMatch =
    /^\/mission-control\/tasks\/([^/]+)\/(pause|cancel)$/.exec(path);
  if (method === "POST" && missionTaskMatch) {
    const id = decodeURIComponent(missionTaskMatch[1]!);
    const action = missionTaskMatch[2]!;
    const body = await readJsonBody(req);
    const result = await runOperatorTool(
      registry,
      container,
      principal,
      action === "pause" ? "workflow_pause" : "workflow_cancel",
      {
        id,
        ...(action === "pause" && typeof body?.reason === "string"
          ? { reason: body.reason }
          : {}),
      },
    );
    return sendJson(res, result.ok ? 200 : 409, result);
  }

  const missionProcessMatch =
    /^\/mission-control\/processes\/([^/]+)\/(stop|kill)$/.exec(path);
  if (method === "POST" && missionProcessMatch) {
    const sessionId = decodeURIComponent(missionProcessMatch[1]!);
    const action = missionProcessMatch[2]!;
    const result = await runOperatorTool(
      registry,
      container,
      principal,
      action === "stop" ? "process_stop" : "process_kill",
      { sessionId },
    );
    return sendJson(res, result.ok ? 200 : 409, result);
  }

  const missionCapsuleMatch =
    /^\/mission-control\/capsules\/([^/]+)\/revoke$/.exec(path);
  if (method === "POST" && missionCapsuleMatch) {
    const id = decodeURIComponent(missionCapsuleMatch[1]!);
    const capsule = container.capsules.revoke(id, principal.id);
    if (!capsule) return sendJson(res, 404, { error: "capsule_not_found", id });
    container.audit.record({
      type: "policy_change",
      summary: `mission_control_capsule_revoked:${id}`,
      detail: { actorId: principal.id, capsuleId: id },
    });
    return sendJson(res, 200, { capsule });
  }

  const missionIsolationMatch =
    /^\/mission-control\/isolations\/([^/]+)\/(rollback|discard)$/.exec(path);
  if (method === "POST" && missionIsolationMatch) {
    const id = decodeURIComponent(missionIsolationMatch[1]!);
    const action = missionIsolationMatch[2]!;
    const result = await runOperatorTool(
      registry,
      container,
      principal,
      action === "rollback" ? "isolation_rollback" : "isolation_discard",
      { id },
    );
    return sendJson(res, result.ok ? 200 : 409, result);
  }

  const recovery = /^\/fleet\/(flt_[a-f0-9]{8})\/recover$/.exec(path);
  if (method === 'POST' && recovery) {
    res.setHeader('cache-control', 'no-store');
    const isOwner = () => authenticatedLoopbackDashboardOwner(req, opts) && sameOriginOperatorMutation(req);
    const ownerRequired = { error: 'SIGNED_OWNER_REQUIRED', message: 'Open the signed Dashboard link in this browser.' };
    if (!isOwner()) return sendJson(res, 403, ownerRequired);
    if ((req.headers['content-type'] ?? '').toString().split(';')[0]?.trim().toLowerCase() !== 'application/json') {
      return sendJson(res, 415, { error: 'INVALID_CONTENT_TYPE' });
    }
    const body = await readJsonBody(req);
    if (req.aborted || res.destroyed) return;
    if (!body || typeof body !== 'object' || Array.isArray(body) ||
        Object.keys(body).length !== 1 || !validFleetPort(body.expectedPort)) {
      return sendJson(res, 400, { error: 'INVALID_FLEET_RECOVERY_REQUEST' });
    }
    if (!isOwner()) return sendJson(res, 403, ownerRequired);
    if (container.missionControl.isWriteFreezeActive()) {
      return sendJson(res, 409, fleetRuntimeRecoveryError(new Error('FLEET_WRITE_FROZEN')));
    }
    const id = recovery[1]!;
    const { expectedPort } = body;
    try {
      // This cached record is used only for extra denials. The manager must
      // independently verify durable state and evidence under the writer lock.
      const current = container.fleet.get(id);
      if (current.port !== expectedPort) throw new Error('FLEET_PORT_CHANGED');
      const project = canonicalCandidatePath(current.projectPath);
      if (!container.config.workspace.allowedDirectories.some(root =>
        isPathWithin(canonicalCandidatePath(resolve(root)), project))) {
        throw new Error('FLEET_RECOVERY_SCOPE_DENIED');
      }
      if (container.tunnels.list().some(tunnel => tunnel.targetPort === expectedPort)) {
        throw new Error('FLEET_CLOUDFLARE_EXPOSURE_UNVERIFIED');
      }
      if (container.processes.list().some(session => session.command.includes(id + '.yaml') &&
            (session.status === 'running' || (session.pid !== undefined && defaultPidAlive(session.pid))))) {
        throw new Error('FLEET_RUNTIME_TEARDOWN_UNVERIFIED');
      }
      container.audit.record({ type: 'dashboard_action', summary: 'fleet_runtime_recovery_requested',
        detail: { actorId: principal.id, id, expectedPort } }, { required: true });
      return sendJson(res, 200, { ok: true, data: publicFleetInstance(container.fleet.recoverRuntime(id, expectedPort)) });
    } catch (error) {
      return sendJson(res, 409, fleetRuntimeRecoveryError(error));
    }
  }

  const portEdit = /^\/fleet\/(flt_[a-f0-9]{8})\/port$/.exec(path);
  if (method === 'POST' && (portEdit || path === '/fleet/port/check' || path === '/fleet/reload')) {
    res.setHeader('cache-control', 'no-store');
    const signedOwner = () => authenticatedLoopbackDashboardOwner(req, opts) && sameOriginOperatorMutation(req);
    if (!signedOwner()) {
      return sendJson(res, 403, { error: 'SIGNED_OWNER_REQUIRED', message: 'Open the signed Dashboard link in this browser.' });
    }
    if ((req.headers['content-type'] ?? '').toString().split(';')[0]?.trim().toLowerCase() !== 'application/json') {
      return sendJson(res, 415, { error: 'INVALID_CONTENT_TYPE' });
    }
    const body = await readJsonBody(req);
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return sendJson(res, 400, { error: 'INVALID_FLEET_SETTINGS_REQUEST' });
    }
    try {
      if (path === '/fleet/port/check') {
        if (Object.keys(body).some(key => key !== 'port' && key !== 'id') ||
            (body.port !== undefined && !validFleetPort(body.port)) ||
            (body.id !== undefined && (typeof body.id !== 'string' || !/^flt_[a-f0-9]{8}$/.test(body.id)))) {
          return sendJson(res, 400, { error: 'INVALID_FLEET_PORT', message: 'Use an integer port from 1024 to 65535.' });
        }
        if (body.id !== undefined) container.fleet.getCurrentForAuthorization(body.id);
        const exposed = (candidate: number) => container.tunnels.list().some(tunnel => tunnel.targetPort === candidate);
        const port = body.port ?? await container.fleet.availablePort(exposed);
        const available = (body.port === undefined || await container.fleet.checkPortAvailability(port, body.id)) &&
          !exposed(port);
        return sendJson(res, 200, { ok: true, port, available,
          ...(!available ? { message: fleetPortError(new Error('FLEET_PORT_BUSY')).message } : {}) });
      }
      const assertWritable = () => {
        if (container.missionControl.isWriteFreezeActive()) throw new Error('FLEET_WRITE_FROZEN');
      };
      assertWritable();
      if (path === '/fleet/reload') {
        if (Object.keys(body).length) return sendJson(res, 400, { error: 'INVALID_FLEET_RELOAD' });
        container.audit.record({ type: 'dashboard_action', summary: 'fleet_passive_reload_requested',
          detail: { actorId: principal.id } }, { required: true });
        return sendJson(res, 200, { ok: true, ...container.fleet.reloadPassiveInventory() });
      }
      const id = portEdit![1]!;
      const { port, expectedPort } = body;
      if (Object.keys(body).length !== 2 || !validFleetPort(port) || !validFleetPort(expectedPort)) {
        return sendJson(res, 400, { error: 'INVALID_FLEET_PORT', message: 'Use an integer port from 1024 to 65535.' });
      }
      const saved = await container.fleet.updatePort(id, port, expectedPort, () => {
        // Recheck authority after asynchronous bind, inside the Fleet writer lock.
        assertWritable();
        if (!signedOwner()) return false;
        if (container.tunnels.list().some(tunnel => tunnel.targetPort === expectedPort || tunnel.targetPort === port)) {
          throw new Error('FLEET_CLOUDFLARE_EXPOSURE_UNVERIFIED');
        }
        if (container.processes.list().some(session => session.command.includes(id + '.yaml') &&
              (session.status === 'running' || (session.pid !== undefined && defaultPidAlive(session.pid))))) {
          throw new Error('FLEET_PORT_NOT_QUIESCENT');
        }
        container.audit.record({ type: 'dashboard_action', summary: 'fleet_port_change_requested',
          detail: { actorId: principal.id, id, expectedPort, port } }, { required: true });
        return true;
      });
      return sendJson(res, 200, { ok: true, data: publicFleetInstance(saved) });
    } catch (error) {
      return sendJson(res, 409, fleetPortError(error));
    }
  }

  if (method === "GET" && path === "/fleet") {
    return sendJson(res, 200, {
      instances: container.fleet.list().map(publicFleetInstance),
    });
  }

  // Both destructive actions require the signed loopback owner, same origin
  // and explicit target confirmation. Bulk additionally fences the inventory.
  const fleetDeleteMatch = /^\/fleet\/(flt_[a-f0-9]{8})\/delete$/.exec(path);
  if (method === 'POST' && (path === '/fleet/delete-all' || fleetDeleteMatch)) {
    const singleId = fleetDeleteMatch?.[1];
    if (!authenticatedLoopbackDashboardOwner(req, opts) || !sameOriginOperatorMutation(req)) {
      return sendJson(res, 403, { error: 'SIGNED_OWNER_REQUIRED', message: 'Open the signed Dashboard link in this browser.' });
    }
    if ((req.headers['content-type'] ?? '').toString().split(';')[0]?.trim().toLowerCase() !== 'application/json') {
      return sendJson(res, 415, { error: 'INVALID_CONTENT_TYPE' });
    }
    if (container.missionControl.isWriteFreezeActive()) {
      return sendJson(res, 409, { error: 'FLEET_WRITE_FROZEN' });
    }
    const body = await readJsonBody(req);
    const ids: unknown = singleId ? [body?.id] : body?.ids;
    const confirmation = singleId ? 'DELETE FLEET' : 'DELETE ALL FLEETS';
    if (body?.confirmation !== confirmation || (singleId && body?.id !== singleId) || !Array.isArray(ids) ||
        ids.some(id => typeof id !== 'string' || !/^flt_[a-f0-9]{8}$/.test(id)) ||
        new Set(ids).size !== ids.length) {
      return sendJson(res, 400, { error: 'FLEET_CONFIRMATION_REQUIRED' });
    }
    const current = container.fleet.list().map(instance => instance.id);
    if (singleId ? !current.includes(singleId) : current.length !== ids.length || current.some(id => !ids.includes(id))) {
      return sendJson(res, 409, { error: 'FLEET_INVENTORY_CHANGED', message: 'Fleet inventory changed. Refresh and confirm again.' });
    }
    container.audit.record({
      type: 'dashboard_action', summary: singleId ? 'fleet_delete_requested' : 'fleet_delete_all_requested',
      detail: { actorId: principal.id, ids },
    }, { required: true });
    const deleted: string[] = [];
    const failed: Array<{ id: string; error: string }> = [];
    for (const id of ids as string[]) {
      if (container.missionControl.isWriteFreezeActive()) {
        failed.push({ id, error: 'Write freeze active. Fleet retained.' });
        continue;
      }
      const result = await runOperatorTool(registry, container, principal, 'provision_destroy', { id, stopFirst: true });
      if (result.ok) deleted.push(id);
      else failed.push({ id, error: container.policy.secret.redact(result.error ?? 'Fleet deletion refused.') });
    }
    const remaining = container.fleet.list().map(instance => instance.id);
    return sendJson(res, 200, { ok: failed.length === 0 && (singleId ? !remaining.includes(singleId) : remaining.length === 0), deleted, failed, remaining });
  }

  if (method === "POST" && path === "/fleet") {
    const body = await readJsonBody(req);
    const projectPath =
      typeof body?.projectPath === "string" ? body.projectPath.trim() : "";
    if (!projectPath) {
      return sendJson(res, 400, {
        error: "invalid_fleet_create",
        message: "projectPath (string) is required.",
      });
    }
    if (body?.port !== undefined && !validFleetPort(body.port)) {
      return sendJson(res, 400, { error: 'INVALID_FLEET_PORT', message: 'Use an integer port from 1024 to 65535.' });
    }
    const result = await runOperatorTool(
      registry,
      container,
      principal,
      "provision_create",
      {
        projectPath,
        ...(body?.port !== undefined ? { port: body.port } : {}),
        ...(typeof body?.name === "string" ? { name: body.name } : {}),
        ...(typeof body?.toolsPreset === "string"
          ? { toolsPreset: body.toolsPreset }
          : {}),
        ...(typeof body?.policyMode === "string"
          ? { policyMode: body.policyMode }
          : {}),
        ...(typeof body?.terminalExecution === "string"
          ? { terminalExecution: body.terminalExecution }
          : {}),
        ...(typeof body?.authMode === "string"
          ? { authMode: body.authMode }
          : {}),
        ...(typeof body?.allowPublicNoAuth === "boolean"
          ? { allowPublicNoAuth: body.allowPublicNoAuth }
          : {}),
        ...(typeof body?.apiKey === "string" ? { apiKey: body.apiKey } : {}),
        ...(body?.oauth && typeof body.oauth === "object"
          ? { oauth: body.oauth }
          : {}),
      },
    );
    if (!result.ok && body?.port !== undefined && /^Port [0-9]+ is already/.test(result.error ?? '')) {
      return sendJson(res, 409, { ok: false, ...fleetPortError(new Error('FLEET_PORT_BUSY')) });
    }
    return sendJson(res, result.ok ? 201 : 409, result);
  }

  const fleetLifecycleMatch = /^\/fleet\/([^/]+)\/(start|stop|restart)$/.exec(
    path,
  );
  if (method === "POST" && fleetLifecycleMatch) {
    const id = decodeURIComponent(fleetLifecycleMatch[1]!);
    const action = fleetLifecycleMatch[2]!;
    // A persistent trusted-host grant must not turn the OLD tokenless
    // localhost lifecycle endpoint into ambient authority to launch an
    // OS-privileged child. Recheck the live owner session and CSRF at every
    // start/restart, including after crashes and subsequent app launches.
    if (action !== "stop") {
      const instance = container.fleet.get(id);
      if (instance.terminalExecution === 'trusted-host') {
        if (!authenticatedLoopbackDashboardOwner(req, opts)) {
          if (!sshOperatorWebSessions || !opts.sshOperatorBroker) {
            return sendJson(res, 403, { error: 'VERIFIED_OWNER_SESSION_REQUIRED' });
          }
          try {
            sshOperatorWebSessions.requirePrivilegedWrite(req);
          } catch {
            return sendJson(res, 403, { error: 'VERIFIED_OWNER_SESSION_REQUIRED' });
          }
        }
      }
    }
    const tool =
      action === "start"
        ? "provision_start"
        : action === "stop"
          ? "provision_stop"
          : "provision_restart";
    const result = await runOperatorTool(registry, container, principal, tool, {
      id,
    });
    return sendJson(res, result.ok ? 200 : 409, result);
  }

  const fleetAutoRestartMatch = /^\/fleet\/([^/]+)\/auto-restart$/.exec(path);
  if (method === "POST" && fleetAutoRestartMatch) {
    const id = decodeURIComponent(fleetAutoRestartMatch[1]!);
    const body = await readJsonBody(req);
    if (typeof body?.enabled !== "boolean") {
      return sendJson(res, 400, {
        error: "invalid_auto_restart",
        message: "enabled must be a boolean.",
      });
    }
    const result = await runOperatorTool(
      registry,
      container,
      principal,
      "provision_update",
      {
        id,
        autoRestart: body.enabled,
      },
    );
    return sendJson(res, result.ok ? 200 : 409, result);
  }

  const fleetPresetMatch = /^\/fleet\/([^/]+)\/preset$/.exec(path);
  if (method === "POST" && fleetPresetMatch) {
    const id = decodeURIComponent(fleetPresetMatch[1]!);
    const body = await readJsonBody(req);
    if (
      typeof body?.toolsPreset !== "string" ||
      body.toolsPreset.length === 0
    ) {
      return sendJson(res, 400, {
        error: "invalid_preset",
        message:
          "toolsPreset must be one of: vibe, vibe-lite, readonly, full, unrestricted, godot, adaptive.",
      });
    }
    const result = await runOperatorTool(
      registry,
      container,
      principal,
      "provision_update",
      {
        id,
        toolsPreset: body.toolsPreset,
      },
    );
    return sendJson(res, result.ok ? 200 : 409, result);
  }

  if (method === "GET" && path === "/plugins") {
    const result = await runOperatorTool(
      registry,
      container,
      principal,
      "plugin_list",
      {},
    );
    return sendJson(
      res,
      result.ok ? 200 : 409,
      result.ok ? result.data : result,
    );
  }

  if (method === "GET" && path === "/marketplace") {
    const result = await runOperatorTool(
      registry,
      container,
      principal,
      "marketplace_list",
      {},
    );
    return sendJson(
      res,
      result.ok ? 200 : 409,
      result.ok ? result.data : result,
    );
  }

  const pluginLifecycleMatch = /^\/plugins\/([^/]+)\/(enable|disable)$/.exec(
    path,
  );
  if (method === "POST" && pluginLifecycleMatch) {
    const id = decodeURIComponent(pluginLifecycleMatch[1]!);
    const action = pluginLifecycleMatch[2]!;
    const result = await runOperatorTool(
      registry,
      container,
      principal,
      action === "enable" ? "plugin_enable" : "plugin_disable",
      { id },
    );
    return sendJson(res, result.ok ? 200 : 409, result);
  }

  if (method === "GET" && path === "/tools") {
    const tools = registry.listAll().map((tool) => ({
      name: tool.name,
      group: tool.group,
      risk: tool.risk,
      mutates: tool.mutates,
      title: tool.annotations?.title ?? tool.name,
      description: tool.description,
      inputSchema: tool.inputSchema,
    }));
    const presets: Record<
      string,
      { groups: string[]; toolCount: number; note?: string }
    > = {};
    for (const [preset, groups] of Object.entries(GROUP_PRESETS)) {
      const active = resolveActiveTools(registry, { preset });
      presets[preset] = {
        groups,
        toolCount: active === null ? tools.length : active.length,
      };
    }
    // The adaptive surface is a name-list preset (not group-based): surface it
    // with a description instead of a group count.
    const adaptive = resolveActiveTools(registry, { preset: "adaptive" });
    presets["adaptive"] = {
      groups: [],
      toolCount: adaptive === null ? tools.length : adaptive.length,
      note: "Typed core + governed call_runtime_tool gateway. Listed tools vary by client scope.",
    };
    presets["unrestricted"] = {
      groups: [...new Set(tools.map((tool) => tool.group))],
      toolCount: tools.length,
      note: "Zero tool filtering — exposes 100% of native and dynamic child MCP tools.",
    };
    return sendJson(res, 200, { tools, presets });
  }

  if (method === "POST" && path === "/tools/invoke") {
    const body = await readJsonBody(req);
    const rawName = typeof body?.name === "string" ? body.name.trim() : "";
    if (!rawName) {
      return sendJson(res, 400, {
        ok: false,
        status: "error",
        error: "Tool name (string) is required.",
      });
    }
    const rawArgs =
      body?.arguments && typeof body.arguments === "object" && !Array.isArray(body.arguments)
        ? (body.arguments as Record<string, unknown>)
        : body?.args && typeof body.args === "object" && !Array.isArray(body.args)
          ? (body.args as Record<string, unknown>)
          : {};
    const classified = registry.classifyCall(rawName, rawArgs);
    if (!classified) {
      return sendJson(res, 404, {
        ok: false,
        status: "error",
        tool: rawName,
        error: `Unknown tool: ${rawName}`,
      });
    }
    if (classified.mutates && container.missionControl.isWriteFreezeActive()) {
      return sendJson(res, 409, {
        ok: false,
        status: "blocked",
        blocked: true,
        tool: rawName,
        error: "Mission Control write freeze is active.",
      });
    }
    const startedMs = Date.now();
    const playgroundPrincipal: ToolPrincipal = {
      id: `playground:${principal.id}`,
      role: "agent",
      projectId: container.projectRoot(),
      sessionId: `playground-session:${principal.id}`,
    };
    const result = await registry.callAgent(rawName, rawArgs, {
      principal: playgroundPrincipal,
    });
    const durationMs = Math.max(1, Date.now() - startedMs);
    const approvalRequired = Boolean(result.approvalId);
    const statusLabel = result.ok
      ? "ok"
      : approvalRequired
        ? "awaiting_approval"
        : "error";
    return sendJson(
      res,
      200,
      redactDashboardSensitive({
        ok: result.ok,
        status: statusLabel,
        durationMs,
        tool: rawName,
        risk: classified.risk,
        approvalRequired,
        ...(result.approvalId ? { approvalId: result.approvalId } : {}),
        ...(result.error ? { error: result.error } : {}),
        ...(Array.isArray(result.content) && result.content.length > 0
          ? { content: result.content }
          : {}),
        result: result.ok ? result.data ?? result : result,
      }),
    );
  }

  const getCachedCapabilities = async (refresh: boolean) => {
    const now = Date.now();
    if (!refresh && capabilitiesCache && capabilitiesCache.expiresAt > now) {
      return capabilitiesCache;
    }
    const [manifest, creative] = await Promise.all([
      detectHostCapabilities(),
      detectCreativeHostCapabilities(),
    ]);
    const entry = {
      manifest,
      creative,
      expiresAt: Date.now() + CAPABILITIES_CACHE_TTL_MS,
    };
    capabilitiesCache = entry;
    return entry;
  };

  if (method === "GET" && path === "/mcp-hub/catalog") {
    const refresh =
      url.searchParams.get("refresh") === "1" ||
      url.searchParams.get("refresh") === "true";
    const includeUniversal =
      url.searchParams.get("universal") === "1" ||
      url.searchParams.get("universal") === "true";
    const caps = await getCachedCapabilities(refresh);
    const mergedCaps = [...caps.manifest.capabilities, ...caps.creative];
    const snapshot = publicMcpHubSnapshot(
      container.projectRoot(),
      container.adapters.status(),
      mergedCaps,
      { includeUniversal },
    );
    return sendJson(res, 200, snapshot);
  }

  if (method === "POST" && path === "/mcp-hub/mount") {
    if (container.missionControl.isWriteFreezeActive()) {
      return sendJson(res, 409, {
        error: "write_freeze_active",
        message: "Mission Control write freeze is active.",
      });
    }
    const body = await readJsonBody(req);
    if (!body || typeof body !== "object") {
      return sendJson(res, 400, {
        error: "invalid_mcp_mount",
        message: "Request body must be a JSON object.",
      });
    }
    try {
      const parseStringMapField = (
        raw: unknown,
      ): Record<string, string> | undefined => {
        if (!raw || typeof raw !== "object" || Array.isArray(raw))
          return undefined;
        const out: Record<string, string> = {};
        for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
          if (k.trim() && typeof v === "string") out[k.trim()] = v;
        }
        return Object.keys(out).length > 0 ? out : undefined;
      };
      const rawTransport = body.transport;
      const transport =
        rawTransport === "stdio" ||
        rawTransport === "http" ||
        rawTransport === "sse"
          ? rawTransport
          : undefined;
      const rawArgs = Array.isArray(body.args)
        ? body.args.filter((item): item is string => typeof item === "string")
        : undefined;
      const envMap = parseStringMapField(body.env);
      const headersMap = parseStringMapField(body.headers);
      const input: UpsertMountedMcpInput = {
        ...(typeof body.id === "string" && body.id.trim()
          ? { id: body.id.trim() }
          : {}),
        ...(typeof body.presetId === "string" && body.presetId.trim()
          ? { presetId: body.presetId.trim() }
          : {}),
        ...(typeof body.label === "string" && body.label.trim()
          ? { label: body.label.trim() }
          : {}),
        ...(transport !== undefined ? { transport } : {}),
        ...(typeof body.command === "string" && body.command.trim()
          ? { command: body.command.trim() }
          : {}),
        ...(rawArgs !== undefined ? { args: rawArgs } : {}),
        ...(typeof body.url === "string" && body.url.trim()
          ? { url: body.url.trim() }
          : {}),
        ...(headersMap !== undefined ? { headers: headersMap } : {}),
        ...(envMap !== undefined ? { env: envMap } : {}),
        ...(typeof body.cwd === "string" && body.cwd.trim()
          ? { cwd: body.cwd.trim() }
          : {}),
        ...(typeof body.facade === "boolean" ? { facade: body.facade } : {}),
        ...(typeof body.enabled === "boolean" ? { enabled: body.enabled } : {}),
      };

      const root = container.projectRoot();
      const record = upsertMountedMcpPreset(root, input);
      const adapterDef = buildAdapterDefForMountedRecord(record);
      container.adapters.upsert(record.id, adapterDef);

      if (record.enabled) {
        if (record.facade) {
          const facadePair = buildFacadeTools(container, record.id);
          registry.replaceWhere(
            (tool) => tool.group === `adapter:${record.id}`,
            facadePair,
            true,
          );
        } else {
          const wrapped = await buildAdapterToolsFor(
            container,
            [record.id],
            { strict: false },
          );
          registry.replaceWhere(
            (tool) => tool.group === `adapter:${record.id}`,
            wrapped,
            true,
          );
        }
      } else {
        registry.unregisterWhere(
          (tool) => tool.group === `adapter:${record.id}`,
        );
      }

      container.audit.record({
        type: "dashboard_action",
        summary: `mcp_hub_mounted:${record.id} (${record.transport}; facade=${String(record.facade)}; principal ${principal.id})`,
      });

      const includeUniversal =
        body.universal === true ||
        url.searchParams.get("universal") === "1" ||
        url.searchParams.get("universal") === "true";
      const caps = await getCachedCapabilities(false);
      const snapshot = publicMcpHubSnapshot(
        root,
        container.adapters.status(),
        [...caps.manifest.capabilities, ...caps.creative],
        { includeUniversal },
      );
      const publicEntry = snapshot.mounted.find((m) => m.id === record.id);
      return sendJson(res, 200, {
        ok: true,
        mounted: publicEntry ?? null,
        snapshot,
      });
    } catch (error) {
      return sendJson(res, 400, {
        error: "mcp_mount_failed",
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }

  if (method === "POST" && path === "/mcp-hub/unmount") {
    if (container.missionControl.isWriteFreezeActive()) {
      return sendJson(res, 409, {
        error: "write_freeze_active",
        message: "Mission Control write freeze is active.",
      });
    }
    const body = await readJsonBody(req);
    const id = typeof body?.id === "string" ? body.id.trim() : "";
    if (!id) {
      return sendJson(res, 400, {
        error: "invalid_mcp_unmount",
        message: 'Field "id" is required.',
      });
    }
    const root = container.projectRoot();
    const removed = removeMountedMcp(root, id);
    container.adapters.remove(id);
    registry.unregisterWhere((tool) => tool.group === `adapter:${id}`);
    container.audit.record({
      type: "dashboard_action",
      summary: `mcp_hub_unmounted:${id} (removed=${String(removed)}; principal ${principal.id})`,
    });
    const includeUniversal =
      body?.universal === true ||
      url.searchParams.get("universal") === "1" ||
      url.searchParams.get("universal") === "true";
    const caps = await getCachedCapabilities(false);
    const snapshot = publicMcpHubSnapshot(
      root,
      container.adapters.status(),
      [...caps.manifest.capabilities, ...caps.creative],
      { includeUniversal },
    );
    return sendJson(res, 200, { ok: true, id, removed, snapshot });
  }

  if (method === "GET" && path === "/mcp-hub/companions") {
    return sendJson(res, 200, {
      ok: true,
      macroDomains: MACRO_HUB_DOMAINS,
      bundles: STUDIO_STACK_BUNDLES,
      guides: DCC_COMPANION_GUIDES,
    });
  }

  if (method === "POST" && path === "/mcp-hub/ping") {
    const body = await readJsonBody(req);
    const presetId =
      typeof body?.presetId === "string" && body.presetId.trim()
        ? body.presetId.trim()
        : typeof body?.id === "string" && body.id.trim()
          ? body.id.trim()
          : "";
    if (!presetId) {
      return sendJson(res, 400, {
        error: "invalid_mcp_ping",
        message: 'Field "presetId" is required.',
      });
    }
    const rawPort = typeof body?.port === "number" ? body.port : undefined;
    const companion = await probeDccCompanionEndpoint(presetId, {
      ...(rawPort !== undefined ? { portOverride: rawPort } : {}),
    });

    const adapterStatus = container.adapters
      .status()
      .find((entry) => entry.name === presetId);
    let subTools: string[] = [];
    let adapterReady = Boolean(adapterStatus?.ready);
    let adapterError: string | undefined;

    if (adapterStatus?.enabled) {
      try {
        const discovered = await Promise.race([
          container.adapters.catalog(presetId, true),
          new Promise<never>((_resolve, reject) =>
            setTimeout(() => reject(new Error("Sub-tool discovery timed out (2.5s)")), 2500),
          ),
        ]);
        subTools = discovered.map((t) => t.name).slice(0, 48);
        adapterReady = true;
      } catch (err) {
        adapterError = err instanceof Error ? err.message : String(err);
      }
    }

    return sendJson(res, 200, {
      ok: true,
      presetId,
      companion,
      guide: DCC_COMPANION_GUIDES[presetId] ?? null,
      mounted: Boolean(adapterStatus),
      adapterEnabled: Boolean(adapterStatus?.enabled),
      adapterReady,
      subTools,
      ...(adapterError !== undefined ? { adapterError } : {}),
    });
  }

  if (method === "POST" && path === "/mcp-hub/mount-bundle") {
    if (container.missionControl.isWriteFreezeActive()) {
      return sendJson(res, 409, {
        error: "write_freeze_active",
        message: "Mission Control write freeze is active.",
      });
    }
    const body = await readJsonBody(req);
    const bundleId = typeof body?.bundleId === "string" ? body.bundleId.trim() : "";
    const bundle = STUDIO_STACK_BUNDLES.find((b) => b.id === bundleId);
    if (!bundle) {
      return sendJson(res, 400, {
        error: "unknown_studio_bundle",
        message: `Unknown studio bundle: ${bundleId || "(empty)"}`,
      });
    }

    const root = container.projectRoot();
    const mountedIds: string[] = [];
    const errors: Array<{ presetId: string; error: string }> = [];

    for (const presetId of bundle.presetIds) {
      try {
        const record = upsertMountedMcpPreset(root, {
          presetId,
          facade: true,
          enabled: true,
        });
        const adapterDef = buildAdapterDefForMountedRecord(record);
        container.adapters.upsert(record.id, adapterDef);
        const facadePair = buildFacadeTools(container, record.id);
        registry.replaceWhere(
          (tool) => tool.group === `adapter:${record.id}`,
          facadePair,
          true,
        );
        mountedIds.push(record.id);
      } catch (err) {
        errors.push({
          presetId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    container.audit.record({
      type: "dashboard_action",
      summary: `mcp_hub_bundle_mounted:${bundle.id} (${mountedIds.length}/${bundle.presetIds.length}; principal ${principal.id})`,
    });

    const caps = await getCachedCapabilities(false);
    const snapshot = publicMcpHubSnapshot(
      root,
      container.adapters.status(),
      [...caps.manifest.capabilities, ...caps.creative],
      { includeUniversal: true },
    );
    return sendJson(res, 200, {
      ok: true,
      bundleId: bundle.id,
      mountedIds,
      errors,
      snapshot,
    });
  }

  if (method === "GET" && path === "/capabilities") {
    const refresh =
      url.searchParams.get("refresh") === "1" ||
      url.searchParams.get("refresh") === "true";
    const caps = await getCachedCapabilities(refresh);
    return sendJson(res, 200, caps.manifest);
  }

  if (method === "GET" && path === "/workspaces") {
    const result = await runOperatorTool(
      registry,
      container,
      principal,
      "workspace_list",
      {},
    );
    return sendJson(
      res,
      result.ok ? 200 : 409,
      result.ok ? result.data : result,
    );
  }

  if (method === "POST" && path === "/workspaces/switch") {
    const body = await readJsonBody(req);
    if (typeof body?.path !== "string" || body.path.length === 0) {
      return sendJson(res, 400, {
        error: "invalid_workspace",
        message: "path must be a non-empty string.",
      });
    }
    const result = await runOperatorTool(
      registry,
      container,
      principal,
      "workspace_switch",
      {
        path: body.path,
      },
    );
    return sendJson(res, result.ok ? 200 : 409, result);
  }

  if (method === "POST" && path === "/workspaces/activate") {
    const body = await readJsonBody(req);
    if (typeof body?.path !== "string" || body.path.length === 0) {
      return sendJson(res, 400, {
        error: "invalid_workspace",
        message: "path must be a non-empty string.",
      });
    }
    const result = await runOperatorTool(
      registry,
      container,
      principal,
      "workspace_activate",
      {
        path: body.path,
      },
    );
    return sendJson(res, result.ok ? 200 : 409, result);
  }

  if (method === "GET" && path === "/cloudflare/status") {
    return sendJson(res, 200, maskedCloudflareConfig(container.projectRoot()));
  }

  if (method === "POST" && path === "/cloudflare/discover") {
    const body = await readJsonBody(req);
    const root = container.projectRoot();
    const existing = loadCloudflareConfig(root);
    const pastedToken =
      typeof body?.apiToken === "string" ? body.apiToken.trim() : "";
    const tokenToUse = pastedToken || existing?.apiToken || "";
    if (!tokenToUse) {
      return sendJson(res, 400, {
        error: "invalid_cloudflare_token",
        message: "Vui lòng dán Cloudflare API Token.",
        createTokenUrl: CLOUDFLARE_CREATE_TOKEN_DEEPLINK,
      });
    }
    const client = makeCloudflareClient(tokenToUse);
    let discovery;
    try {
      const accountHint =
        !pastedToken && existing?.accountId ? existing.accountId : undefined;
      discovery = await client.discoverZones(accountHint);
    } catch (error) {
      return sendJson(res, 502, {
        error: "cloudflare_rejected",
        message: error instanceof Error ? error.message : String(error),
      });
    }

    if (discovery.zones.length === 0) {
      return sendJson(res, 404, {
        error: "cloudflare_no_active_zones",
        message:
          "API Token hợp lệ nhưng chưa có tên miền (Zone) nào đang Active trên tài khoản Cloudflare này.",
        tokenType: discovery.tokenType,
        createTokenUrl: CLOUDFLARE_CREATE_TOKEN_DEEPLINK,
      });
    }

    if (discovery.zones.length === 1 && body?.autoSave !== false) {
      const single = discovery.zones[0]!;
      saveCloudflareConfig(root, {
        accountId: single.accountId,
        ...(single.accountName !== undefined
          ? { accountName: single.accountName }
          : {}),
        zoneId: single.zoneId,
        domain: single.domain,
        apiToken: tokenToUse,
        tokenType: discovery.tokenType,
        zones: discovery.zones,
        linkedAt: new Date().toISOString(),
      });
      container.audit.record({
        type: "dashboard_action",
        summary:
          "cloudflare auto-linked domain=" +
          single.domain +
          " account=" +
          single.accountId +
          " tokenType=" +
          discovery.tokenType +
          " (principal " +
          principal.id +
          ")",
      });
      return sendJson(res, 200, {
        ok: true,
        autoLinked: true,
        tokenType: discovery.tokenType,
        zones: discovery.zones,
        status: maskedCloudflareConfig(root),
      });
    }

    if (existing && existing.apiToken === tokenToUse) {
      const matchedCurrent = discovery.zones.find(
        (z) => z.zoneId === existing.zoneId || z.domain === existing.domain,
      );
      saveCloudflareConfig(root, {
        ...existing,
        ...(matchedCurrent?.accountName !== undefined
          ? { accountName: matchedCurrent.accountName }
          : {}),
        tokenType: discovery.tokenType,
        zones: discovery.zones,
      });
    }

    container.audit.record({
      type: "dashboard_action",
      summary:
        "cloudflare zones discovered count=" +
        String(discovery.zones.length) +
        " tokenType=" +
        discovery.tokenType +
        " (principal " +
        principal.id +
        ")",
    });
    return sendJson(res, 200, {
      ok: true,
      autoLinked: false,
      tokenType: discovery.tokenType,
      zones: discovery.zones,
      status: maskedCloudflareConfig(root),
    });
  }

  if (method === "POST" && path === "/cloudflare/config") {
    const body = await readJsonBody(req);
    const root = container.projectRoot();
    const apiToken =
      typeof body?.apiToken === "string" ? body.apiToken.trim() : "";
    const accountId =
      typeof body?.accountId === "string" ? body.accountId.trim() : "";
    const zoneIdInput =
      typeof body?.zoneId === "string" ? body.zoneId.trim() : "";
    const rawDomain =
      typeof body?.domain === "string" ? body.domain.trim() : "";

    let domain = "";
    if (rawDomain.length > 0) {
      const normalized = normalizePublicHostname(rawDomain);
      if (!normalized) {
        return sendJson(res, 400, {
          error: "invalid_cloudflare_config",
          message:
            "apiToken, accountId and a valid domain (e.g. example.com) are required.",
        });
      }
      domain = normalized;
    }

    // Mode 1: Explicit { apiToken, accountId, domain } (100% backward-compatible)
    if (apiToken && accountId && domain) {
      const client = makeCloudflareClient(apiToken);
      let verifiedTokenType: CloudflareConfig["tokenType"];
      let resolvedZoneId: string;
      try {
        const verified = await client.verifyToken(accountId);
        verifiedTokenType = verified.tokenType;
        resolvedZoneId = zoneIdInput || (await client.resolveZoneId(domain));
      } catch (error) {
        return sendJson(res, 502, {
          error: "cloudflare_rejected",
          message: error instanceof Error ? error.message : String(error),
        });
      }
      const accountName =
        typeof body?.accountName === "string" && body.accountName.trim()
          ? body.accountName.trim()
          : undefined;
      const previous = loadCloudflareConfig(root);
      const suppliedZones: CloudflareDiscoveredZone[] = [];
      if (Array.isArray(body?.zones)) {
        for (const item of body.zones) {
          if (!item || typeof item !== "object") continue;
          const rec = item as Record<string, unknown>;
          const zId = typeof rec["zoneId"] === "string" ? rec["zoneId"].trim() : "";
          const zDom =
            typeof rec["domain"] === "string"
              ? normalizePublicHostname(rec["domain"]) ?? ""
              : "";
          const zAcc = typeof rec["accountId"] === "string" ? rec["accountId"].trim() : "";
          if (!zId || !zDom || !zAcc) continue;
          const zAccName =
            typeof rec["accountName"] === "string" && rec["accountName"].trim()
              ? rec["accountName"].trim()
              : undefined;
          const zStatus =
            typeof rec["status"] === "string" && rec["status"].trim()
              ? rec["status"].trim()
              : undefined;
          if (!suppliedZones.some((x) => x.zoneId === zId)) {
            suppliedZones.push({
              zoneId: zId,
              domain: zDom,
              accountId: zAcc,
              ...(zAccName !== undefined ? { accountName: zAccName } : {}),
              ...(zStatus !== undefined ? { status: zStatus } : {}),
            });
          }
        }
      }
      const baseZones: CloudflareDiscoveredZone[] =
        suppliedZones.length > 0
          ? suppliedZones
          : previous &&
              previous.apiToken === apiToken &&
              previous.zones &&
              previous.zones.length > 0
            ? [...previous.zones]
            : [];
      if (!baseZones.some((z) => z.zoneId === resolvedZoneId)) {
        baseZones.push({
          zoneId: resolvedZoneId,
          domain,
          accountId,
          ...(accountName !== undefined ? { accountName } : {}),
          status: "active",
        });
      }
      saveCloudflareConfig(root, {
        accountId,
        ...(accountName !== undefined ? { accountName } : {}),
        zoneId: resolvedZoneId,
        domain,
        apiToken,
        ...(verifiedTokenType !== undefined
          ? { tokenType: verifiedTokenType }
          : {}),
        zones: baseZones,
        linkedAt: new Date().toISOString(),
      });
      container.audit.record({
        type: "dashboard_action",
        summary:
          "cloudflare linked domain=" +
          domain +
          " account=" +
          accountId +
          " (principal " +
          principal.id +
          ")",
      });
      return sendJson(res, 200, maskedCloudflareConfig(root));
    }

    // Mode 2: Auto-discovery with { apiToken } and optional { domain | zoneId | accountId }
    if (apiToken) {
      const client = makeCloudflareClient(apiToken);
      let discovery;
      try {
        discovery = await client.discoverZones(accountId || undefined);
      } catch (error) {
        return sendJson(res, 502, {
          error: "cloudflare_rejected",
          message: error instanceof Error ? error.message : String(error),
        });
      }

      if (domain || zoneIdInput) {
        let selected: CloudflareDiscoveredZone | undefined =
          discovery.zones.find(
            (z) =>
              (zoneIdInput.length > 0 && z.zoneId === zoneIdInput) ||
              (domain.length > 0 && z.domain === domain),
          );
        if (!selected && accountId && domain) {
          try {
            const fallbackZoneId = await client.resolveZoneId(domain);
            selected = {
              zoneId: fallbackZoneId,
              domain,
              accountId,
              status: "active",
            };
          } catch {
            // Leave selected undefined -> 404 below
          }
        }
        if (!selected) {
          return sendJson(res, 404, {
            error: "cloudflare_zone_not_found",
            message: `Không tìm thấy tên miền Active "${domain || zoneIdInput}" trên tài khoản Cloudflare này.`,
            zones: discovery.zones,
          });
        }
        saveCloudflareConfig(root, {
          accountId: selected.accountId,
          ...(selected.accountName !== undefined
            ? { accountName: selected.accountName }
            : {}),
          zoneId: selected.zoneId,
          domain: selected.domain,
          apiToken,
          tokenType: discovery.tokenType,
          zones:
            discovery.zones.length > 0 ? discovery.zones : [selected],
          linkedAt: new Date().toISOString(),
        });
        container.audit.record({
          type: "dashboard_action",
          summary:
            "cloudflare linked domain=" +
            selected.domain +
            " account=" +
            selected.accountId +
            " (principal " +
            principal.id +
            ")",
        });
        return sendJson(res, 200, maskedCloudflareConfig(root));
      }

      if (discovery.zones.length === 0) {
        return sendJson(res, 404, {
          error: "cloudflare_no_active_zones",
          message:
            "API Token hợp lệ nhưng chưa có tên miền (Zone) nào đang Active trên tài khoản Cloudflare này.",
        });
      }
      if (discovery.zones.length > 1) {
        return sendJson(res, 409, {
          error: "multiple_zones_select_required",
          tokenType: discovery.tokenType,
          zones: discovery.zones,
          message: "Tài khoản có nhiều tên miền. Vui lòng chọn 1 tên miền.",
        });
      }

      const selected = discovery.zones[0]!;
      saveCloudflareConfig(root, {
        accountId: selected.accountId,
        ...(selected.accountName !== undefined
          ? { accountName: selected.accountName }
          : {}),
        zoneId: selected.zoneId,
        domain: selected.domain,
        apiToken,
        tokenType: discovery.tokenType,
        zones: discovery.zones,
        linkedAt: new Date().toISOString(),
      });
      container.audit.record({
        type: "dashboard_action",
        summary:
          "cloudflare linked domain=" +
          selected.domain +
          " account=" +
          selected.accountId +
          " (principal " +
          principal.id +
          ")",
      });
      return sendJson(res, 200, maskedCloudflareConfig(root));
    }

    // Mode 3: Zero-reentry domain switch using stored API token
    if (domain || zoneIdInput) {
      const existing = loadCloudflareConfig(root);
      if (!existing) {
        return sendJson(res, 400, {
          error: "invalid_cloudflare_config",
          message: "Chưa có API Token được lưu. Vui lòng dán API Token trước.",
        });
      }
      let zonesList = existing.zones;
      let tokenType = existing.tokenType;
      let matched = (zonesList ?? []).find(
        (z) =>
          (zoneIdInput.length > 0 && z.zoneId === zoneIdInput) ||
          (domain.length > 0 && z.domain === domain),
      );
      if (!matched) {
        try {
          const discovery = await makeCloudflareClient(
            existing.apiToken,
          ).discoverZones(existing.accountId);
          zonesList = discovery.zones;
          tokenType = discovery.tokenType;
          matched = discovery.zones.find(
            (z) =>
              (zoneIdInput.length > 0 && z.zoneId === zoneIdInput) ||
              (domain.length > 0 && z.domain === domain),
          );
        } catch (error) {
          return sendJson(res, 502, {
            error: "cloudflare_rejected",
            message: error instanceof Error ? error.message : String(error),
          });
        }
      }
      if (!matched) {
        return sendJson(res, 404, {
          error: "cloudflare_zone_not_found",
          message: `Không tìm thấy tên miền "${domain || zoneIdInput}" trên tài khoản Cloudflare đang lưu.`,
          ...(zonesList !== undefined ? { zones: zonesList } : {}),
        });
      }
      saveCloudflareConfig(root, {
        accountId: matched.accountId,
        ...(matched.accountName !== undefined
          ? { accountName: matched.accountName }
          : {}),
        zoneId: matched.zoneId,
        domain: matched.domain,
        apiToken: existing.apiToken,
        ...(tokenType !== undefined ? { tokenType } : {}),
        ...(zonesList !== undefined ? { zones: zonesList } : {}),
        linkedAt: new Date().toISOString(),
      });
      container.audit.record({
        type: "dashboard_action",
        summary:
          "cloudflare switched domain=" +
          matched.domain +
          " account=" +
          matched.accountId +
          " (principal " +
          principal.id +
          ")",
      });
      return sendJson(res, 200, maskedCloudflareConfig(root));
    }

    return sendJson(res, 400, {
      error: "invalid_cloudflare_config",
      message:
        "apiToken, accountId and a valid domain (e.g. example.com) are required.",
    });
  }

  if (method === "DELETE" && path === "/cloudflare/config") {
    const root = container.projectRoot();
    clearCloudflareConfig(root);
    container.audit.record({
      type: "dashboard_action",
      summary: "cloudflare unlinked (principal " + principal.id + ")",
    });
    return sendJson(res, 200, {
      ok: true,
      status: maskedCloudflareConfig(root),
    });
  }

  if (method === "POST" && path === "/cloudflare/connector") {
    const body = await readJsonBody(req);
    const root = container.projectRoot();
    const existing = loadCloudflareConnectorConfig(root);
    const rawConnectorInput =
      typeof body?.connectorToken === "string" ? body.connectorToken.trim() : "";

    let extracted: { token: string; accountId?: string; tunnelId?: string } | null =
      null;
    if (rawConnectorInput.length > 0) {
      extracted = extractCloudflareConnectorToken(rawConnectorInput);
      if (!extracted) {
        return sendJson(res, 400, {
          error: "invalid_connector_token",
          message:
            "Không tìm thấy mã Cloudflare Tunnel Connector Token (bắt đầu bằng eyJ...). Hãy dán câu lệnh cloudflared service install eyJh... hoặc chuỗi token.",
        });
      }
    } else if (existing?.connectorToken) {
      extracted = extractCloudflareConnectorToken(existing.connectorToken) ?? {
        token: existing.connectorToken,
        ...(existing.accountId !== undefined
          ? { accountId: existing.accountId }
          : {}),
        ...(existing.tunnelId !== undefined
          ? { tunnelId: existing.tunnelId }
          : {}),
      };
    } else {
      return sendJson(res, 400, {
        error: "invalid_connector_token",
        message:
          "Vui lòng dán Cloudflare Tunnel Connector Token hoặc câu lệnh cloudflared service install eyJh...",
      });
    }

    let hostnameToSave: string | undefined = existing?.hostname;
    if (typeof body?.hostname === "string") {
      const trimmedHost = body.hostname.trim();
      if (trimmedHost.length > 0) {
        const normalizedHost = normalizePublicHostname(trimmedHost);
        if (!normalizedHost) {
          return sendJson(res, 400, {
            error: "invalid_connector_hostname",
            message: `Tên miền phụ không hợp lệ: "${trimmedHost}" (ví dụ: mcp.yourdomain.com).`,
          });
        }
        hostnameToSave = normalizedHost;
      } else {
        hostnameToSave = undefined;
      }
    }

    const tunnelIdToSave = extracted.tunnelId ?? existing?.tunnelId;
    const accountIdToSave = extracted.accountId ?? existing?.accountId;
    saveCloudflareConnectorConfig(root, {
      connectorToken: extracted.token,
      ...(hostnameToSave !== undefined ? { hostname: hostnameToSave } : {}),
      ...(tunnelIdToSave !== undefined ? { tunnelId: tunnelIdToSave } : {}),
      ...(accountIdToSave !== undefined ? { accountId: accountIdToSave } : {}),
      linkedAt: new Date().toISOString(),
    });
    container.audit.record({
      type: "dashboard_action",
      summary:
        "cloudflare connector configured" +
        (hostnameToSave ? " hostname=" + hostnameToSave : "") +
        (tunnelIdToSave ? " tunnel=" + tunnelIdToSave : "") +
        " (principal " +
        principal.id +
        ")",
    });
    return sendJson(res, 200, maskedCloudflareConfig(root));
  }

  if (method === "DELETE" && path === "/cloudflare/connector") {
    const root = container.projectRoot();
    clearCloudflareConnectorConfig(root);
    container.audit.record({
      type: "dashboard_action",
      summary: "cloudflare connector unlinked (principal " + principal.id + ")",
    });
    return sendJson(res, 200, {
      ok: true,
      status: maskedCloudflareConfig(root),
    });
  }

  if (method === "GET" && path === "/openai-tunnel/status") {
    const config = loadOpenAiTunnelConfig(container.projectRoot());
    if (!config) return sendJson(res, 200, { configured: false });
    const running =
      config.supervisorPid !== undefined && processAlive(config.supervisorPid);
    return sendJson(res, 200, {
      configured: true,
      tunnelId: config.tunnelId,
      apiKeyEnv: config.apiKeyEnv,
      linkedAt: config.linkedAt,
      running,
      // A stored (operator-pasted) key counts as available for starting.
      apiKeyStored: config.apiKey !== undefined,
      apiKeyPresent:
        process.env[config.apiKeyEnv] !== undefined ||
        config.apiKey !== undefined,
      ...(config.apiKey
        ? { keyPreview: maskedOpenAiTunnelKeyPreview(config) }
        : {}),
      ...(config.supervisorPid !== undefined
        ? { supervisorPid: config.supervisorPid }
        : {}),
    });
  }

  if (method === "POST" && path === "/openai-tunnel/config") {
    const body = await readJsonBody(req);
    const tunnelId =
      typeof body?.tunnelId === "string" ? body.tunnelId.trim() : "";
    const apiKeyEnv =
      typeof body?.apiKeyEnv === "string" && body.apiKeyEnv.trim()
        ? body.apiKeyEnv.trim()
        : "CONTROL_PLANE_API_KEY";
    // Optional direct key paste: stored 0600 like the Cloudflare token, never
    // echoed back (only the last-4 preview is returned).
    const apiKey =
      typeof body?.apiKey === "string" && body.apiKey.trim()
        ? body.apiKey.trim()
        : undefined;
    if (
      !TUNNEL_ID_PATTERN.test(tunnelId) ||
      !ENV_NAME_PATTERN.test(apiKeyEnv)
    ) {
      return sendJson(res, 400, {
        error: "invalid_openai_tunnel_config",
        message:
          "tunnelId must match tunnel_<32 lowercase hex> and apiKeyEnv must be an environment-variable name.",
      });
    }
    const stored = upsertOpenAiTunnelConfig(container.projectRoot(), {
      tunnelId,
      apiKeyEnv,
      ...(apiKey ? { apiKey } : {}),
    });
    container.audit.record({
      type: "dashboard_action",
      summary:
        "openai tunnel configured tunnel=" +
        tunnelId +
        " keyEnv=" +
        apiKeyEnv +
        (apiKey ? " key=pasted" : "") +
        " (principal " +
        principal.id +
        ")",
    });
    return sendJson(res, 200, {
      ok: true,
      configured: true,
      tunnelId,
      apiKeyEnv,
      apiKeyStored: stored.apiKey !== undefined,
      ...(stored.apiKey
        ? { keyPreview: maskedOpenAiTunnelKeyPreview(stored) }
        : {}),
    });
  }

  if (method === "DELETE" && path === "/openai-tunnel/config") {
    const config = loadOpenAiTunnelConfig(container.projectRoot());
    if (config?.supervisorPid && processAlive(config.supervisorPid)) {
      try {
        process.kill(config.supervisorPid, "SIGTERM");
      } catch {
        // Already exited.
      }
    }
    clearOpenAiTunnelConfig(container.projectRoot());
    container.audit.record({
      type: "dashboard_action",
      summary: "openai tunnel unlinked (principal " + principal.id + ")",
    });
    return sendJson(res, 200, { ok: true });
  }

  if (method === "POST" && path === "/openai-tunnel/verify") {
    // Probe the OpenAI API with the key — pasted in this request, else the
    // stored 0600 copy, else the configured env var — so the operator learns
    // "is this key actually valid?" before saving or starting anything. The
    // key itself is never logged, audited, or returned.
    const body = await readJsonBody(req);
    const config = loadOpenAiTunnelConfig(container.projectRoot());
    const provided =
      typeof body?.apiKey === "string" && body.apiKey.trim()
        ? body.apiKey.trim()
        : undefined;
    const key =
      provided ??
      config?.apiKey ??
      (config ? process.env[config.apiKeyEnv] : undefined);
    if (!key) {
      return sendJson(res, 409, {
        error: "no_key_available",
        message:
          "No API key to verify: paste one into the form, save one with the config, or export the configured env var.",
      });
    }
    const verdict = await verifyOpenAiKey(key);
    container.audit.record({
      type: "dashboard_action",
      summary:
        "openai tunnel key verified ok=" +
        String(verdict.ok) +
        " (principal " +
        principal.id +
        ")",
    });
    if (!verdict.ok) {
      return sendJson(res, 502, {
        error:
          verdict.code === "invalid_key"
            ? "openai_key_invalid"
            : "openai_unreachable",
        message: verdict.detail,
      });
    }
    return sendJson(res, 200, {
      ok: true,
      scope: verdict.scope,
      message: verdict.detail,
    });
  }

  if (method === "POST" && path === "/openai-tunnel/start") {
    const config = loadOpenAiTunnelConfig(container.projectRoot());
    if (!config) {
      return sendJson(res, 409, {
        error: "openai_tunnel_not_configured",
        message: "Save the tunnel id and API-key env-var name first.",
      });
    }
    if (config.supervisorPid && processAlive(config.supervisorPid)) {
      return sendJson(res, 200, {
        ok: true,
        alreadyRunning: true,
        pid: config.supervisorPid,
      });
    }
    if (!process.env[config.apiKeyEnv] && !config.apiKey) {
      return sendJson(res, 409, {
        error: "api_key_env_missing",
        message:
          config.apiKeyEnv +
          " is not set in the Mission Control process and no key is saved. Export it before `control start` and restart the plane, or paste the key into the ChatGPT tunnel card.",
      });
    }
    const entrypoint = join(__dirname, "..", "main.js");
    if (!existsSync(entrypoint)) {
      return sendJson(res, 409, {
        error: "entrypoint_missing",
        message: `Built entrypoint not found at ${entrypoint}. Run \`npm run build\` first.`,
      });
    }
    mkdirSync(join(container.projectRoot(), ".folderforge"), {
      recursive: true,
    });
    const logPath = join(
      container.projectRoot(),
      ".folderforge",
      "openai-tunnel-supervisor.log",
    );
    const out = openSync(logPath, "a");
    let pid: number;
    try {
      const child = spawn(
        process.execPath,
        [
          entrypoint,
          "connect",
          "chatgpt",
          "--openai-tunnel",
          "--project",
          container.projectRoot(),
          "--no-dashboard",
          "--tunnel-id",
          config.tunnelId,
          "--api-key-env",
          config.apiKeyEnv,
        ],
        {
          detached: true,
          stdio: ["ignore", out, out],
          // A pasted key (0600 store) is injected only when the env var is
          // absent; an exported environment always wins over the stored copy.
          ...(config.apiKey && !process.env[config.apiKeyEnv]
            ? { env: { ...process.env, [config.apiKeyEnv]: config.apiKey } }
            : {}),
        },
      );
      child.unref();
      if (child.pid === undefined) throw new Error("spawn returned no pid");
      pid = child.pid;
    } catch (error) {
      return sendJson(res, 500, {
        error: "spawn_failed",
        message: error instanceof Error ? error.message : String(error),
      });
    } finally {
      closeSync(out);
    }
    setOpenAiTunnelSupervisorPid(container.projectRoot(), pid);
    container.audit.record({
      type: "dashboard_action",
      summary:
        "openai tunnel supervisor started tunnel=" +
        config.tunnelId +
        " pid=" +
        pid +
        " (principal " +
        principal.id +
        ")",
    });
    return sendJson(res, 200, { ok: true, pid });
  }

  if (method === "POST" && path === "/openai-tunnel/stop") {
    const config = loadOpenAiTunnelConfig(container.projectRoot());
    if (config?.supervisorPid && processAlive(config.supervisorPid)) {
      try {
        process.kill(config.supervisorPid, "SIGTERM");
      } catch {
        // Best-effort signal; process exit is not verified here.
      }
    }
    if (config)
      setOpenAiTunnelSupervisorPid(container.projectRoot(), undefined);
    container.audit.record(projectTunnelStopRequestedEvent(principal.id));
    return sendJson(res, 200, { ok: true });
  }

  if (method === "GET" && path === "/tunnels/providers") {
    return sendJson(res, 200, { providers: container.tunnels.providers() });
  }

  if (method === "POST" && path === "/tunnels/providers/install") {
    const body = await readJsonBody(req);
    const provider = typeof body?.provider === "string" ? body.provider.trim() : "";
    if (provider !== "cloudflare" && provider !== "bore") {
      return sendJson(res, 400, {
        error: "invalid_provider",
        message: "provider must be 'cloudflare' or 'bore'.",
      });
    }
    try {
      const installed = await container.tunnels.installProvider(provider);
      container.audit.record({
        type: "dashboard_action",
        summary: `tunnel_provider_installed:${provider} (principal ${principal.id})`,
      });
      return sendJson(res, 200, {
        ok: true,
        ...installed,
        providers: container.tunnels.providers(),
      });
    } catch (error) {
      return sendJson(res, 409, {
        error: "provider_install_failed",
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }

  if (method === "GET" && path === "/tunnels") {
    const result = await runOperatorTool(
      registry,
      container,
      principal,
      "tunnel_list",
      {},
    );
    return sendJson(
      res,
      result.ok ? 200 : 409,
      result.ok ? result.data : result,
    );
  }

  if (method === "POST" && path === "/tunnels/flush-dns") {
    const flushed = flushSystemDnsCache();
    container.audit.record({
      type: "dashboard_action",
      summary: `tunnel_dns_cache_flushed method=${flushed.method} flushed=${String(flushed.flushed)} (principal ${principal.id})`,
    });
    return sendJson(res, 200, { ok: true, ...flushed });
  }

  const replaceExistingPortTunnels = async (
    targetPort: number,
    destroyApiNamed: boolean,
    targetHostname?: string,
  ): Promise<void> => {
    const normalizedHost = targetHostname
      ? normalizePublicHostname(targetHostname) ?? undefined
      : undefined;
    const matchesTarget = (t: { targetPort: number; hostname?: string }) =>
      t.targetPort === targetPort ||
      (normalizedHost !== undefined && t.hostname === normalizedHost);

    const existingPortTunnels = container.tunnels.list().filter(matchesTarget);
    for (const item of existingPortTunnels) {
      const isSameHostReusableNamed =
        normalizedHost !== undefined &&
        item.hostname === normalizedHost &&
        item.kind === "named" &&
        item.authSource !== "connector-token";
      const isApiNamed =
        item.kind === "named" &&
        item.authSource !== "connector-token" &&
        Boolean(item.cfTunnelId || item.dnsRecordId);
      if (isApiNamed && destroyApiNamed && !isSameHostReusableNamed) {
        try {
          await container.tunnels.destroy(item.id);
        } catch {
          // Best-effort destroy of previous API-managed named tunnel
        }
      } else if (item.state === "running" || item.state === "starting") {
        try {
          container.tunnels.stop(item.id);
        } catch {
          // Best-effort local stop of tunnel process
        }
      }
    }
    const stopDeadline = Date.now() + 2_500;
    while (Date.now() < stopDeadline) {
      const stillBusy = container.tunnels
        .list()
        .some(
          (t) =>
            matchesTarget(t) &&
            (t.state === "running" ||
              t.state === "starting" ||
              t.state === "stopping"),
        );
      if (!stillBusy) break;
      await new Promise((resolve) => setTimeout(resolve, 80));
    }
    for (const item of container.tunnels.list()) {
      const isSameHostReusableNamed =
        normalizedHost !== undefined &&
        item.hostname === normalizedHost &&
        item.kind === "named" &&
        item.authSource !== "connector-token";
      if (
        !isSameHostReusableNamed &&
        matchesTarget(item) &&
        (item.state === "stopped" || item.state === "failed") &&
        !item.cfTunnelId &&
        !item.dnsRecordId &&
        item.providerCleanup !== "pending"
      ) {
        try {
          container.tunnels.dismiss(item.id);
        } catch {
          // Keep if unsettled
        }
      }
    }
  };

  const startConnectorForPort = async (
    targetPort: number,
    body: Record<string, unknown> | null,
  ): Promise<
    | {
        ok: true;
        record: Awaited<ReturnType<typeof container.tunnels.startConnector>>;
      }
    | { ok: false; status: number; payload: Record<string, unknown> }
  > => {
    const root = container.projectRoot();
    const savedConnector = loadCloudflareConnectorConfig(root);
    const pastedToken =
      typeof body?.connectorToken === "string" ? body.connectorToken.trim() : "";
    const tokenInput = pastedToken || savedConnector?.connectorToken || "";
    if (!tokenInput) {
      return {
        ok: false,
        status: 409,
        payload: {
          error: "connector_not_configured",
          message:
            "Chưa có Cloudflare Connector Token được lưu. Hãy dán câu lệnh cloudflared service install eyJh... hoặc chuỗi token.",
        },
      };
    }
    const rawHostField =
      typeof body?.hostname === "string" ? body.hostname.trim() : undefined;
    const effectiveHostname =
      rawHostField !== undefined
        ? rawHostField || undefined
        : savedConnector?.hostname;
    try {
      const record = await container.tunnels.startConnector({
        targetPort,
        connectorToken: tokenInput,
        ...(effectiveHostname !== undefined
          ? { hostname: effectiveHostname }
          : {}),
        actor: principal.id,
      });
      if (body?.saveConnector !== false) {
        const extracted = extractCloudflareConnectorToken(tokenInput);
        if (extracted) {
          const hostToPersist = record.hostname ?? savedConnector?.hostname;
          const tunnelIdToPersist =
            extracted.tunnelId ?? savedConnector?.tunnelId;
          const accountIdToPersist =
            extracted.accountId ?? savedConnector?.accountId;
          saveCloudflareConnectorConfig(root, {
            connectorToken: extracted.token,
            ...(hostToPersist !== undefined
              ? { hostname: hostToPersist }
              : {}),
            ...(tunnelIdToPersist !== undefined
              ? { tunnelId: tunnelIdToPersist }
              : {}),
            ...(accountIdToPersist !== undefined
              ? { accountId: accountIdToPersist }
              : {}),
            linkedAt: new Date().toISOString(),
          });
        }
      }
      container.audit.record({
        type: "dashboard_action",
        summary:
          "connector tunnel " +
          record.id +
          " " +
          (record.hostname ?? "(zero-trust-routed)") +
          " -> :" +
          String(targetPort) +
          " (principal " +
          principal.id +
          ")",
      });
      return { ok: true, record };
    } catch (error) {
      return {
        ok: false,
        status: 409,
        payload: {
          error: "connector_tunnel_failed",
          message: error instanceof Error ? error.message : String(error),
        },
      };
    }
  };

  if (method === "POST" && path === "/tunnels") {
    const body = await readJsonBody(req);
    if (
      typeof body?.targetPort !== "number" ||
      !Number.isInteger(body.targetPort)
    ) {
      return sendJson(res, 400, {
        error: "invalid_tunnel",
        message: "targetPort must be an integer port (1024-65535).",
      });
    }
    const fleetTarget = container.fleet
      .list()
      .find((instance) => instance.port === body.targetPort);
    if (fleetTarget?.authMode === "none" && fleetTarget.allowPublicNoAuth !== true) {
      return sendJson(res, 409, {
        error: "authentication_required",
        message: `Port ${body.targetPort} belongs to Fleet instance ${fleetTarget.id}, which has no application authentication. Enable token, API-key, or OAuth auth (or opt in to Public No-Auth in Fleet Auth) before public exposure.`,
      });
    }

    if (body?.replaceExisting === true) {
      const reqHost = typeof body?.hostname === "string" ? body.hostname : undefined;
      await replaceExistingPortTunnels(body.targetPort, false, reqHost);
    }

    const wantsConnector =
      (typeof body?.connectorToken === "string" &&
        body.connectorToken.trim().length > 0) ||
      body?.useSavedConnector === true;
    if (wantsConnector) {
      const started = await startConnectorForPort(body.targetPort, body);
      if (!started.ok) {
        return sendJson(res, started.status, started.payload);
      }
      return sendJson(res, 201, {
        ok: true,
        ...(started.record.publicUrl
          ? { publicUrl: started.record.publicUrl }
          : {}),
        tunnel: started.record,
        data: started.record,
      });
    }

    if (typeof body?.hostname === "string" && body.hostname.trim().length > 0) {
      try {
        const record = await container.tunnels.startNamed({
          targetPort: body.targetPort,
          hostname: body.hostname,
          actor: principal.id,
          reuseExisting: body?.replaceExisting === true,
        });
        container.audit.record({
          type: "dashboard_action",
          summary:
            "named tunnel " +
            record.id +
            " " +
            (record.hostname ?? "") +
            " -> :" +
            String(body.targetPort) +
            " (principal " +
            principal.id +
            ")",
        });
        return sendJson(res, 201, {
          ok: true,
          ...(record.publicUrl ? { publicUrl: record.publicUrl } : {}),
          tunnel: record,
          data: record,
        });
      } catch (error) {
        return sendJson(res, 409, {
          error: "named_tunnel_failed",
          message: error instanceof Error ? error.message : String(error),
        });
      }
    }

    const result = await runOperatorTool(
      registry,
      container,
      principal,
      "tunnel_start",
      {
        targetPort: body.targetPort,
        ...(typeof body?.provider === "string" && body.provider.trim()
          ? { provider: body.provider.trim() }
          : {}),
        ...(typeof body?.subdomain === "string" && body.subdomain.trim()
          ? { subdomain: body.subdomain.trim() }
          : {}),
        ...(typeof body?.ngrokAuthtoken === "string" && body.ngrokAuthtoken.trim()
          ? { ngrokAuthtoken: body.ngrokAuthtoken.trim() }
          : {}),
      },
    );
    return sendJson(res, result.ok ? 201 : 409, result);
  }

  const tunnelHostnameMatch = /^\/tunnels\/([^/]+)\/hostname$/.exec(path);
  if (method === "POST" && tunnelHostnameMatch) {
    const id = decodeURIComponent(tunnelHostnameMatch[1]!);
    const body = await readJsonBody(req);
    const rawHostname =
      typeof body?.hostname === "string" ? body.hostname.trim() : "";
    if (!rawHostname) {
      return sendJson(res, 400, {
        error: "invalid_hostname",
        message: "Vui lòng nhập tên miền phụ (ví dụ: mcp.yourdomain.com).",
      });
    }
    try {
      const record = container.tunnels.setConnectorHostname(id, rawHostname);
      const root = container.projectRoot();
      const savedConnector = loadCloudflareConnectorConfig(root);
      if (savedConnector && record.hostname) {
        saveCloudflareConnectorConfig(root, {
          ...savedConnector,
          hostname: record.hostname,
        });
      }
      container.audit.record({
        type: "dashboard_action",
        summary: `connector tunnel ${id} hostname=${record.hostname ?? ""} (principal ${principal.id})`,
      });
      return sendJson(res, 200, {
        ok: true,
        ...(record.publicUrl ? { publicUrl: record.publicUrl } : {}),
        tunnel: record,
        data: record,
      });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      const isInvalid = /^Invalid hostname:/i.test(msg);
      const isUnknown = /^Unknown tunnel:/i.test(msg);
      return sendJson(res, isInvalid ? 400 : isUnknown ? 404 : 409, {
        error: isInvalid
          ? "invalid_hostname"
          : isUnknown
            ? "unknown_tunnel"
            : "tunnel_hostname_update_failed",
        message: msg,
      });
    }
  }

  const tunnelAutoReconnectMatch = /^\/tunnels\/([^/]+)\/auto-reconnect$/.exec(
    path,
  );
  if (method === "POST" && tunnelAutoReconnectMatch) {
    const id = decodeURIComponent(tunnelAutoReconnectMatch[1]!);
    const body = await readJsonBody(req);
    if (typeof body?.autoReconnect !== "boolean") {
      return sendJson(res, 400, {
        error: "invalid_auto_reconnect",
        message: 'Field "autoReconnect" must be a boolean.',
      });
    }
    try {
      const record = container.tunnels.setAutoReconnect(id, body.autoReconnect);
      container.audit.record({
        type: "dashboard_action",
        summary: `tunnel ${id} autoReconnect=${String(record.autoReconnect)} (principal ${principal.id})`,
      });
      return sendJson(res, 200, { ok: true, tunnel: record, data: record });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      const isUnknown = /^Unknown tunnel:/i.test(msg);
      return sendJson(res, isUnknown ? 404 : 409, {
        error: isUnknown ? "unknown_tunnel" : "auto_reconnect_update_failed",
        message: msg,
      });
    }
  }

  const tunnelDismissMatch = /^\/tunnels\/([^/]+)$/.exec(path);
  if (method === "DELETE" && tunnelDismissMatch) {
    const id = decodeURIComponent(tunnelDismissMatch[1]!);
    if (id !== "providers") {
      try {
        const out = container.tunnels.dismiss(id);
        container.audit.record({
          type: "dashboard_action",
          summary: `tunnel ${id} record dismissed (principal ${principal.id})`,
        });
        return sendJson(res, 200, { ok: true, ...out });
      } catch (error) {
        return sendJson(res, 409, {
          error: "tunnel_dismiss_refused",
          message: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }

  const tunnelStartMatch = /^\/tunnels\/([^/]+)\/start$/.exec(path);
  if (method === "POST" && tunnelStartMatch) {
    const id = decodeURIComponent(tunnelStartMatch[1]!);
    if (id !== "providers" && id !== "flush-dns") {
      const body = await readJsonBody(req);
      let existingRecord;
      try {
        existingRecord = container.tunnels.get(id);
      } catch {
        return sendJson(res, 404, {
          error: "unknown_tunnel",
          message: `Unknown tunnel: ${id}`,
        });
      }
      const nextPort =
        typeof body?.targetPort === "number" && Number.isInteger(body.targetPort)
          ? body.targetPort
          : existingRecord.targetPort;
      const fleetTarget = container.fleet
        .list()
        .find((instance) => instance.port === nextPort);
      if (
        fleetTarget?.authMode === "none" &&
        fleetTarget.allowPublicNoAuth !== true
      ) {
        return sendJson(res, 409, {
          error: "authentication_required",
          message: `Port ${nextPort} belongs to Fleet instance ${fleetTarget.id}, which has no application authentication.`,
        });
      }
      // Stop any OTHER active tunnel currently occupying nextPort before resuming
      for (const other of container.tunnels.list()) {
        if (
          other.id !== id &&
          other.targetPort === nextPort &&
          (other.state === "running" || other.state === "starting")
        ) {
          try {
            container.tunnels.stop(other.id);
          } catch {
            // Best-effort local stop
          }
        }
      }
      const savedConn =
        existingRecord.authSource === "connector-token"
          ? loadCloudflareConnectorConfig(container.projectRoot())?.connectorToken
          : undefined;
      try {
        const record = await container.tunnels.resume(id, {
          targetPort: nextPort,
          actor: principal.id,
          ...(savedConn ? { connectorToken: savedConn } : {}),
        });
        container.audit.record({
          type: "dashboard_action",
          summary: `tunnel ${record.id} resumed ${record.hostname ?? record.publicUrl ?? ""} -> :${String(record.targetPort)} (principal ${principal.id})`,
        });
        return sendJson(res, 200, {
          ok: true,
          ...(record.publicUrl ? { publicUrl: record.publicUrl } : {}),
          tunnel: record,
          data: record,
        });
      } catch (error) {
        return sendJson(res, 409, {
          error: "tunnel_resume_failed",
          message: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }

  const tunnelStopMatch = /^\/tunnels\/([^/]+)\/stop$/.exec(path);
  if (method === "POST" && tunnelStopMatch) {
    const id = decodeURIComponent(tunnelStopMatch[1]!);
    const body = await readJsonBody(req);
    if (body?.cleanup === true) {
      try {
        const record = await container.tunnels.destroy(id);
        container.audit.record({
          type: "dashboard_action",
          summary:
            `tunnel ${id} supervisor ${record.state === "stopped" ? "stopped" : "stop requested, termination unverified"}; ` +
            `provider deletion ${record.providerCleanup ?? "not acknowledged"} (exposure unverified; principal ${principal.id})`,
        });
        return sendJson(res, 200, { ok: true, data: record });
      } catch (error) {
        return sendJson(res, 409, {
          error: "unknown_tunnel",
          message: error instanceof Error ? error.message : String(error),
        });
      }
    }
    const result = await runOperatorTool(
      registry,
      container,
      principal,
      "tunnel_stop",
      { id },
    );
    return sendJson(res, result.ok ? 200 : 409, result);
  }

  const tunnelVerifyMatch = /^\/tunnels\/([^/]+)\/verify$/.exec(path);
  if (method === "GET" && tunnelVerifyMatch) {
    res.setHeader("cache-control", "no-store");
    const id = decodeURIComponent(tunnelVerifyMatch[1]!);
    try {
      const check = await container.tunnels.verify(id, {
        retries: 2,
        retryDelayMs: 600,
        timeoutMs: 3_500,
      });
      return sendJson(res, 200, { ok: true, reachability: check });
    } catch (error) {
      return sendJson(res, 404, {
        error: "unknown_tunnel",
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }

  if (method === "GET" && path === "/chatgpt/status") {
    return sendJson(res, 200, chatGptStatus(container));
  }

  if (method === "GET" && path === "/chatgpt/logs") {
    const receiptPath = join(
      container.projectRoot(),
      ".folderforge",
      "chatgpt-connection.json",
    );
    if (!existsSync(receiptPath)) {
      return sendJson(res, 404, { error: "chatgpt_not_configured" });
    }
    const subsystem = url.searchParams.get("subsystem") ?? "server";
    if (subsystem !== "server" && subsystem !== "tunnel") {
      return sendJson(res, 400, { error: "invalid_log_subsystem", subsystem });
    }
    const receipt = readConnectionReceipt(receiptPath);
    const logPath =
      subsystem === "server"
        ? receipt.processes.serverLog
        : receipt.processes.tunnelLog;
    const limit = clampInt(url.searchParams.get("limit"), 120, 1, 500);
    const lines = logPath
      ? boundedLogTail(logPath, receipt.projectRoot, limit)
      : [];
    return sendJson(res, 200, { subsystem, lines });
  }

  const chatGptActionMatch = /^\/chatgpt\/actions\/([^/]+)$/.exec(path);
  if (method === "POST" && chatGptActionMatch) {
    const action = decodeURIComponent(chatGptActionMatch[1]!);
    const result = await runChatGptDashboardAction(action, container);
    container.audit.record({
      type: "process_event",
      summary: `chatgpt_dashboard_action:${action}`,
      ok: result.status < 400,
      detail: { actorId: principal.id, action, status: result.status },
    });
    return sendJson(res, result.status, result.body);
  }

  if (method === "GET" && path === "/audit") {
    const limit = clampInt(url.searchParams.get("limit"), 50, 1, 500);
    return sendJson(
      res,
      200,
      redactDashboardSensitive({ entries: container.audit.recent(limit) }),
    );
  }

  if (method === "GET" && path === "/processes") {
    return sendJson(res, 200, { processes: dashboardProcesses(container.processes) });
  }

  if (method === "GET" && path === "/isolations") {
    return sendJson(res, 200, {
      ...container.isolation.describe(),
      isolations: container.isolation.listObserved(),
    });
  }

  if (method === "POST" && path === "/isolations") {
    const body = await readJsonBody(req);
    const result = await runOperatorTool(
      registry,
      container,
      principal,
      "isolation_create",
      {
        taskId: String(body?.taskId ?? ""),
        baseRef: String(body?.baseRef ?? "HEAD"),
      },
    );
    return sendJson(res, result.ok ? 201 : 409, result);
  }

  const isolationReadMatch = /^\/isolations\/([^/]+)\/(status|diff)$/.exec(
    path,
  );
  if (method === "GET" && isolationReadMatch) {
    const id = decodeURIComponent(isolationReadMatch[1]!);
    const tool =
      isolationReadMatch[2] === "diff" ? "isolation_diff" : "isolation_status";
    const result = await runOperatorTool(registry, container, principal, tool, {
      id,
    });
    return sendJson(res, result.ok ? 200 : 409, result);
  }

  const isolationActionMatch =
    /^\/isolations\/([^/]+)\/(apply|rollback|discard)$/.exec(path);
  if (method === "POST" && isolationActionMatch) {
    const id = decodeURIComponent(isolationActionMatch[1]!);
    const action = isolationActionMatch[2];
    const tool =
      action === "apply"
        ? "isolation_apply"
        : action === "rollback"
          ? "isolation_rollback"
          : "isolation_discard";
    const result = await runOperatorTool(registry, container, principal, tool, {
      id,
    });
    return sendJson(res, result.ok ? 200 : 409, result);
  }

  const fleetPolicyMatch = /^\/fleet\/([^/]+)\/policy$/.exec(path);
  if (method === "POST" && fleetPolicyMatch) {
    const id = decodeURIComponent(fleetPolicyMatch[1]!);
    const body = await readJsonBody(req);
    const result = await runOperatorTool(
      registry,
      container,
      principal,
      "provision_update",
      {
        id,
        policyMode: String(body?.policyMode ?? ""),
      },
    );
    return sendJson(res, result.ok ? 200 : 409, result);
  }

  const fleetTerminalMatch = /^\/fleet\/([^/]+)\/terminal$/.exec(path);
  if (method === "POST" && fleetTerminalMatch) {
    const id = decodeURIComponent(fleetTerminalMatch[1]!);
    const body = await readJsonBody(req);
    if (body?.terminalExecution !== 'sandbox-required' && body?.terminalExecution !== 'trusted-host') {
      return sendJson(res, 400, { error: 'invalid_terminal_execution', message: 'Expected sandbox-required or trusted-host.' });
    }
    const result = await runOperatorTool(registry, container, principal, 'provision_update', {
      id,
      terminalExecution: body.terminalExecution,
    });
    return sendJson(res, result.ok ? 200 : 409, result);
  }

  if (method === "GET" && path === "/web-connect") {
    res.setHeader("cache-control", "no-store");
    const rootPort = container.config.server.http.port;
    const allPortTunnels = container.tunnels
      .list()
      .filter((t) => t.targetPort === rootPort);
    const activeTunnel = allPortTunnels.find(
      (t) => t.state === "running" && Boolean(t.publicUrl),
    );
    const latestPortTunnel = activeTunnel ?? allPortTunnels[allPortTunnels.length - 1];
    const queryPublic = url.searchParams.get("publicUrl")?.trim();
    const effectivePublicUrl = (queryPublic || activeTunnel?.publicUrl || "").replace(/\/+$/, "");
    const baseUrl = effectivePublicUrl || `http://127.0.0.1:${rootPort}`;
    const isPublicTunnel = Boolean(effectivePublicUrl);
    const shouldVerify = url.searchParams.get("verify") === "1" && isPublicTunnel;
    const isCustomOrNamedRoot =
      activeTunnel?.kind === "named" ||
      (isPublicTunnel &&
        (() => {
          try {
            return !isEphemeralTunnelHost(new URL(baseUrl).hostname);
          } catch {
            return false;
          }
        })());
    const reachability = shouldVerify
      ? await container.tunnels.verifyUrl(baseUrl, {
          retries: 2,
          retryDelayMs: 500,
          timeoutMs: 3_500,
          ...(isCustomOrNamedRoot
            ? { preferDohFirst: true, allowDohEdgeFallback: true }
            : {}),
        })
      : undefined;
    const rootCred =
      container.config.server.http.token ||
      container.config.server.http.apiKeys?.[0];
    const rootAuthMode =
      container.config.server.http.auth?.mode ??
      (rootCred ? "token" : "none");
    const derived = rootCred && rootAuthMode === "token"
      ? deriveWebMcpCredentials(rootCred)
      : undefined;
    return sendJson(res, 200, {
      targetLabel: `Root MCP (:${rootPort})`,
      port: rootPort,
      authMode: rootAuthMode,
      fleetState: "running",
      baseUrl,
      isPublicTunnel,
      ...(latestPortTunnel?.id ? { tunnelId: latestPortTunnel.id } : {}),
      ...(latestPortTunnel?.kind ? { tunnelKind: latestPortTunnel.kind } : {}),
      ...(latestPortTunnel?.state ? { tunnelState: latestPortTunnel.state } : {}),
      ...(activeTunnel?.provider
        ? { tunnelProvider: activeTunnel.provider }
        : latestPortTunnel?.provider
          ? { tunnelProvider: latestPortTunnel.provider }
          : {}),
      ...(latestPortTunnel?.lastError ? { tunnelLastError: latestPortTunnel.lastError } : {}),
      ...(latestPortTunnel?.reachabilityWarning
        ? { tunnelReachabilityWarning: latestPortTunnel.reachabilityWarning }
        : {}),
      ...(reachability ? { reachability } : {}),
      mcpEndpoint: `${baseUrl}/mcp`,
      geminiMcpEndpoint: `${baseUrl}/mcp/gemini`,
      ...(derived
        ? {
            builtinOAuth: {
              clientId: derived.clientId,
              clientSecret: derived.clientSecret,
              authorizationUrl: `${baseUrl}/oauth/authorize`,
              tokenUrl: `${baseUrl}/oauth/token`,
              registrationUrl: `${baseUrl}/oauth/register`,
              discoveryUrl: `${baseUrl}/.well-known/oauth-authorization-server`,
              scopes: "folderforge.mcp.read folderforge.mcp.write",
              approvalPin: derived.approvalPin,
              pkceSupported: true,
              basicAuthSupported: true,
            },
            secretPathMcpUrl: `${baseUrl}/mcp/${derived.secretPathSegment}`,
            geminiSecretPathMcpUrl: `${baseUrl}/mcp/gemini/${derived.secretPathSegment}`,
          }
        : {}),
      ...(rootAuthMode === "none" ? { rawPublicNoAuthUrl: `${baseUrl}/mcp` } : {}),
    });
  }

  const fleetWebConnectMatch = /^\/fleet\/([^/]+)\/web-connect$/.exec(path);
  if (method === "GET" && fleetWebConnectMatch) {
    res.setHeader("cache-control", "no-store");
    const id = decodeURIComponent(fleetWebConnectMatch[1]!);
    let instance;
    try {
      instance = container.fleet.get(id);
    } catch {
      return sendJson(res, 404, { error: "unknown_fleet", message: `Unknown Fleet instance: ${id}` });
    }
    const allPortTunnels = container.tunnels
      .list()
      .filter((t) => t.targetPort === instance.port);
    const activeTunnel = allPortTunnels.find(
      (t) => t.state === "running" && Boolean(t.publicUrl),
    );
    const latestPortTunnel = activeTunnel ?? allPortTunnels[allPortTunnels.length - 1];
    const queryPublic = url.searchParams.get("publicUrl")?.trim();
    const effectivePublicUrl = (queryPublic || activeTunnel?.publicUrl || "").replace(/\/+$/, "");
    const baseUrl = effectivePublicUrl || `http://127.0.0.1:${instance.port}`;
    const isPublicTunnel = Boolean(effectivePublicUrl);
    const shouldVerify = url.searchParams.get("verify") === "1" && isPublicTunnel;
    const isCustomOrNamedFleet =
      activeTunnel?.kind === "named" ||
      (isPublicTunnel &&
        (() => {
          try {
            return !isEphemeralTunnelHost(new URL(baseUrl).hostname);
          } catch {
            return false;
          }
        })());
    const reachability = shouldVerify
      ? await container.tunnels.verifyUrl(baseUrl, {
          retries: 2,
          retryDelayMs: 500,
          timeoutMs: 3_500,
          ...(isCustomOrNamedFleet
            ? { preferDohFirst: true, allowDohEdgeFallback: true }
            : {}),
        })
      : undefined;
    const primaryCred = container.fleet.readPrimaryCredentialForOwner(id);
    const derived = primaryCred ? deriveWebMcpCredentials(primaryCred) : undefined;
    return sendJson(res, 200, {
      targetLabel: `${instance.name || instance.id} (:${instance.port})`,
      port: instance.port,
      authMode: instance.authMode,
      fleetState: instance.state,
      ...(instance.allowPublicNoAuth ? { allowPublicNoAuth: true } : {}),
      baseUrl,
      isPublicTunnel,
      ...(latestPortTunnel?.id ? { tunnelId: latestPortTunnel.id } : {}),
      ...(latestPortTunnel?.kind ? { tunnelKind: latestPortTunnel.kind } : {}),
      ...(latestPortTunnel?.state ? { tunnelState: latestPortTunnel.state } : {}),
      ...(activeTunnel?.provider
        ? { tunnelProvider: activeTunnel.provider }
        : latestPortTunnel?.provider
          ? { tunnelProvider: latestPortTunnel.provider }
          : {}),
      ...(latestPortTunnel?.lastError ? { tunnelLastError: latestPortTunnel.lastError } : {}),
      ...(latestPortTunnel?.reachabilityWarning
        ? { tunnelReachabilityWarning: latestPortTunnel.reachabilityWarning }
        : {}),
      ...(reachability ? { reachability } : {}),
      mcpEndpoint: `${baseUrl}/mcp`,
      geminiMcpEndpoint: `${baseUrl}/mcp/gemini`,
      ...(derived
        ? {
            builtinOAuth: {
              clientId: derived.clientId,
              clientSecret: derived.clientSecret,
              authorizationUrl: `${baseUrl}/oauth/authorize`,
              tokenUrl: `${baseUrl}/oauth/token`,
              registrationUrl: `${baseUrl}/oauth/register`,
              discoveryUrl: `${baseUrl}/.well-known/oauth-authorization-server`,
              scopes: "folderforge.mcp.read folderforge.mcp.write",
              approvalPin: derived.approvalPin,
              pkceSupported: true,
              basicAuthSupported: true,
            },
            secretPathMcpUrl: `${baseUrl}/mcp/${derived.secretPathSegment}`,
            geminiSecretPathMcpUrl: `${baseUrl}/mcp/gemini/${derived.secretPathSegment}`,
          }
        : {}),
      ...(instance.authMode === "none" ? { rawPublicNoAuthUrl: `${baseUrl}/mcp` } : {}),
    });
  }

  // --- Wave 6: 1-Click MCP Client Auto-Installer, .mcpb & Chrome/Edge Web Bridge ---
  const resolveMcpClientTarget = (
    rawFleetId?: string | undefined,
    rawPublicUrl?: string | undefined,
  ): {
    target: McpConnectionTarget;
    oauthGeminiMcpUrl: string;
    secretPathMcpUrl?: string;
    geminiSecretPathMcpUrl?: string;
  } => {
    const trimmedFleet = rawFleetId?.trim();
    const trimmedPublic = rawPublicUrl?.trim().replace(/\/+$/, "");

    if (trimmedFleet) {
      const instance = container.fleet.get(trimmedFleet);
      const activeTunnel = container.tunnels
        .list()
        .find((t) => t.targetPort === instance.port && t.state === "running" && Boolean(t.publicUrl));
      const baseUrl = trimmedPublic || (activeTunnel?.publicUrl ?? "").replace(/\/+$/, "") || `http://127.0.0.1:${instance.port}`;
      const primaryCred =
        instance.authMode === "token"
          ? container.fleet.readPrimaryCredentialForOwner(trimmedFleet)
          : undefined;
      const derived = primaryCred ? deriveWebMcpCredentials(primaryCred) : undefined;
      const cleanKey =
        (instance.name || "folderforge")
          .toLowerCase()
          .replace(/[^a-z0-9_-]+/g, "-")
          .replace(/^-+|-+$/g, "") || "folderforge";
      const secretUrl = derived ? `${baseUrl}/mcp/${derived.secretPathSegment}` : undefined;
      const geminiSecretUrl = derived ? `${baseUrl}/mcp/gemini/${derived.secretPathSegment}` : undefined;
      const oauthGeminiMcpUrl = `${baseUrl}/mcp/gemini`;
      return {
        target: {
          serverName: cleanKey === "default-os-root" ? "folderforge" : `folderforge-${cleanKey}`.slice(0, 48),
          mcpUrl: secretUrl ?? `${baseUrl}/mcp`,
          geminiMcpUrl: geminiSecretUrl ?? oauthGeminiMcpUrl,
          ...(!secretUrl && primaryCred ? { bearerToken: primaryCred } : {}),
          ...(derived
            ? {
                builtinOAuth: {
                  clientId: derived.clientId,
                  clientSecret: derived.clientSecret,
                  authorizationUrl: `${baseUrl}/oauth/authorize`,
                  tokenUrl: `${baseUrl}/oauth/token`,
                  registrationUrl: `${baseUrl}/oauth/register`,
                  discoveryUrl: `${baseUrl}/.well-known/oauth-authorization-server`,
                  scopes: "folderforge.mcp.read folderforge.mcp.write",
                  approvalPin: derived.approvalPin,
                },
              }
            : {}),
        },
        oauthGeminiMcpUrl,
        ...(secretUrl ? { secretPathMcpUrl: secretUrl } : {}),
        ...(geminiSecretUrl ? { geminiSecretPathMcpUrl: geminiSecretUrl } : {}),
      };
    }

    // Fallback: if a running Fleet instance exists and Root is stdio, prefer the first running Fleet instance;
    // otherwise target Root HTTP MCP port.
    const runningFleet =
      container.config.server.transport !== "http"
        ? container.fleet.list().find((item) => item.state === "running")
        : undefined;
    if (runningFleet) {
      return resolveMcpClientTarget(runningFleet.id, trimmedPublic);
    }

    const rootPort = container.config.server.http.port;
    const activeTunnel = container.tunnels
      .list()
      .find((t) => t.targetPort === rootPort && t.state === "running" && Boolean(t.publicUrl));
    const baseUrl = trimmedPublic || (activeTunnel?.publicUrl ?? "").replace(/\/+$/, "") || `http://127.0.0.1:${rootPort}`;
    const rootCred =
      container.config.server.http.token || container.config.server.http.apiKeys?.[0];
    const rootAuthMode =
      container.config.server.http.auth?.mode ?? (rootCred ? "token" : "none");
    const derived =
      rootCred && rootAuthMode === "token" ? deriveWebMcpCredentials(rootCred) : undefined;
    const secretUrl = derived ? `${baseUrl}/mcp/${derived.secretPathSegment}` : undefined;
    const geminiSecretUrl = derived ? `${baseUrl}/mcp/gemini/${derived.secretPathSegment}` : undefined;
    const oauthGeminiMcpUrl = `${baseUrl}/mcp/gemini`;
    return {
      target: {
        serverName: "folderforge",
        mcpUrl: secretUrl ?? `${baseUrl}/mcp`,
        geminiMcpUrl: geminiSecretUrl ?? oauthGeminiMcpUrl,
        ...(!secretUrl && rootCred && rootAuthMode === "token"
          ? { bearerToken: rootCred }
          : {}),
        ...(derived
          ? {
              builtinOAuth: {
                clientId: derived.clientId,
                clientSecret: derived.clientSecret,
                authorizationUrl: `${baseUrl}/oauth/authorize`,
                tokenUrl: `${baseUrl}/oauth/token`,
                registrationUrl: `${baseUrl}/oauth/register`,
                discoveryUrl: `${baseUrl}/.well-known/oauth-authorization-server`,
                scopes: "folderforge.mcp.read folderforge.mcp.write",
                approvalPin: derived.approvalPin,
              },
            }
          : {}),
      },
      oauthGeminiMcpUrl,
      ...(secretUrl ? { secretPathMcpUrl: secretUrl } : {}),
      ...(geminiSecretUrl ? { geminiSecretPathMcpUrl: geminiSecretUrl } : {}),
    };
  };

  if (method === "GET" && path === "/mcp-clients/status") {
    res.setHeader("cache-control", "no-store");
    try {
      const resolved = resolveMcpClientTarget(
        url.searchParams.get("fleetId") ?? undefined,
        url.searchParams.get("publicUrl") ?? undefined,
      );
      const unpackedDir = join(homedir(), ".folderforge", "web-bridge-extension");
      const webBridgeMaterialized = existsSync(join(unpackedDir, "manifest.json"));
      const clients = inspectLocalMcpClients(resolved.target);
      const deeplinks = buildMcpProtocolDeeplinks(resolved.target);
      const bookmarkletCode = buildBookmarkletScript(resolved.target);
      return sendJson(res, 200, {
        serverName: resolved.target.serverName,
        mcpUrl: resolved.target.mcpUrl,
        geminiMcpUrl: resolved.oauthGeminiMcpUrl,
        ...(resolved.secretPathMcpUrl ? { secretPathMcpUrl: resolved.secretPathMcpUrl } : {}),
        ...(resolved.geminiSecretPathMcpUrl
          ? { geminiSecretPathMcpUrl: resolved.geminiSecretPathMcpUrl }
          : {}),
        ...(resolved.target.builtinOAuth?.approvalPin
          ? { approvalPin: resolved.target.builtinOAuth.approvalPin }
          : {}),
        deeplinks,
        webBridgeUnpackedDir: unpackedDir,
        webBridgeMaterialized,
        bookmarkletCode,
        clients,
      });
    } catch (err) {
      return sendJson(res, 404, {
        error: "mcp_clients_status_failed",
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }

  if (method === "POST" && path === "/mcp-clients/materialize-web-bridge") {
    if (container.missionControl.isWriteFreezeActive()) {
      return sendJson(res, 409, {
        error: "write_freeze_active",
        message: "Mission Control write freeze is active.",
      });
    }
    const body = await readJsonBody(req);
    try {
      const resolved = resolveMcpClientTarget(
        typeof body?.fleetId === "string" ? body.fleetId : undefined,
        typeof body?.publicUrl === "string" ? body.publicUrl : undefined,
      );
      const dashboardOrigin = `http://127.0.0.1:${container.config.server.dashboard.port}`;
      const unpackedDir = join(homedir(), ".folderforge", "web-bridge-extension");
      const resolvedDir = materializeWebBridgeExtensionDir(
        unpackedDir,
        resolved.target,
        dashboardOrigin,
      );
      container.audit.record({
        type: "mcp_web_bridge_materialized",
        summary: `server=${resolved.target.serverName} dir=${resolvedDir}`,
      });
      return sendJson(res, 200, {
        ok: true,
        webBridgeUnpackedDir: resolvedDir,
      });
    } catch (err) {
      return sendJson(res, 400, {
        ok: false,
        error: "web_bridge_materialize_failed",
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }

  if (method === "POST" && path === "/mcp-clients/auto-install") {
    if (container.missionControl.isWriteFreezeActive()) {
      return sendJson(res, 409, {
        error: "write_freeze_active",
        message: "Mission Control write freeze is active.",
      });
    }
    const body = await readJsonBody(req);
    try {
      const resolved = resolveMcpClientTarget(
        typeof body?.fleetId === "string" ? body.fleetId : undefined,
        typeof body?.publicUrl === "string" ? body.publicUrl : undefined,
      );
      const dashboardOrigin = `http://127.0.0.1:${container.config.server.dashboard.port}`;
      const unpackedDir = join(homedir(), ".folderforge", "web-bridge-extension");
      try {
        materializeWebBridgeExtensionDir(unpackedDir, resolved.target, dashboardOrigin);
      } catch {
        // Non-fatal if home directory is read-only in restricted sandbox
      }
      const allowedSet = new Set<string>(ALL_LOCAL_MCP_CLIENT_IDS);
      const requestedClients: LocalMcpClientId[] | undefined = Array.isArray(body?.clients)
        ? (body.clients as unknown[]).filter(
            (id): id is LocalMcpClientId => typeof id === "string" && allowedSet.has(id),
          )
        : undefined;
      const createIfMissing =
        typeof body?.createIfMissing === "boolean"
          ? body.createIfMissing
          : requestedClients !== undefined && requestedClients.length > 0;
      const results = autoInstallLocalMcpClients(resolved.target, {
        ...(requestedClients && requestedClients.length > 0 ? { clients: requestedClients } : {}),
        createIfMissing,
      });
      const installedCount = results.filter(
        (r) => r.ok && (r.action === "installed" || r.action === "updated"),
      ).length;
      container.audit.record({
        type: "mcp_client_auto_install",
        summary: `installed=${installedCount} server=${resolved.target.serverName}`,
      });
      return sendJson(res, 200, {
        ok: results.every((r) => r.ok || r.action === "skipped"),
        installedCount,
        results,
      });
    } catch (err) {
      return sendJson(res, 400, {
        ok: false,
        error: "mcp_clients_install_failed",
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }

  if (method === "GET" && path === "/mcp-clients/bundle.mcpb") {
    try {
      const resolved = resolveMcpClientTarget(
        url.searchParams.get("fleetId") ?? undefined,
        url.searchParams.get("publicUrl") ?? undefined,
      );
      const zipBuf = buildClaudeDesktopMcpbBundle(resolved.target);
      res.writeHead(200, {
        "content-type": "application/octet-stream",
        "content-disposition": `attachment; filename="${resolved.target.serverName}.mcpb"`,
        "content-length": String(zipBuf.byteLength),
        "cache-control": "no-store",
      });
      res.end(zipBuf);
      return;
    } catch (err) {
      return sendJson(res, 400, {
        error: "mcpb_bundle_failed",
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }

  if (method === "GET" && path === "/mcp-clients/chrome-extension.zip") {
    try {
      const resolved = resolveMcpClientTarget(
        url.searchParams.get("fleetId") ?? undefined,
        url.searchParams.get("publicUrl") ?? undefined,
      );
      const dashboardOrigin = `http://127.0.0.1:${container.config.server.dashboard.port}`;
      const zipBuf = buildWebBridgeExtensionZip(resolved.target, dashboardOrigin);
      res.writeHead(200, {
        "content-type": "application/zip",
        "content-disposition": 'attachment; filename="FolderForge-1Click-Web-Bridge.zip"',
        "content-length": String(zipBuf.byteLength),
        "cache-control": "no-store",
      });
      res.end(zipBuf);
      return;
    } catch (err) {
      return sendJson(res, 400, {
        error: "web_bridge_zip_failed",
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }

  const fleetAuthMatch = /^\/fleet\/([^/]+)\/auth$/.exec(path);
  if (method === "POST" && fleetAuthMatch) {
    const id = decodeURIComponent(fleetAuthMatch[1]!);
    const body = await readJsonBody(req);
    if (typeof body?.mode !== "string") {
      return sendJson(res, 400, {
        error: "invalid_auth",
        message: "mode is required.",
      });
    }
    let wasRunning = false;
    if (body?.autoRestartRunning === true) {
      try {
        const current = container.fleet.get(id);
        wasRunning = current.state === "running" || current.state === "starting";
        if (wasRunning || current.pid !== undefined || current.sessionId !== undefined) {
          await container.fleet.stopForTrustedHostTransition(id);
        }
      } catch (stopErr) {
        return sendJson(res, 409, {
          ok: false,
          error: stopErr instanceof Error ? stopErr.message : String(stopErr),
        });
      }
    }
    const result = await runOperatorTool(
      registry,
      container,
      principal,
      "provision_set_auth",
      {
        id,
        mode: body.mode,
        ...(typeof body.allowPublicNoAuth === "boolean"
          ? { allowPublicNoAuth: body.allowPublicNoAuth }
          : {}),
        ...(typeof body.apiKey === "string" ? { apiKey: body.apiKey } : {}),
        ...(body.oauth && typeof body.oauth === "object"
          ? { oauth: body.oauth }
          : {}),
      },
    );
    if (result.ok && body?.autoRestartRunning === true) {
      try {
        const updatedInstance = container.fleet.get(id);
        if (
          updatedInstance.terminalExecution === "trusted-host" &&
          (updatedInstance.authMode !== "none" || updatedInstance.allowPublicNoAuth === true)
        ) {
          const consent = container.trustedHostConsentService();
          if (consent) {
            const tuple: FleetProfileTuple = {
              toolsPreset: updatedInstance.toolsPreset,
              policyMode: updatedInstance.policyMode,
              terminalExecution: "trusted-host",
            };
            consent.applyAuthenticatedDashboardProfile(
              id,
              tuple,
              { id: principal.id, role: "admin" },
              (approved) => {
                container.fleet.updateProfileAtomically(id, approved, consent);
              },
            );
          }
        }
        if (wasRunning) {
          const restarted = container.fleet.start(id);
          return sendJson(res, 200, {
            ok: true,
            data: {
              ...(typeof result.data === "object" && result.data ? result.data : {}),
              ...publicFleetInstance(restarted),
              restartRequired: false,
            },
          });
        }
      } catch (startErr) {
        return sendJson(res, 409, {
          ok: false,
          error: startErr instanceof Error ? startErr.message : String(startErr),
        });
      }
    }
    return sendJson(res, result.ok ? 200 : 409, result);
  }

  const fleetRotateMatch = /^\/fleet\/([^/]+)\/rotate-(token|credential)$/.exec(
    path,
  );
  if (method === "POST" && fleetRotateMatch) {
    const id = decodeURIComponent(fleetRotateMatch[1]!);
    const tool =
      fleetRotateMatch[2] === "credential"
        ? "provision_rotate_credential"
        : "provision_rotate_token";
    const result = await runOperatorTool(registry, container, principal, tool, {
      id,
    });
    return sendJson(res, result.ok ? 200 : 409, result);
  }

  const fleetOpenAiTunnelMatch =
    /^\/fleet\/([^/]+)\/openai-tunnel\/(start|stop)$/.exec(path);
  if (method === "POST" && fleetOpenAiTunnelMatch) {
    const id = decodeURIComponent(fleetOpenAiTunnelMatch[1]!);
    const action = fleetOpenAiTunnelMatch[2]!;
    const body = await readJsonBody(req);
    const result = await runOperatorTool(
      registry,
      container,
      principal,
      action === "start"
        ? "provision_openai_tunnel_start"
        : "provision_openai_tunnel_stop",
      action === "start"
        ? {
            id,
            tunnelId: String(body?.tunnelId ?? ""),
            ...(typeof body?.apiKeyEnv === "string"
              ? { apiKeyEnv: body.apiKeyEnv }
              : {}),
            ...(typeof body?.apiKey === "string"
              ? { apiKey: body.apiKey }
              : {}),
            ...(typeof body?.oauth === "boolean" ? { oauth: body.oauth } : {}),
          }
        : { id },
    );
    return sendJson(res, result.ok ? 200 : 409, result);
  }

  const fleetOpenAiTunnelLogsMatch =
    /^\/fleet\/([^/]+)\/openai-tunnel\/logs$/.exec(path);
  if (method === "GET" && fleetOpenAiTunnelLogsMatch) {
    const id = decodeURIComponent(fleetOpenAiTunnelLogsMatch[1]!);
    const result = await runOperatorTool(
      registry,
      container,
      principal,
      "provision_openai_tunnel_logs",
      { id },
    );
    return sendJson(
      res,
      result.ok ? 200 : 409,
      result.ok ? result.data : result,
    );
  }

  const ensureFleetRunningAndReplaceQuickTunnels = async (
    id: string,
    options: {
      allowAutoStart: boolean;
      replaceExistingQuick: boolean;
      targetHostname?: string;
    },
  ): Promise<
    | { ok: true; instance: ReturnType<typeof container.fleet.get> }
    | { ok: false; status: number; payload: Record<string, unknown> }
  > => {
    let instance;
    try {
      instance = container.fleet.get(id);
    } catch {
      return {
        ok: false,
        status: 404,
        payload: { error: "unknown_instance", message: `Unknown instance: ${id}` },
      };
    }
    if (instance.authMode === "none" && instance.allowPublicNoAuth !== true) {
      return {
        ok: false,
        status: 409,
        payload: {
          error: "authentication_required",
          message:
            "Public tunnel exposure requires token, API-key, or OAuth authentication (or opting in to Public No-Auth in Fleet Auth).",
        },
      };
    }
    if (instance.state !== "running") {
      if (!options.allowAutoStart) {
        return {
          ok: false,
          status: 409,
          payload: {
            error: "not_running",
            message: `Instance ${id} is not running.`,
          },
        };
      }
      if (instance.terminalExecution === "trusted-host") {
        if (!authenticatedLoopbackDashboardOwner(req, opts)) {
          if (!sshOperatorWebSessions || !opts.sshOperatorBroker) {
            return {
              ok: false,
              status: 403,
              payload: { error: "VERIFIED_OWNER_SESSION_REQUIRED" },
            };
          }
          try {
            sshOperatorWebSessions.requirePrivilegedWrite(req);
          } catch {
            return {
              ok: false,
              status: 403,
              payload: { error: "VERIFIED_OWNER_SESSION_REQUIRED" },
            };
          }
        }
      }
      const started = await runOperatorTool(
        registry,
        container,
        principal,
        "provision_start",
        { id },
      );
      if (!started.ok) {
        return {
          ok: false,
          status: 409,
          payload: started as unknown as Record<string, unknown>,
        };
      }
      instance = container.fleet.get(id);
      const readyDeadline = Date.now() + 4_000;
      while (Date.now() < readyDeadline) {
        try {
          const probe = await fetch(`http://127.0.0.1:${instance.port}/healthz`, {
            signal: AbortSignal.timeout(800),
          });
          if (probe.ok || probe.status === 401) break;
        } catch {
          // Wait briefly for child HTTP server bind
        }
        await new Promise((resolve) => setTimeout(resolve, 150));
      }
      instance = container.fleet.get(id);
    }

    if (options.replaceExistingQuick) {
      await replaceExistingPortTunnels(
        instance.port,
        false,
        options.targetHostname,
      );
    }
    return { ok: true, instance };
  };

  const fleetTunnelAutoMatch = /^\/fleet\/([^/]+)\/tunnel\/auto$/.exec(path);
  if (method === "POST" && fleetTunnelAutoMatch) {
    const id = decodeURIComponent(fleetTunnelAutoMatch[1]!);
    const prepped = await ensureFleetRunningAndReplaceQuickTunnels(id, {
      allowAutoStart: true,
      replaceExistingQuick: true,
    });
    if (!prepped.ok) {
      return sendJson(res, prepped.status, prepped.payload);
    }
    const result = await runOperatorTool(
      registry,
      container,
      principal,
      "tunnel_start",
      {
        targetPort: prepped.instance.port,
        provider: "auto",
      },
    );
    if (!result.ok) {
      return sendJson(res, 409, result);
    }
    const record = result.data as { publicUrl?: string } | undefined;
    return sendJson(res, 200, {
      ok: true,
      ...(record?.publicUrl ? { publicUrl: record.publicUrl } : {}),
      tunnel: result.data,
      data: result.data,
    });
  }

  const fleetTunnelMatch = /^\/fleet\/([^/]+)\/tunnel$/.exec(path);
  if (method === "POST" && fleetTunnelMatch) {
    const id = decodeURIComponent(fleetTunnelMatch[1]!);
    const body = await readJsonBody(req);
    const requestedHost =
      typeof body?.hostname === "string" ? body.hostname : undefined;
    const prepped = await ensureFleetRunningAndReplaceQuickTunnels(id, {
      allowAutoStart: body?.autoStart === true,
      replaceExistingQuick: body?.replaceExisting === true,
      ...(requestedHost !== undefined ? { targetHostname: requestedHost } : {}),
    });
    if (!prepped.ok) {
      return sendJson(res, prepped.status, prepped.payload);
    }
    const instance = prepped.instance;
    const wantsConnector =
      (typeof body?.connectorToken === "string" &&
        body.connectorToken.trim().length > 0) ||
      body?.useSavedConnector === true;
    if (wantsConnector) {
      const started = await startConnectorForPort(instance.port, body);
      if (!started.ok) {
        return sendJson(res, started.status, started.payload);
      }
      return sendJson(res, 200, {
        ok: true,
        ...(started.record.publicUrl
          ? { publicUrl: started.record.publicUrl }
          : {}),
        tunnel: started.record,
        data: started.record,
      });
    }
    if (body && typeof body.hostname === "string" && body.hostname.trim()) {
      try {
        const record = await container.tunnels.startNamed({
          targetPort: instance.port,
          hostname: body.hostname,
          actor: principal.id,
          reuseExisting: body?.replaceExisting === true,
        });
        container.audit.record({
          type: "dashboard_action",
          summary:
            "named tunnel " +
            record.id +
            " " +
            (record.hostname ?? "") +
            " -> :" +
            instance.port +
            " (principal " +
            principal.id +
            ")",
        });
        return sendJson(res, 200, {
          ok: true,
          ...(record.publicUrl ? { publicUrl: record.publicUrl } : {}),
          tunnel: record,
          data: record,
        });
      } catch (error) {
        return sendJson(res, 409, {
          error: "named_tunnel_failed",
          message: error instanceof Error ? error.message : String(error),
        });
      }
    }
    const result = await runOperatorTool(
      registry,
      container,
      principal,
      "tunnel_start",
      {
        targetPort: instance.port,
        ...(typeof body?.provider === "string" && body.provider.trim()
          ? { provider: body.provider.trim() }
          : {}),
        ...(typeof body?.subdomain === "string" && body.subdomain.trim()
          ? { subdomain: body.subdomain.trim() }
          : {}),
        ...(typeof body?.ngrokAuthtoken === "string" && body.ngrokAuthtoken.trim()
          ? { ngrokAuthtoken: body.ngrokAuthtoken.trim() }
          : {}),
      },
    );
    if (result.ok) {
      const record = result.data as { publicUrl?: string } | undefined;
      return sendJson(res, 200, {
        ...result,
        ...(record?.publicUrl ? { publicUrl: record.publicUrl } : {}),
        tunnel: result.data,
      });
    }
    return sendJson(res, 409, result);
  }

  const fleetLogsMatch = /^\/fleet\/([^/]+)\/logs$/.exec(path);
  if (method === "GET" && fleetLogsMatch) {
    const id = decodeURIComponent(fleetLogsMatch[1]!);
    let instance;
    try {
      instance = container.fleet.get(id);
    } catch {
      instance = undefined;
    }
    if (!instance) {
      return sendJson(res, 404, {
        error: "unknown_instance",
        message: "Unknown instance: " + id,
      });
    }
    const sessionId = instance.sessionId;
    if (!sessionId || !container.processes.isManaged(sessionId)) {
      return sendJson(res, 409, {
        error: "no_logs",
        message:
          "No live process session for this instance (start it first; sessions reset when the plane restarts).",
      });
    }
    const peeked = container.processes.peek(sessionId);
    return sendJson(res, 200, {
      id,
      status: peeked.status,
      output: peeked.output,
    });
  }

  if (method === "GET" && path === "/approvals") {
    const serializeItem = (item: ApprovalRequest) =>
      redactDashboardSensitive({
        ...item,
        status: item.state,
        ...(item.state === "pending"
          ? { quickDecisionPath: `/approvals/quick/${mintQuickApprovalToken(item, quickApprovalSecret)}` }
          : {}),
      });
    return sendJson(res, 200, {
      pending: container.policy.approvals.pending().map(serializeItem),
      all: container.policy.approvals.all().map(serializeItem),
    });
  }

  if (method === "GET" && path === "/capsules") {
    return sendJson(res, 200, {
      ...container.capsules.describe(),
      capsules: container.capsules.list(),
    });
  }

  if (method === "POST" && path === "/capsules") {
    const body = await readJsonBody(req);
    try {
      const capsule = container.capsules.create({
        workspaceRoot: String(body?.workspaceRoot ?? container.projectRoot()),
        principalId: String(body?.principalId ?? ""),
        profile: String(
          body?.profile ?? "",
        ) as import("../capsule/workspace-capsule-manager.js").PermissionProfile,
        ...(body?.ttlMs !== undefined ? { ttlMs: Number(body.ttlMs) } : {}),
        ...(typeof body?.sessionId === "string"
          ? { sessionId: body.sessionId }
          : {}),
        ...(typeof body?.clientId === "string"
          ? { clientId: body.clientId }
          : {}),
        ...(typeof body?.taskId === "string" ? { taskId: body.taskId } : {}),
        ...(Array.isArray(body?.grantedScopes)
          ? { grantedScopes: body.grantedScopes.map(String) }
          : {}),
        ...(typeof body?.isolation === "string"
          ? {
              isolation:
                body.isolation as import("../capsule/workspace-capsule-manager.js").CapsuleIsolation,
            }
          : {}),
        ...(typeof body?.networkPolicy === "string"
          ? {
              networkPolicy:
                body.networkPolicy as import("../capsule/workspace-capsule-manager.js").CapsuleNetworkPolicy,
            }
          : {}),
        ...(body?.limits && typeof body.limits === "object"
          ? {
              limits: body.limits as Partial<
                import("../capsule/workspace-capsule-manager.js").CapsuleLimits
              >,
            }
          : {}),
        ...(typeof body?.evidenceDestination === "string"
          ? { evidenceDestination: body.evidenceDestination }
          : {}),
        ...(typeof body?.clientCompatibility === "string"
          ? {
              clientCompatibility:
                body.clientCompatibility as import("../capsule/workspace-capsule-manager.js").ClientCompatibilityProfile,
            }
          : {}),
      });
      container.audit.record({
        type: "policy_change",
        summary: `capsule_created:${capsule.id}`,
        detail: {
          actorId: principal.id,
          capsuleId: capsule.id,
          principalId: capsule.principalId,
          profile: capsule.profile,
          workspaceId: capsule.workspaceId,
        },
      });
      return sendJson(res, 201, { capsule });
    } catch (error) {
      return sendJson(res, 400, {
        error: "invalid_capsule",
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }

  const capsuleMatch = /^\/capsules\/([^/]+)\/revoke$/.exec(path);
  if (method === "POST" && capsuleMatch) {
    const id = decodeURIComponent(capsuleMatch[1]!);
    const capsule = container.capsules.revoke(id, principal.id);
    if (!capsule) return sendJson(res, 404, { error: "capsule_not_found", id });
    container.audit.record({
      type: "policy_change",
      summary: `capsule_revoked:${id}`,
      detail: { actorId: principal.id, capsuleId: id },
    });
    return sendJson(res, 200, { capsule });
  }

  // POST /approvals/:id/approve | /approvals/:id/deny
  const approvalMatch = /^\/approvals\/([^/]+)\/(approve|deny)$/.exec(path);
  if (method === "POST" && approvalMatch) {
    const id = approvalMatch[1]!;
    const action = approvalMatch[2]!;
    const body = await readJsonBody(req);
    let result;
    try {
      if (action === "approve") {
        const scope = body?.scope === "session" ? "session" : "once";
        result = container.policy.approvals.approve(id, scope, principal.id);
      } else {
        result = container.policy.approvals.deny(id, principal.id);
      }
    } catch (error) {
      if (error instanceof ApprovalResolutionError) {
        return sendJson(res, 409, {
          error: error.code,
          message: error.message,
          id,
        });
      }
      throw error;
    }
    if (!result) {
      return sendJson(res, 404, { error: "approval_not_found", id });
    }
    container.audit.record({
      type: "approval_resolved",
      tool: result.tool,
      risk: result.risk,
      summary: `${action} (${result.state})`,
      detail: { approvalId: id, approverId: principal.id },
    });
    return sendJson(res, 200, { approval: result });
  }

  if (method === "GET" && path === "/runtime/settings") {
    return sendJson(res, 200, container.runtimeSettings.describe());
  }

  if (method === "POST" && path === "/runtime/settings") {
    if (container.missionControl.isWriteFreezeActive()) {
      return sendJson(res, 409, {
        error: "runtime_settings_blocked",
        message: "Mission Control write freeze is active.",
      });
    }
    const body = await readJsonBody(req);
    // Only the two supported resource budgets can change at runtime. Refuse
    // unknown keys instead of silently treating privileged sandbox edits as applied.
    if (
      !body ||
      Object.keys(body).sort().join(",") !== "defaultTimeoutMs,maxOutputBytes"
    ) {
      return sendJson(res, 400, {
        error: "invalid_runtime_settings",
        message: "Only defaultTimeoutMs and maxOutputBytes may be updated here.",
      });
    }
    try {
      const settings = container.runtimeSettings.update(
        {
          defaultTimeoutMs: body.defaultTimeoutMs,
          maxOutputBytes: body.maxOutputBytes,
        },
        principal.id,
      );
      container.audit.record({
        type: "dashboard_action",
        summary: "runtime_terminal_limits_updated",
        detail: {
          actorId: principal.id,
          defaultTimeoutMs: settings.terminal.defaultTimeoutMs,
          maxOutputBytes: settings.terminal.maxOutputBytes,
        },
      });
      return sendJson(res, 200, settings);
    } catch (error) {
      return sendJson(res, 400, {
        error: "invalid_runtime_settings",
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }

  if (method === "POST" && path === "/policy/mode") {
    const body = await readJsonBody(req);
    const mode = String(body?.mode ?? "") as PolicyMode;
    if (!["readonly", "safe", "dev", "danger"].includes(mode)) {
      return sendJson(res, 400, { error: "invalid_policy_mode", mode });
    }
    try {
      container.missionControl.setPolicyMode(mode, principal.id);
    } catch (error) {
      return sendJson(res, 409, {
        error: "policy_mode_blocked",
        message: error instanceof Error ? error.message : String(error),
      });
    }
    container.audit.record({
      type: "policy_change",
      summary: `mode=${mode}`,
      detail: { actorId: principal.id, mode },
    });
    return sendJson(res, 200, { mode });
  }

  // --- Wave 8: Self-Healing Doctor (`GET /doctor`, `POST /doctor/heal`) ---
  if (method === "GET" && path === "/doctor") {
    const root = container.projectRoot();
    // Avoid probing our own active ports as "occupied" false failures inside live runtime
    const report = await runDoctor({
      projectRoot: root,
      portProbe: async () => ({ ok: true, evidence: "active in-process listener" }),
    });
    const osRoot = resolve(resolveOsRoot());
    const allowedNorm = container.config.workspace.allowedDirectories.map((d) =>
      process.platform === "win32" ? resolve(d).toLowerCase() : resolve(d),
    );
    const osRootNorm = process.platform === "win32" ? osRoot.toLowerCase() : osRoot;
    const osRootOk = allowedNorm.includes(osRootNorm);
    const summary = {
      pass: report.findings.filter((f) => f.status === "pass").length,
      warn: report.findings.filter((f) => f.status === "warn").length,
      fail: report.findings.filter((f) => f.status === "fail").length,
    };
    return sendJson(res, 200, {
      ...report,
      summary,
      osRootScope: {
        root: osRoot,
        ok: osRootOk,
        allowedDirectories: container.config.workspace.allowedDirectories,
      },
      findings: report.findings.map((f) => ({
        ...f,
        title: f.summary,
        detail: f.evidence,
      })),
    });
  }

  if (method === "POST" && path === "/doctor/heal") {
    if (container.missionControl.isWriteFreezeActive()) {
      return sendJson(res, 409, {
        error: "write_freeze_active",
        message: "Mission Control write freeze is active.",
      });
    }
    const root = container.projectRoot();
    const healResult = await healDoctorIssues({
      projectRoot: root,
      portProbe: async () => ({ ok: true, evidence: "active in-process listener" }),
      onReconcileAllowedDirs: (osRoots) => {
        const current = container.config.workspace.allowedDirectories;
        const seen = new Set(
          current.map((d) => (process.platform === "win32" ? resolve(d).toLowerCase() : resolve(d))),
        );
        for (const r of osRoots) {
          const norm = process.platform === "win32" ? resolve(r).toLowerCase() : resolve(r);
          if (!seen.has(norm)) {
            seen.add(norm);
            current.push(resolve(r));
          }
        }
      },
    });
    container.audit.record({
      type: "dashboard_action",
      summary: `doctor_self_heal (healed=${healResult.healedCount}; principal ${principal.id})`,
      detail: {
        actorId: principal.id,
        healedCount: healResult.healedCount,
        actions: healResult.healed.map((h) => h.id),
      },
    });
    const osRoot = resolve(resolveOsRoot());
    const allowedNorm = container.config.workspace.allowedDirectories.map((d) =>
      process.platform === "win32" ? resolve(d).toLowerCase() : resolve(d),
    );
    const osRootNorm = process.platform === "win32" ? osRoot.toLowerCase() : osRoot;
    const osRootOk = allowedNorm.includes(osRootNorm);
    const summary = {
      pass: healResult.report.findings.filter((f) => f.status === "pass").length,
      warn: healResult.report.findings.filter((f) => f.status === "warn").length,
      fail: healResult.report.findings.filter((f) => f.status === "fail").length,
    };
    return sendJson(res, 200, {
      ok: healResult.ok,
      healedAt: healResult.healedAt,
      healedCount: healResult.healedCount,
      healed: healResult.healed.map((item) => `[${item.id}] ${item.detail}`),
      actions: healResult.healed,
      summary,
      osRootScope: {
        root: osRoot,
        ok: osRootOk,
        allowedDirectories: container.config.workspace.allowedDirectories,
      },
      findings: healResult.report.findings.map((f) => ({
        ...f,
        title: f.summary,
        detail: f.evidence,
      })),
    });
  }

  // --- Wave 8: Semantic Brain Studio (`/brain/memories`) ---
  if (method === "GET" && path === "/brain/memories") {
    const q = (url.searchParams.get("q") ?? "").trim();
    const limit = clampInt(url.searchParams.get("limit"), 30, 1, 50);
    const scope = url.searchParams.get("scope") === "current" ? "current" : "all";
    const result = await runOperatorTool(
      registry,
      container,
      principal,
      "memory_semantic_search",
      q.length > 0
        ? { action: "search", query: q, limit, projectScope: scope }
        : { action: "list", limit, projectScope: scope },
    );
    if (!result.ok) {
      return sendJson(res, 409, result);
    }
    const dataObj =
      result.data && typeof result.data === "object"
        ? (result.data as Record<string, unknown>)
        : {};
    return sendJson(
      res,
      200,
      redactDashboardSensitive({
        ok: true,
        engine: dataObj["engine"] ?? "node:sqlite-fts5",
        memories: Array.isArray(dataObj["results"]) ? dataObj["results"] : [],
      }),
    );
  }

  if (method === "POST" && path === "/brain/memories") {
    if (container.missionControl.isWriteFreezeActive()) {
      return sendJson(res, 409, {
        error: "write_freeze_active",
        message: "Mission Control write freeze is active.",
      });
    }
    const body = await readJsonBody(req);
    const key = typeof body?.key === "string" ? body.key.trim() : "";
    const content = typeof body?.content === "string" ? body.content.trim() : "";
    if (!key || !content) {
      return sendJson(res, 400, {
        error: "invalid_memory",
        message: "Both key and content are required.",
      });
    }
    const tags = Array.isArray(body?.tags)
      ? body.tags.filter((t): t is string => typeof t === "string" && t.trim().length > 0)
      : undefined;
    const result = await runOperatorTool(
      registry,
      container,
      principal,
      "memory_semantic_search",
      {
        action: "remember",
        key,
        content,
        ...(tags && tags.length > 0 ? { tags } : {}),
      },
    );
    return sendJson(res, result.ok ? 200 : 409, redactDashboardSensitive(result));
  }

  const brainDeleteMatch = /^\/brain\/memories\/(.+)$/.exec(path);
  if (method === "DELETE" && (brainDeleteMatch || path === "/brain/memories")) {
    if (container.missionControl.isWriteFreezeActive()) {
      return sendJson(res, 409, {
        error: "write_freeze_active",
        message: "Mission Control write freeze is active.",
      });
    }
    const key = brainDeleteMatch?.[1]
      ? decodeURIComponent(brainDeleteMatch[1])
      : (url.searchParams.get("key") ?? "").trim();
    if (!key) {
      return sendJson(res, 400, {
        error: "invalid_memory_key",
        message: "Memory key is required.",
      });
    }
    const result = await runOperatorTool(
      registry,
      container,
      principal,
      "memory_semantic_search",
      { action: "forget", key },
    );
    return sendJson(res, result.ok ? 200 : 409, result);
  }

  // --- Wave 8: Autonomy Reflex Studio (`/autonomy/schedules`) ---
  if (method === "GET" && path === "/autonomy/schedules") {
    const snapshot = getAutonomyDashboardSnapshot(container.projectRoot());
    return sendJson(res, 200, redactDashboardSensitive(snapshot));
  }

  if (method === "POST" && path === "/autonomy/schedules") {
    if (container.missionControl.isWriteFreezeActive()) {
      return sendJson(res, 409, {
        error: "write_freeze_active",
        message: "Mission Control write freeze is active.",
      });
    }
    const body = await readJsonBody(req);
    const rawAction =
      body?.action === "watch_path" || body?.kind === "watch"
        ? "watch_path"
        : "create_timer";
    const name = typeof body?.name === "string" ? body.name.trim() : "";
    if (!name) {
      return sendJson(res, 400, {
        error: "invalid_schedule",
        message: "Schedule name is required.",
      });
    }
    const toolArgs: Record<string, unknown> = {
      action: rawAction,
      name,
      ...(typeof body?.intervalSec === "number" ? { intervalSec: body.intervalSec } : {}),
      ...(typeof body?.maxRuns === "number" ? { maxRuns: body.maxRuns } : {}),
      ...(typeof body?.watchTargetPath === "string" && body.watchTargetPath.trim()
        ? { watchTargetPath: body.watchTargetPath.trim() }
        : {}),
      ...(typeof body?.noteOrCommandHint === "string" && body.noteOrCommandHint.trim()
        ? { noteOrCommandHint: body.noteOrCommandHint.trim() }
        : {}),
      ...(typeof body?.notifyDesktop === "boolean" ? { notifyDesktop: body.notifyDesktop } : {}),
    };
    const result = await runOperatorTool(
      registry,
      container,
      principal,
      "autonomy_schedule",
      toolArgs,
    );
    return sendJson(res, result.ok ? 200 : 409, redactDashboardSensitive(result));
  }

  const autonomyDeleteMatch = /^\/autonomy\/schedules\/([^/]+)$/.exec(path);
  if (method === "DELETE" && (autonomyDeleteMatch || path === "/autonomy/schedules")) {
    if (container.missionControl.isWriteFreezeActive()) {
      return sendJson(res, 409, {
        error: "write_freeze_active",
        message: "Mission Control write freeze is active.",
      });
    }
    const id = autonomyDeleteMatch?.[1]
      ? decodeURIComponent(autonomyDeleteMatch[1])
      : (url.searchParams.get("id") ?? "").trim();
    if (!id) {
      return sendJson(res, 400, {
        error: "invalid_schedule_id",
        message: "Schedule id is required.",
      });
    }
    const cancelled = cancelAutonomyScheduleDirect(container.projectRoot(), id);
    if (!cancelled.ok) {
      return sendJson(res, 404, { error: "schedule_not_found", id });
    }
    container.audit.record({
      type: "dashboard_action",
      summary: `autonomy_schedule_cancelled:${id} (principal ${principal.id})`,
    });
    return sendJson(res, 200, { id, ...cancelled });
  }

  // --- Wave 10: Live Agent Session Switchboard & Emergency Panic Stop ---
  if (method === "GET" && path === "/mcp-sessions") {
    const totalToolCount = registry.listAll().length;
    return sendJson(res, 200, {
      ok: true,
      hostStation: {
        activeRoot: container.projectRoot(),
        totalTools: totalToolCount,
        writeFreeze: container.missionControl.isWriteFreezeActive(),
        policyMode: container.policy.getMode(),
        httpPort: container.config.server.http.port,
      },
      telemetry: getActiveHttpMcpSnapshot(),
    });
  }

  if (method === "POST" && path === "/mcp-sessions/disconnect") {
    const body = await readJsonBody(req);
    const sessionId =
      typeof body?.sessionId === "string" ? body.sessionId.trim() : "";
    if (!sessionId) {
      return sendJson(res, 400, {
        error: "invalid_session_id",
        message: 'Field "sessionId" is required.',
      });
    }
    const closed = await disconnectHttpMcpSession(
      sessionId,
      "operator_disconnect",
    );
    container.audit.record({
      type: "dashboard_action",
      summary: `mcp_session_disconnected:${sessionId} (closed=${String(closed)}; principal ${principal.id})`,
    });
    return sendJson(res, 200, {
      ok: true,
      sessionId,
      closed,
      telemetry: getActiveHttpMcpSnapshot(),
    });
  }

  if (method === "POST" && path === "/mcp-sessions/panic-stop") {
    const body = await readJsonBody(req);
    const freezeWrites = body?.freezeWrites !== false;

    const disconnectedSessions = await disconnectAllHttpMcpSessions(
      "operator_panic_stop",
    );

    const pendingApprovals = container.policy.approvals.pending();
    let deniedApprovals = 0;
    for (const item of pendingApprovals) {
      try {
        container.policy.approvals.deny(item.id, principal.id);
        deniedApprovals += 1;
      } catch {
        /* ignore already-resolved races */
      }
    }

    let stoppedProcesses = 0;
    for (const proc of container.processes.list()) {
      if (proc.status !== "running") continue;
      const cmdLower = proc.command.toLowerCase();
      if (
        cmdLower.includes("cloudflared") ||
        cmdLower.includes("localhost.run")
      ) {
        continue;
      }
      try {
        container.processes.stop(proc.sessionId);
        stoppedProcesses += 1;
      } catch {
        /* ignore exited process races */
      }
    }

    if (freezeWrites && !container.missionControl.isWriteFreezeActive()) {
      container.missionControl.setWriteFreeze(true, principal.id);
    }

    container.audit.record({
      type: "policy_change",
      summary: `emergency_panic_stop (sessions=${disconnectedSessions}; approvalsDenied=${deniedApprovals}; processesStopped=${stoppedProcesses}; writeFreeze=${String(container.missionControl.isWriteFreezeActive())}; principal ${principal.id})`,
    });

    return sendJson(res, 200, {
      ok: true,
      disconnectedSessions,
      deniedApprovals,
      stoppedProcesses,
      writeFreeze: container.missionControl.isWriteFreezeActive(),
      control: container.missionControl.describe(),
      telemetry: getActiveHttpMcpSnapshot(),
    });
  }

  // --- Wave 10: 1-Click Undo Vault (`GET /undo-vault`, `POST /undo-vault/snapshot`, `POST /undo-vault/restore`) ---
  if (method === "GET" && path === "/undo-vault") {
    const vault = listUndoSnapshots(container.projectRoot());
    return sendJson(res, 200, { ok: true, ...vault });
  }

  if (method === "POST" && path === "/undo-vault/snapshot") {
    const body = await readJsonBody(req);
    const rawPath = typeof body?.path === "string" ? body.path.trim() : "";
    if (!rawPath) {
      return sendJson(res, 400, {
        error: "invalid_undo_path",
        message: 'Field "path" is required.',
      });
    }
    try {
      const root = container.projectRoot();
      const safeAbs = container.policy.path.resolveSafe(rawPath, root);
      const entry = captureUndoSnapshot({
        projectRoot: root,
        targetAbsPath: safeAbs,
        kind: "overwrite",
        tool: "manual_operator_snapshot",
        actorId: principal.id,
      });
      if (!entry) {
        return sendJson(res, 404, {
          error: "snapshot_skipped",
          message: "Target file does not exist, exceeds 16 MB, or is excluded.",
        });
      }
      container.audit.record({
        type: "dashboard_action",
        summary: `undo_vault_manual_snapshot:${entry.id} (${entry.relativePath}; principal ${principal.id})`,
      });
      return sendJson(res, 200, {
        ok: true,
        entry,
        vault: listUndoSnapshots(root),
      });
    } catch (err) {
      return sendJson(res, 400, {
        error: "snapshot_failed",
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }

  if (method === "POST" && path === "/undo-vault/restore") {
    if (container.missionControl.isWriteFreezeActive()) {
      return sendJson(res, 409, {
        error: "write_freeze_active",
        message: "Mission Control write freeze is active.",
      });
    }
    const body = await readJsonBody(req);
    const snapshotId =
      typeof body?.id === "string" && body.id.trim()
        ? body.id.trim()
        : typeof body?.snapshotId === "string" && body.snapshotId.trim()
          ? body.snapshotId.trim()
          : "";
    if (!snapshotId) {
      return sendJson(res, 400, {
        error: "invalid_snapshot_id",
        message: 'Field "id" is required.',
      });
    }
    try {
      const root = container.projectRoot();
      const restored = restoreUndoSnapshot({
        projectRoot: root,
        snapshotId,
        pathPolicy: container.policy.path,
      });
      container.audit.record({
        type: "dashboard_action",
        summary: `undo_vault_restored:${snapshotId} (${restored.action} -> ${restored.entry.relativePath}; principal ${principal.id})`,
      });
      return sendJson(res, 200, {
        ...restored,
        vault: listUndoSnapshots(root),
      });
    } catch (err) {
      return sendJson(res, 400, {
        error: "restore_failed",
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }

  // --- Wave 10: Studio Pipeline Recipes (`GET /pipelines/recipes`, `POST /pipelines/run`) ---
  if (method === "GET" && path === "/pipelines/recipes") {
    const root = container.projectRoot();
    return sendJson(res, 200, {
      ok: true,
      recipes: STUDIO_PIPELINE_RECIPES,
      recentRuns: listStudioPipelineRuns(root),
      undoSummary: listUndoSnapshots(root),
    });
  }

  if (method === "POST" && path === "/pipelines/run") {
    if (container.missionControl.isWriteFreezeActive()) {
      return sendJson(res, 409, {
        error: "write_freeze_active",
        message: "Mission Control write freeze is active.",
      });
    }
    const body = await readJsonBody(req);
    const rawRecipeId =
      typeof body?.recipeId === "string" ? body.recipeId.trim() : "";
    const validIds = new Set<string>(STUDIO_PIPELINE_RECIPES.map((r) => r.id));
    if (!validIds.has(rawRecipeId)) {
      return sendJson(res, 400, {
        error: "invalid_recipe_id",
        message: `Unknown recipeId: ${rawRecipeId || "(empty)"}`,
      });
    }
    try {
      const run = await runStudioPipelineRecipe({
        container,
        registry,
        principal,
        recipeId: rawRecipeId as StudioRecipeId,
        ...(typeof body?.inputPath === "string"
          ? { inputPath: body.inputPath }
          : {}),
        ...(typeof body?.outputDir === "string"
          ? { outputDir: body.outputDir }
          : {}),
        ...(typeof body?.useDemoInput === "boolean"
          ? { useDemoInput: body.useDemoInput }
          : {}),
      });
      container.audit.record({
        type: "dashboard_action",
        summary: `studio_pipeline_executed:${run.recipeId} (runId=${run.runId}; ok=${String(run.ok)}; files=${run.generatedFiles.length}; principal ${principal.id})`,
      });
      return sendJson(res, 200, redactDashboardSensitive({
        ok: run.ok,
        run,
        recentRuns: listStudioPipelineRuns(container.projectRoot()),
      }));
    } catch (err) {
      return sendJson(res, 400, {
        error: "pipeline_execution_failed",
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }

  sendJson(res, 404, { error: "not_found", path });
}

async function readFormOrJsonBody(
  req: IncomingMessage,
): Promise<Record<string, unknown>> {
  return new Promise((resolveBody) => {
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk;
      if (raw.length > 64_000) req.destroy();
    });
    req.on("end", () => {
      const trimmed = raw.trim();
      if (!trimmed) return resolveBody({});
      const contentType = String(req.headers["content-type"] ?? "").toLowerCase();
      if (contentType.includes("application/x-www-form-urlencoded")) {
        const params = new URLSearchParams(trimmed);
        const out: Record<string, string> = {};
        for (const [k, v] of params.entries()) out[k] = v;
        return resolveBody(out);
      }
      try {
        const parsed = JSON.parse(trimmed) as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          return resolveBody(parsed as Record<string, unknown>);
        }
      } catch {
        const params = new URLSearchParams(trimmed);
        const out: Record<string, string> = {};
        for (const [k, v] of params.entries()) out[k] = v;
        return resolveBody(out);
      }
      return resolveBody({});
    });
    req.on("error", () => resolveBody({}));
  });
}

function renderQuickApprovalHtml(params: {
  title: string;
  statusBanner?: { tone: "ok" | "warn" | "danger"; text: string };
  approval?: ApprovalRequest;
  postActionPath?: string;
}): string {
  const { title, statusBanner, approval, postActionPath } = params;
  const safeArgs = approval
    ? escapeHtml(JSON.stringify(redactDashboardSensitive(approval.args ?? {}), null, 2))
    : "";
  const minsRemaining = approval
    ? Math.max(0, Math.ceil((approval.expiresAt - Date.now()) / 60_000))
    : 0;
  const bannerColor =
    statusBanner?.tone === "ok"
      ? "border-color:#1f7a53;background:#0e261d;color:#3be29a;"
      : statusBanner?.tone === "danger"
        ? "border-color:#7f2730;background:#281115;color:#f87171;"
        : "border-color:#785719;background:#261d0c;color:#fbbf24;";

  return `<!doctype html>
<html lang="vi">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(title)} — FolderForge Quick Approval</title>
  <style>
    :root { color-scheme: dark; font-family: Inter, system-ui, -apple-system, sans-serif; }
    body { margin: 0; min-height: 100vh; background: #0a0d12; color: #e7ecf3; display: grid; place-items: center; padding: 14px; box-sizing: border-box; overflow-x: hidden; }
    main { width: 100%; max-width: 520px; min-width: 0; background: #11161f; border: 1px solid #242d3d; border-top: 2px solid #3be29a; border-radius: 10px; padding: 18px; box-sizing: border-box; box-shadow: 0 18px 42px rgba(0,0,0,0.45); }
    .eyebrow { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 11px; letter-spacing: 0.1em; text-transform: uppercase; color: #3be29a; margin-bottom: 6px; }
    h1 { margin: 0 0 12px; font-size: 18px; line-height: 1.35; overflow-wrap: anywhere; }
    .banner { border: 1px solid; border-radius: 6px; padding: 10px 12px; font-size: 13px; margin-bottom: 14px; overflow-wrap: anywhere; ${bannerColor} }
    .meta { display: grid; gap: 8px; min-width: 0; background: #0c1017; border: 1px solid #1d2533; border-radius: 6px; padding: 12px; font-size: 13px; margin-bottom: 14px; }
    .row { display: flex; justify-content: space-between; align-items: baseline; gap: 8px; flex-wrap: wrap; min-width: 0; }
    .label { color: #8b96a9; font-size: 12px; flex-shrink: 0; }
    code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; background: #161d29; padding: 2px 6px; border-radius: 4px; color: #3be29a; font-size: 12px; overflow-wrap: anywhere; max-width: 100%; }
    pre { margin: 0 0 16px; min-width: 0; max-width: 100%; max-height: 200px; overflow: auto; white-space: pre-wrap; overflow-wrap: anywhere; background: #0c1017; border: 1px solid #1d2533; border-radius: 6px; padding: 12px; font-size: 12px; color: #d6deeb; box-sizing: border-box; }
    form { display: grid; gap: 10px; min-width: 0; }
    button { width: 100%; min-height: 44px; border-radius: 6px; font-weight: 600; font-size: 14px; cursor: pointer; border: 1px solid transparent; padding: 10px 12px; box-sizing: border-box; }
    .btn-approve { background: #3be29a; color: #06130d; }
    .btn-session { background: #162231; border-color: #2c425e; color: #93c5fd; }
    .btn-deny { background: #2a1216; border-color: #6b232c; color: #fca5a5; }
  </style>
</head>
<body>
  <main>
    <div class="eyebrow">FolderForge · Tactical Quick Gate</div>
    <h1>${escapeHtml(title)}</h1>
    ${statusBanner ? `<div class="banner" role="status">${escapeHtml(statusBanner.text)}</div>` : ""}
    ${
      approval
        ? `<div class="meta">
      <div class="row"><span class="label">Request ID</span><code>${escapeHtml(approval.id)}</code></div>
      <div class="row"><span class="label">Tool</span><code>${escapeHtml(approval.tool)}</code></div>
      <div class="row"><span class="label">Risk / State</span><code>${escapeHtml(approval.risk)} · ${escapeHtml(approval.state)}</code></div>
      <div class="row"><span class="label">Requester</span><code>${escapeHtml(approval.requesterId)}</code></div>
      <div class="row"><span class="label">TTL Remaining</span><code>${minsRemaining} min</code></div>
      ${approval.reason ? `<div><span class="label">Reason:</span> ${escapeHtml(approval.reason)}</div>` : ""}
    </div>
    <div class="label" style="margin-bottom:6px;">Sanitized Arguments (JSON):</div>
    <pre>${safeArgs}</pre>`
        : ""
    }
    ${
      approval && approval.state === "pending" && postActionPath
        ? `<form method="POST" action="${escapeHtml(postActionPath)}">
      <button type="submit" name="decision" value="approve_once" class="btn-approve">✓ Chấp thuận 1 lần (Approve Once)</button>
      <button type="submit" name="decision" value="approve_session" class="btn-session">⚡ Cho phép cả phiên (Allow Session)</button>
      <button type="submit" name="decision" value="deny" class="btn-deny">✕ Từ chối (Deny)</button>
    </form>`
        : ""
    }
  </main>
</body>
</html>`;
}

const QUICK_APPROVAL_HTML_HEADERS = {
  "content-type": "text/html; charset=utf-8",
  "cache-control": "no-store",
  "referrer-policy": "no-referrer",
  "x-frame-options": "DENY",
  "content-security-policy":
    "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'",
} as const;

function isCrossSiteQuickApprovalPost(req: IncomingMessage): boolean {
  const secFetchSite = String(req.headers["sec-fetch-site"] ?? "").trim().toLowerCase();
  if (secFetchSite === "cross-site") return true;
  const origin = req.headers.origin;
  if (typeof origin === "string" && origin.trim().length > 0) {
    const host = String(req.headers.host ?? "").trim().toLowerCase();
    try {
      const parsedOrigin = new URL(origin);
      if (!host || parsedOrigin.host.toLowerCase() !== host) return true;
    } catch {
      return true;
    }
  }
  return false;
}

async function handleQuickApprovalRoute(
  req: IncomingMessage,
  res: ServerResponse,
  container: Container,
  rawToken: string,
  secret: Buffer,
): Promise<void> {
  const wantsJson = String(req.headers.accept ?? "").includes("application/json");
  if (req.method === "POST" && isCrossSiteQuickApprovalPost(req)) {
    if (wantsJson) {
      sendJson(res, 403, {
        ok: false,
        error: "cross_site_forbidden",
        message: "Cross-site quick-approval POST requests are forbidden.",
      });
      return;
    }
    res.writeHead(403, QUICK_APPROVAL_HTML_HEADERS);
    res.end(
      renderQuickApprovalHtml({
        title: "Từ chối yêu cầu chéo miền (CSRF Guard)",
        statusBanner: {
          tone: "danger",
          text: "Yêu cầu phê duyệt từ trang web bên ngoài đã bị chặn để bảo vệ an toàn.",
        },
      }),
    );
    return;
  }

  const verified = verifyQuickApprovalToken(rawToken, container, secret);
  if (!verified.ok) {
    if (wantsJson) {
      sendJson(res, verified.status, { ok: false, error: "quick_approval_invalid", message: verified.message });
      return;
    }
    res.writeHead(verified.status, QUICK_APPROVAL_HTML_HEADERS);
    res.end(
      renderQuickApprovalHtml({
        title: "Liên kết phê duyệt không hợp lệ hoặc đã hết hạn",
        statusBanner: { tone: "danger", text: verified.message },
      }),
    );
    return;
  }

  const { approval } = verified;
  const actionPath = `/approvals/quick/${encodeURIComponent(rawToken)}`;

  if (req.method === "GET") {
    // Strictly side-effect free (CSRF-safe against link previewers / prefetchers)
    if (wantsJson) {
      sendJson(
        res,
        200,
        redactDashboardSensitive({
          ok: true,
          approval: { ...approval, status: approval.state },
        }),
      );
      return;
    }
    const alreadyResolved = approval.state !== "pending";
    res.writeHead(200, QUICK_APPROVAL_HTML_HEADERS);
    res.end(
      renderQuickApprovalHtml({
        title: alreadyResolved
          ? `Yêu cầu đã được xử lý (${approval.state})`
          : "Xác nhận thao tác AI rủi ro cao",
        ...(alreadyResolved
          ? {
              statusBanner: {
                tone: approval.state === "approved" ? "ok" : "warn",
                text: `Trạng thái hiện tại: ${approval.state.toUpperCase()}`,
              },
            }
          : {}),
        approval,
        postActionPath: actionPath,
      }),
    );
    return;
  }

  // POST decision
  if (container.missionControl.isWriteFreezeActive()) {
    if (wantsJson) {
      sendJson(res, 409, { ok: false, error: "write_freeze_active", message: "Write freeze is active." });
      return;
    }
    res.writeHead(409, QUICK_APPROVAL_HTML_HEADERS);
    res.end(
      renderQuickApprovalHtml({
        title: "Đang khóa ghi (Write Freeze)",
        statusBanner: { tone: "danger", text: "Mission Control write freeze is active." },
        approval,
      }),
    );
    return;
  }

  if (approval.state !== "pending") {
    if (wantsJson) {
      sendJson(res, 409, {
        ok: false,
        error: "already_resolved",
        state: approval.state,
        message: `Approval ${approval.id} was already ${approval.state}.`,
      });
      return;
    }
    res.writeHead(409, QUICK_APPROVAL_HTML_HEADERS);
    res.end(
      renderQuickApprovalHtml({
        title: "Yêu cầu đã được giải quyết trước đó",
        statusBanner: {
          tone: "warn",
          text: `Liên kết dùng 1 lần này đã hoàn tất (${approval.state}).`,
        },
        approval,
      }),
    );
    return;
  }

  const body = await readFormOrJsonBody(req);
  const rawDecision = String(body.decision ?? "").trim();
  const decision =
    rawDecision === "approve"
      ? body.scope === "session"
        ? "approve_session"
        : "approve_once"
      : rawDecision;
  if (decision !== "approve_once" && decision !== "approve_session" && decision !== "deny") {
    if (wantsJson) {
      sendJson(res, 400, {
        ok: false,
        error: "invalid_decision",
        message: "Expected decision in approve_once | approve_session | deny.",
      });
      return;
    }
    res.writeHead(400, QUICK_APPROVAL_HTML_HEADERS);
    res.end(
      renderQuickApprovalHtml({
        title: "Lựa chọn không hợp lệ",
        statusBanner: { tone: "danger", text: "Vui lòng chọn Chấp thuận hoặc Từ chối." },
        approval,
        postActionPath: actionPath,
      }),
    );
    return;
  }

  const approverId = "operator:quick-hmac";
  const updated =
    decision === "deny"
      ? container.policy.approvals.deny(approval.id, approverId)
      : container.policy.approvals.approve(
          approval.id,
          decision === "approve_session" ? "session" : "once",
          approverId,
        );

  if (!updated) {
    sendJson(res, 404, { ok: false, error: "approval_not_found" });
    return;
  }

  container.audit.record({
    type: "approval_resolved",
    tool: updated.tool,
    risk: updated.risk,
    summary: `quick_${decision} (${updated.state})`,
    detail: { approvalId: updated.id, approverId, scope: updated.scope },
  });

  if (wantsJson) {
    sendJson(res, 200, redactDashboardSensitive({ ok: true, approval: { ...updated, status: updated.state } }));
    return;
  }

  res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
  res.end(
    renderQuickApprovalHtml({
      title: updated.state === "approved" ? "Đã phê duyệt thành công!" : "Đã từ chối yêu cầu",
      statusBanner: {
        tone: updated.state === "approved" ? "ok" : "danger",
        text:
          updated.state === "approved"
            ? updated.scope === "session"
              ? "Đã cấp quyền cho cả phiên làm việc hiện tại. Bạn có thể quay lại cửa sổ chat AI."
              : "Đã cấp quyền thực thi 1 lần. Bạn có thể quay lại cửa sổ chat AI."
            : "Đã từ chối thực thi lệnh này.",
      },
      approval: updated,
    }),
  );
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(body, null, 2));
}

async function readJsonBody(
  req: IncomingMessage,
): Promise<Record<string, unknown> | null> {
  return new Promise((resolveBody) => {
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk;
      if (raw.length > 1_000_000) req.destroy();
    });
    req.on("end", () => {
      if (!raw.trim()) return resolveBody(null);
      try {
        resolveBody(JSON.parse(raw) as Record<string, unknown>);
      } catch {
        resolveBody(null);
      }
    });
    req.on("error", () => resolveBody(null));
  });
}

function clampInt(
  value: string | null,
  fallback: number,
  min: number,
  max: number,
): number {
  const n = value ? Number(value) : NaN;
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(n)));
}
