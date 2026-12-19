import { createServer, request as httpRequest, type Server, type ServerResponse } from "node:http";
import { lstatSync, realpathSync } from "node:fs";
import { timingSafeEqual } from "node:crypto";
import { isAbsolute, relative, resolve, sep } from "node:path";
import type { OAuthHttpAuthConfig } from "../core/types.js";
import {
  buildBearerChallenge,
  createOAuthRuntime,
  type OAuthRuntime,
} from "../server/auth/oauth.js";
import { AdmissionError, FairProjectScheduler, type FairSchedulingOptions } from "./fair-scheduler.js";

export const ALLOWED_WORKER_PRESETS = [
  "vibe", "vibe-lite", "readonly", "full", "unrestricted", "godot", "adaptive",
] as const;
export type WorkerToolPreset = typeof ALLOWED_WORKER_PRESETS[number];

export const ALLOWED_WORKER_POLICY_MODES = [
  "readonly", "safe", "dev", "danger",
] as const;
export type WorkerPolicyMode = typeof ALLOWED_WORKER_POLICY_MODES[number];

export function isWorkerToolPreset(value: unknown): value is WorkerToolPreset {
  return typeof value === "string" && (ALLOWED_WORKER_PRESETS as readonly string[]).includes(value);
}

export function isWorkerPolicyMode(value: unknown): value is WorkerPolicyMode {
  return typeof value === "string" && (ALLOWED_WORKER_POLICY_MODES as readonly string[]).includes(value);
}

export interface ProjectSpec {
  id: string;
  root: string;
  /** Canonical dev:ino identity assigned by the trusted gateway; never from user manifests. */
  rootIdentity?: string;
  /** Optional owner-manifest tool preset forwarded to the worker (never from repo YAML). */
  toolsPreset?: WorkerToolPreset;
  /** Optional owner-manifest policy mode forwarded to the worker (never from repo YAML). */
  policyMode?: WorkerPolicyMode;
}
export interface ProjectWorker {
  port: number;
  token: string;
  close(): Promise<void>;
  onExit?(callback: () => void): void;
}
export type ProjectWorkerFactory = (project: ProjectSpec) => Promise<ProjectWorker>;
export interface ProjectGatewayOptions {
  parentRoot: string;
  projects: ProjectSpec[];
  host: "127.0.0.1" | "::1";
  port: number;
  /** Static 32+ byte bearer token; required unless OAuth 2.1 (`oauth` or `oauthRuntime`) is configured. */
  token?: string;
  /** Optional OAuth 2.1 resource-server configuration (RFC 9728 + JWT access token verification). */
  oauth?: OAuthHttpAuthConfig;
  /** Injectable OAuth runtime for deterministic tests. */
  oauthRuntime?: OAuthRuntime;
  sessionTtlMs?: number;
  maxBodyBytes?: number;
  /** Separate bounded ceiling for long-lived GET SSE listeners so they cannot starve POST/DELETE slots. */
  maxSseStreams?: number;
  /** Independently bounded live concurrency and retained queue resources. */
  scheduling?: FairSchedulingOptions;
}
export interface ProjectGateway {
  server: Server;
  snapshot(): ReturnType<FairProjectScheduler["snapshot"]>;
  close(): Promise<void>;
}
const PROJECT_ID = /^[a-z][a-z0-9_-]{0,47}$/;
const SESSION_ID = /^[a-zA-Z0-9._~-]{1,200}$/;

function json(res: ServerResponse, status: number, error: string): void {
  if (res.headersSent) {
    res.destroy();
    return;
  }
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  res.end(JSON.stringify({ error }));
}
function exactToken(value: string | undefined, expected: string): boolean {
  if (!value) return false;
  const a = Buffer.from(value);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}
