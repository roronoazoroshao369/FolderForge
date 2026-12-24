#!/usr/bin/env node
import {
  loadConfig,
  applyHttpAuthDefaults,
  validateConfig,
} from "./runtime/config.js";
import { Container } from "./runtime/container.js";
import { delimiter, resolve } from "node:path";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { FleetIpcClient, FLEET_MANAGED_IPC_FLAG } from "./provisioner/fleet-ipc.js";
import { canonicalExistingPath, samePath } from "./core/path-identity.js";
import { workspaceFingerprint } from "./operator/trusted-host-scope.js";
import { deriveManagedChildReady } from "./provisioner/managed-child-config.js";
import type { ManagedAuthorityGuard } from "./server/managed-authority.js";
import { stopManagedProcessTrees } from "./runtime/shutdown.js";
import {
  buildRegistry,
  disposeAllAutonomySchedules,
  registerAdapterTools,
  rehydrateAutonomySchedules,
  resolveActiveTools,
} from "./tools/index.js";
import { createMcpServer } from "./server/mcp-server.js";
import { createModernMcpServer } from "./server/protocol/modern-adapter.js";
import { startStdioTransport, startDualStdioTransport } from "./server/transports/stdio.js";
import { startHttpTransport } from "./server/transports/http.js";
import { startDashboard, isLoopbackHost } from "./dashboard/server.js";
import { logger } from "./core/logger.js";
import { readFolderForgeVersion } from "./core/version.js";
import { executeDoctorCli } from "./doctor/index.js";
import { executeBrowserSetupCli } from "./setup/browser.js";
import { executeChatGptCli } from "./chatgpt/cli.js";
import { executeOpenAiTunnelCli } from "./chatgpt/openai-tunnel.js";
import type { OAuthHttpAuthConfig, ToolPrincipal } from "./core/types.js";
import {
  STDIO_AGENT_PRINCIPAL,
  withExecutionContext,
} from "./core/principal.js";
import { executeDistributedCli } from "./distributed/cli.js";
import { executePluginSdkCli } from "./plugins/sdk-cli.js";
import { executeConnectClientCli, executeInitCli } from "./onboarding/cli.js";
import { executeControlCli } from "./control/cli.js";
import { defaultOriginDeps, executeOriginCli } from "./control/origin.js";
import { defaultTunnelDeps, executeTunnelCli } from "./control/tunnel.js";
import { executeShareCli } from "./share/cli.js";
import { executeMultiProjectCli } from "./multiproject/cli.js";
import { executeHostOperatorCli, defaultHostConsentRoot } from "./operator/trusted-host-cli.js";
import { executeSshDashboardCli } from "./operator/ssh-dashboard-launcher.js";
import { openLocalOwnerBrowser } from "./operator/local-owner-launcher.js";
import { TrustedHostStore } from "./operator/trusted-host-store.js";
import { isSshDashboardHelperCommand, runSshDashboardHelper } from "./operator/ssh-session-helper.js";
import { openSshOperatorIpcClient } from "./operator/ssh-operator-ipc.js";
import {
  startSshOperatorRuntime,
  sshOperatorIpcSocketPath,
  type SshOperatorRuntime,
} from "./operator/ssh-session-runtime.js";
import { startTrustedHostRevocationMonitor } from "./operator/trusted-host-monitor.js";
import { ensureRuntimeNodeOnPath } from "./runtime/node-path.js";
import { reapOrphanedSandboxContainers } from "./sandbox/launcher.js";

ensureRuntimeNodeOnPath();

const VERSION = readFolderForgeVersion();

interface CliArgs {
  project?: string;
  allowDirs?: string[];
  config?: string;
  stdio: boolean;
  http: boolean;
  port?: number;
  host?: string;
  dashboard: boolean;
  dashboardPort?: number;
  toolsPreset?: string;
  toolsGroups?: string[];
  toolsEnable?: string[];
  toolsDisable?: string[];
  policyMode?: string;
  token?: string;
  apiKeys?: string[];
  requireAuth?: boolean;
  allowUnauthenticatedTunnel?: boolean;
  authMode?: "none" | "token" | "oauth";
  oauthResource?: string;
  oauthMetadataUrl?: string;
  oauthIssuer?: string;
  oauthScopes?: string[];
  oauthReadScope?: string;
  oauthWriteScope?: string;
  oauthClientRegistration?: "cimd" | "dcr" | "predefined";
  oauthJwksUri?: string;
  oauthTrustedJwksHosts?: string[];
  oauthAlgorithms?: string[];
  oauthResourceDocumentation?: string;
  unsafeOauthHttp?: boolean;
  allowCriticalInDanger?: boolean;
  fleetManagedIpc?: boolean;
}

