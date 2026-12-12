#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = realpathSync(dirname(dirname(fileURLToPath(import.meta.url))));
const [, , flag, destination] = process.argv;
if (flag !== '--output' || !destination?.trim() || destination.startsWith('--') || process.argv.length !== 4) {
  process.stderr.write('Usage: node scripts/mcp-dual-era-conformance.mjs --output <file>\n');
  process.exit(2);
}
const output = resolve(process.cwd(), destination);

// A source archive nested in someone else's checkout must never inherit its
// HEAD. A linked worktree is valid; compare canonical roots, not .git layouts.
function checkout() {
  const git = (...args) => execFileSync('git', ['--no-optional-locks', ...args], {
    cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 10_000,
  });
  try {
    const top = git('rev-parse', '--show-toplevel').replace(/\r?\n$/, '');
    if (relative(root, realpathSync(top)) !== '') return;
    const workingTreeDirty = git('status', '--porcelain', '-z', '--untracked-files=normal').length !== 0;
    const commit = git('rev-parse', '--verify', 'HEAD^{commit}').trim();
    if (/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(commit)) return { commit, workingTreeDirty };
  } catch {
    // Avoid exporting Git stderr, which may include private paths.
  }
}

const before = checkout();
if (!before) {
  process.stderr.write('G59 conformance requires its own Git checkout with a committed HEAD.\n');
  process.exit(1);
}

const lock = JSON.parse(readFileSync(resolve(root, 'package-lock.json'), 'utf8'));
const versions = {
  legacySdk: lock.packages['node_modules/@modelcontextprotocol/sdk'].version,
  modernServerSdk: lock.packages['node_modules/@modelcontextprotocol/server'].version,
  modernClientSdk: lock.packages['node_modules/@modelcontextprotocol/client'].version,
};
const cases = [
  { id: 'real-stdio-dual-client', test: 'tests/integration/mcp-dual-era-client.test.ts', transport: 'stdio', client: '@modelcontextprotocol/client + @modelcontextprotocol/sdk', clientVersion: `${versions.modernClientSdk} / ${versions.legacySdk}`, protocolVersion: '2026-07-28 + 2025-11-25', feature: 'real client discovery, tools/list, governed file_read' },
  { id: 'real-http-modern-client', test: 'tests/integration/mcp-modern-http.test.ts', transport: 'http', client: '@modelcontextprotocol/client', clientVersion: versions.modernClientSdk, protocolVersion: '2026-07-28', feature: 'header parity, real client tool list and read-only call, mutation fail-closed, legacy header fallback' },
  { id: 'modern-principal-boundary', test: 'tests/integration/mcp-modern-core.test.ts', transport: 'http', client: 'SDK v2 server fixture', clientVersion: versions.modernServerSdk, protocolVersion: '2026-07-28', feature: 'OAuth scope, resource catalog access, missing modern optional extensions' },
  { id: 'legacy-http-session', test: 'tests/integration/http-session-lifecycle.test.ts', transport: 'http', client: '@modelcontextprotocol/sdk', clientVersion: versions.legacySdk, protocolVersion: '2025-11-25 / supported negotiated revisions', feature: 'legacy session ownership, TTL, original transport' },
  { id: 'oauth-http-gate', test: 'tests/integration/oauth-http.test.ts', transport: 'http', client: 'HTTP fixture', clientVersion: 'test fixture', protocolVersion: 'legacy', feature: 'OAuth issuer, scope and gateway boundary regression' },
  { id: 'modern-header-negative', test: 'tests/unit/mcp-modern-http-headers.test.ts', transport: 'http', client: 'raw fixture', clientVersion: 'test fixture', protocolVersion: '2026-07-28', feature: 'malformed, duplicated, encoded and spoofed mirrored headers' },
];
// A zero exit alone is insufficient: Vitest also exits successfully for
// skip-only, todo and partially skipped files. Never export runner text.
function inspectReport(path, expected) {
  const unavailable = { status: 'UNAVAILABLE', summary: [] };
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat?.isFile() || stat.size > 3 * 1024 * 1024) return unavailable;
  let report;
  try {
    report = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return unavailable;
  }
  if (!Array.isArray(report?.testResults) || report.testResults.length !== 1) return unavailable;
  const file = report.testResults[0];
  const tests = file?.assertionResults;
  if (typeof file?.name !== 'string' || resolve(file.name) !== expected ||
      !Array.isArray(tests) || tests.length !== report.numTotalTests) return unavailable;
  if (report.success !== true || file.status !== 'passed' || report.numFailedTests !== 0 ||
      report.numFailedTestSuites !== 0 || report.numPendingTestSuites !== 0 ||
      !Number.isSafeInteger(report.numTotalTestSuites) || report.numTotalTestSuites < 1 ||
      report.numPassedTestSuites !== report.numTotalTestSuites) return unavailable;
  const passed = tests.filter(t => t?.status === 'passed').length;
  const skipped = tests.filter(t => t?.status === 'skipped').length;
  const todo = tests.filter(t => t?.status === 'todo').length;
  if (passed + skipped + todo !== tests.length || passed !== report.numPassedTests ||
      skipped !== report.numPendingTests || todo !== report.numTodoTests) return unavailable;
  const summary = ['Tests ' + passed + ' passed, ' + skipped + ' skipped, ' + todo + ' todo (' + tests.length + ')'];
  return { status: passed > 0 && passed === tests.length ? 'PASS' : 'SKIP', summary };
}

