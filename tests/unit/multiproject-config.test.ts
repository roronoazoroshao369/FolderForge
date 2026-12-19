import { describe, expect, it, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, symlinkSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadProjectGatewaySpec } from "../../src/multiproject/cli.js";

const scratch: string[] = [];
afterEach(() => scratch.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true })));
function fixture() {
  const parent = realpathSync(mkdtempSync(join(tmpdir(), "ff-projects-config-")));
  scratch.push(parent);
  mkdirSync(join(parent, "frontend"));
  const configPath = join(parent, "projects.json");
  writeFileSync(configPath, JSON.stringify({
    parentRoot: parent, port: 7339,
    projects: [{ id: "frontend", root: join(parent, "frontend") }],
  }), { mode: 0o600 });
  return { parent, configPath };
}
const token = "test-config-token-is-long-enough-01234567";
describe("F14 multi-project operator allowlist", () => {
  it("requires an explicit owner-controlled file and token without persisting or logging the credential", () => {
    const f = fixture();
    const resolved = loadProjectGatewaySpec(f.configPath, { FOLDERFORGE_MULTI_PROJECT_GATEWAY_TOKEN: token });
    expect(resolved.projects).toEqual([{ id: "frontend", root: join(f.parent, "frontend") }]);
    expect(resolved.host).toBe("127.0.0.1");
    expect(resolved.port).toBe(7339);
    expect(resolved).not.toHaveProperty("maxSessions");
    expect(resolved.token).toBe(token);
    expect(() => loadProjectGatewaySpec(f.configPath, {})).toThrow(/token/i);
    expect(() => loadProjectGatewaySpec(f.configPath, { FOLDERFORGE_MULTI_PROJECT_GATEWAY_TOKEN: "weak" })).toThrow(/token/i);
  });

  it("reads only allowed scheduling options and rejects unknown or invalid queue policy", () => {
    const f = fixture();
    const manifest = {
      parentRoot: f.parent, port: 7339,
      projects: [{ id: "frontend", root: join(f.parent, "frontend") }],
      maxWorkers: 4, maxSessions: 1,
      scheduling: { globalConcurrency: 2, perProjectConcurrency: 1,
        maxRequestsPerProject: 1, maxRequestsGlobal: 1, rateWindowMs: 60000 },
    };
    const env = { FOLDERFORGE_MULTI_PROJECT_GATEWAY_TOKEN: token };
    writeFileSync(f.configPath, JSON.stringify(manifest));
    const migrated = loadProjectGatewaySpec(f.configPath, env);
    expect(migrated.scheduling).toEqual({ globalConcurrency: 2, perProjectConcurrency: 1 });
    expect(migrated).not.toHaveProperty("maxSessions");
    expect(migrated).not.toHaveProperty("maxWorkers");
    expect(migrated.projects).toEqual(manifest.projects);
    expect(readFileSync(f.configPath, "utf8")).toBe(JSON.stringify(manifest));

    writeFileSync(f.configPath, JSON.stringify({
      ...manifest, scheduling: { ...manifest.scheduling, undocumentedPermission: true },
    }));
    expect(() => loadProjectGatewaySpec(f.configPath, env)).toThrow(/unknown|limit/i);
    writeFileSync(f.configPath, JSON.stringify({
      ...manifest, scheduling: { globalConcurrency: -2 },
    }));
    expect(() => loadProjectGatewaySpec(f.configPath, env)).toThrow(/invalid|limit/i);
  });

  it("rejects writable/symlink allowlists, unknown configuration keys and public binds", () => {
    const f = fixture();
    const env = { FOLDERFORGE_MULTI_PROJECT_GATEWAY_TOKEN: token };
    const json = { parentRoot: f.parent, port: 7339, projects: [{ id: "frontend", root: join(f.parent, "frontend") }] };
    writeFileSync(f.configPath, JSON.stringify(json), { mode: 0o600, flag: "w" });
    writeFileSync(join(f.parent, "other.json"), JSON.stringify(json), { mode: 0o600 });
    symlinkSync(join(f.parent, "other.json"), join(f.parent, "alias.json"));
    expect(() => loadProjectGatewaySpec(join(f.parent, "alias.json"), env)).toThrow(/symlink/i);
    writeFileSync(f.configPath, JSON.stringify({ ...json, host: "0.0.0.0" }));
    expect(() => loadProjectGatewaySpec(f.configPath, env)).toThrow(/loopback/i);
    writeFileSync(f.configPath, JSON.stringify({ ...json, rootOverride: "/tmp" }));
    expect(() => loadProjectGatewaySpec(f.configPath, env)).toThrow(/unknown/i);
  });

  it("supports allowlisted owner-manifest toolsPreset and policyMode overrides", () => {
    const f = fixture();
    mkdirSync(join(f.parent, "backend"));
    const env = { FOLDERFORGE_MULTI_PROJECT_GATEWAY_TOKEN: token };
    writeFileSync(f.configPath, JSON.stringify({
      parentRoot: f.parent, port: 7339,
      toolsPreset: "full", policyMode: "dev",
      projects: [
        { id: "frontend", root: join(f.parent, "frontend") },
        { id: "backend", root: join(f.parent, "backend"), toolsPreset: "readonly", policyMode: "readonly" },
      ],
    }), { mode: 0o600 });
    const resolved = loadProjectGatewaySpec(f.configPath, env);
    expect(resolved.projects).toEqual([
      { id: "frontend", root: join(f.parent, "frontend"), toolsPreset: "full", policyMode: "dev" },
      { id: "backend", root: join(f.parent, "backend"), toolsPreset: "readonly", policyMode: "readonly" },
    ]);

    writeFileSync(f.configPath, JSON.stringify({
      parentRoot: f.parent, port: 7339, toolsPreset: "unbounded",
      projects: [{ id: "frontend", root: join(f.parent, "frontend") }],
    }), { mode: 0o600 });
    expect(() => loadProjectGatewaySpec(f.configPath, env)).toThrow(/toolsPreset/i);

    writeFileSync(f.configPath, JSON.stringify({
      parentRoot: f.parent, port: 7339, policyMode: "root",
      projects: [{ id: "frontend", root: join(f.parent, "frontend") }],
    }), { mode: 0o600 });
    expect(() => loadProjectGatewaySpec(f.configPath, env)).toThrow(/policyMode/i);
  });

  it("parses OAuth 2.1 manifest configuration without requiring a static gateway token", () => {
    const f = fixture();
    writeFileSync(f.configPath, JSON.stringify({
      parentRoot: f.parent,
      port: 7339,
      oauth: {
        resource: "https://mcp.example.com/mcp",
        issuer: "https://auth.example.com",
        allowInsecureLoopbackHttp: true,
      },
      projects: [{ id: "frontend", root: join(f.parent, "frontend") }],
    }), { mode: 0o600 });
    const resolved = loadProjectGatewaySpec(f.configPath, {});
    expect(resolved.oauth).toEqual({
      resource: "https://mcp.example.com/mcp",
      issuer: "https://auth.example.com",
      scopes: ["mcp:read", "mcp:write"],
      readScope: "mcp:read",
      writeScope: "mcp:write",
      clientRegistration: "cimd",
      allowInsecureHttpForDevelopment: true,
    });
  });
});