function parseArgs(argv: string[]): CliArgs {
  const args: CliArgs = { stdio: false, http: false, dashboard: true };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = (): string | undefined => {
      const value = argv[++i];
      if (value === undefined || value.startsWith("-")) {
        throw new Error(`Missing value for ${a}. Run \`folderforge --help\` for usage.`);
      }
      return value;
    };
    switch (a) {
      case "--project":
      case "-p": {
        const v = next();
        if (v !== undefined) args.project = v;
        break;
      }
      case "--allow-dir": {
        const v = next();
        if (v !== undefined) (args.allowDirs ??= []).push(v);
        break;
      }
      case "--config":
      case "-c": {
        const v = next();
        if (v !== undefined) args.config = v;
        break;
      }
      case FLEET_MANAGED_IPC_FLAG:
        args.fleetManagedIpc = true;
        break;
      case "--stdio":
        args.stdio = true;
        break;
      case "--http":
        args.http = true;
        break;
      case "--port":
        args.port = Number(next());
        break;
      case "--host": {
        const v = next();
        if (v !== undefined) args.host = v;
        break;
      }
      case "--dashboard-port":
        args.dashboardPort = Number(next());
        break;
      case "--no-dashboard":
        args.dashboard = false;
        break;
      case "--tools-preset": {
        const v = next();
        if (v !== undefined) args.toolsPreset = v;
        break;
      }
      case "--tools-groups": {
        const v = next();
        if (v !== undefined)
          args.toolsGroups = v
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean);
        break;
      }
      case "--tools-enable": {
        const v = next();
        if (v !== undefined)
          args.toolsEnable = v
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean);
        break;
      }
      case "--tools-disable": {
        const v = next();
        if (v !== undefined)
          args.toolsDisable = v
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean);
        break;
      }
      case "--policy":
      case "--policy-mode": {
        const v = next();
        if (v !== undefined) {
          const validModes = ["readonly", "safe", "dev", "danger"];
          if (!validModes.includes(v)) {
            throw new Error(
              `Invalid ${a} value: ${v}. Expected readonly|safe|dev|danger.`,
            );
          }
          args.policyMode = v;
        }
        break;
      }
      case "--token": {
        const v = next();
        if (v !== undefined) args.token = v;
        break;
      }
      case "--api-key": {
        const v = next();
        if (v !== undefined) {
          (args.apiKeys ??= []).push(
            ...v
              .split(",")
              .map((s) => s.trim())
              .filter(Boolean),
          );
        }
        break;
      }
      case "--require-auth":
        args.requireAuth = true;
        break;
      case "--allow-unauthenticated-tunnel":
        args.allowUnauthenticatedTunnel = true;
        break;
      case "--auth": {
        const v = next();
        if (v !== undefined)
          args.authMode = v as NonNullable<CliArgs["authMode"]>;
        break;
      }
      case "--oauth-resource": {
        const v = next();
        if (v !== undefined) args.oauthResource = v;
        break;
      }
      case "--oauth-metadata-url": {
        const v = next();
        if (v !== undefined) args.oauthMetadataUrl = v;
        break;
      }
      case "--oauth-issuer": {
        const v = next();
        if (v !== undefined) args.oauthIssuer = v;
        break;
      }
      case "--oauth-scopes": {
        const v = next();
        if (v !== undefined)
          args.oauthScopes = v
            .split(",")
            .map((item) => item.trim())
            .filter(Boolean);
        break;
      }
      case "--oauth-read-scope": {
        const v = next();
        if (v !== undefined) args.oauthReadScope = v;
        break;
      }
      case "--oauth-write-scope": {
        const v = next();
        if (v !== undefined) args.oauthWriteScope = v;
        break;
      }
      case "--oauth-client-registration": {
        const v = next();
        if (v !== undefined) {
          args.oauthClientRegistration = v as NonNullable<
            CliArgs["oauthClientRegistration"]
          >;
        }
        break;
      }
      case "--oauth-jwks-uri": {
        const v = next();
        if (v !== undefined) args.oauthJwksUri = v;
        break;
      }
      case "--oauth-trusted-jwks-hosts": {
        const v = next();
        if (v !== undefined)
          args.oauthTrustedJwksHosts = v
            .split(",")
            .map((item) => item.trim())
            .filter(Boolean);
        break;
      }
      case "--oauth-algorithms": {
        const v = next();
        if (v !== undefined)
          args.oauthAlgorithms = v
            .split(",")
            .map((item) => item.trim())
            .filter(Boolean);
        break;
      }
      case "--oauth-resource-documentation": {
        const v = next();
        if (v !== undefined) args.oauthResourceDocumentation = v;
        break;
      }
      case "--unsafe-oauth-http":
        args.unsafeOauthHttp = true;
        break;
      case "--dangerously-allow-critical":
        args.allowCriticalInDanger = true;
        break;
      case "--version":
      case "-v":
        process.stdout.write(`folderforge ${VERSION}\n`);
        process.exit(0);
        break;
      case "--help":
      case "-h":
        printHelp();
        process.exit(0);
        break;
      default:
        // Silently ignoring an unrecognized flag is dangerous: a single typo in a
        // security flag (e.g. --apiKey instead of --api-key) drops the credential.
        // Unknown positional tokens are just as misleading because a mistyped command
        // otherwise falls through to server startup and exits successfully on stdio.
        throw new Error(
          `${a?.startsWith("-") ? "Unknown argument" : "Unknown command"}: ${a}. ` +
            "Run `folderforge --help` for supported commands and flags.",
        );
    }
  }
  if (args.http && args.stdio) {
    throw new Error("--http and --stdio cannot be combined. Choose one MCP transport.");
  }
  return args;
}

