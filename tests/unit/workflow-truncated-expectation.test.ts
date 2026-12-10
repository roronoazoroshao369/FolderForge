import { describe, expect, it } from 'vitest';
import { checkWorkflowExpectation, workflowEvidence } from '../../src/workflows/workflow-manager.js';

const record = (data: unknown, ok = true) => workflowEvidence({ ok, data }, text => text);
// The normal recorder replaces this valid oversized tool-data object with a preview.
const large = record({ summary: 'fixture-preview'.repeat(5_000), warnings: ['review the color contrast'] });

describe('workflow expectations on recorded tool data', () => {
  it.each([true, false])('cannot verify a nested data presence assertion (%s) from a truncated result', exists => {
    expect(large.truncated).toBe(true);
    const result = checkWorkflowExpectation({ path: 'data.warnings', exists }, large);
    expect(result).toEqual({ passed: false, reason: expect.stringMatching(/unverifiable.*truncated/i) });
  });

  it('does not mistake preview metadata or the whole preview object for original data', () => {
    for (const expectation of [
      { path: 'data.truncated', equals: true },
      { path: '.data..preview', exists: true },
      { path: 'data', equals: large.data },
    ]) {
      const result = checkWorkflowExpectation(expectation, large);
      expect(result).toEqual({ passed: false, reason: expect.stringMatching(/unverifiable.*truncated/i) });
      expect(result.reason).not.toContain('fixture-preview');
    }
  });

  it.each(['', '..'])('checks whole-envelope path %j only against complete values', path => {
    const result = checkWorkflowExpectation({ path, equals: large }, large);
    expect(result).toEqual({ passed: false, reason: expect.stringMatching(/unverifiable.*truncated/i) });
    // The envelope itself remains present even when some of its contents are missing.
    expect(checkWorkflowExpectation({ path, exists: true }, large)).toEqual({ passed: true });
    expect(checkWorkflowExpectation({ path, exists: false }, large).passed).toBe(false);
    const complete = record({ truncated: true, count: 0 });
    expect(checkWorkflowExpectation({ path, equals: complete }, complete)).toEqual({ passed: true });
    expect(checkWorkflowExpectation({ path, equals: { ok: false } }, complete).passed).toBe(false);
  });

  it('keeps observable outer fields and data presence usable when the data body was truncated', () => {
    for (const expectation of [
      { path: 'data', exists: true }, { path: 'ok', equals: true },
      { path: 'truncated', equals: true }, { path: 'error', exists: false },
    ]) {
      expect(checkWorkflowExpectation(expectation, large)).toEqual({ passed: true });
    }
    expect(checkWorkflowExpectation({ path: 'data', exists: false }, large).passed).toBe(false);
    expect(checkWorkflowExpectation(undefined, large)).toEqual({ passed: true });
    expect(checkWorkflowExpectation({ path: 'data.warnings' }, large)).toEqual({ passed: true });
  });

  it('still evaluates complete data exactly, including false, zero, null and actual absence', () => {
    const data = { passed: false, count: 0, preview: null, truncated: true };
    const complete = record(data, false);
    expect(complete.truncated).toBeUndefined();
    for (const [key, value] of Object.entries(data)) {
      expect(checkWorkflowExpectation({ path: 'data.' + key, exists: true, equals: value }, complete))
        .toEqual({ passed: true });
    }
    expect(checkWorkflowExpectation({ path: 'data', equals: data }, complete)).toEqual({ passed: true });
    expect(checkWorkflowExpectation({ path: 'data.warnings', exists: false }, complete)).toEqual({ passed: true });
    expect(checkWorkflowExpectation({ path: 'data.count', equals: 1 }, complete).passed).toBe(false);
    expect(checkWorkflowExpectation({ path: 'ok', equals: false }, complete)).toEqual({ passed: true });
  });
});
