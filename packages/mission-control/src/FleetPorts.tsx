import { useEffect, useRef, useState } from 'react';

import { api } from './api';
import { Button, ErrorNote, Field, Input, Modal, Select } from './ui';
import { openAiTunnelUiState } from './fleet-openai-tunnel';
import { fleetRuntimeRecoveryVerified } from './fleet-runtime-recovery';
import type { FleetInstance, TunnelRecord } from './types';

export function fleetPortEditBlockReason(instance: FleetInstance, observation: {
  signedDashboardOwner: boolean;
  fleetObserved: boolean;
  tunnels: readonly TunnelRecord[] | undefined;
}): string | null {
  if (!observation.signedDashboardOwner) return 'Open the signed Dashboard link to edit the MCP port.';
  if (!observation.fleetObserved || !Array.isArray(observation.tunnels)) {
    return 'Current Fleet or tunnel state is unavailable. Reload before editing the MCP port.';
  }
  if (instance.state === 'failed') {
    return 'Fleet failed. Recover Fleet runtime to check whether the port can be edited.';
  }
  if (instance.state !== 'stopped' || instance.pid !== undefined || instance.leaseId !== undefined || instance.sessionId !== undefined) {
    return 'Stop the Fleet and end its runtime lease before editing the MCP port.';
  }
  if (openAiTunnelUiState(instance).blocksStart) {
    return 'Stop the active or unverified OpenAI tunnel before editing the MCP port.';
  }
  if (instance.openAiTunnel && !fleetRuntimeRecoveryVerified(instance)) {
    return 'Cannot verify that all prior OpenAI tunnel processes have stopped. Port and tunnel settings are retained.';
  }
  if (observation.tunnels.some((item: TunnelRecord) => item.targetPort === instance.port)) {
    return 'A Cloudflare tunnel record still references this port. Verify teardown before editing.';
  }
  return null;
}

const PORT_RANGE = 'Enter a whole number from 1024 to 65535.';

function parsePort(value: string): number | null {
  const input = value.trim();
  if (!/^\d{1,5}$/.test(input)) return null;
  const port = Number(input);
  return port >= 1024 && port <= 65535 ? port : null;
}

interface PortCheck {
  port: number;
  available: boolean;
  message: string;
}

export function useFleetPortDraft(initial = '') {
  const [value, setRawValue] = useState(initial);
  const [result, setResult] = useState<PortCheck | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const generation = useRef(0);
  const pending = useRef(false);
  const port = parsePort(value);
  useEffect(() => () => {
    generation.current++;
  }, []);

  function setValue(next: string) {
    generation.current++;
    pending.current = false;
    setRawValue(next);
    setResult(null);
    setError(null);
    setBusy(false);
  }

  async function probe(suggest: boolean, id?: string) {
    if (pending.current || (!suggest && port === null)) return;
    const attempt = ++generation.current;
    pending.current = true;
    setBusy(true);
    setResult(null);
    setError(null);
    try {
      const checked = await api<{ ok: boolean; port: number; available: boolean }>('/fleet/port/check', {
        method: 'POST', sensitive: true,
        body: { ...(id ? { id } : {}), ...(suggest ? {} : { port }) },
      });
      if (attempt !== generation.current) return;
      if (checked.ok !== true || !Number.isInteger(checked.port) ||
        parsePort(String(checked.port)) !== checked.port || typeof checked.available !== 'boolean' ||
        (!suggest && checked.port !== port) || (suggest && !checked.available)) {
        throw new Error('The Dashboard could not confirm port availability.');
      }
      if (suggest) setRawValue(String(checked.port));
      setResult({
        port: checked.port,
        available: checked.available,
        message: suggest
          ? `Suggested port ${checked.port}. It is not reserved until saved or provisioned.`
          : checked.available
            ? `Port ${checked.port} is available now. It is not reserved.`
            : `Port ${checked.port} is not available. Choose another port.`,
      });
    } catch (error) {
      if (attempt === generation.current) setError(error instanceof Error ? error.message : String(error));
    } finally {
      if (attempt === generation.current) {
        pending.current = false;
        setBusy(false);
      }
    }
  }

  return { value, port, setValue, probe, result, error, busy, unavailable: result !== null && result.port === port && !result.available };
}

type Draft = ReturnType<typeof useFleetPortDraft>;