function printHelp(): void {
  process.stdout.write(
    [
      "FolderForge - local development control plane for AI coding agents",
      "",
      "Usage: folderforge [command] [options]",
      "",
      "Commands:",
      "  init                   Create an explicit observe|develop|trusted-automation profile",
      "  doctor                 Run read-only installation and workspace diagnostics",
      "  setup browser          Install package-compatible Playwright Chromium (explicit opt-in)",
      "  connect <client>       Configure cursor|vscode|claude|generic stdio clients",
      "  connect chatgpt        Connect through OpenAI Tunnel or public OAuth",
      "  chatgpt <command>      status|doctor|repair|start|stop|disconnect",
      "  multi-project serve --config <file>  Opt-in loopback gateway for approved independent projects",
      "  distributed serve      Start the authenticated remote-worker coordinator API",
      "  worker init|run        Create a worker identity or run an allowlisted remote worker",
      "  plugin <command>       init|validate|test|pack|keygen|sign plugin SDK workflow",
      "  control <command>      start|stop|status|open the local Mission Control plane",
      "  dashboard ssh --host <ssh-alias>  Open a verified browser over one trusted SSH login",
      "  origin <command>       install|uninstall|status a supervised boot-persistent MCP origin (systemd)",
      "  tunnel <command>       install|uninstall|status a supervised named cloudflared tunnel (systemd)",
      "  share                  Temporary trial env: share [--tunnel openai|cloudflare|none] [--auth token|oauth]",
      "",
      "Options:",
      "  -p, --project <dir>      Project root to activate (default: cwd)",
      "  -c, --config <file>      Path to a YAML config file",
      "      --stdio              Serve MCP over stdio (default for agent clients)",
      "      --http               Serve MCP over Streamable HTTP (cannot be combined with --stdio)",
      "      --port <n>           HTTP MCP port (default 7331)",
      "      --host <addr>        Bind address (default 127.0.0.1)",
      "      --dashboard-port <n> Dashboard port (default 7332)",
      "      --no-dashboard       Disable the local dashboard",
      "      --token <secret>     Bearer/API token required on the HTTP MCP endpoint",
      "      --api-key <csv>      Additional accepted API keys (repeatable / comma-separated)",
      "      --require-auth       Enforce auth even on a loopback (localhost) bind",
      "      --allow-unauthenticated-tunnel  Start unauthenticated even if a tunnel client is running",
      "      --auth <mode>        HTTP auth mode (none|token|oauth)",
      "      --oauth-resource <url> Canonical public MCP resource URL",
      "      --oauth-metadata-url <url> Local RFC 9728 metadata URL override for trusted gateways",
      "      --oauth-issuer <url> External authorization-server issuer",
      "      --oauth-scopes <csv> OAuth scopes advertised by FolderForge",
      "      --oauth-read-scope <s> Scope required for read-only MCP access",
      "      --oauth-write-scope <s> Scope required for mutating tools",
      "      --oauth-client-registration <mode> cimd|dcr|predefined (default cimd)",
      "      --oauth-jwks-uri <url> Trusted JWKS URI override",
      "      --oauth-trusted-jwks-hosts <csv> Exact allowlisted JWKS host[:port] values",
      "      --oauth-algorithms <csv> Accepted asymmetric JWT algorithms",
      "      --oauth-resource-documentation <url> Public OAuth resource documentation URL",
      "      --unsafe-oauth-http Development only: allow loopback HTTP issuer/resource",
      "      --tools-preset <id>  Limit advertised tools: vibe|vibe-lite|readonly|full|godot|adaptive (small typed core + governed call_runtime_tool gateway)",
      "      --tools-groups <csv> Limit advertised tools to these groups (e.g. file,search,git)",
      "      --tools-enable <csv> Always-keep tool names (added back on top of the filter)",
      "      --tools-disable <csv> Drop these tool names from the advertised list",
      "      --policy <mode>      Policy mode at startup (readonly|safe|dev|danger)",
      "      --dangerously-allow-critical  Deprecated no-op; danger mode already bypasses approvals",
      "  -v, --version            Print version and exit",
      "  -h, --help               Show this help",
      "",
    ].join("\n"),
  );
}