function guardedRoot(path: string, parentRoot: string): string {
  if (!isAbsolute(path)) throw new Error("Project root must be absolute");
  const root = resolve(path);
  const rel = relative(parentRoot, root);
  if (!rel || rel.startsWith(".." + sep) || rel === ".." || isAbsolute(rel)) {
    throw new Error("Project root must be a direct or nested child of the approved parent root");
  }
  let part = parentRoot;
  for (const item of rel.split(sep)) {
    part = resolve(part, item);
    const info = lstatSync(part);
    if (info.isSymbolicLink() || !info.isDirectory()) {
      throw new Error("Project root contains a symlink or non-directory component");
    }
  }
  if (realpathSync(root) !== root) throw new Error("Project root is not canonical");
  return root;
}
function validate(options: ProjectGatewayOptions): Map<string, ProjectSpec> {
  if (options.host !== "127.0.0.1" && options.host !== "::1") {
    throw new Error("Project gateway must bind to loopback only");
  }
  if (!Number.isInteger(options.port) || options.port < 0 || options.port > 65535) {
    throw new Error("Gateway port is invalid");
  }
  const hasOAuth = Boolean(options.oauth || options.oauthRuntime);
  if (options.token !== undefined) {
    if (typeof options.token !== "string" || Buffer.byteLength(options.token) < 32) {
      throw new Error("Project gateway token must be at least 32 bytes");
    }
  } else if (!hasOAuth) {
    throw new Error("Project gateway token must be at least 32 bytes");
  }
  if (!isAbsolute(options.parentRoot)) throw new Error("Parent root must be absolute");
  const parent = resolve(options.parentRoot);
  if (realpathSync(parent) !== parent || lstatSync(parent).isSymbolicLink()) {
    throw new Error("Parent root must be canonical and not a symlink");
  }
  if (!options.projects.length) {
    throw new Error("Project allowlist must contain at least one entry");
  }
  const found = new Map<string, ProjectSpec>();
  const roots = new Set<string>();
  for (const item of options.projects) {
    if (!PROJECT_ID.test(item.id) || found.has(item.id)) {
      throw new Error("Invalid or duplicate project ID");
    }
    const root = guardedRoot(item.root, parent);
    if (roots.has(root)) throw new Error("Duplicate project root");
    roots.add(root);
    if (item.toolsPreset !== undefined && !isWorkerToolPreset(item.toolsPreset)) {
      throw new Error("Invalid worker toolsPreset");
    }
    if (item.policyMode !== undefined && !isWorkerPolicyMode(item.policyMode)) {
      throw new Error("Invalid worker policyMode");
    }
    const st = lstatSync(root);
    found.set(item.id, {
      id: item.id,
      root,
      rootIdentity: String(st.dev) + ":" + String(st.ino),
      ...(item.toolsPreset !== undefined ? { toolsPreset: item.toolsPreset } : {}),
      ...(item.policyMode !== undefined ? { policyMode: item.policyMode } : {}),
    });
  }
  return found;
}

interface SessionAffinity {
  projectId: string;
  expiresAt: number;
}

/**
 * Explicit, opt-in gateway: an authenticated MCP endpoint multiplexes ONLY
 * pre-authorized independent project workers, never a process-global workspace
 * switch. The worker factory is injectable for deterministic network tests.
 */
