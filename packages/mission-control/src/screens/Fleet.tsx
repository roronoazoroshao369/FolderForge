import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Boxes,
  Copy,
  FolderSearch,
  KeyRound,
  Plug,
  RadioTower,
  ScrollText,
  Settings2,
  Share2,
  ShieldCheck,
  Trash2,
} from 'lucide-react';
import { api } from '../api';
import { useAction, useApi } from '../hooks';
import { useI18n } from '../i18n';
import { openAiTunnelUiState, openAiTunnelStopToast } from '../fleet-openai-tunnel';
import { FolderPicker } from '../FolderPicker';
import { FleetPublicTunnelModal } from '../TunnelProviderPicker';
import { PublicNoAuthConsentCard, WebMcpConnectPanel } from '../WebMcpConnectPanel';
import { fleetDeleteRetryChoices, retryFleetDeletion, type FleetDeleteFailure, type FleetDeleteResponse } from '../fleet-delete-retry';
import { fleetPortEditBlockReason, FleetCreatePort, FleetPortEditor, useFleetPortDraft } from '../FleetPorts';
import {
  fleetRuntimeRecoveryFailure,
  fleetRuntimeRecoveryOutcome,
  fleetRuntimeRecoveryTarget,
  type FleetRuntimeRecoveryTarget,
} from '../fleet-runtime-recovery';
import {
  Banner,
  Button,
  Card,
  Code,
  EmptyState,
  ErrorNote,
  Field,
  Input,
  Modal,
  PageHeader,
  Select,
  SkeletonRows,
  StatePill,
  cx,
  useToast,
} from '../ui';
import type {
  CloudflareStatus,
  FleetAuthMode,
  FleetInstance,
  FleetOAuthConfig,
  TunnelRecord,
} from '../types';

const PRESETS = [
  'unrestricted',
  'full',
  'game-3d',
  'game-2d-pixel',
  'unity-pro',
  'audio-vfx',
  'godot',
  'vibe',
  'vibe-lite',
  'adaptive',
  'readonly',
];
const POLICIES = ['readonly', 'safe', 'dev', 'danger'];
const EXECUTION_PROFILES = ['sandbox-required', 'trusted-host'] as const;
const AUTH_MODES: FleetAuthMode[] = ['token', 'api-key', 'oauth', 'none'];

// Authenticated loopback Dashboard owners can enable a scoped Fleet with one
// button. Never mistake an anonymous PORTS-forwarded browser for that owner.
// The optional legacy verified SSH bridge remains accepted on the server.
async function resolveOwnerHeaders(): Promise<Record<string, string>> {
  const dashboard = await api<{ ready: boolean }>('/fleet/owner-capability',
    { sensitive: true }).catch(() => ({ ready: false }));
  if (dashboard.ready) return {};
  const ssh = await api<{ verified: boolean; csrfToken?: string }>(
    '/operator/ssh-session/status', { sensitive: true },
  ).catch(() => ({ verified: false, csrfToken: undefined }));
  if (ssh.verified && ssh.csrfToken) {
    return { 'x-folderforge-operator-csrf': ssh.csrfToken };
  }
  throw new Error('Owner access requires the signed Dashboard link created by the VPS administrator.');
}


interface OneTimeCredential {
  id: string;
  kind: 'token' | 'api-key';
  value: string;
  reason: 'created' | 'rotated' | 'auth-changed';
}

function oauthBody(input: {
  resource: string;
  issuer: string;
  scopes: string;
  readScope: string;
  writeScope: string;
  clientRegistration: string;
}): FleetOAuthConfig {
  return {
    resource: input.resource.trim(),
    issuer: input.issuer.trim(),
    scopes: input.scopes.split(',').map((item) => item.trim()).filter(Boolean),
    readScope: input.readScope.trim(),
    writeScope: input.writeScope.trim(),
    clientRegistration: input.clientRegistration as FleetOAuthConfig['clientRegistration'],
  };
}

function authLabel(mode: FleetAuthMode): string {
  if (mode === 'api-key') return 'API key';
  if (mode === 'oauth') return 'OAuth';
  if (mode === 'none') return 'No auth';
  return 'Bearer token';
}

