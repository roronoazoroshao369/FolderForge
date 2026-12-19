import { openSync, readFileSync, closeSync, fstatSync, constants } from "node:fs";
import { isAbsolute } from "node:path";
import type { OAuthHttpAuthConfig } from "../core/types.js";
import {
  createProjectGateway,
  isWorkerPolicyMode,
  isWorkerToolPreset,
  type ProjectGatewayOptions,
  type WorkerPolicyMode,
  type WorkerToolPreset,
} from "./project-gateway.js";
import { spawnProjectWorker } from "./project-worker.js";
import { FairProjectScheduler, type FairSchedulingOptions } from "./fair-scheduler.js";

interface ManifestProject {
  id: string;
  root: string;
  toolsPreset?: WorkerToolPreset;
  policyMode?: WorkerPolicyMode;
}
interface ManifestOAuth {
  resource: string;
  issuer: string;
  scopes?: string[];
  readScope?: string;
  writeScope?: string;
  clientRegistration?: "cimd" | "dcr" | "predefined";
  metadataUrl?: string;
  jwksUri?: string;
  allowInsecureLoopbackHttp?: boolean;
  allowInsecureHttpForDevelopment?: boolean;
}
interface Manifest {
  parentRoot: string;
  port: number;
  scheduling?: FairSchedulingOptions;
  toolsPreset?: WorkerToolPreset;
  policyMode?: WorkerPolicyMode;
  oauth?: ManifestOAuth;
  projects: ManifestProject[];
}

function parseManifestOAuth(raw: unknown): OAuthHttpAuthConfig {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("Invalid gateway oauth configuration");
  }
  const obj = raw as Record<string, unknown>;
  const allowedKeys = new Set([
    "resource", "issuer", "scopes", "readScope", "writeScope", "clientRegistration",
    "metadataUrl", "jwksUri", "allowInsecureLoopbackHttp", "allowInsecureHttpForDevelopment",
  ]);
  for (const key of Object.keys(obj)) {
    if (!allowedKeys.has(key)) throw new Error("Unknown gateway oauth key: " + key);
  }
  if (typeof obj.resource !== "string" || !obj.resource.trim()) {
    throw new Error("Gateway oauth.resource must be a non-empty URL string");
  }
  if (typeof obj.issuer !== "string" || !obj.issuer.trim()) {
    throw new Error("Gateway oauth.issuer must be a non-empty URL string");
  }
  const scopes = obj.scopes === undefined
    ? ["mcp:read", "mcp:write"]
    : (Array.isArray(obj.scopes) && obj.scopes.every((s) => typeof s === "string" && s.trim().length > 0))
      ? (obj.scopes as string[])
      : (() => { throw new Error("Gateway oauth.scopes must be a string array"); })();
  const readScope = obj.readScope === undefined
    ? "mcp:read"
    : typeof obj.readScope === "string" && obj.readScope.trim()
      ? obj.readScope
      : (() => { throw new Error("Gateway oauth.readScope must be a non-empty string"); })();
  const writeScope = obj.writeScope === undefined
    ? "mcp:write"
    : typeof obj.writeScope === "string" && obj.writeScope.trim()
      ? obj.writeScope
      : (() => { throw new Error("Gateway oauth.writeScope must be a non-empty string"); })();
  const clientRegistration = obj.clientRegistration === undefined
    ? "cimd"
    : (obj.clientRegistration === "cimd" || obj.clientRegistration === "dcr" || obj.clientRegistration === "predefined")
      ? obj.clientRegistration
      : (() => { throw new Error("Gateway oauth.clientRegistration must be cimd, dcr, or predefined"); })();
  const allowInsecure = obj.allowInsecureHttpForDevelopment === true || obj.allowInsecureLoopbackHttp === true;
  return {
    resource: obj.resource.trim(),
    issuer: obj.issuer.trim(),
    scopes,
    readScope,
    writeScope,
    clientRegistration,
    ...(typeof obj.metadataUrl === "string" && obj.metadataUrl.trim() ? { metadataUrl: obj.metadataUrl.trim() } : {}),
    ...(typeof obj.jwksUri === "string" && obj.jwksUri.trim() ? { jwksUri: obj.jwksUri.trim() } : {}),
    ...(allowInsecure ? { allowInsecureHttpForDevelopment: true } : {}),
  };
}

