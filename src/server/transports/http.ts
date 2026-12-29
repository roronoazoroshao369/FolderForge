import { createServer, type Server as HttpServer, type IncomingMessage, type ServerResponse, type OutgoingHttpHeaders, type OutgoingHttpHeader } from 'node:http';
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { DEFAULT_MAX_REQUEST_BODY_SIZE, requestBodyTooLargeMessage } from '@modelcontextprotocol/sdk/server/requestBody.js';
import { isJsonContentType } from '@modelcontextprotocol/sdk/shared/mediaType.js';
import { Server as ModernSdkServer, createMcpHandler } from '@modelcontextprotocol/server';
import { classifyMcpEra, modernMetadata } from '../protocol/era-router.js';
import { validateModernHttpEnvelope } from '../protocol/http-headers.js';
import type { ProtocolMode } from '../protocol/request-context.js';
import type { Server } from '@modelcontextprotocol/sdk/server/index.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { logger } from '../../core/logger.js';
import {
  registerHttpMcpTelemetryProvider,
  resolveMaxMcpBodyBytes,
} from '../../core/mcp-telemetry.js';
import type { HttpAuthMode, OAuthHttpAuthConfig, ToolPrincipal } from '../../core/types.js';
import { agentPrincipalFromCredential, projectPrincipalId, scopedSessionId } from '../../core/principal.js';
import { canonicalExistingPath } from '../../core/path-identity.js';
import type { ManagedAuthorizedRunContext } from '../../workspace/workspace-context.js';
import {
  buildBearerChallenge,
  createOAuthRuntime,
  type OAuthRuntime,
} from '../auth/oauth.js';
import { createBuiltinOAuthGateway } from '../auth/builtin-oauth.js';
import { withOAuthRequestExpiry } from '../auth/request-lifetime.js';

export interface HttpGatewayGuard {
  /** Static header injected only by a trusted local gateway/tunnel process. */
  header: string;
  /** Per-run secret value. Never log or persist this value. */
  token: string;
}

/** Server-private managed launch authorization. Never accepts caller-supplied
 * credential digests or Fleet/session identities. The guard captures only a
 * verified digest and a server-generated principal/session. */
export type ManagedHttpAuthorityGuard = () => Promise<ManagedAuthorizedRunContext>;
interface ManagedAuthorityScope {
  guard: ManagedHttpAuthorityGuard;
  close: () => void;
}

export interface HttpTransportOptions {
  host: string;
  port: number;
  /** Path that carries the MCP JSON-RPC stream. Defaults to `/mcp`. */
  path?: string;
  protocolMode?: ProtocolMode;
  modernServerFactory?: (
    principal: ToolPrincipal,
    guard?: ManagedHttpAuthorityGuard,
    options?: { surfaceProfile?: 'gemini' },
  ) => ModernSdkServer;
  /** Production listeners pin token/OAuth authority to their configured
   * project, not the process-wide mutable workspace selector.
   * Omit only for standalone MCP fixtures without a FolderForge workspace. */
  workspaceBinding?: { root: string; currentRoot: () => string };
  /** For managed static-credential children only, resolve the live owner grant
   * through the private parent broker. Called after actual HTTP authentication. */
  managedAuthority?: (principal: ToolPrincipal, verifiedCredentialSha256: string) => Promise<ManagedAuthorizedRunContext>;
  /** Explicit auth mode. Omit to preserve legacy inference. */
  authMode?: HttpAuthMode;
  /** OAuth resource-server configuration when `authMode=oauth`. */
  oauth?: OAuthHttpAuthConfig;
  /**
   * Bearer token required on the MCP endpoint. Enforced for all binds when set.
   * Required (by the caller) for non-loopback binds in token/legacy mode.
   */
  token?: string;
  /**
   * Additional accepted credentials. A client may present any of these as
   * `Authorization: Bearer <key>` or as the `X-API-Key` header. The primary
   * `token` is always accepted too. Never accepted in OAuth mode.
   */
  apiKeys?: string[];
  /** Force static-token auth in legacy mode, including on loopback. */
  requireAuth?: boolean;
  /** Allow an unauthenticated loopback bind even when a tunnel client is running. */
  allowUnauthenticatedTunnel?: boolean;
  /** Injectable tunnel probe. Defaults to scanning host processes. */
  detectTunnelExposure?: () => TunnelExposure;
  /** Optional transport-level guard enforced before token/OAuth authentication. */
  gatewayGuard?: HttpGatewayGuard;
  /** Allowed CORS origins. ['*'] allows any; empty/undefined disables CORS. */
  corsOrigins?: string[];
  /** Idle session lifetime in ms before the transport session is expired. */
  sessionTtlMs?: number;
  /** Periodic SSE `: keepalive` interval in ms to prevent Cloudflare 100s stream drops (default 20000; 0 disables). */
  sseKeepaliveMs?: number;
  /** Automatically recover stateless/read-only calls when a Web AI connector presents an expired Mcp-Session-Id (default true). */
  recoverWebAiSessions?: boolean;
  /** Optional predicate deciding whether a `tools/call` on a stale Web AI session is read-only/safe to execute statelessly. */
  canAutoRecoverToolCall?: (name: string, args: Record<string, unknown>) => boolean;
}

import { detectTunnelExposure, type TunnelExposure } from '../tunnel-exposure.js';

/** True when the bind host is loopback-only and therefore safe without a token. */
export function isLoopbackHost(host: string): boolean {
  return host === '127.0.0.1' || host === '::1' || host === 'localhost';
}

/** Constant-time string comparison that tolerates length differences. */
export function timingSafeEqualStr(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ab.length !== bb.length) {
    timingSafeEqual(ab, ab);
    return false;
  }
  return timingSafeEqual(ab, bb);
}

/** Extract a bearer token from the Authorization header. */
export function extractBearer(req: Pick<IncomingMessage, 'headers'>): string | undefined {
  const header = req.headers.authorization;
  if (typeof header === 'string' && /^Bearer\s+/i.test(header)) {
    const value = header.replace(/^Bearer\s+/i, '').trim();
    return value || undefined;
  }
  return undefined;
}

/** Extract a credential from the `X-API-Key` header. */
export function extractApiKey(req: Pick<IncomingMessage, 'headers'>): string | undefined {
  const header = req.headers['x-api-key'];
  const raw = Array.isArray(header) ? header[0] : header;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (trimmed.length > 0) return trimmed;
  }
  return undefined;
}

