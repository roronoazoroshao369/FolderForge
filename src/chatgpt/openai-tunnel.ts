import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  accessSync,
  chmodSync,
  closeSync,
  constants,
  copyFileSync,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import {
  basename,
  delimiter,
  dirname,
  isAbsolute,
  join,
  resolve,
  sep,
} from "node:path";
import { createServer } from "node:net";
import { fileURLToPath } from "node:url";
import * as tar from "tar";
import { assertOpenAiRuntimeKey, assertOpenAiRuntimeKeyFile } from "../core/openai-runtime-key.js";
import { redactSensitiveText } from "./lifecycle.js";
import {
  executeChatGptCli,
  beginChatGptRuntimeEvidence,
  refreshChatGptLifecycle,
  readConnectionReceipt,
  CHATGPT_TOOLS_PRESETS,
  MCP_TOOL_LIST_COMPATIBILITY_HINT,
  type ChatGptToolsPreset,
  type ChatGptCliResult,
  type ChatGptConnectionReceipt,
} from "./cli.js";

const RELEASE_API =
  "https://api.github.com/repos/openai/tunnel-client/releases/latest";
const TUNNELS_URL = "https://platform.openai.com/settings/organization/tunnels";
const RUNTIME_KEYS_URL =
  "https://platform.openai.com/settings/organization/api-keys";
const CHATGPT_CONNECTORS_URL = "https://chatgpt.com/#settings/Connectors";
const DEFAULT_MCP_PORT = 7331;
const DEFAULT_DASHBOARD_PORT = 7332;
const DEFAULT_TUNNEL_BASE_URL = "https://api.openai.com";
const DEFAULT_GATEWAY_HEADER = "X-FolderForge-Tunnel-Guard";
// Compressed byte safety bound for a *single* verified upstream download, not
// an operation/usage quota. The official v0.0.22 aggregate is ~167 MiB.
const MAX_RELEASE_ARCHIVE_BYTES = 256 * 1024 * 1024;
export const TUNNEL_ID_PATTERN = /^tunnel_[0-9a-f]{32}$/;
export const ENV_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
const REQUIRED_TUNNEL_CLIENT_FLAGS = [
  "--control-plane.tunnel-id",
  "--control-plane.api-key",
  "--mcp.server-url",
  "--mcp.extra-headers",
  "--mcp.discovery-extra-headers",
  "--health.listen-addr",
  "--health.url-file",
  "--log.level",
  "--log.format",
] as const;
const CLI_ENTRY = fileURLToPath(new URL("../main.js", import.meta.url));

export type OpenAiTunnelPolicyMode = "readonly" | "safe" | "dev" | "danger";
export type OpenAiTunnelToolsPreset = ChatGptToolsPreset;
export type OpenAiTunnelProfile = "safe" | "developer" | "full";
export type OpenAiTunnelAuthMode = "token" | "oauth";

export interface OpenAiTunnelOAuthReceipt {
  provider: "auth0";
  tenant: string;
  issuer: string;
  resource: string;
  scopes: string[];
  readScope: string;
  writeScope: string;
  registration: "dcr" | "predefined";
  configPath: string;
  connectionReceiptPath: string;
}

export interface OpenAiTunnelAuthReceipt {
  mode: OpenAiTunnelAuthMode;
  gatewayHeader?: string;
  oauth?: OpenAiTunnelOAuthReceipt;
}

export interface OpenAiTunnelOptions {
  projectRoot: string;
  /** Explicit owner-managed config, e.g. a scoped Fleet YAML. No default host bypass. */
  configPath?: string;
  tunnelId?: string;
  apiKeyEnv?: string;
  apiKeyFile?: string;
  tunnelClientPath?: string;
  profile: OpenAiTunnelProfile;
  policyMode?: OpenAiTunnelPolicyMode;
  allowCriticalInDanger?: boolean;
  toolsPreset?: OpenAiTunnelToolsPreset;
  port?: number;
  dashboard: boolean;
  dashboardPort?: number;
  autoInstall: boolean;
  installOnly: boolean;
  openBrowser?: boolean;
  dryRun: boolean;
  oauth?: boolean;
  oauthRepair: boolean;
  oauthWait: boolean;
  oauthTenant?: string;
  oauthResource?: string;
  tunnelBaseUrl?: string;
  oauthLoginConnections: string[];
}

export interface OpenAiTunnelReceipt {
  version: 1 | 2;
  provider: "openai-secure-mcp-tunnel";
  projectRoot: string;
  tunnelId: string;
  apiKeyRef: string;
  profile: OpenAiTunnelProfile;
  policyMode: OpenAiTunnelPolicyMode;
  toolsPreset: OpenAiTunnelToolsPreset;
  dashboard: boolean;
  auth?: OpenAiTunnelAuthReceipt;
  tunnelClient: {
    path: string;
    version: string;
  };
  lastRuntime?: {
    mcpPort: number;
    dashboardPort?: number;
    localMcpUrl: string;
    tunnelUiUrl?: string;
  };
  createdAt: string;
  updatedAt: string;
}

export interface OpenAiTunnelCliResult {
  exitCode: number;
  output: string;
  receipt?: OpenAiTunnelReceipt;
}

interface ProgressSink {
  line(message: string): void;
  output(): string;
}

interface GithubReleaseAsset {
  name?: unknown;
  size?: unknown;
  browser_download_url?: unknown;
  digest?: unknown;
}

interface GithubRelease {
  tag_name?: unknown;
  assets?: unknown;
}

interface SelectedReleaseAsset {
  tag: string;
  version: string;
  name: string;
  size: number;
  url: string;
  sha256: string;
}

interface ResolvedRuntime {
  tunnelId: string;
  apiKeyRef: string;
  policyMode: OpenAiTunnelPolicyMode;
  toolsPreset: OpenAiTunnelToolsPreset;
  tunnelClientPath: string;
  tunnelClientVersion: string;
  mcpPort: number;
  dashboardPort?: number;
  localMcpUrl: string;
  healthUrlFile: string;
  serverLog: string;
  auth: OpenAiTunnelAuthReceipt;
}

export interface OpenAiTunnelCliHooks {
  onLine?: (line: string) => void;
  fetchImpl?: typeof fetch;
  cliEntry?: string;
  homeDir?: string;
  platform?: NodeJS.Platform;
  arch?: string;
  env?: NodeJS.ProcessEnv;
  stdoutIsTty?: boolean;
  executeChatGptCliImpl?: typeof executeChatGptCli;
}

function progressSink(onLine?: (line: string) => void): ProgressSink {
  const lines: string[] = [];
  return {
    line(message: string): void {
      const safe = redactSensitiveText(message);
      lines.push(safe);
      onLine?.(safe);
    },
    output(): string {
      return `${lines.join("\n")}${lines.length > 0 ? "\n" : ""}`;
    },
  };
}

function valueAfter(argv: string[], index: number, flag: string): string {
  const value = argv[index + 1];
  if (!value || value.startsWith("--")) {
    throw new Error(`${flag} requires a value`);
  }
  return value;
}

function parsePort(value: string, flag: string): number {
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`${flag} must be an integer from 1 to 65535`);
  }
  return port;
}

function parseEnum<T extends string>(
  value: string,
  allowed: readonly T[],
  flag: string,
): T {
  if (!allowed.includes(value as T)) {
    throw new Error(`${flag} must be one of ${allowed.join(", ")}`);
  }
  return value as T;
}