export function FleetScreen() {
  const { tx } = useI18n();
  const toast = useToast();
  const fleet = useApi<{ instances: FleetInstance[] }>('/fleet');
  const tunnels = useApi<{ tunnels: TunnelRecord[] }>('/tunnels');
  const action = useAction();
  const cf = useApi<CloudflareStatus>('/cloudflare/status');

  const [path, setPath] = useState('');
  const [portMode, setPortMode] = useState<'automatic' | 'custom'>('automatic');
  const createPort = useFleetPortDraft();
  const [portEditId, setPortEditId] = useState<string | null>(null);
  const [preset, setPreset] = useState('full');
  const [policy, setPolicy] = useState('danger');
  const [executionProfile, setExecutionProfile] = useState('inherit');
  const [authMode, setAuthMode] = useState<FleetAuthMode>('token');
  const [apiKey, setApiKey] = useState('');
  const [oauthResource, setOauthResource] = useState('');
  const [oauthIssuer, setOauthIssuer] = useState('');
  const [oauthScopes, setOauthScopes] = useState('folderforge:read, folderforge:write');
  const [oauthReadScope, setOauthReadScope] = useState('folderforge:read');
  const [oauthWriteScope, setOauthWriteScope] = useState('folderforge:write');
  const [oauthRegistration, setOauthRegistration] = useState('cimd');
  const [credential, setCredential] = useState<OneTimeCredential | null>(null);
  const [optionalConnectionKey, setOptionalConnectionKey] = useState<OneTimeCredential | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [editingProjectFolder, setEditingProjectFolder] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [quickAccessBusy, setQuickAccessBusy] = useState<string | null>(null);
  const [openAiStopBusy, setOpenAiStopBusy] = useState<string | null>(null);
  const [quickStartBusy, setQuickStartBusy] = useState(false);
  // Live browser authority is independent from saved per-instance host grants.
  // The old forwarded tab may read a saved grant but can never use it as owner proof.
  const [signedDashboardOwner, setSignedDashboardOwner] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<{ ids: string[]; single?: string; retry?: boolean } | null>(null);
  const [deleteFailures, setDeleteFailures] = useState<FleetDeleteFailure[]>([]);
  const [deleteRetrySelection, setDeleteRetrySelection] = useState<string[]>([]);
  const [deleteConfirmation, setDeleteConfirmation] = useState('');
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [deleteNotice, setDeleteNotice] = useState<string | null>(null);
  const [recoverTarget, setRecoverTarget] = useState<FleetRuntimeRecoveryTarget | null>(null);
  const [recoverBusy, setRecoverBusy] = useState(false);
  const [recoverError, setRecoverError] = useState<string | null>(null);
  const recoveryInFlight = useRef(false);
  const [ownerSessionVerified, setOwnerSessionVerified] = useState<boolean | null>(null);
  const [grantsByInstance, setGrantsByInstance] = useState<Record<string, 'approved' | 'not_requested' | 'unavailable'>>({});
  const [configFor, setConfigFor] = useState<FleetInstance | null>(null);
  const [authFor, setAuthFor] = useState<FleetInstance | null>(null);
  const [tunnelFor, setTunnelFor] = useState<FleetInstance | null>(null);
  const [openAiFor, setOpenAiFor] = useState<FleetInstance | null>(null);
  const [logsFor, setLogsFor] = useState<FleetInstance | null>(null);
  const [connectId, setConnectId] = useState<string | null>(null);

  const createPortBlocked = portMode === 'custom' &&
    (!signedDashboardOwner || createPort.port === null || createPort.unavailable || createPort.busy);
  const createPortBody = portMode === 'custom' && createPort.port !== null ? { port: createPort.port } : {};
  const updatePortMode = (mode: 'automatic' | 'custom') => {
    setPortMode(mode);
    createPort.setValue('');
    setFormError(null);
  };

  const tunnelByPort = useMemo(() => {
    const map = new Map<number, TunnelRecord>();
    for (const tunnel of tunnels.data?.tunnels ?? []) {
      if (tunnel.publicUrl && (tunnel.state === 'running' || tunnel.state === 'starting')) {
        map.set(tunnel.targetPort, tunnel);
      }
    }
    return map;
  }, [tunnels.data]);

  const provision = async () => {
    if (createPortBlocked) return;
    setFormError(null);
    // The default Full/Danger/token profile is an explicit owner action:
    // reuse the signed Dashboard quickstart so the exact Fleet grant is issued
    // before direct-host startup. Alternate advanced profiles stay on the
    // existing manual/sandbox provisioning path.
    if (
      preset === 'full' && policy === 'danger' &&
      executionProfile === 'inherit' && authMode === 'token'
    ) {
      await quickStart();
      return;
    }
    try {
      const body: Record<string, unknown> = {
        projectPath: path.trim(),
        ...createPortBody,
        toolsPreset: preset,
        policyMode: policy,
        ...(executionProfile === 'inherit' ? {} : { terminalExecution: executionProfile }),
        authMode,
      };
      if (authMode === 'api-key' && apiKey.trim()) body.apiKey = apiKey.trim();
      if (authMode === 'oauth') {
        body.oauth = oauthBody({
          resource: oauthResource,
          issuer: oauthIssuer,
          scopes: oauthScopes,
          readScope: oauthReadScope,
          writeScope: oauthWriteScope,
          clientRegistration: oauthRegistration,
        });
      }
      const result = await api<{
        ok?: boolean;
        data?: { id?: string; token?: string; apiKey?: string };
        error?: string;
      }>('/fleet', { method: 'POST', body });
      if (!result.ok || !result.data?.id) {
        setFormError(result.error ?? 'Provision failed.');
        return;
      }
      if (result.data.token) {
        setCredential({ id: result.data.id, kind: 'token', value: result.data.token, reason: 'created' });
      } else if (result.data.apiKey) {
        setCredential({ id: result.data.id, kind: 'api-key', value: result.data.apiKey, reason: 'created' });
      }
      setPath(defaultRootPath);
      setApiKey('');
      updatePortMode('automatic');
      fleet.reload();
      toast('success', `Provisioned ${result.data.id}`);
    } catch (error) {
      setFormError(error instanceof Error ? error.message : String(error));
    }
  };

  const retryChoices = fleetDeleteRetryChoices(deleteFailures, fleet.data?.instances ?? [], fleet.loading || fleet.error !== null);
  const retrySelectionReady = deleteRetrySelection.length > 0 &&
    deleteRetrySelection.every(id => retryChoices.includes(id));
  const deletePhrase = deleteTarget?.retry ? 'DELETE FAILED FLEETS' :
    deleteTarget?.single ? 'DELETE FLEET' : 'DELETE ALL FLEETS';
  const deleteFleet = async () => {
    if (!deleteTarget || deleteConfirmation !== deletePhrase || !signedDashboardOwner || deleteBusy ||
        (deleteTarget.retry && !retrySelectionReady)) return;
    setDeleteBusy(true);
    setDeleteNotice(null);
    try {
      const selection = deleteTarget.retry ? deleteRetrySelection : deleteTarget.ids;
      const result = deleteTarget.retry
        ? await retryFleetDeletion(selection,
          async () => (await api<{ instances: FleetInstance[] }>('/fleet', {
            sensitive: true, headers: { 'cache-control': 'no-cache, no-store' },
          })).instances,
          id => api<FleetDeleteResponse>(`/fleet/${encodeURIComponent(id)}/delete`, {
            method: 'POST', sensitive: true, body: { id, confirmation: 'DELETE FLEET' },
          }))
        : await api<FleetDeleteResponse>(
          deleteTarget.single ? `/fleet/${encodeURIComponent(deleteTarget.single)}/delete` : '/fleet/delete-all',
          {
            method: 'POST', sensitive: true,
            body: {
              ...(deleteTarget.single ? { id: deleteTarget.single } : { ids: selection }),
              confirmation: deleteConfirmation,
            },
          },
        );
      setCredential(value => value && result.deleted.includes(value.id) ? null : value);
      setOptionalConnectionKey(value => value && result.deleted.includes(value.id) ? null : value);
      setDeleteFailures(previous => [
        ...previous.filter(failure => !selection.includes(failure.id)),
        ...result.failed,
      ]);
      const verified = !('ok' in result) || result.ok === true;
      if (verified && result.deleted.length === selection.length && result.failed.length === 0 &&
          selection.every(id => result.deleted.includes(id))) {
        toast('success', deleteTarget.single ? 'Fleet deleted' : `Deleted ${result.deleted.length} Fleets`);
      } else {
        const remaining = 'remaining' in result && Array.isArray(result.remaining) ? `; ${result.remaining.length} remaining` : '';
        setDeleteNotice(`Deleted ${result.deleted.length}${remaining}; ${result.failed.length} failed or not verified.`);
      }
    } catch (error) {
      setDeleteNotice(error instanceof Error ? error.message : String(error));
    } finally {
      setDeleteBusy(false);
      setDeleteTarget(null);
      setDeleteConfirmation('');
      setDeleteRetrySelection([]);
      fleet.reload();
      tunnels.reload();
    }
  };

  const recoverFleetRuntime = async () => {
    if (!recoverTarget || recoveryInFlight.current || deleteBusy || action.busy) return;
    const current = fleet.data?.instances.find(instance => instance.id === recoverTarget.id);
    const observed = current && fleetRuntimeRecoveryTarget(current, signedDashboardOwner, !fleet.loading && fleet.error === null);
    if (!observed || observed.expectedPort !== recoverTarget.expectedPort) {
      setRecoverError('The Fleet state changed or could not be refreshed. Review its current state before trying again.');
      return;
    }
    recoveryInFlight.current = true;
    setRecoverBusy(true);
    setRecoverError(null);
    try {
      const headers = await resolveOwnerHeaders();
      const result = await api<{ ok?: boolean; data?: FleetInstance; error?: string }>(
        `/fleet/${encodeURIComponent(recoverTarget.id)}/recover`,
        { method: 'POST', sensitive: true, headers, body: { expectedPort: recoverTarget.expectedPort } },
      );
      const outcome = fleetRuntimeRecoveryOutcome(result, recoverTarget);
      if (outcome.kind === 'success') {
        setRecoverTarget(null);
        toast('success', outcome.message);
      } else setRecoverError(outcome.message);
    } catch (error) {
      const code = error instanceof Error && 'code' in error && typeof error.code === 'string'
        ? error.code : undefined;
      setRecoverError(fleetRuntimeRecoveryFailure(code));
    } finally {
      // Only GET /fleet may update the controls. A response or local assumption
      // never clears a lease or promotes cached state to recovered.
      fleet.reload();
      tunnels.reload();
      recoveryInFlight.current = false;
      setRecoverBusy(false);
    }
  };

  const quickStart = async () => {
    if (createPortBlocked) return;
    if (ownerSessionVerified !== true) {
      setFormError('Open the signed Dashboard link printed by control start. If the running Dashboard has no token, use control auth token from its project after saving work.');
      return;
    }
    const projectPath = path.trim();
    if (!projectPath) return;
    setFormError(null);
    setQuickStartBusy(true);
    try {
      // Recheck privileged Dashboard auth (or a preexisting SSH owner lease).
      const headers = await resolveOwnerHeaders();
      const created = await api<{
        ok: boolean;
        data?: { id: string; token: string;
          activation: { status: 'start_requested' | 'failed'; message?: string } };
        error?: string;
      }>('/fleet/quickstart', {
        method: 'POST',
        sensitive: true,
        headers,
        body: { projectPath, ...createPortBody },
      });
      if (!created.ok || !created.data?.id) {
        throw new Error(created.error ?? 'Fleet quickstart failed');
      }
      setOptionalConnectionKey({
        id: created.data.id, kind: 'token', value: created.data.token, reason: 'created',
      });
      setPath(defaultRootPath);
      updatePortMode('automatic');
      fleet.reload();
      if (created.data.activation.status === 'failed') {
        toast('error', 'Fleet configured with full AI access, but startup failed: ' +
          (created.data.activation.message ?? 'Inspect Fleet status'));
      } else {
        toast('success', 'Full AI Fleet created and startup requested. Check health before use.');
      }
    } catch (error) {
      setFormError(error instanceof Error ? error.message : String(error));
      // A failed profile activation can leave a safely sandboxed Fleet.
      // Refresh the list rather than hiding a partially completed operation.
      fleet.reload();
    } finally {
      setQuickStartBusy(false);
    }
  };

  const call = async (endpoint: string, body: unknown, label?: string) => {
    const ok = await action.run(endpoint, body);
    if (ok) {
      fleet.reload();
      tunnels.reload();
      if (label) toast('success', label);
    }
    return ok;
  };

  const stopOpenAi = async (instance: FleetInstance) => {
    if (openAiStopBusy !== null) return;
    setOpenAiStopBusy(instance.id);
    try {
      const result = await api<{ ok?: boolean; data?: FleetInstance; error?: string }>(
        `/fleet/${encodeURIComponent(instance.id)}/openai-tunnel/stop`, { method: 'POST' },
      );
      const notice = openAiTunnelStopToast(instance.id, result);
      toast(notice.kind, notice.message);
    } catch (error) {
      toast('error', error instanceof Error ? error.message : String(error));
    } finally {
      fleet.reload();
      tunnels.reload();
      setOpenAiStopBusy(null);
    }
  };

  const fleetLifecycle = async (
    instance: FleetInstance, lifecycle: 'start' | 'restart' | 'stop',
  ) => {
    const endpoint = `/fleet/${encodeURIComponent(instance.id)}/${lifecycle}`;
    if (lifecycle === 'stop' || instance.terminalExecution !== 'trusted-host') {
      await call(endpoint, undefined, `${instance.id} ${lifecycle} requested`);
      return;
    }
    setQuickAccessBusy(instance.id);
    try {
      const headers = await resolveOwnerHeaders();
      await api(endpoint, {
        method: 'POST', sensitive: true, headers,
      });
      fleet.reload();
      toast('success', `${instance.id} ${lifecycle} requested; check runtime readiness.`);
    } catch (error) {
      toast('error', error instanceof Error ? error.message : String(error));
    } finally {
      setQuickAccessBusy(null);
    }
  };

  const enableFullAiAccess = async (instance: FleetInstance) => {
    setQuickAccessBusy(instance.id);
    try {
      const headers = await resolveOwnerHeaders();
      const outcome = await api<{
        status: 'persisted';
        credential?: { kind: 'token'; value: string };
        activation?: { status: 'start_requested' | 'not_started' | 'failed'; message?: string };
      }>(`/fleet/${encodeURIComponent(instance.id)}/one-click-trusted-host`, {
        method: 'POST',
        sensitive: true,
        headers,
        body: { toolsPreset: 'full', policyMode: 'danger', terminalExecution: 'trusted-host' },
      });
      if (outcome.credential?.kind === 'token') {
        // The MCP child already has a protected 0600 token file. Do not
        // interrupt a successful one-click flow with a copy-key modal.
        // Offer the optional one-time view for advanced external clients.
        setOptionalConnectionKey({
          id: instance.id, kind: 'token', value: outcome.credential.value,
          reason: 'created',
        });
      }
      setGrantsByInstance(previous => ({ ...previous, [instance.id]: 'approved' }));
      fleet.reload();
      if (outcome.activation?.status === 'failed') {
        toast('error', 'Access saved, but AI could not start automatically: ' +
          (outcome.activation.message ?? 'Please inspect instance status.'));
      } else {
        toast('success', outcome.activation?.status === 'start_requested'
          ? 'Access saved and AI startup requested. Check instance status for readiness.'
          : 'Access saved. The running service may need a controlled restart.');
      }
    } catch (error) {
      toast('error', error instanceof Error ? error.message : String(error));
    } finally {
      setQuickAccessBusy(null);
    }
  };

  const disableFullAiAccess = async (instance: FleetInstance) => {
    setQuickAccessBusy(instance.id);
    try {
      const headers = await resolveOwnerHeaders();
      const disabled = await api<{ status: 'revoked'; stopAffected?: boolean }>(
        `/fleet/${encodeURIComponent(instance.id)}/one-click-trusted-host`, {
          method: 'DELETE', sensitive: true,
          headers,
        },
      );
      if (disabled.status !== 'revoked') throw new Error('Permission revocation was not confirmed.');
      setGrantsByInstance(previous => ({ ...previous, [instance.id]: 'not_requested' }));
      fleet.reload();
      toast('success', disabled.stopAffected
        ? 'AI access revoked. A running process is being stopped; check its final status.'
        : 'AI access revoked. Future host execution is blocked.');
    } catch (error) {
      toast('error', error instanceof Error ? error.message : String(error));
    } finally {
      setQuickAccessBusy(null);
    }
  };

  const rotate = async (instance: FleetInstance) => {
    try {
      const result = await api<{
        ok?: boolean;
        data?: { credential?: string; kind?: 'token' | 'api-key' };
        error?: string;
      }>(`/fleet/${encodeURIComponent(instance.id)}/rotate-credential`, { method: 'POST' });
      if (result.ok && result.data?.credential && result.data.kind) {
        setCredential({
          id: instance.id,
          kind: result.data.kind,
          value: result.data.credential,
          reason: 'rotated',
        });
        fleet.reload();
      } else {
        toast('error', result.error ?? 'Credential rotation failed');
      }
    } catch (error) {
      toast('error', error instanceof Error ? error.message : String(error));
    }
  };

  const instances = fleet.data?.instances ?? [];
  const portEditorInstance = instances.find(instance => instance.id === portEditId);
  useEffect(() => {
    if (portEditId && !portEditorInstance && fleet.data && fleet.error === null) setPortEditId(null);
  }, [portEditId, portEditorInstance, fleet.data, fleet.error]);

  const portEditBlockedReason = (instance: FleetInstance) => fleetPortEditBlockReason(instance, {
    signedDashboardOwner,
    fleetObserved: fleet.data !== null && fleet.error === null,
    tunnels: tunnels.error === null ? tunnels.data?.tunnels : undefined,
  });

  // Start on the server's already-allowed folder. New users should not need
  // to know a Unix path or open Browse just to create their first AI Fleet.
  const [defaultRootPath, setDefaultRootPath] = useState('');
  const [osRootOptions, setOsRootOptions] = useState<string[]>([]);
  const [homeDirOption, setHomeDirOption] = useState('');

  // Default Fleet opens the host OS root directory (C:\ on Windows, / on Linux & macOS)
  // whenever governed by the control plane, falling back to the primary allowed root.
  useEffect(() => {
    let mounted = true;
    void api<{
      path?: string;
      osRoot?: string;
      osRoots?: string[];
      defaultFleetPath?: string;
      home?: string;
    }>('/fs/browse', {
      method: 'POST', sensitive: true, body: {},
    }).then(result => {
      if (!mounted) return;
      const preferred = (result.defaultFleetPath ?? result.osRoot ?? result.path ?? '').trim();
      if (Array.isArray(result.osRoots)) {
        setOsRootOptions(result.osRoots.filter((r): r is string => typeof r === 'string' && r.trim().length > 0));
      } else if (typeof result.osRoot === 'string' && result.osRoot.trim()) {
        setOsRootOptions([result.osRoot.trim()]);
      }
      if (typeof result.home === 'string' && result.home.trim()) {
        setHomeDirOption(result.home.trim());
      }
      if (preferred) {
        setDefaultRootPath(preferred);
        setPath(current => current.trim() ? current : preferred);
      } else {
        // No governable default: show the picker rather than a dead-end button.
        setEditingProjectFolder(true);
      }
    }).catch(() => {
      // Keep manual path/Browse available if the optional default cannot load.
      if (mounted) setEditingProjectFolder(true);
    });
    return () => { mounted = false; };
  }, []);

  useEffect(() => {
    let active = true;
    const refreshOwnerSession = () => {
      // One-click mode requires a real authenticated Dashboard admin credential,
      // not a tokenless forwarded port. Keep older verified SSH sessions working.
      void api<{ ready: boolean }>('/fleet/owner-capability', { sensitive: true })
        .then(async status => {
          if (active) setSignedDashboardOwner(status.ready);
          if (status.ready) return true;
          const ssh = await api<{ verified: boolean }>(
            '/operator/ssh-session/status', { sensitive: true },
          ).catch(() => ({ verified: false }));
          return ssh.verified === true;
        })
        .then(ready => { if (active) setOwnerSessionVerified(ready); })
        .catch(() => { if (active) { setOwnerSessionVerified(false); setSignedDashboardOwner(false); } });
    };
    refreshOwnerSession();
    const interval = setInterval(refreshOwnerSession, 15_000);
    return () => { active = false; clearInterval(interval); };
  }, []);

  useEffect(() => {
    const records = fleet.data?.instances ?? [];
    let cancelled = false;
    void Promise.all(records.map(async record => {
      try {
        const result = await api<{ status: string }>(
          `/fleet/${encodeURIComponent(record.id)}/one-click-trusted-host`,
          { sensitive: true },
        );
        return { id: record.id, grant: result.status === 'approved'
          ? 'approved' as const : 'not_requested' as const };
      } catch {
        return { id: record.id, grant: 'unavailable' as const };
      }
    })).then(results => {
      if (cancelled) return;
      setGrantsByInstance(Object.fromEntries(
        results.map(result => [result.id, result.grant]),
      ));
    });
    return () => { cancelled = true; };
  }, [fleet.data?.instances]);

  const deepLinkedRef = useRef(false);
  useEffect(() => {
    if (deepLinkedRef.current || instances.length === 0 || typeof window === 'undefined') return;
    const params = new URLSearchParams(window.location.search);
    const wantConnect = params.get('connect');
    const wantAuth = params.get('auth');
    if (wantConnect && instances.some(i => i.id === wantConnect)) {
      deepLinkedRef.current = true;
      setConnectId(wantConnect);
    } else if (wantAuth) {
      const target = instances.find(i => i.id === wantAuth);
      if (target) {
        deepLinkedRef.current = true;
        setAuthFor(target);
      }
    }
  }, [instances]);

  // Keep the selection, not a cached configuration, across independent polls.
  const connectFor = instances.find(instance => instance.id === connectId);
  useEffect(() => {
    if (connectId && !connectFor) setConnectId(null);
  }, [connectId, connectFor]);
  // A failed poll retains old data. Suppress setup links, not the tunnel record
  // that still prevents offering a second Cloudflare action.
  const canShowPublicUrl = (instance: FleetInstance) =>
    fleet.error === null && tunnels.error === null && (instance.authMode !== 'none' || instance.allowPublicNoAuth === true);
  const connectionTunnel = connectFor && canShowPublicUrl(connectFor) ? tunnelByPort.get(connectFor.port) : undefined;
  const oauthMissing = authMode === 'oauth' && (!oauthResource.trim() || !oauthIssuer.trim());

  return (
    <div className="grid gap-6 min-w-0">
      <PageHeader
        title="Fleet"
        subtitle={tx(
          'Khởi tạo và vận hành máy chủ MCP riêng cho từng thư mục trên máy, kèm quyền bảo mật và cổng HTTPS độc lập.',
          'Provision and operate one governed MCP server per folder, with independent authentication and exposure choices.',
        )}
      />

      <Card
        title={tx('Khởi tạo Máy trạm AI (Fleet)', 'Create an AI Fleet')}
        hint={tx(
          'Mặc định mở thẳng thư mục gốc của máy (C:\\ trên Windows, / trên Linux & macOS)',
          'Default workspace targets the OS root (C:\\ on Windows, / on Linux & macOS). Host access is scoped per Fleet.',
        )}
      >
        <div className="rounded-[8px] border border-border/70 bg-well/80 p-4">
          <div className="mb-3">
            <h2 className="m-0 text-sm font-semibold text-fg">
              {tx('Khởi chạy nhanh 1-Chạm — Đủ toàn bộ công cụ cho AI', 'Vibe coding — quick start')}
            </h2>
            <p className="mt-1 text-xs text-secondary leading-relaxed">
              {tx(
                'Tự động cấp máy chủ MCP có khoá bảo mật, mở trọn bộ công cụ trên máy mà không cần cài Docker hay duyệt lắt nhắt từng lệnh. Quy tắc chống lệnh phá hoại và nhật ký Audit luôn được bảo vệ.',
                'One action creates a token-secured MCP with full tools, autonomous danger policy and trusted-host execution, then requests startup. No Docker installation or per-tool approval. OS permissions, allowed folders, hard command denies and audit still apply.',
              )}
            </p>
          </div>
          <div className="grid gap-3 lg:grid-cols-[minmax(0,1fr)_auto] lg:items-end">
            <div className="grid min-w-0 gap-2">
              <div className="flex min-w-0 flex-wrap items-center justify-between gap-3 rounded-[6px] border border-border/70 bg-panel px-3.5 py-2.5">
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <p className="m-0 text-xs font-medium text-secondary">
                      AI workspace (Default: OS Root)
                    </p>
                    {osRootOptions.map((rootOpt) => (
                      <Button
                        key={rootOpt}
                        size="sm"
                        variant={path.trim() === rootOpt ? 'primary' : 'subtle'}
                        onClick={() => setPath(rootOpt)}
                        title={`Select OS Root ${rootOpt}`}
                      >
                        {rootOpt === '/' ? 'OS Root (/)' : `OS Root (${rootOpt})`}
                      </Button>
                    ))}
                    {homeDirOption && homeDirOption !== path.trim() ? (
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={() => setPath(homeDirOption)}
                        title={`Select Home (${homeDirOption})`}
                      >
                        {tx('Thư mục cá nhân (~)', 'Home (~)')}
                      </Button>
                    ) : null}
                  </div>
                  <p className="mt-1 break-all font-mono text-xs text-fg" data-visual-dynamic-path>
                    {path.trim() || defaultRootPath || tx('Chưa chọn thư mục', 'No project folder selected')}
                  </p>
                </div>
                <Button variant="subtle" onClick={() => setEditingProjectFolder(!editingProjectFolder)}>
                  {editingProjectFolder
                    ? tx('Dùng thư mục đã chọn', 'Use selected folder')
                    : tx('Đổi thư mục khác', 'Change folder')}
                </Button>
              </div>
              {editingProjectFolder ? (
                <Field label={tx('Đường dẫn thư mục', 'Project folder')}>
                  <div className="flex gap-2">
                    <Input
                      value={path}
                      onChange={(event) => setPath(event.target.value)}
                      placeholder={defaultRootPath || '/'}
                      aria-label="Folder path to provision"
                    />
                    <Button
                      variant="subtle"
                      title="Browse folders on this machine"
                      onClick={() => setPickerOpen(true)}
                    >
                      <FolderSearch size={14} aria-hidden /> {tx('Duyệt tìm', 'Browse')}
                    </Button>
                  </div>
                </Field>
              ) : null}
            </div>
            <Button
              variant={ownerSessionVerified === false ? 'subtle' : 'primary'}
              busy={quickStartBusy}
              disabled={!path.trim() || quickStartBusy || ownerSessionVerified === null || createPortBlocked}
              onClick={() => void quickStart()}
            >
              <ShieldCheck size={14} aria-hidden />
              {ownerSessionVerified === false
                ? tx('Cần mở bằng link Chủ máy (Signed Link)', 'Secure Dashboard access required')
                : ownerSessionVerified === null
                  ? tx('Đang kiểm tra phiên…', 'Checking owner session…')
                  : tx('Tạo & Chạy Máy Trạm AI Ngay', 'Create & Start AI Fleet')}
            </Button>
          </div>
          {signedDashboardOwner || portMode === 'custom' ? (
            <FleetCreatePort
              mode={portMode}
              draft={createPort}
              onModeChange={updatePortMode}
              disabled={quickStartBusy || action.busy}
              canCheck={signedDashboardOwner}
            />
          ) : null}
          {ownerSessionVerified === false ? (
            <p className="mt-2 mb-0 text-xs text-muted">
              {tx(
                'Hãy mở Dashboard thông qua đường dẫn có chữ ký bảo mật được in trên cửa sổ khởi chạy FolderForge để tạo mới hoặc xoá Fleet.',
                'Open the signed Dashboard link provided by the VPS owner. No VS Code extension or per-command approval is needed.',
              )}
            </p>
          ) : null}
        </div>

        <details className="mt-3 rounded-[6px] border border-border-soft px-3.5 py-3">
          <summary className="cursor-pointer text-xs font-medium text-secondary hover:text-fg">
            {tx(
              'Nâng cao: Tuỳ chỉnh thủ công (Sandbox/Docker, bộ công cụ, chính sách, kiểu xác thực)',
              'Advanced: manual Fleet setup (sandbox/Docker, preset, policy, authentication)',
            )}
          </summary>
          <div className="mt-3 grid gap-3 md:grid-cols-3 md:items-end">
            <Field label={tx('Bộ công cụ (Preset)', 'Tool preset')}>
              <Select value={preset} onChange={(event) => setPreset(event.target.value)} aria-label="Tool preset">
                {PRESETS.map((value) => (
                  <option key={value} value={value}>
                    {value}
                  </option>
                ))}
              </Select>
            </Field>
            <Field label={tx('Chế độ chính sách', 'Policy mode')}>
              <Select value={policy} onChange={(event) => setPolicy(event.target.value)} aria-label="Policy mode">
                {POLICIES.map((value) => (
                  <option key={value} value={value}>
                    {value}
                  </option>
                ))}
              </Select>
            </Field>
            <Field label={tx('Xác thực', 'Authentication')}>
              <Select
                value={authMode}
                onChange={(event) => setAuthMode(event.target.value as FleetAuthMode)}
                aria-label="Authentication mode"
              >
                {AUTH_MODES.map((value) => (
                  <option key={value} value={value}>
                    {authLabel(value)}
                  </option>
                ))}
              </Select>
            </Field>
          </div>
          <div className="mt-3 max-w-xl">
            <Field label={tx('Môi trường thực thi Terminal', 'Terminal execution')}>
              <Select
                value={executionProfile}
                onChange={(event) => setExecutionProfile(event.target.value)}
                aria-label="Terminal execution for new MCP"
              >
                <option value="inherit">Default (inherit operator host opt-in)</option>
                <option value="sandbox-required">Require sandbox in danger mode</option>
                <option value="trusted-host">Trusted host (authenticated Dashboard owner)</option>
              </Select>
            </Field>
            {executionProfile === 'trusted-host' ? (
              <Banner tone="warn">
                Host processes run as the FolderForge OS account. Existing runtime consent gates
                and hard-deny rules still apply.
              </Banner>
            ) : null}
          </div>
          {authMode === 'api-key' ? (
            <div className="mt-3 max-w-xl">
              <Field label="API key (optional)">
                <Input
                  type="password"
                  value={apiKey}
                  onChange={(event) => setApiKey(event.target.value)}
                  placeholder="Leave blank to generate an API key"
                  aria-label="Optional API key"
                />
              </Field>
            </div>
          ) : null}
          {authMode === 'oauth' ? (
            <div className="mt-3 grid gap-3 md:grid-cols-2">
              <Field label="OAuth resource / audience">
                <Input value={oauthResource} onChange={(event) => setOauthResource(event.target.value)} />
              </Field>
              <Field label="Authorization issuer">
                <Input value={oauthIssuer} onChange={(event) => setOauthIssuer(event.target.value)} />
              </Field>
              <Field label="Scopes">
                <Input value={oauthScopes} onChange={(event) => setOauthScopes(event.target.value)} />
              </Field>
              <Field label="Client registration">
                <Select value={oauthRegistration} onChange={(event) => setOauthRegistration(event.target.value)}>
                  <option value="cimd">CIMD</option>
                  <option value="dcr">DCR</option>
                  <option value="predefined">Predefined</option>
                </Select>
              </Field>
              <Field label="Read scope">
                <Input value={oauthReadScope} onChange={(event) => setOauthReadScope(event.target.value)} />
              </Field>
              <Field label="Write scope">
                <Input value={oauthWriteScope} onChange={(event) => setOauthWriteScope(event.target.value)} />
              </Field>
            </div>
          ) : null}
          {authMode === 'none' ? (
            <Banner tone="warn">No-auth MCP instances stay loopback-only; tunnel exposure requires authentication.</Banner>
          ) : null}
          <p className="mt-3 text-xs text-muted">
            The default Full + Danger + bearer-token profile uses Dashboard owner access and direct-host startup.
            Other selections use manual provisioning; owner access can be enabled on the Fleet afterward.
          </p>
          <div className="mt-3">
            <Button
              variant="subtle"
              disabled={!path.trim() || oauthMissing || action.busy || quickStartBusy || createPortBlocked}
              busy={action.busy || quickStartBusy}
              onClick={() => void provision()}
            >
              {tx('Khởi tạo thủ công', 'Provision manually')}
            </Button>
          </div>
        </details>
        <ErrorNote message={formError ?? fleet.error} />
      </Card>

      <div>
        <div className="mb-3 flex items-center justify-between gap-4">
          <h2 className="m-0 text-xs font-semibold uppercase tracking-[0.08em] text-secondary">
            {tx('Danh sách Máy trạm đang quản lý', 'Instances')}
          </h2>
          <div className="flex flex-wrap items-center justify-end gap-2">
            <span className="font-mono text-xs text-muted">{instances.length} provisioned</span>
            {instances.length > 0 ? (
              <Button
                variant="danger"
                size="sm"
                disabled={!signedDashboardOwner || fleet.loading || deleteBusy || recoverBusy}
                title={signedDashboardOwner ? 'Delete all Fleet instances' : 'Open the signed Dashboard link to delete Fleets'}
                onClick={() => {
                  setDeleteTarget({ ids: instances.map((instance) => instance.id) });
                  setDeleteConfirmation('');
                  setDeleteNotice(null);
                }}
              >
                <Trash2 size={14} /> {tx('Xoá tất cả Fleet', 'Delete all Fleets')}
              </Button>
            ) : null}
          </div>
        </div>
        {fleet.loading ? (
          <SkeletonRows rows={2} />
        ) : instances.length === 0 ? (
          <Card>
            <EmptyState
              icon={<Boxes size={22} />}
              title={tx('Chưa có máy trạm nào được tạo', 'Nothing provisioned yet')}
              hint={tx(
                'Chọn một thư mục phía trên và bấm Tạo & Chạy Máy Trạm AI Ngay.',
                'Choose a folder, policy, tool preset, and authentication mode above.',
              )}
            />
          </Card>
        ) : (
          <div className={cx('grid gap-4', instances.length > 1 ? 'xl:grid-cols-2' : 'grid-cols-1')}>
            {instances.map((instance) => {
              const tunnel = tunnelByPort.get(instance.port);
              const openAi = openAiTunnelUiState(instance);
              const stopBusy = openAiStopBusy === instance.id;
              const needsOwnerVerification = ownerSessionVerified === false;
              const portBlocked = portEditBlockedReason(instance);
              const canRecover = fleetRuntimeRecoveryTarget(
                instance,
                signedDashboardOwner,
                !fleet.loading && fleet.error === null,
              );
              const tunnelLabel =
                tunnel?.authSource === 'connector-token'
                  ? 'cloudflare-connector'
                  : tunnel?.provider ?? (tunnel?.kind === 'named' ? 'cloudflare-dns' : 'cloudflare');
              const friendlyTitle =
                instance.name && instance.name.trim().length > 0
                  ? instance.name
                  : instance.projectPath === '/'
                    ? 'Máy tính của tôi (/)'
                    : instance.projectPath;

              return (
                <div
                  key={instance.id}
                  className="grid gap-3.5 rounded-[8px] border border-border/80 border-l-2 border-l-accent bg-panel p-5 shadow-card min-w-0"
                >
                  <div className="flex min-w-0 flex-wrap items-start justify-between gap-3">
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <strong className="font-display text-base font-semibold text-fg">
                          {friendlyTitle}
                        </strong>
                        <StatePill value={instance.state} />
                        <span className="rounded-[4px] bg-well px-2 py-0.5 font-mono text-[11px] text-muted">
                          {instance.id}
                        </span>
                        {openAi.stopping ? (
                          <StatePill value="stopping" />
                        ) : openAi.canStop ? (
                          <StatePill value="openai-tunnel" />
                        ) : null}
                        {instance.state === 'running' && instance.leaseId ? (
                          <StatePill value={`lease ${instance.leaseId.replace(/^lse_/, '').slice(0, 8)}`} />
                        ) : null}
                      </div>
                      <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-muted">
                        <span>{tx('Thư mục:', 'Folder:')}</span>
                        <Code className="text-secondary" title={instance.projectPath}>
                          {instance.projectPath}
                        </Code>
                      </div>
                    </div>
                    <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                      {instance.state === 'running' ? (
                        <>
                          <Button size="sm" disabled={action.busy} onClick={() => void fleetLifecycle(instance, 'stop')}>
                            {tx('Tạm dừng', 'Stop')}
                          </Button>
                          <Button
                            size="sm"
                            disabled={action.busy || openAi.blocksStart || stopBusy}
                            onClick={() => void fleetLifecycle(instance, 'restart')}
                          >
                            {tx('Khởi động lại', 'Restart')}
                          </Button>
                        </>
                      ) : (
                        <Button
                          size="sm"
                          variant="primary"
                          disabled={action.busy || instance.state === 'starting' || openAi.blocksStart || stopBusy}
                          title={openAi.blocksStart ? 'Verify the OpenAI tunnel supervisor has stopped first' : undefined}
                          onClick={() => void fleetLifecycle(instance, 'start')}
                        >
                          Start local
                        </Button>
                      )}
                      <Button
                        variant="ghost"
                        size="sm"
                        className="text-danger hover:text-danger"
                        disabled={!signedDashboardOwner || deleteBusy || action.busy || recoverBusy}
                        title={signedDashboardOwner ? 'Delete only this Fleet' : 'Open the signed Dashboard link to delete Fleets'}
                        onClick={() => {
                          setDeleteTarget({ ids: [instance.id], single: instance.id });
                          setDeleteConfirmation('');
                          setDeleteNotice(null);
                        }}
                      >
                        <Trash2 size={14} aria-hidden /> {tx('Xoá Fleet', 'Delete Fleet')}
                        <span className="sr-only"> {instance.id}</span>
                      </Button>
                    </div>
                  </div>

                  <div className="grid grid-cols-1 gap-2 rounded-[6px] bg-well/80 p-3.5 text-xs sm:grid-cols-2 lg:grid-cols-3">
                    <div className="grid gap-0.5 min-w-0">
                      <span className="text-[11px] text-muted">Endpoint</span>
                      <Code className="truncate">http://127.0.0.1:{instance.port}/mcp</Code>
                    </div>
                    {signedDashboardOwner ? (
                      <div className="grid gap-0.5 min-w-0">
                        <span className="text-[11px] text-muted">{tx('Cổng nội bộ', 'MCP port')}</span>
                        <div className="flex min-w-0 flex-wrap items-center gap-2">
                          <Code>{instance.port}</Code>
                          <Button
                            size="sm"
                            variant="ghost"
                            disabled={portBlocked !== null}
                            title={portBlocked ?? 'Edit the loopback MCP port'}
                            onClick={() => setPortEditId(instance.id)}
                          >
                            {tx('Đổi cổng', 'Edit MCP port')}
                          </Button>
                          {canRecover ? (
                            <Button
                              size="sm"
                              variant="ghost"
                              disabled={recoverBusy || deleteBusy || action.busy}
                              onClick={() => {
                                setRecoverTarget(canRecover);
                                setRecoverError(null);
                              }}
                            >
                              Recover Fleet runtime<span className="sr-only"> {instance.id}</span>
                            </Button>
                          ) : null}
                        </div>
                      </div>
                    ) : null}
                    <div className="grid gap-0.5 min-w-0">
                      <span className="text-[11px] text-muted">{tx('Xác thực', 'Authentication')}</span>
                      <Code>{authLabel(instance.authMode)}</Code>
                    </div>
                    <div className="grid gap-0.5 min-w-0">
                      <span className="text-[11px] text-muted">{tx('Bộ công cụ', 'Tool preset')}</span>
                      <Code>{instance.toolsPreset}</Code>
                    </div>
                    <div className="grid gap-0.5 min-w-0">
                      <span className="text-[11px] text-muted">{tx('Chế độ chính sách', 'Policy mode')}</span>
                      <div className="flex flex-wrap items-center gap-1.5">
                        <Code>{instance.policyMode}</Code>
                        {instance.policyMode === 'danger' ? (
                          <span className="text-[11px] text-accent font-medium">
                            · {tx('bảo vệ chống xoá phá hoại bật', 'hard denies enforced')}
                          </span>
                        ) : null}
                      </div>
                    </div>
                    <div className="grid gap-0.5 min-w-0">
                      <span className="text-[11px] text-muted">{tx('Tự chạy lại khi ngắt', 'Auto-restart')}</span>
                      <div>
                        <Button
                          size="sm"
                          variant={instance.autoRestart ? 'primary' : 'subtle'}
                          className="w-fit"
                          disabled={action.busy}
                          onClick={() =>
                            void call(`/fleet/${encodeURIComponent(instance.id)}/auto-restart`, {
                              enabled: !instance.autoRestart,
                            })
                          }
                        >
                          {instance.autoRestart ? tx('Đang bật', 'on') : tx('Đang tắt', 'off')}
                        </Button>
                      </div>
                    </div>
                  </div>

                  {instance.oauth ? (
                    <div className="rounded-[4px] border border-border-soft px-2.5 py-2 text-xs">
                      <span className="text-muted">OAuth resource: </span><Code>{instance.oauth.resource}</Code>
                    </div>
                  ) : null}
                  {instance.state === 'failed' && instance.lastError ? (
                    <div className="rounded-[4px] border border-danger-border bg-danger-surface px-2.5 py-2 text-xs text-danger-soft">
                      <span className="font-medium">Last error: </span>{instance.lastError}
                    </div>
                  ) : null}
                  {openAi.stopping ? (
                    <Banner tone="warn">OpenAI tunnel termination unverified. Retry Stop OpenAI before starting another runtime.</Banner>
                  ) : null}
                  {instance.openAiTunnel?.lastError ? (
                    <div className="rounded-[4px] border border-danger-border bg-danger-surface px-2.5 py-2 text-xs text-danger-soft">
                      <span className="font-medium">OpenAI tunnel: </span>{instance.openAiTunnel.lastError}
                    </div>
                  ) : null}
                  {tunnel?.publicUrl && canShowPublicUrl(instance) ? (
                    <div className="grid gap-2 rounded-[6px] border border-info-border bg-info-surface px-3 py-2.5 text-xs min-w-0">
                      <div className="flex flex-wrap items-center justify-between gap-2 min-w-0">
                        <div className="min-w-0 flex flex-wrap items-center gap-1.5">
                          <span className="text-muted">Public tunnel ({tunnelLabel}): </span>
                          <a href={`${tunnel.publicUrl}/mcp`} target="_blank" rel="noreferrer" className="break-all font-mono text-blue hover:underline">
                            {tunnel.publicUrl}/mcp
                          </a>
                          {tunnel.dnsUpserted ? (
                            <span className="rounded-[2px] border border-accent-border bg-accent-surface px-1.5 py-0.5 font-mono text-[9px] font-semibold uppercase text-accent">
                              CNAME UPSERTED
                            </span>
                          ) : null}
                        </div>
                        <div className="flex flex-wrap gap-1.5">
                          <Button
                            size="sm"
                            variant="primary"
                            onClick={() => setConnectId(instance.id)}
                          >
                            <Plug size={11} aria-hidden /> Web AI / OAuth 2.0
                          </Button>
                          <Button
                            size="sm"
                            variant="subtle"
                            onClick={() => {
                              void navigator.clipboard
                                .writeText(`${tunnel.publicUrl!.replace(/\/+$/, '')}/mcp`)
                                .then(() => toast('success', 'Copied public MCP URL'))
                                .catch(() => toast('error', 'Failed to copy MCP URL'));
                            }}
                          >
                            <Copy size={11} aria-hidden /> Copy MCP URL
                          </Button>
                          {tunnel.state !== 'stopped' ? (
                            <Button
                              size="sm"
                              variant="danger"
                              disabled={action.busy}
                              onClick={() =>
                                void action
                                  .run(`/tunnels/${encodeURIComponent(tunnel.id)}/stop`)
                                  .then((ok) => {
                                    if (ok) {
                                      tunnels.reload();
                                      toast('success', `${tunnel.id} stop requested`);
                                    }
                                  })
                              }
                            >
                              {tunnel.state === 'stopping' ? 'Retry stop' : 'Stop tunnel'}
                            </Button>
                          ) : null}
                        </div>
                      </div>
                      {instance.state !== 'running' ? (
                        <div className="rounded-[4px] border border-warn-border bg-warn-surface px-2.5 py-1.5 text-warn">
                          <strong>Chú ý:</strong> Máy chủ Fleet hiện đang <strong>{instance.state}</strong> — hãy bấm <strong>Start local</strong> bên trên để link Public Tunnel hoạt động!
                        </div>
                      ) : null}
                    </div>
                  ) : null}
                  {instance.openAiTunnel ? (
                    <div className="rounded-[4px] border border-info-border bg-info-surface px-2.5 py-2 text-xs">
                      <span className="text-muted">OpenAI tunnel: </span><Code>{instance.openAiTunnel.tunnelId}</Code>
                      <span className="ml-2 text-muted">mode: {instance.openAiTunnel.oauth ? 'OAuth' : 'static token'}</span>
                      <p className="mb-0 mt-1 text-muted">Supervisor state: {secureTunnelSupervisorLabel(instance)}.</p>
                    </div>
                  ) : null}

                  {needsOwnerVerification ? (
                    <div className="text-xs text-muted">
                      {tx(
                        'Mở Dashboard qua đường dẫn chủ máy (Signed Link) để chỉnh sửa quyền thực thi nâng cao của Fleet này.',
                        'Open the signed Dashboard owner link to manage this Fleet. For a tokenless Dashboard, use control auth token from its project.',
                      )}
                    </div>
                  ) : grantsByInstance[instance.id] === 'unavailable' ? (
                    <div className="text-xs text-muted">
                      {tx(
                        'Chưa kiểm tra được trạng thái quyền Fleet. Hãy kiểm tra mã xác thực Dashboard trước khi thay đổi quyền AI.',
                        'Fleet permission status could not be loaded. Check Dashboard authentication before changing AI access.',
                      )}
                    </div>
                  ) : grantsByInstance[instance.id] !== 'approved' ? (
                    <div className="text-xs text-muted">
                      {tx(
                        'Bật quyền AI cho phép đọc/ghi tệp và chạy lệnh dưới tài khoản hiện tại trong phạm vi thư mục được cấp phép.',
                        "Enabling AI access permits file changes and command execution as this computer's FolderForge user, within configured workspaces.",
                      )}
                    </div>
                  ) : null}
                  {optionalConnectionKey?.id === instance.id ? (
                    <div className="text-xs text-muted">
                      {tx('Kết nối đã được cấp khoá bảo mật tự động.', 'Your connection was secured automatically.')}
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={() => {
                          setCredential(optionalConnectionKey);
                          setOptionalConnectionKey(null);
                        }}
                      >
                        <KeyRound size={13} aria-hidden /> {tx('Xem khoá kết nối', 'Show connection key')}
                      </Button>
                    </div>
                  ) : null}
                  <div className="flex flex-wrap items-center gap-2 border-t border-border-soft pt-2.5">
                    <Button size="sm" variant="primary" onClick={() => setConnectId(instance.id)}>
                      <Plug size={13} aria-hidden /> {tx('Kết nối AI (Connect)', 'Connect')}
                    </Button>
                    {instance.state === 'running' && !tunnel && (instance.authMode !== 'none' || instance.allowPublicNoAuth === true) ? (
                      <Button size="sm" variant="subtle" disabled={action.busy} onClick={() => setTunnelFor(instance)}>
                        <Share2 size={13} aria-hidden /> {tx('Mở HTTPS Public Tunnel', 'Public Tunnel')}
                      </Button>
                    ) : null}
                    {grantsByInstance[instance.id] === 'approved' && ownerSessionVerified === true ? (
                      <Button
                        size="sm"
                        variant="ghost"
                        busy={quickAccessBusy === instance.id}
                        disabled={quickAccessBusy !== null}
                        onClick={() => void disableFullAiAccess(instance)}
                      >
                        <ShieldCheck size={13} aria-hidden /> {tx('Tắt quyền thực thi AI', 'Turn off AI access')}
                      </Button>
                    ) : (
                      <Button
                        size="sm"
                        variant={needsOwnerVerification ? 'ghost' : 'subtle'}
                        busy={quickAccessBusy === instance.id}
                        disabled={quickAccessBusy !== null || ownerSessionVerified !== true || openAi.stopping || stopBusy}
                        onClick={() => void enableFullAiAccess(instance)}
                      >
                        <ShieldCheck size={13} aria-hidden />{' '}
                        {needsOwnerVerification
                          ? grantsByInstance[instance.id] === 'approved'
                            ? tx('Cần link Chủ máy để đổi quyền AI', 'Set up owner access to manage AI')
                            : tx('Cần link Chủ máy để bật quyền AI', 'Set up owner access to enable AI')
                          : ownerSessionVerified === null
                            ? tx('Đang kiểm tra phiên…', 'Checking owner session…')
                            : tx('Bật toàn quyền AI', 'Enable AI access')}
                      </Button>
                    )}
                    <Button size="sm" variant="ghost" onClick={() => setConfigFor(instance)}>
                      <Settings2 size={13} aria-hidden /> {tx('Cấu hình', 'Configure')}
                    </Button>
                    <Button size="sm" variant="ghost" onClick={() => setAuthFor(instance)}>
                      <ShieldCheck size={13} aria-hidden /> {tx('Bảo mật', 'Auth')}
                    </Button>
                    {instance.authMode === 'token' || instance.authMode === 'api-key' ? (
                      <Button size="sm" variant="ghost" disabled={action.busy} onClick={() => void rotate(instance)}>
                        <KeyRound size={13} aria-hidden />{' '}
                        {tx(
                          `Đổi ${instance.authMode === 'api-key' ? 'API key' : 'token'} mới`,
                          `Rotate ${instance.authMode === 'api-key' ? 'API key' : 'token'}`,
                        )}
                      </Button>
                    ) : null}
                    <Button size="sm" variant="ghost" onClick={() => setLogsFor(instance)}>
                      <ScrollText size={13} aria-hidden /> {tx('Nhật ký (Logs)', 'Logs')}
                    </Button>
                    {openAi.canStop ? (
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={action.busy || openAiStopBusy !== null}
                        busy={stopBusy}
                        onClick={() => void stopOpenAi(instance)}
                      >
                        <RadioTower size={13} aria-hidden /> {openAi.stopping ? 'Retry Stop OpenAI' : 'Stop OpenAI'}
                      </Button>
                    ) : (
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={action.busy || stopBusy || instance.state === 'running' || instance.state === 'starting' || instance.state === 'stopping'}
                        title={instance.state === 'running' ? 'Stop the local instance first; OpenAI Tunnel supervises its own local MCP child' : undefined}
                        onClick={() => setOpenAiFor(instance)}
                      >
                        <RadioTower size={13} aria-hidden /> OpenAI Tunnel
                      </Button>
                    )}
                  </div>
                  {instance.authMode === 'none' && instance.allowPublicNoAuth !== true && instance.state === 'running' && !tunnel ? (
                    <div className="text-xs text-muted">
                      {tx(
                        'Cổng Public Tunnel đang tạm khoá cho tới khi bật xác thực (hoặc bật cho phép Public No-Auth).',
                        'Public tunnel exposure is disabled until authentication (or Public No-Auth opt-in) is enabled.',
                      )}
                    </div>
                  ) : null}
                </div>
              );
            })}
          </div>
        )}
        <ErrorNote message={deleteNotice ?? action.error} />
        {deleteFailures.length > 0 && (
          <div className="grid gap-2 rounded-[6px] border border-border p-3" aria-label="Fleet deletion outcomes">
            <ul className="grid gap-1 text-sm">
              {deleteFailures.map(failure => (
                <li key={failure.id}><Code>{failure.id}</Code>: {failure.error}</li>
              ))}
            </ul>
            <Button size="sm" disabled={!signedDashboardOwner || retryChoices.length === 0 || deleteBusy}
              onClick={() => {
                setDeleteTarget({ ids: retryChoices, retry: true });
                setDeleteRetrySelection([]);
                setDeleteConfirmation('');
                setDeleteNotice(null);
              }}>Retry failed deletions</Button>
          </div>
        )}
      </div>

      <FolderPicker open={pickerOpen} onClose={() => setPickerOpen(false)} onSelect={(selected) => setPath(selected)} />

      {deleteTarget ? (
        <Modal open title={deleteTarget.retry ? 'Retry failed deletions' : deleteTarget.single ? 'Delete Fleet' : 'Delete all Fleets'}
          onClose={() => { if (!deleteBusy) setDeleteTarget(null); }}>
          <div className="grid gap-3">
            <p className="text-sm text-muted">
              {deleteTarget.retry ? 'Select which failed deletions to retry. Each selected Fleet is checked again.' :
                deleteTarget.single ? `Delete Fleet ${deleteTarget.single} and its managed credentials.` :
                  `Delete ${deleteTarget.ids.length} Fleet instances and their managed credentials.`}
              Running Fleet services will be stopped only if termination can be verified.
              Fleets with unverified tunnel teardown are retained. Project folders and files will not be deleted.
            </p>
            {deleteTarget.retry && (
              <fieldset className="grid gap-2">
                <legend className="text-sm font-medium">Fleets to retry</legend>
                {deleteTarget.ids.map(id => {
                  const instance = instances.find(item => item.id === id);
                  return (
                    <label key={id} className="flex items-center gap-2 text-sm">
                      <input type="checkbox" checked={deleteRetrySelection.includes(id)}
                        disabled={deleteBusy || !retryChoices.includes(id)}
                        onChange={event => {
                          const checked = event.target.checked;
                          setDeleteRetrySelection(previous => checked ? [...previous, id] : previous.filter(item => item !== id));
                          setDeleteConfirmation('');
                        }} />
                      <Code>{id}</Code>
                      <span>{retryChoices.includes(id) ? instance?.state : 'Refresh required'}</span>
                    </label>
                  );
                })}
              </fieldset>
            )}
            <Field label={`Type ${deletePhrase} to confirm`}>
              <Input aria-label="Fleet deletion confirmation" value={deleteConfirmation}
                onChange={event => setDeleteConfirmation(event.target.value)} disabled={deleteBusy} autoComplete="off" />
            </Field>
            <div className="flex justify-end gap-2">
              <Button disabled={deleteBusy} onClick={() => setDeleteTarget(null)}>Cancel</Button>
              <Button variant="danger" busy={deleteBusy}
                disabled={deleteConfirmation !== deletePhrase || !signedDashboardOwner ||
                  (deleteTarget.retry && !retrySelectionReady)}
                onClick={() => void deleteFleet()}>
                {deleteTarget.retry ? 'Confirm retry' : deleteTarget.single ? 'Confirm delete Fleet' : 'Confirm delete all'}
              </Button>
            </div>
          </div>
        </Modal>
      ) : null}

      {recoverTarget ? (
        <Modal open title="Recover Fleet runtime" onClose={() => { if (!recoverBusy) setRecoverTarget(null); }}>
          <div className="grid gap-3">
            <p className="text-sm text-muted">
              Recheck the Fleet-owned runtime for <Code>{recoverTarget.id}</Code> (MCP port {recoverTarget.expectedPort}).
              An unrelated process on this port is not part of Fleet. If the runtime cannot be verified,
              the Fleet is retained. This does not delete project files or change saved credentials or the Tunnel ID.
            </p>
            <ErrorNote message={recoverError} />
            <div className="flex justify-end gap-2">
              <Button disabled={recoverBusy} onClick={() => setRecoverTarget(null)}>Cancel</Button>
              <Button variant="primary" busy={recoverBusy}
                disabled={!signedDashboardOwner || deleteBusy || action.busy}
                onClick={() => void recoverFleetRuntime()}>Confirm recovery</Button>
            </div>
          </div>
        </Modal>
      ) : null}

      {portEditorInstance ? (
        <FleetPortEditor key={portEditorInstance.id} id={portEditorInstance.id} current={portEditorInstance}
          blockedReason={portEditBlockedReason(portEditorInstance)}
          onClose={() => setPortEditId(null)}
          onReload={() => { fleet.reload(); tunnels.reload(); }}
          onSaved={saved => {
            setPortEditId(null);
            fleet.reload();
            tunnels.reload();
            toast('success', `MCP port saved: ${saved.port}`);
          }} />
      ) : null}
      {configFor ? (
        <ConfigModal
          instance={instances.find(instance => instance.id === configFor.id) ?? configFor}
          ownerSessionVerified={ownerSessionVerified}
          onClose={() => setConfigFor(null)}
          onSaved={() => { setConfigFor(null); fleet.reload(); }}
          onCredential={(value) => setOptionalConnectionKey({
            id: configFor.id, kind: 'token', value, reason: 'created',
          })}
        />
      ) : null}
      {authFor ? (
        <AuthModal
          instance={authFor}
          onClose={() => setAuthFor(null)}
          onSaved={(nextCredential) => {
            setAuthFor(null);
            if (nextCredential) setCredential(nextCredential);
            fleet.reload();
          }}
        />
      ) : null}
      {credential ? <CredentialModal credential={credential} onClose={() => setCredential(null)} /> : null}
      {tunnelFor ? (
        <FleetPublicTunnelModal
          instance={tunnelFor}
          cf={cf.data}
          busy={action.busy}
          error={action.error}
          onClose={() => setTunnelFor(null)}
          onCfMutated={() => cf.reload()}
          onStart={(opts) => {
            const payload =
              opts.connectorToken || opts.useSavedConnector
                ? {
                    ...(opts.connectorToken ? { connectorToken: opts.connectorToken } : {}),
                    ...(opts.useSavedConnector ? { useSavedConnector: true } : {}),
                    ...(opts.hostname ? { hostname: opts.hostname } : {}),
                    autoStart: true,
                    replaceExisting: true,
                  }
                : opts.hostname
                  ? { hostname: opts.hostname, autoStart: true, replaceExisting: true }
                  : {
                      provider: opts.provider ?? 'auto',
                      autoStart: true,
                      replaceExisting: true,
                      ...(opts.subdomain ? { subdomain: opts.subdomain } : {}),
                      ...(opts.ngrokAuthtoken ? { ngrokAuthtoken: opts.ngrokAuthtoken } : {}),
                    };
            const targetId = tunnelFor.id;
            void call(
              `/fleet/${encodeURIComponent(targetId)}/tunnel`,
              payload,
              opts.connectorToken || opts.useSavedConnector
                ? `Cloudflare Connector https://${opts.hostname ?? 'tunnel'} starting`
                : opts.hostname
                  ? `Named tunnel https://${opts.hostname} starting`
                  : `Public tunnel (${opts.provider ?? 'auto'}) starting for ${targetId}`,
            ).then((ok) => {
              cf.reload();
              if (ok) {
                setTunnelFor(null);
                setConnectId(targetId);
              }
            });
          }}
        />
      ) : null}
      {openAiFor ? (
        <OpenAiTunnelModal
          instance={instances.find(instance => instance.id === openAiFor.id) ?? openAiFor}
          onClose={() => setOpenAiFor(null)}
          onStartRequested={() => { setOpenAiFor(null); fleet.reload(); }}
        />
      ) : null}
      {logsFor ? <LogsModal instance={instances.find(instance => instance.id === logsFor.id) ?? logsFor} onClose={() => setLogsFor(null)} /> : null}
      {connectFor ? (
        <ConnectModal
          instance={connectFor}
          publicUrl={connectionTunnel?.publicUrl}
          publicTunnelState={connectionTunnel?.state}
          fleetUnavailable={fleet.error !== null}
          tunnelsUnavailable={tunnels.error !== null}
          onFleetMutated={() => {
            fleet.reload();
            tunnels.reload();
            cf.reload();
          }}
          onRequestStartTunnel={
            (connectFor.authMode !== 'none' || connectFor.allowPublicNoAuth === true)
              ? () => {
                  const target = connectFor;
                  setConnectId(null);
                  setTunnelFor(target);
                }
              : undefined
          }
          onClose={() => setConnectId(null)}
        />
      ) : null}
    </div>
  );
}