/** Extract a single non-empty header value by normalized field name. */
export function extractHeaderValue(
  req: Pick<IncomingMessage, 'headers'>,
  name: string
): string | undefined {
  const header = req.headers[name.toLowerCase()];
  const raw = Array.isArray(header) ? header[0] : header;
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * True when `provided` matches any accepted credential, compared in constant
 * time. Always walks the whole list so timing does not leak which credential
 * matched.
 */
export function matchesAnyCredential(
  provided: string | undefined,
  accepted: string[]
): boolean {
  if (!provided || accepted.length === 0) return false;
  let ok = false;
  for (const candidate of accepted) {
    if (timingSafeEqualStr(provided, candidate)) ok = true;
  }
  return ok;
}

/** Resolve the CORS origin header value for a request, or null to omit it. */
export function resolveCorsOrigin(
  requestOrigin: string | undefined,
  allowed: string[] | undefined
): string | null {
  if (!allowed || allowed.length === 0) return null;
  if (allowed.includes('*')) return requestOrigin ?? '*';
  if (requestOrigin && allowed.includes(requestOrigin)) return requestOrigin;
  return null;
}

/**
 * Origin/Host validation for the opt-in modern MCP route.
 * A matching, attacker-controlled Origin + Host is not sufficient:
 * the Host must resolve to the configured bind identity, or the
 * administrator must have explicitly allowlisted the origin.
 */
export function isAllowedMcpOrigin(
  originHeader: string | undefined,
  hostHeader: string | undefined,
  bindHost: string,
  allowedOrigins: string[] = [],
): boolean {
  if (!originHeader) return true;
  try {
    const origin = new URL(originHeader);
    if (!['http:', 'https:'].includes(origin.protocol)) return false;
    if (allowedOrigins.includes(origin.origin)) return true;
    if (!hostHeader || origin.host !== hostHeader) return false;
    const host = new URL('http://' + hostHeader).hostname.replace(/^\[|\]$/g, '');
    return host === bindHost || (isLoopbackHost(bindHost) && host === 'localhost');
  } catch {
    return false;
  }
}

const DEFAULT_SESSION_TTL_MS = 30 * 60_000;

interface HttpMcpSession {
  id: string;
  authorizationContext: string;
  authMode: string;
  surfaceProfile?: 'gemini' | undefined;
  server: Server;
  transport: StreamableHTTPServerTransport;
  connectedAt: number;
  lastUsedAt: number;
  activeRequests: number;
  totalRequests: number;
  clientName?: string | undefined;
  clientVersion?: string | undefined;
  verifiedCredentialSha256?: string;
  managedAuthority?: ManagedAuthorityScope;
}

function sanitizeClientLabel(raw: unknown, maxLen = 96): string | undefined {
  if (typeof raw !== 'string') return undefined;
  // Strip only ASCII controls (C0 and DEL) from the client-supplied label.
  const cleaned = raw.replace(/(?=\p{ASCII})\p{Cc}/gu, '').trim();
  return cleaned.length > 0 ? cleaned.slice(0, maxLen) : undefined;
}

function extractInitializeClientInfo(body: unknown): {
  clientName?: string | undefined;
  clientVersion?: string | undefined;
} {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return {};
  const params = (body as { params?: unknown }).params;
  if (!params || typeof params !== 'object' || Array.isArray(params)) return {};
  const info = (params as { clientInfo?: unknown }).clientInfo;
  if (!info || typeof info !== 'object' || Array.isArray(info)) return {};
  const clientName = sanitizeClientLabel((info as { name?: unknown }).name);
  const clientVersion = sanitizeClientLabel((info as { version?: unknown }).version, 48);
  return {
    ...(clientName !== undefined ? { clientName } : {}),
    ...(clientVersion !== undefined ? { clientVersion } : {}),
  };
}

// An operation ID is minted per authorization, not part of durable authority.
// The logical Fleet capsule ID must never be assigned to the ToolPrincipal's
// Workspace Capsule field: they are distinct authorization domains.
function managedAuthorityIdentity(context: ManagedAuthorizedRunContext, principal: ToolPrincipal, root: string): string {
  if (context.authority !== 'managed-launch' || context.executionMode !== 'trusted-host' ||
      context.principalId !== principal.id || context.sessionId !== principal.sessionId ||
      context.canonicalRoot !== root || principal.projectId !== projectPrincipalId(root) ||
      typeof context.workspaceFingerprint !== 'string' || !/^\d+:\d+:\d+$/.test(context.workspaceFingerprint) ||
      ![context.workspaceId, context.grantId, context.leaseId, context.executorSessionId,
        context.toolsPreset, context.policyMode, context.operationId].every(value => typeof value === 'string' && value.length > 0) ||
      !Number.isSafeInteger(context.grantRevision) || context.grantRevision < 0 ||
      !Number.isSafeInteger(context.executorPid) || context.executorPid <= 0 ||
      !context.effectiveLimits || typeof context.effectiveLimits !== 'object' || Array.isArray(context.effectiveLimits) ||
      Object.keys(context.effectiveLimits).length !== 0 ||
      !['token', 'api-key'].includes(context.authMode) ||
      context.capsuleId !== `fleet:${context.workspaceId}:${context.leaseId}`) {
    throw new Error('WORKSPACE_MANAGED_AUTHORITY_REQUIRED_OR_STALE');
  }
  return JSON.stringify([
    context.workspaceId, context.canonicalRoot, context.workspaceFingerprint, context.grantId, context.grantRevision,
    context.leaseId, context.executorSessionId, context.executorPid, context.capsuleId,
    context.authMode, context.toolsPreset, context.policyMode, context.principalId, context.sessionId,
  ]);
}

// Only the known, validated authority fields cross into the business handler.
// A broker reply is an IPC copy; freeze this snapshot before handing it out.
function snapshotManagedAuthority(context: ManagedAuthorizedRunContext): ManagedAuthorizedRunContext {
  return Object.freeze({
    authority: context.authority, executionMode: context.executionMode,
    workspaceId: context.workspaceId, canonicalRoot: context.canonicalRoot,
    workspaceFingerprint: context.workspaceFingerprint, grantId: context.grantId, grantRevision: context.grantRevision,
    leaseId: context.leaseId, executorSessionId: context.executorSessionId, executorPid: context.executorPid,
    capsuleId: context.capsuleId, authMode: context.authMode, toolsPreset: context.toolsPreset, policyMode: context.policyMode,
    principalId: context.principalId, sessionId: context.sessionId, operationId: context.operationId,
    effectiveLimits: Object.freeze({}),
  });
}

/**
 * A legacy SDK server captures the principal at initialization. Require the
 * same verified authorization claims on subsequent requests, not merely the
 * same issuer/subject/client identity. A refreshed JWT with equivalent claims
 * is compatible; changes in rights require a fresh MCP session.
 */
function authorizationContext(principal: ToolPrincipal): string {
  const orderedSet = (values: string[] | undefined) =>
    values === undefined ? undefined : [...new Set(values)].sort();
  const snapshot = {
    id: principal.id,
    role: principal.role,
    roles: orderedSet(principal.roles),
    organizationId: principal.organizationId,
    teamIds: orderedSet(principal.teamIds),
    projectId: principal.projectId,
    sessionId: principal.sessionId,
    authMode: principal.authMode,
    scopes: orderedSet(principal.scopes),
    oauthClientId: principal.oauthClientId,
    capsuleId: principal.capsuleId,
    taskId: principal.taskId,
    resourceMetadataUrl: principal.resourceMetadataUrl,
    readScope: principal.readScope,
    writeScope: principal.writeScope,
  } satisfies Record<keyof ToolPrincipal, unknown>;
  return JSON.stringify(snapshot);
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const maxBodyBytes = resolveMaxMcpBodyBytes();
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buffer.length;
    if (total > maxBodyBytes) {
      throw new Error(`MCP request body exceeds ${maxBodyBytes} bytes`);
    }
    chunks.push(buffer);
  }
  if (total === 0) return undefined;
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
}

// Match the pinned SDK's Hono Node wrapper's rejected-body drain safeguards.
// These bound only the discard of an already rejected HTTP exchange, not
// normal request volume or tool usage. Give an uploading peer a chance to
// finish without resetting its socket before it can observe the response.
const REJECTED_BODY_DRAIN_TIMEOUT_MS = 500;
const REJECTED_BODY_MAX_DRAIN_BYTES = 64 * 1024 * 1024;

function drainRejectedLegacyBody(req: IncomingMessage): void {
  if (req.readableEnded || req.destroyed) return;
  let bytes = 0;
  const cleanup = () => {
    clearTimeout(timer);
    req.off('data', onData);
    req.off('end', cleanup);
    req.off('error', cleanup);
    req.off('close', cleanup);
  };
  const close = () => {
    cleanup();
    if (!req.socket.destroyed) req.socket.destroySoon();
  };
  const onData = (chunk: Buffer) => {
    bytes += chunk.byteLength;
    if (bytes > REJECTED_BODY_MAX_DRAIN_BYTES) close();
  };
  const timer = setTimeout(close, REJECTED_BODY_DRAIN_TIMEOUT_MS);
  timer.unref();
  req.on('data', onData);
  req.on('end', cleanup);
  req.on('error', cleanup);
  req.on('close', cleanup);
  req.resume();
}

/** An unbound legacy session historically let the SDK read its own POST.
 * Preserve that SDK's media checks, wire bound and parse response when we
 * must pre-read for OAuth expiry. Production bound/dual routes still use the
 * existing FolderForge parser and its existing protocol bound. */