export function parseOpenAiTunnelArgs(
  argv: string[],
  cwd = process.cwd(),
): OpenAiTunnelOptions {
  const options: OpenAiTunnelOptions = {
    projectRoot: resolve(cwd),
    profile: "developer",
    dashboard: true,
    autoInstall: true,
    installOnly: false,
    dryRun: false,
    oauthRepair: false,
    oauthWait: true,
    oauthLoginConnections: [],
  };
  let oauthExplicitlyEnabled = false;
  let oauthExplicitlyDisabled = false;
  let oauthSpecificOptionSeen = false;

  const startIndex = argv[0] === "connect" ? 1 : 0;
  for (let index = startIndex; index < argv.length; index += 1) {
    const arg = argv[index]!;
    switch (arg) {
      case "--openai-tunnel":
        break;
      case "--project":
      case "-p":
        options.projectRoot = resolve(valueAfter(argv, index, arg));
        index += 1;
        break;
      case "--config":
      case "-c":
        options.configPath = resolve(valueAfter(argv, index, arg));
        index += 1;
        break;
      case "--tunnel-id":
        options.tunnelId = valueAfter(argv, index, arg);
        index += 1;
        break;
      case "--api-key-env":
        options.apiKeyEnv = valueAfter(argv, index, arg);
        index += 1;
        break;
      case "--api-key-file":
        options.apiKeyFile = resolve(valueAfter(argv, index, arg));
        index += 1;
        break;
      case "--tunnel-client":
        options.tunnelClientPath = resolve(valueAfter(argv, index, arg));
        index += 1;
        break;
      case "--profile":
        options.profile = parseEnum(
          valueAfter(argv, index, arg),
          ["safe", "developer", "full"] as const,
          arg,
        );
        index += 1;
        break;
      case "--full-access":
        options.profile = "full";
        break;
      case "--dangerously-allow-critical":
        // Deprecated compatibility flag. Danger mode itself is autonomous.
        options.allowCriticalInDanger = true;
        break;
      case "--policy":
      case "--policy-mode":
        options.policyMode = parseEnum(
          valueAfter(argv, index, arg),
          ["readonly", "safe", "dev", "danger"] as const,
          arg,
        );
        index += 1;
        break;
      case "--tools-preset":
        options.toolsPreset = parseEnum(
          valueAfter(argv, index, arg),
          CHATGPT_TOOLS_PRESETS,
          arg,
        );
        index += 1;
        break;
      case "--port":
        options.port = parsePort(valueAfter(argv, index, arg), arg);
        index += 1;
        break;
      case "--dashboard":
        options.dashboard = true;
        break;
      case "--no-dashboard":
        options.dashboard = false;
        break;
      case "--dashboard-port":
        options.dashboardPort = parsePort(valueAfter(argv, index, arg), arg);
        index += 1;
        break;
      case "--no-install":
        options.autoInstall = false;
        break;
      case "--install-only":
        options.installOnly = true;
        break;
      case "--open":
        options.openBrowser = true;
        break;
      case "--no-open":
        options.openBrowser = false;
        break;
      case "--dry-run":
        options.dryRun = true;
        break;
      case "--oauth":
        oauthExplicitlyEnabled = true;
        options.oauth = true;
        break;
      case "--no-oauth":
        oauthExplicitlyDisabled = true;
        options.oauth = false;
        break;
      case "--oauth-repair":
        oauthSpecificOptionSeen = true;
        options.oauth = true;
        options.oauthRepair = true;
        break;
      case "--oauth-wait":
        oauthSpecificOptionSeen = true;
        options.oauth = true;
        options.oauthWait = true;
        break;
      case "--oauth-no-wait":
        oauthSpecificOptionSeen = true;
        options.oauth = true;
        options.oauthWait = false;
        break;
      case "--oauth-tenant":
        oauthSpecificOptionSeen = true;
        options.oauth = true;
        options.oauthTenant = valueAfter(argv, index, arg);
        index += 1;
        break;
      case "--oauth-resource":
        oauthSpecificOptionSeen = true;
        options.oauth = true;
        options.oauthResource = valueAfter(argv, index, arg);
        index += 1;
        break;
      case "--tunnel-base-url":
        oauthSpecificOptionSeen = true;
        options.oauth = true;
        options.tunnelBaseUrl = valueAfter(argv, index, arg);
        index += 1;
        break;
      case "--oauth-login-connection":
        oauthSpecificOptionSeen = true;
        options.oauth = true;
        options.oauthLoginConnections.push(
          ...valueAfter(argv, index, arg)
            .split(",")
            .map((value) => value.trim())
            .filter(Boolean),
        );
        index += 1;
        break;
      case "--help":
      case "-h":
        throw new Error("HELP");
      default:
        throw new Error(`Unknown OpenAI tunnel option: ${arg}`);
    }
  }

  if (options.apiKeyEnv && options.apiKeyFile) {
    throw new Error("Choose only one of --api-key-env or --api-key-file");
  }
  if (
    oauthExplicitlyDisabled &&
    (oauthExplicitlyEnabled || oauthSpecificOptionSeen)
  ) {
    throw new Error("--no-oauth conflicts with OAuth-specific options");
  }
  return options;
}

export function openAiTunnelHelp(): string {
  return [
    "FolderForge + OpenAI Secure MCP Tunnel",
    "",
    "Usage:",
    "  folderforge connect chatgpt --openai-tunnel [options]",
    "",
    "First run:",
    "  export CONTROL_PLANE_API_KEY='sk-...'",
    "  folderforge connect chatgpt --openai-tunnel --tunnel-id tunnel_<32-hex>",
    "",
    "Later runs:",
    "  folderforge connect chatgpt --openai-tunnel",
    "",
    "The command installs the official openai/tunnel-client when needed, starts a",
    "loopback-only authenticated FolderForge MCP server, verifies tunnel readiness,",
    "opens the local tunnel UI and ChatGPT connector settings, and supervises both",
    "processes until Ctrl+C. API key values are never written to disk or argv.",
    "",
    "Options:",
    "  -p, --project <dir>       Project to expose (default current directory)",
    "      --tunnel-id <id>      OpenAI tunnel ID; otherwise env/previous receipt",
    "      --api-key-env <name>  Runtime API key environment variable",
    "      --api-key-file <path> Runtime API key file (must not be group/world-readable)",
    "      --tunnel-client <path> Use an existing tunnel-client binary",
    "      --no-install          Do not auto-install the official client when missing",
    "      --install-only        Install/verify tunnel-client, then exit",
    "      --profile <id>        safe|developer|full (default developer)",
    "      --full-access         Shortcut for --profile full (danger/full)",
    "      --dangerously-allow-critical  Deprecated no-op; danger already bypasses approvals",
    "      --policy <mode>       readonly|safe|dev|danger",
    `      --tools-preset <id>   ${CHATGPT_TOOLS_PRESETS.join("|")}`,
    "      adaptive lists a typed core plus the governed gateway for clients with listing constraints.",
    "      --port <n>            Preferred local MCP port (default 7331 or free port)",
    "      --dashboard/--no-dashboard  Local approval dashboard (default enabled)",
    "      --dashboard-port <n>  Preferred dashboard port (default 7332 or free port)",
    "      --open/--no-open      Open tunnel UI and ChatGPT settings (default on TTY)",
    "      --oauth               Provision/reuse Auth0 OAuth in front of the private MCP",
    "      --no-oauth            Force legacy per-run static-token mode",
    "      --oauth-repair        Re-provision Auth0/DCR even when a saved OAuth receipt exists",
    "      --oauth-wait/--oauth-no-wait  Wait for and repair ChatGPT DCR after startup (default wait)",
    "      --oauth-tenant <host> Auth0 tenant override; otherwise active Auth0 CLI tenant",
    "      --oauth-resource <url> Exact public tunnel MCP resource/audience override",
    "      --tunnel-base-url <url> Base used to derive /v1/mcp/<tunnel-id> (default api.openai.com)",
    "      --oauth-login-connection <name> Auth0 login connection; repeat or comma-separate",
    "      --dry-run             Validate and print the launch plan without starting",
    "",
    `Create or inspect a tunnel: ${TUNNELS_URL}`,
    `Create a runtime API key:   ${RUNTIME_KEYS_URL}`,
    `ChatGPT connector settings: ${CHATGPT_CONNECTORS_URL}`,
    "",
  ].join("\n");
}

export function validateTunnelId(value: string): string {
  const normalized = value.trim();
  if (!TUNNEL_ID_PATTERN.test(normalized)) {
    throw new Error(
      "Tunnel ID must be tunnel_ followed by 32 lowercase hexadecimal characters",
    );
  }
  return normalized;
}

function ensureSafeDirectory(path: string): void {
  if (!existsSync(path)) {
    mkdirSync(path, { recursive: true, mode: 0o700 });
  }
  const stat = lstatSync(path);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error(`Refusing unsafe local state directory: ${path}`);
  }
}

function ensureSafeRegularFile(path: string): void {
  if (!existsSync(path)) return;
  const stat = lstatSync(path);
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error(`Refusing unsafe local state file: ${path}`);
  }
}

function statePaths(projectRoot: string): {
  stateDir: string;
  receipt: string;
  healthUrl: string;
  serverLog: string;
} {
  const stateDir = join(projectRoot, ".folderforge");
  return {
    stateDir,
    receipt: join(stateDir, "openai-tunnel.json"),
    healthUrl: join(stateDir, `openai-tunnel-health-${process.pid}.url`),
    serverLog: join(stateDir, "openai-tunnel-server.log"),
  };
}

export function readOpenAiTunnelReceipt(
  path: string,
): OpenAiTunnelReceipt | undefined {
  if (!existsSync(path)) return undefined;
  ensureSafeDirectory(dirname(path));
  ensureSafeRegularFile(path);
  const parsed = JSON.parse(readFileSync(path, "utf8")) as OpenAiTunnelReceipt;
  if (
    (parsed.version !== 1 && parsed.version !== 2) ||
    parsed.provider !== "openai-secure-mcp-tunnel" ||
    !TUNNEL_ID_PATTERN.test(parsed.tunnelId) ||
    typeof parsed.apiKeyRef !== "string"
  ) {
    throw new Error(`Unsupported OpenAI tunnel receipt at ${path}`);
  }
  assertSecretSafeReceipt(parsed);
  return parsed;
}

