import { useEffect, useState } from 'react';
import { Copy } from 'lucide-react';
import { api, getToken, setToken } from '../api';
import { useAction, useApi } from '../hooks';
import { Button, Card, ErrorNote, Field, Input, PageHeader, Select, useToast } from '../ui';
import type { FleetInstance, StatusSnapshot, TunnelRecord } from '../types';

const POLICY_MODES = ['readonly', 'safe', 'dev', 'danger'];

type ClientConfigFormat = 'web-mcp' | 'claude-desktop' | 'cursor' | 'codex-cli' | 'curl';
type ClientAuthMode = 'token' | 'api-key' | 'oauth' | 'none';
type ClientToolsPreset = 'full' | 'coding' | 'web' | 'creative' | 'readonly';

const CLIENT_FORMAT_LABELS: Record<ClientConfigFormat, string> = {
  'web-mcp': 'Web AI Agent (HTTP MCP / ChatGPT)',
  'claude-desktop': 'Claude Desktop (JSON)',
  cursor: 'Cursor (JSON)',
  'codex-cli': 'Codex CLI (TOML)',
  curl: 'cURL / Smoke Check',
};

const CLIENT_AUTH_LABELS: Record<ClientAuthMode, string> = {
  token: 'Bearer Token',
  'api-key': 'API Key (X-API-Key)',
  oauth: 'OAuth 2.1 (PKCE / Metadata)',
  none: 'None (loopback only)',
};

const CLIENT_TOOLS_PRESETS: ClientToolsPreset[] = ['full', 'coding', 'web', 'creative', 'readonly'];

function buildClientConfigSnippet(options: {
  format: ClientConfigFormat;
  endpoint: string;
  authMode: ClientAuthMode;
  preset: ClientToolsPreset;
}): string {
  const url = options.endpoint.trim() || 'http://127.0.0.1:7410/mcp';
  let origin = 'http://127.0.0.1:7410';
  try {
    origin = new URL(url).origin;
  } catch {
    /* keep fallback origin */
  }

  const headers: Record<string, string> = {};
  if (options.authMode === 'token') {
    headers.Authorization = 'Bearer <YOUR_MCP_TOKEN>';
  } else if (options.authMode === 'api-key') {
    headers['X-API-Key'] = '<YOUR_API_KEY>';
  }

  if (options.format === 'web-mcp') {
    const payload: Record<string, unknown> = {
      url,
      transport: 'streamable-http',
      toolsPreset: options.preset,
    };
    if (Object.keys(headers).length > 0) {
      payload.headers = headers;
    } else if (options.authMode === 'oauth') {
      payload.auth = {
        type: 'oauth2',
        flow: 'authorization_code_pkce',
        metadataUrl: `${origin}/.well-known/oauth-protected-resource`,
      };
    }
    return JSON.stringify(payload, null, 2);
  }

  if (options.format === 'claude-desktop') {
    const entry: Record<string, unknown> = {
      url,
      transport: 'streamable-http',
      env: { FOLDERFORGE_TOOLS_PRESET: options.preset },
    };
    if (Object.keys(headers).length > 0) {
      entry.headers = headers;
    } else if (options.authMode === 'oauth') {
      entry.auth = {
        type: 'oauth2',
        metadataUrl: `${origin}/.well-known/oauth-protected-resource`,
      };
    }
    return JSON.stringify({ mcpServers: { folderforge: entry } }, null, 2);
  }

  if (options.format === 'cursor') {
    const entry: Record<string, unknown> = {
      url,
      type: 'http',
      toolsPreset: options.preset,
    };
    if (Object.keys(headers).length > 0) {
      entry.headers = headers;
    } else if (options.authMode === 'oauth') {
      entry.auth = {
        type: 'oauth2',
        metadataUrl: `${origin}/.well-known/oauth-protected-resource`,
      };
    }
    return JSON.stringify({ mcpServers: { folderforge: entry } }, null, 2);
  }

  if (options.format === 'codex-cli') {
    const lines = [
      '[mcp_servers.folderforge]',
      `url = ${JSON.stringify(url)}`,
      'transport = "streamable-http"',
      `# Start FolderForge with: --tools ${options.preset}`,
    ];
    if (options.authMode === 'token') {
      lines.push('bearer_token_env_var = "FOLDERFORGE_MCP_TOKEN"');
      lines.push('# export FOLDERFORGE_MCP_TOKEN="<YOUR_MCP_TOKEN>"');
    } else if (options.authMode === 'api-key') {
      lines.push('http_headers = { "X-API-Key" = "<YOUR_API_KEY>" }');
    } else if (options.authMode === 'oauth') {
      lines.push(`# OAuth 2.1 PKCE discovery: ${origin}/.well-known/oauth-protected-resource`);
    }
    return lines.join('\n');
  }

  const curlLines = [
    `# Tools preset on server: --tools ${options.preset}`,
    `curl -sS -X POST ${JSON.stringify(url)} \\`,
    '  -H "Content-Type: application/json" \\',
    '  -H "Accept: application/json, text/event-stream" \\',
  ];
  if (options.authMode === 'token') {
    curlLines.push('  -H "Authorization: Bearer <YOUR_MCP_TOKEN>" \\');
  } else if (options.authMode === 'api-key') {
    curlLines.push('  -H "X-API-Key: <YOUR_API_KEY>" \\');
  } else if (options.authMode === 'oauth') {
    curlLines.push(`  # Fetch OAuth metadata first: curl -sS ${JSON.stringify(`${origin}/.well-known/oauth-protected-resource`)}`);
    curlLines.push('  -H "Authorization: Bearer <YOUR_OAUTH_ACCESS_TOKEN>" \\');
  }
  curlLines.push(
    '  -d \'{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"smoke-check","version":"1.0.0"}}}\'',
  );
  return curlLines.join('\n');
}

