import { realpathSync } from 'node:fs';
import * as http from 'node:http';
import * as https from 'node:https';
import * as net from 'node:net';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export interface LocaltunnelCliOptions {
  port: number;
  server: string;
  subdomain?: string;
}

export interface LocaltunnelAllocation {
  id: string;
  port: number;
  max_conn_count: number;
  url: string;
}

export interface LocaltunnelBridgeHandle {
  allocation: LocaltunnelAllocation;
  close: () => Promise<void>;
}

const DEFAULT_LOCALTUNNEL_SERVER = 'https://localtunnel.me';
const ALLOCATION_TIMEOUT_MS = 15_000;
const MAX_ALLOCATION_REDIRECTS = 4;
const KEEP_ALIVE_INITIAL_DELAY_MS = 20_000;
const DEFAULT_POOL_CONCURRENCY = 6;
const MAX_POOL_CONCURRENCY = 8;
const REDIRECT_CODES = new Set<number>([301, 302, 303, 307, 308]);

/**
 * Parses CLI arguments (`--port`, `--server`, `--subdomain`) for `localtunnel-bridge`.
 */
export function parseCliArgs(argv: readonly string[]): LocaltunnelCliOptions {
  let port: number | undefined;
  let server =
    process.env['FOLDERFORGE_LOCALTUNNEL_SERVER']?.trim() || DEFAULT_LOCALTUNNEL_SERVER;
  let subdomain: string | undefined;

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === undefined) {
      continue;
    }

    if (token === '--port' || token === '-p') {
      const next = argv[i + 1];
      if (next === undefined) {
        throw new Error('Missing value after --port');
      }
      port = Number.parseInt(next, 10);
      i += 1;
      continue;
    }

    if (token.startsWith('--port=')) {
      port = Number.parseInt(token.slice('--port='.length), 10);
      continue;
    }

    if (token === '--server' || token === '-s') {
      const next = argv[i + 1];
      if (next === undefined || next.trim().length === 0) {
        throw new Error('Missing value after --server');
      }
      server = next.trim();
      i += 1;
      continue;
    }

    if (token.startsWith('--server=')) {
      const val = token.slice('--server='.length).trim();
      if (val.length === 0) {
        throw new Error('Empty value in --server=');
      }
      server = val;
      continue;
    }

    if (token === '--subdomain') {
      const next = argv[i + 1];
      if (next === undefined) {
        throw new Error('Missing value after --subdomain');
      }
      const trimmed = next.trim();
      if (trimmed.length > 0) {
        subdomain = trimmed;
      }
      i += 1;
      continue;
    }

    if (token.startsWith('--subdomain=')) {
      const trimmed = token.slice('--subdomain='.length).trim();
      if (trimmed.length > 0) {
        subdomain = trimmed;
      }
      continue;
    }
  }

  if (port === undefined || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('Required argument --port <1..65535> is missing or invalid.');
  }

  return {
    port,
    server,
    ...(subdomain !== undefined ? { subdomain } : {}),
  };
}

function buildAllocationEndpoint(serverBaseUrl: string, subdomain?: string): URL {
  const trimmedBase = serverBaseUrl.trim().replace(/\/+$/, '');
  const endpointStr =
    subdomain !== undefined && subdomain.length > 0
      ? `${trimmedBase}/${encodeURIComponent(subdomain)}`
      : `${trimmedBase}/?new`;
  return new URL(endpointStr);
}

/**
 * Requests a new tunnel port and URL allocation from a `localtunnel`-compatible server.
 */
