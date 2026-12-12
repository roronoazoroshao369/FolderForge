import { useEffect, useState } from 'react';
import { getToken, setToken } from '../api';
import { useAction, useApi } from '../hooks';
import { Button, Card, ErrorNote, Field, Input, PageHeader, Select, useToast } from '../ui';
import type { StatusSnapshot } from '../types';

const POLICY_MODES = ['readonly', 'safe', 'dev', 'danger'];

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
    </div>
  );
}