export function loadProjectGatewaySpec(
  filePath: string,
  environment: Record<string, string | undefined> = process.env,
): ProjectGatewayOptions {
  if (!isAbsolute(filePath)) throw new Error("Gateway config path must be absolute");
  const token = environment.FOLDERFORGE_MULTI_PROJECT_GATEWAY_TOKEN;
  let fd: number;
  try {
    fd = openSync(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  } catch (error) {
    if (typeof error === "object" && error !== null && "code" in error &&
      error.code === "ELOOP") {
      throw new Error("Gateway config symlink is forbidden");
    }
    throw error;
  }
  let raw: string;
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || (st.mode & 0o022) !== 0) {
      throw new Error("Gateway config must be a regular file without group/world write permission");
    }
    raw = readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
  const manifest = JSON.parse(raw) as Manifest;
  if (typeof manifest !== "object" || manifest === null || Array.isArray(manifest)) {
    throw new Error("Gateway config must be a JSON object");
  }
  if ("host" in manifest) {
    throw new Error("Project gateway must remain loopback-only; host override refused");
  }
  const allowed = new Set(["parentRoot", "port", "projects", "scheduling", "toolsPreset", "policyMode", "oauth"]);
  for (const key of Object.keys(manifest)) {
    // Retired usage setting is inert; preserve the original owner file.
    if (key === "maxSessions" || key === "maxWorkers") continue;
    if (!allowed.has(key)) throw new Error("Unknown gateway configuration key: " + key);
  }
  const oauth = manifest.oauth !== undefined ? parseManifestOAuth(manifest.oauth) : undefined;
  if (token !== undefined) {
    if (Buffer.byteLength(token) < 32) {
      throw new Error("FOLDERFORGE_MULTI_PROJECT_GATEWAY_TOKEN must be at least 32 bytes");
    }
  } else if (!oauth) {
    throw new Error("FOLDERFORGE_MULTI_PROJECT_GATEWAY_TOKEN must be at least 32 bytes");
  }
  if (manifest.toolsPreset !== undefined && !isWorkerToolPreset(manifest.toolsPreset)) {
    throw new Error("Invalid gateway toolsPreset");
  }
  if (manifest.policyMode !== undefined && !isWorkerPolicyMode(manifest.policyMode)) {
    throw new Error("Invalid gateway policyMode");
  }
  const projectAllowed = new Set(["id", "root", "toolsPreset", "policyMode"]);
  if (typeof manifest.parentRoot !== "string" || !Array.isArray(manifest.projects) ||
    typeof manifest.port !== "number" ||
    !manifest.projects.every((project) => project && typeof project.id === "string" &&
      typeof project.root === "string" &&
      Object.keys(project).every((key) => projectAllowed.has(key)) &&
      (project.toolsPreset === undefined || isWorkerToolPreset(project.toolsPreset)) &&
      (project.policyMode === undefined || isWorkerPolicyMode(project.policyMode)))) {
    throw new Error("Invalid gateway projects manifest");
  }
  const projects = manifest.projects.map((project) => {
    const toolsPreset = project.toolsPreset ?? manifest.toolsPreset;
    const policyMode = project.policyMode ?? manifest.policyMode;
    return {
      id: project.id,
      root: project.root,
      ...(toolsPreset !== undefined ? { toolsPreset } : {}),
      ...(policyMode !== undefined ? { policyMode } : {}),
    };
  });
  let scheduling: FairSchedulingOptions | undefined;
  if (manifest.scheduling !== undefined) {
    if (!manifest.scheduling || typeof manifest.scheduling !== "object" ||
      Array.isArray(manifest.scheduling)) throw new Error("Invalid scheduling policy");
    const limits = new Set([
      "globalConcurrency", "perProjectConcurrency", "maxQueuedPerProject",
      "maxQueuedBytes", "queueTimeoutMs",
    ]);
    const migrated: Record<string, number> = {};
    for (const [key, value] of Object.entries(manifest.scheduling)) {
      // Retire only the old usage-window controls. Unknown fields still fail closed.
      if (key === "maxRequestsPerProject" || key === "maxRequestsGlobal" || key === "rateWindowMs") continue;
      if (!limits.has(key)) throw new Error("Unknown scheduling limit: " + key);
      if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
        throw new Error("Invalid scheduling limit: " + key);
      }
      migrated[key] = value;
    }
    scheduling = migrated;
    // Apply the exact same cross-field invariants and project count as the request runtime.
    new FairProjectScheduler(scheduling, Math.max(1, projects.length));
  }
  return {
    parentRoot: manifest.parentRoot,
    projects,
    host: "127.0.0.1",
    port: manifest.port,
    ...(token !== undefined ? { token } : {}),
    ...(oauth ? { oauth } : {}),
    ...(scheduling ? { scheduling } : {}),
  };
}

/** Opt-in; does not modify or restart the existing OpenAI/Cloudflare tunnel. */
export async function executeMultiProjectCli(argv: string[]): Promise<void> {
  if (argv.length !== 3 || argv[0] !== "serve" || argv[1] !== "--config" || !argv[2]) {
    throw new Error("Usage: folderforge multi-project serve --config /absolute/path/projects.json");
  }
  const options = loadProjectGatewaySpec(argv[2]);
  const gateway = await createProjectGateway(options, spawnProjectWorker);
  const addr = gateway.server.address();
  if (!addr || typeof addr === "string") throw new Error("Gateway listener missing");
  process.stdout.write(
    "Authenticated project gateway listening on loopback 127.0.0.1:" + addr.port +
    " for " + options.projects.length + " individually approved projects\n",
  );
  let shutdownPending = false;
  const shutdown = () => {
    if (shutdownPending) return;
    shutdownPending = true;
    void gateway.close().catch(() => { process.exitCode = 1; });
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}
