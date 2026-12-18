import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, truncateSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

type Step = { 'continue-on-error'?: boolean; id?: string; uses?: string; with?: Record<string, unknown>; run?: string; env?: Record<string, string>; if?: string };
type Job = { name: string; if: string; 'runs-on': string[]; steps: Step[] };
type Workflow = { on: { workflow_dispatch: { inputs: Record<string, unknown> }; push?: unknown }; jobs: Record<string, Job>; permissions: Record<string, string> };
const files = ['ci', 'owner-consent-visual', 'vscode-remote-ssh'];
const workflows = files.map(name => parse(readFileSync('.github/workflows/' + name + '.yml', 'utf8')) as Workflow);
const linux = ['self-hosted', 'linux', 'x64', 'org-ci-linux'];
const sha = 'a'.repeat(40);

describe('trusted manual workflow routing', () => {
  it.each(files)('requires exact candidate and no hosted compute/cache/artifact in %s', name => {
    const workflow = workflows[files.indexOf(name)];
    expect(Object.keys(workflow.on).sort()).toEqual(name === 'ci' ? ['push', 'workflow_dispatch'] : ['workflow_dispatch']);
    expect(workflow.on.workflow_dispatch.inputs.reviewed_sha).toMatchObject({ required: true, type: 'string' });
    expect(workflow.permissions).toEqual({ contents: 'read' });
    for (const job of Object.values(workflow.jobs)) {
      expect(job['runs-on']).toEqual(name === 'ci' ? linux : [...linux, 'folderforge-disposable']);
      expect(job.if).toBe("github.repository == 'roronoazoroshao/FolderForge' && github.event.repository.private == true");
      const [guard, checkout] = job.steps;
      expect(guard.env).toMatchObject({
        EXPECTED: '${{ inputs.reviewed_sha }}', REVIEWED: '${{ vars.FF_CI_REVIEWED_SHA }}',
        WORKFLOW_SHA: '${{ github.workflow_sha }}', EXECUTOR: '${{ runner.environment }}',
      });
      expect(checkout.uses).toMatch(/^actions\/checkout@[a-f0-9]{40}$/);
      expect(checkout.with).toEqual({ ref: '${{ github.sha }}', 'persist-credentials': false });
      for (const step of job.steps) {
        if (step.uses) expect(step.uses).toMatch(/^actions\/(checkout|setup-node)@[a-f0-9]{40}$/);
        if (step.uses?.startsWith('actions/setup-node')) {
          expect(step.with?.['package-manager-cache']).toBe(false);
          expect(step.with?.cache).toBeUndefined();
        }
        expect(step.run ?? '').not.toMatch(/--with-deps|sudo|FF_VISUAL_UPDATE=1/);
        expect(step['continue-on-error']).toBeUndefined();
      }
    }
  });

  it('preflights Node 22 before setup and binds all seven captures without changing their producer gates', () => {
    const steps = workflows[0].jobs.compatibility.steps;
    const check = steps[2];
    expect(check.id).toBe('evidence_preflight');
    expect(check.if).toBe("matrix.os == 'ubuntu-latest' && matrix.node == 22");
    expect(check.env?.FF_CI_EVIDENCE_DIR).toBe('${{ vars.FF_CI_EVIDENCE_DIR }}');
    expect(check.run).toContain('test "$(git rev-parse HEAD)" = "$GITHUB_SHA"');
    expect(check.run).toContain('python3 -I .github/scripts/ci-evidence.py --preflight >> "$GITHUB_OUTPUT"');
    const receipts = steps.filter(s => s.env?.PRODUCER_RAN !== undefined);
    expect(receipts).toHaveLength(7);
    for (const receipt of receipts) {
      expect(receipt.if).toMatch(/^always\(\) && /);
      expect(receipt.env?.FF_CI_EVIDENCE_PIN).toBe('${{ steps.evidence_preflight.outputs.spool_sha256 }}');
      expect(receipt.run).toContain('test "$PRODUCER_RAN" = true');
    }
  });

  it('only attempts Linux retention after successful storage preflight, including when a producer fails', () => {
    const steps = workflows[0].jobs.compatibility.steps;
    const receipts = steps.filter(s => s.env?.PRODUCER_RAN !== undefined);
    expect(receipts).toHaveLength(7);
    for (const receipt of receipts) {
      for (const outcome of ['success', 'failure', 'skipped', 'cancelled', '']) {
        const guard = runInNewContext(receipt.if!, {
          matrix: { os: 'ubuntu-latest', node: 22 }, always: () => true,
          steps: { evidence_preflight: { outcome } },
        }, { timeout: 100 });
        expect(guard).toBe(outcome === 'success');
      }
      expect(receipt.env?.PRODUCER_RAN).toContain(".outcome == 'failure'");
    }
  });

  it('keeps every explicit scope and every evidence producer', () => {
    const [ci, owner, vscode] = workflows;
    expect(ci.on.push).toEqual({ branches: ['main'] });
    expect(Object.keys(owner.jobs)).toEqual(['one-click-visual']);
    expect(owner.jobs['one-click-visual'].name).toBe('Real Chromium Fleet consent UI');
    expect(Object.keys(vscode.jobs)).toEqual(['vscode-ui']);
    expect(vscode.jobs['vscode-ui'].name).toBe('Verified remote UI, security contract and installable VSIX');
    const commands = (job: Job) => job.steps.map(step => step.run ?? '').join('\n');
    expect(commands(owner.jobs['one-click-visual'])).toContain('rejects one-click host enrollment in Fleet Configure|requires confirmation before deleting (all Fleet instances|one Fleet)');
    const vs = commands(vscode.jobs['vscode-ui']);
    for (const required of ['ssh-browser-handoff.test.ts', 'ssh-local-bridge.test.ts', 'vscode-remote-ssh-bridge.test.ts',
      'vscode-remote-ssh-runtime.test.ts', 'ssh-dashboard-launcher.test.ts', 'vsce package --no-dependencies', 'VSIX_VERIFY_PASS'])
      expect(vs).toContain(required);
    const evidence = workflows.flatMap(w => Object.values(w.jobs).flatMap(j =>
      j.steps.filter(s => s.id !== 'evidence_preflight' && s.run?.includes('.github/scripts/ci-evidence.py'))));
    expect(evidence).toHaveLength(9);
    expect(evidence.map(s => s.run?.trim().split(' ').pop()).sort()).toEqual([
      'audit', 'child', 'governance', 'integrity', 'soak', 'third-party', 'visual', 'volume', 'vsix',
    ]);
    for (const step of evidence) {
      expect(step.env?.FF_CI_EVIDENCE_DIR).toBe('${{ vars.FF_CI_EVIDENCE_DIR }}');
      expect(step.run).toContain('test "$PRODUCER_RAN" = true');
    }
  });
});

