import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { loadConfig } from '../../src/runtime/config.js';
import { Container } from '../../src/runtime/container.js';
import { buildRegistry } from '../../src/tools/index.js';
import { isolatedFixture } from './fixtures.js';

it.each([{ label: 'LF', eol: '\n' }, { label: 'CRLF', eol: '\r\n' }])(
  'lists commented project settings headers in file order without changing the raw text ($label)',
  async ({ eol }) => {
    const projectRoot = isolatedFixture();
    const raw = [
      '; [not_a_section]',
      'config_version=5',
      '[application]',
      'config/description="A game with spoken directions:',
      '[chapter] ; part of the description',
      'Press start."',
      'config/feature_rows=[',
      '[1, 2],',
      '[3, 4] ; a row, not a section',
      ']',
      '[display] ; window setup',
      'window/size/viewport_width=640',
      '[rendering]; renderer settings',
      'renderer/rendering_method="gl_compatibility"',
      '',
    ].join(eol);
    writeFileSync(join(projectRoot, 'project.godot'), raw);
    const config = loadConfig({ projectRoot });
    config.adapters = {
      ...config.adapters,
      godot: { enabled: true, godotPath: 'godot', editorPort: 6550, runtimePort: 9090 },
    };
    const registry = buildRegistry(new Container(config));
    const result = await registry.call('game_read_project_settings', {});
    expect(result.ok).toBe(true);
    expect(result.data).toMatchObject({ raw, sections: ['application', 'display', 'rendering'] });
  },
);
