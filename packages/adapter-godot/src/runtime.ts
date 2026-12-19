import { createServer, Socket, type Server } from 'node:net';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { GodotAdapterConfig } from './types.js';

/**
 * Godot runtime-bridge adapter (Step 3 - RUN channel).
 *
 * This is the **RUN channel** of the Godot integration: it talks to a small
 * GDScript autoload ("runtime bridge") running *inside the live game* over a
 * line-delimited JSON TCP protocol. It is how the runtime read tier
 * (scene-tree inspection, performance metrics, logs/errors, eval, ...) reaches
 * the running process - the headless CLI channel cannot see runtime state.
 *
 * Wire protocol (newline-delimited JSON, one object per line):
 *   request : {"id": <n>, "op": "<name>", "params": { ... }}\n
 *   response: {"id": <n>, "ok": true,  "data": { ... }}\n
 *          or {"id": <n>, "ok": false, "error": "<message>"}\n
 *
 * Strict managed runtime (FFG1): a per-run secret authenticates a fresh
 * client/server nonce exchange, then MACs the exact request and response
 * bytes. A configured secret never falls back to the legacy plaintext wire.
 *
 * Design notes:
 *  - "Is the game running?" is a normal, recoverable state. A refused/closed
 *    connection returns a structured, actionable error (start the game with the
 *    FolderForge runtime bridge autoload enabled) instead of throwing.
 *  - One short-lived connection per call keeps the adapter stateless and robust:
 *    construction is cheap and there is no reconnect/queue bookkeeping to leak.
 *  - The bridge (GDScript addon, shipped separately) owns the semantics of each
 *    op; this adapter only frames requests and surfaces typed results.
 */

export interface GodotRuntimeResult<T> {
  ok: boolean;
  data?: T;
  error?: string;
}

export interface BridgeReadyInfo {
  port: number;
  auth: 'hmac' | 'legacy';
}

interface BridgeResponse {
  id: number;
  ok: boolean;
  data?: unknown;
  error?: unknown;
}

function isMatchingResponse(value: unknown, id: number): value is BridgeResponse {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const response = value as Record<string, unknown>;
  return response.id === id && typeof response.ok === 'boolean';
}

export const DEFAULT_GODOT_RUNTIME_PORT = 9090;
export const BRIDGE_READY_PREFIX = 'FOLDERFORGE_BRIDGE_READY';

const DEFAULT_HOST = '127.0.0.1';
const DEFAULT_TIMEOUT_MS = 10_000;
// Bound each wire frame (excluding the newline) on both request and response.
// Incoming bytes are checked before decoding/parsing; outgoing JSON is checked
// before connecting. This permits an existing 20 MiB PNG capture plus base64
// and JSON overhead. It is a per-message integrity guard, not a usage quota.
const MAX_FRAME_BYTES = 32 * 1024 * 1024;
const AUTH_HEX = /^[0-9a-f]{64}$/;
const AUTH_ERROR = 'Godot runtime authentication failed; use the matching current runtime bridge.';
const BRIDGE_READY_LINE_RE = /^FOLDERFORGE_BRIDGE_READY port=([1-9][0-9]{0,4}) auth=(hmac|legacy)$/;

const PORT_HOLD_WINDOW_MS = 5_000;
const recentlyAllocatedPorts = new Map<number, number>();

function pruneRecentPorts(now: number): void {
  for (const [port, allocatedAt] of recentlyAllocatedPorts) {
    if (now - allocatedAt > PORT_HOLD_WINDOW_MS) {
      recentlyAllocatedPorts.delete(port);
    }
  }
}

function closeServerQuietly(server: Server): Promise<void> {
  return new Promise((resolveClose) => {
    server.close(() => resolveClose());
  });
}

/**
 * Allocate a distinct free loopback TCP port (never returning the hardcoded
 * legacy default 9090 or any port in `excludePorts` / concurrent allocations).
 */
