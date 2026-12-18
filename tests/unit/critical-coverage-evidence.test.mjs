import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { checkCriticalCoverage } from '../../scripts/check-critical-coverage.mjs';

// This gate is also runnable on a clean machine with node --test, before dependencies are installed.
const { test } = process.env.VITEST ? await import('vitest') : await import('node:test');
const root = process.cwd();
const criticalPath = resolve(root, 'src/policy/policy-engine.ts');
const emptyEntry = { statementMap: {}, s: {}, f: {}, b: {} };

test('a matching path alone is not evidence of executable coverage', () => {
  const report = checkCriticalCoverage({ [criticalPath]: emptyEntry }, root);
  assert.equal(report.ok, false);
  assert.ok(report.failures.some((message) => message.includes('No executable statements')));
});

test('a covered straight-line file does not require branches or functions', () => {
  const entry = {
    ...emptyEntry,
    statementMap: { 0: { start: { line: 1, column: 0 }, end: { line: 1, column: 9 } } },
    s: { 0: 1 },
  };
  const report = checkCriticalCoverage({ [criticalPath]: entry }, root);
  assert.equal(report.ok, true);
  assert.equal(report.aggregate.statements.total, 1);
});

test('an uncovered statement still fails the normal thresholds', () => {
  const entry = {
    ...emptyEntry,
    statementMap: { 0: { start: { line: 1, column: 0 }, end: { line: 1, column: 9 } } },
    s: { 0: 0 },
  };
  const report = checkCriticalCoverage({ [criticalPath]: entry }, root);
  assert.equal(report.ok, false);
  assert.ok(report.failures.some((message) => message.includes('critical aggregate statements')));
});