function CredentialModal(props: { credential: OneTimeCredential; onClose: () => void }) {
  const toast = useToast();
  const label = props.credential.kind === 'api-key' ? 'API key' : 'bearer token';
  return (
    <Modal open title={`New ${label} for ${props.credential.id}`} onClose={props.onClose}>
      <div className="grid gap-3">
        <Banner tone="warn">Shown exactly once — copy it now. Plaintext is not stored in Fleet state.</Banner>
        <Code className="block break-all rounded-[4px] border border-border bg-well px-2.5 py-2 text-warn">{props.credential.value}</Code>
        <div className="flex gap-2">
          <Button
            size="sm"
            onClick={() => navigator.clipboard.writeText(props.credential.value).then(() => toast('success', `${label} copied`)).catch(() => undefined)}
          >
            <Copy size={13} aria-hidden /> Copy
          </Button>
          <Button size="sm" variant="ghost" onClick={props.onClose}>Done</Button>
        </div>
      </div>
    </Modal>
  );
}

function ConfigModal(props: {
  instance: FleetInstance; ownerSessionVerified: boolean | null;
  onClose: () => void; onSaved: () => void;
  onCredential: (value: string) => void;
}) {
  const toast = useToast();
  const action = useAction();
  const [preset, setPreset] = useState(props.instance.toolsPreset);
  const [policy, setPolicy] = useState(props.instance.policyMode);
  const [terminalExecution, setTerminalExecution] = useState(props.instance.terminalExecution ?? 'sandbox-required');
  const [advanced, setAdvanced] = useState(false);
  const [hostBusy, setHostBusy] = useState(false);
  const [hostError, setHostError] = useState<string | null>(null);
  const [needsReverification, setNeedsReverification] = useState(false);
  // A saved Fleet grant is not itself an authenticated Dashboard admin capability.
  const ownerProofRequired = props.ownerSessionVerified !== true || needsReverification;
  const stopUnverified = openAiTunnelUiState(props.instance).stopping;
  const advancedHostChange = terminalExecution === 'trusted-host' &&
    (preset !== props.instance.toolsPreset || policy !== props.instance.policyMode ||
      terminalExecution !== (props.instance.terminalExecution ?? 'sandbox-required'));

  // The everyday browser flow uses an authenticated loopback Dashboard admin
  // credential (or an already-live legacy SSH owner session). Loopback alone
  // does not prove authority.
  const applyFromVerifiedOwnerSession = async (
    tuple: { toolsPreset: string; policyMode: string; terminalExecution: 'trusted-host' },
  ) => {
    if (stopUnverified) {
      setHostError('Retry Stop OpenAI before starting another runtime.');
      return;
    }
    if (ownerProofRequired) {
      setHostError('Open the signed Dashboard owner link and retry.');
      return;
    }
    setHostError(null);
    setHostBusy(true);
    const id = encodeURIComponent(props.instance.id);
    try {
      const headers = await resolveOwnerHeaders();
      const outcome = await api<{
        credential?: { kind: 'token'; value: string };
        activation?: { status: 'start_requested' | 'not_started' | 'failed'; message?: string };
      }>(`/fleet/${id}/one-click-trusted-host`, {
        method: 'POST',
        sensitive: true,
        headers,
        body: tuple,
      });
      if (outcome.credential?.kind === 'token') {
        props.onCredential(outcome.credential.value);
      }
      if (outcome.activation?.status === 'failed') {
        setHostError('Access saved, but startup failed: ' +
          (outcome.activation.message ?? 'Inspect instance status.'));
      } else {
        toast('success', outcome.activation?.status === 'start_requested'
          ? 'Access saved and AI startup requested; checking readiness may take time.'
          : 'AI access saved. An active instance may need a controlled restart.');
      }
      props.onSaved();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (message.includes('SSH_OPERATOR_ORIGIN_DENIED') ||
          message.includes('HOST_OPERATOR_ORIGIN_DENIED') ||
          message.includes('SSH_OPERATOR_SESSION_REQUIRED') ||
          message.includes('SSH_OPERATOR_CSRF_DENIED') ||
          message.includes('VERIFIED_OWNER_SESSION_REQUIRED')) {
        // A live lease may expire between the status poll and the POST.
        // Offer authenticated Dashboard owner setup instead of a raw 403 code.
        setNeedsReverification(true);
        setHostError('Open the signed Dashboard owner link and retry Enable AI access.');
      } else {
        setHostError(message);
      }
    } finally {
      setHostBusy(false);
    }
  };

  const saveAdvanced = async () => {
    const id = encodeURIComponent(props.instance.id);
    if (advancedHostChange) {
      if (ownerProofRequired) {
        setHostError('Open the signed Dashboard owner link and retry.');
        return;
      }
      await applyFromVerifiedOwnerSession({
        toolsPreset: preset, policyMode: policy, terminalExecution: 'trusted-host',
      });
      return;
    }
    if (preset !== props.instance.toolsPreset &&
        !(await action.run(`/fleet/${id}/preset`, { toolsPreset: preset }))) return;
    if (policy !== props.instance.policyMode &&
        !(await action.run(`/fleet/${id}/policy`, { policyMode: policy }))) return;
    if (terminalExecution !== (props.instance.terminalExecution ?? 'sandbox-required') &&
        !(await action.run(`/fleet/${id}/terminal`, { terminalExecution }))) return;
    toast('success', `${props.instance.id} updated — restart to apply`);
    props.onSaved();
  };

  const savedFullAccess = props.instance.toolsPreset === 'full' &&
    props.instance.policyMode === 'danger' && props.instance.terminalExecution === 'trusted-host';

  return (
    <Modal open title="AI access to this computer" onClose={props.onClose}>
      <div className="grid gap-3">
        <div className="rounded-[6px] border border-border-soft p-4">
          <h3 className="font-semibold text-base">Allow AI to work on this computer</h3>
          <p className="mt-2 text-sm text-muted">
            Allow AI to edit files and run commands with your FolderForge account privileges,
            within configured workspaces. The operating system&apos;s permissions and hard safety
            denials remain enforced. Review activity or disable access whenever needed.
          </p>
          {savedFullAccess ? (
            <Banner tone="info">Full-access settings are saved. An already running MCP instance may need to restart before they take effect. Saved settings do not verify this browser tab.</Banner>
          ) : null}
          {ownerProofRequired ? (
            <Banner tone="info">
              To enable AI directly, use the Dashboard&apos;s signed admin link.
              No VS Code extension or repeated command approvals are needed.
            </Banner>
          ) : null}
          {!ownerProofRequired ? (
            <p className="mt-3 text-xs text-muted">
              Dashboard owner access is ready. Workspace permissions are persistent
              and remain revocable.
            </p>
          ) : null}
          {stopUnverified ? <Banner tone="warn">OpenAI tunnel termination unverified. Retry Stop OpenAI first.</Banner> : null}
          <div className="mt-3">
            <Button
              variant="primary"
              busy={hostBusy}
              disabled={hostBusy || ownerProofRequired || stopUnverified}
              onClick={() => void applyFromVerifiedOwnerSession({
                toolsPreset: 'full', policyMode: 'danger', terminalExecution: 'trusted-host',
              })}
            >
              <ShieldCheck size={15} aria-hidden />
              {ownerProofRequired
                ? props.ownerSessionVerified === null && !needsReverification
                  ? 'Checking owner session…' : 'Set up Dashboard owner access'
                : savedFullAccess ? 'Reapply AI access' : 'Enable AI access'}
            </Button>
          </div>
        </div>

        <Button variant="ghost" size="sm" onClick={() => setAdvanced(!advanced)}>
          <Settings2 size={14} aria-hidden />
          {advanced ? 'Hide advanced settings' : 'Advanced settings'}
        </Button>
        {advanced ? (
          <div className="grid gap-3">
            <Field label="Tool preset">
              <Select value={preset} onChange={(event) => setPreset(event.target.value)}>
                {PRESETS.map(value => <option key={value}>{value}</option>)}
              </Select>
            </Field>
            <Field label="Policy mode">
              <Select value={policy} onChange={(event) => setPolicy(event.target.value)}>
                {POLICIES.map(value => <option key={value}>{value}</option>)}
              </Select>
            </Field>
            <Field label="Terminal execution">
              <Select
                value={terminalExecution}
                onChange={(event) =>
                  setTerminalExecution(event.target.value as typeof EXECUTION_PROFILES[number])
                }
                aria-label="Terminal execution profile"
              >
                <option value="sandbox-required">Sandbox required</option>
                <option value="trusted-host">Trusted host (verified operator session)</option>
              </Select>
            </Field>
            <Banner tone="info">
              Changes to a running MCP instance take effect after a controlled restart.
            </Banner>
            <Button
              variant="primary"
              busy={action.busy || hostBusy}
              disabled={advancedHostChange && (ownerProofRequired || stopUnverified)}
              onClick={() => void saveAdvanced()}
            >
              {advancedHostChange && ownerProofRequired
                ? props.ownerSessionVerified === null && !needsReverification
                  ? 'Checking owner session…' : 'Set up Dashboard owner access to save'
                : 'Save advanced settings'}
            </Button>
          </div>
        ) : null}

        <ErrorNote message={hostError ?? action.error} />
        <div className="flex justify-end">
          <Button variant="ghost" onClick={props.onClose}>Close</Button>
        </div>
      </div>
    </Modal>
  );
}

