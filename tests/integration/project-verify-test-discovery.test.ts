import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defaultConfig } from '../../src/runtime/config.js';
import { Container } from '../../src/runtime/container.js';
import { buildRegistry } from '../../src/tools/index.js';
import type { VerificationCheckResult } from '../../src/verification/verification-manager.js';

describe('project_verify test discovery evidence', () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'ff-verify-discovery-'));
    cpSync('tests/fixtures/sample-ts-project', root, { recursive: true });
    vi.stubEnv('npm_config_loglevel', 'error');
    vi.stubEnv('npm_config_color', 'false');
    vi.stubEnv('FORCE_COLOR', undefined);
    vi.stubEnv('npm_config_offline', 'true');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  function registry(mode: 'dev' | 'readonly') {
    const config = defaultConfig(root);
    config.policy.defaultMode = mode;
    return buildRegistry(new Container(config));
  }

  // Specify the reporter only in the disposable copy: Node defaults vary.
  const tap = 'node --test --test-reporter=tap';

  async function run(script = tap) {
    const path = join(root, 'package.json');
    const pkg = JSON.parse(readFileSync(path, 'utf8'));
    pkg.scripts.test = script;
    writeFileSync(path, JSON.stringify(pkg));
    const response = await registry('dev').call('project_verify', { checks: ['test'] });
    const data = response.data as { id: string; overall: string; results: VerificationCheckResult[] };
    expect(data.results).toHaveLength(1);
    return { response, data, check: data.results[0]! };
  }

  it('persists the zero-test advisory without changing command success', async () => {
    const { response, data, check } = await run();
    expect(response.ok).toBe(true);
    expect(data.overall).toBe('passed');
    expect(check.stdout).toContain('# tests 0');
    expect(check).toMatchObject({
      check: 'test', command: 'npm run test', status: 'passed', passed: true, exitCode: 0,
      reason: expect.stringContaining('Node TAP reported 0 tests'),
    });
    const replay = await registry('readonly').call('project_verify', { action: 'status', id: data.id });
    expect(replay.ok).toBe(true);
    expect(replay.data).toEqual(data);
  });

  it('preserves real failing and passing test outcomes', async () => {
    writeFileSync(join(root, 'difference.test.mjs'), [
      "import { test } from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { subtract } from './difference.mjs';",
      "test('signed difference', () => assert.equal(subtract(7, 10), -3));",
    ].join('\n'));
    const source = join(root, 'difference.mjs');
    writeFileSync(source, 'export const subtract = (a, b) => a + b;');
    const failure = await run();
    expect(failure.response.ok).toBe(false);
    expect(failure.data.overall).toBe('failed');
    expect(failure.check).toMatchObject({ status: 'failed', passed: false, exitCode: 1 });
    expect(failure.check.stdout).toContain('# fail 1');
    expect(failure.check.reason).toBeUndefined();
    writeFileSync(source, 'export const subtract = (a, b) => a - b;');
    const success = await run();
    expect(success.data.overall).toBe('passed');
    expect(success.check.stdout).toContain('# pass 1');
    expect(success.check.reason).toBeUndefined();
  }, 30_000);

  it('does not interpret lookalike output from a different npm script', async () => {
    writeFileSync(join(root, 'other.mjs'), [
      "import { execFileSync } from 'node:child_process';",
      "execFileSync(process.execPath, ['--test', '--test-reporter=tap'], { stdio: 'inherit' });",
    ].join('\n'));
    const { check } = await run('node other.mjs');
    expect(check.status).toBe('passed');
    expect(check.stdout).toContain('# tests 0');
    expect(check.reason).toBeUndefined();
  });

  it('does not treat a real empty suite as the zero-plan report', async () => {
    writeFileSync(join(root, 'empty.test.mjs'), "import { describe } from 'node:test'; describe('empty', () => {});");
    const { check } = await run();
    expect(check.status).toBe('passed');
    expect(check.stdout).toContain('# suites 1');
    expect(check.reason).toBeUndefined();
  });
});
