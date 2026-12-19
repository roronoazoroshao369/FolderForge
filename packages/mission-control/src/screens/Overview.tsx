import { useState } from 'react';
import {
  Activity,
  Boxes,
  Cpu,
  FolderGit2,
  ListChecks,
  Plug,
  Share2,
  Wrench,
} from 'lucide-react';
import { Link } from 'react-router-dom';
import { useAction, useApi } from '../hooks';
import {
  Button,
  Card,
  Code,
  cx,
  DataTable,
  EmptyState,
  ErrorNote,
  PageHeader,
  SkeletonRows,
  Stat,
  StatePill,
  useToast,
} from '../ui';
import type {
  ActiveMcpClientSessionView,
  ApprovalRecord,
  FleetInstance,
  StatusSnapshot,
  TunnelRecord,
} from '../types';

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
  if (state === 'stale') {
    return (
      <>
        {count}{' '}
        <span className="text-xs font-normal text-muted">Last known</span>
      </>
    );
  }
  return (
    <span className="text-sm font-normal text-muted">
      {state === 'loading' ? 'Loading…' : 'Unavailable'}
    </span>
  );
}

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function formatSessionTimestamp(iso: string): string {
  const parsed = Date.parse(iso);
  if (Number.isNaN(parsed)) return iso;
  return new Date(parsed).toISOString().slice(11, 19) + 'Z';
}

