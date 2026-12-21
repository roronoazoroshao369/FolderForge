import { TextDecoder } from 'node:util';
import {
  LATEST_PROTOCOL_VERSION,
  SUPPORTED_PROTOCOL_VERSIONS,
} from '@modelcontextprotocol/sdk/types.js';
import { logger } from '../../core/logger.js';
import { readFolderForgeVersion } from '../../core/version.js';
import { SecretPolicy } from '../../policy/secret-policy.js';
import {
  ChildMcpError,
  ChildMcpRequestError,
  classifyChildFailure,
  type ChildFailureKind,
  type ChildFailurePhase,
  type ChildMcpDiagnostic,
  type ChildMcpRequestOptions,
  type ChildToolDescriptor,
  type ChildTransportStats,
} from './client.js';

export const MAX_HTTP_MCP_RESPONSE_BYTES = 16 * 1024 * 1024;

export type RemoteMcpTransport = 'http' | 'sse';

type PendingRequestKind = 'user' | 'heartbeat';

interface PendingHttpRequest {
  id: number;
  method: string;
  phase: ChildFailurePhase;
  kind: PendingRequestKind;
  controller: AbortController;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  cleanup: () => void;
}

interface ChildJsonRpcMessage {
  jsonrpc?: unknown;
  id?: unknown;
  method?: unknown;
  params?: unknown;
  result?: unknown;
  error?: unknown;
}

interface ChildJsonRpcError {
  code: number;
  message: string;
  data?: unknown;
}

interface ChildInitializeResult {
  protocolVersion?: unknown;
  capabilities?: unknown;
}

export interface HttpChildClientOptions {
  adapter: string;
  url: string;
  transport?: RemoteMcpTransport;
  headers?: Record<string, string>;
  cwd?: string;
  allowInsecureHttp?: boolean;
  fetchImpl?: typeof fetch;
  requestTimeoutMs?: number;
  maxResponseBytes?: number;
  maxJsonRpcMessageBytes?: number;
  maxPendingRequests?: number;
  heartbeatIntervalMs?: number;
  heartbeatTimeoutMs?: number;
  stderrLimit?: number;
  redact?: (text: string) => string;
  onDiagnostic?: (diagnostic: ChildMcpDiagnostic) => void;
  onToolsListChanged?: () => void;
  onUnexpectedExit?: (diagnostic: ChildMcpDiagnostic) => void;
}

const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const DEFAULT_STDERR_LIMIT = 16 * 1024;
const DEFAULT_MAX_PENDING_REQUESTS = 256;
const DEFAULT_HEARTBEAT_INTERVAL_MS = 0;
const DEFAULT_HEARTBEAT_TIMEOUT_MS = 10_000;
const secretPolicy = new SecretPolicy();

const SENSITIVE_HEADER_RE =
  /^(?:authorization|proxy-authorization|x-api-key|api-key|x-auth-token|cookie|set-cookie)$|(?:token|secret|password|passwd|api[-_]?key|authorization|cookie|credential|bearer)/i;
const SENSITIVE_QUERY_PARAM_RE =
  /(?:token|secret|password|passwd|api[-_]?key|access[-_]?key|auth|credential|signature|sig)/i;

function isLoopbackHost(hostname: string): boolean {
  const normalized = hostname.trim().toLowerCase();
  return (
    normalized === '127.0.0.1' ||
    normalized === 'localhost' ||
    normalized === '::1' ||
    normalized === '[::1]'
  );
}

function isTruthyEnv(value: string | undefined): boolean {
  if (!value) return false;
  const normalized = value.trim().toLowerCase();
  return normalized === '1' || normalized === 'true' || normalized === 'yes';
}

export function validateChildMcpUrl(
  rawUrl: string,
  options: { allowInsecureHttp?: boolean } = {}
): URL {
  if (typeof rawUrl !== 'string' || rawUrl.trim().length === 0) {
    throw new Error('Remote child MCP URL must be a non-empty string.');
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error('Remote child MCP URL is not a valid URL.');
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw new Error('Remote child MCP URL must not contain userinfo credentials.');
  }
  if (parsed.hash !== '') {
    throw new Error('Remote child MCP URL must not contain a URL fragment.');
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error(`Unsupported remote child MCP URL scheme: ${parsed.protocol}`);
  }
  if (parsed.protocol === 'http:') {
    const allowInsecure =
      options.allowInsecureHttp === true ||
      isTruthyEnv(process.env.FOLDERFORGE_ALLOW_INSECURE_HTTP_MCP);
    if (!isLoopbackHost(parsed.hostname) && !allowInsecure) {
      throw new Error(
        `Insecure HTTP remote child MCP URL (${parsed.hostname}) is blocked; use HTTPS, a loopback host (127.0.0.1, localhost, [::1]), or allowInsecureHttp.`
      );
    }
  }
  return parsed;
}

export function sanitizeChildMcpUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    parsed.username = '';
    parsed.password = '';
    parsed.hash = '';
    for (const key of [...parsed.searchParams.keys()]) {
      if (SENSITIVE_QUERY_PARAM_RE.test(key)) {
        parsed.searchParams.set(key, '[REDACTED]');
      } else {
        const current = parsed.searchParams.get(key) ?? '';
        const redacted = secretPolicy.redact(current);
        if (redacted !== current || secretPolicy.scan(current).length > 0) {
          parsed.searchParams.set(key, '[REDACTED]');
        }
      }
    }
    return parsed.toString();
  } catch {
    return secretPolicy.redact(rawUrl);
  }
}

export function redactChildHeaders(
  headers?: Record<string, string>
): Record<string, string> {
  if (!headers) return {};
  const out: Record<string, string> = {};
  for (const [key, rawValue] of Object.entries(headers)) {
    const value = String(rawValue);
    if (SENSITIVE_HEADER_RE.test(key.trim())) {
      out[key] = '[REDACTED]';
      continue;
    }
    const redacted = secretPolicy.redact(value);
    if (redacted !== value) {
      out[key] = redacted;
    } else {
      out[key] = secretPolicy.scan(value).length > 0 ? '[REDACTED]' : value;
    }
  }
  return out;
}

function diagnosticHeaderArgs(
  transport: RemoteMcpTransport,
  headers?: Record<string, string>
): string[] {
  const redacted = redactChildHeaders(headers);
  const args = [`--transport=${transport}`];
  for (const [key, value] of Object.entries(redacted)) {
    args.push(`--header=${key}:${value}`);
  }
  return args;
}

function positiveSafeInteger(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error(`${name} must be a positive safe integer.`);
  }
  return value;
}

function nonNegativeSafeInteger(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`${name} must be a non-negative safe integer.`);
  }
  return value;
}

function hasOwn(value: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(value, key);
}

function isRequestId(value: unknown): value is string | number {
  return typeof value === 'string' || (typeof value === 'number' && Number.isSafeInteger(value));
}

function isJsonRpcError(value: unknown): value is ChildJsonRpcError {
  return Boolean(
    value &&
      typeof value === 'object' &&
      Number.isInteger((value as ChildJsonRpcError).code) &&
      typeof (value as ChildJsonRpcError).message === 'string'
  );
}

