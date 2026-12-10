import { lstatSync, realpathSync, writeFileSync } from 'node:fs';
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
  it.skipIf(mode === 'managed' && !supportsWorkspaceRootHandlePlatform())(
    `${mode}: file_patch preserves a literal SVG price label and only replaces the first matching text`,
    async () => {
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

      writeFileSync(join(root, path), drawing('Price tier'));
      const result = await call('file_patch', { path, oldText: 'Price tier', newText: 'Price tier: $$' });
      expect(result).toMatchObject({ ok: true, data: { patched: true } });
      expect.soft(result.diff?.split('\n')).toContain('+   <text id="lunch" y="20">Price tier: $$</text>');
      expect((await call('file_read', { path })).data).toMatchObject({ content: drawing('Price tier: $$') });
    },
  );
}
