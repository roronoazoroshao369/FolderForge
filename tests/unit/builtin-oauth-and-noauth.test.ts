import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  createBuiltinOAuthGateway,
  deriveWebMcpCredentials,
} from '../../src/server/auth/builtin-oauth.js';
import { FleetManager } from '../../src/provisioner/fleet-manager.js';

describe('Built-in 1-Click OAuth 2.0 & Public No-Auth Opt-In', () => {
  it('derives deterministic OAuth 2.0 Client ID, Client Secret, Approval PIN, and Secret-Path segment', () => {
    const first = deriveWebMcpCredentials('test-primary-secret-token-1234567890');
    const second = deriveWebMcpCredentials('test-primary-secret-token-1234567890');
    const rotated = deriveWebMcpCredentials('rotated-primary-secret-token-9876543210');

    expect(first).toEqual(second);
    expect(first.clientId).toMatch(/^ff_client_[0-9a-f]{24}$/);
    expect(first.clientSecret).toMatch(/^ffs_[A-Za-z0-9_-]+$/);
    expect(first.approvalPin).toMatch(/^\d{6}$/);
    expect(first.secretPathSegment).toMatch(/^k_[A-Za-z0-9_-]+$/);
    expect(rotated.clientId).not.toBe(first.clientId);
    expect(rotated.clientSecret).not.toBe(first.clientSecret);
    expect(rotated.secretPathSegment).not.toBe(first.secretPathSegment);
  });

  it('completes full Web AI OAuth 2.0 authorization_code + PKCE S256 + HTTP Basic Auth flow & Secret-Path verification', async () => {
    const gateway = createBuiltinOAuthGateway({
      primaryCredential: 'fleet-master-secret-abc123xyz',
      serverName: 'FolderForge Test',
      mcpPath: '/mcp',
    });

    expect(gateway.matchesSecretPath(`/mcp/${gateway.credentials.secretPathSegment}`)).toBe(true);
    expect(gateway.matchesSecretPath('/mcp/k_wrongsecret')).toBe(false);
    expect(gateway.matchesSecretPath('/mcp')).toBe(false);

    const server = createServer((req, res) => {
      void gateway.handleHttpRequest(req, res).then((handled) => {
        if (!handled) {
          res.writeHead(404);
          res.end('not found');
        }
      });
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      // 1. Discovery metadata with X-Forwarded-Host tunnel domain
      const discRes = await fetch(`${baseUrl}/.well-known/oauth-authorization-server`, {
        headers: { 'x-forwarded-host': 'forge-demo.trycloudflare.com' },
      });
      expect(discRes.status).toBe(200);
      const disc = (await discRes.json()) as Record<string, unknown>;
      expect(disc.authorization_endpoint).toBe('https://forge-demo.trycloudflare.com/oauth/authorize');
      expect(disc.token_endpoint).toBe('https://forge-demo.trycloudflare.com/oauth/token');

      // 2. GET /oauth/authorize with PKCE S256
      const verifier = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk-folderforge-pkce-verifier';
      const challenge = createHash('sha256').update(verifier).digest('base64url');
      const redirectUri = 'https://chatgpt.com/connector/oauth/callback';

      const authGet = await fetch(
        `${baseUrl}/oauth/authorize?response_type=code&client_id=${encodeURIComponent(gateway.credentials.clientId)}` +
          `&redirect_uri=${encodeURIComponent(redirectUri)}` +
          `&scope=${encodeURIComponent('folderforge.mcp.read folderforge.mcp.write')}` +
          `&state=xyz123&code_challenge=${encodeURIComponent(challenge)}&code_challenge_method=S256`,
      );
      expect(authGet.status).toBe(200);
      const html = await authGet.text();
      const csrfMatch = /name="csrf_token"\s+value="([^"]+)"/.exec(html);
      expect(csrfMatch?.[1]).toBeTruthy();

      // 3. POST /oauth/authorize approval -> 302 redirect with code
      const form = new URLSearchParams({
        decision: 'approve',
        csrf_token: csrfMatch![1]!,
        client_id: gateway.credentials.clientId,
        redirect_uri: redirectUri,
        scope: 'folderforge.mcp.read folderforge.mcp.write',
        state: 'xyz123',
        code_challenge: challenge,
        code_challenge_method: 'S256',
      });
      const authPost = await fetch(`${baseUrl}/oauth/authorize`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: form.toString(),
        redirect: 'manual',
      });
      expect(authPost.status).toBe(302);
      const loc = new URL(authPost.headers.get('location') ?? '');
      expect(loc.searchParams.get('state')).toBe('xyz123');
      const code = loc.searchParams.get('code');
      expect(code).toBeTruthy();

      // 4. POST /oauth/token using HTTP Basic Auth + PKCE code_verifier
      const basic = Buffer.from(
        `${encodeURIComponent(gateway.credentials.clientId)}:${encodeURIComponent(gateway.credentials.clientSecret)}`,
      ).toString('base64');
      const tokenRes = await fetch(`${baseUrl}/oauth/token`, {
        method: 'POST',
        headers: {
          authorization: `Basic ${basic}`,
          'content-type': 'application/x-www-form-urlencoded',
        },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          code: code!,
          redirect_uri: redirectUri,
          code_verifier: verifier,
        }).toString(),
      });
      expect(tokenRes.status).toBe(200);
      const tokenData = (await tokenRes.json()) as { access_token: string; refresh_token?: string };
      expect(tokenData.access_token).toMatch(/^ffoa_/);

      const verified = gateway.verifyAccessToken(tokenData.access_token);
      expect(verified?.clientId).toBe(gateway.credentials.clientId);
      expect(verified?.scopes).toContain('folderforge.mcp.read');
      expect(verified?.scopes).toContain('folderforge.mcp.write');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('preserves default trusted-host No-Auth block while permitting explicit allowPublicNoAuth=true opt-in', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ff-noauth-unit-'));
    const work = mkdtempSync(join(tmpdir(), 'ff-noauth-work-'));
    try {
      const fleet = new FleetManager(dir, {
        allowTrustedHostExecution: true,
        spawn: () => ({ sessionId: 'ses_1', pid: 42424 }),
      });

      const created = fleet.create({
        projectPath: work,
        toolsPreset: 'full',
        policyMode: 'danger',
        terminalExecution: 'trusted-host',
        authMode: 'token',
      });

      // Default No-Auth without opt-in is still strictly blocked
      expect(() =>
        fleet.setAuth(created.instance.id, { mode: 'none' }),
      ).toThrow(/Cannot disable authentication while trusted host execution is enabled/);

      // Explicit allowPublicNoAuth: true succeeds cleanly
      const updated = fleet.setAuth(created.instance.id, {
        mode: 'none',
        allowPublicNoAuth: true,
      });
      expect(updated.instance.authMode).toBe('none');
      expect(updated.instance.allowPublicNoAuth).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(work, { recursive: true, force: true });
    }
  });
});
