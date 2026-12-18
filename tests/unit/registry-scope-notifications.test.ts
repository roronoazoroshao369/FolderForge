import { expect, it } from 'vitest';
import { defineTool, ToolRegistry, type GovernanceRuntime } from '../../src/tools/registry.js';

it('notifies discovery clients when required OAuth scopes change but display hints do not', () => {
  // Registration and discovery do not invoke handlers or consult runtime services.
  const registry = new ToolRegistry({} as GovernanceRuntime);
  const initial = defineTool({
    name: 'scope_probe',
    group: 'test',
    mutates: false,
    description: 'Discovery fixture',
    inputSchema: { type: 'object' },
    handler: async () => ({ ok: true }),
  });
  registry.register(initial);
  let notifications = 0;
  const dispose = registry.onListChanged(() => { notifications += 1; });
  try {
    // The wire catalog and scope-filtered visibility depend on mutates independently
    // of optional presentation annotations, which may be supplied by an adapter.
    const changed = { ...initial, mutates: true };
    registry.register(changed);
    expect(notifications).toBe(1);
    registry.register(changed);
    expect(notifications).toBe(1);
    registry.register(initial);
    expect(notifications).toBe(2);
  } finally {
    dispose();
  }
});