interface EndpointSuggestion {
  label: string;
  url: string;
}

interface RuntimeSettingsView {
  terminal: {
    defaultTimeoutMs: number;
    maxOutputBytes: number;
    envPolicy: string;
    sandbox: { mode: string; requireInDanger: boolean };
  };
  updatedAt?: string;
}

export function SettingsScreen() {
  const toast = useToast();
  const status = useApi<StatusSnapshot>('/status');
  const runtime = useApi<RuntimeSettingsView>('/runtime/settings');
  const action = useAction();
  const [token, setTokenValue] = useState(getToken());
  const [draftMode, setMode] = useState<string>();
  const [draftTimeout, setTimeout] = useState<string>();
  const [draftOutput, setOutputBytes] = useState<string>();
  const [clientFormat, setClientFormat] = useState<ClientConfigFormat>('web-mcp');
  const [clientEndpoint, setClientEndpoint] = useState('http://127.0.0.1:7410/mcp');
  const [clientAuth, setClientAuth] = useState<ClientAuthMode>('token');
  const [clientPreset, setClientPreset] = useState<ClientToolsPreset>('full');
  const [endpointSuggestions, setEndpointSuggestions] = useState<EndpointSuggestion[]>([]);

  const reported = status.data?.policy?.mode;
  const observedMode = reported && POLICY_MODES.includes(reported) ? reported : '';
  const policyReady = !!observedMode && status.error === null;
  const mode = policyReady ? draftMode ?? observedMode : observedMode;
  const limits = runtime.data?.terminal;
  const terminal = limits && Number.isSafeInteger(limits.defaultTimeoutMs) && limits.defaultTimeoutMs > 0 &&
    Number.isSafeInteger(limits.maxOutputBytes) && limits.maxOutputBytes > 0 &&
    ['redact', 'passthrough'].includes(limits.envPolicy) &&
    ['process', 'docker', 'podman'].includes(limits.sandbox?.mode) &&
    typeof limits.sandbox.requireInDanger === 'boolean' ? limits : null;
  const stale = terminal !== null && runtime.error !== null;
  // Show the last observation, never an unsaved draft, while refresh is failing.
  const timeout = (!stale ? draftTimeout : undefined) ?? String(terminal?.defaultTimeoutMs ?? '');
  const outputBytes = (!stale ? draftOutput : undefined) ?? String(terminal?.maxOutputBytes ?? '');

  // Preserve edits across unchanged polls; reset when the source values change.
  useEffect(() => { setMode(undefined); }, [observedMode]);
  useEffect(() => {
    setTimeout(undefined);
    setOutputBytes(undefined);
  }, [terminal?.defaultTimeoutMs, terminal?.maxOutputBytes, runtime.data?.updatedAt]);

  // Optionally populate quick-select endpoint pills from running Fleet instances and active Tunnels.
  useEffect(() => {
    let cancelled = false;
    void Promise.allSettled([
      api<{ instances?: FleetInstance[] }>('/fleet'),
      api<{ tunnels?: TunnelRecord[] }>('/tunnels'),
    ]).then(([fleetRes, tunnelsRes]) => {
      if (cancelled) return;
      const suggestions: EndpointSuggestion[] = [];
      const seen = new Set<string>();
      if (fleetRes.status === 'fulfilled' && Array.isArray(fleetRes.value?.instances)) {
        for (const inst of fleetRes.value.instances) {
          if (inst.state === 'running' && Number.isFinite(inst.port)) {
            const url = `http://127.0.0.1:${inst.port}/mcp`;
            if (!seen.has(url)) {
              seen.add(url);
              suggestions.push({ label: `${inst.name} (:${inst.port})`, url });
            }
          }
        }
      }
      if (tunnelsRes.status === 'fulfilled' && Array.isArray(tunnelsRes.value?.tunnels)) {
        for (const t of tunnelsRes.value.tunnels) {
          if (t.publicUrl) {
            const url = `${t.publicUrl.replace(/\/+$/, '')}/mcp`;
            if (!seen.has(url)) {
              seen.add(url);
              suggestions.push({ label: t.hostname ? `tunnel · ${t.hostname}` : `tunnel · :${t.targetPort}`, url });
            }
          }
        }
      }
      setEndpointSuggestions(suggestions);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  const generatedConfig = buildClientConfigSnippet({
    format: clientFormat,
    endpoint: clientEndpoint,
    authMode: clientAuth,
    preset: clientPreset,
  });

  const copyConfig = async () => {
    try {
      await navigator.clipboard.writeText(generatedConfig);
      toast('success', `Copied ${CLIENT_FORMAT_LABELS[clientFormat]} config`);
    } catch {
      toast('error', 'Clipboard write failed — copy manually from the preview');
    }
  };

  return (
    <div className="grid gap-6 max-w-3xl">
      <PageHeader title="Settings" subtitle="Manage persistent policy and bounded terminal preferences from the running Control Panel." />

      <Card title="Dashboard bearer token" hint="stored per browser (localStorage)">
        <div className="flex flex-wrap gap-3">
          <div className="flex-1 min-w-60">
            <Input
              type="password"
              value={token}
              onChange={(e) => setTokenValue(e.target.value)}
              placeholder="Bearer token"
              aria-label="Dashboard bearer token"
            />
          </div>
          <Button
            variant="primary"
            onClick={() => {
              setToken(token.trim());
              location.reload();
            }}
          >
            Save &amp; reload
          </Button>
          <Button
            variant="ghost"
            onClick={() => {
              setToken('');
              location.reload();
            }}
          >
            Clear
          </Button>
        </div>
        <p className="mt-3 text-xs text-muted">
          Loopback binds skip auth; the token is required when the dashboard is reached through a tunnel or a
          non-loopback bind.
        </p>
      </Card>

      <Card title="Policy mode" hint="admin only · saved across restart">
        <div className="flex flex-wrap items-end gap-3">
          <Field label="Runtime policy" className="w-56">
            <Select value={mode} disabled={!policyReady} onChange={(e) => setMode(e.target.value)} aria-label="Policy mode">
              {observedMode ? POLICY_MODES.map((m) => (
                <option key={m} value={m}>{m}</option>
              )) : <option value="">{status.loading ? 'Loading…' : 'Unavailable'}</option>}
            </Select>
          </Field>
          <Button
            variant="primary"
            disabled={action.busy || !policyReady}
            busy={action.busy}
            onClick={() =>
              void action.run('/policy/mode', { mode }).then((ok) => {
                if (ok) {
                  status.reload();
                  toast('success', `Policy mode → ${mode}`);
                }
              })
            }
          >
            Apply
          </Button>
        </div>
        {observedMode && !policyReady ? (
          <p role="status" className="text-xs text-warn">Refresh failed. Showing the last known policy.</p>
        ) : null}
        <ErrorNote message={status.error} />
        <ErrorNote message={action.error} />
      </Card>

      <Card title="Terminal execution" hint={terminal
        ? stale ? 'last known runtime configuration' : 'effective runtime configuration'
        : undefined}>
        {runtime.error ? <ErrorNote message={runtime.error} /> : null}
        {terminal ? (
          <div className="grid gap-4">
            <div className="rounded-lg border border-border bg-raised p-3 text-sm">
              <p>Sandbox engine: <strong>{terminal.sandbox.mode}</strong></p>
              <p>Required for danger mode: <strong>{terminal.sandbox.requireInDanger ? 'Yes' : 'No'}</strong></p>
              <p>Environment policy: <strong>{terminal.envPolicy}</strong></p>
              {mode === 'danger' && terminal.sandbox.mode === 'process' &&
                terminal.sandbox.requireInDanger ? (
                <p className="mt-2 text-danger">
                  Danger-mode shell commands are blocked until a Docker/Podman
                  sandbox is configured. Changing policy mode alone does not disable containment.
                </p>
              ) : null}
            </div>
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="Default command timeout (ms)">
                <Input type="number" disabled={stale} min={1000} max={1800000} step={1000}
                  value={timeout} onChange={(event) => setTimeout(event.target.value)}
                  aria-label="Terminal timeout in milliseconds" />
              </Field>
              <Field label="Maximum captured output (bytes)">
                <Input type="number" disabled={stale} min={1024} max={2000000} step={1024}
                  value={outputBytes} onChange={(event) => setOutputBytes(event.target.value)}
                  aria-label="Terminal output limit in bytes" />
              </Field>
            </div>
            <div className="flex items-center gap-3">
              <Button variant="primary" busy={action.busy} disabled={action.busy || stale}
                onClick={() => void action.run('/runtime/settings', {
                  defaultTimeoutMs: Number(timeout),
                  maxOutputBytes: Number(outputBytes),
                }).then((ok) => {
                  if (ok) {
                    runtime.reload();
                    toast('success', 'Terminal preferences saved');
                  }
                })}>
                Save terminal limits
              </Button>
              <p className="text-xs text-muted">Saved preferences survive process restarts.</p>
            </div>
            <p className="text-xs text-muted">
              The sandbox engine and its containment requirement are configured
              at server startup, not through this remote-accessible page. To
              change them, update the trusted host configuration and restart the service.
              Hard command denies, workspace authorization and audit remain enforced.
            </p>
          </div>
        ) : (
          <p role="status" className="text-sm text-muted">
            {runtime.loading ? 'Loading runtime configuration…' : 'Runtime configuration unavailable'}
          </p>
        )}
        <ErrorNote message={action.error} />
      </Card>

      <Card
        title="Quick MCP Client Config"
        hint="ready-to-paste client snippets (placeholders only)"
        actions={
          <Button size="sm" variant="primary" onClick={() => void copyConfig()}>
            <Copy size={12} aria-hidden /> Copy config
          </Button>
        }
      >
        <div className="grid gap-4">
          <div className="grid gap-3 sm:grid-cols-3">
            <Field label="Client format">
              <Select
                value={clientFormat}
                onChange={(e) => setClientFormat(e.target.value as ClientConfigFormat)}
                aria-label="MCP client format"
              >
                {(Object.keys(CLIENT_FORMAT_LABELS) as ClientConfigFormat[]).map((key) => (
                  <option key={key} value={key}>{CLIENT_FORMAT_LABELS[key]}</option>
                ))}
              </Select>
            </Field>
            <Field label="Auth mode">
              <Select
                value={clientAuth}
                onChange={(e) => setClientAuth(e.target.value as ClientAuthMode)}
                aria-label="MCP auth mode"
              >
                {(Object.keys(CLIENT_AUTH_LABELS) as ClientAuthMode[]).map((key) => (
                  <option key={key} value={key}>{CLIENT_AUTH_LABELS[key]}</option>
                ))}
              </Select>
            </Field>
            <Field label="Tools preset">
              <Select
                value={clientPreset}
                onChange={(e) => setClientPreset(e.target.value as ClientToolsPreset)}
                aria-label="MCP tools preset"
              >
                {CLIENT_TOOLS_PRESETS.map((preset) => (
                  <option key={preset} value={preset}>{preset}</option>
                ))}
              </Select>
            </Field>
          </div>

          <Field label="Endpoint URL">
            <Input
              value={clientEndpoint}
              onChange={(e) => setClientEndpoint(e.target.value)}
              placeholder="http://127.0.0.1:7410/mcp"
              aria-label="MCP endpoint URL"
            />
          </Field>

          {endpointSuggestions.length > 0 ? (
            <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted">
              <span>Detected endpoints:</span>
              {endpointSuggestions.map((item) => (
                <button
                  key={item.url}
                  type="button"
                  onClick={() => setClientEndpoint(item.url)}
                  className="rounded-md border border-border px-2 py-0.5 font-mono text-[11px] text-fg hover:bg-white/5 transition-colors"
                >
                  {item.label}
                </button>
              ))}
            </div>
          ) : null}

          <pre className="m-0 overflow-x-auto rounded-lg border border-border bg-[#0c1220] p-3 font-mono text-xs text-fg leading-relaxed">
            {generatedConfig}
          </pre>

          <p className="m-0 text-xs text-muted">
            Secrets are never embedded in generated snippets — replace placeholders like{' '}
            <code>&lt;YOUR_MCP_TOKEN&gt;</code> or <code>&lt;YOUR_API_KEY&gt;</code> in your client.
          </p>
        </div>
      </Card>
    </div>
  );
}