function abortError(reason: unknown, fallback: string): Error {
  const message = reason instanceof Error
    ? reason.message
    : typeof reason === 'string' && reason.length > 0
      ? reason
      : fallback;
  const error = new Error(message);
  error.name = 'AbortError';
  return error;
}

function emptyTransportStats(): Omit<
  ChildTransportStats,
  'pendingRequests' | 'pendingHeartbeatRequests'
> {
  return {
    bytesReceived: 0,
    bytesSent: 0,
    messagesReceived: 0,
    messagesSent: 0,
    requestsSent: 0,
    responsesReceived: 0,
    notificationsReceived: 0,
    heartbeatsSent: 0,
  };
}

function httpRemediationFor(kind: ChildFailureKind): string {
  switch (kind) {
    case 'invalid_adapter_arguments':
      return 'Verify the remote MCP adapter URL (HTTPS or loopback HTTP, no userinfo or fragment) and transport settings.';
    case 'permission_or_quarantine':
      return 'Verify remote MCP authentication headers (Authorization or X-API-Key) and endpoint permissions.';
    case 'unsupported_protocol_version':
      return 'Upgrade FolderForge or connect to a remote MCP server supporting a compatible MCP protocol version.';
    case 'tools_list_pagination_cycle':
      return 'Review remote MCP tools/list cursor pagination; FolderForge halted cyclic discovery.';
    case 'json_rpc_message_too_large':
      return `Remote MCP response or request exceeded the ${MAX_HTTP_MCP_RESPONSE_BYTES}-byte safety bound.`;
    case 'initialize_timeout':
    case 'tools_list_timeout':
    case 'request_timeout':
      return 'Verify remote MCP server reachability and latency, then retry.';
    default:
      return 'Run `folderforge doctor` and inspect the remote MCP adapter status and diagnostic.';
  }
}

interface ParsedSseEvent {
  event: string;
  data: string;
  id?: string;
}

class SseEventParser {
  private buffer = '';
  private eventType = '';
  private dataLines: string[] = [];
  private lastEventId: string | undefined;

  feed(chunk: string): ParsedSseEvent[] {
    this.buffer += chunk;
    const events: ParsedSseEvent[] = [];
    for (;;) {
      const lfIndex = this.buffer.indexOf('\n');
      if (lfIndex < 0) break;
      let line = this.buffer.slice(0, lfIndex);
      this.buffer = this.buffer.slice(lfIndex + 1);
      if (line.endsWith('\r')) line = line.slice(0, -1);

      if (line === '') {
        const flushed = this.flushEvent();
        if (flushed) events.push(flushed);
        continue;
      }
      if (line.startsWith(':')) continue;

      const colon = line.indexOf(':');
      const field = colon >= 0 ? line.slice(0, colon) : line;
      let value = colon >= 0 ? line.slice(colon + 1) : '';
      if (value.startsWith(' ')) value = value.slice(1);

      if (field === 'event') {
        this.eventType = value;
      } else if (field === 'data') {
        this.dataLines.push(value);
      } else if (field === 'id' && !value.includes('\0')) {
        this.lastEventId = value;
      }
    }
    return events;
  }

  finish(): ParsedSseEvent[] {
    const events: ParsedSseEvent[] = [];
    if (this.buffer.length > 0) {
      const trailing = this.buffer;
      this.buffer = '';
      events.push(...this.feed(`${trailing}\n\n`));
    } else {
      const flushed = this.flushEvent();
      if (flushed) events.push(flushed);
    }
    return events;
  }

  private flushEvent(): ParsedSseEvent | null {
    if (this.dataLines.length === 0 && this.eventType === '') {
      return null;
    }
    const event: ParsedSseEvent = {
      event: this.eventType || 'message',
      data: this.dataLines.join('\n'),
      ...(this.lastEventId !== undefined ? { id: this.lastEventId } : {}),
    };
    this.eventType = '';
    this.dataLines = [];
    return event;
  }
}

/**
 * Streamable HTTP and legacy HTTP+SSE JSON-RPC client for remote child MCP servers.
 */
export class HttpChildClient {
  private baseEndpoint: URL | null = null;
  private postEndpoint: URL | null = null;
  private mcpSessionId: string | null = null;
  private pending = new Map<number, PendingHttpRequest>();
  private nextId = 1;
  private initialized = false;
  private stopping = false;
  private stderrTail = '';
  private lastFailure: ChildMcpDiagnostic | null = null;
  private negotiatedProtocol: string | null = null;
  private serverToolsListChanged = false;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private heartbeatInFlight = false;
  private sseAbortController: AbortController | null = null;
  private sseStreamActive = false;
  private pendingStopPromise: Promise<void> | null = null;
  private transport = emptyTransportStats();

  private readonly transportMode: RemoteMcpTransport;
  private readonly fetchImpl: typeof fetch;
  private readonly requestTimeoutMs: number;
  private readonly maxResponseBytes: number;
  private readonly maxJsonRpcMessageBytes: number;
  private readonly maxPendingRequests: number;
  private readonly heartbeatIntervalMs: number;
  private readonly heartbeatTimeoutMs: number;
  private readonly stderrLimit: number;
  private readonly redactText: (text: string) => string;
  private readonly secretValues: string[];

  constructor(private readonly options: HttpChildClientOptions) {
    this.transportMode = options.transport ?? 'http';
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.requestTimeoutMs = positiveSafeInteger(
      options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
      'requestTimeoutMs'
    );
    this.maxResponseBytes = positiveSafeInteger(
      options.maxResponseBytes ?? MAX_HTTP_MCP_RESPONSE_BYTES,
      'maxResponseBytes'
    );
    if (this.maxResponseBytes > MAX_HTTP_MCP_RESPONSE_BYTES) {
      throw new Error(
        `maxResponseBytes must be less than or equal to ${MAX_HTTP_MCP_RESPONSE_BYTES}.`
      );
    }
    this.maxJsonRpcMessageBytes = positiveSafeInteger(
      options.maxJsonRpcMessageBytes ?? this.maxResponseBytes,
      'maxJsonRpcMessageBytes'
    );
    if (this.maxJsonRpcMessageBytes > MAX_HTTP_MCP_RESPONSE_BYTES) {
      throw new Error(
        `maxJsonRpcMessageBytes must be less than or equal to ${MAX_HTTP_MCP_RESPONSE_BYTES}.`
      );
    }
    this.maxPendingRequests = positiveSafeInteger(
      options.maxPendingRequests ?? DEFAULT_MAX_PENDING_REQUESTS,
      'maxPendingRequests'
    );
    this.heartbeatIntervalMs = nonNegativeSafeInteger(
      options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS,
      'heartbeatIntervalMs'
    );
    this.heartbeatTimeoutMs = positiveSafeInteger(
      options.heartbeatTimeoutMs ?? DEFAULT_HEARTBEAT_TIMEOUT_MS,
      'heartbeatTimeoutMs'
    );
    this.stderrLimit = positiveSafeInteger(
      options.stderrLimit ?? DEFAULT_STDERR_LIMIT,
      'stderrLimit'
    );

    const sensitiveValues: string[] = [];
    for (const [key, val] of Object.entries(options.headers ?? {})) {
      const trimmed = String(val).trim();
      if (trimmed.length >= 4 && SENSITIVE_HEADER_RE.test(key.trim())) {
        sensitiveValues.push(trimmed);
        const bearerMatch = /^Bearer\s+(.+)$/i.exec(trimmed);
        if (bearerMatch?.[1] && bearerMatch[1].trim().length >= 4) {
          sensitiveValues.push(bearerMatch[1].trim());
        }
      }
    }
    this.secretValues = sensitiveValues;

    const baseRedact = options.redact ?? ((text: string) => secretPolicy.redact(text));
    this.redactText = (text: string): string => {
      let current = baseRedact(text);
      for (const secret of this.secretValues) {
        if (secret && current.includes(secret)) {
          current = current.split(secret).join('[REDACTED]');
        }
      }
      return current;
    };
  }