function assertSecretSafeReceipt(receipt: OpenAiTunnelReceipt): void {
  const serialized = JSON.stringify(receipt);
  if (/\bsk-[A-Za-z0-9_-]{12,}/.test(serialized)) {
    throw new Error("OpenAI tunnel receipt must not contain an API key value");
  }
  const envRef = receipt.apiKeyRef.startsWith("env:")
    ? receipt.apiKeyRef.slice(4)
    : undefined;
  const fileRef = receipt.apiKeyRef.startsWith("file:")
    ? receipt.apiKeyRef.slice(5)
    : undefined;
  if (!(
    (envRef !== undefined && ENV_NAME_PATTERN.test(envRef)) ||
    (fileRef !== undefined && isAbsolute(fileRef))
  )) {
    throw new Error(
      "OpenAI tunnel receipt contains an unsafe API key reference",
    );
  }
  if (receipt.auth) {
    if (receipt.auth.mode !== "token" && receipt.auth.mode !== "oauth") {
      throw new Error(
        "OpenAI tunnel receipt contains an unsupported auth mode",
      );
    }
    if (receipt.auth.gatewayHeader) {
      const header = receipt.auth.gatewayHeader.trim();
      if (!/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(header)) {
        throw new Error(
          "OpenAI tunnel receipt contains an invalid gateway header",
        );
      }
    }
    if (receipt.auth.mode === "oauth") {
      const oauth = receipt.auth.oauth;
      const expectedConfigPath = join(
        receipt.projectRoot,
        ".folderforge",
        "chatgpt-config.yaml",
      );
      const expectedConnectionReceiptPath = chatGptConnectionReceiptPath(
        receipt.projectRoot,
      );
      if (
        !oauth ||
        oauth.provider !== "auth0" ||
        !isAbsolute(receipt.projectRoot) ||
        oauth.scopes.length === 0 ||
        !oauth.scopes.includes(oauth.readScope) ||
        !oauth.scopes.includes(oauth.writeScope) ||
        resolve(oauth.configPath) !== resolve(expectedConfigPath) ||
        resolve(oauth.connectionReceiptPath) !==
          resolve(expectedConnectionReceiptPath)
      ) {
        throw new Error("OpenAI tunnel receipt contains invalid OAuth state");
      }
      for (const [label, raw] of [
        ["OAuth resource", oauth.resource],
        ["OAuth issuer", oauth.issuer],
      ] as const) {
        const url = new URL(raw);
        const wrongTunnelResource =
          label === "OAuth resource" &&
          !url.pathname
            .replace(/\/$/, "")
            .endsWith(`/v1/mcp/${receipt.tunnelId}`);
        if (
          url.protocol !== "https:" ||
          url.username ||
          url.password ||
          url.search ||
          url.hash ||
          wrongTunnelResource
        ) {
          throw new Error(`OpenAI tunnel receipt contains an unsafe ${label}`);
        }
      }
    }
  }
}

export function writeOpenAiTunnelReceipt(
  path: string,
  receipt: OpenAiTunnelReceipt,
): void {
  assertSecretSafeReceipt(receipt);
  ensureSafeDirectory(dirname(path));
  ensureSafeRegularFile(path);
  writeFileSync(path, `${JSON.stringify(receipt, null, 2)}\n`, { mode: 0o600 });
  chmodSync(path, 0o600);
}

function profileDefaults(profile: OpenAiTunnelProfile): {
  policyMode: OpenAiTunnelPolicyMode;
  toolsPreset: OpenAiTunnelToolsPreset;
} {
  switch (profile) {
    case "safe":
      return { policyMode: "safe", toolsPreset: "vibe-lite" };
    case "full":
      return { policyMode: "danger", toolsPreset: "full" };
    default:
      return { policyMode: "dev", toolsPreset: "full" };
  }
}

function normalizeHttpsBaseUrl(raw: string, label: string): string {
  const url = new URL(raw);
  if (url.protocol !== "https:") throw new Error(`${label} must use HTTPS`);
  if (url.username || url.password || url.search || url.hash) {
    throw new Error(`${label} must not contain userinfo, query, or fragment`);
  }
  url.pathname = url.pathname.replace(/\/$/, "");
  return url.href.replace(/\/$/, "");
}

function normalizeOAuthResource(raw: string, tunnelId: string): string {
  const url = new URL(raw);
  if (url.protocol !== "https:")
    throw new Error("--oauth-resource must use HTTPS");
  if (url.username || url.password || url.search || url.hash) {
    throw new Error(
      "--oauth-resource must not contain userinfo, query, or fragment",
    );
  }
  url.pathname = url.pathname.replace(/\/$/, "");
  const expectedSuffix = `/v1/mcp/${validateTunnelId(tunnelId)}`;
  if (!url.pathname.endsWith(expectedSuffix)) {
    throw new Error(
      `--oauth-resource must end with ${expectedSuffix} for the selected tunnel`,
    );
  }
  return url.href.replace(/\/$/, "");
}

export function deriveOpenAiTunnelResource(
  tunnelId: string,
  baseUrl = DEFAULT_TUNNEL_BASE_URL,
): string {
  const base = new URL(normalizeHttpsBaseUrl(baseUrl, "--tunnel-base-url"));
  const prefix = base.pathname === "/" ? "" : base.pathname.replace(/\/$/, "");
  base.pathname = `${prefix}/v1/mcp/${validateTunnelId(tunnelId)}`;
  return base.href;
}

function chatGptConnectionReceiptPath(projectRoot: string): string {
  return join(projectRoot, ".folderforge", "chatgpt-connection.json");
}

function oauthReceiptFromChatGpt(
  receipt: ChatGptConnectionReceipt,
): OpenAiTunnelOAuthReceipt {
  return {
    provider: "auth0",
    tenant: receipt.tenant,
    issuer: receipt.issuer,
    resource: receipt.resource,
    scopes: [...receipt.scopes],
    readScope: receipt.scopes.includes("folderforge:read")
      ? "folderforge:read"
      : (receipt.scopes[0] ?? "folderforge:read"),
    writeScope: receipt.scopes.includes("folderforge:write")
      ? "folderforge:write"
      : (receipt.scopes[1] ?? "folderforge:write"),
    registration: receipt.registration,
    configPath: receipt.configPath,
    connectionReceiptPath: chatGptConnectionReceiptPath(receipt.projectRoot),
  };
}

async function provisionTunnelOAuth(
  options: OpenAiTunnelOptions,
  runtime: ResolvedRuntime,
  resource: string,
  executeImpl: typeof executeChatGptCli,
  sink: ProgressSink,
): Promise<OpenAiTunnelOAuthReceipt> {
  const argv = [
    "connect",
    "--quick",
    "--public-url",
    resource,
    "--tunnel",
    "none",
    "--project",
    options.projectRoot,
    "--host",
    "127.0.0.1",
    "--port",
    String(runtime.mcpPort),
    "--profile",
    options.profile,
    "--policy",
    runtime.policyMode,
    "--tools-preset",
    runtime.toolsPreset,
    options.dashboard ? "--dashboard" : "--no-dashboard",
    "--dashboard-port",
    String(runtime.dashboardPort ?? DEFAULT_DASHBOARD_PORT),
    "--no-start",
    "--no-wait",
    ...(options.oauthTenant ? ["--tenant", options.oauthTenant] : []),
    ...options.oauthLoginConnections.flatMap((connection) => [
      "--login-connection",
      connection,
    ]),
    ...(options.oauthRepair ? ["--force-config"] : []),
    ...(options.dryRun ? ["--dry-run"] : []),
  ];
  sink.line("• Provisioning Auth0 OAuth for the OpenAI tunnel resource...");
  const result: ChatGptCliResult = await executeImpl(argv, {
    cwd: options.projectRoot,
    onLine: (line) => sink.line(line),
  });
  if (result.exitCode !== 0 || !result.receipt) {
    throw new Error(
      `Auth0 OAuth provisioning failed. ${result.output.trim()}`.trim(),
    );
  }
  if (result.receipt.resource !== resource) {
    throw new Error(
      "Auth0 OAuth provisioning returned a different resource audience",
    );
  }
  sink.line("✓ Auth0 OAuth resource server and DCR policy are ready");
  return oauthReceiptFromChatGpt(result.receipt);
}

async function resolveTunnelAuth(
  options: OpenAiTunnelOptions,
  runtime: ResolvedRuntime,
  previous: OpenAiTunnelReceipt | undefined,
  env: NodeJS.ProcessEnv,
  executeImpl: typeof executeChatGptCli,
  sink: ProgressSink,
): Promise<OpenAiTunnelAuthReceipt> {
  const oauthEnabled = options.oauth ?? previous?.auth?.mode === "oauth";
  if (!oauthEnabled) return { mode: "token" };

  const derivedBase =
    options.tunnelBaseUrl ??
    env.OPENAI_MCP_TUNNEL_BASE_URL ??
    env.CONTROL_PLANE_BASE_URL ??
    DEFAULT_TUNNEL_BASE_URL;
  const resource = options.oauthResource
    ? normalizeOAuthResource(options.oauthResource, runtime.tunnelId)
    : previous?.auth?.mode === "oauth" &&
        previous.tunnelId === runtime.tunnelId &&
        !options.tunnelBaseUrl
      ? (previous.auth.oauth?.resource ??
        deriveOpenAiTunnelResource(runtime.tunnelId, derivedBase))
      : deriveOpenAiTunnelResource(runtime.tunnelId, derivedBase);

  const previousOauth = previous?.auth?.oauth;
  const canReuse =
    !options.oauthRepair &&
    !options.oauthTenant &&
    options.oauthLoginConnections.length === 0 &&
    previous?.auth?.mode === "oauth" &&
    previousOauth?.resource === resource &&
    previous.tunnelId === runtime.tunnelId &&
    existsSync(previousOauth.configPath) &&
    existsSync(previousOauth.connectionReceiptPath);
  const oauth = canReuse
    ? previousOauth
    : await provisionTunnelOAuth(options, runtime, resource, executeImpl, sink);
  if (canReuse)
    sink.line(`✓ Reusing Auth0 OAuth configuration for ${resource}`);

  return {
    mode: "oauth",
    gatewayHeader: DEFAULT_GATEWAY_HEADER,
    oauth,
  };
}

