import { createHash } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js';
import { PNG } from 'pngjs';
import { expect, it, vi } from 'vitest';
import { StdioChildClient } from '../../src/adapters/child-mcp/client.js';
import { defaultConfig } from '../../src/runtime/config.js';
import { Container } from '../../src/runtime/container.js';
import { createMcpServer } from '../../src/server/mcp-server.js';
import { buildRegistry } from '../../src/tools/index.js';
import { resolveWorkflowValue, type WorkflowRunView } from '../../src/workflows/workflow-manager.js';

it('keeps the authorized screenshot retrievable through MCP after workflow diagnostics overflow', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'ff-workflow-image-')));
  const config = defaultConfig(root);
  config.policy.defaultMode = 'dev';
  config.adapters.playwright = { enabled: true, command: process.execPath, args: ['--version'] };
  const container = new Container(config);
  const registry = buildRegistry(container);
  const principal = { id: 'agent:fixture', role: 'agent', authMode: 'stdio' } as const;
  const server = createMcpServer(registry, {
    name: 'workflow-image', version: '1', roots: [root], container,
    principal,
  });
  const client = new Client({ name: 'workflow-check', version: '1' }, { capabilities: {} });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const bytes = PNG.sync.write(new PNG({ width: 2, height: 3 }));
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const data = bytes.toString('base64');
  // Only the child capture is synthetic. Exercise the browser handler, real
  // artifact store, workflow persistence and SDK calls through the registry.
  const child = new StdioChildClient({ adapter: 'playwright', command: process.execPath, args: ['--version'] });
  const capture = vi.spyOn(child, 'callTool').mockResolvedValue({
    content: [{ type: 'image', mimeType: 'image/png', data }],
    structuredContent: { log: '📷'.repeat(33_000) },
    artifact: { id: 'art_' + 'a'.repeat(64), label: 'Not parent evidence' },
  });
  const ensure = vi.spyOn(container.adapters, 'ensure').mockResolvedValue(child);
  try {
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    const call = async (name: string, args: Record<string, unknown>) => {
      const response = CallToolResultSchema.parse(await client.callTool({ name, arguments: args }));
      expect(response.isError, name + ': ' + JSON.stringify(response.content).slice(0, 240)).not.toBe(true);
      return response;
    };
    const definition = {
      name: 'preview', roles: { observer: { allowedTools: ['browser_screenshot'] } },
      steps: [{ id: 'capture', role: 'observer', tool: 'browser_screenshot' }],
    };
    const id = (await call('workflow_create', { definition })).structuredContent?.id;
    expect(id).toMatch(/^wf_/);
    expect((await call('workflow_run', { id })).structuredContent?.state).toBe('completed');
    expect(capture).toHaveBeenCalledExactlyOnceWith('browser_take_screenshot', {});
    const report = (await call('workflow_report', { id })).structuredContent as unknown as WorkflowRunView;
    const evidence = report.steps[0]!.evidence!;
    expect(evidence.truncated).toBe(true);
    const projected = evidence.data as { artifact?: { id: string } };
    expect(projected.artifact).toEqual({ id: 'art_' + sha256 });
    expect(Buffer.byteLength(JSON.stringify(projected))).toBeLessThanOrEqual(64_000);
    expect(JSON.stringify(evidence)).not.toContain(data);
    // A person can still inspect the capture via artifact_get. Automatic
    // downstream steps must not treat the partial tool result as complete.
    const persisted = container.workflows.get(String(id), principal);
    for (const path of ['', '..', 'data', '.data..artifact', 'data.artifact.id', 'data.preview']) {
      expect(() => resolveWorkflowValue({ $step: 'capture', path }, persisted)).toThrow(/truncated/);
    }
    expect(resolveWorkflowValue({ $step: 'capture', path: 'ok' }, persisted)).toBe(true);
    const retrieved = await call('artifact_get', { id: projected.artifact!.id, includeContent: true });
    expect(retrieved.content).toContainEqual({ type: 'image', data, mimeType: 'image/png' });
  } finally {
    capture.mockRestore();
    ensure.mockRestore();
    await client.close();
    await server.close();
    container.adapters.stopAll();
    rmSync(root, { recursive: true, force: true });
  }
});
