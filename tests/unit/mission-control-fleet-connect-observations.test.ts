import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';
import type { FleetInstance } from '../../packages/mission-control/src/types.js';

const installed = existsSync(fileURLToPath(new URL('../../packages/mission-control/node_modules/react/package.json', import.meta.url)));
const required = process.env.GITHUB_ACTIONS === 'true' && process.env.GITHUB_JOB === 'compatibility' &&
  Boolean(process.env.GITHUB_REPOSITORY) && process.env.GITHUB_WORKFLOW_REF?.startsWith(`${process.env.GITHUB_REPOSITORY}/.github/workflows/ci.yml@`);
const uiRequire = createRequire(new URL('../../packages/mission-control/package.json', import.meta.url));
const instance: FleetInstance = {
  id: 'fixture', projectPath: 'project', port: 7410, name: 'sample', toolsPreset: 'readonly', policyMode: 'safe', authMode: 'oauth', state: 'stopped',
};
const publicUrl = 'https://fleet.example.invalid';
type ConnectionProps = {
  instance: FleetInstance;
  publicUrl?: string;
  publicTunnelState?: string;
};

describe.skipIf(!installed && !required)('Fleet connection setup observations', () => {
  let render: (props: ConnectionProps) => { text: string; config: { mcpServers: Record<string, { url: string }> } };
  beforeAll(async () => {
    if (!installed) throw new Error('Mission Control dependencies are required in ci/compatibility for Fleet setup summaries.');
    const { createElement } = uiRequire('react');
    const { renderToStaticMarkup } = uiRequire('react-dom/server');
    const { ConnectModal } = await import('../../packages/mission-control/src/screens/Fleet.js');
    render = (props) => {
      const html = renderToStaticMarkup(createElement(ConnectModal, { ...props, onClose: () => {} }));
      const pre = /<pre[^>]*>([\s\S]*?)<\/pre>/.exec(html)?.[1];
      if (!pre) throw new Error('Expected a configuration snippet');
      return { text: html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' '), config: JSON.parse(pre.replaceAll('&quot;', '"')) };
    };
  });

  it.each(['starting', 'running'])('labels a %s Cloudflare record without certifying public reachability', (state) => {
    const { text, config } = render({ instance, publicUrl, publicTunnelState: state });
    expect(text).toContain('Cloudflare tunnel state reported by Fleet: ' + state);
    expect(text).toContain('Public reachability is not verified here.');
    expect(text).not.toContain('tunnel is live');
    expect(config.mcpServers['folderforge-fixture']?.url).toBe(publicUrl + '/mcp');
    expect(text).toContain('http://127.0.0.1:7410/mcp');
  });

  it.each([
    ['starting', undefined, 'starting'],
    ['running', undefined, 'Supervisor spawned; tunnel readiness not verified'],
    ['stopped', undefined, 'stopped'],
    ['failed', undefined, 'failed'],
    ['stopping', undefined, 'termination unverified'],
    ['running', 'OPENAI_TUNNEL_STOP_UNVERIFIED', 'termination unverified'],
  ] as const)('labels the configured Secure MCP Tunnel for reported state %s, marker %s', (state, lastError, summary) => {
    const { text, config } = render({ instance: {
      ...instance,
      openAiTunnel: {
        tunnelId: 'tunnel_fixture', apiKeyEnv: 'FIXTURE_ENV', oauth: true, state,
        ...(lastError ? { lastError } : {}),
      },
    } });
    expect(text).toContain('Configured ChatGPT Secure MCP Tunnel ID: tunnel_fixture');
    expect(text).toContain('Supervisor state in the selected Fleet snapshot: ' + summary);
    expect(text).toContain('A ChatGPT connection is not verified here.');
    expect(text).not.toMatch(/\bReady\b|\bConnected\b/);
    expect(config.mcpServers['folderforge-fixture']?.url).toBe('http://127.0.0.1:7410/mcp');
  });

  it.each([
    ['missing', undefined, undefined, 'unknown'],
    ['unrecognized', 'unexpected-label', undefined, 'unknown'],
    ['object', { label: 'unexpected-label' }, undefined, 'unknown'],
    ['object with stop marker', { label: 'unexpected-label' }, 'OPENAI_TUNNEL_STOP_UNVERIFIED', 'termination unverified'],
  ] as const)('renders a bounded supervisor observation for a %s state', (_name, state, lastError, expected) => {
    // Public JSON is not runtime-validated by the dashboard polling hook.
    const snapshot = {
      ...instance, openAiTunnel: {
        tunnelId: 'tunnel_fixture', apiKeyEnv: 'FIXTURE_ENV', oauth: true,
        ...(state !== undefined ? { state } : {}), ...(lastError ? { lastError } : {}),
      },
    } as unknown as FleetInstance;
    const { text, config } = render({ instance: snapshot });
    expect(text).toContain('Supervisor state in the selected Fleet snapshot: ' + expected);
    expect(text).not.toContain('unexpected-label');
    expect(text).toContain('Configured ChatGPT Secure MCP Tunnel ID: tunnel_fixture');
    expect(text).toContain('A ChatGPT connection is not verified here.');
    expect(config.mcpServers['folderforge-fixture']?.url).toBe('http://127.0.0.1:7410/mcp');
  });

  it('preserves loopback-only setup guidance when neither tunnel is supplied', () => {
    const { text, config } = render({ instance });
    expect(text).toContain('Loopback endpoint for clients on this machine.');
    expect(text).not.toMatch(/Secure MCP Tunnel ID|Cloudflare tunnel state/);
    expect(text).toContain('Use an MCP client that supports OAuth');
    expect(config.mcpServers['folderforge-fixture']?.url).toBe('http://127.0.0.1:7410/mcp');
  });
});