const checks = cases.map((entry) => {
  const scratch = mkdtempSync(resolve(tmpdir(), 'ff-g59-report-'));
  try {
    const path = resolve(scratch, 'report.json');
    const args = ['node_modules/vitest/vitest.mjs', 'run', entry.test, '--reporter=default', '--reporter=json'];
    const result = spawnSync(process.execPath, [...args, '--outputFile=' + path], {
      cwd: root,
      encoding: 'utf8',
      env: { ...process.env, NO_COLOR: '1' },
      timeout: 90000,
      maxBuffer: 3 * 1024 * 1024,
    });
    const logs = (result.stdout ?? '') + '\n' + (result.stderr ?? '');
    const outcome = !result.error && !result.signal && result.status === 0
      ? inspectReport(path, resolve(root, entry.test))
      : { status: result.error?.code === 'ETIMEDOUT' ? 'UNAVAILABLE' : 'FAIL', summary: [] };
    return {
      ...entry,
      status: outcome.status,
      evidence: {
        command: 'node ' + args.join(' ') + ' --outputFile=<private-temporary-report>',
        exitCode: result.status,
        durationSignal: result.signal ?? null,
        logSha256: createHash('sha256').update(logs).digest('hex'),
        summary: outcome.summary,
      },
    };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});
const deferred = [
  ['modern-mutating-tool-parity', 'NOT_RUN', 'Design deliberately blocks modern mutations pending separately approved durable idempotency'],
  ['modern-task-extension', 'NOT_RUN', 'io.modelcontextprotocol/tasks not advertised'],
  ['modern-MRTR-input-required', 'NOT_RUN', 'modern MRTR continuation not advertised'],
  ['modern-subscriptions', 'NOT_RUN', 'subscriptions/listen not advertised'],
  ['modern-outbound-child-client', 'NOT_RUN', 'child adapter remains legacy-only'],
  ['other-platform-client-validation', 'NOT_RUN', `Only local ${process.platform}/Node ${process.version} executed by this script`],
].map(([id, status, reason]) => ({ id, status, reason }));
const after = checkout();
if (!after || after.commit !== before.commit) {
  process.stderr.write('G59 checkout changed or became unavailable during the run; no receipt written.\n');
  process.exit(1);
}
const report = {
  format: 'folderforge.g59.conformance.v1',
  generatedAt: new Date().toISOString(),
  source: {
    commit: before.commit,
    // Endpoint observations, not continuous monitoring or runtime attestation.
    workingTreeDirty: before.workingTreeDirty || after.workingTreeDirty,
    os: process.platform,
    architecture: process.arch,
    node: process.version,
    ...versions,
  },
  checks,
  deferred,
  summary: {
    passed: checks.filter(x => x.status === 'PASS').length,
    failed: checks.filter(x => x.status === 'FAIL').length,
    skipped: checks.filter(x => x.status === 'SKIP').length,
    unavailable: checks.filter(x => x.status === 'UNAVAILABLE').length,
    notRun: deferred.length,
  },
  releaseVerdict: 'NOT_CERTIFIED — design/implementation branch, no exact-head multi-OS CI or production soak evidence',
};
mkdirSync(dirname(output), { recursive: true });
writeFileSync(output, JSON.stringify(report, null, 2) + '\n', { mode: 0o600 });
process.stdout.write(JSON.stringify({ output, summary: report.summary, versions }) + '\n');
if (report.summary.failed || report.summary.skipped || report.summary.unavailable) process.exitCode = 1;