function AuthModal(props: {
  instance: FleetInstance;
  onClose: () => void;
  onSaved: (credential: OneTimeCredential | null) => void;
}) {
  const [mode, setMode] = useState<FleetAuthMode>(props.instance.authMode);
  const [allowPublicNoAuth, setAllowPublicNoAuth] = useState<boolean>(
    props.instance.allowPublicNoAuth === true,
  );
  const [apiKey, setApiKey] = useState('');
  const [resource, setResource] = useState(props.instance.oauth?.resource ?? '');
  const [issuer, setIssuer] = useState(props.instance.oauth?.issuer ?? '');
  const [scopes, setScopes] = useState(props.instance.oauth?.scopes.join(', ') ?? 'folderforge:read, folderforge:write');
  const [readScope, setReadScope] = useState(props.instance.oauth?.readScope ?? 'folderforge:read');
  const [writeScope, setWriteScope] = useState(props.instance.oauth?.writeScope ?? 'folderforge:write');
  const [registration, setRegistration] = useState<string>(props.instance.oauth?.clientRegistration ?? 'cimd');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const save = async () => {
    setError(null);
    setBusy(true);
    try {
      const body: Record<string, unknown> = {
        mode,
        autoRestartRunning: true,
      };
      if (mode === 'none') body.allowPublicNoAuth = allowPublicNoAuth;
      if (mode === 'api-key' && apiKey.trim()) body.apiKey = apiKey.trim();
      if (mode === 'oauth') {
        body.oauth = oauthBody({ resource, issuer, scopes, readScope, writeScope, clientRegistration: registration });
      }
      const result = await api<{
        ok?: boolean;
        data?: { token?: string; apiKey?: string; restartRequired?: boolean };
        error?: string;
      }>(`/fleet/${encodeURIComponent(props.instance.id)}/auth`, { method: 'POST', body });
      if (!result.ok) {
        setError(result.error ?? 'Authentication update failed.');
        return;
      }
      let next: OneTimeCredential | null = null;
      if (result.data?.token) next = { id: props.instance.id, kind: 'token', value: result.data.token, reason: 'auth-changed' };
      if (result.data?.apiKey) next = { id: props.instance.id, kind: 'api-key', value: result.data.apiKey, reason: 'auth-changed' };
      props.onSaved(next);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal open size="lg" title={`Authentication — ${props.instance.id}`} onClose={props.onClose}>
      <div className="grid gap-3">
        <Field label="Mode">
          <Select value={mode} onChange={(event) => setMode(event.target.value as FleetAuthMode)}>
            {AUTH_MODES.map((value) => <option key={value} value={value}>{authLabel(value)}</option>)}
          </Select>
        </Field>
        {(mode === 'token' || mode === 'api-key') ? (
          <Banner tone="info">
            <strong>Built-in 1-Click OAuth 2.0 &amp; Secret URL enabled automatically!</strong> Keep <Code>{authLabel(mode)}</Code> and open <strong>Connect</strong> on the Fleet card to copy ready-to-use <Code>OAuth 2.0</Code> (Client ID, Secret, Authorize/Token URL) or safe <Code>&quot;Không&quot;</Code> URLs for Web AI with zero external setup.
          </Banner>
        ) : null}
        {mode === 'api-key' ? (
          <Field label="API key (optional)"><Input type="password" value={apiKey} onChange={(event) => setApiKey(event.target.value)} placeholder="Leave blank to generate a new API key" /></Field>
        ) : null}
        {mode === 'oauth' ? (
          <div className="grid gap-3">
            <Banner tone="info">
              <strong>External Enterprise IdP Only (Auth0 / Okta / Keycloak):</strong> For instant Web AI OAuth 2.0 without an external IdP, select <strong>Bearer token</strong> above and click <strong>Connect</strong> on the Fleet card instead!
            </Banner>
            <div className="grid gap-3 md:grid-cols-2">
              <Field label="OAuth resource"><Input value={resource} onChange={(event) => setResource(event.target.value)} /></Field>
              <Field label="Issuer"><Input value={issuer} onChange={(event) => setIssuer(event.target.value)} /></Field>
              <Field label="Scopes"><Input value={scopes} onChange={(event) => setScopes(event.target.value)} /></Field>
              <Field label="Registration"><Select value={registration} onChange={(event) => setRegistration(event.target.value)}><option value="cimd">CIMD</option><option value="dcr">DCR</option><option value="predefined">Predefined</option></Select></Field>
              <Field label="Read scope"><Input value={readScope} onChange={(event) => setReadScope(event.target.value)} /></Field>
              <Field label="Write scope"><Input value={writeScope} onChange={(event) => setWriteScope(event.target.value)} /></Field>
            </div>
          </div>
        ) : null}
        {mode === 'none' ? (
          <PublicNoAuthConsentCard
            checked={allowPublicNoAuth}
            onChange={setAllowPublicNoAuth}
            trustedHostEnabled={props.instance.terminalExecution === 'trusted-host'}
          />
        ) : null}
        {(mode === 'token' || mode === 'api-key') && mode !== props.instance.authMode ? (
          <Banner tone="warn">Changing to this mode issues a fresh credential exactly once.</Banner>
        ) : null}
        <ErrorNote message={error} />
        <div className="flex justify-end gap-2"><Button variant="ghost" onClick={props.onClose}>Cancel</Button><Button variant="primary" busy={busy} onClick={() => void save()}>Apply auth</Button></div>
      </div>
    </Modal>
  );
}

function OpenAiTunnelModal(props: { instance: FleetInstance; onClose: () => void; onStartRequested: () => void }) {
  const [tunnelId, setTunnelId] = useState(props.instance.openAiTunnel?.tunnelId ?? '');
  const [apiKeyEnv, setApiKeyEnv] = useState(props.instance.openAiTunnel?.apiKeyEnv ?? 'CONTROL_PLANE_API_KEY');
  const [apiKey, setApiKey] = useState('');
  const [verify, setVerify] = useState<{ ok: boolean; text: string } | null>(null);
  const [oauth, setOauth] = useState(props.instance.authMode === 'oauth');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const startBlocked = openAiTunnelUiState(props.instance).blocksStart ||
    ['running', 'starting', 'stopping'].includes(props.instance.state);
  const start = async () => {
    if (startBlocked) return;
    setBusy(true);
    setError(null);
    try {
      const result = await api<{ ok?: boolean; error?: string }>(`/fleet/${encodeURIComponent(props.instance.id)}/openai-tunnel/start`, {
        method: 'POST',
        body: {
          tunnelId: tunnelId.trim(),
          apiKeyEnv: apiKeyEnv.trim(),
          oauth,
          ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
        },
      });
      if (!result.ok) {
        setError(result.error ?? 'OpenAI tunnel failed to start.');
        return;
      }
      props.onStartRequested();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(false);
    }
  };
  // Verify probes the OpenAI API with the pasted key without persisting anything.
  const verifyKey = async () => {
    setBusy(true);
    setVerify(null);
    try {
      const result = await api<{ ok?: boolean; message?: string }>('/openai-tunnel/verify', {
        method: 'POST',
        body: { apiKey: apiKey.trim() },
      });
      setVerify({ ok: true, text: result.message ?? 'Key authenticated with OpenAI' });
    } catch (caught) {
      setVerify({ ok: false, text: caught instanceof Error ? caught.message : String(caught) });
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal open size="lg" title={`OpenAI Secure MCP Tunnel — ${props.instance.id}`} onClose={props.onClose}>
      <div className="grid gap-3">
        <Banner tone="info">
          This reuses <Code>folderforge connect chatgpt --openai-tunnel</Code>. Stop the normal local instance first; the supervisor launches its own loopback MCP child.
          Starting it does not confirm tunnel readiness or a ChatGPT connection.
        </Banner>
        <Field label="OpenAI tunnel ID"><Input value={tunnelId} onChange={(event) => setTunnelId(event.target.value)} placeholder="tunnel_0123456789abcdef0123456789abcdef" /></Field>
        <Field label="Runtime API-key environment variable"><Input value={apiKeyEnv} onChange={(event) => setApiKeyEnv(event.target.value)} placeholder="CONTROL_PLANE_API_KEY" /></Field>
        <Field label="OpenAI API key (optional — paste directly)"><Input type="password" value={apiKey} onChange={(event) => setApiKey(event.target.value)} placeholder="sk-... — stored in the 0600 fleet state" aria-label="OpenAI API key value (stored locally, optional)" /></Field>
        <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={oauth} onChange={(event) => setOauth(event.target.checked)} /><span>Use OAuth/Auth0 mode instead of legacy static-token tunnel mode</span></label>
        <Banner tone="info">
          Paste the key here (stored in the 0600 fleet state and delivered to the supervisor through a 0600 key file — never its environment) or export the env var before <Code>folderforge control start</Code> — either works; an exported env var wins over a stored key.
        </Banner>
        {verify?.ok ? (
          <p className="text-xs text-accent">{verify.text}</p>
        ) : (
          <ErrorNote message={verify?.text ?? null} />
        )}
        <ErrorNote message={error} />
        <div className="flex justify-end gap-2"><Button variant="ghost" disabled={!apiKey.trim() || busy} busy={busy} onClick={() => void verifyKey()}>Verify key</Button><Button variant="ghost" onClick={props.onClose}>Cancel</Button><Button variant="primary" busy={busy} disabled={startBlocked || !tunnelId.trim() || !apiKeyEnv.trim()} onClick={() => void start()}><RadioTower size={13} aria-hidden /> Start OpenAI Tunnel</Button></div>
      </div>
    </Modal>
  );
}

function LogsModal(props: { instance: FleetInstance; onClose: () => void }) {
  const [selected, setSelected] = useState('local');
  const source = props.instance.openAiTunnel ? selected : 'local';
  const endpoint = `/fleet/${encodeURIComponent(props.instance.id)}/${source === 'tunnel' ? 'openai-tunnel/logs' : 'logs'}`;
  return (
    <Modal open size="lg" title={`Logs — ${props.instance.id}`} onClose={props.onClose}>
      <div className="grid gap-3">
        {props.instance.openAiTunnel ? (
          <Field label="Log source">
            <Select aria-label="Log source" value={source} onChange={event => setSelected(event.target.value)}>
              <option value="local">Local Fleet process</option>
              <option value="tunnel">OpenAI tunnel supervisor</option>
            </Select>
          </Field>
        ) : <div className="text-xs text-muted">Local Fleet process</div>}
        <FleetLogOutput key={endpoint} endpoint={endpoint} onClose={props.onClose} />
      </div>
    </Modal>
  );
}

function FleetLogOutput(props: { endpoint: string; onClose: () => void }) {
  const [refresh, setRefresh] = useState(0);
  const [output, setOutput] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let active = true;
    api<{ output?: string }>(props.endpoint, { sensitive: true })
      .then(result => {
        if (active) {
          setOutput(result.output ?? '');
          setError(null);
        }
      })
      .catch((caught: unknown) => {
        if (active) {
          setOutput(null);
          setError(caught instanceof Error ? caught.message : String(caught));
        }
      });
    return () => { active = false; };
  }, [props.endpoint, refresh]);
  return (
    <>
      <ErrorNote message={error} />
      {!error && <pre className="max-h-72 overflow-auto whitespace-pre-wrap break-all rounded-[4px] border border-border bg-well p-3 font-mono text-[11px] leading-relaxed">{output === null ? 'Loading logs…' : output.trim() ? output : 'No output captured yet.'}</pre>}
      <div className="flex justify-end gap-2"><Button variant="ghost" onClick={() => setRefresh(count => count + 1)}>Refresh</Button><Button variant="primary" onClick={props.onClose}>Close</Button></div>
    </>
  );
}