function validateRuntimeKeyFile(path: string, platform: NodeJS.Platform): void {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || (platform !== "win32" && (stat.mode & 0o077) !== 0)) {
      throw new Error("--api-key-file must be a private regular file");
    }
    assertOpenAiRuntimeKeyFile(fd);
  } finally {
    closeSync(fd);
  }
}

function resolveApiKeyRef(
  options: OpenAiTunnelOptions,
  previous: OpenAiTunnelReceipt | undefined,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): string {
  if (options.apiKeyEnv) {
    if (!ENV_NAME_PATTERN.test(options.apiKeyEnv)) {
      throw new Error(
        "--api-key-env must be a valid environment variable name",
      );
    }
    if (!env[options.apiKeyEnv]) {
      throw new Error(
        `Environment variable ${options.apiKeyEnv} is empty or unset`,
      );
    }
    assertOpenAiRuntimeKey(env[options.apiKeyEnv]!);
    return `env:${options.apiKeyEnv}`;
  }
  if (options.apiKeyFile) {
    const path = realpathSync(options.apiKeyFile);
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.size === 0) {
      throw new Error("--api-key-file must point to a non-empty regular file");
    }
    if (platform !== "win32" && (stat.mode & 0o077) !== 0) {
      throw new Error(
        `API key file permissions are too broad; run chmod 600 ${path}`,
      );
    }
    validateRuntimeKeyFile(path, platform);
    return `file:${path}`;
  }

  if (previous?.apiKeyRef) {
    if (previous.apiKeyRef.startsWith("env:")) {
      const name = previous.apiKeyRef.slice(4);
      if (ENV_NAME_PATTERN.test(name) && env[name]) {
        assertOpenAiRuntimeKey(env[name]!);
        return previous.apiKeyRef;
      }
    } else if (previous.apiKeyRef.startsWith("file:")) {
      const path = previous.apiKeyRef.slice(5);
      if (existsSync(path)) {
        const stat = lstatSync(path);
        if (
          stat.isFile() &&
          stat.size > 0 &&
          (platform === "win32" || (stat.mode & 0o077) === 0)
        ) {
          validateRuntimeKeyFile(path, platform);
          return previous.apiKeyRef;
        }
      }
    }
  }

  // Upstream LookupEnv selects an explicitly empty default and reports a missing key.
  for (const name of ["CONTROL_PLANE_API_KEY", "OPENAI_API_KEY"]) {
    if (env[name] !== undefined) {
      assertOpenAiRuntimeKey(env[name]);
      return `env:${name}`;
    }
  }
  throw new Error(
    `No runtime API key found. Export CONTROL_PLANE_API_KEY or use --api-key-file. Create one at ${RUNTIME_KEYS_URL}`,
  );
}

function executableName(platform: NodeJS.Platform): string {
  return platform === "win32" ? "tunnel-client.exe" : "tunnel-client";
}

function platformTarget(platform: NodeJS.Platform, arch: string): string {
  const platformName =
    platform === "darwin"
      ? "darwin"
      : platform === "linux"
        ? "linux"
        : platform === "win32"
          ? "windows"
          : undefined;
  const archName =
    arch === "x64" ? "amd64" : arch === "arm64" ? "arm64" : undefined;
  if (!platformName || !archName) {
    throw new Error(`Unsupported tunnel-client platform: ${platform}/${arch}`);
  }
  return `${platformName}_${archName}`;
}

