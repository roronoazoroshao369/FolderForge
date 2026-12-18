import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';

// Inspect the tracked launch contract as data; never execute the image or the workflow.
const dockerfile = 'tests/fixtures/ua021-managed-runtime.Dockerfile';
const read = (path: string) => readFileSync(new URL('../../' + path, import.meta.url), 'utf8')
  .replace(/\r\n/g, '\n'); // A Windows checkout can expand the tracked LF bytes.
const image = read(dockerfile);
const workflow = parseYaml(read('.github/workflows/dot-ua021-native-validation.yml')) as {
  jobs: { 'managed-sdk': { steps: { run?: string }[] } };
};
const launcher = workflow.jobs['managed-sdk'].steps.find(step => step.run?.includes('df=' + dockerfile))?.run ?? '';

describe('UA-021 managed image launch contract', () => {
  it('checks the Dockerfile digest before submitting the image build', () => {
    const pin = launcher.match(/'([a-f0-9]{64})'\s+"\$work\/Dockerfile"\s*\|\s*sha256sum --check --status \|\| exit 75/);
    expect(pin?.[1]).toBe(createHash('sha256').update(image).digest('hex'));
    expect(launcher.indexOf('docker build ')).toBeGreaterThan(pin!.index!);
  });

  it('keeps snapshot update failure distinct from later index verification and native acceptance', () => {
    const update = image.match(/^\s*apt_snapshot --error-on=any update \|\| exit (\d+)\s*$/m);
    expect(update?.[1]).toBe('105');
    expect(image.indexOf('sha256sum -c -')).toBeGreaterThan(update!.index!);
    const labels = launcher.split('\n').filter(line => /^\s*105\)/.test(line)).map(line => line.trim());
    expect(labels).toEqual(["105) printf '%s\\n' 'Image signed APT snapshot update failed; no native acceptance evidence.' ;;"]);
  });
});
