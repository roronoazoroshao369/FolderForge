import { describe, expect, it } from 'vitest';
import type { ToolPrincipal } from '../../src/core/types.js';
import { loadConfig } from '../../src/runtime/config.js';
import { Container } from '../../src/runtime/container.js';
import { buildRegistry, resolveActiveTools } from '../../src/tools/index.js';
import { frozenTool } from '../../src/tools/schema-lock.js';
import { isolatedFixture } from '../integration/fixtures.js';

const name = 'creative_generate_svg';
const registry = buildRegistry(new Container(loadConfig({ projectRoot: isolatedFixture() })));
const rect = { kind: 'rect', x: 0, y: 2, width: 12, height: 6, fill: '#A1B2c3' };
const circle = { kind: 'circle', cx: 6, cy: 4, r: 4, fill: '#aa00FF' };
const scene = { width: 12, height: 8, shapes: [rect, circle] };
const expected = [
  '<svg xmlns="http://www.w3.org/2000/svg" width="12" height="8" viewBox="0 0 12 8">',
  '  <rect x="0" y="2" width="12" height="6" fill="#a1b2c3"/>',
  '  <circle cx="6" cy="4" r="4" fill="#aa00ff"/>',
  '</svg>',
  '',
].join('\n');

describe('creative_generate_svg (source only)', () => {
  it('registers one low-risk closed-world source tool in the full preset only', () => {
    expect(registry.get(name)).toMatchObject({
      name, group: 'creative', audience: 'agent', risk: 'LOW', mutates: false,
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
      inputSchema: { type: 'object', additionalProperties: false },
      outputSchema: { type: 'object', required: ['svg', 'width', 'height', 'shapeCount'] },
    });
    expect(frozenTool(name)).toEqual({ name, mutates: false, risk: 'LOW' });
    expect(resolveActiveTools(registry, { enabledGroups: ['creative'] })).toContain(name);
    expect(resolveActiveTools(registry, { preset: 'full' })).toContain(name);
    for (const preset of ['vibe', 'vibe-lite', 'readonly', 'godot', 'adaptive']) {
      expect(resolveActiveTools(registry, { preset })).not.toContain(name);
    }
  });

  it('returns exact editable SVG text and matching metadata, not an artifact or preview', async () => {
    const result = { ok: true, data: { svg: expected, width: 12, height: 8, shapeCount: 2 } };
    expect(await registry.callAgent(name, scene)).toEqual(result);
    const reorderedRect = { fill: '#a1b2c3', height: 6, width: 12, y: 2, x: 0, kind: 'rect' };
    expect(await registry.callAgent(name, { shapes: [reorderedRect, circle], height: 8, width: 12 })).toEqual(result);
    const reversed = await registry.callAgent(name, { ...scene, shapes: [circle, rect] });
    expect(reversed.data).toMatchObject({ svg: expected.split('\n').map((line, i, lines) =>
      i === 1 ? lines[2] : i === 2 ? lines[1] : line).join('\n') });
  });

  it('supports the resource boundaries with bounded ASCII output', async () => {
    const shapes = Array.from({ length: 32 }, () => ({
      ...rect, x: 2048, y: 2048, width: 2048, height: 2048,
    }));
    const result = await registry.callAgent(name, { width: 4096, height: 4096, shapes });
    expect(result.data).toMatchObject({ width: 4096, height: 4096, shapeCount: 32 });
    const svg = (result.data as { svg: string }).svg;
    expect([...svg.matchAll(/<rect /g)]).toHaveLength(32);
    expect(Buffer.byteLength(svg)).toBeLessThanOrEqual(4096);
    expect(Buffer.byteLength(svg)).toBe(svg.length); // Canonical output is ASCII.
  });

  it.each([
    ['noninteger width', { ...scene, width: 1.5 }],
    ['invalid height', { ...scene, height: 0 }],
    ['overlarge canvas', { ...scene, width: 4097 }],
    ['numeric string', { ...scene, height: '8' }],
    ['nonfinite coordinate', { ...scene, shapes: [{ ...circle, cx: Infinity }] }],
    ['missing shapes', { width: 12, height: 8 }],
    ['empty shapes', { ...scene, shapes: [] }],
    ['33 shapes', { ...scene, shapes: Array.from({ length: 33 }, () => rect) }],
    ['null shape', { ...scene, shapes: [null] }],
    ['unknown kind', { ...scene, shapes: [{ ...rect, kind: 'path' }] }],
    ['missing required field', { ...scene, shapes: [{ kind: 'circle', cx: 6, cy: 4, fill: '#000000' }] }],
    ['mixed shape fields', { ...scene, shapes: [{ ...circle, x: 0 }] }],
    ['unknown root field', { ...scene, path: 'unused.svg' }],
    ['extra shape field', { ...scene, shapes: [{ ...rect, style: 'unused' }] }],
    ['short hex', { ...scene, shapes: [{ ...circle, fill: '#fff' }] }],
    ['trailing newline', { ...scene, shapes: [{ ...circle, fill: '#112233\n' }] }],
    ['non-ASCII color', { ...scene, shapes: [{ ...circle, fill: '#ａabbcc' }] }],
    ['markup string', { ...scene, shapes: [{ ...rect, fill: '<example/>' }] }],
    ['negative coordinate', { ...scene, shapes: [{ ...rect, x: -1 }] }],
    ['zero radius', { ...scene, shapes: [{ ...circle, r: 0 }] }],
    ['rectangle clipped at right', { ...scene, shapes: [{ ...rect, x: 1 }] }],
    ['circle clipped at top', { ...scene, shapes: [{ ...circle, cy: 3 }] }],
    ['circle clipped at bottom', { ...scene, shapes: [{ ...circle, cy: 5 }] }],
  ] as const)('rejects %s without emitting any partial source', async (_reason, input) => {
    const result = await registry.callAgent(name, input);
    expect(result).toEqual({ ok: false, error: expect.stringMatching(/^Invalid SVG scene:/) });
  });

  it.each(['direct', 'gateway'] as const)('keeps the ordinary read-scope boundary on %s calls', async route => {
    const toolName = route === 'direct' ? name : 'call_runtime_tool';
    const args = route === 'direct' ? scene : { name, arguments: scene };
    const principal: ToolPrincipal = {
      id: 'oauth:svg-fixture', role: 'agent', authMode: 'oauth',
      readScope: 'folderforge:read', writeScope: 'folderforge:write',
    };
    expect(registry.classifyCall(toolName, args)).toMatchObject({ name, group: 'creative', risk: 'LOW', mutates: false });
    const denied = await registry.callAgent(toolName, args, { principal: { ...principal, scopes: ['folderforge:write'] } });
    expect(denied).toMatchObject({ ok: false, error: expect.stringContaining('folderforge:read') });
    const allowed = await registry.callAgent(toolName, args, { principal: { ...principal, scopes: ['folderforge:read'] } });
    expect(allowed).toEqual({ ok: true, data: { svg: expected, width: 12, height: 8, shapeCount: 2 } });
  });
});