async function readLegacyOAuthSessionBody(req: IncomingMessage, res: ServerResponse): Promise<{ body: unknown } | undefined> {
  const reject = (status: number, code: number, message: string): undefined => {
    drainRejectedLegacyBody(req);
    writeJson(res, status, { jsonrpc: '2.0', id: null, error: { code, message } });
    return undefined;
  };
  const accept = req.headers.accept;
  if (!accept?.includes('application/json') || !accept.includes('text/event-stream')) {
    return reject(406, -32000, 'Not Acceptable: Client must accept both application/json and text/event-stream');
  }
  if (!isJsonContentType(req.headersDistinct['content-type']?.join(', '))) {
    return reject(415, -32000, 'Unsupported Media Type: Content-Type must be application/json');
  }
  const tooLarge = () => reject(413, -32000, requestBodyTooLargeMessage(DEFAULT_MAX_REQUEST_BODY_SIZE));
  if (Number(req.headers['content-length']) > DEFAULT_MAX_REQUEST_BODY_SIZE) return tooLarge();
  try {
    // Preserve the SDK's streaming UTF-8 decoding and byte limit, but leave
    // the Node stream intact when returning 413. A Web Stream adaptor can
    // keep it paused after the reader stops on overflow, preventing a drain.
    const decoder = new TextDecoder();
    let bytes = 0;
    let text = '';
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      bytes += buffer.byteLength;
      if (bytes > DEFAULT_MAX_REQUEST_BODY_SIZE) break;
      text += decoder.decode(buffer, { stream: true });
    }
    if (bytes > DEFAULT_MAX_REQUEST_BODY_SIZE) return tooLarge();
    return { body: JSON.parse(text + decoder.decode()) as unknown };
  } catch {
    return reject(400, -32700, 'Parse error: Invalid JSON');
  }
}

function isInitializeRequest(body: unknown): boolean {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return false;
  return (body as { method?: unknown }).method === 'initialize';
}

function sessionHeader(req: IncomingMessage): string | undefined {
  const raw = req.headers['mcp-session-id'];
  const value = Array.isArray(raw) ? raw[0] : raw;
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function writeJson(
  res: ServerResponse,
  status: number,
  body: Record<string, unknown>,
  headers: Record<string, string> = {}
): void {
  res.writeHead(status, {
    'content-type': 'application/json',
    'cache-control': 'no-store',
    ...headers,
  });
  res.end(JSON.stringify(body));
}

function oauthChallenge(
  runtime: OAuthRuntime,
  options: {
    scopes: string[];
    error?: 'invalid_token' | 'insufficient_scope';
    errorDescription?: string;
  }
): string {
  return buildBearerChallenge({
    resourceMetadataUrl: runtime.resourceMetadataUrl,
    scopes: options.scopes,
    ...(options.error ? { error: options.error } : {}),
    ...(options.errorDescription ? { errorDescription: options.errorDescription } : {}),
  });
}

function writeInvalidOAuthToken(res: ServerResponse, runtime: OAuthRuntime): void {
  writeJson(
    res,
    401,
    { error: 'invalid_token', message: 'Access token is invalid or expired' },
    {
      'www-authenticate': oauthChallenge(runtime, {
        scopes: [runtime.config.readScope],
        error: 'invalid_token',
        errorDescription: 'Access token is invalid or expired',
      }),
    }
  );
}

// The check belongs to this HTTP exchange, never the long-lived legacy
// session. A subsequent request may carry a renewed, equivalent JWT.
interface RequestCredentialCheck {
  requireFresh: () => boolean;
  expiresAtMs: number;
}

// Node clamps larger timeout delays to 1ms. Re-arm long JWT lifetimes and
// recheck the wall clock rather than shortening the credential's validity.
const MAX_TIMEOUT_MS = 2_147_483_647;

/** Fence only the successful standalone GET response. The pinned SDK's Node
 * adapter writes SSE chunks via ServerResponse.write and cancels its reader
 * on response close. Destroying this response therefore disconnects just
 * this stream, not the session or a later GET using a renewed JWT. */
function fenceOAuthGetStream(res: ServerResponse, expiresAtMs: number): void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const cleanup = (): void => {
    if (timer !== undefined) clearTimeout(timer);
    res.off('close', cleanup);
    res.off('finish', cleanup);
  };
  const schedule = (): void => {
    if (res.destroyed || res.writableEnded) return;
    timer = setTimeout(() => {
      if (res.destroyed || res.writableEnded) return;
      if (Date.now() >= expiresAtMs) res.destroy();
      else schedule();
    }, Math.max(1, Math.min(MAX_TIMEOUT_MS, expiresAtMs - Date.now())));
    timer.unref();
  };
  res.once('close', cleanup);
  res.once('finish', cleanup);

  // Arm only after the SDK accepts the GET. Its 400/406/409 responses keep
  // their usual semantics, and a rejected competing GET cannot affect the
  // live stream. Even when already expired, schedule asynchronously so the
  // SDK adapter can attach its stream-cancellation listener first.
  const writeHead = res.writeHead.bind(res);
  res.writeHead = (
    status: number,
    statusMessageOrHeaders?: string | OutgoingHttpHeaders | OutgoingHttpHeader[],
    headers?: OutgoingHttpHeaders | OutgoingHttpHeader[],
  ): ServerResponse => {
    const result = typeof statusMessageOrHeaders === 'string'
      ? writeHead(status, statusMessageOrHeaders, headers)
      : writeHead(status, statusMessageOrHeaders);
    if (status === 200) schedule();
    return result;
  };

  // A timer alone is not an egress fence: a notification can reach the
  // adapter before the expiry callback runs (event loop delay / clock jump).
  const write = res.write.bind(res);
  type WriteCallback = (error: Error | null | undefined) => void;
  res.write = (chunk: unknown, encodingOrCallback?: BufferEncoding | WriteCallback, callback?: WriteCallback): boolean => {
    if (res.statusCode === 200 && Date.now() >= expiresAtMs) {
      res.destroy();
      return false;
    }
    return typeof encodingOrCallback === 'string'
      ? write(chunk, encodingOrCallback, callback)
      : write(chunk, encodingOrCallback);
  };
}

const DEFAULT_SSE_KEEPALIVE_MS = 20_000;

/**
 * Emit periodic SSE comment frames (`: keepalive\n\n`) on HTTP 200 `text/event-stream`
 * responses so reverse proxies and Cloudflare Tunnels (100s idle drop) keep long-lived
 * notification streams and heavy tool calls alive indefinitely.
 */
function attachSseKeepalive(res: ServerResponse, intervalMs: number): void {
  if (!Number.isFinite(intervalMs) || intervalMs <= 0) return;
  let timer: ReturnType<typeof setInterval> | undefined;
  const cleanup = (): void => {
    if (timer !== undefined) {
      clearInterval(timer);
      timer = undefined;
    }
    res.off('close', cleanup);
    res.off('finish', cleanup);
  };
  res.once('close', cleanup);
  res.once('finish', cleanup);

  const origWriteHead = res.writeHead.bind(res);
  res.writeHead = (
    status: number,
    statusMessageOrHeaders?: string | OutgoingHttpHeaders | OutgoingHttpHeader[],
    headers?: OutgoingHttpHeaders | OutgoingHttpHeader[],
  ): ServerResponse => {
    const result = typeof statusMessageOrHeaders === 'string'
      ? origWriteHead(status, statusMessageOrHeaders, headers)
      : origWriteHead(status, statusMessageOrHeaders);
    if (status === 200 && timer === undefined) {
      const hdrObj = typeof statusMessageOrHeaders === 'object' && statusMessageOrHeaders !== null && !Array.isArray(statusMessageOrHeaders)
        ? statusMessageOrHeaders
        : typeof headers === 'object' && headers !== null && !Array.isArray(headers)
          ? headers
          : undefined;
      let ct = String(res.getHeader('content-type') ?? '');
      if (!ct && hdrObj) {
        for (const [k, v] of Object.entries(hdrObj)) {
          if (k.toLowerCase() === 'content-type' && v !== undefined) {
            ct = Array.isArray(v) ? v.join(';') : String(v);
            break;
          }
        }
      }
      if (ct.toLowerCase().includes('text/event-stream')) {
        timer = setInterval(() => {
          if (res.destroyed || res.writableEnded) {
            cleanup();
            return;
          }
          try {
            res.write(': keepalive\n\n');
          } catch {
            cleanup();
          }
        }, Math.max(1_000, Math.floor(intervalMs)));
        timer.unref();
      }
    }
    return result;
  };
}

const STATELESS_SAFE_RPC_METHODS = new Set<string>([
  'initialize',
  'notifications/initialized',
  'notifications/cancelled',
  'ping',
  'tools/list',
  'prompts/list',
  'prompts/get',
  'resources/list',
  'resources/templates/list',
  'resources/read',
]);

