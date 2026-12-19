import { afterEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readConnectionReceipt, refreshChatGptLifecycle, writeConnectionReceipt, type ChatGptConnectionReceipt } from "../../src/chatgpt/cli.js";

const windowBytes = 512 * 1024;
const runtimeStart = "2020-01-01T00:00:00Z";
const sessionStart = "2020-01-02T00:00:00Z";
const observed = "2020-01-03T00:00:00Z";
const attempt = { type: "tool_call", ts: observed, detail: { authMode: "oauth", oauthClientId: "fixture-client" } };
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function receiptFor(projectRoot: string): ChatGptConnectionReceipt {
  return {
    version: 2, status: "ready", provider: "auth0", mode: "quick", registration: "dcr",
    tenant: "example.invalid", issuer: "https://example.invalid/", resource: "https://example.invalid/mcp",
    mcpUrl: "https://example.invalid/mcp", metadataUrl: "https://example.invalid/metadata",
    scopes: ["folderforge:read"], projectRoot, configPath: join(projectRoot, "unused"), clientId: "fixture-client",
    auth0: { apiName: "fixture", createdByFolderForge: false },
    connectivity: { kind: "stable-url", publicUrl: "https://example.invalid", localUrl: "http://localhost" },
    processes: { serverPid: 17, serverLog: "unused" }, runtimeEvidence: { serverPid: 17, startedAt: runtimeStart },
    lifecycle: { sessionId: "fixture", sessionStartedAt: sessionStart, stage: "READY_TO_COMPLETE_LOGIN" },
    checks: {
      dependencies: "pass", tenant: "pass", issuerDiscovery: "pass", dcr: "pass", auth0Api: "pass",
      localServer: "pass", publicEndpoint: "pass", resourceMetadata: "pass", unauthorizedChallenge: "pass",
      jwks: "pass", chatgptClient: "pass", loginConnections: "pass", userGrant: "pass", authorize: "pass",
      tokenValidation: "pending_user_login", mcpInitialize: "pending_user_login",
    },
    warnings: [], createdAt: runtimeStart, updatedAt: sessionStart,
  };
}

function observeAtBoundary(version: 1 | 2, prefix: string, event: unknown = attempt) {
  const root = mkdtempSync(join(tmpdir(), "ff-audit-window-"));
  roots.push(root);
  const dir = join(root, ".folderforge", "audit");
  mkdirSync(dir, { recursive: true });
  const candidate = JSON.stringify(version === 2 ? { schemaVersion: 2, event } : event) + "\n";
  const filler = (padding: number) => JSON.stringify({ ignored: "x".repeat(padding) }) + "\n";
  const suffix = candidate + filler(windowBytes - Buffer.byteLength(candidate + filler(0)));
  expect(Buffer.byteLength(suffix)).toBe(windowBytes);
  writeFileSync(join(dir, version === 2 ? "audit.v2.jsonl" : "audit.jsonl"), prefix + suffix);
  const receipt = receiptFor(root);
  const snapshot = refreshChatGptLifecycle(receipt, true, true); // No PID probe or listener.
  expect(receipt.checks.tokenValidation).toBe("pending_user_login");
  expect(receipt.checks.mcpInitialize).toBe("pending_user_login");
  return snapshot;
}

