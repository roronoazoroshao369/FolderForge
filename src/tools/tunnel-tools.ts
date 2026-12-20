/**
 * Agent-facing & operator multi-provider public tunnel tools (ADR-0012 + Free Tunnel Hub).
 *
 * Starting a tunnel exposes a local port on a PUBLIC HTTPS/HTTP URL across 9 free
 * providers (auto failover, Cloudflare, localhost.run, Pinggy.io, Serveo.net,
 * Localtunnel, Bore.pub, Tailscale Funnel, ngrok), so `tunnel_start` is HIGH risk
 * and policy-gated (approval in safe/readonly modes). Stop/list/status/providers
 * stay cheap. Every lifecycle event is audited.
 */

import { defineTool } from './registry.js';
import type { ToolContext, ToolDefinition, ToolResult } from '../core/types.js';
import type { TunnelRecord } from '../tunnels/tunnel-manager.js';
import { TUNNEL_PROVIDER_IDS, type TunnelProviderId } from '../tunnels/tunnel-providers.js';

function publicTunnel(record: TunnelRecord): TunnelRecord {
  return { ...record };
}

function actorOf(ctx: ToolContext): string {
  const principal = ctx.control?.principal as { id?: string } | undefined;
  return principal?.id ?? 'agent';
}

function guard(fn: () => ToolResult): ToolResult {
  try {
    return fn();
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

async function guardAsync(fn: () => Promise<ToolResult>): Promise<ToolResult> {
  try {
    return await fn();
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

function parseProvider(raw: unknown): TunnelProviderId | undefined {
  if (typeof raw !== 'string' || !raw.trim()) return undefined;
  const trimmed = raw.trim() as TunnelProviderId;
  if (!(TUNNEL_PROVIDER_IDS as readonly string[]).includes(trimmed)) {
    throw new Error(`Unsupported tunnel provider: ${raw} (allowed: ${TUNNEL_PROVIDER_IDS.join(', ')}).`);
  }
  return trimmed;
}

export function tunnelTools(): ToolDefinition[] {
  return [
    defineTool({
      name: 'tunnel_start',
      description:
        'Expose a local port on a PUBLIC tunnel URL using free providers (auto failover, cloudflare, localhost-run, pinggy, serveo, localtunnel, bore, tailscale, ngrok). ' +
        'HIGH risk: anyone with the URL can reach the target port. Requires approval per policy.',
      group: 'tunnel',
      mutates: true,
      risk: 'HIGH',
      inputSchema: {
        type: 'object',
        properties: {
          targetPort: {
            type: 'number',
            description: 'Local loopback port to expose (1024-65535).',
          },
          provider: {
            type: 'string',
            enum: [...TUNNEL_PROVIDER_IDS],
            description: 'Free tunnel provider to use (default: cloudflare; pass "auto" for automatic multi-provider failover).',
          },
          subdomain: {
            type: 'string',
            description: 'Optional preferred subdomain when supported by the provider (e.g. localtunnel).',
          },
          ngrokAuthtoken: {
            type: 'string',
            description: 'Optional ngrok authtoken when provider is "ngrok".',
          },
        },
        required: ['targetPort'],
        additionalProperties: false,
      },
      handler: async (args, ctx) =>
        guardAsync(async () => {
          const provider = parseProvider(args.provider);
          const subdomain = typeof args.subdomain === 'string' && args.subdomain.trim()
            ? args.subdomain.trim()
            : undefined;
          const ngrokAuthtoken = typeof args.ngrokAuthtoken === 'string' && args.ngrokAuthtoken.trim()
            ? args.ngrokAuthtoken.trim()
            : undefined;
          const record = await ctx.container.tunnels.start({
            targetPort: Number(args.targetPort),
            actor: actorOf(ctx),
            ...(provider !== undefined ? { provider } : {}),
            ...(subdomain !== undefined ? { subdomain } : {}),
            ...(ngrokAuthtoken !== undefined ? { ngrokAuthtoken } : {}),
          });
          ctx.container.audit.record({
            type: 'tunnel_event',
            summary: `start ${record.id} [${record.provider ?? 'cloudflare'}] (${record.targetUrl} -> ${record.publicUrl ?? 'pending'})`,
          });
          return { ok: true, data: publicTunnel(record) };
        }),
    }),

    defineTool({
      name: 'tunnel_stop',
      description: 'Request tunnel supervisor stop; poll tunnel_status while stopping. An observed supervisor exit is not proof of external exposure absence.',
      group: 'tunnel',
      mutates: true,
      risk: 'MEDIUM',
      inputSchema: {
        type: 'object',
        properties: { id: { type: 'string' } },
        required: ['id'],
        additionalProperties: false,
      },
      handler: async (args, ctx) =>
        guard(() => {
          const record = ctx.container.tunnels.stop(String(args.id));
          ctx.container.audit.record({ type: 'tunnel_event', summary: record.state === 'stopped'
            ? `tunnel ${record.id} supervisor stopped (exposure unverified)`
            : `tunnel ${record.id} stop requested (supervisor termination unverified)` });
          return { ok: true, data: publicTunnel(record) };
        }),
    }),

    defineTool({
      name: 'tunnel_list',
      description: 'List active and historical public tunnels and their URLs.',
      group: 'tunnel',
      mutates: false,
      risk: 'LOW',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      handler: async (_args, ctx) =>
        guard(() => ({
          ok: true,
          data: { tunnels: ctx.container.tunnels.list().map(publicTunnel) },
        })),
    }),

    defineTool({
      name: 'tunnel_status',
      description: 'Show one tunnel: state, provider, target, public URL, last error.',
      group: 'tunnel',
      mutates: false,
      risk: 'LOW',
      inputSchema: {
        type: 'object',
        properties: { id: { type: 'string' } },
        required: ['id'],
        additionalProperties: false,
      },
      handler: async (args, ctx) =>
        guard(() => ({ ok: true, data: publicTunnel(ctx.container.tunnels.get(String(args.id))) })),
    }),

    defineTool({
      name: 'tunnel_providers',
      description: 'List all supported free public tunnel providers and their live host availability.',
      group: 'tunnel',
      mutates: false,
      risk: 'LOW',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      handler: async (_args, ctx) =>
        guard(() => ({ ok: true, data: { providers: ctx.container.tunnels.providers() } })),
    }),
  ];
}
