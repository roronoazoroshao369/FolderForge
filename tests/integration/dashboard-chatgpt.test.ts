import { afterEach, describe, expect, it, vi } from "vitest";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { Server } from "node:http";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { defaultConfig } from "../../src/runtime/config.js";
import { Container } from "../../src/runtime/container.js";
import { startDashboard } from "../../src/dashboard/server.js";
import { buildRegistry } from "../../src/tools/index.js";
import {
  beginChatGptRuntimeEvidence,
  readConnectionReceipt,
  refreshChatGptLifecycle,
  writeConnectionReceipt,
  type ChatGptConnectionReceipt,
} from "../../src/chatgpt/cli.js";

interface DashboardHarness {
  root: string;
  container: Container;
  server: Server;
  baseUrl: string;
}

async function startHarness(): Promise<DashboardHarness> {
  const root = mkdtempSync(join(tmpdir(), "folderforge-dashboard-chatgpt-"));
  const config = defaultConfig(root);
  const container = new Container(config);
  const registry = buildRegistry(container);
  const server = startDashboard(container, registry, {
    host: "127.0.0.1",
    port: 0,
  });
  if (!server.listening) await once(server, "listening");
  const address = server.address() as AddressInfo;
  return {
    root,
    container,
    server,
    baseUrl: `http://127.0.0.1:${address.port}`,
  };
}

async function closeServer(server: Server): Promise<void> {
  if (!server.listening) return;
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
}

function createReadyReceipt(root: string): ChatGptConnectionReceipt {
  const now = new Date().toISOString();
  const logDir = join(root, ".folderforge", "logs");
  mkdirSync(logDir, { recursive: true });
  return {
    version: 2,
    status: "ready",
    provider: "auth0",
    mode: "quick",
    registration: "dcr",
    tenant: "tenant.example.auth0.com",
    issuer: "https://tenant.example.auth0.com/",
    resource: "https://mcp.example.com/mcp",
    mcpUrl: "https://mcp.example.com/mcp",
    metadataUrl:
      "https://mcp.example.com/.well-known/oauth-protected-resource/mcp",
    scopes: ["folderforge:read", "folderforge:write"],
    projectRoot: root,
    configPath: join(root, ".folderforge", "config.yaml"),
    clientId: "tpc_dashboard",
    auth0: {
      apiId: "api_dashboard",
      apiName: "FolderForge MCP",
      createdByFolderForge: true,
    },
    connectivity: {
      kind: "stable-url",
      publicUrl: "https://mcp.example.com",
      localUrl: "http://127.0.0.1:7331/mcp",
    },
    processes: {
      serverPid: process.pid,
      serverLog: join(logDir, "server.log"),
      tunnelLog: join(logDir, "tunnel.log"),
    },
    runtimeEvidence: {
      serverPid: process.pid,
      startedAt: new Date(Date.now() - 5_000).toISOString(),
    },
    checks: {
      dependencies: "pass",
      tenant: "pass",
      issuerDiscovery: "pass",
      dcr: "pass",
      auth0Api: "pass",
      localServer: "pass",
      publicEndpoint: "pass",
      resourceMetadata: "pass",
      unauthorizedChallenge: "pass",
      jwks: "pass",
      chatgptClient: "pass",
      loginConnections: "pass",
      userGrant: "pass",
      authorize: "pass",
      tokenValidation: "pending_user_login",
      mcpInitialize: "pending_user_login",
    },
    lifecycle: {
      sessionId: "session_dashboard",
      sessionStartedAt: new Date(Date.now() - 5_000).toISOString(),
      stage: "READY_TO_COMPLETE_LOGIN",
      detectedClient: {
        clientId: "tpc_dashboard",
        name: "ChatGPT",
        callbacks: ["https://chatgpt.com/connector/oauth/callback-dashboard"],
        externalMetadataType: "dcr",
        resource: "https://mcp.example.com/mcp",
        detectedAt: now,
      },
      loginConnections: [
        { id: "con_db", name: "Username-Password-Authentication" },
      ],
      userGrant: {
        id: "grant_dashboard",
        clientId: "tpc_dashboard",
        audience: "https://mcp.example.com/mcp",
        scopes: ["folderforge:read", "folderforge:write"],
        subjectType: "user",
      },
      authorize: {
        checkedAt: now,
        status: 302,
        outcome: "redirected_to_login_or_callback",
      },
      diagnostics: [],
    },
    warnings: [],
    runtime: {
      profile: "developer",
      policyMode: "safe",
      toolsPreset: "vibe",
      adapters: ["playwright"],
      dashboard: true,
      dashboardPort: 7332,
      offlineAccess: true,
      dcrClientPolicy: "require-grant",
      autoEnableDcr: true,
      loginConnections: ["Username-Password-Authentication"],
    },
    createdAt: now,
    updatedAt: now,
  };
}