describe("bounded OAuth attempt observation", () => {
  function refreshPersisted(runtime: unknown, session: unknown, legacyVersion?: 1 | 2, eventTime = observed) {
    const root = mkdtempSync(join(tmpdir(), "ff-activity-window-"));
    roots.push(root);
    const dir = join(root, ".folderforge", "audit");
    mkdirSync(dir, { recursive: true });
    const path = join(root, ".folderforge", "chatgpt-connection.json");
    const base = receiptFor(root);
    const persisted = JSON.stringify({
      ...base,
      version: legacyVersion ?? 2,
      runtimeEvidence: { ...base.runtimeEvidence, startedAt: runtime },
      lifecycle: legacyVersion ? undefined : { ...base.lifecycle, sessionStartedAt: session },
      createdAt: legacyVersion ? session : base.createdAt,
    });
    writeFileSync(path, persisted);
    writeFileSync(join(dir, "audit.v2.jsonl"),
      JSON.stringify({ schemaVersion: 2, event: { ...attempt, ts: eventTime } }) + "\n");
    const current = readConnectionReceipt(path);
    const snapshot = refreshChatGptLifecycle(current, true, true);
    expect(readFileSync(path, "utf8")).toBe(persisted);
    expect(current.checks.tokenValidation).toBe("pending_user_login");
    expect(current.checks.mcpInitialize).toBe("pending_user_login");
    if (legacyVersion) {
      // Status persists the migrated lifecycle. It must not restore stale evidence.
      writeConnectionReceipt(path, current);
      const reloaded = readConnectionReceipt(path);
      expect(refreshChatGptLifecycle(reloaded, true, true).state).toBe(snapshot.state);
    }
    return snapshot;
  }

  it.each([
    ["partial runtime", "2020", sessionStart],
    ["rolled runtime", "2019-02-29T00:00:00Z", sessionStart],
    ["runtime without zone", "2020-01-01T00:00:00", sessionStart],
    ["partial session", runtimeStart, "2020-01-02"],
    ["rolled session", runtimeStart, "2019-02-29T00:00:00Z"],
    ["null session", runtimeStart, null],
    ["missing session", runtimeStart, undefined],
    ["non-string session", runtimeStart, [sessionStart]],
  ] as const)("never attributes a historical attempt to an unverified window: %s", (_label, runtime, session) => {
    const snapshot = refreshPersisted(runtime, session);
    expect(snapshot.state).toBe("READY_TO_COMPLETE_LOGIN");
    expect(snapshot.diagnostics.find(item => item.id === "mcp.authenticated_activity")).toBeUndefined();
  });

  it.each([1, 2] as const)("uses only a complete creation instant for a v%i receipt without a lifecycle", (version) => {
    expect(refreshPersisted(runtimeStart, "2020", version).state).toBe("READY_TO_COMPLETE_LOGIN");
    expect(refreshPersisted(runtimeStart, sessionStart, version).state).toBe("CONNECTED");
    expect(refreshPersisted(runtimeStart, "2020-01-02T07:00:00+07:00", version).state).toBe("CONNECTED");
  });

  it.each([
    [1, undefined], [1, null], [2, undefined], [2, null],
  ] as const)("never uses updatedAt as a v%i session boundary when createdAt is %s", (version, createdAt) => {
    const snapshot = refreshPersisted(runtimeStart, createdAt, version);
    expect(snapshot.state).toBe("READY_TO_COMPLETE_LOGIN");
    expect(snapshot.diagnostics.find(item => item.id === "mcp.authenticated_activity")).toBeUndefined();
  });

  it.each([
    ["2020-01-03T07:00:00+07:00", sessionStart],
    [runtimeStart, "2020-01-02T19:00:00-05:00"],
  ])("requires an attempt strictly after both complete bounds: %s / %s", (runtime, session) => {
    expect(refreshPersisted(runtime, session).state).toBe("READY_TO_COMPLETE_LOGIN");
    const snapshot = refreshPersisted(runtime, session, undefined, "2020-01-03T00:00:00.001Z");
    expect(snapshot.state).toBe("CONNECTED");
    expect(snapshot.diagnostics.find(item => item.id === "mcp.authenticated_activity")?.attemptedAt)
      .toBe("2020-01-03T00:00:00.001Z");
  });

  it.each([1, 2] as const)("keeps a complete first record in an aligned v%i audit window", (version) => {
    const snapshot = observeAtBoundary(version, '{}\n');
    expect(snapshot.state).toBe("CONNECTED");
    expect(snapshot.diagnostics.find(item => item.id === "mcp.authenticated_activity")?.attemptedAt)
      .toBe("2020-01-03T00:00:00.000Z");
    expect(snapshot.diagnostics.find(item => item.id === "mcp.authenticated_activity")?.evidence)
      .toContain("does not prove");
  });

  it.each([
    [observed], "2026", "2020-01-03", "2020-01-03T12:00:00",
    "2026-02-30T06:02:00.000Z", "2021-02-29T01:00:00+03:00", "2020-01-03T24:00:00Z",
    "2020-01-03T06:02:00.000+24:00", "2020-01-03T06:02:00Z trailing text",
  ].map((ts) => ({ ts })))("rejects incomplete or invalid audit instants: $ts", ({ ts }) => {
    const snapshot = observeAtBoundary(2, '{}\n', { ...attempt, ts });
    expect(snapshot.state).toBe("READY_TO_COMPLETE_LOGIN");
    expect(snapshot.diagnostics.find(item => item.id === "mcp.authenticated_activity")).toBeUndefined();
  });

  it.each([
    ["2020-02-29T23:59:59.900-02:00", "2020-03-01T01:59:59.900Z"],
    ["2020-01-03T00:00:01+07:00", "2020-01-02T17:00:01.000Z"],
    ["2020-01-03T00:00:01.1Z", "2020-01-03T00:00:01.100Z"],
  ])("normalizes valid calendar and offset data %s", (ts, expected) => {
    const snapshot = observeAtBoundary(2, '{}\n', { ...attempt, ts });
    expect(snapshot.diagnostics.find(item => item.id === "mcp.authenticated_activity")?.attemptedAt).toBe(expected);
  });

  it("skips a cut first record even when its retained suffix parses on its own", () => {
    // Leading whitespace belongs to that record; the byte before the window is not LF.
    expect(observeAtBoundary(2, '{}\n ').state).toBe("READY_TO_COMPLETE_LOGIN");
  });

  it.each([
    { ...attempt, type: "policy_deny" },
    { ...attempt, detail: { ...attempt.detail, authMode: "token" } },
    { ...attempt, detail: { ...attempt.detail, oauthClientId: "other-client" } },
    { ...attempt, ts: sessionStart },
    { ...attempt, ts: "2999-01-01T00:00:00Z" },
  ])("does not promote a nonmatching or out-of-window record", (event) => {
    expect(observeAtBoundary(2, '{}\n', event).state).toBe("READY_TO_COMPLETE_LOGIN");
  });
});