export function requestLocaltunnelAllocation(
  serverBaseUrl: string,
  subdomain?: string,
  timeoutMs: number = ALLOCATION_TIMEOUT_MS,
): Promise<LocaltunnelAllocation> {
  return new Promise<LocaltunnelAllocation>((resolvePromise, rejectPromise) => {
    let settled = false;
    let activeReq: http.ClientRequest | undefined;

    const fail = (err: Error): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(overallTimer);
      if (activeReq && !activeReq.destroyed) {
        activeReq.destroy();
      }
      rejectPromise(err);
    };

    const overallTimer = setTimeout(() => {
      fail(new Error(`Timed out after ${timeoutMs}ms requesting tunnel from ${serverBaseUrl}`));
    }, timeoutMs);

    let initialUrl: URL;
    try {
      initialUrl = buildAllocationEndpoint(serverBaseUrl, subdomain);
    } catch (err: unknown) {
      clearTimeout(overallTimer);
      rejectPromise(
        err instanceof Error ? err : new Error(`Invalid --server URL: ${serverBaseUrl}`),
      );
      return;
    }

    const fetchStep = (targetUrl: URL, redirectsLeft: number): void => {
      if (settled) {
        return;
      }

      const transport =
        targetUrl.protocol === 'https:'
          ? https
          : targetUrl.protocol === 'http:'
            ? http
            : undefined;

      if (transport === undefined) {
        fail(new Error(`Unsupported protocol "${targetUrl.protocol}" for localtunnel server`));
        return;
      }

      const req = transport.get(
        targetUrl,
        {
          headers: {
            Accept: 'application/json',
            'User-Agent': 'FolderForge-Tunnel/3.2',
          },
          timeout: timeoutMs,
        },
        (res) => {
          const statusCode = res.statusCode ?? 0;
          const location = res.headers['location'];

          if (REDIRECT_CODES.has(statusCode) && typeof location === 'string') {
            res.resume();
            if (redirectsLeft <= 0) {
              fail(new Error(`Too many redirects requesting ${initialUrl.toString()}`));
              return;
            }
            let nextUrl: URL;
            try {
              nextUrl = new URL(location, targetUrl);
            } catch {
              fail(new Error(`Invalid redirect URL "${location}"`));
              return;
            }
            fetchStep(nextUrl, redirectsLeft - 1);
            return;
          }

          const chunks: Buffer[] = [];
          res.on('data', (chunk: Buffer | string) => {
            chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
          });

          res.on('error', (resErr: Error) => {
            fail(resErr);
          });

          res.on('end', () => {
            const rawBody = Buffer.concat(chunks).toString('utf8');
            if (statusCode < 200 || statusCode >= 300) {
              fail(
                new Error(
                  `Localtunnel server returned HTTP ${statusCode}: ${rawBody.slice(0, 240)}`,
                ),
              );
              return;
            }

            let parsed: unknown;
            try {
              parsed = JSON.parse(rawBody);
            } catch {
              fail(new Error(`Invalid JSON from localtunnel server: ${rawBody.slice(0, 240)}`));
              return;
            }

            if (typeof parsed !== 'object' || parsed === null) {
              fail(new Error('Localtunnel server returned a non-object JSON payload.'));
              return;
            }

            const record = parsed as Record<string, unknown>;
            const assignedPort =
              typeof record['port'] === 'number'
                ? record['port']
                : typeof record['port'] === 'string'
                  ? Number.parseInt(record['port'], 10)
                  : NaN;
            const assignedUrl = typeof record['url'] === 'string' ? record['url'].trim() : '';
            const assignedId = typeof record['id'] === 'string' ? record['id'] : '';
            const rawMaxConn =
              typeof record['max_conn_count'] === 'number'
                ? record['max_conn_count']
                : DEFAULT_POOL_CONCURRENCY;

            if (!Number.isInteger(assignedPort) || assignedPort < 1 || assignedPort > 65535) {
              fail(
                new Error(`Localtunnel server returned invalid assigned port "${String(record['port'])}".`),
              );
              return;
            }

            if (!assignedUrl.startsWith('http://') && !assignedUrl.startsWith('https://')) {
              fail(new Error(`Localtunnel server returned invalid tunnel URL "${assignedUrl}".`));
              return;
            }

            const normalizedMaxConn =
              Number.isInteger(rawMaxConn) && rawMaxConn > 0
                ? rawMaxConn
                : DEFAULT_POOL_CONCURRENCY;

            if (!settled) {
              settled = true;
              clearTimeout(overallTimer);
              resolvePromise({
                id: assignedId,
                port: assignedPort,
                max_conn_count: normalizedMaxConn,
                url: assignedUrl,
              });
            }
          });
        },
      );

      activeReq = req;

      req.on('timeout', () => {
        req.destroy(new Error(`Request timeout after ${timeoutMs}ms contacting ${targetUrl.toString()}`));
      });

      req.on('error', (reqErr: Error) => {
        fail(reqErr);
      });
    };

    fetchStep(initialUrl, MAX_ALLOCATION_REDIRECTS);
  });
}