export async function allocateFreeLoopbackPort(
  options: { excludePorts?: ReadonlySet<number>; host?: string } = {}
): Promise<number> {
  const host = options.host ?? DEFAULT_HOST;
  const exclude = options.excludePorts;
  const heldServers: Server[] = [];

  try {
    for (let attempt = 0; attempt < 32; attempt += 1) {
      const server = createServer((socket) => socket.destroy());
      await new Promise<void>((resolveListen, rejectListen) => {
        server.once('error', rejectListen);
        server.listen({ host, port: 0, exclusive: true }, () => {
          server.off('error', rejectListen);
          resolveListen();
        });
      });
      heldServers.push(server);

      const address = server.address();
      if (!address || typeof address === 'string') {
        throw new Error('Failed to resolve ephemeral loopback TCP port.');
      }
      const candidate = address.port;
      const now = Date.now();
      pruneRecentPorts(now);

      if (
        candidate >= 1024 &&
        candidate <= 65535 &&
        candidate !== DEFAULT_GODOT_RUNTIME_PORT &&
        !exclude?.has(candidate) &&
        !recentlyAllocatedPorts.has(candidate)
      ) {
        recentlyAllocatedPorts.set(candidate, now);
        return candidate;
      }
      // Keep colliding server bound until the next iteration obtains a distinct OS port.
    }
    throw new Error('Could not allocate a non-colliding loopback TCP port after 32 attempts.');
  } finally {
    await Promise.all(heldServers.map((srv) => closeServerQuietly(srv)));
  }
}

/**
 * Parse the structured readiness marker emitted by `runtime_bridge.gd`:
 * `FOLDERFORGE_BRIDGE_READY port=<actual_port> auth=<hmac|legacy>`
 */
export function parseBridgeReadyLine(output: string): BridgeReadyInfo | null {
  let latest: BridgeReadyInfo | null = null;
  for (const rawLine of output.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    const match = BRIDGE_READY_LINE_RE.exec(trimmed);
    if (!match) continue;
    const port = Number(match[1]);
    const auth = match[2] as 'hmac' | 'legacy';
    if (Number.isInteger(port) && port >= 1 && port <= 65535) {
      latest = { port, auth };
    }
  }
  return latest;
}

export function computeBridgeMac(
  secret: string,
  label: 'challenge' | 'request' | 'response',
  clientNonce: string,
  serverNonce: string,
  payload?: Buffer | string
): string {
  return mac(secret, label, clientNonce, serverNonce, payload);
}

function mac(
  secret: string,
  label: string,
  client: string,
  server: string,
  payload?: Buffer | string
): string {
  const hmac = createHmac('sha256', secret).update(`FFG1 ${label} ${client} ${server}\n`);
  if (payload !== undefined) hmac.update(payload);
  return hmac.digest('hex');
}

function equalMac(actual: string, expected: string): boolean {
  return (
    AUTH_HEX.test(actual) &&
    timingSafeEqual(Buffer.from(actual, 'hex'), Buffer.from(expected, 'hex'))
  );
}

export class GodotRuntime {
  private readonly host: string;
  private readonly port: number;

  constructor(
    config: Pick<GodotAdapterConfig, 'runtimePort'>,
    host: string = DEFAULT_HOST,
    /** undefined explicitly selects legacy mode; null denies retired managed calls. */
    private readonly authSecret?: string | null,
    private readonly runCurrent?: () => boolean,
    /** Server-private broker revalidation for a managed authenticated exchange. */
    private readonly revalidateAuthority?: () => Promise<void>
  ) {
    this.host = host;
    this.port = config.runtimePort;
  }

  get runtimePort(): number {
    return this.port;
  }

  /** True if a runtime bridge replies to ping with a matching explicit success. */
  async isRunning(): Promise<boolean> {
    const res = await this.send('ping', {}, 2_000);
    return res.ok;
  }

  // -- runtime read tier (Step 3) --------------------------------------------

