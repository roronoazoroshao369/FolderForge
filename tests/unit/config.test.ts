import { describe, it, expect } from 'vitest';
import {
  applyHttpAuthDefaults,
  defaultConfig,
  loadConfig,
  validateConfig,
} from '../../src/runtime/config.js';
import { TS_FIXTURE } from '../integration/fixtures.js';

describe('config loading + validation', () => {
  it('loads a valid default config for a real project', () => {
    const cfg = loadConfig({ projectRoot: TS_FIXTURE });
    expect(cfg.server.name).toBe('folderforge');
    expect(cfg.secretScan.entropyEnabled).toBe(true);
    expect(cfg.audit).toEqual({
      durability: 'best-effort',
      requireForHighRisk: true,
      requireForAuthenticatedHttp: true,
    });
    expect(cfg.workspace.allowedDirectories.length).toBeGreaterThan(0);
    expect(cfg.workspace.deniedGlobs).toEqual(
      expect.arrayContaining([
        '**/.git/folderforge/isolations.json',
        '**/.git/folderforge/isolations.json.*.tmp',
        '**/.git/folderforge/rollbacks/**',
        '**/.folderforge/capsules.json',
        '**/.folderforge/approvals.jsonl',
        '**/.folderforge/audit/**',
        '**/.folderforge/proof-packs/**',
        '**/.folderforge/workflows/**',
        '**/.folderforge/verifications/**',
        '**/.folderforge/mission-control.json',
        '**/.folderforge/mission-control.json.*.tmp',
      ]),
    );
    expect(cfg.capsule).toEqual({
      enforcement: 'optional',
      defaultTtlMs: 3_600_000,
      maxTtlMs: 86_400_000,
    });
  });

  it('consumes the HTTP token environment override without exposing it to child commands', () => {
    const previous = process.env.FOLDERFORGE_HTTP_TOKEN;
    process.env.FOLDERFORGE_HTTP_TOKEN = 'local-http-token';
    try {
      const cfg = loadConfig({ projectRoot: TS_FIXTURE });
      expect(cfg.server.http.token).toBe('local-http-token');
      expect(process.env.FOLDERFORGE_HTTP_TOKEN).toBeUndefined();
    } finally {
      if (previous === undefined) delete process.env.FOLDERFORGE_HTTP_TOKEN;
      else process.env.FOLDERFORGE_HTTP_TOKEN = previous;
    }
  });

  it('defaults danger command execution to fail-closed process mode', () => {
    const cfg = defaultConfig(TS_FIXTURE);
    expect(cfg.terminal.sandbox).toEqual({ mode: 'process', requireInDanger: true });
  });

  it('rejects mutable or under-resourced terminal sandbox configuration', () => {
    const cfg = defaultConfig(TS_FIXTURE);
    cfg.terminal.sandbox = {
      mode: 'docker',
      image: 'example/terminal:latest',
      requireInDanger: true,
      memoryMb: 1,
    };
    expect(() => validateConfig(cfg)).toThrow(/pinned|memoryMb/);
  });

  it('keeps the Playwright adapter isolated but disabled by default', () => {
    const cfg = defaultConfig(TS_FIXTURE);
    expect(cfg.adapters.playwright?.enabled).toBe(false);
    expect(cfg.adapters.playwright?.args).toContain('--isolated');
  });

  it('rejects an invalid policy mode', () => {
    const cfg = loadConfig({ projectRoot: TS_FIXTURE });
    // @ts-expect-error deliberately invalid for the test
    cfg.policy.defaultMode = 'wide-open';
    expect(() => validateConfig(cfg)).toThrow(/policy.defaultMode/);
  });

  it.each(['http', 'dashboard'] as const)('rejects invalid %s ports before startup', (listener) => {
    const cfg = defaultConfig(TS_FIXTURE);
    for (const port of [NaN, 7331.5, '7331', true, 0, 65536]) {
      // Unvalidated YAML values can violate the static number type.
      Reflect.set(cfg.server[listener], 'port', port);
      expect(() => validateConfig(cfg)).toThrow(`server.${listener}.port must be an integer`);
    }
  });

  it.each(['http', 'dashboard'] as const)('accepts the integer boundaries for %s ports', (listener) => {
    const cfg = defaultConfig(TS_FIXTURE);
    for (const port of [1, 65535]) {
      cfg.server[listener].port = port;
      expect(() => validateConfig(cfg)).not.toThrow();
    }
  });

  it('defaults and validates the HTTP session lifetime', () => {
    const cfg = defaultConfig(TS_FIXTURE);
    expect(cfg.server.http.sessionTtlMs).toBe(1_800_000);
    cfg.server.http.sessionTtlMs = 999;
    expect(() => validateConfig(cfg)).toThrow(/sessionTtlMs/);
  });

  it('rejects an invalid audit durability mode', () => {
    const cfg = loadConfig({ projectRoot: TS_FIXTURE });
    // @ts-expect-error deliberately invalid for the test
    cfg.audit.durability = 'eventually';
    expect(() => validateConfig(cfg)).toThrow(/audit.durability/);
  });

  it('rejects invalid capsule enforcement and lifetime bounds', () => {
    const cfg = loadConfig({ projectRoot: TS_FIXTURE });
    // @ts-expect-error deliberately invalid for the test
    cfg.capsule.enforcement = 'trust-me';
    cfg.capsule.maxTtlMs = cfg.capsule.defaultTtlMs - 1;
    expect(() => validateConfig(cfg)).toThrow(/capsule.enforcement|capsule.maxTtlMs/);
  });

  it('rejects an empty allowlist', () => {
    const cfg = loadConfig({ projectRoot: TS_FIXTURE });
    cfg.workspace.allowedDirectories = [];
    expect(() => validateConfig(cfg)).toThrow(/allowedDirectories/);
  });

  it('collects multiple errors into one message', () => {
    const cfg = loadConfig({ projectRoot: TS_FIXTURE });
    cfg.server.http.port = -1;
    cfg.terminal.maxOutputBytes = 0;
    let message = '';
    try {
      validateConfig(cfg);
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toMatch(/http.port/);
    expect(message).toMatch(/maxOutputBytes/);
  });

  it('applies secure OAuth defaults and accepts explicit loopback development HTTP', () => {
    const cfg = loadConfig({ projectRoot: TS_FIXTURE });
    cfg.server.transport = 'http';
    cfg.server.http.auth = {
      mode: 'oauth',
      oauth: {
        resource: 'http://127.0.0.1:7331/mcp',
        issuer: 'http://127.0.0.1:9000',
        scopes: [],
        readScope: '',
        writeScope: '',
        clientRegistration: 'cimd',
        allowInsecureHttpForDevelopment: true,
      },
    };
    applyHttpAuthDefaults(cfg);
    expect(cfg.server.http.auth.oauth).toMatchObject({
      scopes: ['folderforge:read', 'folderforge:write'],
      readScope: 'folderforge:read',
      writeScope: 'folderforge:write',
      clientRegistration: 'cimd',
      algorithms: ['RS256', 'PS256', 'ES256', 'EdDSA'],
    });
    expect(() => validateConfig(cfg)).not.toThrow();
  });

  it('accepts a public OAuth audience with a separate loopback metadata route', () => {
    const cfg = loadConfig({ projectRoot: TS_FIXTURE });
    cfg.server.transport = 'http';
    cfg.server.http.auth = {
      mode: 'oauth',
      oauth: {
        resource: `https://api.openai.com/v1/mcp/tunnel_${'a'.repeat(32)}`,
        metadataUrl: 'http://127.0.0.1:7005/.well-known/oauth-protected-resource/mcp',
        issuer: 'https://tenant.example.auth0.com',
        scopes: ['folderforge:read', 'folderforge:write'],
        readScope: 'folderforge:read',
        writeScope: 'folderforge:write',
        clientRegistration: 'dcr',
        algorithms: ['RS256'],
      },
    };
    applyHttpAuthDefaults(cfg);
    expect(() => validateConfig(cfg)).not.toThrow();

    cfg.server.http.auth.oauth!.metadataUrl = 'http://private.example/.well-known/oauth-protected-resource/mcp';
    expect(() => validateConfig(cfg)).toThrow(/HTTPS/);
    cfg.server.http.auth.oauth!.metadataUrl = 'http://127.0.0.1:7005/not-oauth-metadata';
    expect(() => validateConfig(cfg)).toThrow(/oauth-protected-resource/);
    cfg.server.http.auth.oauth!.metadataUrl =
      'http://127.0.0.1:7005/.well-known/oauth-protected-resource-evil';
    expect(() => validateConfig(cfg)).toThrow(/oauth-protected-resource/);
  });

  it('rejects OAuth mixed with legacy credentials', () => {
    const cfg = loadConfig({ projectRoot: TS_FIXTURE });
    cfg.server.transport = 'http';
    cfg.server.http.token = 'legacy-secret';
    cfg.server.http.auth = {
      mode: 'oauth',
      oauth: {
        resource: 'https://mcp.example.com/mcp',
        issuer: 'https://auth.example.com',
        scopes: ['folderforge:read', 'folderforge:write'],
        readScope: 'folderforge:read',
        writeScope: 'folderforge:write',
        clientRegistration: 'cimd',
        algorithms: ['RS256'],
      },
    };
    expect(() => validateConfig(cfg)).toThrow(/cannot be combined/);
  });

  it('rejects insecure production OAuth URLs and non-loopback no-auth mode', () => {
    const cfg = loadConfig({ projectRoot: TS_FIXTURE });
    cfg.server.transport = 'http';
    cfg.server.http.host = '0.0.0.0';
    cfg.server.http.auth = { mode: 'none' };
    expect(() => validateConfig(cfg)).toThrow(/only allowed on a loopback/);

    cfg.server.http.host = '127.0.0.1';
    cfg.server.http.auth = {
      mode: 'oauth',
      oauth: {
        resource: 'http://mcp.example.com/mcp',
        issuer: 'http://auth.example.com',
        scopes: ['folderforge:read', 'folderforge:write'],
        readScope: 'folderforge:read',
        writeScope: 'folderforge:write',
        clientRegistration: 'cimd',
        algorithms: ['RS256'],
        allowInsecureHttpForDevelopment: true,
      },
    };
    expect(() => validateConfig(cfg)).toThrow(/HTTPS|loopback/);
  });

  it('rejects weak JWT algorithms and missing scope bindings', () => {
    const cfg = loadConfig({ projectRoot: TS_FIXTURE });
    cfg.server.transport = 'http';
    cfg.server.http.auth = {
      mode: 'oauth',
      oauth: {
        resource: 'https://mcp.example.com/mcp',
        issuer: 'https://auth.example.com',
        scopes: ['folderforge:read'],
        readScope: 'folderforge:read',
        writeScope: 'folderforge:write',
        clientRegistration: 'cimd',
        algorithms: ['none', 'HS256'],
      },
    };
    expect(() => validateConfig(cfg)).toThrow(/writeScope|algorithm/);
  });

  it('rejects ambiguous legacy flags, query-bearing identifiers, and malformed JWKS trust entries', () => {
    const cfg = loadConfig({ projectRoot: TS_FIXTURE });
    cfg.server.transport = 'http';
    cfg.server.http.requireAuth = true;
    cfg.server.http.auth = {
      mode: 'oauth',
      oauth: {
        resource: 'https://mcp.example.com/mcp?tenant=unsafe',
        issuer: 'https://auth.example.com?issuer=unsafe',
        scopes: ['folderforge:read', 'folderforge:write'],
        readScope: 'folderforge:read',
        writeScope: 'folderforge:write',
        clientRegistration: 'cimd',
        algorithms: ['RS256'],
        trustedJwksHosts: ['https://keys.example.com/jwks'],
      },
    };
    expect(() => validateConfig(cfg)).toThrow(/requireAuth|query string|host\[:port\]/);
  });

});