/**
 * Establishes and maintains a self-replenishing pool of reverse TCP relay sockets
 * between the allocated `localtunnel` server port and `127.0.0.1:<localPort>`.
 */
export async function startLocaltunnelBridge(
  options: LocaltunnelCliOptions,
  onTunnelReady?: (url: string, allocation: LocaltunnelAllocation) => void,
): Promise<LocaltunnelBridgeHandle> {
  const serverUrl = new URL(options.server.trim());
  const serverHostname = serverUrl.hostname.replace(/^\[|\]$/g, '');
  const allocation = await requestLocaltunnelAllocation(options.server, options.subdomain);

  const targetPoolSize = Math.max(
    1,
    Math.min(allocation.max_conn_count || DEFAULT_POOL_CONCURRENCY, MAX_POOL_CONCURRENCY),
  );

  const idleSockets = new Set<net.Socket>();
  const allSockets = new Set<net.Socket>();
  const pendingTimers = new Set<ReturnType<typeof setTimeout>>();

  let connectingCount = 0;
  let consecutiveFailures = 0;
  let announcedReady = false;
  let shuttingDown = false;

  const scheduleReplenish = (delayMs: number): void => {
    if (shuttingDown) {
      return;
    }
    const timer = setTimeout(() => {
      pendingTimers.delete(timer);
      replenishPool();
    }, delayMs);
    pendingTimers.add(timer);
  };

  const bridgeRemoteToLocal = (remoteSocket: net.Socket, initialChunk: Buffer): void => {
    remoteSocket.pause();
    remoteSocket.setNoDelay(true);

    const localSocket = net.connect({
      host: '127.0.0.1',
      port: options.port,
      noDelay: true,
    });
    allSockets.add(localSocket);

    let localConnected = false;

    const cleanupPair = (): void => {
      allSockets.delete(localSocket);
      allSockets.delete(remoteSocket);
      if (!localSocket.destroyed) {
        localSocket.destroy();
      }
      if (!remoteSocket.destroyed) {
        remoteSocket.destroy();
      }
      replenishPool();
    };

    localSocket.once('connect', () => {
      localConnected = true;
      if (shuttingDown || remoteSocket.destroyed) {
        cleanupPair();
        return;
      }

      localSocket.write(initialChunk);
      remoteSocket.pipe(localSocket);
      localSocket.pipe(remoteSocket);
      remoteSocket.resume();
    });

    localSocket.on('error', () => {
      if (!localConnected && !remoteSocket.destroyed && remoteSocket.writable) {
        const body = 'Bad Gateway: local service unavailable\n';
        const response =
          'HTTP/1.1 502 Bad Gateway\r\n' +
          'Content-Type: text/plain; charset=utf-8\r\n' +
          `Content-Length: ${Buffer.byteLength(body)}\r\n` +
          'Connection: close\r\n\r\n' +
          body;
        remoteSocket.end(response);
      }
      cleanupPair();
    });

    localSocket.once('close', cleanupPair);
    remoteSocket.once('close', cleanupPair);
    remoteSocket.on('error', cleanupPair);
  };

  const openTunnelSocket = (): void => {
    if (shuttingDown) {
      return;
    }

    connectingCount += 1;
    let markedConnected = false;
    let claimedForRequest = false;

    const remoteSocket = net.connect({
      host: serverHostname,
      port: allocation.port,
    });
    allSockets.add(remoteSocket);
    remoteSocket.setKeepAlive(true, KEEP_ALIVE_INITIAL_DELAY_MS);

    const onPreRequestData = (firstChunk: Buffer | string): void => {
      if (shuttingDown || claimedForRequest) {
        return;
      }
      claimedForRequest = true;
      idleSockets.delete(remoteSocket);

      // Immediately open a replacement idle socket so concurrent HTTP requests never starve.
      replenishPool();

      const buf = Buffer.isBuffer(firstChunk) ? firstChunk : Buffer.from(firstChunk);
      bridgeRemoteToLocal(remoteSocket, buf);
    };

    remoteSocket.once('connect', () => {
      connectingCount = Math.max(0, connectingCount - 1);
      if (shuttingDown) {
        remoteSocket.destroy();
        return;
      }

      markedConnected = true;
      consecutiveFailures = 0;
      idleSockets.add(remoteSocket);

      if (!announcedReady) {
        announcedReady = true;
        if (onTunnelReady !== undefined) {
          onTunnelReady(allocation.url, allocation);
        }
      }

      remoteSocket.once('data', onPreRequestData);
      replenishPool();
    });

    remoteSocket.on('error', () => {
      if (!markedConnected) {
        connectingCount = Math.max(0, connectingCount - 1);
        consecutiveFailures += 1;
      }
      remoteSocket.removeListener('data', onPreRequestData);
      idleSockets.delete(remoteSocket);
      allSockets.delete(remoteSocket);
      if (!remoteSocket.destroyed) {
        remoteSocket.destroy();
      }
      if (!shuttingDown && !claimedForRequest) {
        const backoffMs = Math.min(2_000, 150 * Math.pow(2, Math.min(consecutiveFailures, 4)));
        scheduleReplenish(backoffMs);
      }
    });

    remoteSocket.once('close', () => {
      remoteSocket.removeListener('data', onPreRequestData);
      const wasIdle = idleSockets.delete(remoteSocket);
      allSockets.delete(remoteSocket);
      if (!shuttingDown && wasIdle && !claimedForRequest) {
        scheduleReplenish(50);
      }
    });
  };

  function replenishPool(): void {
    if (shuttingDown) {
      return;
    }
    const needed = targetPoolSize - (idleSockets.size + connectingCount);
    for (let i = 0; i < needed; i += 1) {
      openTunnelSocket();
    }
  }

  await new Promise<void>((resolveReady, rejectReady) => {
    const initialTimeout = setTimeout(() => {
      if (!announcedReady) {
        void closeBridge().finally(() => {
          rejectReady(
            new Error(
              `Timed out connecting TCP relay pool to ${serverHostname}:${allocation.port}`,
            ),
          );
        });
      }
    }, ALLOCATION_TIMEOUT_MS);
    pendingTimers.add(initialTimeout);

    const wrappedReady = onTunnelReady;
    onTunnelReady = (url: string, alloc: LocaltunnelAllocation): void => {
      clearTimeout(initialTimeout);
      pendingTimers.delete(initialTimeout);
      if (wrappedReady !== undefined) {
        wrappedReady(url, alloc);
      }
      resolveReady();
    };

    replenishPool();
  });

  async function closeBridge(): Promise<void> {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;

    for (const timer of pendingTimers) {
      clearTimeout(timer);
    }
    pendingTimers.clear();
    idleSockets.clear();

    for (const sock of allSockets) {
      if (!sock.destroyed) {
        sock.destroy();
      }
    }
    allSockets.clear();
  }

  return {
    allocation,
    close: closeBridge,
  };
}