function isExecutable(path: string, platform: NodeJS.Platform): boolean {
  try {
    const real = realpathSync(path);
    const stat = lstatSync(real);
    if (!stat.isFile()) return false;
    if (platform !== "win32") accessSync(real, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function findOnPath(
  command: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): string | undefined {
  const pathValue = env.PATH;
  if (!pathValue) return undefined;
  const extensions =
    platform === "win32"
      ? (env.PATHEXT ?? ".EXE;.CMD;.BAT").split(";").filter(Boolean)
      : [""];
  for (const directory of pathValue.split(delimiter).filter(Boolean)) {
    for (const extension of extensions) {
      const candidate = join(directory, `${command}${extension}`);
      if (isExecutable(candidate, platform)) return realpathSync(candidate);
    }
  }
  return undefined;
}

function managedBinaryPath(home: string, platform: NodeJS.Platform): string {
  return join(home, ".folderforge", "bin", executableName(platform));
}

export function selectTunnelClientReleaseAsset(
  release: GithubRelease,
): SelectedReleaseAsset {
  if (
    typeof release.tag_name !== "string" ||
    !/^v\d+\.\d+\.\d+$/.test(release.tag_name)
  ) {
    throw new Error("GitHub returned an invalid tunnel-client release tag");
  }
  if (!Array.isArray(release.assets)) {
    throw new Error("GitHub tunnel-client release has no assets");
  }
  const expectedName = `tunnel-client-${release.tag_name}-all.tar.gz`;
  const asset = (release.assets as GithubReleaseAsset[]).find(
    (candidate) => candidate.name === expectedName,
  );
  if (!asset)
    throw new Error(`Official release asset ${expectedName} was not found`);
  if (
    typeof asset.size !== "number" ||
    !Number.isSafeInteger(asset.size) ||
    asset.size <= 0 ||
    asset.size > MAX_RELEASE_ARCHIVE_BYTES
  ) {
    throw new Error("Official tunnel-client archive has an invalid size");
  }
  if (typeof asset.browser_download_url !== "string") {
    throw new Error("Official tunnel-client archive URL is missing");
  }
  const url = new URL(asset.browser_download_url);
  if (
    url.protocol !== "https:" ||
    url.hostname !== "github.com" ||
    url.port || url.username || url.password || url.search || url.hash ||
    url.pathname !== `/openai/tunnel-client/releases/download/${release.tag_name}/${expectedName}`
  ) {
    throw new Error("Refusing a non-official tunnel-client release URL");
  }
  if (
    typeof asset.digest !== "string" ||
    !/^sha256:[0-9a-f]{64}$/.test(asset.digest)
  ) {
    throw new Error(
      "Official tunnel-client archive is missing a SHA-256 digest",
    );
  }
  return {
    tag: release.tag_name,
    version: release.tag_name.slice(1),
    name: expectedName,
    size: asset.size,
    url: asset.browser_download_url,
    sha256: asset.digest.slice("sha256:".length),
  };
}

function findExtractedBinary(
  root: string,
  target: string,
  name: string,
  depth = 0,
): string | undefined {
  if (depth > 5) return undefined;
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const path = join(root, entry.name);
    if (entry.isDirectory()) {
      const nested = findExtractedBinary(path, target, name, depth + 1);
      if (nested) return nested;
    } else if (
      entry.isFile() &&
      entry.name === name &&
      path.split(sep).slice(-3, -1).join("/") === `bin/${target}`
    ) {
      return path;
    }
  }
  return undefined;
}

async function writeVerifiedReleaseArchive(
  response: Response,
  asset: SelectedReleaseAsset,
  archivePath: string,
): Promise<void> {
  if (!response.body) {
    throw new Error("Tunnel-client archive has an invalid downloaded size");
  }
  const reader = response.body.getReader();
  const digest = createHash("sha256");
  let fd: number | undefined;
  let size = 0;
  let complete = false;
  try {
    const contentLength = response.headers.get("content-length");
    if (contentLength !== null && Number(contentLength) > MAX_RELEASE_ARCHIVE_BYTES) {
      throw new Error("Tunnel-client archive exceeds the maximum allowed size");
    }
    if (contentLength !== null && Number(contentLength) > asset.size) {
      throw new Error("Tunnel-client archive exceeds its declared size");
    }
    fd = openSync(archivePath, "wx", 0o600);
    // Validate the actual body before writing each chunk, including when no
    // Content-Length header exists. Never buffer the whole aggregate in RAM.
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_RELEASE_ARCHIVE_BYTES) {
        throw new Error("Tunnel-client archive exceeds the maximum allowed size");
      }
      if (size > asset.size) {
        throw new Error("Tunnel-client archive exceeds its declared size");
      }
      digest.update(value);
      let offset = 0;
      while (offset < value.byteLength) {
        const written = writeSync(fd, value, offset, value.byteLength - offset);
        if (written <= 0) throw new Error("Unable to write tunnel-client archive");
        offset += written;
      }
    }
    complete = true;
    if (size !== asset.size) {
      throw new Error("Tunnel-client downloaded size does not match release metadata");
    }
    if (digest.digest("hex") !== asset.sha256) {
      throw new Error("Tunnel-client SHA-256 verification failed");
    }
  } finally {
    try {
      if (fd !== undefined) closeSync(fd);
    } finally {
      if (!complete) await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  }
}

async function installOfficialTunnelClient(
  destination: string,
  fetchImpl: typeof fetch,
  platform: NodeJS.Platform,
  arch: string,
  sink: ProgressSink,
): Promise<{ path: string; version: string }> {
  sink.line("• Downloading official OpenAI tunnel-client release metadata...");
  const releaseResponse = await fetchImpl(RELEASE_API, {
    headers: {
      accept: "application/vnd.github+json",
      "user-agent": "folderforge-openai-tunnel-installer",
    },
    redirect: "error",
    signal: AbortSignal.timeout(20_000),
  });
  if (!releaseResponse.ok) {
    throw new Error(
      `GitHub release lookup returned HTTP ${releaseResponse.status}`,
    );
  }
  const asset = selectTunnelClientReleaseAsset(
    (await releaseResponse.json()) as GithubRelease,
  );
  const target = platformTarget(platform, arch);
  const binaryName = executableName(platform);
  const destinationDir = dirname(destination);
  ensureSafeDirectory(dirname(destinationDir));
  ensureSafeDirectory(destinationDir);
  ensureSafeRegularFile(destination);
  const staging = join(destinationDir, `.install-${randomUUID()}`);
  const archivePath = join(staging, asset.name);
  mkdirSync(staging, { recursive: true, mode: 0o700 });

  try {
    sink.line(`• Downloading tunnel-client ${asset.tag} for ${target}...`);
    const archiveResponse = await fetchImpl(asset.url, {
      redirect: "follow",
      signal: AbortSignal.timeout(120_000),
    });
    if (!archiveResponse.ok) {
      throw new Error(
        `Tunnel-client download returned HTTP ${archiveResponse.status}`,
      );
    }
    await writeVerifiedReleaseArchive(archiveResponse, asset, archivePath);

    const suffix = `/bin/${target}/${binaryName}`;
    await tar.x({
      cwd: staging,
      file: archivePath,
      strict: true,
      filter: (path) => path.endsWith(suffix),
    });
    const extracted = findExtractedBinary(staging, target, binaryName);
    if (!extracted) {
      throw new Error(
        `Release archive does not contain ${target}/${binaryName}`,
      );
    }
    const extractedReal = realpathSync(extracted);
    const stagingReal = `${realpathSync(staging)}${sep}`;
    if (
      !extractedReal.startsWith(stagingReal) ||
      !lstatSync(extractedReal).isFile()
    ) {
      throw new Error("Refusing an unsafe tunnel-client archive entry");
    }

    mkdirSync(destinationDir, { recursive: true, mode: 0o700 });
    const temporaryDestination = join(
      staging,
      `.${basename(destination)}-${randomUUID()}.tmp`,
    );
    copyFileSync(extractedReal, temporaryDestination, constants.COPYFILE_EXCL);
    if (platform !== "win32") chmodSync(temporaryDestination, 0o755);
    renameSync(temporaryDestination, destination);
    sink.line(`✓ Installed verified tunnel-client ${asset.tag}`);
    return { path: destination, version: asset.version };
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

function inspectTunnelClient(path: string): { path: string; version: string } {
  const real = realpathSync(path);
  const versionResult = spawnSync(real, ["--version"], {
    encoding: "utf8",
    timeout: 10_000,
    windowsHide: true,
    maxBuffer: 1024 * 1024,
  });
  if (versionResult.error || versionResult.status !== 0) {
    throw new Error(
      `Unable to execute tunnel-client at ${real}: ${versionResult.error?.message ?? versionResult.stderr?.trim() ?? `exit ${versionResult.status}`}`,
    );
  }
  const output =
    `${versionResult.stdout ?? ""}\n${versionResult.stderr ?? ""}`.trim();
  const match = output.match(/v?(\d+\.\d+\.\d+)/);

  const helpResult = spawnSync(real, ["run", "--help"], {
    encoding: "utf8",
    timeout: 10_000,
    windowsHide: true,
    maxBuffer: 2 * 1024 * 1024,
  });
  if (helpResult.error || helpResult.status !== 0) {
    throw new Error(
      `Unable to inspect tunnel-client run options at ${real}: ${helpResult.error?.message ?? helpResult.stderr?.trim() ?? `exit ${helpResult.status}`}`,
    );
  }
  const help = `${helpResult.stdout ?? ""}\n${helpResult.stderr ?? ""}`;
  const missing = REQUIRED_TUNNEL_CLIENT_FLAGS.filter(
    (flag) => !help.includes(flag),
  );
  if (missing.length > 0) {
    throw new Error(
      `Incompatible tunnel-client at ${real}; missing required options: ${missing.join(", ")}`,
    );
  }

  return {
    path: real,
    version: match?.[1] ?? (output || "unknown"),
  };
}

async function resolveTunnelClient(
  options: OpenAiTunnelOptions,
  hooks: Required<
    Pick<
      OpenAiTunnelCliHooks,
      "fetchImpl" | "homeDir" | "platform" | "arch" | "env"
    >
  >,
  previous: OpenAiTunnelReceipt | undefined,
  sink: ProgressSink,
): Promise<{ path: string; version: string }> {
  const requested =
    options.tunnelClientPath ??
    hooks.env.FOLDERFORGE_TUNNEL_CLIENT ??
    findOnPath("tunnel-client", hooks.env, hooks.platform) ??
    (previous?.tunnelClient.path &&
    isExecutable(previous.tunnelClient.path, hooks.platform)
      ? previous.tunnelClient.path
      : undefined);
  if (requested) {
    if (!isExecutable(requested, hooks.platform)) {
      throw new Error(`Tunnel-client is not executable: ${requested}`);
    }
    const inspected = inspectTunnelClient(requested);
    sink.line(`✓ tunnel-client detected (${inspected.version})`);
    return inspected;
  }

  const managed = managedBinaryPath(hooks.homeDir, hooks.platform);
  if (isExecutable(managed, hooks.platform)) {
    const inspected = inspectTunnelClient(managed);
    sink.line(`✓ Managed tunnel-client detected (${inspected.version})`);
    return inspected;
  }
  const missingClient =
    `tunnel-client not found (PATH, saved receipt, ~/.folderforge/bin/${executableName(hooks.platform)}). ` +
    "Use --tunnel-client <absolute-path> or set FOLDERFORGE_TUNNEL_CLIENT; verify with --install-only --no-install.";
  if (!options.autoInstall) {
    throw new Error(`${missingClient} Remove --no-install to install automatically.`);
  }
  const installed = await installOfficialTunnelClient(
    managed,
    hooks.fetchImpl,
    hooks.platform,
    hooks.arch,
    sink,
  ).catch((error: unknown) => {
    throw new Error(
      `${missingClient} Automatic install failed: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  });
  return inspectTunnelClient(installed.path);
}

async function canBind(port: number): Promise<boolean> {
  return await new Promise<boolean>((resolveResult) => {
    const server = createServer();
    server.unref();
    server.once("error", () => resolveResult(false));
    server.listen(port, "127.0.0.1", () => {
      server.close(() => resolveResult(true));
    });
  });
}

async function findFreePort(
  preferred: number,
  explicit: boolean,
): Promise<number> {
  if (await canBind(preferred)) return preferred;
  if (explicit) throw new Error(`Port ${preferred} is already in use`);
  return await new Promise<number>((resolveResult, reject) => {
    const server = createServer();
    server.unref();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close();
        reject(new Error("Unable to allocate a local port"));
        return;
      }
      const port = address.port;
      server.close(() => resolveResult(port));
    });
  });
}

function localOAuthMetadataUrl(port: number): string {
  return `http://127.0.0.1:${port}/.well-known/oauth-protected-resource/mcp`;
}

export function buildFolderForgeServerArgs(
  cliEntry: string,
  options: Pick<
    ResolvedRuntime,
    "mcpPort" | "dashboardPort" | "policyMode" | "toolsPreset"
  > & {
    projectRoot: string;
    configPath?: string;
    dashboard: boolean;
    auth?: OpenAiTunnelAuthReceipt;
  },
): string[] {
  const auth = options.auth ?? { mode: "token" };
  const authArgs =
    auth.mode === "oauth"
      ? (() => {
          const oauth = auth.oauth;
          if (!oauth)
            throw new Error("OAuth tunnel mode requires OAuth runtime state");
          return [
            "--auth",
            "oauth",
            "--oauth-resource",
            oauth.resource,
            "--oauth-metadata-url",
            localOAuthMetadataUrl(options.mcpPort),
            "--oauth-issuer",
            oauth.issuer,
            "--oauth-scopes",
            oauth.scopes.join(","),
            "--oauth-read-scope",
            oauth.readScope,
            "--oauth-write-scope",
            oauth.writeScope,
            "--oauth-client-registration",
            oauth.registration,
            "--oauth-algorithms",
            "RS256",
          ];
        })()
      : ["--auth", "token", "--require-auth"];
  return [
    cliEntry,
    "--project",
    options.projectRoot,
    ...(options.configPath ? ["--config", options.configPath] : []),
    "--http",
    "--host",
    "127.0.0.1",
    "--port",
    String(options.mcpPort),
    ...authArgs,
    "--policy",
    options.policyMode,
    "--tools-preset",
    options.toolsPreset,
    ...(options.dashboard && options.dashboardPort
      ? ["--dashboard-port", String(options.dashboardPort)]
      : ["--no-dashboard"]),
  ];
}

function envNamesEqual(actual: string, expected: string | undefined, platform: NodeJS.Platform): boolean {
  return expected !== undefined && (platform === "win32"
    ? actual.toUpperCase() === expected.toUpperCase()
    : actual === expected);
}

function assertDistinctLocalCredentialRef(
  apiKeyRef: string, auth: OpenAiTunnelAuthReceipt, platform: NodeJS.Platform,
): void {
  if (auth.mode === "token" && /^env:FOLDERFORGE_OPENAI_TUNNEL_LOCAL_TOKEN$/i.test(apiKeyRef)) {
    throw new Error("Control-plane API key environment name is reserved for the local tunnel credential");
  }
  if (auth.mode === "oauth" && apiKeyRef.startsWith("env:") && [
    "FOLDERFORGE_OPENAI_TUNNEL_GATEWAY_TOKEN",
    "FOLDERFORGE_HTTP_GATEWAY_TOKEN",
    "FOLDERFORGE_HTTP_GATEWAY_HEADER",
  ].some(name => envNamesEqual(name, apiKeyRef.slice(4), platform))) {
    throw new Error("Control-plane API key environment name is reserved for the generated OAuth gateway credential");
  }
}

export function buildTunnelClientArgs(
  runtime: Omit<ResolvedRuntime, "auth"> & { auth?: OpenAiTunnelAuthReceipt },
  platform: NodeJS.Platform = process.platform,
): string[] {
  const auth = runtime.auth ?? { mode: "token" };
  assertDistinctLocalCredentialRef(runtime.apiKeyRef, auth, platform);
  const header =
    auth.mode === "oauth"
      ? `${auth.gatewayHeader ?? DEFAULT_GATEWAY_HEADER}: env:FOLDERFORGE_OPENAI_TUNNEL_GATEWAY_TOKEN`
      : "X-API-Key: env:FOLDERFORGE_OPENAI_TUNNEL_LOCAL_TOKEN";
  return [
    "run",
    "--control-plane.tunnel-id",
    runtime.tunnelId,
    "--control-plane.api-key",
    runtime.apiKeyRef,
    "--mcp.server-url",
    runtime.localMcpUrl,
    "--mcp.extra-headers",
    header,
    "--mcp.discovery-extra-headers",
    header,
    "--health.listen-addr",
    "127.0.0.1:0",
    "--health.url-file",
    runtime.healthUrlFile,
    "--log.level",
    "info",
    "--log.format",
    "struct-text",
  ];
}

export function buildOpenAiTunnelChildEnvironments(
  baseEnv: NodeJS.ProcessEnv,
  apiKeyRef: string,
  localToken: string,
  auth: OpenAiTunnelAuthReceipt = { mode: "token" },
  platform: NodeJS.Platform = process.platform,
): { serverEnv: NodeJS.ProcessEnv; tunnelEnv: NodeJS.ProcessEnv } {
  assertDistinctLocalCredentialRef(apiKeyRef, auth, platform);
  const serverEnv: NodeJS.ProcessEnv = { ...baseEnv };
  const tunnelEnv: NodeJS.ProcessEnv = { ...baseEnv };

  // Windows treats environment names case-insensitively, but these spreading
  // copies are ordinary JS objects. Remove every equivalent spelling before
  // replacing an auth variable or excluding a control-plane credential.
  const sameEnvName = (actual: string, expected: string | undefined): boolean =>
    envNamesEqual(actual, expected, platform);
  const removeEnv = (env: NodeJS.ProcessEnv, name: string): void => {
    if (platform !== "win32") {
      delete env[name];
      return;
    }
    for (const key of Object.keys(env)) {
      if (sameEnvName(key, name)) delete env[key];
    }
  };
  const setEnv = (env: NodeJS.ProcessEnv, name: string, value: string): void => {
    removeEnv(env, name);
    env[name] = value;
  };
  if (auth.mode === "oauth") {
    setEnv(serverEnv, "FOLDERFORGE_HTTP_GATEWAY_TOKEN", localToken);
    setEnv(serverEnv, "FOLDERFORGE_HTTP_GATEWAY_HEADER", auth.gatewayHeader ?? DEFAULT_GATEWAY_HEADER);
    setEnv(tunnelEnv, "FOLDERFORGE_OPENAI_TUNNEL_GATEWAY_TOKEN", localToken);
  } else {
    setEnv(tunnelEnv, "FOLDERFORGE_OPENAI_TUNNEL_LOCAL_TOKEN", localToken);
  }

  // The workspace-facing FolderForge child must never inherit the control-plane
  // credential selected for tunnel-client. This prevents governed shell commands
  // from reading or forwarding the tunnel credential from their environment.
  const selectedApiKeyEnv = apiKeyRef.startsWith("env:")
    ? apiKeyRef.slice(4)
    : undefined;
  removeEnv(serverEnv, "CONTROL_PLANE_API_KEY");
  removeEnv(serverEnv, "OPENAI_API_KEY");
  if (selectedApiKeyEnv) removeEnv(serverEnv, selectedApiKeyEnv);
  for (const name of ["CONTROL_PLANE_API_KEY", "OPENAI_API_KEY"]) {
    if (!sameEnvName(name, selectedApiKeyEnv)) removeEnv(tunnelEnv, name);
  }

  for (const name of [
    "FOLDERFORGE_HTTP_TOKEN",
    "FOLDERFORGE_HTTP_GATEWAY_TOKEN",
    "FOLDERFORGE_HTTP_GATEWAY_HEADER",
    "FOLDERFORGE_OPENAI_TUNNEL_LOCAL_TOKEN",
    "FOLDERFORGE_OPENAI_TUNNEL_GATEWAY_TOKEN",
  ]) {
    if (
      auth.mode === "oauth" &&
      [
        "FOLDERFORGE_HTTP_GATEWAY_TOKEN",
        "FOLDERFORGE_HTTP_GATEWAY_HEADER",
      ].includes(name)
    ) {
      continue;
    }
    removeEnv(serverEnv, name);
  }
  for (const name of [
    "FOLDERFORGE_HTTP_TOKEN",
    "FOLDERFORGE_HTTP_GATEWAY_TOKEN",
    "FOLDERFORGE_HTTP_GATEWAY_HEADER",
    "FOLDERFORGE_OPENAI_TUNNEL_LOCAL_TOKEN",
    "FOLDERFORGE_OPENAI_TUNNEL_GATEWAY_TOKEN",
  ]) {
    if (
      auth.mode === "oauth" &&
      name === "FOLDERFORGE_OPENAI_TUNNEL_GATEWAY_TOKEN"
    ) {
      continue;
    }
    // Generated credential names have already been checked for conflicts.
    // Preserve the selected control-plane credential only for tunnel-client,
    // including aliases whose spelling differs on Windows.
    if (sameEnvName(name, selectedApiKeyEnv) ||
      (auth.mode === "token" && name === "FOLDERFORGE_OPENAI_TUNNEL_LOCAL_TOKEN")) {
      continue;
    }
    removeEnv(tunnelEnv, name);
  }

  if (auth.mode === "token") {
    // The per-run tunnel credential replaces, rather than supplements, the
    // durable Fleet/YAML and inherited API keys. Set both overrides after
    // sanitizing the selected control-plane credential, which may use either
    // environment name. An empty CSV explicitly clears configured API keys.
    setEnv(serverEnv, "FOLDERFORGE_HTTP_TOKEN", localToken);
    setEnv(serverEnv, "FOLDERFORGE_HTTP_API_KEYS", "");
    if (!sameEnvName("FOLDERFORGE_HTTP_API_KEYS", selectedApiKeyEnv)) {
      removeEnv(tunnelEnv, "FOLDERFORGE_HTTP_API_KEYS");
    }
  }

  return { serverEnv, tunnelEnv };
}

function tailFile(path: string, max = 6_000): string {
  if (!existsSync(path)) return "";
  const value = readFileSync(path, "utf8");
  return value.length <= max ? value : value.slice(-max);
}

async function waitForFolderForge(
  url: string,
  child: ChildProcess,
  logPath: string,
  timeoutMs = 30_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastError = "";
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(
        `FolderForge exited before becoming healthy.\n${tailFile(logPath)}`.trim(),
      );
    }
    try {
      const response = await fetch(url, {
        redirect: "error",
        signal: AbortSignal.timeout(2_000),
      });
      const body = (await response.json()) as { ok?: unknown };
      if (response.ok && body.ok === true) return;
      lastError = `HTTP ${response.status}`;
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }
    await new Promise((resolveSleep) => setTimeout(resolveSleep, 250));
  }
  throw new Error(
    `FolderForge health check timed out (${lastError}).\n${tailFile(logPath)}`.trim(),
  );
}

async function verifyLocalTunnelOAuth(
  runtime: ResolvedRuntime,
  gatewayToken: string,
): Promise<void> {
  if (runtime.auth.mode !== "oauth" || !runtime.auth.oauth) return;
  const header = runtime.auth.gatewayHeader ?? DEFAULT_GATEWAY_HEADER;
  const metadataUrl = localOAuthMetadataUrl(runtime.mcpPort);
  const metadataResponse = await fetch(metadataUrl, {
    method: "GET",
    headers: { [header]: gatewayToken, accept: "application/json" },
    redirect: "error",
    signal: AbortSignal.timeout(5_000),
  });
  if (!metadataResponse.ok) {
    throw new Error(
      `Local OAuth protected-resource metadata returned HTTP ${metadataResponse.status}`,
    );
  }
  const metadata = (await metadataResponse.json()) as {
    resource?: unknown;
    authorization_servers?: unknown;
  };
  if (
    metadata.resource !== runtime.auth.oauth.resource ||
    !Array.isArray(metadata.authorization_servers) ||
    !metadata.authorization_servers.includes(
      runtime.auth.oauth.issuer.replace(/\/$/, ""),
    )
  ) {
    throw new Error(
      "Local OAuth protected-resource metadata does not match tunnel OAuth state",
    );
  }

  const challengeResponse = await fetch(runtime.localMcpUrl, {
    method: "POST",
    headers: {
      [header]: gatewayToken,
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    redirect: "error",
    signal: AbortSignal.timeout(5_000),
  });
  const challenge = challengeResponse.headers.get("www-authenticate") ?? "";
  if (
    challengeResponse.status !== 401 ||
    !challenge.includes(`resource_metadata="${metadataUrl}"`) ||
    !challenge.includes(runtime.auth.oauth.readScope)
  ) {
    throw new Error(
      "Local OAuth challenge is missing the expected metadata URL or read scope",
    );
  }
}

function normalizeLocalHealthBase(raw: string): string {
  const url = new URL(raw.trim());
  if (
    url.protocol !== "http:" ||
    !["127.0.0.1", "localhost", "[::1]", "::1"].includes(url.hostname)
  ) {
    throw new Error("Tunnel-client health URL must remain on loopback HTTP");
  }
  url.pathname = url.pathname.replace(/\/$/, "");
  url.search = "";
  url.hash = "";
  return url.toString().replace(/\/$/, "");
}

async function waitForTunnelReady(
  healthUrlFile: string,
  child: ChildProcess,
  timeoutMs = 60_000,
): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  let baseUrl: string | undefined;
  let lastError = "";
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(
        `tunnel-client exited before readiness (exit ${child.exitCode})`,
      );
    }
    if (!baseUrl && existsSync(healthUrlFile)) {
      const value = readFileSync(healthUrlFile, "utf8").trim();
      if (value) baseUrl = normalizeLocalHealthBase(value);
    }
    if (baseUrl) {
      try {
        const response = await fetch(`${baseUrl}/readyz`, {
          redirect: "error",
          signal: AbortSignal.timeout(3_000),
        });
        if (response.ok) return baseUrl;
        lastError = `readyz returned HTTP ${response.status}`;
      } catch (error) {
        lastError = error instanceof Error ? error.message : String(error);
      }
    }
    await new Promise((resolveSleep) => setTimeout(resolveSleep, 300));
  }
  throw new Error(
    `Secure MCP Tunnel readiness timed out${lastError ? `: ${lastError}` : ""}`,
  );
}

function startLoggedProcess(
  command: string,
  args: string[],
  cwd: string,
  logPath: string,
  env: NodeJS.ProcessEnv,
): ChildProcess {
  mkdirSync(dirname(logPath), { recursive: true, mode: 0o700 });
  writeFileSync(logPath, "", { mode: 0o600 });
  const fd = openSync(logPath, "a", 0o600);
  try {
    return spawn(command, args, {
      cwd,
      env,
      shell: false,
      windowsHide: true,
      stdio: ["ignore", fd, fd],
    });
  } finally {
    closeSync(fd);
  }
}

async function terminateChild(child: ChildProcess | undefined): Promise<void> {
  if (!child || child.exitCode !== null || child.killed) return;
  child.kill("SIGTERM");
  await Promise.race([
    new Promise<void>((resolveExit) => child.once("exit", () => resolveExit())),
    new Promise<void>((resolveTimeout) => setTimeout(resolveTimeout, 3_000)),
  ]);
  if (child.exitCode === null) child.kill("SIGKILL");
}

function waitForExit(
  child: ChildProcess,
): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
  return new Promise((resolveExit, reject) => {
    child.once("error", reject);
    child.once("exit", (code, signal) => resolveExit({ code, signal }));
  });
}

function bindChatGptOAuthRuntime(
  auth: OpenAiTunnelAuthReceipt,
  serverPid: number | undefined,
  startedAt: string,
): void {
  if (auth.mode !== "oauth" || !auth.oauth || !serverPid) return;
  const path = auth.oauth.connectionReceiptPath;
  ensureSafeDirectory(dirname(path));
  ensureSafeRegularFile(path);
  const receipt = readConnectionReceipt(path);
  if (
    receipt.provider !== "auth0" ||
    receipt.resource !== auth.oauth.resource ||
    receipt.issuer.replace(/\/$/, "") !== auth.oauth.issuer.replace(/\/$/, "")
  ) {
    throw new Error("Refusing to bind a mismatched ChatGPT OAuth receipt");
  }
  receipt.processes.serverPid = serverPid;
  beginChatGptRuntimeEvidence(receipt, serverPid, startedAt);
  receipt.checks.localServer = "pass";
  receipt.updatedAt = new Date().toISOString();
  refreshChatGptLifecycle(receipt, true, true);
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(receipt, null, 2)}\n`, {
    mode: 0o600,
  });
  chmodSync(temporary, 0o600);
  renameSync(temporary, path);
}

async function waitForTunnelOAuthClient(
  options: OpenAiTunnelOptions,
  auth: OpenAiTunnelAuthReceipt,
  executeImpl: typeof executeChatGptCli,
  sink: ProgressSink,
): Promise<void> {
  if (auth.mode !== "oauth" || !auth.oauth || !options.oauthWait) return;
  sink.line(
    "• Waiting for ChatGPT OAuth registration and repairing the DCR client...",
  );
  const result = await executeImpl(
    [
      "repair",
      "--project",
      options.projectRoot,
      "--no-start",
      "--wait",
      ...(options.oauthTenant ? ["--tenant", options.oauthTenant] : []),
      ...options.oauthLoginConnections.flatMap((connection) => [
        "--login-connection",
        connection,
      ]),
    ],
    {
      cwd: options.projectRoot,
      onLine: (line) => sink.line(line),
    },
  );
  if (result.exitCode !== 0) {
    throw new Error(
      `ChatGPT OAuth lifecycle repair failed. ${result.output.trim()}`.trim(),
    );
  }
  if (result.receipt?.checks.chatgptClient === "pass") {
    sink.line("✓ ChatGPT OAuth client detected and repaired");
  } else {
    sink.line(
      "⚠ ChatGPT OAuth client was not detected before the wait timeout; the tunnel remains running",
    );
  }
}

function openUrl(url: string, platform: NodeJS.Platform): void {
  const command =
    platform === "darwin" ? "open" : platform === "win32" ? "cmd" : "xdg-open";
  const args = platform === "win32" ? ["/c", "start", "", url] : [url];
  const child = spawn(command, args, {
    detached: true,
    shell: false,
    windowsHide: true,
    stdio: "ignore",
  });
  child.on("error", () => {
    // Opening a convenience URL is best-effort and must not crash the supervisor.
  });
  child.unref();
}

async function resolveRuntime(
  options: OpenAiTunnelOptions,
  hooks: Required<
    Pick<
      OpenAiTunnelCliHooks,
      "fetchImpl" | "homeDir" | "platform" | "arch" | "env"
    >
  >,
  previous: OpenAiTunnelReceipt | undefined,
  sink: ProgressSink,
): Promise<ResolvedRuntime> {
  const defaults = profileDefaults(options.profile);
  const tunnelId = validateTunnelId(
    options.tunnelId ??
      hooks.env.CONTROL_PLANE_TUNNEL_ID ??
      previous?.tunnelId ??
      "",
  );
  const apiKeyRef = resolveApiKeyRef(
    options,
    previous,
    hooks.env,
    hooks.platform,
  );
  const tunnelClient = await resolveTunnelClient(
    options,
    hooks,
    previous,
    sink,
  );
  const mcpPort = await findFreePort(
    options.port ?? DEFAULT_MCP_PORT,
    options.port !== undefined,
  );
  const dashboardPort = options.dashboard
    ? await findFreePort(
        options.dashboardPort ?? DEFAULT_DASHBOARD_PORT,
        options.dashboardPort !== undefined,
      )
    : undefined;
  const paths = statePaths(options.projectRoot);
  return {
    tunnelId,
    apiKeyRef,
    policyMode: options.policyMode ?? defaults.policyMode,
    toolsPreset: options.toolsPreset ?? defaults.toolsPreset,
    tunnelClientPath: tunnelClient.path,
    tunnelClientVersion: tunnelClient.version,
    mcpPort,
    ...(dashboardPort !== undefined ? { dashboardPort } : {}),
    localMcpUrl: `http://127.0.0.1:${mcpPort}/mcp`,
    healthUrlFile: paths.healthUrl,
    serverLog: paths.serverLog,
    auth: { mode: "token" },
  };
}

