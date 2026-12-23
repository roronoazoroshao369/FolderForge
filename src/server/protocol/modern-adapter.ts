import { Server } from '@modelcontextprotocol/server';
import type { ToolPrincipal, ToolResult } from '../../core/types.js';
import type { ToolRegistry } from '../../tools/registry.js';
import type { Container } from '../../runtime/container.js';
import { canReadMcpResource, McpResourceCatalog } from '../mcp-resources.js';
import { McpPromptCatalog } from '../mcp-prompts.js';
import { managedTaskAuthority, managedWorkflowAuthoritySha256, type ManagedAuthorityGuard } from '../managed-authority.js';
import { curateGeminiSurfaceTools, toCallToolResult } from '../mcp-server.js';

/**
 * The official 2026 SDK handles version discovery, schema validation, JSON-RPC
 * framing, result envelopes, and protocol-level capability negotiation.
 * This thin binding delegates business operations to FolderForge governance.
 */
export function createModernMcpServer(
  registry: ToolRegistry,
  info: {
    name: string;
    version: string;
    principal: ToolPrincipal;
    container?: Container;
    allowedToolNames?: ReadonlySet<string>;
    managedAuthority?: ManagedAuthorityGuard;
    surfaceProfile?: 'gemini';
  },
): Server {
  const { principal } = info;
  const guard = info.managedAuthority;
  const assertAuthority = guard ? async () => { await guard(); } : undefined;
  const server = new Server(
    { name: info.name, version: info.version },
    { capabilities: { tools: {}, resources: {}, prompts: {} } },
  );
  const resources = info.container
    ? new McpResourceCatalog(info.container, info.container.mcpTasks, principal, assertAuthority, guard ? () => managedTaskAuthority(guard) : undefined)
    : undefined;
  const prompts = new McpPromptCatalog();

  function hasScope(mutates: boolean): boolean {
    if (principal.authMode !== 'oauth') return true;
    if (!principal.readScope || (mutates && !principal.writeScope)) return false;
    const required = mutates ? [principal.readScope, principal.writeScope] : [principal.readScope];
    return required.every(scope => scope && (principal.scopes ?? []).includes(scope));
  }

  // workspace_route changes a shared, process-wide activeSet despite its legacy
  // mutates:false hint. Modern read-only calls cannot invoke that global write.
  const visibleTools = () => (info.allowedToolNames
    ? registry.listAll().filter(tool => info.allowedToolNames!.has(tool.name))
    : registry.listAgentActive()
  ).filter(tool => tool.audience === 'agent' && !tool.mutates &&
    tool.name !== 'workspace_route' && hasScope(false));

  server.setRequestHandler('tools/list', async () => {
    if (assertAuthority) await assertAuthority();
    const baseTools = visibleTools();
    const listedTools =
      info.surfaceProfile === 'gemini'
        ? curateGeminiSurfaceTools(registry, baseTools, { includeGatewayPair: false }).filter(
            tool => !tool.mutates && tool.name !== 'workspace_route' && hasScope(false),
          )
        : baseTools;
    return { tools: listedTools.map(tool => ({
      name: tool.name,
      description: tool.description,
      inputSchema: { type: 'object' as const, ...tool.inputSchema },
      ...(tool.outputSchema ? { outputSchema: tool.outputSchema } : {}),
      ...(tool.annotations ? { annotations: tool.annotations } : {}),
    })) };
  });

  server.setRequestHandler('tools/call', async (request, ctx) => {
    if (assertAuthority) await assertAuthority();
    const name = request.params.name;
    const args = request.params.arguments ?? {};
    const tool = registry.get(name);
    const classification = tool ? registry.classifyCall(name, args) : undefined;
    if (!tool || tool.audience !== 'agent' ||
        (classification?.mutates ?? tool.mutates) || !hasScope(false) ||
        !visibleTools().some(t => t.name === name)) {
      // A modern call cannot use the legacy per-session replay map as
      // durable idempotency. Every potentially mutating operation is denied.
      return {
        resultType: 'complete' as const,
        content: [{ type: 'text' as const, text: 'Modern MCP mutation or tool access is not available.' }],
        isError: true,
      };
    }
    const result: ToolResult = await registry.callAgent(name, args, {
      principal,
      signal: ctx.mcpReq.signal,
      ...(assertAuthority && guard ? { assertAuthority, workspaceAttachment: guard, workflowAuthoritySha256: async () => managedWorkflowAuthoritySha256(await guard()) } : {}),
    });
    if (assertAuthority) await assertAuthority();
    const legacy = toCallToolResult(result, Boolean(tool.outputSchema));
    return {
      ...legacy,
      resultType: 'complete' as const,
    };
  });

  server.setRequestHandler('resources/list', async () => {
    if (assertAuthority) await assertAuthority();
    return { resources: hasScope(false)
      ? (resources?.list() ?? []).filter(item => canReadMcpResource(principal, item.uri))
      : [] };
  });
  server.setRequestHandler('resources/read', async request => {
    if (assertAuthority) await assertAuthority();
    if (!resources || !canReadMcpResource(principal, request.params.uri)) throw new Error('Resource access is unavailable');
    return resources.read(request.params.uri);
  });
  server.setRequestHandler('prompts/list', async () => {
    if (assertAuthority) await assertAuthority();
    return { prompts: hasScope(false) ? prompts.list() : [] };
  });
  server.setRequestHandler('prompts/get', async request => {
    if (assertAuthority) await assertAuthority();
    if (!hasScope(false)) throw new Error('Scope denied');
    return prompts.get(request.params.name, request.params.arguments ?? {});
  });
  return server;
}
