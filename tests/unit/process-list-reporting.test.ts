import { describe, expect, it, vi } from 'vitest';
import type { ToolContext } from '../../src/core/types.js';
import type { ProcessManager, ProcessSession } from '../../src/managers/process-manager.js';
import { processTools } from '../../src/tools/process-tools.js';

const tool = processTools().find((entry) => entry.name === 'process_list')!;

// Only inject the two passive manager reads; there is no real child, clock or process control.
function fixture(sessions: ProcessSession[], terminal: ReadonlySet<string>) {
  const processes = {
    list: vi.fn(() => sessions),
    hasObservedExit: vi.fn((id: string) => terminal.has(id)),
  } satisfies Pick<ProcessManager, 'list' | 'hasObservedExit'>;
  const ctx = { container: { processes } } as unknown as ToolContext;
  return { processes, read: () => tool.handler({}, ctx) };
}

function row(sessionId: string, status: ProcessSession['status'], exitCode: number | null): ProcessSession {
  return { sessionId, status, exitCode, pid: 100, command: 'render-task', cwd: 'fixture', startedAt: 500 };
}

describe('process_list supervisor terminal observations', () => {
  it('keeps the original rows and distinguishes requested termination from observed termination', async () => {
    const sessions = [
      row('request-only', 'killed', null),
      row('signal-observed', 'killed', null),
      row('finished', 'exited', 0),
      row('in-progress', 'running', null),
    ];
    const { read, processes } = fixture(sessions, new Set(['signal-observed', 'finished']));
    const result = await read();
    expect(result).toEqual({ ok: true, data: { sessions: [
      { ...sessions[0], terminalObserved: false },
      { ...sessions[1], terminalObserved: true },
      { ...sessions[2], terminalObserved: true },
      { ...sessions[3], terminalObserved: false },
    ] } });
    expect(processes.list).toHaveBeenCalledTimes(1);
    expect(processes.hasObservedExit.mock.calls).toEqual(sessions.map(({ sessionId }) => [sessionId]));
    for (const session of sessions) expect(session).not.toHaveProperty('terminalObserved');
  });

  it('does not look up unlisted sessions', async () => {
    const { read, processes } = fixture([], new Set(['not-listed']));
    expect(await read()).toEqual({ ok: true, data: { sessions: [] } });
    expect(processes.hasObservedExit).not.toHaveBeenCalled();
  });
});
