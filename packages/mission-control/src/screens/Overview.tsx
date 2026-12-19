import { useState } from 'react';
import { Boxes, FolderGit2, ListChecks, Share2 } from 'lucide-react';
import { Link } from 'react-router-dom';
import { useAction, useApi } from '../hooks';
import {
  Button,
  Card,
  Code,
  DataTable,
  EmptyState,
  ErrorNote,
  PageHeader,
  SkeletonRows,
  Stat,
  StatePill,
  useToast,
} from '../ui';
import type { ApprovalRecord, FleetInstance, StatusSnapshot, TunnelRecord } from '../types';

interface ManagedIsolation {
  id: string;
  taskId: string;
  branch: string;
  state: string;
  worktreeRoot: string;
  observedHealth?: string;
  observedAt?: string;
}

interface MissionControlSnapshot {
  isolations?: ManagedIsolation[];
  summary?: {
    authorizedSessions?: number; // Legacy name: counts active bindings, including sessionless ones.
    distinctActiveCapsulePrincipalIdCount?: number;
  };
}

type Freshness = 'loading' | 'unavailable' | 'current' | 'stale';

function freshness(poll: { loading: boolean; error: string | null }, observed: boolean): Freshness {
  if (!observed) return poll.loading ? 'loading' : 'unavailable';
  return poll.error === null ? 'current' : 'stale';
}

function countValue(count: number, state: Freshness) {
  if (state === 'current') return count;
  if (state === 'stale') return <>{count}{' '}<span className="text-xs font-normal text-muted">Last known</span></>;
  return <span className="text-sm font-normal text-muted">{state === 'loading' ? 'Loading…' : 'Unavailable'}</span>;
}

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

