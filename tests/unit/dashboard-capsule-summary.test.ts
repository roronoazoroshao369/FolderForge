import { describe, expect, it } from 'vitest';
import { summarizeDashboardCapsules } from '../../src/dashboard/capsule-summary.js';

const now = Date.parse('2026-11-10T12:00:00Z');
const expiresAt = new Date(now + 1_000).toISOString();

describe('Mission Control capsule summary', () => {
  it('keeps ten bindings for one principal without reporting ten distinct IDs', () => {
    const bindings = Array.from({ length: 10 }, (_, index) => ({
      principalId: 'principal:shared',
      sessionId: 'session:' + index,
      clientId: 'client:' + index,
      taskId: 'task:' + index,
      expiresAt,
    }));
    const { activeCapsules, summary } = summarizeDashboardCapsules(bindings, now);
    expect(activeCapsules).toEqual(bindings);
    expect(summary).toEqual({ authorizedSessions: 10, distinctActiveCapsulePrincipalIdCount: 1 });
  });

  it('counts exact IDs in the same active rows, even with reused or absent session IDs', () => {
    const first = { principalId: 'principal:A', sessionId: 'same', expiresAt };
    const second = {
      principalId: 'principal:a', sessionId: 'same', expiresAt, authorityRestriction: 'read-only' as const,
    };
    const third = { principalId: 'principal:third', expiresAt };
    const { activeCapsules, summary } = summarizeDashboardCapsules([
      first,
      { principalId: 'principal:blocked', expiresAt, authorityRestriction: 'blocked' },
      second,
      { principalId: 'principal:expired', expiresAt: new Date(now).toISOString() },
      { principalId: 'principal:revoked', expiresAt, revokedAt: new Date(now - 1).toISOString() },
      third,
    ], now);
    expect(activeCapsules).toEqual([first, second, third]);
    expect(summary).toEqual({ authorizedSessions: 3, distinctActiveCapsulePrincipalIdCount: 3 });
  });

  it('drops a principal only when its last active binding ends', () => {
    const bindings = [
      { principalId: 'principal:A', expiresAt },
      { principalId: 'principal:A', expiresAt: new Date(now + 2_000).toISOString() },
    ];
    expect(summarizeDashboardCapsules(bindings, now + 1_000).summary)
      .toEqual({ authorizedSessions: 1, distinctActiveCapsulePrincipalIdCount: 1 });
    expect(summarizeDashboardCapsules(bindings, now + 2_000))
      .toEqual({ activeCapsules: [], summary: { authorizedSessions: 0, distinctActiveCapsulePrincipalIdCount: 0 } });
  });
});
