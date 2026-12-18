import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { expect, it } from 'vitest';
import { settleOwnedTunnelChildren, terminateOwnedTunnelChild } from '../../src/chatgpt/tunnel-child.js';

async function readyChild(): Promise<ChildProcess> {
  const child = spawn(process.execPath, ['-e', [
    "process.on('SIGTERM', () => process.stdout.write('term\\n'));",
    "process.stdout.write('ready\\n');",
    'setInterval(() => {}, 1000);',
  ].join(' ')], { stdio: ['ignore', 'pipe', 'ignore'] });
  await once(child.stdout!, 'data', { signal: AbortSignal.timeout(3_000) });
  return child;
}

it.skipIf(process.platform === 'win32')('waits for actual exit after an already-signaled owned child', async () => {
  const child = await readyChild();
  try {
    const observedTerm = once(child.stdout!, 'data', { signal: AbortSignal.timeout(3_000) });
    expect(child.kill('SIGTERM')).toBe(true);
    expect(String((await observedTerm)[0])).toContain('term');
    expect(child.killed).toBe(true);
    expect(child.exitCode).toBeNull();
    expect(await terminateOwnedTunnelChild(child, 150)).toBe(true);
    expect(child.signalCode).toBe('SIGKILL');
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }
});

it('keeps already-observed termination idempotent', async () => {
  const child = spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore' });
  await once(child, 'exit', { signal: AbortSignal.timeout(3_000) });
  expect(await terminateOwnedTunnelChild(child, 150)).toBe(true);
  expect(child.exitCode).toBe(0);
});

it('attempts both direct children and preserves teardown uncertainty', async () => {
  let attempts = 0;
  const cleaned = await settleOwnedTunnelChildren([undefined, undefined], async () => {
    attempts += 1;
    if (attempts === 1) throw new Error('fixture');
    return true;
  });
  expect(attempts).toBe(2);
  expect(cleaned).toBe(false);
});