  async start(): Promise<void> {
    if (this.isReady()) return;
    if (this.sseAbortController || this.pending.size > 0) {
      this.stop();
    }
    this.clearHeartbeat();
    this.stopping = false;
    this.stderrTail = '';
    this.mcpSessionId = null;
    this.negotiatedProtocol = null;
    this.serverToolsListChanged = false;
    this.heartbeatInFlight = false;
    this.transport = emptyTransportStats();
    this.nextId = 1;

    let validated: URL;
    try {
      validated = validateChildMcpUrl(this.options.url, {
        ...(this.options.allowInsecureHttp !== undefined
          ? { allowInsecureHttp: this.options.allowInsecureHttp }
          : {}),
      });
    } catch (error) {
      throw this.failConnection(
        'resolve',
        error instanceof Error ? error.message : String(error),
        {
          kind: 'invalid_adapter_arguments',
          ...(error instanceof Error ? { spawnError: error } : {}),
          notifyExit: false,
        }
      );
    }

    this.baseEndpoint = validated;
    this.postEndpoint = validated;

    try {
      if (this.transportMode === 'sse') {
        await this.connectLegacySseStream(validated);
      }

      const initialized = (await this.dispatchRequest(
        'initialize',
        {
          protocolVersion: LATEST_PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: { name: 'folderforge', version: readFolderForgeVersion() },
        },
        this.requestTimeoutMs,
        'initialize',
        undefined,
        'user'
      )) as ChildInitializeResult;

      const negotiated = initialized?.protocolVersion;
      if (
        typeof negotiated !== 'string' ||
        !SUPPORTED_PROTOCOL_VERSIONS.some((version) => version === negotiated)
      ) {
        throw this.failConnection(
          'initialize',
          `child selected unsupported protocol version: ${String(negotiated)}`,
          { kind: 'unsupported_protocol_version', notifyExit: false }
        );
      }

      const capabilities =
        initialized.capabilities && typeof initialized.capabilities === 'object'
          ? (initialized.capabilities as Record<string, unknown>)
          : {};
      const toolsCapability =
        capabilities.tools && typeof capabilities.tools === 'object'
          ? (capabilities.tools as Record<string, unknown>)
          : {};

      this.negotiatedProtocol = negotiated;
      this.serverToolsListChanged = toolsCapability.listChanged === true;

      await this.sendNotification('notifications/initialized', {}, 'initialize');
      this.initialized = true;
      this.lastFailure = null;
      this.startHeartbeat();
    } catch (error) {
      this.abortActiveResources();
      if (error instanceof ChildMcpError) throw error;
      throw this.failConnection(
        'initialize',
        error instanceof Error ? error.message : String(error),
        {
          ...(error instanceof Error ? { spawnError: error } : {}),
          notifyExit: false,
        }
      );
    }
  }

