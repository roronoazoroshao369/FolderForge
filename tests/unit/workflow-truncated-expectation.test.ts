import { describe, expect, it } from 'vitest';
import { checkWorkflowExpectation, resolveWorkflowValue, workflowEvidence, type WorkflowRun } from '../../src/workflows/workflow-manager.js';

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

describe('workflow preview byte bounds', () => {
  it.each(['📷', '"', 'a', '\\', '漢'])('fits the escaped preview and wrapper in 64 KB for %s', char => {
    const data = { log: char.repeat(70_000) };
    const evidence = record(data);
    const preview = evidence.data as { preview: string; originalBytes: number };
    expect(evidence.truncated).toBe(true);
    expect(preview.originalBytes).toBe(Buffer.byteLength(JSON.stringify(data)));
    expect(Buffer.byteLength(JSON.stringify(preview))).toBeLessThanOrEqual(64_000);
    expect(preview.preview.length).toBeGreaterThan(0);
    expect(JSON.stringify(data).startsWith(preview.preview)).toBe(true);
    expect(Buffer.from(preview.preview).toString('utf8')).toBe(preview.preview);
  });

  it('does not truncate exactly 64 KB of complete data', () => {
    const data = { log: 'z'.repeat(64_000 - JSON.stringify({ log: '' }).length) };
    expect(record(data)).toEqual({ ok: true, data });
  });
});

describe('truncated browser workflow identity', () => {
  const sha256 = 'a'.repeat(64);
  const id = 'art_' + sha256;
  const result = {
    ok: true, data: { log: 'x'.repeat(80_000), artifact: { id, sha256, label: 'not retained' } },
    content: [{ kind: 'image' as const, data: 'YQ==', mimeType: 'image/png' }],
  };

  it('does not promote unrelated, failed, missing-image or redacted captures', () => {
    for (const evidence of [
      workflowEvidence(result, text => text, 'browser_console'),
      workflowEvidence({ ...result, ok: false }, text => text, 'browser_screenshot'),
      workflowEvidence({ ...result, content: [] }, text => text, 'browser_screenshot'),
      workflowEvidence(result, text => text.replace(id, '[redacted]'), 'browser_screenshot'),
      workflowEvidence(result, text => text.slice(0, -1), 'browser_screenshot'),
      workflowEvidence({ ...result, data: { ...result.data, artifact: { id, sha256: 'b'.repeat(64) } } },
        text => text, 'browser_screenshot'),
    ]) {
      expect(evidence.truncated).toBe(true);
      expect(evidence.data).not.toHaveProperty('artifact');
    }
  });

  it('retains only the capture ID for a successful comparison, not a passing data assertion', () => {
    const capture = { ...result, data: { artifact: result.data.artifact, log: result.data.log } };
    const evidence = workflowEvidence(capture, text => text, 'browser_visual_compare');
    // Comparison responses put the artifact before the verbose child diagnostics.
    expect((evidence.data as { preview: string }).preview).toContain(id);
    const run = { steps: [
      { id: 'compare', tool: 'browser_visual_compare', evidence },
      { id: 'text', tool: 'file_read', evidence: large },
    ] } as WorkflowRun;
    expect(() => resolveWorkflowValue({ $step: 'compare', path: '.data..preview' }, run)).toThrow(/truncated/);
    expect(typeof resolveWorkflowValue({ $step: 'text', path: 'data.preview' }, run)).toBe('string');
    expect(evidence.data).toHaveProperty('artifact', { id });
    expect(checkWorkflowExpectation({ path: 'data.artifact.id', equals: id }, evidence).passed).toBe(false);
  });
});
