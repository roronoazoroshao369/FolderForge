import { z } from 'zod';
import { defineTool } from './registry.js';

const MAX_SIDE = 4096;
const MAX_SHAPES = 32;
const size = z.int().min(1).max(MAX_SIDE);
const coordinate = z.int().min(0).max(MAX_SIDE);
const fill = z.string().length(7).regex(/^#[0-9A-Fa-f]{6}$/);
const shape = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('rect'), x: coordinate, y: coordinate, width: size, height: size, fill }),
  z.strictObject({ kind: z.literal('circle'), cx: coordinate, cy: coordinate, r: size, fill }),
]);
const scene = z.strictObject({
  width: size, height: size, shapes: z.array(shape).min(1).max(MAX_SHAPES),
});

function invalid(reason: string) {
  return { ok: false, error: 'Invalid SVG scene: ' + reason };
}

function generate(args: Record<string, unknown>) {
  // Reject oversized arrays before validation walks any of their elements.
  if (!Array.isArray(args.shapes) || args.shapes.length < 1 || args.shapes.length > MAX_SHAPES) {
    return invalid('expected 1–32 ordered shapes.');
  }
  const parsed = scene.safeParse(args);
  if (!parsed.success) return invalid('expected bounded integer geometry and six-digit hex fills only.');
  const { width, height, shapes } = parsed.data;
  const lines = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">`,
  ];
  for (const item of shapes) {
    if (item.kind === 'rect') {
      const { x, y, width: w, height: h } = item;
      if (x + w > width || y + h > height) return invalid('rectangle falls outside the canvas.');
      lines.push(`  <rect x="${x}" y="${y}" width="${w}" height="${h}" fill="${item.fill.toLowerCase()}"/>`);
    } else {
      const { cx, cy, r } = item;
      if (cx - r < 0 || cy - r < 0 || cx + r > width || cy + r > height) {
        return invalid('circle falls outside the canvas.');
      }
      lines.push(`  <circle cx="${cx}" cy="${cy}" r="${r}" fill="${item.fill.toLowerCase()}"/>`);
    }
  }
  // All interpolated values are bounded integers or ASCII hex. Even 32
  // maximum-width rectangles fit comfortably inside 4 KiB of SVG source.
  return { ok: true, data: { svg: [...lines, '</svg>', ''].join('\n'), width, height, shapeCount: shapes.length } };
}

export function creative2dTools() {
  return [defineTool({
    name: 'creative_generate_svg',
    description: 'Generate deterministic SVG source text in memory. Supply 1–32 ordered filled rectangles or ' +
      'circles fully inside an integer canvas of 1–4096 per side. Uses six-digit #RRGGBB fills; ' +
      'does not read, write, render, or publish an artifact.',
    group: 'creative',
    mutates: false,
    risk: 'LOW',
    inputSchema: z.toJSONSchema(scene, { target: 'draft-7' }),
    outputSchema: {
      type: 'object',
      properties: {
        svg: { type: 'string', maxLength: 4096 },
        width: { type: 'integer', minimum: 1, maximum: MAX_SIDE },
        height: { type: 'integer', minimum: 1, maximum: MAX_SIDE },
        shapeCount: { type: 'integer', minimum: 1, maximum: MAX_SHAPES },
      },
      required: ['svg', 'width', 'height', 'shapeCount'],
      additionalProperties: false,
    },
    handler: async args => generate(args),
  })];
}