function secureTunnelSupervisorLabel(instance: FleetInstance): string {
  if (openAiTunnelUiState(instance).stopping) return 'termination unverified';
  const state = instance.openAiTunnel?.state;
  switch (state) {
    case 'stopped':
    case 'starting':
    case 'failed':
      return state;
    case 'running':
      return 'Supervisor spawned; tunnel readiness not verified';
    default:
      return 'unknown';
  }
}

export function ConnectModal(props: {
  instance: FleetInstance; publicUrl?: string; publicTunnelState?: string;
  fleetUnavailable?: boolean; tunnelsUnavailable?: boolean;
  onRequestStartTunnel?: () => void;
  onFleetMutated?: () => void;
  onClose: () => void;
}) {
  const toast = useToast();
  const title = `Connect Web AI & IDE — ${props.instance.id}`;
  if (props.fleetUnavailable) {
    return (
      <Modal open size="xl" title={title} onClose={props.onClose}>
        <Banner tone="warn">Fleet status unavailable. Configuration is hidden until the next successful refresh.</Banner>
      </Modal>
    );
  }
  const localEndpoint = `http://127.0.0.1:${props.instance.port}/mcp`;
  const endpoint = props.publicUrl ? `${props.publicUrl}/mcp` : localEndpoint;
  const name = `folderforge-${props.instance.id}`;
  const headers =
    props.instance.authMode === 'token'
      ? ',\n      "headers": { "Authorization": "Bearer <paste the instance token here>" }'
      : props.instance.authMode === 'api-key'
        ? ',\n      "headers": { "X-API-Key": "<paste the instance API key here>" }'
        : '';
  const snippet =
    '{\n' +
    '  "mcpServers": {\n' +
    `    "${name}": {\n` +
    `      "url": "${endpoint}"${headers}\n` +
    '    }\n' +
    '  }\n' +
    '}';
  const explanation =
    props.instance.authMode === 'oauth'
      ? 'This endpoint uses OAuth protected-resource discovery. Use an MCP client that supports OAuth; do not paste a static credential.'
      : props.instance.authMode === 'none'
        ? props.instance.allowPublicNoAuth
          ? 'Public No-Auth opt-in is active: any caller with the endpoint URL can invoke tools without credentials.'
          : 'This endpoint has no application authentication and is intentionally loopback-only.'
        : `Built-in 1-Click OAuth 2.0 & Secret-Path URL are active above, or paste the ${props.instance.authMode === 'api-key' ? 'API key' : 'bearer token'} for desktop IDE clients.`;
  return (
    <Modal open size="xl" title={title} onClose={props.onClose}>
      <div className="grid gap-4 min-w-0">
        {props.instance.openAiTunnel ? (
          <Banner tone="info">
            Configured ChatGPT Secure MCP Tunnel ID: <Code>{props.instance.openAiTunnel.tunnelId}</Code>.
            Use this ID rather than an MCP URL for Secure MCP Tunnel setup.
            Supervisor state in the selected Fleet snapshot: {secureTunnelSupervisorLabel(props.instance)}.
            A ChatGPT connection is not verified here.
          </Banner>
        ) : null}
        <WebMcpConnectPanel
          fleetId={props.instance.id}
          publicUrl={props.publicUrl}
          desktopSnippet={snippet}
          onRequestStartTunnel={props.onRequestStartTunnel}
          onFleetMutated={props.onFleetMutated}
        />
        <details className="rounded-[6px] border border-border-soft bg-panel-2 px-3.5 py-2.5 text-xs">
          <summary className="cursor-pointer font-medium text-secondary">
            Technical endpoint summary &amp; raw mcpServers JSON ({endpoint})
          </summary>
          <div className="mt-2.5 grid gap-2 text-muted">
            {props.publicUrl ? (
              <p className="m-0">
                Cloudflare tunnel state reported by Fleet: {props.publicTunnelState ?? 'unknown'}.
                This snippet uses its public URL. Public reachability is not verified here.
                Local endpoint: <Code>{localEndpoint}</Code>
              </p>
            ) : props.tunnelsUnavailable ? (
              <p className="m-0">Tunnel status unavailable. This configuration uses only the loopback endpoint.</p>
            ) : (
              <p className="m-0">Loopback endpoint for clients on this machine.</p>
            )}
            <p className="m-0">{explanation}</p>
            <pre className="m-0 overflow-auto rounded-[4px] border border-border bg-well p-3 font-mono text-[11px] leading-relaxed text-fg">{snippet}</pre>
          </div>
        </details>
        <div className="flex justify-end gap-2 border-t border-border-soft pt-3">
          <Button size="sm" variant="subtle" onClick={() => navigator.clipboard.writeText(snippet).then(() => toast('success', 'Client config copied')).catch(() => undefined)}>
            <Copy size={13} aria-hidden /> Copy JSON config
          </Button>
          <Button size="sm" variant="ghost" onClick={props.onClose}>Đóng (Done)</Button>
        </div>
      </div>
    </Modal>
  );
}