  private async connectLegacySseStream(endpoint: URL): Promise<void> {
    const sseController = new AbortController();
    this.sseAbortController = sseController;

    let connectTimer: NodeJS.Timeout | null = setTimeout(() => {
      sseController.abort(new Error('SSE endpoint handshake timed out'));
    }, this.requestTimeoutMs);

    const clearConnectTimer = (): void => {
      if (connectTimer) {
        clearTimeout(connectTimer);
        connectTimer = null;
      }
    };

    let response: Response;
    try {
      response = await this.fetchImpl(endpoint.toString(), {
        method: 'GET',
        headers: this.buildRequestHeaders('text/event-stream', false),
        redirect: 'error',
        signal: sseController.signal,
      });
    } catch (error) {
      clearConnectTimer();
      const timedOut = sseController.signal.aborted;
      throw this.failConnection(
        'initialize',
        error instanceof Error ? error.message : String(error),
        {
          ...(timedOut ? { timedOut: true, kind: 'initialize_timeout' as const } : {}),
          ...(error instanceof Error ? { spawnError: error } : {}),
          notifyExit: false,
        }
      );
    }

    const sessionHeader = response.headers.get('mcp-session-id')?.trim();
    if (sessionHeader) this.mcpSessionId = sessionHeader;

    if (!response.ok) {
      const bodyTail = await this.readErrorBodyPreview(response);
      clearConnectTimer();
      this.recordErrorTail(bodyTail);
      throw this.failConnection(
        'initialize',
        `Remote SSE endpoint returned HTTP ${response.status}`,
        {
          kind:
            response.status === 401 || response.status === 403
              ? 'permission_or_quarantine'
              : 'network_or_cache_failure',
          notifyExit: false,
        }
      );
    }

    const contentType = (response.headers.get('content-type') ?? '').toLowerCase();
    if (!contentType.includes('text/event-stream') || !response.body) {
      clearConnectTimer();
      await response.body?.cancel().catch(() => {
        /* ignore cancel errors */
      });
      throw this.failConnection(
        'initialize',
        `Expected text/event-stream from SSE endpoint, received ${contentType || 'empty content-type'}.`,
        { kind: 'malformed_json_rpc', notifyExit: false }
      );
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder('utf-8', { fatal: true });
    const parser = new SseEventParser();
    this.sseStreamActive = true;

    await new Promise<void>((resolveEndpoint, rejectEndpoint) => {
      let endpointResolved = false;

      const pump = async (): Promise<void> => {
        let currentEventBytes = 0;
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            if (!value) continue;
            this.transport.bytesReceived += value.byteLength;
            currentEventBytes += value.byteLength;
            if (currentEventBytes > this.maxResponseBytes) {
              await reader.cancel().catch(() => {
                /* ignore */
              });
              const err = this.failConnection(
                this.connectionPhase(),
                `Remote SSE stream exceeded ${this.maxResponseBytes} bytes in a buffered frame.`,
                { kind: 'json_rpc_message_too_large', notifyExit: endpointResolved }
              );
              if (!endpointResolved) rejectEndpoint(err);
              return;
            }

            let textChunk: string;
            try {
              textChunk = decoder.decode(value, { stream: true });
            } catch {
              await reader.cancel().catch(() => {
                /* ignore */
              });
              const err = this.failConnection(
                this.connectionPhase(),
                'Remote SSE stream contained invalid UTF-8.',
                { kind: 'malformed_json_rpc', notifyExit: endpointResolved }
              );
              if (!endpointResolved) rejectEndpoint(err);
              return;
            }

            const events = parser.feed(textChunk);
            if (events.length > 0) currentEventBytes = 0;

            for (const sseEvent of events) {
              if (sseEvent.event === 'endpoint') {
                try {
                  const candidate = new URL(sseEvent.data.trim(), endpoint);
                  if (candidate.origin !== endpoint.origin) {
                    throw new Error('SSE endpoint event redirected to a different origin.');
                  }
                  const validatedPost = validateChildMcpUrl(candidate.toString(), {
                    ...(this.options.allowInsecureHttp !== undefined
                      ? { allowInsecureHttp: this.options.allowInsecureHttp }
                      : {}),
                  });
                  this.postEndpoint = validatedPost;
                  if (!endpointResolved) {
                    endpointResolved = true;
                    clearConnectTimer();
                    resolveEndpoint();
                  }
                } catch (err) {
                  await reader.cancel().catch(() => {
                    /* ignore */
                  });
                  const failErr = this.failConnection(
                    'initialize',
                    err instanceof Error ? err.message : String(err),
                    { kind: 'invalid_adapter_arguments', notifyExit: false }
                  );
                  if (!endpointResolved) rejectEndpoint(failErr);
                  return;
                }
                continue;
              }

              if (sseEvent.event === 'message' && sseEvent.data.trim().length > 0) {
                if (!endpointResolved) {
                  endpointResolved = true;
                  clearConnectTimer();
                  resolveEndpoint();
                }
                if (!this.handleIncomingJsonPayload(sseEvent.data, this.connectionPhase())) {
                  await reader.cancel().catch(() => {
                    /* ignore */
                  });
                  return;
                }
              }
            }
          }

          const trailing = parser.finish();
          for (const sseEvent of trailing) {
            if (sseEvent.event === 'message' && sseEvent.data.trim().length > 0) {
              this.handleIncomingJsonPayload(sseEvent.data, this.connectionPhase());
            }
          }

          this.sseStreamActive = false;
          clearConnectTimer();
          if (this.stopping) return;

          if (!endpointResolved) {
            rejectEndpoint(
              this.failConnection(
                'initialize',
                'Remote SSE stream closed before advertising an endpoint.',
                { notifyExit: false }
              )
            );
            return;
          }

          if (this.initialized) {
            const err = this.failConnection(
              'runtime',
              'Remote SSE stream closed unexpectedly.',
              { kind: 'runtime_crash', notifyExit: true }
            );
            logger.warn({ diagnostic: err.diagnostic }, 'remote SSE child MCP stream closed');
          }
        } catch (error) {
          this.sseStreamActive = false;
          clearConnectTimer();
          if (this.stopping) return;
          const timedOut = !endpointResolved && sseController.signal.aborted;
          const err = this.failConnection(
            endpointResolved ? 'runtime' : 'initialize',
            error instanceof Error ? error.message : String(error),
            {
              ...(timedOut ? { timedOut: true, kind: 'initialize_timeout' as const } : {}),
              ...(error instanceof Error ? { spawnError: error } : {}),
              notifyExit: endpointResolved,
            }
          );
          if (!endpointResolved) rejectEndpoint(err);
        }
      };

      void pump();
    });
  }

  private buildRequestHeaders(accept: string, includeContentType: boolean): Record<string, string> {
    const headers: Record<string, string> = {};
    for (const [key, value] of Object.entries(this.options.headers ?? {})) {
      headers[key] = value;
    }
    headers.Accept = accept;
    if (includeContentType) {
      headers['Content-Type'] = 'application/json';
    }
    if (this.mcpSessionId) {
      headers['Mcp-Session-Id'] = this.mcpSessionId;
    }
    if (this.negotiatedProtocol) {
      headers['MCP-Protocol-Version'] = this.negotiatedProtocol;
    }
    return headers;
  }

  private async sendNotification(
    method: string,
    params: unknown,
    phase: ChildFailurePhase
  ): Promise<void> {
    const endpoint = this.postEndpoint;
    if (!endpoint || this.stopping) return;
    const payload = JSON.stringify({ jsonrpc: '2.0', method, params });
    const byteLength = Buffer.byteLength(payload, 'utf8');
    if (byteLength > this.maxJsonRpcMessageBytes) {
      throw this.requestFailure(
        phase,
        `outbound JSON-RPC notification exceeded ${this.maxJsonRpcMessageBytes} bytes`,
        { kind: 'json_rpc_message_too_large' }
      );
    }

    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(new Error(`Notification timed out: ${method}`)),
      this.requestTimeoutMs
    );
    try {
      this.transport.bytesSent += byteLength;
      this.transport.messagesSent += 1;
      const response = await this.fetchImpl(endpoint.toString(), {
        method: 'POST',
        headers: this.buildRequestHeaders('application/json, text/event-stream', true),
        body: payload,
        redirect: 'error',
        signal: controller.signal,
      });
      const sessionHeader = response.headers.get('mcp-session-id')?.trim();
      if (sessionHeader) this.mcpSessionId = sessionHeader;

      if (!response.ok) {
        const preview = await this.readErrorBodyPreview(response);
        this.recordErrorTail(preview);
        if (phase === 'initialize') {
          throw this.failConnection(
            'initialize',
            `Remote MCP rejected ${method} with HTTP ${response.status}`,
            {
              kind:
                response.status === 401 || response.status === 403
                  ? 'permission_or_quarantine'
                  : 'child_exited_before_initialize',
              notifyExit: false,
            }
          );
        }
        return;
      }
      await this.drainBoundedNotificationResponse(response, phase);
    } catch (error) {
      if (error instanceof ChildMcpError) throw error;
      if (phase === 'initialize') {
        throw this.failConnection(
          'initialize',
          error instanceof Error ? error.message : String(error),
          {
            ...(controller.signal.aborted ? { timedOut: true, kind: 'initialize_timeout' as const } : {}),
            ...(error instanceof Error ? { spawnError: error } : {}),
            notifyExit: false,
          }
        );
      }
    } finally {
      clearTimeout(timer);
    }
  }

  private async drainBoundedNotificationResponse(
    response: Response,
    phase: ChildFailurePhase
  ): Promise<void> {
    if (!response.body || response.status === 202 || response.status === 204) {
      await response.body?.cancel().catch(() => {
        /* ignore */
      });
      return;
    }
    const contentType = (response.headers.get('content-type') ?? '').toLowerCase();
    const rawText = await this.readBoundedText(response, phase);
    if (!rawText.trim()) return;
    if (contentType.includes('text/event-stream')) {
      const parser = new SseEventParser();
      for (const ev of [...parser.feed(rawText), ...parser.finish()]) {
        if (ev.event === 'message' && ev.data.trim()) {
          this.handleIncomingJsonPayload(ev.data, phase);
        }
      }
    } else if (contentType.includes('application/json')) {
      this.handleIncomingJsonPayload(rawText, phase);
    }
  }

  private async readErrorBodyPreview(response: Response): Promise<string> {
    if (!response.body) return '';
    const reader = response.body.getReader();
    const chunks: Buffer[] = [];
    let total = 0;
    const cap = Math.min(this.stderrLimit * 2, this.maxResponseBytes);
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        this.transport.bytesReceived += value.byteLength;
        const slice = value.byteLength > cap - total ? value.subarray(0, cap - total) : value;
        if (slice.byteLength > 0) {
          chunks.push(Buffer.from(slice));
          total += slice.byteLength;
        }
        if (total >= cap) {
          await reader.cancel().catch(() => {
            /* ignore */
          });
          break;
        }
      }
    } catch {
      // Best-effort diagnostic preview only.
    }
    if (total === 0) return '';
    return Buffer.concat(chunks, total).toString('utf8');
  }

  private recordErrorTail(raw: string): void {
    if (!raw) return;
    const redacted = this.redactText(raw);
    this.stderrTail = `${this.stderrTail}${this.stderrTail ? '\n' : ''}${redacted}`.slice(
      -this.stderrLimit
    );
  }

  private async readBoundedText(response: Response, phase: ChildFailurePhase): Promise<string> {
    const declaredLength = response.headers.get('content-length');
    if (declaredLength !== null && declaredLength.trim() !== '') {
      const numericLength = Number(declaredLength);
      if (Number.isFinite(numericLength) && numericLength > this.maxResponseBytes) {
        await response.body?.cancel().catch(() => {
          /* ignore */
        });
        throw this.oversizedPayloadError(
          phase,
          `Remote MCP response Content-Length (${numericLength}) exceeded ${this.maxResponseBytes} bytes.`
        );
      }
    }

    if (!response.body) return '';
    const reader = response.body.getReader();
    const chunks: Buffer[] = [];
    let totalBytes = 0;

    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        totalBytes += value.byteLength;
        this.transport.bytesReceived += value.byteLength;
        if (totalBytes > this.maxResponseBytes) {
          await reader.cancel().catch(() => {
            /* ignore */
          });
          throw this.oversizedPayloadError(
            phase,
            `Remote MCP response body exceeded ${this.maxResponseBytes} bytes.`
          );
        }
        chunks.push(Buffer.from(value));
      }
    } catch (error) {
      await reader.cancel().catch(() => {
        /* ignore */
      });
      throw error;
    }

    if (totalBytes === 0) return '';
    const combined = Buffer.concat(chunks, totalBytes);
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(combined);
    } catch {
      throw this.protocolError(phase, 'Remote MCP response contained invalid UTF-8.');
    }
  }

  private oversizedPayloadError(phase: ChildFailurePhase, message: string): ChildMcpError {
    if (phase === 'initialize') {
      return this.failConnection(phase, message, {
        kind: 'json_rpc_message_too_large',
        notifyExit: false,
      });
    }
    return this.requestFailure(phase, message, { kind: 'json_rpc_message_too_large' });
  }

  private protocolError(phase: ChildFailurePhase, message: string): ChildMcpError {
    if (phase === 'initialize') {
      return this.failConnection(phase, message, {
        kind: 'malformed_json_rpc',
        notifyExit: false,
      });
    }
    return this.requestFailure(phase, message, { kind: 'malformed_json_rpc' });
  }

  private handleIncomingJsonPayload(rawJson: string, fallbackPhase: ChildFailurePhase): boolean {
    let decoded: unknown;
    try {
      decoded = JSON.parse(rawJson);
    } catch {
      this.failConnection(fallbackPhase, 'Malformed JSON-RPC received from remote MCP server.', {
        kind: 'malformed_json_rpc',
        notifyExit: this.initialized,
      });
      return false;
    }

    const items = Array.isArray(decoded) ? decoded : [decoded];
    if (items.length === 0) {
      this.failConnection(fallbackPhase, 'Remote MCP server sent an empty JSON-RPC batch.', {
        kind: 'malformed_json_rpc',
        notifyExit: this.initialized,
      });
      return false;
    }

    for (const item of items) {
      if (!this.handleSingleJsonRpcObject(item, fallbackPhase)) return false;
    }
    return true;
  }

  private handleSingleJsonRpcObject(decoded: unknown, fallbackPhase: ChildFailurePhase): boolean {
    if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) {
      this.failConnection(fallbackPhase, 'Remote MCP server sent a non-object JSON-RPC message.', {
        kind: 'malformed_json_rpc',
        notifyExit: this.initialized,
      });
      return false;
    }

    this.transport.messagesReceived += 1;
    const msg = decoded as ChildJsonRpcMessage;
    const messagePhase =
      typeof msg.id === 'number'
        ? this.pending.get(msg.id)?.phase ?? fallbackPhase
        : fallbackPhase;

    if (msg.jsonrpc !== '2.0') {
      this.failConnection(messagePhase, 'Remote MCP message is missing jsonrpc="2.0".', {
        kind: 'malformed_json_rpc',
        notifyExit: this.initialized,
      });
      return false;
    }

    const hasId = hasOwn(msg, 'id');
    if (typeof msg.method === 'string') {
      if (hasId) {
        if (!isRequestId(msg.id)) {
          this.failConnection(fallbackPhase, 'Remote MCP request carried an invalid id.', {
            kind: 'malformed_json_rpc',
            notifyExit: this.initialized,
          });
          return false;
        }
        return true;
      }

      this.transport.notificationsReceived += 1;
      if (msg.method === 'notifications/tools/list_changed') {
        const validParams =
          msg.params === undefined ||
          (msg.params !== null && typeof msg.params === 'object' && !Array.isArray(msg.params));
        if (validParams && this.serverToolsListChanged) {
          this.options.onToolsListChanged?.();
        }
      }
      return true;
    }

    if (!hasId || !isRequestId(msg.id)) {
      this.failConnection(fallbackPhase, 'Remote MCP response carried an invalid id.', {
        kind: 'malformed_json_rpc',
        notifyExit: this.initialized,
      });
      return false;
    }

    if (typeof msg.id !== 'number' || !this.pending.has(msg.id)) {
      return true;
    }

    const pending = this.pending.get(msg.id)!;
    const hasResult = hasOwn(msg, 'result');
    const hasError = hasOwn(msg, 'error');
    if (hasResult === hasError || (hasError && !isJsonRpcError(msg.error))) {
      this.failConnection(pending.phase, `Remote MCP sent an invalid response for ${pending.method}.`, {
        kind: 'malformed_json_rpc',
        notifyExit: this.initialized,
      });
      return false;
    }

    this.transport.responsesReceived += 1;
    this.pending.delete(msg.id);
    pending.cleanup();
    if (hasError) {
      const rpcError = msg.error as ChildJsonRpcError;
      pending.reject(
        this.requestFailure(
          pending.phase,
          `Child MCP ${pending.method} failed: ${rpcError.message}`,
          { kind: 'json_rpc_error', code: rpcError.code, data: rpcError.data }
        )
      );
    } else {
      pending.resolve(msg.result);
    }
    return true;
  }

  request(
    method: string,
    params: unknown,
    timeoutMs = this.requestTimeoutMs,
    phase: ChildFailurePhase = 'runtime',
    signal?: AbortSignal
  ): Promise<unknown> {
    return this.dispatchRequest(method, params, timeoutMs, phase, signal, 'user');
  }

  private dispatchRequest(
    method: string,
    params: unknown,
    timeoutMs: number,
    phase: ChildFailurePhase,
    signal: AbortSignal | undefined,
    kind: PendingRequestKind
  ): Promise<unknown> {
    const endpoint = this.postEndpoint;
    if (!endpoint || this.stopping || (phase !== 'initialize' && !this.initialized)) {
      return Promise.reject(this.requestFailure(phase, 'remote child MCP client not started'));
    }
    if (!Number.isFinite(timeoutMs) || timeoutMs < 1) {
      return Promise.reject(new RangeError('timeoutMs must be a positive finite number.'));
    }
    if (signal?.aborted) {
      return Promise.reject(abortError(signal.reason, `Child MCP ${method} cancelled.`));
    }
    if (this.pending.size >= this.maxPendingRequests) {
      return Promise.reject(
        this.requestFailure(phase, `pending request limit exceeded (${this.maxPendingRequests})`, {
          kind: 'pending_request_limit_exceeded',
        })
      );
    }

    const id = this.nextId++;
    const message = { jsonrpc: '2.0', id, method, params };
    let payload: string;
    try {
      payload = JSON.stringify(message);
    } catch (error) {
      return Promise.reject(
        this.requestFailure(
          phase,
          `request could not be serialized: ${error instanceof Error ? error.message : String(error)}`,
          { kind: 'json_rpc_error' }
        )
      );
    }

    const byteLength = Buffer.byteLength(payload, 'utf8');
    if (byteLength > this.maxJsonRpcMessageBytes) {
      return Promise.reject(
        this.requestFailure(
          phase,
          `outbound JSON-RPC message exceeded ${this.maxJsonRpcMessageBytes} bytes`,
          { kind: 'json_rpc_message_too_large' }
        )
      );
    }

    return new Promise((resolveRequest, rejectRequest) => {
      const controller = new AbortController();
      let timer: NodeJS.Timeout | null = null;
      let timedOut = false;
      let callerAborted = false;

      const cleanup = (): void => {
        if (timer) clearTimeout(timer);
        timer = null;
        signal?.removeEventListener('abort', onCallerAbort);
      };

      const onCallerAbort = (): void => {
        callerAborted = true;
        controller.abort(signal?.reason);
        if (!this.pending.has(id)) return;
        this.pending.delete(id);
        cleanup();
        if (phase === 'initialize') {
          rejectRequest(
            this.failConnection('initialize', 'initialize request aborted by caller', {
              kind: 'shutdown_failure',
              notifyExit: false,
            })
          );
          return;
        }
        rejectRequest(abortError(signal?.reason, `Child MCP ${method} cancelled.`));
      };

      this.pending.set(id, {
        id,
        method,
        phase,
        kind,
        controller,
        cleanup,
        resolve: (value) => {
          cleanup();
          resolveRequest(value);
        },
        reject: (error) => {
          cleanup();
          rejectRequest(error);
        },
      });

      signal?.addEventListener('abort', onCallerAbort, { once: true });
      if (signal?.aborted) {
        onCallerAbort();
        return;
      }

      timer = setTimeout(() => {
        if (!this.pending.has(id)) return;
        timedOut = true;
        controller.abort(new Error(`Request timed out after ${timeoutMs}ms`));
        this.pending.delete(id);
        cleanup();
        if (phase === 'initialize') {
          rejectRequest(
            this.failConnection(phase, `child request timed out: ${method}`, {
              timedOut: true,
              notifyExit: false,
            })
          );
          return;
        }
        rejectRequest(
          this.requestFailure(phase, `child request timed out: ${method}`, { timedOut: true })
        );
      }, timeoutMs);

      this.transport.bytesSent += byteLength;
      this.transport.messagesSent += 1;
      this.transport.requestsSent += 1;

      void this.executeHttpPost(
        id,
        method,
        payload,
        endpoint,
        phase,
        controller,
        () => ({ timedOut, callerAborted })
      );
    });
  }

  private async executeHttpPost(
    id: number,
    method: string,
    payload: string,
    endpoint: URL,
    phase: ChildFailurePhase,
    controller: AbortController,
    state: () => { timedOut: boolean; callerAborted: boolean }
  ): Promise<void> {
    const failPending = (error: Error): void => {
      const pending = this.pending.get(id);
      if (!pending) return;
      this.pending.delete(id);
      pending.reject(error);
    };

    try {
      const response = await this.fetchImpl(endpoint.toString(), {
        method: 'POST',
        headers: this.buildRequestHeaders('application/json, text/event-stream', true),
        body: payload,
        redirect: 'error',
        signal: controller.signal,
      });

      const hadSession = this.mcpSessionId !== null;
      const sessionHeader = response.headers.get('mcp-session-id')?.trim();
      if (sessionHeader) this.mcpSessionId = sessionHeader;

      if (!response.ok) {
        const preview = await this.readErrorBodyPreview(response);
        this.recordErrorTail(preview);

        if (response.status === 404 && hadSession && phase !== 'initialize') {
          const err = this.failConnection(
            phase,
            `Remote MCP session expired (HTTP 404) during ${method}`,
            { kind: 'runtime_crash', notifyExit: true }
          );
          failPending(err);
          return;
        }

        const failureKind: ChildFailureKind =
          response.status === 401 || response.status === 403
            ? 'permission_or_quarantine'
            : response.status >= 500
              ? phase === 'initialize'
                ? 'child_exited_before_initialize'
                : 'runtime_crash'
              : 'json_rpc_error';

        if (phase === 'initialize' || response.status === 401 || response.status === 403) {
          const err = this.failConnection(
            phase,
            `Remote MCP server returned HTTP ${response.status} for ${method}`,
            { kind: failureKind, notifyExit: phase !== 'initialize' }
          );
          failPending(err);
          return;
        }

        failPending(
          this.requestFailure(
            phase,
            `Remote MCP server returned HTTP ${response.status} for ${method}`,
            { kind: failureKind, code: response.status }
          )
        );
        return;
      }

      const contentType = (response.headers.get('content-type') ?? '').toLowerCase();
      if (contentType.includes('text/event-stream')) {
        await this.consumePostSseResponse(id, method, response, phase);
        return;
      }

      const rawText = await this.readBoundedText(response, phase);
      if (!rawText.trim()) {
        if (this.transportMode === 'sse' && this.sseStreamActive) {
          // Response will arrive asynchronously on the active GET SSE stream.
          return;
        }
        failPending(
          this.protocolError(
            phase,
            `Remote MCP returned an empty HTTP ${response.status} body for ${method}.`
          )
        );
        return;
      }

      const ok = this.handleIncomingJsonPayload(rawText, phase);
      if (ok && this.pending.has(id) && !(this.transportMode === 'sse' && this.sseStreamActive)) {
        failPending(
          this.protocolError(
            phase,
            `Remote MCP response did not include a matching JSON-RPC result for ${method}.`
          )
        );
      }
    } catch (error) {
      const { timedOut, callerAborted } = state();
      if (timedOut || callerAborted || this.stopping) return;
      if (error instanceof ChildMcpError) {
        failPending(error);
        return;
      }
      const message = error instanceof Error ? error.message : String(error);
      if (phase === 'initialize') {
        failPending(
          this.failConnection('initialize', message, {
            ...(error instanceof Error ? { spawnError: error } : {}),
            notifyExit: false,
          })
        );
        return;
      }
      failPending(
        this.requestFailure(phase, message, {
          kind: classifyChildFailure(phase, { message }),
        })
      );
    }
  }

  private async consumePostSseResponse(
    id: number,
    method: string,
    response: Response,
    phase: ChildFailurePhase
  ): Promise<void> {
    const declaredLength = response.headers.get('content-length');
    if (declaredLength !== null && declaredLength.trim() !== '') {
      const numericLength = Number(declaredLength);
      if (Number.isFinite(numericLength) && numericLength > this.maxResponseBytes) {
        await response.body?.cancel().catch(() => {
          /* ignore */
        });
        throw this.oversizedPayloadError(
          phase,
          `Remote MCP SSE Content-Length (${numericLength}) exceeded ${this.maxResponseBytes} bytes.`
        );
      }
    }

    if (!response.body) {
      throw this.protocolError(phase, `Remote MCP returned empty SSE stream for ${method}.`);
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder('utf-8', { fatal: true });
    const parser = new SseEventParser();
    let totalBytes = 0;

    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        totalBytes += value.byteLength;
        this.transport.bytesReceived += value.byteLength;
        if (totalBytes > this.maxResponseBytes) {
          await reader.cancel().catch(() => {
            /* ignore */
          });
          throw this.oversizedPayloadError(
            phase,
            `Remote MCP SSE response exceeded ${this.maxResponseBytes} bytes.`
          );
        }

        let chunkText: string;
        try {
          chunkText = decoder.decode(value, { stream: true });
        } catch {
          await reader.cancel().catch(() => {
            /* ignore */
          });
          throw this.protocolError(phase, 'Remote MCP SSE response contained invalid UTF-8.');
        }

        for (const ev of parser.feed(chunkText)) {
          if (ev.event === 'message' && ev.data.trim().length > 0) {
            if (!this.handleIncomingJsonPayload(ev.data, phase)) {
              await reader.cancel().catch(() => {
                /* ignore */
              });
              return;
            }
            if (!this.pending.has(id)) {
              await reader.cancel().catch(() => {
                /* ignore */
              });
              return;
            }
          }
        }
      }

      const tail = decoder.decode();
      const remaining = [...(tail ? parser.feed(tail) : []), ...parser.finish()];
      for (const ev of remaining) {
        if (ev.event === 'message' && ev.data.trim().length > 0) {
          if (!this.handleIncomingJsonPayload(ev.data, phase)) return;
        }
      }

      if (this.pending.has(id)) {
        const pending = this.pending.get(id)!;
        this.pending.delete(id);
        pending.reject(
          this.protocolError(
            phase,
            `Remote MCP SSE stream ended before delivering a response for ${method}.`
          )
        );
      }
    } finally {
      reader.releaseLock();
    }
  }

  async listTools(
    timeoutOrOptions: number | ChildMcpRequestOptions = this.requestTimeoutMs
  ): Promise<ChildToolDescriptor[]> {
    const options =
      typeof timeoutOrOptions === 'number' ? { timeoutMs: timeoutOrOptions } : timeoutOrOptions;
    const timeoutMs = options.timeoutMs ?? this.requestTimeoutMs;
    if (!Number.isFinite(timeoutMs) || timeoutMs < 1) {
      throw new RangeError('timeoutMs must be a positive finite number.');
    }

    const deadline = performance.now() + timeoutMs;
    const tools: ChildToolDescriptor[] = [];
    const seenCursors = new Set<string>();
    let cursor: string | undefined;

    for (;;) {
      const remainingMs = Math.ceil(deadline - performance.now());
      if (remainingMs <= 0) {
        throw this.requestFailure('tools/list', 'child catalog discovery timed out', {
          timedOut: true,
        });
      }
      const res = (await this.request(
        'tools/list',
        cursor === undefined ? {} : { cursor },
        remainingMs,
        'tools/list',
        options.signal
      )) as { tools?: unknown; nextCursor?: unknown };
      if (
        !res ||
        !Array.isArray(res.tools) ||
        !res.tools.every(
          (tool): tool is ChildToolDescriptor =>
            Boolean(tool) &&
            typeof tool === 'object' &&
            typeof (tool as ChildToolDescriptor).name === 'string' &&
            (tool as ChildToolDescriptor).name.length > 0
        )
      ) {
        throw this.failConnection('tools/list', 'tools/list returned an invalid result.', {
          kind: 'tools_list_failure',
        });
      }
      tools.push(...res.tools);
      if (res.nextCursor === undefined) return tools;
      if (typeof res.nextCursor !== 'string' || res.nextCursor.length === 0) {
        throw this.failConnection('tools/list', 'tools/list returned an invalid nextCursor.', {
          kind: 'tools_list_failure',
        });
      }
      if (seenCursors.has(res.nextCursor)) {
        throw this.failConnection(
          'tools/list',
          `tools/list repeated cursor: ${res.nextCursor}`,
          { kind: 'tools_list_pagination_cycle' }
        );
      }
      seenCursors.add(res.nextCursor);
      cursor = res.nextCursor;
    }
  }

  async callTool(
    name: string,
    args: Record<string, unknown>,
    options: ChildMcpRequestOptions = {}
  ): Promise<unknown> {
    return this.request(
      'tools/call',
      { name, arguments: args },
      options.timeoutMs ?? this.requestTimeoutMs,
      'runtime',
      options.signal
    );
  }

  async ping(
    timeoutOrOptions: number | ChildMcpRequestOptions = this.heartbeatTimeoutMs
  ): Promise<unknown> {
    const options =
      typeof timeoutOrOptions === 'number' ? { timeoutMs: timeoutOrOptions } : timeoutOrOptions;
    return this.request(
      'ping',
      {},
      options.timeoutMs ?? this.heartbeatTimeoutMs,
      'runtime',
      options.signal
    );
  }

  isReady(): boolean {
    return this.initialized && !this.stopping && this.postEndpoint !== null;
  }

  protocolVersion(): string | null {
    return this.negotiatedProtocol;
  }

  supportsToolsListChanged(): boolean {
    return this.serverToolsListChanged;
  }

  sessionId(): string | null {
    return this.mcpSessionId;
  }

  pid(): number | undefined {
    return undefined;
  }

  diagnostic(): ChildMcpDiagnostic | null {
    return this.lastFailure ? { ...this.lastFailure, args: [...this.lastFailure.args] } : null;
  }

  transportStats(): ChildTransportStats {
    let pendingRequests = 0;
    let pendingHeartbeatRequests = 0;
    for (const pending of this.pending.values()) {
      if (pending.kind === 'heartbeat') pendingHeartbeatRequests += 1;
      else pendingRequests += 1;
    }
    return { ...this.transport, pendingRequests, pendingHeartbeatRequests };
  }

  stop(): void {
    const sessionToDelete = this.mcpSessionId;
    const deleteEndpoint = this.baseEndpoint;
    this.stopping = true;
    this.abortActiveResources();
    if (sessionToDelete && deleteEndpoint) {
      this.pendingStopPromise = this.deleteRemoteSession(
        deleteEndpoint,
        sessionToDelete,
        1_000
      );
    }
  }

  async stopAndWait(timeoutMs = 1_000): Promise<void> {
    if (!Number.isFinite(timeoutMs) || timeoutMs < 1) {
      throw new RangeError('timeoutMs must be a positive finite number.');
    }
    const sessionToDelete = this.mcpSessionId;
    const deleteEndpoint = this.baseEndpoint;
    const inflightDelete = this.pendingStopPromise;
    this.stopping = true;
    this.abortActiveResources();

    if (sessionToDelete && deleteEndpoint) {
      const task = this.deleteRemoteSession(deleteEndpoint, sessionToDelete, timeoutMs);
      this.pendingStopPromise = task;
      await task;
    } else if (inflightDelete) {
      await Promise.race([
        inflightDelete,
        new Promise<void>((resolveTimer) => setTimeout(resolveTimer, timeoutMs)),
      ]);
    }
  }

  private async deleteRemoteSession(
    endpoint: URL,
    sessionId: string,
    timeoutMs: number
  ): Promise<void> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const headers: Record<string, string> = {};
      for (const [key, value] of Object.entries(this.options.headers ?? {})) {
        headers[key] = value;
      }
      headers['Mcp-Session-Id'] = sessionId;
      if (this.negotiatedProtocol) {
        headers['MCP-Protocol-Version'] = this.negotiatedProtocol;
      }
      const response = await this.fetchImpl(endpoint.toString(), {
        method: 'DELETE',
        headers,
        redirect: 'error',
        signal: controller.signal,
      });
      await response.body?.cancel().catch(() => {
        /* ignore */
      });
    } catch {
      // Session DELETE is best-effort per Streamable HTTP MCP specification.
    } finally {
      clearTimeout(timer);
    }
  }

  private abortActiveResources(): void {
    this.clearHeartbeat();
    this.initialized = false;
    this.mcpSessionId = null;
    this.negotiatedProtocol = null;
    this.serverToolsListChanged = false;
    if (this.sseAbortController) {
      this.sseAbortController.abort(new Error('Child MCP client stopped.'));
      this.sseAbortController = null;
    }
    this.sseStreamActive = false;

    const stoppedError = abortError(undefined, 'Child MCP client stopped.');
    for (const pending of this.pending.values()) {
      pending.controller.abort(stoppedError);
      pending.reject(stoppedError);
    }
    this.pending.clear();
  }

  private clearHeartbeat(): void {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = null;
    this.heartbeatInFlight = false;
  }

  private startHeartbeat(): void {
    this.clearHeartbeat();
    if (this.heartbeatIntervalMs === 0) return;
    this.heartbeatTimer = setInterval(() => void this.runHeartbeat(), this.heartbeatIntervalMs);
    this.heartbeatTimer.unref();
  }

  private async runHeartbeat(): Promise<void> {
    if (!this.isReady() || this.stopping || this.heartbeatInFlight || this.pending.size > 0) {
      return;
    }
    this.heartbeatInFlight = true;
    this.transport.heartbeatsSent += 1;
    try {
      await this.dispatchRequest(
        'ping',
        {},
        this.heartbeatTimeoutMs,
        'runtime',
        undefined,
        'heartbeat'
      );
    } catch (error) {
      if (this.isReady() && !this.stopping) {
        const timedOut = error instanceof ChildMcpError && error.diagnostic.timedOut;
        this.failConnection('runtime', 'remote child MCP heartbeat did not complete successfully', {
          kind: 'heartbeat_timeout',
          ...(timedOut ? { timedOut: true } : {}),
          notifyExit: true,
        });
      }
    } finally {
      this.heartbeatInFlight = false;
    }
  }

  private connectionPhase(): ChildFailurePhase {
    if (this.stopping) return 'shutdown';
    return this.initialized ? 'runtime' : 'initialize';
  }

  private diagnosticFor(
    phase: ChildFailurePhase,
    message: string,
    options: {
      spawnError?: Error;
      timedOut?: boolean;
      kind?: ChildFailureKind;
    } = {}
  ): ChildMcpDiagnostic {
    const redactedMessage = this.redactText(message);
    const spawnErr = options.spawnError as NodeJS.ErrnoException | undefined;
    const kind =
      options.kind ??
      classifyChildFailure(phase, {
        message: redactedMessage,
        stderr: this.stderrTail,
        ...(options.timedOut !== undefined ? { timedOut: options.timedOut } : {}),
        ...(spawnErr?.code ? { code: spawnErr.code } : {}),
      });
    return {
      adapter: this.options.adapter,
      command: sanitizeChildMcpUrl(this.options.url),
      args: diagnosticHeaderArgs(this.transportMode, this.options.headers),
      cwd: this.options.cwd ?? process.cwd(),
      phase,
      kind,
      exitCode: null,
      signal: null,
      spawnError: this.redactText(spawnErr?.message ?? redactedMessage),
      stderrTail: this.stderrTail,
      timedOut: options.timedOut === true,
      remediation: httpRemediationFor(kind),
      occurredAt: new Date().toISOString(),
    };
  }

  private requestFailure(
    phase: ChildFailurePhase,
    message: string,
    options: {
      timedOut?: boolean;
      kind?: ChildFailureKind;
      code?: number;
      data?: unknown;
    } = {}
  ): ChildMcpRequestError {
    const redactedMessage = this.redactText(message);
    const diagnostic = this.diagnosticFor(phase, redactedMessage, {
      ...(options.timedOut !== undefined ? { timedOut: options.timedOut } : {}),
      ...(options.kind ? { kind: options.kind } : {}),
    });
    return new ChildMcpRequestError(
      `${this.options.adapter} adapter request failed during ${phase}: ${redactedMessage}`,
      diagnostic,
      options.code,
      options.data
    );
  }

  private failConnection(
    phase: ChildFailurePhase,
    message: string,
    options: {
      spawnError?: Error;
      timedOut?: boolean;
      kind?: ChildFailureKind;
      notifyExit?: boolean;
    } = {}
  ): ChildMcpError {
    const redactedMessage = this.redactText(message);
    const diagnostic = this.diagnosticFor(phase, redactedMessage, options);
    const wasInitialized = this.initialized;
    this.lastFailure = diagnostic;
    this.initialized = false;
    this.negotiatedProtocol = null;
    this.serverToolsListChanged = false;
    this.clearHeartbeat();
    if (this.sseAbortController) {
      this.sseAbortController.abort(new Error(redactedMessage));
      this.sseAbortController = null;
    }
    this.sseStreamActive = false;

    this.options.onDiagnostic?.(diagnostic);
    if (options.notifyExit === true || (options.notifyExit !== false && wasInitialized)) {
      this.options.onUnexpectedExit?.(diagnostic);
    }

    const error = new ChildMcpError(
      `${this.options.adapter} adapter failed during ${phase}: ${redactedMessage}`,
      diagnostic
    );
    for (const pending of this.pending.values()) {
      pending.controller.abort(error);
      pending.reject(error);
    }
    this.pending.clear();
    return error;
  }
}