function PortFields({ label, draft, instanceId, disabled }: {
  label: string;
  draft: Draft;
  instanceId?: string;
  disabled: boolean;
}) {
  const invalid = draft.value.trim() !== '' && draft.port === null;
  return (
    <div className="grid gap-2">
      <Field label={label}>
        <Input aria-label={label} type="text" inputMode="numeric" autoComplete="off" spellCheck={false}
          aria-invalid={invalid} disabled={disabled || draft.busy}
          value={draft.value} onChange={event => draft.setValue(event.target.value)} />
      </Field>
      {invalid ? <p className="m-0 text-xs text-danger" role="alert">{PORT_RANGE}</p> : null}
      <div className="flex flex-wrap gap-2">
        <Button size="sm" disabled={disabled || draft.busy || draft.port === null}
          onClick={() => void draft.probe(false, instanceId)}>Check availability</Button>
        <Button size="sm" disabled={disabled || draft.busy}
          onClick={() => void draft.probe(true, instanceId)}>Suggest available port</Button>
      </div>
      <p aria-live="polite" className="m-0 text-xs text-muted">
        {draft.busy ? 'Checking the local port…' : draft.result?.message ?? ''}
      </p>
      <ErrorNote message={draft.error} />
    </div>
  );
}

export function FleetCreatePort({ mode, draft, onModeChange, canCheck, disabled }: {
  mode: 'automatic' | 'custom';
  draft: Draft;
  onModeChange: (mode: 'automatic' | 'custom') => void;
  canCheck: boolean;
  disabled: boolean;
}) {
  return (
    <div className="mt-3 grid max-w-md gap-2">
      <Field label="MCP port assignment">
        <Select aria-label="MCP port assignment" value={mode} disabled={disabled || draft.busy}
          onChange={event => onModeChange(event.target.value === 'custom' ? 'custom' : 'automatic')}>
          <option value="automatic">Automatic port</option>
          <option value="custom" disabled={!canCheck}>Custom MCP port</option>
        </Select>
      </Field>
      {mode === 'custom' ? <PortFields label="Custom MCP port" draft={draft} disabled={disabled || !canCheck} /> : null}
    </div>
  );
}

export function FleetPortEditor({ id, current, blockedReason, onClose, onReload, onSaved }: {
  id: string;
  current: FleetInstance;
  blockedReason: string | null;
  onClose: () => void;
  onReload: () => void;
  onSaved: (instance: FleetInstance) => void;
}) {
  const [baseline, setBaseline] = useState(current.port);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const draft = useFleetPortDraft(String(current.port));
  const changed = current.port !== baseline;
  const blocked = blockedReason ?? (changed ? 'The port changed since this dialog opened. Reload before saving.' : null);

  async function save() {
    if (pending.current || blocked || draft.busy || draft.port === null || draft.port === baseline || draft.unavailable) return;
    pending.current = true;
    setBusy(true);
    setError(null);
    try {
      const saved = await api<{ ok: boolean; data?: FleetInstance }>(`/fleet/${encodeURIComponent(id)}/port`, {
        method: 'POST', sensitive: true, body: { port: draft.port, expectedPort: baseline },
      });
      if (saved.ok !== true || saved.data?.id !== id || saved.data?.port !== draft.port) {
        throw new Error('The Dashboard did not confirm this port change. Reload the Fleet state before retrying.');
      }
      onSaved(saved.data);
    } catch (error) {
      setError(error instanceof Error ? error.message : String(error));
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }

  async function reload() {
    if (pending.current || draft.busy) return;
    pending.current = true;
    setBusy(true);
    setError(null);
    try {
      const refreshed = await api<{ ok: boolean; instances?: FleetInstance[] }>('/fleet/reload', {
        method: 'POST', sensitive: true, body: {},
      });
      const instance = refreshed.instances?.find(item => item.id === id);
      if (refreshed.ok !== true || !instance || parsePort(String(instance.port)) !== instance.port) {
        throw new Error('This Fleet was not found in the reloaded inventory.');
      }
      setBaseline(instance.port);
      draft.setValue(String(instance.port));
      onReload();
    } catch (error) {
      setError(error instanceof Error ? error.message : String(error));
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }

  const close = () => { if (!pending.current) onClose(); };
  return (
    <Modal open title="Edit MCP port" onClose={close}>
      <div className="grid gap-3">
        <p className="m-0 text-sm text-muted">Current MCP port: {current.port}. Changing it updates the loopback endpoint without recreating this Fleet.</p>
        <PortFields label="New MCP port" draft={draft} instanceId={id} disabled={busy || blocked !== null} />
        <ErrorNote message={blocked ?? error} />
        <div className="flex flex-wrap justify-end gap-2">
          {blocked || error ? <Button disabled={busy || draft.busy} onClick={() => void reload()}>
            Reload Fleet state
          </Button> : null}
          <Button disabled={busy} onClick={close}>Cancel</Button>
          <Button variant="primary" busy={busy}
            disabled={blocked !== null || draft.busy || draft.port === null || draft.port === baseline || draft.unavailable}
            onClick={() => void save()}>Save MCP port</Button>
        </div>
      </div>
    </Modal>
  );
}
