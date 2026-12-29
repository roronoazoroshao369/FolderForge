import { readFileSync } from 'node:fs';
import ignore from 'ignore';
import { expect, it } from 'vitest';

it('also excludes nested local state from npm packages and Docker build contexts', () => {
  const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
  const docker = readFileSync(new URL('../../.dockerignore', import.meta.url), 'utf8').split(/\r?\n/);
  expect(pkg.files).toEqual(expect.arrayContaining(['!**/.folderforge/**', '!**/.env', '!**/.env.*']));
  expect(docker).toEqual(expect.arrayContaining(['**/.folderforge', '**/.env', '**/.env.*']));
});

it('keeps local credentials and temporary writes out of Git at any project depth', () => {
  const rules = ignore().add(readFileSync(new URL('../../.gitignore', import.meta.url), 'utf8'));
  for (const prefix of ['', 'nested/']) {
    for (const path of [
      '.env', '.env.local', '.folderforge/quickstart-auth.json',
      '.folderforge/quickstart-auth.json.123.tmp', '.folderforge/control-auth.json',
      '.folderforge/control-auth.json.abc.tmp', '.folderforge/openai-tunnel-config.json',
      '.folderforge/fleet.json', '.folderforge/fleet/example/config.yaml',
    ]) {
      expect(rules.ignores(prefix + path), prefix + path).toBe(true);
    }
    expect(rules.ignores(prefix + '.env.example')).toBe(false);
  }
});