  /** Snapshot the live scene tree (optionally bounded by depth). */
  getSceneTree(maxDepth?: number): Promise<GodotRuntimeResult<unknown>> {
    return this.send('get_scene_tree', maxDepth === undefined ? {} : { maxDepth });
  }

  /** Inspect a single node's class, properties, and children by NodePath. */
  getNodeInfo(path: string): Promise<GodotRuntimeResult<unknown>> {
    return this.send('get_node_info', { path });
  }

  /** Snapshot the live Control/UI tree. */
  getUi(): Promise<GodotRuntimeResult<unknown>> {
    return this.send('get_ui', {});
  }

  /** Performance metrics (fps, frame time, memory, object/node counts, ...). */
  performance(): Promise<GodotRuntimeResult<unknown>> {
    return this.send('performance', {});
  }

  /** Pause or resume the running game (transient, reversible -> MEDIUM). */
  pause(paused: boolean): Promise<GodotRuntimeResult<unknown>> {
    return this.send('pause', { paused });
  }

  /** Ask the game to advance/idle for `seconds` and acknowledge. */
  wait(seconds: number): Promise<GodotRuntimeResult<unknown>> {
    return this.send('wait', { seconds });
  }

  /** List node paths currently in a SceneTree group. */
  getNodesInGroup(group: string): Promise<GodotRuntimeResult<unknown>> {
    return this.send('get_nodes_in_group', { group });
  }

  /** Find node paths whose class matches `className`. */
  findNodesByClass(className: string): Promise<GodotRuntimeResult<unknown>> {
    return this.send('find_nodes_by_class', { className });
  }

  /** Drain the captured engine error buffer. */
  getErrors(): Promise<GodotRuntimeResult<unknown>> {
    return this.send('get_errors', {});
  }

  /** Tail the captured engine log (optionally the last `lines`). */
  getLogs(lines?: number): Promise<GodotRuntimeResult<unknown>> {
    return this.send('get_logs', lines === undefined ? {} : { lines });
  }

  /** Evaluate an arbitrary GDScript expression in the running game (CRITICAL). */
  evaluate(code: string): Promise<GodotRuntimeResult<unknown>> {
    return this.send('eval', { code });
  }

  // -- transport -------------------------------------------------------------

