import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { GodotCli } from '../../packages/adapter-godot/src/cli.js';

describe('Godot CLI version discovery', () => {
  // These executable fixtures exercise execa, not a live game or viewport.
  it.each([
    { stdout: '', stderr: '', code: 0 },
    { stdout: '--headless --version', stderr: '', code: 0 },
    { stdout: 'No Godot found. Install 4.7.2 first.', stderr: '', code: 0 },
    { stdout: '', stderr: 'Error: requires Godot 4.7.2 but no engine found', code: 1 },
    { stdout: '4.7.2.stable.official.ed1daf0bf', stderr: '', code: 0, version: '4.7.2.stable.official.ed1daf0bf' },
    { stdout: 'Godot Engine v4.4.stable.mono.official.4c311cbee - https://godotengine.org', stderr: '', code: 0,
      version: '4.4.stable.mono.official.4c311cbee' },
    { stdout: 'Loader 1.2 started\r\n4.5-rc1+linux.x86_64', stderr: '', code: 0, version: '4.5-rc1+linux.x86_64' },
    { stdout: '', stderr: '4.6.1.stable.custom_build', code: 0, version: '4.6.1.stable.custom_build' },
    { stdout: '', stderr: '4.3.stable.official.77dcf97d8', code: 1, version: '4.3.stable.official.77dcf97d8' },
    { stdout: '4.4', stderr: '', code: 1, version: '4.4' },
  ])('validates stdout=$stdout stderr=$stderr exit=$code', async ({ stdout, stderr, code, version }) => {
    const root = mkdtempSync(join(tmpdir(), 'ff-godot-probe-'));
    try {
      const script = join(root, 'probe.cjs');
      writeFileSync(script, [
        '#!/usr/bin/env node',
        "if (process.argv.slice(2).join(' ') !== '--headless --version') process.exit(2);",
        `process.stdout.write(${JSON.stringify(stdout)});`,
        `process.stderr.write(${JSON.stringify(stderr)});`,
        `process.exitCode = ${code};`,
      ].join('\n'), { mode: 0o700 });
      const godotPath = process.platform === 'win32' ? join(root, 'probe.cmd') : script;
      if (process.platform === 'win32') writeFileSync(godotPath, `@"${process.execPath}" "${script}" %*\r\n`);
      const result = await new GodotCli({ enabled: true, godotPath, editorPort: 6550, runtimePort: 9090 }).version();
      expect(result).toEqual({
        ok: true, data: { path: godotPath, available: !!version, ...(version ? { version } : {}) },
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