describe.skipIf(process.platform !== 'linux')('Linux preflight & bounded runner-private receipts', () => {
  const tmp = () => {
    const root = mkdtempSync(join(tmpdir(), 'ff-ci-receipts-'));
    const workspace = join(root, 'checkout');
    const output = join(root, 'receipts');
    const temp = join(root, 'runner');
    for (const dir of [workspace, output, temp]) mkdirSync(dir, { mode: 0o700 });
    const env = { PATH: '/usr/bin:/bin', GITHUB_SHA: sha, GITHUB_WORKSPACE: workspace, RUNNER_TEMP: temp,
      GITHUB_RUN_ID: '12345', GITHUB_RUN_ATTEMPT: '2', FF_CI_EVIDENCE_DIR: output };
    const record = (scope: string, extra = {}) => spawnSync('python3', ['-I', resolve('.github/scripts/ci-evidence.py'), scope],
      { env: { ...env, ...extra }, encoding: 'utf8', cwd: workspace });
    return { env, temp, output, workspace, record, cleanup: () => rmSync(root, { recursive: true, force: true }) };
  };

  it('blocks mismatched reviewed branches, tags and wrong runners before checkout; accepts main pushes only for core', () => {
    const t = tmp();
    try {
      for (const [index, workflow] of workflows.entries()) for (const job of Object.values(workflow.jobs)) {
        const run = (overrides = {}) => spawnSync('bash', ['-c', job.steps[0].run!], { env: {
          ...t.env, EXPECTED: sha, REVIEWED: sha, WORKFLOW_SHA: sha, EXECUTOR: 'self-hosted',
          GITHUB_REF: 'refs/heads/review', GITHUB_EVENT_NAME: 'workflow_dispatch', RUNNER_OS: 'Linux',
          RUNNER_ARCH: 'X64', ...overrides,
        } }).status;
        expect(run()).toBe(0);
        expect(run({ GITHUB_REF: 'refs/heads/main' })).toBe(0);
        expect(run({ GITHUB_REF: 'refs/heads/main', GITHUB_EVENT_NAME: 'push', PUSH_SHA: 'b'.repeat(40) })).not.toBe(0);
        for (const change of [{ REVIEWED: '' }, { EXPECTED: '' }, { REVIEWED: 'b'.repeat(40) }, { EXPECTED: 'b'.repeat(40) },
          { WORKFLOW_SHA: 'b'.repeat(40) }, { GITHUB_REF: 'refs/tags/tag' }, { EXECUTOR: 'github-hosted' },
          { GITHUB_EVENT_NAME: 'pull_request' }, { GITHUB_EVENT_NAME: 'push', PUSH_SHA: sha }])
          expect(run(change)).not.toBe(0);
        expect(run({ GITHUB_REF: 'refs/heads/main', GITHUB_EVENT_NAME: 'push', PUSH_SHA: sha })).toBe(index === 0 ? 0 : 1);
      }
    } finally { t.cleanup(); }
  });

  it('fails closed before producers on missing, conflicting, unsafe or stale storage without logging paths', () => {
    const t = tmp();
    try {
      const unset = { FF_CI_EVIDENCE_DIR: '' };
      const missing = join(t.temp, 'not-provisioned');
      const absent = t.record('--preflight', unset);
      expect(absent.status).not.toBe(0);
      expect(absent.stderr).toContain('FF_CI_EVIDENCE_DIR');
      expect(absent.stderr).toContain('FF_CI_RUNNER_EVIDENCE_DIR');
      for (const extra of [
        { FF_CI_EVIDENCE_DIR: '   ' },
        { FF_CI_RUNNER_EVIDENCE_DIR: missing },
        { ...unset, FF_CI_RUNNER_EVIDENCE_DIR: missing },
        { ...unset, FF_CI_RUNNER_EVIDENCE_DIR: t.workspace },
        { ...unset, FF_CI_RUNNER_EVIDENCE_DIR: t.temp },
      ]) {
        const invalid = t.record('--preflight', extra);
        expect(invalid.status).not.toBe(0);
        expect(invalid.stdout).toBe('');
        expect(invalid.stderr).not.toContain(t.temp);
      }
      expect(existsSync(missing)).toBe(false);
      expect(readdirSync(t.output)).toEqual([]);
      const stale = join(t.output, sha + '-1234-1-audit');
      mkdirSync(stale, { mode: 0o700 });
      utimesSync(stale, 1, 1);
      expect(t.record('--preflight').status).not.toBe(0);
      expect(readdirSync(t.output)).toEqual([sha + '-1234-1-audit']);
    } finally { t.cleanup(); }
  });

  it('uses only a pinned operator spool when Actions supplies an empty value; a changed service env cannot redirect receipts', () => {
    const t = tmp();
    try {
      const action = { GITHUB_ACTIONS: 'true' };
      const service = { ...action, FF_CI_EVIDENCE_DIR: '', FF_CI_RUNNER_EVIDENCE_DIR: t.output };
      const preflight = t.record('--preflight', service);
      expect(preflight.status).toBe(0);
      expect(preflight.stdout).toMatch(/^spool_sha256=[a-f0-9]{64}\n$/);
      expect(t.record('--preflight', action).stdout).toBe(preflight.stdout);
      expect(t.record('--preflight', { ...action, FF_CI_RUNNER_EVIDENCE_DIR: t.output }).stdout).toBe(preflight.stdout);
      expect(readdirSync(t.output)).toEqual([]);
      const pin = preflight.stdout.trim().split('=')[1];
      const redirect = join(t.output, '..', 'other-spool');
      mkdirSync(redirect, { mode: 0o700 });
      const dir = join(t.workspace, '.folderforge-ci');
      mkdirSync(dir);
      writeFileSync(join(dir, 'audit-durability.json'), 'private evidence');
      for (const extra of [
        action, service, { ...service, FF_CI_EVIDENCE_PIN: '' }, { ...service, FF_CI_EVIDENCE_PIN: '0'.repeat(64) },
        { ...service, FF_CI_EVIDENCE_PIN: pin, FF_CI_RUNNER_EVIDENCE_DIR: redirect },
        { ...service, FF_CI_EVIDENCE_PIN: pin, FF_CI_EVIDENCE_DIR: redirect },
      ]) expect(t.record('audit', extra).status).not.toBe(0);
      expect(readdirSync(redirect)).toEqual([]);
      expect(readdirSync(t.output)).toEqual([]);
      expect(t.record('audit', { ...service, FF_CI_EVIDENCE_PIN: pin }).status).toBe(0);
      expect(readFileSync(join(t.output, sha + '-12345-2-audit', 'audit-durability.json'), 'utf8')).toBe('private evidence');
      renameSync(t.output, t.output + '-original');
      mkdirSync(t.output, { mode: 0o700 });
      expect(t.record('audit', { ...service, FF_CI_EVIDENCE_PIN: pin }).status).not.toBe(0);
      expect(readdirSync(t.output)).toEqual([]);
      writeFileSync(join(t.temp, 'folderforge-remote-ssh-0.1.0.vsix'), 'fixture');
      expect(t.record('vsix', { ...service, FF_CI_EVIDENCE_PIN: pin }).status).not.toBe(0);
    } finally { t.cleanup(); }
  });

  it('retains the actual allowlist, never emits bodies, rejects replay, loose paths, oversize and stale data', () => {
    const t = tmp();
    try {
      const ciDir = join(t.workspace, '.folderforge-ci');
      mkdirSync(ciDir);
      const report = join(ciDir, 'audit-durability.json');
      const body = '{"marker":"private payload"}';
      writeFileSync(report, body);
      for (const extra of [{ FF_CI_EVIDENCE_DIR: '' }, { FF_CI_EVIDENCE_DIR: ciDir }, { GITHUB_SHA: 'x' }])
        expect(t.record('audit', extra).status).not.toBe(0);
      chmodSync(t.output, 0o755);
      expect(t.record('audit').status).not.toBe(0);
      chmodSync(t.output, 0o700);
      expect(t.record('unknown').status).not.toBe(0);
      expect(t.record('vsix').status).not.toBe(0);
      expect(readdirSync(t.output)).toEqual([]);
      const actual = t.record('audit');
      expect(actual.status).toBe(0);
      expect(actual.stdout).not.toContain('private payload');
      const retained = join(t.output, sha + '-12345-2-audit');
      expect(readFileSync(join(retained, 'audit-durability.json'), 'utf8')).toBe(body);
      expect(JSON.parse(readFileSync(join(retained, 'manifest.json'), 'utf8'))).toMatchObject({ sha, scope: 'audit' });
      expect(t.record('audit').status).not.toBe(0);
      symlinkSync(report, join(ciDir, 'evidence-integrity.json'));
      expect(t.record('integrity').status).not.toBe(0);
      const file = join(t.temp, 'folderforge-remote-ssh-0.1.0.vsix');
      writeFileSync(file, 'test');
      truncateSync(file, 16 * 1024 * 1024 + 1);
      expect(t.record('vsix').status).not.toBe(0);
      writeFileSync(file, 'test');
      utimesSync(retained, 1, 1);
      expect(t.record('vsix').status).not.toBe(0);
      expect(existsSync(join(t.output, sha + '-12345-2-vsix'))).toBe(false);
    } finally { t.cleanup(); }
  });

  it.each(['manual', 'actions', 'service'])('retains every report group and the verified VSIX without unrelated files (%s)', mode => {
    const t = tmp();
    try {
      const ciDir = join(t.workspace, '.folderforge-ci');
      mkdirSync(join(ciDir, 'runtime-soak-smoke'), { recursive: true });
      const groups = {
        audit: ['audit-durability.json'], integrity: ['evidence-integrity.json'],
        child: ['child-mcp-compatibility.json'], 'third-party': ['child-mcp-third-party.json'],
        soak: ['runtime-soak-smoke/evidence.jsonl', 'runtime-soak-smoke/summary.json'],
        volume: ['runtime-soak-volume.json'], governance: ['local-governance.json'],
        vsix: ['folderforge-remote-ssh-0.1.0.vsix'],
      };
      writeFileSync(join(ciDir, 'unrelated.json'), 'unrelated');
      const settings = mode === 'service' ? { FF_CI_EVIDENCE_DIR: '', FF_CI_RUNNER_EVIDENCE_DIR: t.output } : {};
      const pin = t.record('--preflight', settings).stdout.trim().split('=')[1];
      const bound = { ...settings, GITHUB_ACTIONS: 'true', FF_CI_EVIDENCE_PIN: pin };
      for (const [scope, paths] of Object.entries(groups)) {
        for (const file of paths) writeFileSync(join(scope === 'vsix' ? t.temp : ciDir, file), file);
        expect(t.record(scope, mode === 'manual' || scope === 'vsix' ? {} : bound).status).toBe(0);
        const dir = join(t.output, sha + '-12345-2-' + scope);
        expect(readdirSync(dir).sort()).toEqual(['manifest.json', ...paths.map(file => file.split('/').pop())].sort());
        for (const file of paths) expect(readFileSync(join(dir, file.split('/').pop()!), 'utf8')).toBe(file);
      }
    } finally { t.cleanup(); }
  });

  it('isolates visual paths by run and attempt and includes neither arbitrary PNGs nor logs', () => {
    const t = tmp();
    try {
      const dir = join(t.temp, 'folderforge-visual-12345-2');
      mkdirSync(dir);
      writeFileSync(join(dir, 'unrelated.png'), 'private');
      expect(t.record('visual').status).not.toBe(0);
      for (const kind of ['actual', 'diff']) writeFileSync(join(dir, 'ff-visual-audit.desktop.' + kind + '.png'), 'PNG fixture');
      expect(t.record('visual').status).toBe(0);
      const out = join(t.output, sha + '-12345-2-visual');
      expect(readdirSync(out).sort()).toEqual(['ff-visual-audit.desktop.actual.png', 'ff-visual-audit.desktop.diff.png', 'manifest.json']);
    } finally { t.cleanup(); }
  });
});