function realpathSafe(targetPath: string): string {
  try {
    return realpathSync(targetPath);
  } catch {
    return resolve(targetPath);
  }
}

function isExecutedDirectly(): boolean {
  const entryArg = process.argv[1];
  if (entryArg === undefined) {
    return false;
  }
  const resolvedEntry = realpathSafe(resolve(entryArg));
  const resolvedModule = realpathSafe(fileURLToPath(import.meta.url));
  return resolvedEntry === resolvedModule;
}

async function runCli(): Promise<void> {
  let cliOptions: LocaltunnelCliOptions;
  try {
    cliOptions = parseCliArgs(process.argv.slice(2));
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    process.stderr.write(`localtunnel-bridge argument error: ${msg}\n`);
    process.exit(1);
    return;
  }

  let activeHandle: LocaltunnelBridgeHandle | undefined;
  let exiting = false;

  const gracefulShutdown = (): void => {
    if (exiting) {
      return;
    }
    exiting = true;
    const finish = (): never => process.exit(0);
    if (activeHandle !== undefined) {
      void activeHandle.close().finally(finish);
    } else {
      finish();
    }
  };

  process.on('SIGINT', gracefulShutdown);
  process.on('SIGTERM', gracefulShutdown);

  try {
    activeHandle = await startLocaltunnelBridge(cliOptions, (url) => {
      process.stdout.write(`LOCALTUNNEL_URL=${url}\n`);
    });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    process.stderr.write(`localtunnel-bridge error: ${msg}\n`);
    process.exit(1);
  }
}

if (isExecutedDirectly()) {
  void runCli();
}