describe("ChatGPT dashboard lifecycle", () => {
  const harnesses: DashboardHarness[] = [];

  afterEach(async () => {
    for (const harness of harnesses.splice(0)) {
      await closeServer(harness.server);
      rmSync(harness.root, { recursive: true, force: true });
    }
  });

  it("shows a manual predefined-client check rather than an automatic DCR wait", async () => {
    const root = mkdtempSync(join(tmpdir(), "ff-dashboard-predefined-"));
    const listen = vi.spyOn(Server.prototype, "listen").mockReturnThis();
    try {
      const saved = createReadyReceipt(root);
      saved.mode = "secure";
      saved.registration = "predefined";
      saved.status = "configured";
      delete saved.clientId;
      delete saved.lifecycle;
      delete saved.runtimeEvidence;
      Object.assign(saved.checks, {
        dcr: "not_run", chatgptClient: "not_run", loginConnections: "not_run",
        userGrant: "not_run", authorize: "pending",
      });
      writeConnectionReceipt(join(root, ".folderforge", "chatgpt-connection.json"), saved);
      const container = new Container(defaultConfig(root));
      const server = startDashboard(container, buildRegistry(container), { host: "127.0.0.1", port: 0 });
      expect(server.listening).toBe(false);
      const body = await new Promise<{ summary: string; actions: Array<{ id: string; mode: string }> }>((resolve, reject) => {
        server.emit("request", { method: "GET", url: "/chatgpt/status", headers: {} }, {
          writeHead(status: number) {
            if (status !== 200) reject(new Error("Unexpected status " + status));
          },
          end(text: string) { resolve(JSON.parse(text)); },
        });
      });
      expect.soft(body.summary).toContain("predefined OAuth client");
      expect.soft(body.actions.map((item) => item.id)).not.toContain("wait_for_dcr_client");
      expect(body.actions.find((item) => item.id === "review_predefined_client"))
        .toMatchObject({ mode: "manual" });
    } finally {
      listen.mockRestore();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("renders the shared unconfigured lifecycle and the complete dashboard information architecture", async () => {
    const harness = await startHarness();
    harnesses.push(harness);

    const statusResponse = await fetch(`${harness.baseUrl}/chatgpt/status`);
    expect(statusResponse.status).toBe(200);
    const status = (await statusResponse.json()) as {
      configured: boolean;
      state: string;
      actions: Array<{ command?: string }>;
    };
    expect(status).toMatchObject({ configured: false, state: "UNCONFIGURED" });
    expect(status.actions[0]?.command).toContain("folderforge connect chatgpt");

    const root = await fetch(`${harness.baseUrl}/`, { redirect: "manual" });
    expect(root.status).toBe(308);
    expect(root.headers.get("location")).toBe("/app/");

    const html = await (await fetch(`${harness.baseUrl}/app/`)).text();
    expect(html).toContain("Mission Control");
  });

  it("uses the same lifecycle evaluator for CLI and dashboard and marks connected only for the exact verified OAuth client", async () => {
    const harness = await startHarness();
    harnesses.push(harness);
    const receiptPath = join(
      harness.root,
      ".folderforge",
      "chatgpt-connection.json",
    );
    writeConnectionReceipt(receiptPath, createReadyReceipt(harness.root));

    const ready = (await (
      await fetch(`${harness.baseUrl}/chatgpt/status`)
    ).json()) as {
      status: string;
      state: string;
      timeline: Array<{ stage: string }>;
      diagnostics: unknown[];
      actions: Array<{ id: string }>;
      configuration: { tenant: string; resourcePolicy: string };
    };
    expect(ready).toMatchObject({
      status: "waiting_for_chatgpt",
      state: "READY_TO_COMPLETE_LOGIN",
    });
    expect(ready.timeline.map((entry) => entry.stage)).toContain(
      "USER_GRANT_READY",
    );
    expect(ready.configuration).toMatchObject({
      tenant: "tenant.example.auth0.com",
      resourcePolicy: "require-grant",
    });
    expect(ready.actions.map((entry) => entry.id)).toContain("copy_mcp_url");

    harness.container.audit.record({
      type: "tool_call",
      tool: "workspace_status",
      risk: "LOW",
      summary: "wrong client",
      detail: { authMode: "oauth", oauthClientId: "tpc_other" },
    });
    const stillReady = (await (
      await fetch(`${harness.baseUrl}/chatgpt/status`)
    ).json()) as {
      state: string;
    };
    expect(stillReady.state).toBe("READY_TO_COMPLETE_LOGIN");

    harness.container.audit.record({
      type: "tool_call",
      tool: "workspace_status",
      risk: "LOW",
      summary: "verified ChatGPT client",
      detail: { authMode: "oauth", oauthClientId: "tpc_dashboard" },
    });
    const connected = (await (
      await fetch(`${harness.baseUrl}/chatgpt/status`)
    ).json()) as {
      status: string;
      state: string;
      summary: string;
    };
    expect(connected).toMatchObject({
      status: "connected",
      state: "CONNECTED",
    });

    const receipt = readConnectionReceipt(receiptPath);
    const cliSnapshot = refreshChatGptLifecycle(receipt, true, true);
    expect(cliSnapshot.state).toBe(connected.state);
    expect(cliSnapshot.overall).toBe(connected.status);
    expect(receipt.checks.tokenValidation).toBe("pending_user_login");
    expect(receipt.checks.mcpInitialize).toBe("pending_user_login");
    expect(connected.summary).toContain("not verified");
  });

  it.each([1, 2])("does not adopt ambiguous cached handshake checks or current activity from a v%s receipt", async (version) => {
    const harness = await startHarness();
    harnesses.push(harness);
    const receipt = createReadyReceipt(harness.root);
    receipt.version = version;
    receipt.status = "connected";
    receipt.lifecycle!.stage = "CONNECTED";
    receipt.checks.tokenValidation = "pass";
    receipt.checks.mcpInitialize = "pass";
    const activity = {
      id: "mcp.authenticated_activity",
      stage: "CONNECTED" as const,
      status: "pass" as const,
      checkedAt: receipt.updatedAt,
      evidence: "historical recorded activity",
      autoRepair: false,
    };
    receipt.lifecycle!.diagnostics = [activity];
    receipt.lifecycleSnapshot = {
      state: "CONNECTED",
      overall: "connected",
      timeline: [],
      diagnostics: [activity],
      actions: [],
      updatedAt: receipt.updatedAt,
    };
    const receiptPath = join(
      harness.root,
      ".folderforge",
      "chatgpt-connection.json",
    );
    writeConnectionReceipt(receiptPath, receipt);

    const loaded = readConnectionReceipt(receiptPath);
    expect(loaded.checks.tokenValidation).toBe("pending_user_login");
    expect(loaded.checks.mcpInitialize).toBe("pending_user_login");
    expect(loaded.status).not.toBe("connected");
    expect(loaded.lifecycle?.stage).not.toBe("CONNECTED");
    expect(loaded.lifecycle?.diagnostics).not.toContainEqual(activity);
    expect(loaded.lifecycleSnapshot).toBeUndefined();
    const dashboard = await (await fetch(`${harness.baseUrl}/chatgpt/status`)).json();
    expect(dashboard).toMatchObject({
      state: "READY_TO_COMPLETE_LOGIN",
      status: "waiting_for_chatgpt",
    });

    const failure = {
      id: "oauth.metadata",
      stage: "OAUTH_METADATA_READY" as const,
      status: "fail" as const,
      checkedAt: receipt.updatedAt,
      evidence: "Endpoint unavailable",
      errorState: "PUBLIC_ENDPOINT_UNREACHABLE" as const,
      autoRepair: true,
    };
    receipt.status = "error";
    receipt.lifecycle!.diagnostics = [activity, failure];
    receipt.lifecycle!.lastError = {
      code: failure.errorState,
      message: failure.evidence,
      at: receipt.updatedAt,
    };
    writeConnectionReceipt(receiptPath, receipt);
    const persistedError = readConnectionReceipt(receiptPath);
    expect(persistedError.status).toBe("error");
    expect(persistedError.lifecycle?.diagnostics).toEqual([failure]);
    expect(persistedError.lifecycle?.lastError).toEqual(receipt.lifecycle.lastError);
    expect(refreshChatGptLifecycle(persistedError, true, true).state).toBe(failure.errorState);

    // Removing stale evidence must not hide forbidden fields from secret validation.
    writeFileSync(
      receiptPath,
      JSON.stringify({
        ...receipt,
        lifecycleSnapshot: {
          ...receipt.lifecycleSnapshot,
          accessToken: "forbidden",
        },
      }),
    );
    expect(() => readConnectionReceipt(receiptPath)).toThrow(/forbidden secret field/);
  });

  it("does not carry a previous executor's authenticated traffic or passing checks into a fresh server run", async () => {
    const harness = await startHarness();
    harnesses.push(harness);
    const prior = harness.container.audit.record({
      type: "tool_call",
      tool: "workspace_status",
      risk: "LOW",
      summary: "prior executor traffic",
      detail: { authMode: "oauth", oauthClientId: "tpc_dashboard" },
    });
    const receipt = createReadyReceipt(harness.root);
    receipt.checks.tokenValidation = "pass";
    receipt.checks.mcpInitialize = "pass";
    receipt.lifecycle!.diagnostics = [{
      id: "mcp.authenticated_activity",
      stage: "CONNECTED",
      status: "pass",
      checkedAt: prior.ts,
      evidence: "previous executor connection",
      autoRepair: false,
    }];
    receipt.status = "connected";
    receipt.lifecycle!.stage = "CONNECTED";
    const originalLifecycleSession = receipt.lifecycle!.sessionId;
    beginChatGptRuntimeEvidence(receipt, process.pid, prior.ts);
    expect(receipt.status).toBe("configured");
    expect(receipt.lifecycle!.stage).toBe("CHATGPT_CLIENT_DETECTED");
    expect(receipt.checks.tokenValidation).toBe("pending_user_login");
    expect(receipt.lifecycle!.sessionId).toBe(originalLifecycleSession);
    // Even stale passing fields on disk cannot override the runtime epoch.
    receipt.checks.tokenValidation = "pass";
    receipt.checks.mcpInitialize = "pass";
    expect(refreshChatGptLifecycle(receipt, true, true).state).toBe(
      "READY_TO_COMPLETE_LOGIN",
    );
    expect(receipt.checks.tokenValidation).toBe("pending_user_login");
    expect(receipt.checks.mcpInitialize).toBe("pending_user_login");
    expect(receipt.lifecycle!.diagnostics).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ id: "mcp.authenticated_activity" })]),
    );
    // The audit is durable history, and refreshing a legacy receipt must not
    // adopt that history (or its saved 'pass') as current runtime evidence.
    delete receipt.runtimeEvidence;
    receipt.checks.tokenValidation = "pass";
    receipt.checks.mcpInitialize = "pass";
    expect(refreshChatGptLifecycle(receipt, true, true).state).toBe(
      "READY_TO_COMPLETE_LOGIN",
    );
    expect(harness.container.audit.exportRaw()).toContain("prior executor traffic");
  });

  it("connection observation describes authenticated attempted traffic, not a successful first action", async () => {
    const harness = await startHarness();
    harnesses.push(harness);
    const receipt = createReadyReceipt(harness.root);
    harness.container.audit.record({
      type: "tool_call",
      tool: "workspace_status",
      risk: "LOW",
      summary: "attempt before policy decision",
      detail: { authMode: "oauth", oauthClientId: "tpc_dashboard" },
    });
    harness.container.audit.record({
      type: "policy_deny",
      tool: "workspace_status",
      risk: "LOW",
      summary: "denied by policy",
    });
    const observation = refreshChatGptLifecycle(receipt, true, true);
    expect(observation.state).toBe("CONNECTED");
    expect(receipt.checks.tokenValidation).toBe("pending_user_login");
    expect(receipt.checks.mcpInitialize).toBe("pending_user_login");
    expect(
      observation.timeline.find((item) => item.stage === "CONNECTED")?.status,
    ).toBe("pass");
    const activity = observation.diagnostics.find((item) => item.id === "mcp.authenticated_activity");
    expect(activity?.evidence).toContain("attempt");
    expect(activity?.evidence).toContain("does not prove");
    expect(activity?.evidence).toContain("successful");
    expect(activity?.evidence).toContain("not a verified token-validation or MCP initialize receipt");
    receipt.connectivity.kind = "cloudflared-quick";
    const tunnelStopped = refreshChatGptLifecycle(receipt, true, false);
    expect(tunnelStopped.state).toBe("TUNNEL_STOPPED");
    expect(tunnelStopped.timeline.find((item) => item.stage === "CONNECTED")?.status).not.toBe("pass");
    expect(tunnelStopped.diagnostics.find((item) => item.id === "mcp.authenticated_activity")).toBeUndefined();
    receipt.connectivity.kind = "stable-url";
    receipt.processes.serverPid = process.pid + 1;
    expect(refreshChatGptLifecycle(receipt, true, true).state).toBe("READY_TO_COMPLETE_LOGIN");
  });

  it("redacts bounded logs and returns safe terminal guidance for runtime actions", async () => {
    const harness = await startHarness();
    harnesses.push(harness);
    const receipt = createReadyReceipt(harness.root);
    writeConnectionReceipt(
      join(harness.root, ".folderforge", "chatgpt-connection.json"),
      receipt,
    );
    writeFileSync(
      receipt.processes.serverLog,
      [
        "client_secret=swordfish",
        "access_token:abc123456",
        "Authorization: Bearer raw-bearer-value",
        "eyJabcdefgh.abcdefgh.abcdefgh",
        "sk-abcdefghijklmnop",
      ].join("\n"),
    );

    const logsResponse = await fetch(
      `${harness.baseUrl}/chatgpt/logs?subsystem=server&limit=100`,
    );
    expect(logsResponse.status).toBe(200);
    const logs = JSON.stringify(await logsResponse.json());
    expect(logs).not.toContain("swordfish");
    expect(logs).not.toContain("abc123456");
    expect(logs).not.toContain("raw-bearer-value");
    expect(logs).not.toContain("eyJabcdefgh");
    expect(logs).not.toContain("sk-abcdefghijklmnop");
    expect(logs).toContain("REDACTED");

    const restart = await fetch(
      `${harness.baseUrl}/chatgpt/actions/restart_server`,
      {
        method: "POST",
      },
    );
    expect(restart.status).toBe(202);
    expect(await restart.json()).toMatchObject({
      accepted: false,
      requiresTerminal: true,
      action: { id: "restart_server", mode: "manual" },
    });

    const unknown = await fetch(`${harness.baseUrl}/chatgpt/actions/not_real`, {
      method: "POST",
    });
    expect(unknown.status).toBe(404);
    expect(await unknown.json()).toMatchObject({
      error: "unknown_chatgpt_action",
    });
  });
});
