import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import type { AuditEvent } from '../../src/audit/event-types.js';

const poll = vi.hoisted(() => vi.fn());
vi.mock('../../packages/mission-control/src/hooks', () => ({ useApi: poll }));
const installed = existsSync(fileURLToPath(new URL('../../packages/mission-control/node_modules/react/package.json', import.meta.url)));
const required = process.env.GITHUB_ACTIONS === 'true' && process.env.GITHUB_JOB === 'compatibility' &&
  Boolean(process.env.GITHUB_REPOSITORY) && process.env.GITHUB_WORKFLOW_REF?.startsWith(`${process.env.GITHUB_REPOSITORY}/.github/workflows/ci.yml@`);
const uiRequire = createRequire(new URL('../../packages/mission-control/package.json', import.meta.url));
const stop = { ts: '2026-01-02T03:04:05.000Z', type: 'process_event', summary: 'stop fixture-session' } satisfies AuditEvent;

describe.skipIf(!installed && !required)('Mission Control audit receipts', () => {
  let render: (data: unknown, error?: string | null, loading?: boolean) => string;
  beforeAll(async () => {
    if (!installed) throw new Error('Mission Control dependencies required in compatibility for audit receipt tests.');
    const { createElement } = uiRequire('react');
    const { renderToStaticMarkup } = uiRequire('react-dom/server');
    const { AuditScreen } = await import('../../packages/mission-control/src/screens/Audit.js');
    render = (data, error = null, loading = false) => {
      poll.mockImplementation((route: string) => {
        expect(route).toBe('/audit?limit=50');
        return { data, error, loading };
      });
      return renderToStaticMarkup(createElement(AuditScreen)).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
    };
  });

  it('shows the recorded time and action without inferring the process exited', () => {
    const text = render({ entries: [stop] });
    expect(text).toContain('2026-01-02T03:04:05.000Z process_event stop fixture-session');
    expect(text).not.toMatch(/no audit events|no recent audit events|stopped|termination confirmed/i);
  });

  it('uses the canonical list even when it is empty and an older alias exists', () => {
    const text = render({ entries: [], events: [stop] });
    expect(text).toMatch(/\b0 events\b/);
    expect(text).not.toContain('fixture-session');
  });

  it.each([
    [[{ time: 'legacy-array-time', type: 'tool_call' }], 'legacy-array-time'],
    [{ events: [{ timestamp: 'legacy-events-time', type: 'tool_call' }] }, 'legacy-events-time'],
    [{ audit: [{ time: 'legacy-audit-time', type: 'tool_call' }] }, 'legacy-audit-time'],
  ])('preserves a supported legacy envelope and its recorded time', (data, time) => {
    expect(render(data)).toContain(time + ' tool_call');
  });

  it('does not interpret an unobserved or malformed listing as an observed zero', () => {
    for (const text of [render(null, null, true), render(null, 'Fetch failed'), render({}),
      render({ entries: null, events: [] }), render({ entries: [null] })]) {
      expect(text).not.toMatch(/\b0 events|no (recent )?audit events/i);
    }
    expect(render({ entries: [] })).toMatch(/\b0 events\b/);
  });

  it.each([
    { why: 'status only', entries: [{ status: 'stopped' }] },
    { why: 'blank summary only', entries: [{ summary: '' }] },
    { why: 'blank event type', entries: [{ ts: stop.ts, type: ' \t' }] },
    { why: 'blank recorded time', entries: [{ ts: '  ', type: 'process_event' }] },
    { why: 'mixed valid and partial rows', entries: [stop, { type: 'process_event' }] },
  ])('treats the whole canonical list as unavailable for $why', ({ entries }) => {
    const text = render({ entries });
    expect(text).toContain('Audit log unavailable');
    expect(text).not.toMatch(/Audit log (?:Last known: )?\d+ events?\b|No recent audit events|fixture-session|stopped/i);
  });

  it('keeps a recorded time for an unfamiliar canonical event type', () => {
    expect(render({ entries: [{ ts: stop.ts, type: 'fixture_future_event' }] }))
      .toContain(stop.ts + ' fixture_future_event');
  });

  it('retains the recorded time but marks the list as last known when refresh fails', () => {
    const text = render({ entries: [stop] }, 'Fetch failed');
    expect(text).toContain('Last known:');
    expect(text).toContain(stop.ts + ' process_event stop fixture-session');
    expect(text).not.toMatch(/\b0 events\b/);
  });
});
