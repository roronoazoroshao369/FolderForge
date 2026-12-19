// Offline traceability, not an execution or acceptance gate.
import { readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export function checkRoadmapCoverage({ ledger, matrix, hasFile }) {
  const errors = [];
  const section = ledger.match(/^## Target matrix and dependencies[^\n]*\n([\s\S]*?)(?=^## |(?![\s\S]))/m)?.[1] ?? '';
  const expected = [...section.matchAll(/^\|\s*(UA-\d{3})\s*\/\s*M\d+[^|]*\|/gm)].map(x => x[1]);
  if (!expected.length) errors.push('No UA targets found in the ledger target matrix');
  if (new Set(expected).size !== expected.length) errors.push('Duplicate UA target in the ledger');
  const entries = matrix?.entries;
  if (matrix?.schemaVersion !== 1 || !Array.isArray(entries)) return [...errors, 'Unsupported coverage schema'];
  const allowed = new Set(['baseline', 'partial', 'external', 'platform', 'design', 'operator']);
  const seen = new Set();
  for (const item of entries) {
    const id = item?.id;
    if (!expected.includes(id)) errors.push('Unknown UA target: ' + id);
    if (seen.has(id)) errors.push('Duplicate coverage row: ' + id);
    seen.add(id);
    if (!allowed.has(item?.focus) || typeof item?.capability !== 'string' || !item.capability.trim() || typeof item?.limit !== 'string' || !item.limit.trim()) errors.push(id + ': missing scope or limit');
    for (const key of ['source', 'test']) {
      const path = item?.[key];
      if (typeof path !== 'string' || !/^(?:[\w.-]+\/)+[\w.-]+$/.test(path) || path.split('/').some(part => part === '.' || part === '..') || (key === 'test' && !path.startsWith('tests/'))) {
        errors.push(id + ': invalid ' + key + ' path');
      } else if (!hasFile(path)) errors.push(id + ': missing ' + key + ' file: ' + path);
    }
  }
  for (const id of expected) if (!seen.has(id)) errors.push('Missing coverage row: ' + id);
  return errors;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const root = dirname(dirname(fileURLToPath(import.meta.url)));
  const ledger = readFileSync(join(root, 'tasks/universal-agent-todo.md'), 'utf8');
  const matrix = JSON.parse(readFileSync(join(root, 'docs/strategy/universal-agent-offline-coverage.json'), 'utf8'));
  const errors = checkRoadmapCoverage({ ledger, matrix, hasFile: p => statSync(join(root, p), { throwIfNoEntry: false })?.isFile() === true });
  if (errors.length) { console.error(errors.join('\n')); process.exitCode = 1; }
  else console.log('Traceability OK: ' + matrix.entries.length + ' roadmap targets. Product tests and acceptance were not run.');
}