  /**
   * Open a short-lived TCP connection, send one request line, and resolve with
   * the first matching response line. Connection/timeout failures resolve to a
   * structured "not running" error rather than rejecting.
   */
  send(
    op: string,
    params: Record<string, unknown>,
    timeoutMs: number = DEFAULT_TIMEOUT_MS
  ): Promise<GodotRuntimeResult<unknown>> {
    const secret = this.authSecret;
    if (this.runCurrent && !this.runCurrent()) {
      return Promise.resolve({ ok: false, error: 'Managed Godot run is no longer current.' });
    }
    if (
      secret !== undefined &&
      (secret === null || !AUTH_HEX.test(secret) || this.host !== DEFAULT_HOST)
    ) {
      return Promise.resolve({ ok: false, error: AUTH_ERROR });
    }
    if (!Number.isInteger(this.port) || this.port < 1 || this.port > 65535) {
      return Promise.resolve({
        ok: false,
        error: `No running Godot game found on ${this.host}:${this.port}. Start the game with the FolderForge runtime bridge autoload enabled, then retry.`,
      });
    }
    const clientNonce = secret === undefined ? '' : randomBytes(32).toString('hex');
    let serverNonce = '';
    let responseMac = '';
    let phase: 'legacy' | 'challenge' | 'response-mac' | 'response' =
      secret === undefined ? 'legacy' : 'challenge';
    const id = Math.floor(Math.random() * 1e9);
    let request: string;
    try {
      request = JSON.stringify({ id, op, params });
    } catch {
      // Serialize before the connection callback so malformed params cannot
      // throw asynchronously or leak their contents into a runtime error.
      return Promise.resolve({ ok: false, error: 'Could not serialize Godot runtime request' });
    }
    if (Buffer.byteLength(request, 'utf8') > MAX_FRAME_BYTES) {
      return Promise.resolve({
        ok: false,
        error: `Godot runtime request frame exceeds ${MAX_FRAME_BYTES} bytes (${op})`,
      });
    }

    return new Promise((resolvePromise) => {
      const socket = new Socket();
      let frame = Buffer.alloc(0);
      let frameBytes = 0;
      const decoder = new TextDecoder('utf-8', { fatal: true });
      let settled = false;
      let awaitingAuthority: 'dispatch' | 'response' | undefined;
      const revalidate = secret === undefined ? undefined : this.revalidateAuthority;

      const finish = (res: GodotRuntimeResult<unknown>): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        socket.destroy();
        resolvePromise(res);
      };

      const timer = setTimeout(
        () =>
          finish({
            ok: false,
            error:
              awaitingAuthority === 'response'
                ? `Godot runtime authority check timed out after request dispatch: ${op}; operation outcome may be uncertain. Do not retry automatically.`
                : `Godot runtime request timed out: ${op}`,
          }),
        timeoutMs
      );

      // A broker lookup can outlive the socket, deadline or run. Never send
      // or release a result after one of those boundaries changes. The
      // synchronous retirement check also covers changes during the await.
      const continueWithAuthority = (afterDispatch: boolean, next: () => void): void => {
        const stillCurrent = (): boolean => {
          if (settled) return false;
          if (this.runCurrent && !this.runCurrent()) {
            finish({
              ok: false,
              error: afterDispatch
                ? 'Managed Godot run retired after request dispatch; operation outcome may be uncertain. Do not retry automatically.'
                : 'Managed Godot run retired before request dispatch.',
            });
            return false;
          }
          return true;
        };
        if (!stillCurrent()) return;
        if (!revalidate) {
          next();
          return;
        }
        void (async () => {
          try {
            await revalidate();
          } catch {
            finish({
              ok: false,
              error: afterDispatch
                ? 'Managed Godot authority unavailable after request dispatch; operation outcome may be uncertain. Do not retry automatically.'
                : 'Managed Godot authority unavailable before request dispatch.',
            });
            return;
          }
          if (stillCurrent()) next();
        })();
      };

      socket.on('connect', () => {
        socket.write(secret === undefined ? `${request}\n` : `FFG1 HELLO ${clientNonce}\n`);
      });

      socket.on('data', (chunk: Buffer) => {
        if (settled || awaitingAuthority === 'response') return;
        // A valid response cannot arrive before the request is dispatched.
        if (awaitingAuthority === 'dispatch') {
          finish({ ok: false, error: AUTH_ERROR });
          return;
        }
        let offset = 0;
        while (offset < chunk.length) {
          const nl = chunk.indexOf(0x0a, offset);
          const end = nl === -1 ? chunk.length : nl;
          const needed = frameBytes + end - offset;
          if ((phase === 'challenge' || phase === 'response-mac') && needed > 256) {
            finish({ ok: false, error: AUTH_ERROR });
            return;
          }
          if (needed > MAX_FRAME_BYTES) {
            finish({
              ok: false,
              error: `Godot runtime response frame exceeds ${MAX_FRAME_BYTES} bytes (${op})`,
            });
            return;
          }
          if (needed > frame.length) {
            // Geometric growth avoids repeatedly copying an entire partial
            // response on each TCP chunk; allocated capacity stays bounded.
            const grown = Buffer.allocUnsafe(
              Math.min(MAX_FRAME_BYTES, Math.max(4096, needed, frame.length * 2))
            );
            frame.copy(grown, 0, 0, frameBytes);
            frame = grown;
          }
          chunk.copy(frame, frameBytes, offset, end);
          frameBytes = needed;
          if (nl === -1) return; // incomplete frames never reach the parser
          offset = nl + 1;
          const bytes = frame.subarray(0, frameBytes);
          frameBytes = 0;
          // Authenticate the exact bytes, not a parse-and-reserialize
          // approximation. No operation is sent before the server proves its
          // run key; an invalid proof or payload cannot trigger a retry.
          if (secret !== undefined && secret !== null && phase !== 'legacy') {
            if (phase === 'challenge') {
              const match = /^FFG1 CHALLENGE ([0-9a-f]{64}) ([0-9a-f]{64})$/.exec(
                bytes.toString('latin1')
              );
              const nonce = match?.[1];
              const proof = match?.[2];
              if (
                !nonce ||
                !proof ||
                !equalMac(proof, mac(secret, 'challenge', clientNonce, nonce))
              ) {
                finish({ ok: false, error: AUTH_ERROR });
                return;
              }
              const dispatch = (): void => {
                awaitingAuthority = undefined;
                serverNonce = nonce;
                phase = 'response-mac';
                socket.write(
                  `FFG1 REQUEST ${mac(secret, 'request', clientNonce, serverNonce, request)}\n${request}\n`
                );
              };
              if (revalidate) {
                // Do not let extra pipelined data advance the parser while
                // authority is in flight. Only the challenge is valid here.
                if (offset < chunk.length) {
                  finish({ ok: false, error: AUTH_ERROR });
                  return;
                }
                awaitingAuthority = 'dispatch';
                continueWithAuthority(false, dispatch);
                return;
              }
              continueWithAuthority(false, dispatch);
              if (settled) return;
              continue;
            }
            if (phase === 'response-mac') {
              const match = /^FFG1 RESPONSE ([0-9a-f]{64})$/.exec(bytes.toString('latin1'));
              const proof = match?.[1];
              if (!proof) {
                finish({ ok: false, error: AUTH_ERROR });
                return;
              }
              responseMac = proof;
              phase = 'response';
              continue;
            }
            if (!equalMac(responseMac, mac(secret, 'response', clientNonce, serverNonce, bytes))) {
              finish({ ok: false, error: AUTH_ERROR });
              return;
            }
          }
          let msg: unknown;
          try {
            const line = decoder.decode(bytes).trim();
            if (!line) throw new Error('empty frame');
            msg = JSON.parse(line);
          } catch {
            if (phase === 'response') {
              finish({ ok: false, error: AUTH_ERROR });
              return;
            }
            continue; // ignore malformed UTF-8/JSON, not replacement characters
          }
          // Only a response with the exact request ID and an explicit boolean
          // outcome can settle the operation.
          if (!isMatchingResponse(msg, id)) {
            if (phase === 'response') {
              finish({ ok: false, error: AUTH_ERROR });
              return;
            }
            continue;
          }
          const result =
            msg.ok === false
              ? {
                  ok: false,
                  error:
                    typeof msg.error === 'string' ? msg.error : `Godot runtime op failed: ${op}`,
                }
              : { ok: true, data: msg.data ?? null };
          if (revalidate) {
            // The exact response is authenticated and parsed. Closing the
            // socket now prevents another frame from racing this result; the
            // independent deadline remains active through the broker check.
            awaitingAuthority = 'response';
            socket.destroy();
          }
          continueWithAuthority(true, () => finish(result));
          return;
        }
      });

      socket.on('error', () => {
        if (awaitingAuthority === 'response') return;
        finish({
          ok: false,
          error:
            `No running Godot game found on ${this.host}:${this.port}. Start the game ` +
            `with the FolderForge runtime bridge autoload enabled, then retry.`,
        });
      });

      socket.on('close', () => {
        if (awaitingAuthority === 'response') return;
        finish({
          ok: false,
          error:
            `Godot runtime connection closed before a response (${op}). Is the game ` +
            `still running with the runtime bridge enabled?`,
        });
      });

      socket.connect(this.port, this.host);
    });
  }
}
