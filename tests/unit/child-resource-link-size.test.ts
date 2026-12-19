import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js';
import { describe, expect, it } from 'vitest';
import { childCallToToolResult } from '../../src/adapters/child-mcp/result.js';
import { toCallToolResult } from '../../src/server/mcp-server.js';

describe('child resource-link size on the parent MCP result', () => {
  // These are reported bytes only. The fixture has no server or resolver.
  const link = {
    type: 'resource_link', uri: 'memory://fixture/preview', name: 'preview',
    title: 'Preview', description: 'Fixture output', mimeType: 'image/png',
  };

  it.each([0, 2048, Number.MAX_SAFE_INTEGER])('preserves a declared size of %i bytes without fetching the resource', (size) => {
    const declared = { ...link, size };
    const child = CallToolResultSchema.parse({ content: [declared] });
    const parent = toCallToolResult(childCallToToolResult(child, 'fixture'));
    const parsed = CallToolResultSchema.parse(parent);
    expect(parsed.content).toEqual([expect.objectContaining({ type: 'text' }), declared]);
  });

  it.each([undefined, null, '2048', -1, 1.5, Number.MAX_SAFE_INTEGER + 1])(
    'keeps the link but omits an unknown or invalid size (%s)', (size) => {
      const untrusted = size === undefined ? link : { ...link, size };
      const parent = toCallToolResult(childCallToToolResult({ content: [untrusted] }, 'fixture'));
      expect(CallToolResultSchema.parse(parent).content[1]).toEqual(link);
    },
  );
});
