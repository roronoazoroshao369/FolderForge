import { describe, expect, it, vi } from 'vitest';
import type { AuditLog } from '../../src/audit/audit-log.js';
import type { ToolPrincipal } from '../../src/core/types.js';
import type { Container } from '../../src/runtime/container.js';
import { McpResourceCatalog } from '../../src/server/mcp-resources.js';
import { McpTaskManager } from '../../src/server/mcp-task-manager.js';

const uri = 'folderforge://tasks';
const history = Array.from({ length: 52 }, (_, i) => {
  const at = new Date(Date.UTC(2025, 0, 1) + i * 1000).toISOString();
  return {
    schemaVersion: 1 as const, ownerId: i === 51 ? 'author-b' : 'author-a',
    task: { taskId: 'task_fixture_' + i, status: 'completed' as const, ttl: null, createdAt: at, lastUpdatedAt: at },
    tool: 'demo', argsSha256: '0'.repeat(64), argsSummary: {}, hasOutputSchema: false, result: { ok: true },
  };
});

describe('task resource snapshot reporting', () => {
  it.each([
    { role: 'agent', id: 'author-a', first: 50, last: 1 },
    { role: 'admin', id: 'admin', first: 51, last: 2 },
  ] as const)('describes and returns the first visible page for role=$role', async ({ role, id, first, last }) => {
    const principal: ToolPrincipal = { id, role };
    const store = { load: () => history, write: vi.fn(), delete: vi.fn() };
    const tasks = new McpTaskManager('unused', text => text, {} as AuditLog, store);
    const container = { policy: { secret: { redactValue: (value: unknown) => value } } } as unknown as Container;
    const catalog = new McpResourceCatalog(container, tasks, principal);

    const entry = catalog.list().find(resource => resource.uri === uri);
    expect(entry?.description).toMatch(/first page.*visible/i);
    expect(entry?.description).toMatch(/admin views can include other owners/i);
    expect(entry?.description).toMatch(/no continuation cursor/i);

    const result = await catalog.read(uri);
    const expected = history.slice(last, first + 1).reverse().map(row => row.task);
    expect(expected).toHaveLength(50);
    expect(result.contents).toEqual([{ uri, mimeType: 'application/json', text: JSON.stringify(expected, null, 2) + '\n' }]);
    expect(store.write).not.toHaveBeenCalled();
    expect(store.delete).not.toHaveBeenCalled();
  });
});
