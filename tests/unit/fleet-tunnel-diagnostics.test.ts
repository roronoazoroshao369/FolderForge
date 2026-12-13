import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it, vi } from 'vitest';
import { FleetManager, publicFleetInstance } from '../../src/provisioner/fleet-manager.js';

const cases = [
  ['✗ Tunnel-client is not executable: hidden-fixture-detail', 'Tunnel-client is not executable. Check the configured binary and its permissions.'],
  ['✗ tunnel-client not found (PATH, saved receipt, hidden-fixture-detail).', 'Tunnel-client was not found. Install or select the managed binary.'],
  ['✗ Incompatible tunnel-client at hidden-fixture-detail; missing required options: --health-url-file', 'Tunnel-client is incompatible. Install a supported version.'],
  ['✗ Built FolderForge CLI not found at hidden-fixture-detail. Run npm run build and retry.', 'FolderForge build was not found. Rebuild the installed version.'],
  ['✗ Secure MCP Tunnel readiness timed out: hidden-fixture-detail', 'Secure MCP Tunnel readiness timed out. Check connectivity and retry.'],
  ['✗ FolderForge health check timed out (hidden-fixture-detail).', 'The local MCP server did not become ready. Check its configuration and retry.'],
] as const;

it.each(cases)('retains a bounded supervisor diagnosis for %s', (output, reason) => {
  const root = mkdtempSync(join(tmpdir(), 'ff-tunnel-diag-'));
  const project = join(root, 'project');
  mkdirSync(project);
  let onExit: (() => void) | undefined;
  vi.stubEnv('FF_TEST_TUNNEL_DIAG_KEY', 'fixture-placeholder');
  try {
    const fleet = new FleetManager(root, {
      mainJs: fileURLToPath(import.meta.url),
      spawn: () => ({ sessionId: 'test-tunnel-session' }),
      readSession: () => output,
      onExit: (_session, listener) => {
        onExit = listener;
        return () => undefined;
      },
    });
    const { instance } = fleet.create({ projectPath: project });
    fleet.startOpenAiTunnel(instance.id, {
      tunnelId: 'tunnel_0123456789abcdef0123456789abcdef',
      apiKeyEnv: 'FF_TEST_TUNNEL_DIAG_KEY',
    });
    expect(onExit).toBeTypeOf('function');
    onExit!();
    const expected = 'OpenAI tunnel supervisor exited unexpectedly: ' + reason;
    const current = publicFleetInstance(fleet.get(instance.id));
    expect(current.openAiTunnel?.state).toBe('failed');
    expect(current.openAiTunnel?.lastError).toBe(expected);
    expect(fleet.openAiTunnelLogs(instance.id)).toBe(expected);
    expect(new FleetManager(root).openAiTunnelLogs(instance.id)).toBe(expected);
    expect(readFileSync(join(root, '.folderforge', 'fleet.json'), 'utf8')).not.toContain('hidden-fixture-detail');
  } finally {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  }
});
