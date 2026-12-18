import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { checkRoadmapCoverage } from '../../scripts/check-roadmap-coverage.mjs';

const ledger = '## Target matrix and dependencies\n| UA-001 / M0 | Sample |\n## Later notes\n| UA-999 / M9 | Not a target |\n';
const row = { id: 'UA-001', focus: 'baseline', capability: 'Sample', limit: 'Fixture only', source: 'src/example.ts', test: 'tests/unit/example.test.ts' };
function check(entries = [row], text = ledger, hasFile = (_path: string) => true) {
  return checkRoadmapCoverage({ ledger: text, matrix: { schemaVersion: 1, entries }, hasFile });
}

describe('offline roadmap traceability', () => {
  it('checks every repository row and both source anchors offline', () => {
    const cmd = fileURLToPath(new URL('../../scripts/check-roadmap-coverage.mjs', import.meta.url));
    expect(execFileSync(process.execPath, [cmd], { encoding: 'utf8' })).toContain('Product tests and acceptance were not run.');
  });
  it('reads the target matrix but not later historical tables', () => { expect(check()).toEqual([]); });
  it('rejects missing, duplicate and unknown targets', () => {
    expect(check([])).toContain('Missing coverage row: UA-001');
    expect(check([row, row])).toContain('Duplicate coverage row: UA-001');
    expect(check([{ ...row, id: 'UA-999' }])).toContain('Unknown UA target: UA-999');
  });
  it('does not let a missing ledger section silently pass', () => {
    expect(check([], '## Unrelated')).toContain('No UA targets found in the ledger target matrix');
  });
  it('rejects missing source/test files and traversal in the map', () => {
    expect(check([row], ledger, () => false)).toHaveLength(2);
    expect(check([{ ...row, source: '../other/a.ts' }])).toContain('UA-001: invalid source path');
  });
});