function isStatelessRecoverableRpcPayload(
  payload: unknown,
  canAutoRecoverToolCall?: (name: string, args: Record<string, unknown>) => boolean,
): boolean {
  const packets = Array.isArray(payload) ? payload : [payload];
  if (packets.length === 0) return false;
  for (const item of packets) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return false;
    const msg = item as Record<string, unknown>;
    const method = typeof msg['method'] === 'string' ? msg['method'] : '';
    if (!method) return false;
    if (STATELESS_SAFE_RPC_METHODS.has(method)) continue;
    if (method === 'tools/call' && canAutoRecoverToolCall) {
      const params =
        msg['params'] && typeof msg['params'] === 'object' && !Array.isArray(msg['params'])
          ? (msg['params'] as Record<string, unknown>)
          : {};
      const toolName = typeof params['name'] === 'string' ? params['name'] : '';
      const toolArgs =
        params['arguments'] && typeof params['arguments'] === 'object' && !Array.isArray(params['arguments'])
          ? (params['arguments'] as Record<string, unknown>)
          : {};
      if (toolName && canAutoRecoverToolCall(toolName, toolArgs)) {
        continue;
      }
    }
    return false;
  }
  return true;
}

/** Bind the MCP server to a hardened Streamable HTTP transport with durable sessions. */
export async function startHttpTransport(
  makeMcpServer: (
    principal: ToolPrincipal,
    guard?: ManagedHttpAuthorityGuard,
    options?: { surfaceProfile?: 'gemini' },
  ) => Server,
  opts: HttpTransportOptions
): Promise<HttpServer> {
  const mcpPath = opts.path ?? '/mcp';
  const geminiMcpPath = mcpPath === '/' ? '/gemini' : `${mcpPath}/gemini`;
  const credentials = [opts.token, ...(opts.apiKeys ?? [])].filter(
    (credential): credential is string => typeof credential === 'string' && credential.length > 0
  );
  const legacyRequiresAuth =
    credentials.length > 0 || Boolean(opts.requireAuth) || !isLoopbackHost(opts.host);
  const authMode: HttpAuthMode =
    opts.authMode ?? (opts.oauth ? 'oauth' : legacyRequiresAuth ? 'token' : 'none');
  const managedAuthority = opts.managedAuthority;
  if (managedAuthority && (authMode !== 'token' || !opts.workspaceBinding)) {
    throw new Error('HTTP managed authority requires static credential auth and a bound workspace');
  }

  if (authMode === 'none' && !isLoopbackHost(opts.host)) {
    throw new Error('HTTP auth mode none is only allowed on a loopback bind');
  }
  if (authMode === 'none') {
    const allowTunnel =
      opts.allowUnauthenticatedTunnel ??
      process.env.FOLDERFORGE_ALLOW_UNAUTHENTICATED_TUNNEL === '1';
    if (!allowTunnel) {
      const exposure = (opts.detectTunnelExposure ?? detectTunnelExposure)();
      const bindPort = opts.port ?? 7331;
      if (exposure.exposedPorts.includes(bindPort) || exposure.unknownExposure) {
        const detail = exposure.exposedPorts.includes(bindPort)
          ? `tunnel client(s) ${exposure.clients.join(', ')} are actively publishing port ${bindPort} on a public hostname`
          : exposure.clients.length === 0
            ? 'host tunnel exposure could not be verified (process scan unavailable)'
            : `tunnel client(s) ${exposure.clients.join(', ')} are running and the ports they publish could not be verified`;
        throw new Error(
          `Refusing to start without authentication: ${detail}. Supply --api-key or --token, or pass --allow-unauthenticated-tunnel to accept the risk.`
        );
      }
      if (exposure.clients.length > 0) {
        process.stderr.write(
          `[folderforge] tunnel client(s) ${exposure.clients.join(', ')} are running but none publish port ${bindPort}; the unauthenticated loopback bind is allowed.\n`
        );
      }
    }
  }
  if (authMode === 'token' && credentials.length === 0) {
    throw new Error(
      'HTTP token auth requires server.http.token or server.http.apiKeys; callers must provide a credential explicitly.'
    );
  }
  if (authMode === 'oauth' && credentials.length > 0) {
    throw new Error('OAuth mode cannot be combined with static token/API-key credentials');
  }
  if (authMode !== 'oauth' && opts.oauth) {
    throw new Error(`OAuth configuration conflicts with HTTP auth mode ${authMode}`);
  }
  if (authMode === 'oauth' && !opts.oauth) {
    throw new Error('OAuth mode requires OAuth resource-server configuration');
  }

  const gatewayGuard = opts.gatewayGuard
    ? {
        header: opts.gatewayGuard.header.trim().toLowerCase(),
        token: opts.gatewayGuard.token,
      }
    : undefined;
  if (gatewayGuard) {
    if (!/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(gatewayGuard.header)) {
      throw new Error('HTTP gateway guard header is invalid');
    }
    if (
      ['authorization', 'cookie', 'host', 'content-length', 'proxy-authorization'].includes(
        gatewayGuard.header
      )
    ) {
      throw new Error(`HTTP gateway guard header is reserved: ${gatewayGuard.header}`);
    }
    if (!gatewayGuard.token) throw new Error('HTTP gateway guard token must not be empty');
  }

  // Bind the project before asynchronous startup or SDK session creation. The
  // authenticated principal is derived from credentials, never request data.
  // Auth-none/stdio retain the local multi-project behavior.
  const workspaceBinding = opts.workspaceBinding;
  const boundRoot = authMode !== 'none' && workspaceBinding
    ? canonicalExistingPath(workspaceBinding.root)
    : undefined;
  const boundProjectId = boundRoot === undefined ? undefined : projectPrincipalId(boundRoot);
  const requireBoundProject = (res: ServerResponse): boolean => {
    if (boundRoot === undefined) return true;
    try {
      if (canonicalExistingPath(workspaceBinding!.currentRoot()) === boundRoot) return true;
    } catch {
      // Missing or unresolvable workspace fails closed, never rebinds.
    }
    writeJson(res, 403, {
      jsonrpc: '2.0',
      id: null,
      error: {
        code: -32000,
        message: 'WORKSPACE_PRINCIPAL_SCOPE_MISMATCH: active workspace does not match this authenticated listener. Restore the bound workspace or restart the listener under authorized configuration.',
      },
    });
    return false;
  };
  const requireRequestAuthority = (res: ServerResponse, credentialCheck?: RequestCredentialCheck): boolean =>
    requireBoundProject(res) && (!credentialCheck || credentialCheck.requireFresh());

  const denyManagedAuthority = (res: ServerResponse): void => writeJson(res, 403, {
    jsonrpc: '2.0', id: null,
    error: { code: -32000, message: 'WORKSPACE_MANAGED_AUTHORITY_REQUIRED_OR_STALE' },
  });

  // Pin the first privately attested tuple and compare on every subsequent
  // guard call. A grant/profile/lease transition requires a new MCP session.
  // This guard can also be used at handler/deferred dispatch boundaries.
  const createManagedGuard = (
    principal: ToolPrincipal, credentialSha256: string | undefined,
  ): ManagedAuthorityScope | undefined => {
    if (!managedAuthority) return undefined;
    const captured = Object.freeze({ ...principal });
    let pinned: string | undefined;
    let active = true;
    const guard: ManagedHttpAuthorityGuard = async () => {
      try {
        if (!active || captured.authMode !== 'token' || captured.role !== 'agent' || !captured.sessionId ||
            credentialSha256 === undefined || !/^[0-9a-f]{64}$/.test(credentialSha256) ||
            captured.id !== `credential:${credentialSha256.slice(0, 24)}` || boundRoot === undefined) {
          throw new Error('Invalid managed request');
        }
        const context = await managedAuthority(captured, credentialSha256);
        const current = managedAuthorityIdentity(context, captured, boundRoot);
        if (!active || canonicalExistingPath(workspaceBinding!.currentRoot()) !== boundRoot ||
            (pinned !== undefined && current !== pinned)) throw new Error('Managed context changed');
        pinned = current;
        return snapshotManagedAuthority(context);
      } catch {
        // Do not expose broker/state/configuration details to the HTTP caller
        // or to a handler which forwards the resulting error to that caller.
        throw new Error('WORKSPACE_MANAGED_AUTHORITY_REQUIRED_OR_STALE');
      }
    };
    return { guard, close: () => { active = false; } };
  };
  const requireManagedAuthority = async (res: ServerResponse, guard: ManagedHttpAuthorityGuard | undefined): Promise<boolean> => {
    if (!managedAuthority) return true;
    try {
      if (!guard) throw new Error('Missing managed guard');
      await guard();
      return true;
    } catch {
      denyManagedAuthority(res);
      return false;
    }
  };

  const oauthRuntime = authMode === 'oauth' ? await createOAuthRuntime(opts.oauth!) : undefined;
  const primaryStaticCredential = authMode === 'token' && credentials.length > 0 ? credentials[0] : undefined;
  const builtinOAuthGateway = primaryStaticCredential !== undefined
    ? createBuiltinOAuthGateway({
        primaryCredential: primaryStaticCredential,
        mcpPath,
      })
    : undefined;
  const instanceId = `http_${randomUUID().replaceAll('-', '').slice(0, 20)}`;
  const startedAt = new Date().toISOString();
  const sessionTtlMs = opts.sessionTtlMs ?? DEFAULT_SESSION_TTL_MS;
  if (!Number.isFinite(sessionTtlMs) || sessionTtlMs <= 0) {
    throw new Error('server.http.sessionTtlMs must be a positive finite number');
  }
  const sessions = new Map<string, HttpMcpSession>();
  let sessionsCreated = 0;
  let requestsServed = 0;
  let statelessInFlight = 0;

  const closeSession = async (id: string, reason: string): Promise<boolean> => {
    const session = sessions.get(id);
    if (!session) return false;
    sessions.delete(id);
    session.managedAuthority?.close();
    await Promise.allSettled([session.transport.close(), session.server.close()]);
    logger.info({ instanceId, sessionId: id, reason }, 'MCP HTTP session closed');
    return true;
  };

  const closeAllSessions = async (reason: string): Promise<number> => {
    const ids = [...sessions.keys()];
    let closed = 0;
    for (const id of ids) {
      if (await closeSession(id, reason)) {
        closed += 1;
      }
    }
    return closed;
  };

  const unregisterTelemetry = registerHttpMcpTelemetryProvider(
    instanceId,
    () => {
      let statefulInFlight = 0;
      const sessionViews = [...sessions.values()].map((s) => {
        statefulInFlight += s.activeRequests;
        return {
          id: s.id,
          instanceId,
          authMode: s.authMode,
          ...(s.clientName !== undefined ? { clientName: s.clientName } : {}),
          ...(s.clientVersion !== undefined ? { clientVersion: s.clientVersion } : {}),
          connectedAt: new Date(s.connectedAt).toISOString(),
          lastUsedAt: new Date(s.lastUsedAt).toISOString(),
          activeRequests: s.activeRequests,
          totalRequests: s.totalRequests,
        };
      });
      return {
        instanceId,
        maxBodyBytes: resolveMaxMcpBodyBytes(),
        activeSessions: sessions.size,
        inFlightRequests: statefulInFlight + statelessInFlight,
        sessionsCreated,
        requestsServed,
        sessions: sessionViews,
      };
    },
    {
      closeSession,
      closeAllSessions,
    },
  );

  const sweeper = setInterval(() => {
    const now = Date.now();
    for (const session of sessions.values()) {
      if (session.activeRequests === 0 && now - session.lastUsedAt >= sessionTtlMs) {
        void closeSession(session.id, 'idle_ttl');
      }
    }
  }, Math.min(Math.max(Math.floor(sessionTtlMs / 4), 25), 30_000));
  sweeper.unref();

  const createStatefulSession = async (
    principal: ToolPrincipal,
    res: ServerResponse,
    credentialSha256?: string,
    credentialCheck?: RequestCredentialCheck,
    clientMeta?: { clientName?: string | undefined; clientVersion?: string | undefined },
    surfaceProfile?: 'gemini',
  ): Promise<HttpMcpSession | undefined> => {
    const id = randomUUID();
    const sessionPrincipal: ToolPrincipal = {
      ...principal,
      sessionId: scopedSessionId(principal.id, id),
    };
    const managedScope = createManagedGuard(sessionPrincipal, credentialSha256);
    if (!await requireManagedAuthority(res, managedScope?.guard) || !requireRequestAuthority(res, credentialCheck)) {
      managedScope?.close();
      return undefined;
    }
    let server: Server;
    try {
      server = makeMcpServer(
        sessionPrincipal,
        managedScope?.guard,
        surfaceProfile ? { surfaceProfile } : undefined,
      );
    } catch (error) {
      managedScope?.close();
      throw error;
    }
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => id,
      onsessionclosed: () => {
        void closeSession(id, 'client_delete');
      },
    });
    const nowMs = Date.now();
    const session: HttpMcpSession = {
      id,
      authorizationContext: authorizationContext(principal),
      authMode: principal.authMode ?? authMode,
      ...(surfaceProfile ? { surfaceProfile } : {}),
      server,
      transport,
      connectedAt: nowMs,
      lastUsedAt: nowMs,
      activeRequests: 0,
      totalRequests: 0,
      ...(clientMeta?.clientName !== undefined ? { clientName: clientMeta.clientName } : {}),
      ...(clientMeta?.clientVersion !== undefined ? { clientVersion: clientMeta.clientVersion } : {}),
      ...(managedScope ? { managedAuthority: managedScope, verifiedCredentialSha256: credentialSha256! } : {}),
    };
    sessions.set(id, session);
    try {
      await server.connect(transport as Transport);
      sessionsCreated += 1;
      return session;
    } catch (error) {
      sessions.delete(id);
      managedScope?.close();
      await Promise.allSettled([transport.close(), server.close()]);
      throw error;
    }
  };

  const handleStateless = async (
    req: IncomingMessage,
    res: ServerResponse,
    principal: ToolPrincipal,
    parsedBody?: unknown,
    credentialSha256?: string,
    credentialCheck?: RequestCredentialCheck,
    surfaceProfile?: 'gemini',
  ): Promise<void> => {
    // Legacy stateless and modern requests have no client-supplied session
    // authority. Mint a unique scoped session for this one HTTP exchange.
    const requestPrincipal = managedAuthority ? { ...principal, sessionId: scopedSessionId(principal.id) } : principal;
    const managedScope = createManagedGuard(requestPrincipal, credentialSha256);
    if (managedScope) res.once('close', managedScope.close);
    statelessInFlight += 1;
    requestsServed += 1;
    try {
      if (!await requireManagedAuthority(res, managedScope?.guard) || !requireRequestAuthority(res, credentialCheck)) return;
      const server = makeMcpServer(
        requestPrincipal,
        managedScope?.guard,
        surfaceProfile ? { surfaceProfile } : undefined,
      );
      const transport = new StreamableHTTPServerTransport({});
      try {
        await server.connect(transport as Transport);
        if (!await requireManagedAuthority(res, managedScope?.guard) || !requireRequestAuthority(res, credentialCheck)) return;
        if (req.method === 'GET' && credentialCheck) {
          // The SDK also permits GET SSE on its temporary stateless transport
          // when no Mcp-Session-Id was supplied. Fence that exchange as well.
          fenceOAuthGetStream(res, credentialCheck.expiresAtMs);
        }
        attachSseKeepalive(res, opts.sseKeepaliveMs ?? DEFAULT_SSE_KEEPALIVE_MS);
        await transport.handleRequest(req, res, parsedBody);
      } finally {
        managedScope?.close();
        await Promise.allSettled([transport.close(), server.close()]);
      }
    } finally {
      statelessInFlight = Math.max(0, statelessInFlight - 1);
      managedScope?.close();
    }
  };

  const handleModernMcp = async (
    req: IncomingMessage,
    res: ServerResponse,
    principal: ToolPrincipal,
    body: unknown,
    credentialSha256?: string,
    credentialCheck?: RequestCredentialCheck,
    surfaceProfile?: 'gemini',
  ): Promise<void> => {
    if (!opts.modernServerFactory) {
      writeJson(res, 500, { error: 'Modern MCP adapter is not configured' });
      return;
    }
    const validation = validateModernHttpEnvelope(body, req.headers);
    if (!validation.ok) {
      writeJson(res, validation.status, {
        jsonrpc: '2.0',
        id: typeof (body as { id?: unknown })?.id === 'number' ? (body as { id: number }).id : null,
        error: { code: validation.code, message: validation.error },
      });
      return;
    }
    const requestPrincipal = managedAuthority ? { ...principal, sessionId: scopedSessionId(principal.id) } : principal;
    const managedScope = createManagedGuard(requestPrincipal, credentialSha256);
    const abort = new AbortController();
    res.on('close', () => {
      managedScope?.close();
      abort.abort();
    });
    try {
      if (!await requireManagedAuthority(res, managedScope?.guard) || !requireRequestAuthority(res, credentialCheck)) return;
      const modernHandler = createMcpHandler(
        () =>
          opts.modernServerFactory!(
            requestPrincipal,
            managedScope?.guard,
            surfaceProfile ? { surfaceProfile } : undefined,
          ),
        { legacy: 'reject' },
      );
      const headers = new Headers();
      for (const [name, value] of Object.entries(req.headers)) {
        if (typeof value === 'string') headers.set(name, value);
      }
      const webReq = new Request('http://folderforge.invalid' + (req.url ?? '/mcp'), {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: abort.signal,
      });
      if (!requireRequestAuthority(res, credentialCheck)) return;
      const webRes = await modernHandler.fetch(webReq, { parsedBody: body });
      res.writeHead(webRes.status, Object.fromEntries(webRes.headers.entries()));
      if (webRes.body) {
        for await (const chunk of webRes.body) {
          if (abort.signal.aborted) break;
          res.write(chunk);
        }
      }
      if (!res.writableEnded) res.end();
    } finally {
      managedScope?.close();
    }
  };

  const handleMcp = async (
    req: IncomingMessage,
    res: ServerResponse,
    verifiedPrincipal: ToolPrincipal,
    credentialSha256?: string,
    credentialCheck?: RequestCredentialCheck,
    surfaceProfile?: 'gemini',
    allowWebAiSessionRecovery = false,
  ): Promise<void> => {
    if (!requireRequestAuthority(res, credentialCheck)) return;
    attachSseKeepalive(res, opts.sseKeepaliveMs ?? DEFAULT_SSE_KEEPALIVE_MS);
    const principal = boundProjectId === undefined
      ? verifiedPrincipal
      : { ...verifiedPrincipal, projectId: boundProjectId };
    const requestedSessionId = sessionHeader(req);
    if (requestedSessionId) {
      const session = sessions.get(requestedSessionId);
      if (!session || session.authorizationContext !== authorizationContext(principal) ||
          session.surfaceProfile !== surfaceProfile ||
          (managedAuthority && session.verifiedCredentialSha256 !== credentialSha256)) {
        if (
          !session &&
          allowWebAiSessionRecovery &&
          opts.recoverWebAiSessions !== false &&
          req.method === 'POST'
        ) {
          let candidateBody: unknown;
          try {
            candidateBody = await readJsonBody(req);
          } catch (error) {
            writeJson(res, 400, {
              jsonrpc: '2.0',
              id: null,
              error: { code: -32700, message: error instanceof SyntaxError ? 'Invalid JSON request body' : String(error) },
            });
            return;
          }
          if (isStatelessRecoverableRpcPayload(candidateBody, opts.canAutoRecoverToolCall)) {
            delete req.headers['mcp-session-id'];
            res.setHeader('x-folderforge-session-recovered', 'stateless-read');
            await handleStateless(req, res, principal, candidateBody, credentialSha256, credentialCheck, surfaceProfile);
            return;
          }
        }
        writeJson(res, 404, {
          jsonrpc: '2.0',
          id: null,
          error: { code: -32001, message: 'MCP session not found or no longer valid' },
        });
        return;
      }

      // A legacy session MUST NOT bypass the 2026-era mutation guard by
      // carrying a valid Mcp-Session-Id. Resolve the era before dispatching
      // anything to the legacy SDK, including claims hidden in body _meta.
      let legacySessionBody: unknown;
      const rejectMixedEra = (): void => writeJson(res, 400, {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32602, message: 'Modern protocol claims are forbidden in a legacy MCP session' },
      });
      if (opts.protocolMode === 'dual') {
        const version = req.headers['mcp-protocol-version'];
        const legacyVersion = version === undefined ||
          (typeof version === 'string' &&
            ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05', '2024-10-07'].includes(version));
        const hasModernHeaders = !legacyVersion ||
          req.headers['mcp-method'] !== undefined ||
          req.headers['mcp-name'] !== undefined ||
          Object.keys(req.headers).some(name => name.startsWith('mcp-param-'));
        if (hasModernHeaders) {
          rejectMixedEra();
          return;
        }
      }

      // The SDK would otherwise asynchronously consume a legacy POST body
      // after our authority check. Inspect it before the final request-bound
      // root/credential check, as the dual-era route already does.
      if (req.method === 'POST' && (opts.protocolMode === 'dual' || boundProjectId !== undefined)) {
        try {
          legacySessionBody = await readJsonBody(req);
        } catch (error) {
          writeJson(res, 400, {
            jsonrpc: '2.0',
            id: null,
            error: { code: -32700, message: error instanceof SyntaxError ? 'Invalid JSON request body' : String(error) },
          });
          return;
        }
        if (opts.protocolMode === 'dual') {
          const messages = Array.isArray(legacySessionBody) ? legacySessionBody : [legacySessionBody];
          const claimsModern = messages.some(message => {
            if (!message || typeof message !== 'object' || Array.isArray(message)) return false;
            const packet = message as Record<string, unknown>;
            const meta = modernMetadata(packet.params);
            return packet.method === 'server/discover' ||
              (meta !== null && Object.keys(meta).some(key => key.startsWith('io.modelcontextprotocol/')));
          });
          if (claimsModern) {
            rejectMixedEra();
            return;
          }
        }
      } else if (req.method === 'POST' && credentialCheck) {
        const parsed = await readLegacyOAuthSessionBody(req, res);
        if (!parsed) return;
        legacySessionBody = parsed.body;
      } else if (
        req.method === 'POST' &&
        (Number(req.headers['content-length'] ?? 0) > DEFAULT_MAX_REQUEST_BODY_SIZE ||
          process.env.FOLDERFORGE_MAX_MCP_BODY_BYTES !== undefined)
      ) {
        try {
          legacySessionBody = await readJsonBody(req);
        } catch (error) {
          writeJson(res, 400, {
            jsonrpc: '2.0',
            id: null,
            error: {
              code: -32700,
              message: error instanceof SyntaxError ? 'Invalid JSON request body' : String(error),
            },
          });
          return;
        }
      }
      if (!await requireManagedAuthority(res, session.managedAuthority?.guard) || !requireRequestAuthority(res, credentialCheck)) return;
      // A close or idle sweeper could remove the session during the broker
      // await. Never dispatch a removed session even if its grant is live.
      if (sessions.get(session.id) !== session) {
        writeJson(res, 404, { jsonrpc: '2.0', id: null, error: { code: -32001, message: 'MCP session not found or no longer valid' } });
        return;
      }

      if (req.method === 'GET' && credentialCheck) {
        fenceOAuthGetStream(res, credentialCheck.expiresAtMs);
      }
      session.activeRequests += 1;
      session.totalRequests += 1;
      requestsServed += 1;
      try {
        await session.transport.handleRequest(req, res, legacySessionBody);
      } finally {
        session.activeRequests = Math.max(0, session.activeRequests - 1);
        session.lastUsedAt = Date.now();
      }
      return;
    }

    if (req.method !== 'POST') {
      await handleStateless(req, res, principal, undefined, credentialSha256, credentialCheck, surfaceProfile);
      return;
    }

    let parsedBody: unknown;
    try {
      parsedBody = await readJsonBody(req);
    } catch (error) {
      writeJson(res, 400, {
        jsonrpc: '2.0',
        id: null,
        error: {
          code: -32700,
          message: error instanceof SyntaxError ? 'Invalid JSON request body' : String(error),
        },
      });
      return;
    }

    if (!requireRequestAuthority(res, credentialCheck)) return;
    if (opts.protocolMode === 'dual') {
      const rpc = parsedBody && typeof parsedBody === 'object' && !Array.isArray(parsedBody)
        ? parsedBody as Record<string, unknown> : {};
      const decision = classifyMcpEra({
        mode: 'dual',
        transport: 'http',
        method: rpc.method,
        params: rpc.params,
        headers: req.headers,
      });
      if ('error' in decision) {
        const code = decision.error === 'unsupported_version' ? -32022 : -32602;
        writeJson(res, 400, {
          jsonrpc: '2.0',
          id: rpc.id ?? null,
          error: { code, message: decision.error,
            ...(code === -32022 ? { data: { supported: ['2026-07-28'], requested: req.headers['mcp-protocol-version'] } } : {}),
          },
        });
        return;
      }
      if (decision.era === 'modern') {
        statelessInFlight += 1;
        requestsServed += 1;
        try {
          await handleModernMcp(req, res, principal, parsedBody, credentialSha256, credentialCheck, surfaceProfile);
        } finally {
          statelessInFlight = Math.max(0, statelessInFlight - 1);
        }
        return;
      }
    }

    if (!isInitializeRequest(parsedBody)) {
      await handleStateless(req, res, principal, parsedBody, credentialSha256, credentialCheck, surfaceProfile);
      return;
    }

    const clientMeta = extractInitializeClientInfo(parsedBody);
    const session = await createStatefulSession(principal, res, credentialSha256, credentialCheck, clientMeta, surfaceProfile);
    if (!session) return;
    if (!await requireManagedAuthority(res, session.managedAuthority?.guard) || !requireRequestAuthority(res, credentialCheck)) {
      await closeSession(session.id, 'project_scope_changed');
      return;
    }
    session.activeRequests += 1;
    session.totalRequests += 1;
    requestsServed += 1;
    try {
      await session.transport.handleRequest(req, res, parsedBody);
    } catch (error) {
      await closeSession(session.id, 'initialize_failed');
      throw error;
    } finally {
      session.activeRequests = Math.max(0, session.activeRequests - 1);
      session.lastUsedAt = Date.now();
    }
  };

  const applyCors = (req: IncomingMessage, res: ServerResponse): void => {
    const origin = resolveCorsOrigin(req.headers.origin, opts.corsOrigins);
    if (origin) {
      res.setHeader('access-control-allow-origin', origin);
      res.setHeader('vary', 'Origin');
      res.setHeader('access-control-allow-methods', 'GET, POST, DELETE, OPTIONS');
      res.setHeader(
        'access-control-allow-headers',
        [
          'authorization',
          'content-type',
          'mcp-session-id',
          ...(opts.protocolMode === 'dual' ? ['mcp-protocol-version', 'mcp-method', 'mcp-name'] : []),
          'x-api-key',
          ...(gatewayGuard ? [gatewayGuard.header] : []),
        ].join(', ')
      );
    }
  };

  const http = createServer((req, res) => {
    const route = async (): Promise<void> => {
      const requestUrl = new URL(req.url ?? '/', 'http://folderforge.invalid');
      const pathname = requestUrl.pathname;
      const isSecretPathMatch = Boolean(
        builtinOAuthGateway?.matchesSecretPath(pathname, requestUrl.searchParams)
      );
      const isGeminiSecretPath = Boolean(
        builtinOAuthGateway?.isGeminiSecretPath(pathname, requestUrl.searchParams)
      );
      const isGeminiSurface = pathname === geminiMcpPath || isGeminiSecretPath;
      const isMcpTarget = pathname === mcpPath || pathname === geminiMcpPath || isSecretPathMatch;

      // Only MCP traffic participates in dual-era origin validation. Other
      // routes retain their existing gateway, CORS, and auth behavior.
      if (opts.protocolMode === 'dual' && isMcpTarget &&
          !isAllowedMcpOrigin(req.headers.origin, req.headers.host, opts.host, opts.corsOrigins)) {
        writeJson(res, 403, { error: 'invalid_origin' });
        return;
      }
      applyCors(req, res);
      res.setHeader('x-folderforge-instance-id', instanceId);
      res.setHeader('x-folderforge-started-at', startedAt);

      const gatewayProtected =
        isMcpTarget ||
        pathname.startsWith('/v1/') ||
        pathname.startsWith('/oauth/') ||
        Boolean(oauthRuntime?.protectedResourceMetadataPaths.includes(pathname));
      if (
        gatewayProtected &&
        gatewayGuard &&
        req.method !== 'OPTIONS' &&
        !matchesAnyCredential(extractHeaderValue(req, gatewayGuard.header), [gatewayGuard.token])
      ) {
        writeJson(
          res,
          401,
          { error: 'gateway_unauthorized', message: 'Trusted gateway credential required' },
          { 'www-authenticate': 'FolderForge-Gateway realm="folderforge-mcp"' }
        );
        return;
      }

      if (builtinOAuthGateway && !isMcpTarget) {
        const handledOAuth = await builtinOAuthGateway.handleHttpRequest(req, res);
        if (handledOAuth) return;
      }

      if (req.method === 'OPTIONS') {
        if (isMcpTarget && !res.getHeader('access-control-allow-origin')) {
          res.setHeader('access-control-allow-origin', req.headers.origin ?? '*');
          res.setHeader('access-control-allow-methods', 'GET, POST, DELETE, OPTIONS');
          res.setHeader(
            'access-control-allow-headers',
            'authorization, content-type, mcp-session-id, mcp-protocol-version, x-api-key',
          );
        }
        res.writeHead(204);
        res.end();
        return;
      }

      if (req.method === 'GET' && pathname === '/healthz') {
        writeJson(res, 200, { ok: true, instanceId, startedAt, activeSessions: sessions.size, sessionTtlMs });
        return;
      }

      const acceptHeader = typeof req.headers.accept === 'string' ? req.headers.accept.toLowerCase() : '';
      const isBrowserDocumentNavigation =
        req.method === 'GET' &&
        ((req.headers['sec-fetch-mode'] === 'navigate' && req.headers['sec-fetch-dest'] === 'document') ||
          (acceptHeader.includes('text/html') && !acceptHeader.includes('text/event-stream'))) &&
        !req.headers['mcp-session-id'] &&
        !extractBearer(req) &&
        !extractApiKey(req);

      if (
        (req.method === 'GET' && pathname === '/' && mcpPath !== '/') ||
        (isMcpTarget && !isSecretPathMatch && isBrowserDocumentNavigation)
      ) {
        const protoHeader = Array.isArray(req.headers['x-forwarded-proto'])
          ? req.headers['x-forwarded-proto'][0]
          : req.headers['x-forwarded-proto'];
        const hostHeader = (
          Array.isArray(req.headers['x-forwarded-host'])
            ? req.headers['x-forwarded-host'][0]
            : req.headers['x-forwarded-host']
        ) ?? req.headers.host ?? `${opts.host}:${opts.port}`;
        const safeHost = String(hostHeader).split(',')[0]?.trim().replace(/[^a-zA-Z0-9.\-:[\]]/g, '') || `${opts.host}:${opts.port}`;
        const isHttpsHost =
          /\.(?:trycloudflare\.com|lhr\.life|pinggy\.link|serveo\.net|serveousercontent\.com|loca\.lt|ngrok-free\.app|ngrok\.io|ts\.net)$/i.test(
            safeHost.replace(/:\d+$/, ''),
          ) || protoHeader?.split(',')[0]?.trim().toLowerCase() === 'https';
        const originUrl = `${isHttpsHost ? 'https' : 'http'}://${safeHost}`;
        const html = `<!DOCTYPE html>
<html lang="vi">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>FolderForge MCP Gateway — ONLINE</title>
<style>
  :root { color-scheme: dark; }
  * { box-sizing: border-box; }
  body { margin: 0; min-height: 100vh; display: flex; align-items: center; justify-content: center; padding: 20px; background: #090d12; color: #e2e8f0; font-family: "Plus Jakarta Sans", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }
  .card { width: 100%; max-width: 600px; background: #111822; border: 1px solid #1e293b; border-top: 3px solid #10b981; border-radius: 10px; padding: 28px; box-shadow: 0 24px 48px rgba(0,0,0,0.5); }
  .badge { display: inline-flex; align-items: center; gap: 8px; padding: 5px 10px; border-radius: 6px; background: rgba(16,185,129,0.14); border: 1px solid rgba(16,185,129,0.4); color: #34d399; font-family: ui-monospace, monospace; font-size: 12px; font-weight: 700; }
  h1 { margin: 14px 0 8px; font-size: 20px; color: #f8fafc; }
  p { margin: 0 0 16px; font-size: 14px; line-height: 1.6; color: #94a3b8; }
  .grid { display: grid; gap: 10px; background: #0b1017; border: 1px solid #1e293b; border-radius: 8px; padding: 14px; font-family: ui-monospace, monospace; font-size: 12px; }
  .row { display: grid; gap: 3px; }
  .lbl { color: #64748b; font-size: 11px; text-transform: uppercase; letter-spacing: 0.05em; }
  .val { color: #e2e8f0; word-break: break-all; }
  .foot { margin-top: 16px; padding-top: 12px; border-top: 1px solid #1e293b; font-size: 12px; color: #64748b; }
</style>
</head>
<body>
  <main class="card">
    <div class="badge">● TUNNEL &amp; MCP GATEWAY ONLINE</div>
    <h1>Kết nối Public Tunnel hoạt động tốt 100%!</h1>
    <p>Máy chủ <strong>FolderForge MCP</strong> đang trực tuyến và sẵn sàng nhận kết nối từ <strong>Gemini, Claude, ChatGPT</strong> hoặc IDE. Đường dẫn này là điểm cuối giao thức MCP (không phải trang web thông thường) — hãy sao chép các thông số từ bảng <strong>Connect Web AI &amp; IDE</strong> trên Dashboard và dán vào ứng dụng AI của bạn.</p>
    <div class="grid">
      <div class="row"><span class="lbl">01 · URL máy chủ MCP (Server URL)</span><span class="val">${originUrl}${mcpPath}</span></div>
      ${builtinOAuthGateway ? `<div class="row"><span class="lbl">04 · OAuth 2.0 Authorization URL</span><span class="val">${originUrl}/oauth/authorize</span></div>
      <div class="row"><span class="lbl">06 · OAuth 2.0 Token URL</span><span class="val">${originUrl}/oauth/token</span></div>` : ''}
      <div class="row"><span class="lbl">Chế độ bảo mật</span><span class="val">${authMode.toUpperCase()}${builtinOAuthGateway ? ' + BUILT-IN OAUTH 2.0 READY' : ''}</span></div>
    </div>
    <div class="foot">Instance: ${instanceId} · Health: 200 OK</div>
  </main>
</body>
</html>`;
        res.writeHead(200, {
          'content-type': 'text/html; charset=utf-8',
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
        });
        res.end(html);
        return;
      }

      if (oauthRuntime?.protectedResourceMetadataPaths.includes(pathname)) {
        if (req.method !== 'GET') {
          res.writeHead(405, { allow: 'GET, OPTIONS' });
          res.end();
          return;
        }
        res.writeHead(200, {
          'content-type': 'application/json',
          'cache-control': 'public, max-age=300',
          'access-control-allow-origin': '*',
        });
        res.end(JSON.stringify(oauthRuntime.protectedResourceMetadata));
        return;
      }

      if (isMcpTarget) {
        const effectiveSurfaceProfile: 'gemini' | undefined = isGeminiSurface ? 'gemini' : undefined;
        if (isSecretPathMatch || isGeminiSurface) {
          req.url = mcpPath;
        }
        if (authMode === 'oauth') {
          const runtime = oauthRuntime!;
          const bearer = extractBearer(req);
          if (!bearer) {
            writeJson(
              res,
              401,
              { error: 'unauthorized', message: 'OAuth bearer access token required' },
              {
                'www-authenticate': oauthChallenge(runtime, {
                  scopes: [runtime.config.readScope],
                }),
              }
            );
            return;
          }

          let verified;
          try {
            verified = await runtime.verifyAccessToken(bearer);
          } catch {
            writeInvalidOAuthToken(res, runtime);
            return;
          }

          if (!verified.scopes.includes(runtime.config.readScope)) {
            writeJson(
              res,
              403,
              { error: 'insufficient_scope', message: 'Read scope is required for MCP access' },
              {
                'www-authenticate': oauthChallenge(runtime, {
                  scopes: [runtime.config.readScope],
                  error: 'insufficient_scope',
                  errorDescription: 'Read scope is required for MCP access',
                }),
              }
            );
            return;
          }

          // JWT verification precedes asynchronous body reads and SDK setup.
          // Keep the verified expiration on this request and recheck at the
          // transport boundary before dispatch, using jose's clock tolerance.
          const expiry = verified.expiresAt;
          const tolerance = runtime.config.clockToleranceSeconds ?? 5;
          const expiresAtMs = Math.ceil(expiry + tolerance) * 1000;
          if (!Number.isFinite(expiresAtMs)) {
            writeInvalidOAuthToken(res, runtime);
            return;
          }
          const requireFreshCredential = (): boolean => {
            if (Date.now() < expiresAtMs) return true;
            writeInvalidOAuthToken(res, runtime);
            return false;
          };
          await withOAuthRequestExpiry(expiresAtMs, () => handleMcp(req, res, runtime.principalFor(verified), undefined, {
            requireFresh: requireFreshCredential, expiresAtMs,
          }, effectiveSurfaceProfile));
          return;
        }

        const provided = extractBearer(req) ?? extractApiKey(req);
        let verifiedCredential: string | undefined;
        let builtinExpiryCheck: RequestCredentialCheck | undefined;

        if (authMode === 'token') {
          if (isSecretPathMatch && primaryStaticCredential !== undefined) {
            verifiedCredential = primaryStaticCredential;
          } else if (matchesAnyCredential(provided, credentials)) {
            verifiedCredential = provided;
          } else if (
            provided &&
            builtinOAuthGateway &&
            primaryStaticCredential !== undefined
          ) {
            const verifiedBuiltin = builtinOAuthGateway.verifyAccessToken(provided);
            if (verifiedBuiltin) {
              const expiresAtMs = Math.ceil(verifiedBuiltin.expiresAt + 5) * 1000;
              verifiedCredential = primaryStaticCredential;
              builtinExpiryCheck = {
                expiresAtMs,
                requireFresh: () => {
                  if (Date.now() < expiresAtMs) return true;
                  writeJson(
                    res,
                    401,
                    { error: 'invalid_token', message: 'OAuth access token expired' },
                    { 'www-authenticate': builtinOAuthGateway.buildWwwAuthenticateChallenge(req) }
                  );
                  return false;
                },
              };
            }
          }

          if (!verifiedCredential) {
            writeJson(
              res,
              401,
              {
                error: 'unauthorized',
                message: 'Valid static credential or Built-in OAuth 2.0 access token required',
              },
              {
                'www-authenticate': builtinOAuthGateway
                  ? builtinOAuthGateway.buildWwwAuthenticateChallenge(req)
                  : 'Bearer realm="folderforge-mcp"',
              }
            );
            return;
          }
        }

        const credDigest =
          managedAuthority && verifiedCredential
            ? createHash('sha256').update(verifiedCredential).digest('hex')
            : undefined;
        const check = builtinExpiryCheck;
        const allowWebAiSessionRecovery =
          isSecretPathMatch || isGeminiSurface || Boolean(check);
        if (check) {
          await withOAuthRequestExpiry(check.expiresAtMs, () =>
            handleMcp(
              req,
              res,
              agentPrincipalFromCredential(verifiedCredential),
              credDigest,
              check,
              effectiveSurfaceProfile,
              allowWebAiSessionRecovery,
            )
          );
        } else {
          await handleMcp(
            req,
            res,
            agentPrincipalFromCredential(verifiedCredential),
            credDigest,
            undefined,
            effectiveSurfaceProfile,
            allowWebAiSessionRecovery,
          );
        }
        return;
      }

      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('Not found');
    };

    void route().catch((error) => {
      logger.error(
        { err: error instanceof Error ? error.message : String(error) },
        'HTTP MCP request failed'
      );
      if (!res.headersSent) writeJson(res, 500, { error: 'internal_error' });
      else res.end();
    });
  });

  http.on('close', () => {
    clearInterval(sweeper);
    unregisterTelemetry();
    for (const session of [...sessions.values()]) {
      void closeSession(session.id, 'server_shutdown');
    }
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    // A failed bind emits an asynchronous 'error'; route it through the
    // startup promise so the caller can clean up runtime-owned resources.
    http.once('error', rejectListen);
    http.listen(opts.port, opts.host, () => {
      http.off('error', rejectListen);
      logger.info(
        {
          host: opts.host,
          port: opts.port,
          path: mcpPath,
          authMode,
          instanceId,
          sessionTtlMs,
          ...(gatewayGuard ? { gatewayGuardHeader: gatewayGuard.header } : {}),
          ...(oauthRuntime ? { resource: oauthRuntime.config.resource, issuer: oauthRuntime.config.issuer } : {}),
        },
        'MCP HTTP transport listening'
      );
      resolveListen();
    });
  }).catch(error => {
    clearInterval(sweeper);
    unregisterTelemetry();
    throw error;
  });

  return http;
}