// Adapter discovery can spawn children before a transport is listening. Retain
// only this runtime's startup-owned cleanup handles for rejected startup; never
// sweep persisted Fleet inventory because this CLI could not finish booting.
let cleanupOnFatalStartup: (() => Promise<void>) | undefined;

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  // App-open helper: spawned under the actual user's OS account by
  // 'folderforge control start/open'. Never callable through Dashboard HTTP.
  if (argv[0] === "operator" && argv[1] === "dashboard-session" &&
      argv[2] === "open-local") {
    await openLocalOwnerBrowser(argv.slice(3));
    return;
  }
  if (argv[0] === "dashboard" && argv[1] === "ssh") {
    await executeSshDashboardCli(argv.slice(2));
    return;
  }
  if (argv[0] === "multi-project") {
    await executeMultiProjectCli(argv.slice(1));
    return;
  }
  if (argv[0] === "distributed" || argv[0] === "worker") {
    await executeDistributedCli(argv);
    return;
  }
  if (argv[0] === "plugin") {
    const result = await executePluginSdkCli(argv.slice(1));
    process.stdout.write(result.output);
    process.exitCode = result.exitCode;
    return;
  }
  if (argv[0] === "init") {
    const result = executeInitCli(argv.slice(1));
    process.stdout.write(result.output);
    process.exitCode = result.exitCode;
    return;
  }
  if (argv[0] === "doctor") {
    const result = await executeDoctorCli(argv.slice(1));
    process.stdout.write(result.output);
    process.exitCode = result.exitCode;
    return;
  }
  if (argv[0] === "setup") {
    const result = executeBrowserSetupCli(argv.slice(1));
    process.stdout.write(result.output);
    process.exitCode = result.exitCode;
    return;
  }
  if (argv[0] === "connect" && argv[1] !== "chatgpt") {
    const result = executeConnectClientCli(argv.slice(1));
    process.stdout.write(result.output);
    process.exitCode = result.exitCode;
    return;
  }
  if (
    argv[0] === "connect" &&
    argv[1] === "chatgpt" &&
    argv.includes("--openai-tunnel")
  ) {
    let streamed = false;
    const result = await executeOpenAiTunnelCli(["connect", ...argv.slice(2)], {
      onLine: (line: string) => {
        streamed = true;
        process.stdout.write(`${line}\n`);
      },
    });
    if (!streamed) process.stdout.write(result.output);
    process.exitCode = result.exitCode;
    return;
  }
  if (argv[0] === "connect" && argv[1] === "chatgpt") {
    const chatGptArgv = ["connect", ...argv.slice(2)];
    const json = chatGptArgv.includes("--json");
    let streamed = false;
    const result = await executeChatGptCli(chatGptArgv, {
      ...(json
        ? {}
        : {
            onLine: (line: string) => {
              streamed = true;
              process.stdout.write(`${line}\n`);
            },
          }),
    });
    if (json || !streamed) process.stdout.write(result.output);
    process.exitCode = result.exitCode;
    return;
  }
  if (argv[0] === "chatgpt") {
    const chatGptArgv = argv.slice(1);
    const json = chatGptArgv.includes("--json");
    let streamed = false;
    const result = await executeChatGptCli(chatGptArgv, {
      ...(json
        ? {}
        : {
            onLine: (line: string) => {
              streamed = true;
              process.stdout.write(`${line}\n`);
            },
          }),
    });
    if (json || !streamed) process.stdout.write(result.output);
    process.exitCode = result.exitCode;
    return;
  }
  if (argv[0] === "operator" && argv[1] === "dashboard-session") {
    // CLI authentication is supplied by the real SSH remote-exec OS account.
    // Never allow an HTTP header, Dashboard token or caller-provided UID to
    // select this helper. The protected IPC must already belong to the host.
    if (!isSshDashboardHelperCommand(argv)) {
      throw new Error("SSH_OPERATOR_HELPER_USAGE");
    }
    if (typeof process.getuid !== "function") {
      throw new Error("SSH_OPERATOR_PLATFORM_UNSUPPORTED");
    }
    const uid = process.getuid();
    const ipc = await openSshOperatorIpcClient(
      sshOperatorIpcSocketPath(defaultHostConsentRoot()), uid,
    );
    await runSshDashboardHelper({
      osUid: uid, stdin: process.stdin, stdout: process.stdout,
    }, ipc);
    return;
  }
  if (argv[0] === "operator" && argv[1] === "trusted-host") {
    const result = await executeHostOperatorCli(argv.slice(2));
    process.stdout.write(result.output);
    process.exitCode = result.exitCode;
    return;
  }
  if (argv[0] === "control") {
    const result = await executeControlCli(argv.slice(1));
    process.stdout.write(result.output);
    process.exitCode = result.exitCode;
    return;
  }
  if (argv[0] === "origin") {
    const result = executeOriginCli(argv.slice(1), defaultOriginDeps());
    process.stdout.write(result.output);
    process.exitCode = result.exitCode;
    return;
  }
  if (argv[0] === "tunnel") {
    const result = executeTunnelCli(argv.slice(1), defaultTunnelDeps());
    process.stdout.write(result.output);
    process.exitCode = result.exitCode;
    return;
  }
  if (argv[0] === "share") {
    // share streams its own output live (long-running foreground command);
    // result.output mirrors the full transcript for tests and embedders.
    const result = await executeShareCli(argv.slice(1));
    process.exitCode = result.exitCode;
    return;
  }

  const args = parseArgs(argv);
  const managedClient = args.fleetManagedIpc ? new FleetIpcClient() : undefined;
  if (managedClient && (!args.config || !args.project)) throw new Error('FLEET_MANAGED_CONFIG_REQUIRED');
  // Read and parse one immutable snapshot; the parent compares its full hash
  // with the exact generated configuration before the HTTP listener opens.
  const managedConfigSnapshot = managedClient ? readFileSync(args.config!, 'utf8') : undefined;
  const managedConfigSha256 = managedConfigSnapshot !== undefined
    ? createHash('sha256').update(managedConfigSnapshot).digest('hex') : undefined;
  // Refuse unverified config bytes before any project/runtime initialization
  // (including adapters, dashboard or sandbox reconciliation).
  const managedAttachment = managedClient
    ? await managedClient.preflight(managedConfigSha256!) : undefined;
  if (managedClient) {
    if (!args.http || args.stdio || args.dashboard || args.allowDirs?.length || args.toolsGroups || args.toolsEnable || args.toolsDisable ||
        args.token || args.apiKeys?.length || args.authMode || args.allowUnauthenticatedTunnel ||
        process.env.FOLDERFORGE_HTTP_GATEWAY_TOKEN?.trim()) throw new Error('FLEET_MANAGED_PROFILE_MISMATCH');
  }
  const envAllowDirsRaw = process.env.FOLDERFORGE_ALLOWED_DIRS?.trim();
  delete process.env.FOLDERFORGE_ALLOWED_DIRS;

  const config = loadConfig({
    ...(managedConfigSnapshot !== undefined ? { managedConfigSnapshot } : {}),
    ...(args.config !== undefined ? { configPath: args.config } : {}),
    ...(args.project !== undefined ? { projectRoot: args.project } : {}),
  });
  if (!managedClient) {
    const extraDirs = [
      ...(envAllowDirsRaw ? envAllowDirsRaw.split(delimiter).map(s => s.trim()).filter(Boolean) : []),
      ...(args.allowDirs ?? []),
    ].map(dir => resolve(config.workspace.defaultProject, dir));
    if (extraDirs.length > 0) {
      const merged = [...new Set([...config.workspace.allowedDirectories, ...extraDirs])];
      config.workspace.allowedDirectories = merged;
    }
  }
  const httpGatewayToken = process.env.FOLDERFORGE_HTTP_GATEWAY_TOKEN?.trim();
  const httpGatewayHeader = (
    process.env.FOLDERFORGE_HTTP_GATEWAY_HEADER ?? "X-FolderForge-Tunnel-Guard"
  ).trim();
  delete process.env.FOLDERFORGE_HTTP_GATEWAY_TOKEN;
  delete process.env.FOLDERFORGE_HTTP_GATEWAY_HEADER;

  // CLI overrides for transport/ports.
  if (args.http) config.server.transport = "http";
  if (args.stdio) config.server.transport = "stdio";
  if (args.host !== undefined) config.server.http.host = args.host;
  if (args.port !== undefined) config.server.http.port = args.port;
  if (args.dashboardPort !== undefined)
    config.server.dashboard.port = args.dashboardPort;
  // CLI override for the policy mode (CLI wins over the config file).
  if (args.policyMode !== undefined) {
    const validModes = ["readonly", "safe", "dev", "danger"];
    if (validModes.includes(args.policyMode)) {
      config.policy.defaultMode =
        args.policyMode as typeof config.policy.defaultMode;
    } else {
      logger.warn(
        { policyMode: args.policyMode, validModes },
        "Invalid --policy value ignored; using configured policy mode",
      );
    }
  }
  if (args.allowCriticalInDanger) {
    logger.warn(
      { mode: config.policy.defaultMode },
      "--dangerously-allow-critical is deprecated and has no effect; --policy danger already bypasses approval requirements.",
    );
  }
  const dashboardEnabled =
    args.dashboard && config.server.dashboard.enabled !== false;
  if (
    !dashboardEnabled &&
    (config.policy.defaultMode === "safe" || config.policy.defaultMode === "dev")
  ) {
    logger.warn(
      { mode: config.policy.defaultMode },
      "Dashboard disabled: approval-gated actions in safe/dev mode cannot be resolved until an admin approval surface is available.",
    );
  }
  // CLI auth overrides for the HTTP transport. CLI wins over env/YAML.
  if (args.token !== undefined) config.server.http.token = args.token;
  if (args.apiKeys && args.apiKeys.length > 0) {
    config.server.http.apiKeys = [
      ...(config.server.http.apiKeys ?? []),
      ...args.apiKeys,
    ];
  }
  if (args.requireAuth) config.server.http.requireAuth = true;
  if (args.allowUnauthenticatedTunnel)
    process.env.FOLDERFORGE_ALLOW_UNAUTHENTICATED_TUNNEL = "1";
  if (args.authMode !== undefined) {
    config.server.http.auth = {
      ...(config.server.http.auth ?? {}),
      mode: args.authMode,
    };
  }
  const hasOauthCli = Boolean(
    args.oauthResource ||
    args.oauthMetadataUrl ||
    args.oauthIssuer ||
    args.oauthScopes ||
    args.oauthReadScope ||
    args.oauthWriteScope ||
    args.oauthClientRegistration ||
    args.oauthJwksUri ||
    args.oauthTrustedJwksHosts ||
    args.oauthAlgorithms ||
    args.oauthResourceDocumentation ||
    args.unsafeOauthHttp,
  );
  if (hasOauthCli) {
    const existing = config.server.http.auth?.oauth as
      Partial<OAuthHttpAuthConfig> | undefined;
    config.server.http.auth = {
      mode: args.authMode ?? config.server.http.auth?.mode ?? "oauth",
      oauth: {
        ...(existing ?? {}),
        ...(args.oauthResource !== undefined
          ? { resource: args.oauthResource }
          : {}),
        ...(args.oauthMetadataUrl !== undefined
          ? { metadataUrl: args.oauthMetadataUrl }
          : {}),
        ...(args.oauthIssuer !== undefined ? { issuer: args.oauthIssuer } : {}),
        ...(args.oauthScopes !== undefined ? { scopes: args.oauthScopes } : {}),
        ...(args.oauthReadScope !== undefined
          ? { readScope: args.oauthReadScope }
          : {}),
        ...(args.oauthWriteScope !== undefined
          ? { writeScope: args.oauthWriteScope }
          : {}),
        ...(args.oauthClientRegistration !== undefined
          ? { clientRegistration: args.oauthClientRegistration }
          : {}),
        ...(args.oauthJwksUri !== undefined
          ? { jwksUri: args.oauthJwksUri }
          : {}),
        ...(args.oauthTrustedJwksHosts !== undefined
          ? { trustedJwksHosts: args.oauthTrustedJwksHosts }
          : {}),
        ...(args.oauthAlgorithms !== undefined
          ? { algorithms: args.oauthAlgorithms }
          : {}),
        ...(args.oauthResourceDocumentation !== undefined
          ? { resourceDocumentation: args.oauthResourceDocumentation }
          : {}),
        ...(args.unsafeOauthHttp
          ? { allowInsecureHttpForDevelopment: true }
          : {}),
      } as OAuthHttpAuthConfig,
    };
  }
  applyHttpAuthDefaults(config);
  validateConfig(config);

  // This is a point-in-time check against the parent-issued attachment, not
  // a pathname-derived grant or an OS-level write containment guarantee.
  const assertManagedAttachment = (effectiveRoot?: string): void => {
    if (!managedAttachment) return;
    try {
      const roots = config.workspace.allowedDirectories;
      if (process.connected !== true || roots.length !== 1 ||
          config.terminal.sandbox?.mode !== 'process' ||
          ![args.project!, config.workspace.defaultProject, roots[0]!, ...(effectiveRoot ? [effectiveRoot] : [])]
            .every(root => samePath(canonicalExistingPath(root), managedAttachment.canonicalRoot)) ||
          workspaceFingerprint(managedAttachment.canonicalRoot) !== managedAttachment.workspaceFingerprint) {
        throw new Error('attachment mismatch');
      }
    } catch {
      throw new Error('FLEET_MANAGED_WORKSPACE_UNAVAILABLE');
    }
  };
  assertManagedAttachment();

  const terminalSandboxMode = config.terminal.sandbox?.mode;
  if (terminalSandboxMode === "docker" || terminalSandboxMode === "podman") {
    const reconciliation = await reapOrphanedSandboxContainers(terminalSandboxMode);
    if (reconciliation.inspected > 0) {
      logger.info(
        { runtime: terminalSandboxMode, ...reconciliation },
        "Reconciled terminal sandbox containers from prior processes",
      );
    }
  }

  assertManagedAttachment();
  const container = new Container(config, { managedFleetChild: Boolean(managedClient) });
  // A late private-IPC denial and disconnect may both enter cleanup. Share
  // the pending bounded stop rather than losing its child handle on a second
  // call while the first is waiting.
  let adapterStop: Promise<void> | undefined;
  const stopAdapters = (): Promise<void> =>
    (adapterStop ??= container.adapters.stopAllAndWait(1_500));
  // A separate local CLI or Dashboard revocation may revoke a grant while a child remains running.
  // Reconcile against durable host-only state independently of Dashboard UI.
  const stopHostRevocationMonitor = !managedClient && container.trustedHostConsentService() !== null
    ? startTrustedHostRevocationMonitor(container.fleet, (id) => container.audit.record({
        type: 'dashboard_action', summary: `trusted_host_revocation_check ${id}`,
      }), 1000, true)
    : () => {};
  let dashboardServer: ReturnType<typeof startDashboard> | undefined;
  let sshOperatorRuntime: SshOperatorRuntime | null = null;
  cleanupOnFatalStartup = async () => {
    // Refuse new Dashboard connections before waiting on adapter exits.
    // This also cancels a listen that has not completed yet.
    let results: PromiseSettledResult<void>[];
    try {
      disposeAllAutonomySchedules();
      dashboardServer?.close();
      dashboardServer?.closeAllConnections();
      stopHostRevocationMonitor();
    } finally {
      results = await Promise.allSettled([
        stopAdapters(),
        ...(sshOperatorRuntime ? [sshOperatorRuntime.close()] : []),
      ]);
    }
    for (const result of results) {
      if (result.status === 'rejected') throw result.reason;
    }
  };
  const registry = buildRegistry(container);
  // Trim the advertised tool surface (config + CLI). Clients that cap the tool
  // list (e.g. ~50 tools) can run a focused preset like "vibe". CLI flags win
  // over the config file. Applied before the first tools/list.
  const cfgTools = (
    config as {
      tools?: {
        preset?: string;
        enabledGroups?: string[];
        enabled?: string[];
        disabled?: string[];
      };
    }
  ).tools;
  // Default to 'vibe' (84 tools) instead of the full catalog (304 tools); LLMs work
  // better with a focused surface and users can widen it with --tools-preset full.
  const effectivePreset = args.toolsPreset ?? cfgTools?.preset ?? "vibe";
  const active = resolveActiveTools(registry, {
    preset: effectivePreset,
    enabledGroups: args.toolsGroups ?? cfgTools?.enabledGroups,
    enabled: args.toolsEnable ?? cfgTools?.enabled,
    disabled: args.toolsDisable ?? cfgTools?.disabled,
  });
  if (active) {
    registry.setActive(active);
    logger.info(
      { advertised: active.length, total: registry.listAll().length },
      "Tool surface filtered",
    );
  }

  // Wire enabled child MCP adapters (Serena, Playwright, ...). Each child tool is
  // exposed namespaced (e.g. serena__find_symbol). Discovery never blocks startup.
  try {
    const added = await registerAdapterTools(
      container,
      registry,
      active === null ||
        effectivePreset === "full" ||
        effectivePreset === "unrestricted" ||
        effectivePreset === "all",
    );
    if (added > 0) logger.info({ added }, "Registered child MCP adapter tools");
  } catch (err) {
    logger.warn(
      { err: String(err) },
      "Adapter tool registration failed; continuing without adapters",
    );
  }
  assertManagedAttachment(container.projectRoot());

  // Rehydrate persisted autonomy timers and fs.watch monitors across restarts.
  try {
    const rehydrated = rehydrateAutonomySchedules(container.projectRoot(), {
      onReflexEvent: (ev) => {
        container.audit.record({
          type: "task_event",
          tool: "autonomy_schedule",
          summary: `reflex_fired:${ev.scheduleName} (${ev.kind} #${ev.runNumber})`,
          detail: {
            scheduleId: ev.scheduleId,
            kind: ev.kind,
            runNumber: ev.runNumber,
            ...(ev.fsEventType ? { fsEventType: ev.fsEventType } : {}),
            ...(ev.changedFilename ? { changedFilename: ev.changedFilename } : {}),
          },
        });
      },
    });
    if (rehydrated.rehydratedCount > 0) {
      logger.info(rehydrated, "Rehydrated persisted autonomy schedules");
    }
  } catch (err) {
    logger.warn(
      { err: err instanceof Error ? err.message : String(err) },
      "Autonomy schedule rehydration skipped",
    );
  }

  const makeServer = (
    principal: ToolPrincipal = STDIO_AGENT_PRINCIPAL,
    guard?: ManagedAuthorityGuard,
    options?: { surfaceProfile?: "gemini" },
  ) =>
    createMcpServer(registry, {
      name: config.server.name,
      version: VERSION,
      roots: config.workspace.allowedDirectories,
      principal: withExecutionContext(principal, container.projectRoot()),
      // Adaptive surface: OAuth tools/list hides scope-insufficient tools.
      hideScopeInsufficientTools: effectivePreset === "adaptive",
      ...(options?.surfaceProfile ? { surfaceProfile: options.surfaceProfile } : {}),
      ...(guard ? { managedAuthority: guard } : {}),
      container,
    });
  // A primary server instance for stdio + lifecycle (shutdown). The HTTP
  // transport mints its own per-request server via `makeServer` (a shared
  // server can only connect to one transport at a time).
  const server = makeServer();

  container.audit.record({
    type: "server_start",
    summary: `transport=${config.server.transport} tools=${registry.listAll().length}`,
    detail: { version: VERSION, projectRoot: container.projectRoot() },
  });

  // Dashboard is independent of the MCP transport (and is safe to run alongside stdio).
  if (dashboardEnabled) {
    const dashHost = config.server.dashboard.host;
    // A non-loopback bind exposes the control plane to the network, so it must be
    // token-protected. Use the configured token or mint one and log it once.
    const token = config.server.dashboard.token;
    if (!isLoopbackHost(dashHost) && !token) {
      throw new Error(
        "Dashboard non-loopback bind requires server.dashboard.token; FolderForge will not print generated credentials to logs",
      );
    }
    // A verified SSH operator path is opt-in, restricted to loopback and
    // unavailable on platforms lacking owner-only Unix IPC. Startup failure
    // must leave ordinary Dashboard functionality intact but NEVER enable
    // trusted-host authority from HTTP or ambient localhost access.
    if (dashHost === "127.0.0.1" &&
        typeof process.getuid === "function" &&
        container.trustedHostConsentService() !== null) {
      try {
        const root = defaultHostConsentRoot();
        const uid = process.getuid();
        const store = new TrustedHostStore({
          operatorRoot: root, currentUid: uid, now: Date.now,
        });
        sshOperatorRuntime = await startSshOperatorRuntime({
          operatorRoot: root,
          serviceUid: uid,
          installationId: store.getOrCreateInstallationId(),
          projectRoots: [
            config.workspace.defaultProject, ...config.workspace.allowedDirectories,
          ],
          now: Date.now,
          ...(token ? { dashboardCredential: token } : {}),
        });
      } catch (error) {
        logger.warn({ err: String(error) }, "SSH operator IPC unavailable (fail-closed)");
      }
    }
    dashboardServer = startDashboard(container, registry, {
      host: dashHost,
      ...(sshOperatorRuntime ? { sshOperatorBroker: sshOperatorRuntime.broker } : {}),
      port: config.server.dashboard.port,
      ...(token ? { token, requireAuth: true } : {}),
    });
    // Keep the synchronous Dashboard factory's existing API; the CLI owns
    // this listener and must observe bind success or rejection before startup
    // can proceed to the MCP transport.
    if (!dashboardServer.listening) await once(dashboardServer, "listening");
  }

  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ signal }, "Shutting down FolderForge");
    disposeAllAutonomySchedules();
    stopHostRevocationMonitor();
    await Promise.allSettled([
      ...(sshOperatorRuntime ? [sshOperatorRuntime.close()] : []),
      stopManagedProcessTrees(container, 1_500),
      server.close(),
      stopAdapters(),
      container.browserEmulation.close(),
    ]);
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  if (managedClient) {
    process.once("disconnect", () => void shutdown("FLEET_IPC_DISCONNECT"));
    if (container.workspaceStartupError !== null) throw new Error('FLEET_MANAGED_WORKSPACE_UNAVAILABLE');
    const ready = deriveManagedChildReady(config, {
      projectRoot: container.projectRoot(),
      policyMode: container.policy.getMode(),
      toolsPreset: effectivePreset,
      dashboardEnabled,
      toolOverrides: Boolean(args.toolsGroups || args.toolsEnable || args.toolsDisable ||
        cfgTools?.enabledGroups || cfgTools?.enabled || cfgTools?.disabled),
      gatewayGuard: Boolean(httpGatewayToken),
      configSha256: managedConfigSha256!,
    });
    await managedClient.ready(ready);
    if (!managedClient.isReady() || shuttingDown) throw new Error('FLEET_MANAGED_IPC_UNAVAILABLE');
    assertManagedAttachment(container.projectRoot());
  }

  // The modern per-request SDK factory must not inherit global legacy
  // workspace_route mutations after boot. Freeze a conservative read-only
  // candidate surface once, then authorize per principal on every request.
  const modernAllowedToolNames = new Set(registry.listAgentActive().map(tool => tool.name));

  if (config.server.transport === "http") {
    const httpHost = config.server.http.host;
    const forceAuth = Boolean(config.server.http.requireAuth);
    const hasCredential =
      Boolean(config.server.http.token) ||
      (config.server.http.apiKeys?.length ?? 0) > 0;
    const configuredMode = config.server.http.auth?.mode;
    const effectiveMode =
      configuredMode ??
      (hasCredential || forceAuth || !isLoopbackHost(httpHost)
        ? "token"
        : "none");
    if (effectiveMode === "token" && !hasCredential) {
      throw new Error(
        "HTTP token authentication requires a configured credential. Set server.http.token, " +
          "server.http.apiKeys, FOLDERFORGE_HTTP_TOKEN, or pass --token. " +
          "FolderForge no longer prints generated bearer credentials to logs.",
      );
    }
    await startHttpTransport(makeServer, {
      workspaceBinding: { root: config.workspace.defaultProject, currentRoot: () => container.projectRoot() },
      protocolMode: config.server.mcpProtocol?.mode ?? 'legacy',
      canAutoRecoverToolCall: (toolName, toolArgs) => {
        const checkRecoverable = (
          name: string,
          args: Record<string, unknown>,
          depth: number,
        ): boolean => {
          if (depth > 3 || !name) return false;
          if (name === "call_runtime_tool") {
            const innerName = typeof args["name"] === "string" ? args["name"] : "";
            const innerArgs =
              args["arguments"] && typeof args["arguments"] === "object" && !Array.isArray(args["arguments"])
                ? (args["arguments"] as Record<string, unknown>)
                : {};
            return checkRecoverable(innerName, innerArgs, depth + 1);
          }
          const cls = registry.classifyCall(name, args);
          return Boolean(cls && !cls.mutates && cls.risk === "LOW");
        };
        return checkRecoverable(toolName, toolArgs, 0);
      },
      ...(managedClient ? { managedAuthority: (principal: ToolPrincipal, digest: string) => managedClient.authorize(principal, digest) } : {}),
      modernServerFactory: (principal, guard, options) => createModernMcpServer(registry, {
        name: config.server.name,
        version: VERSION,
        principal: withExecutionContext(principal, container.projectRoot()),
        container,
        allowedToolNames: modernAllowedToolNames,
        ...(guard ? { managedAuthority: guard } : {}),
        ...(options?.surfaceProfile ? { surfaceProfile: options.surfaceProfile } : {}),
      }),

      host: httpHost,
      port: config.server.http.port,
      authMode: effectiveMode,
      ...(config.server.http.auth?.oauth
        ? { oauth: config.server.http.auth.oauth }
        : {}),
      ...(config.server.http.token ? { token: config.server.http.token } : {}),
      ...(config.server.http.apiKeys
        ? { apiKeys: config.server.http.apiKeys }
        : {}),
      ...(forceAuth ? { requireAuth: true } : {}),
      ...(httpGatewayToken
        ? {
            gatewayGuard: {
              header: httpGatewayHeader,
              token: httpGatewayToken,
            },
          }
        : {}),
      ...(config.server.http.corsOrigins
        ? { corsOrigins: config.server.http.corsOrigins }
        : {}),
      ...(config.server.http.sessionTtlMs !== undefined
        ? { sessionTtlMs: config.server.http.sessionTtlMs }
        : {}),
    });
  } else {
    if (config.server.mcpProtocol?.mode === 'dual') {
      await startDualStdioTransport({
        makeLegacy: makeServer,
        makeModern: () => createModernMcpServer(registry, {
          name: config.server.name,
          version: VERSION,
          principal: withExecutionContext(STDIO_AGENT_PRINCIPAL, container.projectRoot()),
          container,
          allowedToolNames: modernAllowedToolNames,
        }),
      });
    } else {
      await startStdioTransport(server);
    }
  }


}

main().catch(async (err) => {
  logger.error(
    { err: err instanceof Error ? err.stack : String(err) },
    "Fatal startup error",
  );
  try {
    await cleanupOnFatalStartup?.();
  } catch (cleanupError) {
    logger.warn(
      { err: cleanupError instanceof Error ? cleanupError.message : String(cleanupError) },
      "Runtime cleanup failed after fatal startup; continuing exit",
    );
  }
  process.exit(1);
});