export async function executeOpenAiTunnelCli(
  argv: string[],
  hooks: OpenAiTunnelCliHooks = {},
): Promise<OpenAiTunnelCliResult> {
  const sink = progressSink(hooks.onLine);
  let options: OpenAiTunnelOptions;
  try {
    options = parseOpenAiTunnelArgs(argv);
  } catch (error) {
    if (error instanceof Error && error.message === "HELP") {
      return { exitCode: 0, output: openAiTunnelHelp() };
    }
    return {
      exitCode: 1,
      output: `${error instanceof Error ? error.message : String(error)}\n\n${openAiTunnelHelp()}`,
    };
  }

  if (options.allowCriticalInDanger) {
    sink.line("! Legacy critical-bypass flag ignored: danger mode is already autonomous.");
  }

  const resolvedHooks = {
    fetchImpl: hooks.fetchImpl ?? fetch,
    cliEntry: hooks.cliEntry ?? CLI_ENTRY,
    homeDir: hooks.homeDir ?? homedir(),
    platform: hooks.platform ?? process.platform,
    arch: hooks.arch ?? process.arch,
    env: hooks.env ?? process.env,
    stdoutIsTty: hooks.stdoutIsTty ?? Boolean(process.stdout.isTTY),
    executeChatGptCliImpl: hooks.executeChatGptCliImpl ?? executeChatGptCli,
  };

  let server: ChildProcess | undefined;
  let tunnel: ChildProcess | undefined;
  let stopping = false;
  let signalHandler: (() => void) | undefined;
  let paths = statePaths(options.projectRoot);
  try {
    const projectStat = statSync(options.projectRoot);
    if (!projectStat.isDirectory())
      throw new Error("--project must be a directory");
    options.projectRoot = realpathSync(options.projectRoot);
    paths = statePaths(options.projectRoot);
    ensureSafeDirectory(paths.stateDir);
    ensureSafeRegularFile(paths.healthUrl);
    ensureSafeRegularFile(paths.serverLog);
    const previous = readOpenAiTunnelReceipt(paths.receipt);
    if (previous && resolve(previous.projectRoot) !== options.projectRoot) {
      throw new Error(
        `OpenAI tunnel receipt belongs to a different project: ${previous.projectRoot}`,
      );
    }

    if (options.installOnly) {
      const tunnelClient = await resolveTunnelClient(
        options,
        resolvedHooks,
        previous,
        sink,
      );
      sink.line(
        `✓ tunnel-client ${tunnelClient.version} ready at ${tunnelClient.path}`,
      );
      return { exitCode: 0, output: sink.output() };
    }

    const runtime = await resolveRuntime(
      options,
      resolvedHooks,
      previous,
      sink,
    );
    if (runtime.toolsPreset !== "adaptive") {
      sink.line(`! ${MCP_TOOL_LIST_COMPATIBILITY_HINT}`);
    }
    runtime.auth = await resolveTunnelAuth(
      options,
      runtime,
      previous,
      resolvedHooks.env,
      resolvedHooks.executeChatGptCliImpl,
      sink,
    );

    const serverArgs = buildFolderForgeServerArgs(resolvedHooks.cliEntry, {
      projectRoot: options.projectRoot,
      ...(options.configPath ? { configPath: options.configPath } : {}),
      dashboard: options.dashboard,
      mcpPort: runtime.mcpPort,
      ...(runtime.dashboardPort !== undefined
        ? { dashboardPort: runtime.dashboardPort }
        : {}),
      policyMode: runtime.policyMode,
      toolsPreset: runtime.toolsPreset,
      auth: runtime.auth,
    });
    const tunnelArgs = buildTunnelClientArgs(runtime, resolvedHooks.platform);
    if (options.dryRun) {
      sink.line("✓ OpenAI Secure MCP Tunnel launch plan is valid");
      sink.line(`  project: ${options.projectRoot}`);
      sink.line(`  tunnel: ${runtime.tunnelId}`);
      sink.line(`  API key: ${runtime.apiKeyRef}`);
      sink.line(
        `  local MCP: ${runtime.localMcpUrl} (${runtime.auth.mode === "oauth" ? "OAuth + gateway guard" : "token-authenticated"})`,
      );
      if (runtime.auth.mode === "oauth" && runtime.auth.oauth) {
        sink.line(`  OAuth resource: ${runtime.auth.oauth.resource}`);
        sink.line(`  OAuth issuer: ${runtime.auth.oauth.issuer}`);
        sink.line(
          `  local metadata: ${localOAuthMetadataUrl(runtime.mcpPort)}`,
        );
      }
      sink.line(`  policy/tools: ${runtime.policyMode}/${runtime.toolsPreset}`);
      sink.line(
        `  tunnel-client: ${runtime.tunnelClientPath} (${runtime.tunnelClientVersion})`,
      );
      sink.line(
        `  FolderForge argv: ${process.execPath} ${serverArgs.join(" ")}`,
      );
      sink.line(
        `  tunnel-client argv: ${runtime.tunnelClientPath} ${tunnelArgs.join(" ")}`,
      );
      return { exitCode: 0, output: sink.output() };
    }

    if (!existsSync(resolvedHooks.cliEntry)) {
      throw new Error(
        `Built FolderForge CLI not found at ${resolvedHooks.cliEntry}. Run npm run build and retry.`,
      );
    }
    try {
      unlinkSync(runtime.healthUrlFile);
    } catch {
      // No stale health file.
    }

    const localToken = randomBytes(32).toString("hex");
    const { serverEnv, tunnelEnv } = buildOpenAiTunnelChildEnvironments(
      resolvedHooks.env,
      runtime.apiKeyRef,
      localToken,
      runtime.auth,
      resolvedHooks.platform,
    );

    sink.line(`• Starting FolderForge for ${options.projectRoot}...`);
    const startedAt = new Date().toISOString();
    server = startLoggedProcess(
      process.execPath,
      serverArgs,
      options.projectRoot,
      runtime.serverLog,
      serverEnv,
    );
    await waitForFolderForge(
      `http://127.0.0.1:${runtime.mcpPort}/healthz`,
      server,
      runtime.serverLog,
    );
    if (runtime.auth.mode === "oauth") {
      await verifyLocalTunnelOAuth(runtime, localToken);
      sink.line(
        `✓ Local OAuth + gateway-protected MCP ready at ${runtime.localMcpUrl}`,
      );
    } else {
      sink.line(
        `✓ Local token-authenticated MCP ready at ${runtime.localMcpUrl}`,
      );
    }
    if (options.dashboard && runtime.dashboardPort) {
      sink.line(
        `✓ Approval dashboard: http://127.0.0.1:${runtime.dashboardPort}`,
      );
    }

    sink.line(`• Connecting OpenAI Secure MCP Tunnel ${runtime.tunnelId}...`);
    tunnel = spawn(runtime.tunnelClientPath, tunnelArgs, {
      cwd: options.projectRoot,
      env: tunnelEnv,
      shell: false,
      windowsHide: true,
      stdio: "inherit",
    });

    signalHandler = (): void => {
      if (stopping) return;
      stopping = true;
      if (tunnel && tunnel.exitCode === null) tunnel.kill("SIGTERM");
      if (server && server.exitCode === null) server.kill("SIGTERM");
    };
    process.once("SIGINT", signalHandler);
    process.once("SIGTERM", signalHandler);

    const healthBase = await waitForTunnelReady(runtime.healthUrlFile, tunnel);
    bindChatGptOAuthRuntime(runtime.auth, server.pid, startedAt);
    const now = new Date().toISOString();
    const receipt: OpenAiTunnelReceipt = {
      version: 2,
      provider: "openai-secure-mcp-tunnel",
      projectRoot: options.projectRoot,
      tunnelId: runtime.tunnelId,
      apiKeyRef: runtime.apiKeyRef,
      profile: options.profile,
      policyMode: runtime.policyMode,
      toolsPreset: runtime.toolsPreset,
      dashboard: options.dashboard,
      auth: runtime.auth,
      tunnelClient: {
        path: runtime.tunnelClientPath,
        version: runtime.tunnelClientVersion,
      },
      lastRuntime: {
        mcpPort: runtime.mcpPort,
        ...(runtime.dashboardPort !== undefined
          ? { dashboardPort: runtime.dashboardPort }
          : {}),
        localMcpUrl: runtime.localMcpUrl,
        tunnelUiUrl: `${healthBase}/ui`,
      },
      createdAt: previous?.createdAt ?? now,
      updatedAt: now,
    };
    writeOpenAiTunnelReceipt(paths.receipt, receipt);

    sink.line("✓ OpenAI Secure MCP Tunnel is healthy and ready");
    sink.line(`  Tunnel UI: ${healthBase}/ui`);
    sink.line(`  ChatGPT settings: ${CHATGPT_CONNECTORS_URL}`);
    sink.line(`  Select or paste tunnel ID: ${runtime.tunnelId}`);
    sink.line("  Press Ctrl+C to stop FolderForge and the tunnel.");

    const shouldOpen = options.openBrowser ?? resolvedHooks.stdoutIsTty;
    if (shouldOpen) {
      openUrl(`${healthBase}/ui`, resolvedHooks.platform);
      openUrl(CHATGPT_CONNECTORS_URL, resolvedHooks.platform);
    }

    await waitForTunnelOAuthClient(
      options,
      runtime.auth,
      resolvedHooks.executeChatGptCliImpl,
      sink,
    );

    const exit = await waitForExit(tunnel);
    if (stopping || exit.signal === "SIGINT" || exit.signal === "SIGTERM") {
      return { exitCode: 0, output: sink.output(), receipt };
    }
    if (exit.code !== 0) {
      throw new Error(
        `tunnel-client exited unexpectedly with code ${exit.code}`,
      );
    }
    return { exitCode: 0, output: sink.output(), receipt };
  } catch (error) {
    sink.line(`✗ ${error instanceof Error ? error.message : String(error)}`);
    return { exitCode: 1, output: sink.output() };
  } finally {
    if (signalHandler) {
      process.removeListener("SIGINT", signalHandler);
      process.removeListener("SIGTERM", signalHandler);
    }
    await terminateChild(tunnel);
    await terminateChild(server);
    try {
      unlinkSync(paths.healthUrl);
    } catch {
      // Best-effort per-run cleanup.
    }
  }
}
