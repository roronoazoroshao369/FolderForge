import { describe, expect, it } from "vitest";
import {
  deriveChatGptLifecycle,
  matchChatGptClient,
  redactSensitive,
  redactSensitiveText,
  type ChatGptDiagnostic,
} from "../../src/chatgpt/lifecycle.js";

describe("ChatGPT lifecycle domain model", () => {
  it("accepts only a new DCR ChatGPT client bound to the current resource", () => {
    const candidate = {
      client_id: "tpc_new",
      name: "ChatGPT Connector",
      callbacks: ["https://chatgpt.com/connector/oauth/callback"],
      external_metadata_type: "dcr",
      resource_server_identifier: "https://mcp.example.com/mcp",
      grant_types: ["authorization_code", "refresh_token"],
      token_endpoint_auth_method: "none",
    };
    expect(
      matchChatGptClient(
        candidate,
        "https://mcp.example.com/mcp",
        new Set(["tpc_old"]),
      ),
    ).toEqual({
      matched: true,
      reasons: [],
    });
    expect(
      matchChatGptClient(candidate, "https://other.example.com/mcp"),
    ).toMatchObject({ matched: false });
    expect(
      matchChatGptClient(
        candidate,
        "https://mcp.example.com/mcp",
        new Set(["tpc_new"]),
      ),
    ).toMatchObject({
      matched: false,
      reasons: expect.arrayContaining([
        expect.stringMatching(/before this connect session/),
      ]),
    });
  });

  it("rejects mixed or non-ChatGPT callbacks", () => {
    const result = matchChatGptClient(
      {
        client_id: "tpc_new",
        name: "ChatGPT",
        callbacks: [
          "https://chatgpt.com/connector/oauth/callback",
          "https://attacker.example/callback",
        ],
        registration_type: "dcr",
        resource_server_identifier: "https://mcp.example.com/mcp",
      },
      "https://mcp.example.com/mcp",
    );
    expect(result.matched).toBe(false);
    expect(result.reasons).toContain(
      "client includes a callback outside the ChatGPT connector callback boundary",
    );
  });

  it("derives waiting and repair from checks, but requires current traffic for connected", () => {
    const base = {
      receiptExists: true,
      serverAlive: true,
      tunnelRequired: false,
      tunnelAlive: true,
      checks: {
        dependencies: "pass" as const,
        tenant: "pass" as const,
        dcr: "pass" as const,
        auth0Api: "pass" as const,
        localServer: "pass" as const,
        publicEndpoint: "pass" as const,
        resourceMetadata: "pass" as const,
        unauthorizedChallenge: "pass" as const,
        chatgptClient: "pending" as const,
      },
    };
    expect(deriveChatGptLifecycle(base)).toMatchObject({
      state: "WAITING_FOR_CHATGPT_CLIENT",
      overall: "waiting_for_chatgpt",
      actions: expect.arrayContaining(["wait_for_dcr_client"]),
    });

    const diagnostics: ChatGptDiagnostic[] = [
      {
        id: "auth0.connections",
        stage: "LOGIN_CONNECTIONS_READY",
        status: "fail",
        checkedAt: "2026-07-16T00:00:00.000Z",
        evidence: "No enabled database or social connection",
        autoRepair: true,
        repairAction: "enable_login_connection",
        errorState: "NO_CONNECTIONS_ENABLED",
      },
    ];
    expect(
      deriveChatGptLifecycle({
        ...base,
        checks: {
          ...base.checks,
          chatgptClient: "pass",
          loginConnections: "fail",
        },
        diagnostics,
      }),
    ).toMatchObject({
      state: "NO_CONNECTIONS_ENABLED",
      overall: "needs_attention",
    });

    const ready = {
      ...base,
      checks: {
        ...base.checks,
        chatgptClient: "pass" as const,
        loginConnections: "pass" as const,
        userGrant: "pass" as const,
        authorize: "pass" as const,
        tokenValidation: "pass" as const,
        mcpInitialize: "pass" as const,
      },
    };
    const cached = deriveChatGptLifecycle(ready);
    expect(cached).toMatchObject({
      state: "READY_TO_COMPLETE_LOGIN",
      overall: "waiting_for_chatgpt",
    });
    expect(
      cached.timeline.find((item) => item.stage === "CONNECTED")?.status,
    ).not.toBe("pass");

    const traffic = {
      ...ready,
      authenticatedActivity: true,
      checks: {
        ...ready.checks,
        tokenValidation: "pending" as const,
        mcpInitialize: "pending" as const,
      },
    };
    const connected = deriveChatGptLifecycle(traffic);
    expect(connected).toMatchObject({
      state: "CONNECTED",
      overall: "connected",
    });
    expect(
      connected.timeline.find((item) => item.stage === "CONNECTED")?.status,
    ).toBe("pass");

    for (const stopped of [
      { ...traffic, serverAlive: false, expected: "LOCAL_SERVER_STOPPED" },
      { ...traffic, tunnelRequired: true, tunnelAlive: false, expected: "TUNNEL_STOPPED" },
    ]) {
      const snapshot = deriveChatGptLifecycle(stopped);
      expect(snapshot).toMatchObject({
        state: stopped.expected,
        overall: "stopped",
      });
      expect(
        snapshot.timeline.find((item) => item.stage === "CONNECTED")?.status,
      ).not.toBe("pass");
    }
    const failed = deriveChatGptLifecycle({ ...traffic, diagnostics });
    expect(failed).toMatchObject({
      state: "NO_CONNECTIONS_ENABLED",
      overall: "needs_attention",
    });
    expect(
      failed.timeline.find((item) => item.stage === "CONNECTED")?.status,
    ).not.toBe("pass");
  });

  it.each([
    [false, undefined, "not_run"],
    [true, "not_run", "pending"],
  ] as const)("infers a pending client wait only with a receipt (receipt=%s, check=%s)", (receiptExists, check, expected) => {
    const snapshot = deriveChatGptLifecycle({
      receiptExists, serverAlive: receiptExists, tunnelRequired: false, tunnelAlive: false,
      checks: check === undefined ? {} : { chatgptClient: check },
    });
    expect(snapshot.timeline.find((item) => item.stage === "WAITING_FOR_CHATGPT_CLIENT"))
      .toMatchObject({ status: expected, evidence: "" });
    expect(snapshot.timeline.find((item) => item.stage === "CONNECTED")?.status).not.toBe("pass");
  });

  it.each(["pass", "fail"] as const)("preserves a recorded %s client observation without inferring a wait", (status) => {
    const snapshot = deriveChatGptLifecycle({
      receiptExists: false, serverAlive: false, tunnelRequired: false, tunnelAlive: false,
      checks: { chatgptClient: status },
      diagnostics: [{
        id: "client.check", stage: "WAITING_FOR_CHATGPT_CLIENT", status,
        checkedAt: "2026-07-16T00:00:00.000Z", evidence: "Recorded client check.", autoRepair: false,
      }],
    });
    expect(snapshot.timeline.find((item) => item.stage === "WAITING_FOR_CHATGPT_CLIENT"))
      .toMatchObject({ status, evidence: "Recorded client check." });
  });

  it.each([
    ["chatgptClient", "CHATGPT_CLIENT_DETECTED", "auth0.chatgpt_client", "CALLBACK_MISMATCH"],
    ["loginConnections", "LOGIN_CONNECTIONS_READY", "auth0.login_connections", "NO_CONNECTIONS_ENABLED"],
    ["userGrant", "USER_GRANT_READY", "auth0.user_grant", "CLIENT_NOT_AUTHORIZED"],
    ["authorize", "AUTHORIZE_READY", "oauth.authorize", "UNKNOWN"],
  ] as const)("displays the failed %s recheck rather than an earlier success", (check, stage, id, errorState) => {
    // The CLI retains the original per-check diagnostic and records a later
    // verification failure under the separate shared auth0.lifecycle ID.
    const previous: ChatGptDiagnostic = {
      id, stage, status: "pass", checkedAt: "2026-07-16T00:00:00.000Z",
      evidence: "Previous verification passed.", autoRepair: false,
    };
    const failure: ChatGptDiagnostic = {
      id: "auth0.lifecycle", stage, status: "fail", checkedAt: "2026-07-16T00:01:00.000Z",
      evidence: "Recheck failed.", autoRepair: true, errorState, repairAction: "run_chatgpt_repair",
    };
    const live = { receiptExists: true, serverAlive: true, tunnelRequired: false, tunnelAlive: true };
    const before = deriveChatGptLifecycle({
      ...live, checks: { [check]: "pass" }, diagnostics: [previous],
    });
    expect(before.timeline.find((item) => item.stage === stage))
      .toMatchObject({ status: "pass", evidence: previous.evidence });
    expect(before.overall).not.toBe("connected");

    const snapshot = deriveChatGptLifecycle({
      ...live, checks: { [check]: "fail" }, diagnostics: [previous, failure],
    });
    expect(snapshot).toMatchObject({ state: errorState, overall: "needs_attention" });
    expect(snapshot.timeline.find((item) => item.stage === stage))
      .toMatchObject({ status: "fail", evidence: failure.evidence });
    expect(snapshot.diagnostics).toEqual([previous, failure]);
    expect(snapshot.actions).toContain("run_chatgpt_repair");
  });

  it("shows no stale success when the client check failed without matching evidence", () => {
    const snapshot = deriveChatGptLifecycle({
      receiptExists: true, serverAlive: true, tunnelRequired: false, tunnelAlive: true,
      checks: { chatgptClient: "fail" },
      diagnostics: [{
        id: "auth0.chatgpt_client", stage: "CHATGPT_CLIENT_DETECTED", status: "pass",
        checkedAt: "2026-07-16T00:00:00.000Z", evidence: "Client matched.", autoRepair: false,
      }],
    });
    expect(snapshot.timeline.find((item) => item.stage === "CHATGPT_CLIENT_DETECTED"))
      .toMatchObject({ status: "fail", evidence: "" });
  });

  describe("a recorded local server stop", () => {
    const stopped: ChatGptDiagnostic = {
      id: "runtime.local_server", stage: "LOCAL_SERVER_READY", status: "fail",
      checkedAt: "2026-07-16T00:00:00.000Z", evidence: "Server stopped.",
      autoRepair: true, repairAction: "start_server", errorState: "LOCAL_SERVER_STOPPED",
    };
    const hardFailure: ChatGptDiagnostic = {
      id: "oauth.metadata", stage: "OAUTH_METADATA_READY", status: "fail",
      checkedAt: stopped.checkedAt, evidence: "Metadata unavailable.",
      autoRepair: false, repairAction: "verify_metadata", errorState: "METADATA_INVALID",
    };
    const live = {
      receiptExists: true, serverAlive: true, tunnelRequired: false, tunnelAlive: false,
      checks: { localServer: "fail", resourceMetadata: "pass" } as const,
    };

    it("keeps the stopped check as history rather than a current failure or start suggestion", () => {
      const snapshot = deriveChatGptLifecycle({ ...live, diagnostics: [stopped] });
      expect(snapshot).toMatchObject({ state: "WAITING_FOR_CHATGPT_CLIENT", overall: "waiting_for_chatgpt" });
      expect(snapshot.timeline.find((row) => row.stage === "LOCAL_SERVER_READY"))
        .toMatchObject({ status: "pass", evidence: "" });
      expect(snapshot.actions).not.toContain("start_server");
      expect(snapshot.diagnostics).toEqual([stopped]);
    });

    it("keeps the first unrelated current error and its repair ahead of any traffic", () => {
      const later: ChatGptDiagnostic = { ...hardFailure, id: "auth0.tenant", errorState: "AUTH0_UNREACHABLE" };
      const diagnostics = [stopped, hardFailure, later];
      const snapshot = deriveChatGptLifecycle({ ...live, authenticatedActivity: true, diagnostics });
      expect(snapshot).toMatchObject({ state: "METADATA_INVALID", overall: "needs_attention" });
      expect(snapshot.actions).toContain("verify_metadata");
      expect(snapshot.actions).not.toContain("start_server");
      expect(snapshot.diagnostics).toEqual(diagnostics);
    });

    it("does not promote traffic while the last recorded check is still a hard failure", () => {
      const snapshot = deriveChatGptLifecycle({ ...live, authenticatedActivity: true, diagnostics: [stopped] });
      expect(snapshot.overall).not.toBe("connected");
      expect(snapshot.timeline.find((row) => row.stage === "CONNECTED")?.status).not.toBe("pass");
    });

    it.each([
      { receiptExists: true, serverAlive: false, diagnostic: stopped },
      { receiptExists: false, serverAlive: true, diagnostic: stopped },
      { receiptExists: true, serverAlive: true, diagnostic: { ...stopped, id: "another.check" } },
    ])("preserves an uncontradicted stop with receipt=$receiptExists, alive=$serverAlive and ID=$diagnostic.id", ({ receiptExists, serverAlive, diagnostic }) => {
      const snapshot = deriveChatGptLifecycle({
        ...live, receiptExists, serverAlive, diagnostics: [diagnostic, hardFailure],
      });
      expect(snapshot).toMatchObject({ state: "LOCAL_SERVER_STOPPED", overall: "stopped" });
      expect(snapshot.actions).toContain("start_server");
    });
  });

  it.each([
    { receiptExists: true, serverAlive: false, expected: "fail" },
    { receiptExists: true, serverAlive: true, expected: "pass" },
    { receiptExists: false, serverAlive: false, expected: "not_run" },
    { receiptExists: false, serverAlive: true, expected: "not_run" },
  ])(
    "reports local readiness as $expected with receipt=$receiptExists and serverAlive=$serverAlive",
    ({ receiptExists, serverAlive, expected }) => {
      const snapshot = deriveChatGptLifecycle({
        receiptExists,
        serverAlive,
        tunnelRequired: false,
        tunnelAlive: false,
        checks: { localServer: "pass" },
      });
      expect(snapshot.timeline).toContainEqual(
        expect.objectContaining({ stage: "LOCAL_SERVER_READY", status: expected }),
      );
    },
  );

  it.each([
    [true, false, "pass", "fail", ""],
    [true, true, "fail", "pass", ""],
    [true, true, "pass", "pass", "cached observation"],
    [true, false, "fail", "fail", "cached observation"],
    [false, false, "not_run", "not_run", ""],
  ] as const)(
    "filters local evidence with receipt=%s, alive=%s and diagnostic=%s",
    (receiptExists, serverAlive, cached, status, evidence) => {
      const snapshot = deriveChatGptLifecycle({
        receiptExists,
        serverAlive,
        tunnelRequired: false,
        tunnelAlive: false,
        checks: { localServer: cached },
        diagnostics: [{
          id: "local.server",
          stage: "LOCAL_SERVER_READY",
          status: cached,
          checkedAt: "2026-07-16T00:00:00.000Z",
          evidence: "cached observation",
          autoRepair: false,
        }],
      });
      expect(snapshot.timeline).toContainEqual(
        expect.objectContaining({ stage: "LOCAL_SERVER_READY", status, evidence }),
      );
    },
  );

  it.each([
    [false, "pass", ["pass"], "fail", ""],
    [true, "fail", ["pass", "fail"], "fail", "Public endpoint returned 502."],
    [true, "pass", ["fail", "pass"], "pass", "Tunnel process is alive."],
    [true, "pass", ["pass"], "pass", "Tunnel process is alive."],
    [true, "not_run", ["pass"], "not_run", ""],
  ] as const)(
    "selects public-endpoint evidence with tunnelAlive=%s, check=%s, recorded=%j",
    (tunnelAlive, publicEndpoint, recorded, status, evidence) => {
      const diagnostics: ChatGptDiagnostic[] = recorded.map((result) => ({
        id: result === "pass" ? "runtime.tunnel" : "oauth.metadata",
        stage: "PUBLIC_ENDPOINT_READY",
        status: result,
        checkedAt: "2026-07-16T00:00:00.000Z",
        evidence: result === "pass" ? "Tunnel process is alive." : "Public endpoint returned 502.",
        autoRepair: false,
      }));
      const snapshot = deriveChatGptLifecycle({
        receiptExists: true,
        serverAlive: true,
        tunnelRequired: true,
        tunnelAlive,
        checks: { publicEndpoint },
        diagnostics,
      });
      expect(snapshot.timeline.find((item) => item.stage === "PUBLIC_ENDPOINT_READY"))
        .toMatchObject({ status, evidence });
      expect(snapshot.diagnostics.map((item) => item.status)).toEqual(recorded);
    },
  );

  it("redacts token-like values recursively", () => {
    const redacted = redactSensitive({
      accessToken: "secret",
      nested: {
        authorization: "Bearer abc.def.ghi",
        message: "eyJabcdefgh.abcdefgh.abcdefgh",
      },
    });
    expect(redacted).toEqual({
      accessToken: "[REDACTED]",
      nested: { authorization: "[REDACTED]", message: "[REDACTED_JWT]" },
    });
    const text = redactSensitiveText(
      "client_secret=swordfish access_token:abc123 Bearer raw-token sk-abcdefghijklmnop eyJabcdefgh.abcdefgh.abcdefgh",
    );
    expect(text).not.toContain("swordfish");
    expect(text).not.toContain("abc123");
    expect(text).not.toContain("raw-token");
    expect(text).not.toContain("sk-abcdefghijklmnop");
    expect(text).not.toContain("eyJabcdefgh");
  });
});
