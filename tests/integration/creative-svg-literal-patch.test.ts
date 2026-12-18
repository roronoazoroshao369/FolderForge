import { lstatSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { agentPrincipalFromCredential, withExecutionContext } from '../../src/core/principal.js';
import { defaultConfig } from '../../src/runtime/config.js';
import { Container } from '../../src/runtime/container.js';
import { buildRegistry } from '../../src/tools/index.js';
import { supportsWorkspaceRootHandlePlatform } from '../../src/workspace/workspace-root-handle.js';
import { isolatedFixture } from './fixtures.js';

const path = 'menu.svg';
const drawing = (primary: string) => [
  '<svg xmlns="http://www.w3.org/2000/svg" width="200" height="60">',
  `  <text id="lunch" y="20">${primary}</text>`,
  '  <text id="dinner" y="45">Price tier</text>',
  '</svg>',
].join('\n');

for (const mode of ['ordinary', 'managed'] as const) {
  const test = it.skipIf(mode === 'managed' && !supportsWorkspaceRootHandlePlatform());
  const fixture = () => {
    const root = realpathSync.native(isolatedFixture());
    const config = defaultConfig(root);
    config.policy.defaultMode = 'dev';
    const registry = buildRegistry(new Container(config));
    const stat = lstatSync(root, { bigint: true });
    const control = {
      principal: withExecutionContext(agentPrincipalFromCredential('fixture'), root, 'menu'),
      workspaceAttachment: async () => ({
        canonicalRoot: root, workspaceFingerprint: `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`,
      }),
    };
    const call = (name: string, args: Record<string, unknown>) => mode === 'managed'
      ? registry.callAgent(name, args, control) : registry.call(name, args);
    return { root, call };
  };

  test(
    `${mode}: file_patch preserves a literal SVG price label and only replaces the first matching text`,
    async () => {
      const { root, call } = fixture();
      writeFileSync(join(root, path), drawing('Price tier'));
      const result = await call('file_patch', { path, oldText: 'Price tier', newText: 'Price tier: $$' });
      expect(result).toMatchObject({ ok: true, data: { patched: true } });
      expect.soft(result.diff?.split('\n')).toContain('+   <text id="lunch" y="20">Price tier: $$</text>');
      expect((await call('file_read', { path })).data).toMatchObject({ content: drawing('Price tier: $$') });
    },
  );

  const latin1 = Buffer.from('<?xml version="1.0" encoding="ISO-8859-1"?>\n' + drawing('Café'), 'latin1');
  for (const tool of ['file_edit_block', 'file_patch']) {
    for (const declaration of [
      '<?xml version="1.0" encoding="ISO-8859-1"?>',
      "<?xml version='1.0'\r\n encoding = 'US-ASCII' standalone='yes'?>",
    ]) {
      test(`${mode}: ${tool} refuses UTF-8 label bytes under ${declaration}`, async () => {
        const { root, call } = fixture();
        const file = join(root, path);
        const source = declaration + '\n' + drawing('Cafe');
        writeFileSync(file, source);
        const result = await call(tool, { path, oldText: 'Cafe', newText: 'Café' });
        expect.soft(readFileSync(file)).toEqual(Buffer.from(source));
        expect(result).toMatchObject({ ok: false, error: expect.stringMatching(/UTF-8/) });
        expect(result.diff).toBeUndefined();
      });
    }

    test(`${mode}: ${tool} checks the final declaration, including on .SVG with BOM`, async () => {
      const { root, call } = fixture();
      const name = 'MENU.SVG';
      const file = join(root, name);
      const initial = '\uFEFF<?xml version="1.0" encoding="UTF-8"?>\n' + drawing('Café');
      writeFileSync(file, initial);
      const rejected = await call(tool, { path: name, oldText: 'UTF-8', newText: 'ISO-8859-1' });
      expect(rejected).toMatchObject({ ok: false, error: expect.stringMatching(/UTF-8/) });
      expect(rejected.diff).toBeUndefined();
      expect(readFileSync(file)).toEqual(Buffer.from(initial));

      const legacy = '<?xml version="1.0" encoding="ISO-8859-1"?>\n' + drawing('Cafe');
      writeFileSync(file, legacy);
      expect((await call(tool, { path: name, oldText: legacy, newText: initial })).ok).toBe(true);
      expect(readFileSync(file)).toEqual(Buffer.from(initial));
    });

    test(`${mode}: ${tool} keeps compatible declared SVG edits exact`, async () => {
      const { root, call } = fixture();
      const file = join(root, path);
      for (const [declaration, label] of [
        ['<?xml version="1.0" encoding="ISO-8859-1"?>', 'Lunch'],
        ['<?xml-stylesheet type="text/css" encoding="ISO-8859-1"?>', 'Café'],
        ['<?xml version="1.0" encoding="UTF8"?>', 'Café'],
        ['\uFEFF<?xml version="1.0" encoding="uTf-8"?>', 'Café 🎨'],
        ["<?xml version='1.0'?>\n<!-- encoding='ISO-8859-1' -->", 'Café'],
      ] as const) {
        const source = declaration + '\n' + drawing('Cafe');
        writeFileSync(file, source);
        expect((await call(tool, { path, oldText: 'Cafe', newText: label })).ok).toBe(true);
        expect(readFileSync(file)).toEqual(Buffer.from(source.replace('Cafe', label)));
      }
    });

    test(`${mode}: ${tool} refuses a lossy SVG label edit before rewriting unrelated bytes`, async () => {
      const { root, call } = fixture();
      const file = join(root, path);
      writeFileSync(file, latin1);
      const result = await call(tool, { path, oldText: 'Price tier', newText: 'Dinner' });
      expect.soft(readFileSync(file)).toEqual(latin1);
      expect(result).toMatchObject({ ok: false, error: expect.stringMatching(/UTF-8/) });
      expect(result.diff).toBeUndefined();
    });

    test(`${mode}: ${tool} preserves a UTF-8 BOM, emoji, literal replacement character and CRLF`, async () => {
      const { root, call } = fixture();
      const file = join(root, path);
      const source = '\uFEFF' + drawing('Café 🎨 \uFFFD').replaceAll('\n', '\r\n');
      writeFileSync(file, source);
      const result = await call(tool, { path, oldText: 'Price tier', newText: 'Dinner' });
      expect(result.ok).toBe(true);
      expect(readFileSync(file)).toEqual(Buffer.from(source.replace('Price tier', 'Dinner')));
    });
  }

  test(`${mode}: an explicit full SVG replacement still accepts a non-UTF-8 original`, async () => {
    const { root, call } = fixture();
    const file = join(root, path);
    const content = drawing('Fresh label');
    for (const tool of ['file_write', 'file_patch']) {
      writeFileSync(file, latin1);
      const result = await call(tool, tool === 'file_write' ? { path, content } : { path, newText: content });
      expect(result.ok).toBe(true);
      expect(readFileSync(file)).toEqual(Buffer.from(content));
    }
  });
}