export async function createProjectGateway(
  options: ProjectGatewayOptions,
  startWorker: ProjectWorkerFactory,
): Promise<ProjectGateway> {
  const projects = validate(options);
  const parent = resolve(options.parentRoot);
  const maxBodyBytes = options.maxBodyBytes ?? 1024 * 1024;
  const maxSseStreams = options.maxSseStreams ?? 256;
  const sessionTtlMs = options.sessionTtlMs ?? 30 * 60_000;
  if (!Number.isInteger(maxBodyBytes) || maxBodyBytes < 1 || maxBodyBytes > 8 * 1024 * 1024) {
    throw new Error("Invalid request body limit");
  }
  if (!Number.isInteger(maxSseStreams) || maxSseStreams < 1 || maxSseStreams > 4096) {
    throw new Error("Invalid SSE stream limit");
  }
  if (!Number.isFinite(sessionTtlMs) || sessionTtlMs < 1000) {
    throw new Error("Invalid session lifetime");
  }
  const oauthRuntime = options.oauthRuntime
    ?? (options.oauth ? await createOAuthRuntime(options.oauth) : undefined);
  const scheduler = new FairProjectScheduler(options.scheduling, projects.size);
  let activeSseStreams = 0;
  const workers = new Map<string, Promise<ProjectWorker>>();
  const sessions = new Map<string, SessionAffinity>();
  function pruneExpiredSessions(): void {
    const currentTime = Date.now();
    for (const [sessionId, session] of sessions) {
      if (session.expiresAt <= currentTime) sessions.delete(sessionId);
    }
  }
  let shuttingDown = false;

  async function getWorker(project: ProjectSpec): Promise<ProjectWorker> {
    guardedRoot(project.root, parent);
    const st = lstatSync(project.root);
    if (project.rootIdentity !== String(st.dev) + ":" + String(st.ino)) {
      throw new Error("project_root_identity_changed");
    }
    let worker = workers.get(project.id);
    if (worker) return worker;
    // Workers are retained for their authorized project; never auto-evict a
    // worker merely because its HTTP connection is idle (it may own running
    // background processes). Actual spawn/readiness failure is surfaced to the
    // caller, not an artificial count gate on already attached projects.
    worker = Promise.resolve().then(() => startWorker(project)).then((ready) => {
      if (!Number.isInteger(ready.port) || ready.port < 1 || ready.port > 65535 ||
        typeof ready.token !== "string" || ready.token.length < 16) {
        throw new Error("Invalid project worker readiness receipt");
      }
      ready.onExit?.(() => {
        if (workers.get(project.id) === worker) workers.delete(project.id);
        for (const [id, binding] of sessions) {
          if (binding.projectId === project.id) sessions.delete(id);
        }
      });
      return ready;
    }).catch((err: unknown) => {
      workers.delete(project.id);
      throw err;
    });
    workers.set(project.id, worker);
    return worker;
  }

  const server = createServer((req, res) => {
    void (async () => {
      const uri = new URL(req.url ?? "/", "http://localhost");
      if (uri.pathname === "/healthz" && req.method === "GET") {
        json(res, 200, "ok"); return;
      }
      if (req.method === "GET" && oauthRuntime?.protectedResourceMetadataPaths.includes(uri.pathname)) {
        res.writeHead(200, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
        res.end(JSON.stringify(oauthRuntime.protectedResourceMetadata));
        return;
      }
      if (uri.pathname !== "/mcp" && !/^\/projects\/[a-z][a-z0-9_-]{0,47}\/mcp$/.test(uri.pathname)) {
        json(res, 404, "not_found"); return;
      }
      if (req.headers.origin) { json(res, 403, "origin_not_allowed"); return; }
      const header = req.headers.authorization;
      const bearer = typeof header === "string" && header.startsWith("Bearer ") ? header.slice(7) : undefined;
      const staticAuthorized = options.token !== undefined && exactToken(bearer, options.token);
      if (!staticAuthorized) {
        if (!oauthRuntime) {
          json(res, 401, "unauthorized");
          return;
        }
        if (!bearer) {
          res.setHeader(
            "www-authenticate",
            buildBearerChallenge({
              resourceMetadataUrl: oauthRuntime.resourceMetadataUrl,
              scopes: oauthRuntime.config.scopes,
            }),
          );
          json(res, 401, "unauthorized");
          return;
        }
        let verified;
        try {
          verified = await oauthRuntime.verifyAccessToken(bearer);
        } catch {
          res.setHeader(
            "www-authenticate",
            buildBearerChallenge({
              resourceMetadataUrl: oauthRuntime.resourceMetadataUrl,
              scopes: oauthRuntime.config.scopes,
              error: "invalid_token",
              errorDescription: "OAuth access token is invalid or expired",
            }),
          );
          json(res, 401, "unauthorized");
          return;
        }
        if (verified.expiresAt * 1000 <= Date.now()) {
          res.setHeader(
            "www-authenticate",
            buildBearerChallenge({
              resourceMetadataUrl: oauthRuntime.resourceMetadataUrl,
              scopes: oauthRuntime.config.scopes,
              error: "invalid_token",
              errorDescription: "OAuth access token has expired",
            }),
          );
          json(res, 401, "unauthorized");
          return;
        }
        const requiredScopes = req.method === "GET"
          ? [oauthRuntime.config.readScope]
          : [oauthRuntime.config.readScope, oauthRuntime.config.writeScope];
        const allowedScopes = requiredScopes.filter((s): s is string => typeof s === "string" && s.length > 0);
        if (allowedScopes.length > 0 && !allowedScopes.some((s) => verified.scopes.includes(s))) {
          res.setHeader(
            "www-authenticate",
            buildBearerChallenge({
              resourceMetadataUrl: oauthRuntime.resourceMetadataUrl,
              scopes: allowedScopes,
              error: "insufficient_scope",
              errorDescription: "Token lacks required MCP scope",
            }),
          );
          json(res, 403, "insufficient_scope");
          return;
        }
      }
      if (!["POST", "GET", "DELETE"].includes(req.method ?? "")) {
        json(res, 405, "method_not_allowed"); return;
      }
      const sessionId = req.headers["mcp-session-id"];
      if (sessionId !== undefined && (typeof sessionId !== "string" || !SESSION_ID.test(sessionId))) {
        json(res, 400, "invalid_session"); return;
      }
      const selector = req.headers["x-folderforge-project"];
      if (selector !== undefined && (typeof selector !== "string" || !PROJECT_ID.test(selector))) {
        json(res, 400, "invalid_project"); return;
      }
      const selectedInPath = uri.pathname.startsWith("/projects/") ? uri.pathname.split("/")[2] : undefined;
      if (selector && selectedInPath && selector !== selectedInPath) {
        json(res, 409, "project_mismatch"); return;
      }
      const selected = selector || selectedInPath;
      let pinned = sessionId ? sessions.get(sessionId) : undefined;
      if (pinned && pinned.expiresAt <= Date.now()) {
        sessions.delete(sessionId as string);
        pinned = undefined;
      }
      if (sessionId && !pinned) { json(res, 404, "unknown_session"); return; }
      if (pinned && selected && selected !== pinned.projectId) {
        json(res, 409, "session_project_mismatch"); return;
      }
      const projectId = pinned?.projectId ?? selected ?? (projects.size === 1 ? projects.keys().next().value : undefined);
      if (!projectId) { json(res, 400, "project_required"); return; }
      const project = projects.get(projectId);
      if (!project) { json(res, 404, "unknown_project"); return; }
      const rawLength = req.headers["content-length"];
      // Chunked/bodyless requests do not retain body bytes while waiting for
      // admission; streaming reads still enforce maxBodyBytes strictly below.
      const declaredBytes = rawLength !== undefined ? Number(rawLength) : 0;
      if (!Number.isSafeInteger(declaredBytes) || declaredBytes < 0) {
        json(res, 400, "invalid_content_length"); return;
      }
      if (declaredBytes > maxBodyBytes) {
        json(res, 413, "body_too_large"); return;
      }
      if (shuttingDown) { json(res, 503, "gateway_shutting_down"); return; }
      const cancelled = new AbortController();
      res.once("close", () => cancelled.abort());
      let release: () => void;
      if (req.method === "GET") {
        // Long-lived SSE streams must not occupy execution slots reserved for
        // POST/DELETE MCP calls; enforce a separate bounded FD-safety cap.
        if (activeSseStreams >= maxSseStreams) {
          res.setHeader("retry-after", "1");
          json(res, 503, "sse_limit_reached");
          return;
        }
        activeSseStreams++;
        let released = false;
        release = () => {
          if (released) return;
          released = true;
          activeSseStreams--;
        };
      } else {
        try {
          // Admit BEFORE reading or retaining the request body and before
          // creating a child worker; queued requests retain only bounded metadata.
          release = await scheduler.acquire(projectId, declaredBytes, cancelled.signal);
        } catch (error) {
          if (res.destroyed) return;
          if (error instanceof AdmissionError) {
            if (error.status === 503) res.setHeader("retry-after", "1");
            json(res, error.status === 499 ? 503 : error.status, error.code);
          } else {
            json(res, 503, "admission_unavailable");
          }
          return;
        }
      }
      res.once("close", release);
      if (res.destroyed || cancelled.signal.aborted) {
        release();
        return;
      }
      const chunks: Buffer[] = [];
      let total = 0;
      for await (const chunk of req) {
        const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
        total += bytes.length;
        if (total > maxBodyBytes) { json(res, 413, "body_too_large"); return; }
        chunks.push(bytes);
      }
      if (shuttingDown) { json(res, 503, "gateway_shutting_down"); return; }
      let worker: ProjectWorker;
      try {
        worker = await getWorker(project);
      } catch {
        json(res, 503, "worker_unavailable"); return;
      }
      // Limit the proxy header set. Never send gateway credential, client cookies
      // or client-selected internal headers to the worker.
      const safeHeaders: Record<string, string> = {
        authorization: "Bearer " + worker.token,
      };
      for (const key of ["accept", "content-type", "mcp-protocol-version", "mcp-session-id",
        "last-event-id", "mcp-method", "mcp-name"]) {
        const value = req.headers[key];
        if (typeof value === "string") safeHeaders[key] = value;
      }
      if (chunks.length) safeHeaders["content-length"] = String(total);
      const upstream = httpRequest({
        hostname: "127.0.0.1", port: worker.port,
        path: "/mcp" + uri.search, method: req.method, headers: safeHeaders,
      });
      let completed = false;
      upstream.on("response", (workerResponse) => {
        const workerSessionId = workerResponse.headers["mcp-session-id"];
        if (typeof workerSessionId === "string") {
          if (!SESSION_ID.test(workerSessionId) ||
            (sessions.has(workerSessionId) && sessions.get(workerSessionId)?.projectId !== projectId)) {
            workerResponse.destroy();
            json(res, 502, "invalid_worker_session");
            return;
          }
          sessions.set(workerSessionId, { projectId, expiresAt: Date.now() + sessionTtlMs });
        }
        if (sessionId && pinned) pinned.expiresAt = Date.now() + sessionTtlMs;
        const responseHeaders: Record<string, string> = { "cache-control": "no-store" };
        for (const key of ["content-type", "mcp-session-id", "mcp-protocol-version", "retry-after"]) {
          const value = workerResponse.headers[key];
          if (typeof value === "string") responseHeaders[key] = value;
        }
        res.writeHead(workerResponse.statusCode ?? 502, responseHeaders);
        workerResponse.pipe(res);
        workerResponse.on("end", () => {
          completed = true;
          if (req.method === "DELETE" && sessionId) sessions.delete(sessionId);
        });
      });
      upstream.on("error", () => {
        if (!completed) json(res, 502, "worker_transport_error");
      });
      res.on("close", () => {
        if (!res.writableFinished) upstream.destroy();
      });
      upstream.end(Buffer.concat(chunks));
    })().catch(() => json(res, 500, "internal_error"));
  });
  try {
    await new Promise<void>((resolveListen, reject) => {
      server.once("error", reject);
      server.listen(options.port, options.host, () => {
        server.off("error", reject);
        resolveListen();
      });
    });
  } catch (error) {
    server.close();
    throw error;
  }

  // Expired session state is reclaimed even with no subsequent initialize.
  // Affinity expiry and worker exit still invalidate old session IDs.
  const sessionPruner = setInterval(pruneExpiredSessions, Math.min(sessionTtlMs, 60_000));
  sessionPruner.unref();
  server.once("close", () => clearInterval(sessionPruner));

  return {
    server,
    snapshot: () => scheduler.snapshot(),
    async close() {
      shuttingDown = true;
      scheduler.close();
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
      await Promise.allSettled([...workers.values()].map(async (p) => (await p).close()));
      workers.clear();
      sessions.clear();
    },
  };
}
