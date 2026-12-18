import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ArtifactStore } from '../../src/artifacts/artifact-store.js';
import type { ToolContext } from '../../src/core/types.js';
import { artifactTools } from '../../src/tools/artifact-tools.js';

const get = artifactTools().find(tool => tool.name === 'artifact_get')!;

describe('artifact_get inline text revisions', () => {
  let root: string;
  let store: ArtifactStore;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'ff-text-revision-'));
    store = new ArtifactStore(root);
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  function retrieve(id: string, includeContent: boolean) {
    return get.handler({ id, includeContent }, {
      projectRoot: root, config: {} as ToolContext['config'], container: { artifacts: store },
    });
  }

  it.each([
    ['text/plain', Buffer.from('Café', 'latin1')],
    ['application/json', Buffer.concat([Buffer.from('{"color":"'), Buffer.from([0xe2, 0x82]), Buffer.from('"}')])],
  ] as const)('keeps metadata without sending lossy %s text', async (mimeType, bytes) => {
    const artifact = store.put(bytes, mimeType);
    expect(await retrieve(artifact.id, false)).toEqual({ ok: true, data: { artifact } });
    expect(await retrieve(artifact.id, true)).toEqual({ ok: true, data: { artifact, inline: false } });
    expect(store.read(artifact.id).data).toEqual(bytes);
  });

  it.each(['text/plain', 'application/json'])('preserves every UTF-8 byte of a %s revision', async mimeType => {
    const text = '\uFEFF{"palette":"Café 🎨 \uFFFD"}';
    const bytes = Buffer.from(text, 'utf8');
    const artifact = store.put(bytes, mimeType);
    const result = await retrieve(artifact.id, true);
    expect(result).toEqual({ ok: true, data: { artifact, inline: true }, content: [{ kind: 'text', text }] });
    const block = result.content?.[0];
    if (block?.kind !== 'text') throw new Error('Expected inline text');
    expect(Buffer.from(block.text, 'utf8')).toEqual(bytes);
  });

  it('leaves non-text binary artifacts metadata-only', async () => {
    const artifact = store.put(Buffer.from([0xff, 0xfe]), 'application/octet-stream');
    expect(await retrieve(artifact.id, true)).toEqual({ ok: true, data: { artifact, inline: false } });
  });
});