export function OverviewScreen() {
  const mission = useApi<MissionControlSnapshot>('/mission-control');
  const discard = useAction();
  const toast = useToast();
  const [confirmDiscardId, setConfirmDiscardId] = useState<string | null>(null);
  const status = useApi<StatusSnapshot>('/status');
  const fleet = useApi<{ instances: FleetInstance[] }>('/fleet');
  const tunnels = useApi<{ tunnels: TunnelRecord[] }>('/tunnels');
  const approvals = useApi<{ pending?: ApprovalRecord[] }>('/approvals');
  const isolations = mission.data?.isolations;
  const bindings = mission.data?.summary?.authorizedSessions;
  const principalIds = mission.data?.summary?.distinctActiveCapsulePrincipalIdCount;
  const observedBindings = isCount(bindings);
  const observedIds = observedBindings && isCount(principalIds) &&
    principalIds <= bindings && (bindings === 0 || principalIds > 0);
  const fleetList = fleet.data?.instances;
  const hasFleet = Array.isArray(fleetList);
  const instances = hasFleet ? fleetList : [];
  const running = instances.filter((i) => i.state === 'running').length;
  const tunnelList = tunnels.data?.tunnels;
  const pendingList = approvals.data?.pending;
  const liveTunnels = Array.isArray(tunnelList) ? tunnelList.filter((t) => t.state === 'running').length : 0;
  const pending = Array.isArray(pendingList) ? pendingList.length : 0;
  const fleetState = freshness(fleet, hasFleet);
  const tunnelState = freshness(tunnels, Array.isArray(tunnelList));
  const approvalState = freshness(approvals, Array.isArray(pendingList));
  const statusState = freshness(status, Boolean(status.data?.server?.version || status.data?.policy?.mode || status.data?.workspace?.projectRoot));

  return (
    <div className="grid gap-6">
      <PageHeader title="Overview" subtitle="Live control-plane snapshot, refreshed every 5 seconds." />

      {hasFleet && instances.length === 0 ? (
        <Card>
          <div className="flex flex-wrap items-center justify-between gap-4">
            <div className="min-w-0 max-w-2xl">
              <h2 className="text-base font-semibold">Make this computer available to AI</h2>
              <p className="mt-2 text-sm text-muted">
                {fleetState === 'stale' && 'The last known Fleet inventory was empty. Check Fleet for the current status. '}
                Start with a suggested workspace, without browsing folders or installing a
                VS Code extension. Host-level AI access still requires a signed owner session.
              </p>
            </div>
            <Link
              to="/fleet"
              className="inline-flex min-h-10 items-center rounded-lg bg-accent-deep px-4 py-2 text-sm font-semibold text-accent hover:bg-raised"
            >
              Set up AI access
            </Link>
          </div>
        </Card>
      ) : null}

      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
        <Stat label="instances running" value={countValue(running, fleetState)} icon={<Boxes size={17} />} tone={fleetState === 'current' && running > 0 ? 'good' : 'default'} />
        <Stat label="folders provisioned" value={countValue(instances.length, fleetState)} icon={<FolderGit2 size={17} />} />
        <Stat label="public tunnels" value={countValue(liveTunnels, tunnelState)} icon={<Share2 size={17} />} tone={tunnelState === 'current' && liveTunnels > 0 ? 'warn' : 'default'} />
        <Stat label="pending approvals" value={countValue(pending, approvalState)} icon={<ListChecks size={17} />} tone={approvalState === 'current' && pending > 0 ? 'warn' : 'default'} />
      </div>

      {pending > 0 ? (
        <Card className="border-[#6b571d] bg-[#30270d]/40">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="text-[13px] text-warn">
              {approvalState === 'stale'
                ? `The last known snapshot showed ${pending} pending approval request${pending > 1 ? 's' : ''}. Open Approvals to check.`
                : `${pending} approval request${pending > 1 ? 's' : ''} waiting for your decision.`}
            </div>
            <Link
              to="/approvals"
              className="inline-flex items-center rounded-lg border border-[#6b571d] px-3 py-1.5 text-xs font-medium text-warn hover:bg-[#403410]/50 transition-colors"
            >
              Review approvals
            </Link>
          </div>
        </Card>
      ) : null}

      <Card title="Managed task isolations" hint="local worktrees · not GitHub remote branches">
        <ErrorNote message={discard.error} />
        {mission.loading ? (
          <p className="text-sm text-muted" role="status">Loading task isolations…</p>
        ) : !Array.isArray(isolations) || (mission.error !== null && isolations.length === 0) ? (
          <p className="text-sm text-muted" role="status">Task isolation status unavailable.</p>
        ) : isolations.length === 0 ? (
          <p className="text-sm text-muted">No managed task isolations.</p>
        ) : (
          <div className="grid gap-3">
            {mission.error !== null && <p className="text-xs text-warn" role="status">Refresh failed. Showing last known worktrees.</p>}
            {isolations.map((isolation) => {
              const healthy = isolation.observedHealth === 'present_consistent';
              const eligible = healthy && (isolation.state === 'active' || isolation.state === 'rolled_back');
              const healthLabel: Record<string, string> = {
                present_consistent: 'Available',
                missing_worktree: 'Worktree missing',
                identity_mismatch: 'Identity mismatch',
                unverifiable: 'Unable to verify',
                terminal_record: 'Not available',
              };
              const confirming = confirmDiscardId === isolation.id;
              return (
                <div key={isolation.id} className="grid gap-2 rounded-lg border border-border p-3 sm:flex sm:items-center sm:justify-between">
                  <div className="grid gap-1 min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <Code>{isolation.taskId}</Code>
                      <StatePill value={isolation.state} />
                    </div>
                    <Code className="break-all">{isolation.branch}</Code>
                    <p className="text-xs text-muted break-all">Worktree: {isolation.worktreeRoot}</p>
                    <p className={healthy && mission.error === null ? 'text-xs text-muted' : 'text-xs text-warn'} role="status">
                      {mission.error === null ? 'Health' : 'Last known health'}: {healthLabel[isolation.observedHealth ?? ''] ?? 'Health unavailable'}
                    </p>
                    {confirming ? (
                      <p className="text-xs text-danger">
                        Discard permanently removes this local worktree and local task branch,
                        including uncommitted changes. Back up any needed files first.
                        Remote GitHub branches are unaffected.
                      </p>
                    ) : null}
                  </div>
                  {eligible ? (
                    <div className="flex flex-wrap items-center gap-2 shrink-0">
                      {confirming ? (
                        <>
                          <Button variant="danger" size="sm" busy={discard.busy} disabled={discard.busy}
                            onClick={() => void discard.run(
                              `/isolations/${encodeURIComponent(isolation.id)}/discard`,
                            ).then((ok) => {
                              if (!ok) return;
                              setConfirmDiscardId(null);
                              mission.reload();
                              toast('success', 'Local isolation discarded');
                            })}>
                            Confirm discard
                          </Button>
                          <Button size="sm" variant="ghost" disabled={discard.busy}
                            onClick={() => setConfirmDiscardId(null)}>Cancel</Button>
                        </>
                      ) : (
                        <Button size="sm" variant="danger" disabled={discard.busy}
                          onClick={() => setConfirmDiscardId(isolation.id)}>Discard…</Button>
                      )}
                    </div>
                  ) : null}
                </div>
              );
            })}
          </div>
        )}
      </Card>

      <div className="grid gap-6 lg:grid-cols-2">
        <Card title="Control plane" hint={{ current: 'live', loading: 'loading', stale: 'last known', unavailable: 'unavailable' }[statusState]}>
          <div className="grid grid-cols-1">
            <div className="flex items-center justify-between gap-4 py-1.5 border-b border-border-soft text-[13px]">
              <span className="text-muted">Policy mode</span>
              <Code>{status.data?.policy?.mode ?? '—'}</Code>
            </div>
            <div className="flex items-center justify-between gap-4 py-1.5 border-b border-border-soft text-[13px]">
              <span className="text-muted shrink-0">Workspace</span>
              <Code className="truncate">{status.data?.workspace?.projectRoot ?? '—'}</Code>
            </div>
            <div className="flex items-center justify-between gap-4 py-1.5 text-[13px]">
              <span className="text-muted">Version</span>
              <Code>{status.data?.server?.version ?? '—'}</Code>
            </div>
          </div>
          {statusState === 'stale' && <p className="text-xs text-muted" role="status">Refresh failed. Showing the last known control-plane status.</p>}
        </Card>
        <Card title="Fleet quick view" hint="per-folder MCP servers">
          {fleet.error !== null && instances.length > 0 ? (
            <p className="mb-2 text-xs text-warn" role="status">Refresh failed. Showing last known instances.</p>
          ) : null}
          {fleet.loading ? (
            <SkeletonRows rows={3} />
          ) : !Array.isArray(fleet.data?.instances) || (fleet.error !== null && instances.length === 0) ? (
            <p className="text-sm text-muted" role="status">Fleet status unavailable.</p>
          ) : (
            <DataTable
              head={['Instance', 'MCP port', 'Fleet state']}
              rows={instances.map((i) => [
                <Code key="id">{i.id}</Code>,
                <Code key="p">{i.port}</Code>,
                <StatePill key="s" value={i.state} />,
              ])}
              empty={
                <EmptyState
                  icon={<Boxes size={22} />}
                  title="No instances yet"
                  hint="Provision a folder from the Fleet screen to give it its own governed MCP server."
                />
              }
            />
          )}
        </Card>
      </div>

      {observedIds && bindings === 0 && mission.error === null ? null : (
        <Card title="Workspace Capsules">
          <dl className="grid gap-3 text-sm sm:grid-cols-2">
            <div>
              <dt className="text-muted">Active capsule bindings</dt>
              <dd>{countValue(bindings ?? 0, freshness(mission, observedBindings))}</dd>
            </div>
            <div>
              <dt className="text-muted">Distinct principal IDs</dt>
              <dd>{countValue(principalIds ?? 0, freshness(mission, observedIds))}</dd>
            </div>
          </dl>
          <p className="mt-2 text-xs text-muted">These counts do not verify independent users or isolated run slots.</p>
        </Card>
      )}
    </div>
  );
}