function ConnectedSessionRow({ session }: { session: ActiveMcpClientSessionView }) {
  const active = session.activeRequests > 0;
  return (
    <div
      className={cx(
        'grid gap-2 rounded-[6px] border border-border bg-panel px-3 py-2.5 border-l-2 sm:flex sm:items-center sm:justify-between min-w-0',
        active ? 'border-l-accent' : 'border-l-blue',
      )}
    >
      <div className="min-w-0 grid gap-1">
        <div className="flex flex-wrap items-center gap-2 min-w-0">
          <span className="font-mono text-xs font-semibold text-fg truncate">
            {session.clientName ?? 'mcp-agent'}
          </span>
          {session.clientVersion ? (
            <span className="rounded-[2px] border border-border-soft bg-subtle px-1.5 py-0.5 font-mono text-[10px] text-secondary">
              v{session.clientVersion}
            </span>
          ) : null}
          <span className="rounded-[2px] border border-info-border bg-info-surface px-1.5 py-0.5 font-mono text-[10px] text-blue">
            {session.authMode}
          </span>
          <Code className="text-[11px]">{session.instanceId}</Code>
        </div>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 font-mono text-[11px] text-muted min-w-0">
          <span className="truncate">sid:{session.id}</span>
          <span className="tabular-nums">connected {formatSessionTimestamp(session.connectedAt)}</span>
          <span className="tabular-nums">active {formatSessionTimestamp(session.lastUsedAt)}</span>
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-2 shrink-0 font-mono text-[11px] tabular-nums">
        <span
          className={cx(
            'inline-flex items-center gap-1.5 rounded-[2px] border px-2 py-0.5',
            active
              ? 'border-accent-border bg-accent-surface text-accent'
              : 'border-border bg-well text-secondary',
          )}
        >
          <Activity size={11} aria-hidden="true" />
          {session.activeRequests} in-flight
        </span>
        <span className="inline-flex items-center rounded-[2px] border border-border bg-well px-2 py-0.5 text-fg">
          {session.totalRequests} served
        </span>
      </div>
    </div>
  );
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
  const observedIds =
    observedBindings &&
    isCount(principalIds) &&
    principalIds <= bindings &&
    (bindings === 0 || principalIds > 0);

  const fleetList = fleet.data?.instances;
  const hasFleet = Array.isArray(fleetList);
  const instances = hasFleet ? fleetList : [];
  const running = instances.filter((i) => i.state === 'running').length;

  const tunnelList = tunnels.data?.tunnels;
  const pendingList = approvals.data?.pending;
  const liveTunnels = Array.isArray(tunnelList)
    ? tunnelList.filter((t) => t.state === 'running').length
    : 0;
  const pending = Array.isArray(pendingList) ? pendingList.length : 0;

  const fleetState = freshness(fleet, hasFleet);
  const tunnelState = freshness(tunnels, Array.isArray(tunnelList));
  const approvalState = freshness(approvals, Array.isArray(pendingList));
  const statusState = freshness(
    status,
    Boolean(
      status.data?.server?.version ||
        status.data?.policy?.mode ||
        status.data?.workspace?.projectRoot,
    ),
  );

  const mcpRuntime = status.data?.mcpRuntime;
  const maxPayloadMb = mcpRuntime ? Math.round(mcpRuntime.maxBodyBytes / (1024 * 1024)) : 0;
  const toolSurfaceLabel = status.data?.tools
    ? `${status.data.tools.active ?? 0} / ${status.data.tools.total ?? 0} active`
    : 'UNRESTRICTED';

  return (
    <div className="grid gap-6 min-w-0">
      <PageHeader
        title="Overview"
        subtitle="Live control-plane telemetry, parallel MCP session matrix, and governed host workspaces."
      />

      {hasFleet && instances.length === 0 ? (
        <Card className="border-l-2 border-l-accent">
          <div className="flex flex-wrap items-center justify-between gap-4">
            <div className="min-w-0 max-w-2xl">
              <h2 className="m-0 font-display text-base font-semibold text-fg">
                Make this computer available to AI
              </h2>
              <p className="mt-2 mb-0 text-sm text-secondary">
                {fleetState === 'stale' &&
                  'The last known Fleet inventory was empty. Check Fleet for the current status. '}
                Start with a suggested workspace, without browsing folders or installing a VS Code
                extension. Host-level AI access still requires a signed owner session.
              </p>
            </div>
            <Link
              to="/fleet"
              className="inline-flex min-h-10 items-center gap-2 rounded-[4px] border border-accent-border bg-accent-deep px-4 py-2 text-sm font-semibold text-accent hover:bg-raised transition-colors"
            >
              Set up AI access
            </Link>
          </div>
        </Card>
      ) : null}

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-4">
        <Stat
          label="instances running"
          value={countValue(running, fleetState)}
          icon={<Boxes size={17} aria-hidden="true" />}
          tone={fleetState === 'current' && running > 0 ? 'good' : 'default'}
        />
        <Stat
          label="folders provisioned"
          value={countValue(instances.length, fleetState)}
          icon={<FolderGit2 size={17} aria-hidden="true" />}
        />
        <Stat
          label="public tunnels"
          value={countValue(liveTunnels, tunnelState)}
          icon={<Share2 size={17} aria-hidden="true" />}
          tone={tunnelState === 'current' && liveTunnels > 0 ? 'warn' : 'default'}
        />
        <Stat
          label="pending approvals"
          value={countValue(pending, approvalState)}
          icon={<ListChecks size={17} aria-hidden="true" />}
          tone={approvalState === 'current' && pending > 0 ? 'warn' : 'default'}
        />
      </div>

      {pending > 0 ? (
        <Card className="border-warn-border bg-warn-surface border-l-2 border-l-warn">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="text-[13px] text-warn tabular-nums">
              {approvalState === 'stale'
                ? `The last known snapshot showed ${pending} pending approval request${pending > 1 ? 's' : ''}. Open Approvals to check.`
                : `${pending} approval request${pending > 1 ? 's' : ''} waiting for your decision.`}
            </div>
            <Link
              to="/approvals"
              className="inline-flex items-center rounded-[4px] border border-warn-border bg-well px-3 py-1.5 text-xs font-medium text-warn hover:bg-raised transition-colors"
            >
              Review approvals
            </Link>
          </div>
        </Card>
      ) : null}

      {mcpRuntime ? (
        <Card
          title="Neural Concurrency & Sensory Plane"
          className="border-l-2 border-l-accent"
          hint={
            <span className="inline-flex items-center gap-1.5 rounded-[2px] border border-accent-border bg-accent-surface px-2 py-0.5 font-mono text-[10px] text-accent">
              <Cpu size={11} aria-hidden="true" />
              {status.data?.server?.transport ?? 'streamable-http'}
            </span>
          }
        >
          <div className="grid gap-4 min-w-0">
            <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-3">
              <div className="rounded-[6px] border border-accent-border bg-accent-surface p-3 border-l-2 border-l-accent min-w-0">
                <div className="font-mono text-[10px] uppercase tracking-wider text-secondary">
                  Session cap
                </div>
                <div className="mt-1 font-mono text-base font-bold text-accent">
                  {mcpRuntime.unlimitedSessions ? 'UNLIMITED' : 'BOUNDED'}
                </div>
                <div className="mt-0.5 text-[11px] text-secondary truncate">
                  {mcpRuntime.unlimitedSessions ? '∞ parallel AI brains' : 'governed session cap'}
                </div>
              </div>

              <div className="rounded-[6px] border border-border bg-well p-3 border-l-2 border-l-blue min-w-0">
                <div className="font-mono text-[10px] uppercase tracking-wider text-muted">
                  Tool surface
                </div>
                <div className="mt-1 font-mono text-base font-bold text-fg tabular-nums truncate">
                  {toolSurfaceLabel}
                </div>
                <div className="mt-0.5 text-[11px] text-muted truncate">
                  {mcpRuntime.unlimitedTools ? 'unrestricted host organs' : 'preset-scoped surface'}
                </div>
              </div>

              <div className="rounded-[6px] border border-border bg-well p-3 min-w-0">
                <div className="font-mono text-[10px] uppercase tracking-wider text-muted">
                  Active MCP sessions
                </div>
                <div className="mt-1 font-mono text-base font-bold text-fg tabular-nums">
                  {mcpRuntime.activeSessions}
                </div>
                <div className="mt-0.5 font-mono text-[11px] text-muted tabular-nums truncate">
                  {mcpRuntime.activeTransports} live transport{mcpRuntime.activeTransports === 1 ? '' : 's'}
                </div>
              </div>

              <div className="rounded-[6px] border border-border bg-well p-3 min-w-0">
                <div className="font-mono text-[10px] uppercase tracking-wider text-muted">
                  In-flight parallel calls
                </div>
                <div className="mt-1 font-mono text-base font-bold text-accent tabular-nums">
                  {mcpRuntime.inFlightRequests}
                </div>
                <div className="mt-0.5 text-[11px] text-muted truncate">concurrent executions</div>
              </div>

              <div className="rounded-[6px] border border-border bg-well p-3 min-w-0">
                <div className="font-mono text-[10px] uppercase tracking-wider text-muted">
                  Total requests served
                </div>
                <div className="mt-1 font-mono text-base font-bold text-fg tabular-nums">
                  {mcpRuntime.totalRequestsServed}
                </div>
                <div className="mt-0.5 font-mono text-[11px] text-muted tabular-nums truncate">
                  {mcpRuntime.totalSessionsCreated} created total
                </div>
              </div>

              <div className="rounded-[6px] border border-border bg-well p-3 min-w-0">
                <div className="font-mono text-[10px] uppercase tracking-wider text-muted">
                  Max payload
                </div>
                <div className="mt-1 font-mono text-base font-bold text-blue tabular-nums">
                  {maxPayloadMb} MB
                </div>
                <div className="mt-0.5 text-[11px] text-muted truncate">JSON-RPC body ceiling</div>
              </div>
            </div>

            <div className="rounded-[6px] border border-border bg-well p-3.5 grid gap-3 min-w-0">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2 min-w-0">
                  <span className="font-mono text-[11px] font-semibold uppercase tracking-wider text-secondary">
                    Live Connected AI Agent Sessions
                  </span>
                  <span className="rounded-[2px] border border-border bg-subtle px-1.5 py-0.5 font-mono text-[10px] text-fg tabular-nums">
                    {mcpRuntime.sessions.length}
                  </span>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <Link
                    to="/settings"
                    className="inline-flex items-center gap-1.5 rounded-[4px] border border-accent-border bg-accent-deep px-2.5 py-1 text-xs font-medium text-accent hover:bg-raised transition-colors"
                  >
                    <Plug size={12} aria-hidden="true" />
                    Connect AI Agent
                  </Link>
                  <Link
                    to="/tools"
                    className="inline-flex items-center gap-1.5 rounded-[4px] border border-border bg-raised px-2.5 py-1 text-xs font-medium text-fg hover:border-border-strong transition-colors"
                  >
                    <Wrench size={12} aria-hidden="true" />
                    Inspect Senses
                  </Link>
                </div>
              </div>

              {mcpRuntime.sessions.length === 0 ? (
                <div className="rounded-[6px] border border-border-soft bg-panel p-3 border-l-2 border-l-blue">
                  <p className="m-0 text-xs text-secondary leading-relaxed">
                    Ready for simultaneous connections from ChatGPT, Claude, Cursor, Codex, and
                    custom MCP agents. Connect as many parallel sessions as your workflow requires
                    with zero session queuing.
                  </p>
                </div>
              ) : (
                <div className="grid gap-2">
                  {mcpRuntime.sessions.map((session) => (
                    <ConnectedSessionRow key={session.id} session={session} />
                  ))}
                </div>
              )}
            </div>
          </div>
        </Card>
      ) : null}

      <Card
        title="Managed task isolations"
        hint="local worktrees · not GitHub remote branches"
        className="border-l-2 border-l-blue"
      >
        <ErrorNote message={discard.error} />
        {mission.loading ? (
          <p className="m-0 text-sm text-muted" role="status">
            Loading task isolations…
          </p>
        ) : !Array.isArray(isolations) || (mission.error !== null && isolations.length === 0) ? (
          <p className="m-0 text-sm text-muted" role="status">
            Task isolation status unavailable.
          </p>
        ) : isolations.length === 0 ? (
          <p className="m-0 text-sm text-muted">No managed task isolations.</p>
        ) : (
          <div className="grid gap-3">
            {mission.error !== null && (
              <p className="m-0 text-xs text-warn" role="status">
                Refresh failed. Showing last known worktrees.
              </p>
            )}
            {isolations.map((isolation) => {
              const healthy = isolation.observedHealth === 'present_consistent';
              const eligible =
                healthy && (isolation.state === 'active' || isolation.state === 'rolled_back');
              const healthLabel: Record<string, string> = {
                present_consistent: 'Available',
                missing_worktree: 'Worktree missing',
                identity_mismatch: 'Identity mismatch',
                unverifiable: 'Unable to verify',
                terminal_record: 'Not available',
              };
              const confirming = confirmDiscardId === isolation.id;
              return (
                <div
                  key={isolation.id}
                  className={cx(
                    'grid gap-2 rounded-[6px] border border-border bg-well p-3 border-l-2 sm:flex sm:items-center sm:justify-between min-w-0',
                    healthy ? 'border-l-accent' : 'border-l-warn',
                  )}
                >
                  <div className="grid gap-1 min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <Code>{isolation.taskId}</Code>
                      <StatePill value={isolation.state} />
                    </div>
                    <Code className="break-all">{isolation.branch}</Code>
                    <p className="m-0 text-xs text-muted break-all">
                      Worktree: {isolation.worktreeRoot}
                    </p>
                    <p
                      className={cx(
                        'm-0 text-xs',
                        healthy && mission.error === null ? 'text-muted' : 'text-warn',
                      )}
                      role="status"
                    >
                      {mission.error === null ? 'Health' : 'Last known health'}:{' '}
                      {healthLabel[isolation.observedHealth ?? ''] ?? 'Health unavailable'}
                    </p>
                    {confirming ? (
                      <p className="m-0 text-xs text-danger">
                        Discard permanently removes this local worktree and local task branch,
                        including uncommitted changes. Back up any needed files first. Remote GitHub
                        branches are unaffected.
                      </p>
                    ) : null}
                  </div>
                  {eligible ? (
                    <div className="flex flex-wrap items-center gap-2 shrink-0">
                      {confirming ? (
                        <>
                          <Button
                            variant="danger"
                            size="sm"
                            busy={discard.busy}
                            disabled={discard.busy}
                            onClick={() =>
                              void discard
                                .run(`/isolations/${encodeURIComponent(isolation.id)}/discard`)
                                .then((ok) => {
                                  if (!ok) return;
                                  setConfirmDiscardId(null);
                                  mission.reload();
                                  toast('success', 'Local isolation discarded');
                                })
                            }
                          >
                            Confirm discard
                          </Button>
                          <Button
                            size="sm"
                            variant="ghost"
                            disabled={discard.busy}
                            onClick={() => setConfirmDiscardId(null)}
                          >
                            Cancel
                          </Button>
                        </>
                      ) : (
                        <Button
                          size="sm"
                          variant="danger"
                          disabled={discard.busy}
                          onClick={() => setConfirmDiscardId(isolation.id)}
                        >
                          Discard…
                        </Button>
                      )}
                    </div>
                  ) : null}
                </div>
              );
            })}
          </div>
        )}
      </Card>

      <div className="grid grid-cols-1 gap-6 lg:grid-cols-2 min-w-0">
        <Card
          title="Control plane"
          hint={
            {
              current: 'live',
              loading: 'loading',
              stale: 'last known',
              unavailable: 'unavailable',
            }[statusState]
          }
          className="border-l-2 border-l-blue"
        >
          <div className="grid grid-cols-1 min-w-0">
            <div className="flex items-center justify-between gap-4 py-2 border-b border-border-soft text-[13px]">
              <span className="text-muted shrink-0">Policy mode</span>
              <Code>{status.data?.policy?.mode ?? '—'}</Code>
            </div>
            <div className="flex items-center justify-between gap-4 py-2 border-b border-border-soft text-[13px] min-w-0">
              <span className="text-muted shrink-0">Workspace</span>
              <Code className="truncate">{status.data?.workspace?.projectRoot ?? '—'}</Code>
            </div>
            <div className="flex items-center justify-between gap-4 py-2 text-[13px]">
              <span className="text-muted shrink-0">Version</span>
              <Code className="tabular-nums">{status.data?.server?.version ?? '—'}</Code>
            </div>
          </div>
          {statusState === 'stale' && (
            <p className="mt-2 mb-0 text-xs text-muted" role="status">
              Refresh failed. Showing the last known control-plane status.
            </p>
          )}
        </Card>

        <Card
          title="Fleet quick view"
          hint="per-folder MCP servers"
          className="border-l-2 border-l-accent"
        >
          {fleet.error !== null && instances.length > 0 ? (
            <p className="mt-0 mb-2 text-xs text-warn" role="status">
              Refresh failed. Showing last known instances.
            </p>
          ) : null}
          {fleet.loading ? (
            <SkeletonRows rows={3} />
          ) : !Array.isArray(fleet.data?.instances) ||
            (fleet.error !== null && instances.length === 0) ? (
            <p className="m-0 text-sm text-muted" role="status">
              Fleet status unavailable.
            </p>
          ) : (
            <DataTable
              head={['Instance', 'MCP port', 'Fleet state']}
              rows={instances.map((i) => [
                <Code key="id">{i.id}</Code>,
                <Code key="p" className="tabular-nums">
                  {i.port}
                </Code>,
                <StatePill key="s" value={i.state} />,
              ])}
              empty={
                <EmptyState
                  icon={<Boxes size={22} aria-hidden="true" />}
                  title="No instances yet"
                  hint="Provision a folder from the Fleet screen to give it its own governed MCP server."
                />
              }
            />
          )}
        </Card>
      </div>

      {observedIds && bindings === 0 && mission.error === null ? null : (
        <Card title="Workspace Capsules" className="border-l-2 border-l-warn">
          <dl className="m-0 grid grid-cols-1 gap-3 text-sm sm:grid-cols-2">
            <div className="rounded-[6px] border border-border bg-well p-3">
              <dt className="text-xs text-muted">Active capsule bindings</dt>
              <dd className="m-0 mt-1 font-mono text-base font-semibold text-fg tabular-nums">
                {countValue(bindings ?? 0, freshness(mission, observedBindings))}
              </dd>
            </div>
            <div className="rounded-[6px] border border-border bg-well p-3">
              <dt className="text-xs text-muted">Distinct principal IDs</dt>
              <dd className="m-0 mt-1 font-mono text-base font-semibold text-fg tabular-nums">
                {countValue(principalIds ?? 0, freshness(mission, observedIds))}
              </dd>
            </div>
          </dl>
          <p className="mt-2.5 mb-0 text-xs text-muted">
            These counts do not verify independent users or isolated run slots.
          </p>
        </Card>
      )}
    </div>
  );
}
