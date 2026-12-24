import { useState } from 'react';
import {
  Activity,
  Boxes,
  Cpu,
  FolderGit2,
  ListChecks,
  Plug,
  Share2,
  ShieldAlert,
  Unlock,
  Workflow,
  Wrench,
} from 'lucide-react';
import { Link } from 'react-router-dom';
import { api } from '../api';
import { useAction, useApi } from '../hooks';
import { useI18n } from '../i18n';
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
import { LiveActivityStreamPanel } from '../LiveActivityStreamPanel';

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

function countValue(count: number, state: Freshness, tx: (vi: string, en: string) => string) {
  if (state === 'current') return count;
  if (state === 'stale') {
    return (
      <>
        {count}{' '}
        <span className="text-xs font-normal text-muted">{tx('Gần nhất', 'Last known')}</span>
      </>
    );
  }
  return (
    <span className="text-sm font-normal text-muted">
      {state === 'loading' ? tx('Đang tải…', 'Loading…') : tx('Không khả dụng', 'Unavailable')}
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
        'grid gap-2 rounded-[6px] border border-border/80 bg-panel px-3.5 py-2.5 border-l-2 sm:flex sm:items-center sm:justify-between min-w-0',
        active ? 'border-l-accent' : 'border-l-blue',
      )}
    >
      <div className="min-w-0 grid gap-1">
        <div className="flex flex-wrap items-center gap-2 min-w-0">
          <span className="font-mono text-xs font-semibold text-fg truncate">
            {session.clientName ?? 'mcp-agent'}
          </span>
          {session.clientVersion ? (
            <span className="rounded-[3px] bg-subtle px-1.5 py-0.5 font-mono text-[11px] text-secondary">
              v{session.clientVersion}
            </span>
          ) : null}
          <span className="rounded-[3px] bg-info-surface px-1.5 py-0.5 font-mono text-[11px] text-blue">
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
            'inline-flex items-center gap-1.5 rounded-[4px] px-2 py-0.5',
            active
              ? 'bg-accent-surface text-accent font-medium'
              : 'bg-well text-secondary',
          )}
        >
          <Activity size={11} aria-hidden="true" />
          {session.activeRequests} in-flight
        </span>
        <span className="inline-flex items-center rounded-[4px] bg-well px-2 py-0.5 text-fg">
          {session.totalRequests} served
        </span>
      </div>
    </div>
  );
}

interface McpSessionsOverviewPayload {
  hostStation?: {
    activeRoot: string;
    totalTools: number;
    writeFreeze: boolean;
    policyMode: string;
    httpPort: number;
  };
  telemetry?: {
    activeSessions: number;
    inFlightRequests: number;
    sessions: ActiveMcpClientSessionView[];
  };
}

function ActiveHostStationAndPanicBar({ onMutated }: { onMutated: () => void }) {
  const { tx } = useI18n();
  const toast = useToast();
  const live = useApi<McpSessionsOverviewPayload>('/mcp-sessions', 5000);
  const [panicBusy, setPanicBusy] = useState(false);
  const [unfreezeBusy, setUnfreezeBusy] = useState(false);
  const [disconnectingId, setDisconnectingId] = useState<string | null>(null);

  const station = live.data?.hostStation;
  const sessions = live.data?.telemetry?.sessions ?? [];
  const isFrozen = Boolean(station?.writeFreeze);

  const handlePanicStop = async () => {
    setPanicBusy(true);
    try {
      const res = await api<{
        disconnectedSessions?: number;
        deniedApprovals?: number;
        stoppedProcesses?: number;
      }>('/mcp-sessions/panic-stop', {
        method: 'POST',
        body: { freezeWrites: true },
      });
      live.reload();
      onMutated();
      toast(
        'info',
        tx(
          `Dừng Khẩn Cấp hoàn tất: ngắt ${res.disconnectedSessions ?? 0} phiên AI, từ chối ${res.deniedApprovals ?? 0} lệnh chờ & bật Khóa Ghi!`,
          `Emergency Panic Stop complete: disconnected ${res.disconnectedSessions ?? 0} sessions, denied ${res.deniedApprovals ?? 0} approvals & froze writes!`,
        ),
      );
    } catch (err) {
      toast('error', err instanceof Error ? err.message : String(err));
    } finally {
      setPanicBusy(false);
    }
  };

  const handleUnfreeze = async () => {
    setUnfreezeBusy(true);
    try {
      await api('/mission-control/write-freeze', {
        method: 'POST',
        body: { enabled: false },
      });
      live.reload();
      onMutated();
      toast('success', tx('Đã mở lại quyền ghi cho Trạm điều khiển!', 'Write freeze lifted!'));
    } catch (err) {
      toast('error', err instanceof Error ? err.message : String(err));
    } finally {
      setUnfreezeBusy(false);
    }
  };

  const handleDisconnectOne = async (sessionId: string) => {
    setDisconnectingId(sessionId);
    try {
      await api('/mcp-sessions/disconnect', {
        method: 'POST',
        body: { sessionId },
      });
      live.reload();
      onMutated();
      toast('success', tx(`Đã ngắt phiên AI ${sessionId.slice(0, 8)}`, `Disconnected session ${sessionId.slice(0, 8)}`));
    } catch (err) {
      toast('error', err instanceof Error ? err.message : String(err));
    } finally {
      setDisconnectingId(null);
    }
  };

  return (
    <Card
      className={cx(
        'border-l-2',
        isFrozen ? 'border-danger-border bg-danger-surface border-l-danger' : 'border-accent-border/80 bg-panel border-l-accent',
      )}
    >
      <div className="grid gap-3 min-w-0">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="grid gap-1 min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <span className="inline-flex items-center gap-1.5 rounded-[4px] border border-accent-border bg-accent-surface px-2 py-0.5 font-mono text-[11px] font-semibold text-accent">
                <span className="h-2 w-2 rounded-[2px] bg-accent animate-pulse-dot" aria-hidden />
                {tx('TRẠM CHỦ MẶC ĐỊNH ĐANG BẬT', 'HOST STATION LIVE')}
              </span>
              {station ? (
                <>
                  <Code className="text-xs font-semibold text-fg">{station.activeRoot}</Code>
                  <span className="rounded-[4px] bg-well px-2 py-0.5 font-mono text-[11px] text-secondary tabular-nums">
                    {station.totalTools} {tx('công cụ sẵn sàng', 'governed tools')} · :{station.httpPort}
                  </span>
                </>
              ) : null}
              {isFrozen ? (
                <span className="rounded-[4px] border border-danger-border bg-well px-2 py-0.5 font-mono text-[11px] font-semibold text-danger">
                  {tx('ĐANG KHÓA GHI (WRITE FREEZE)', 'WRITE FREEZE ACTIVE')}
                </span>
              ) : null}
            </div>
            <p className="m-0 text-xs text-secondary">
              {tx(
                'Trạm chủ sơ cấp luôn hoạt động ngay cả khi danh sách Fleet phụ bằng 0. Bạn có thể chạy Chuỗi Tự Động Studio hoặc ngắt khẩn cấp mọi phiên AI bất kỳ lúc nào.',
                'Primary Host Station is active immediately even with 0 secondary Fleet instances. Run Studio Pipelines or trigger Emergency Panic Stop anytime.',
              )}
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <Link
              to="/pipelines"
              className="inline-flex items-center gap-1.5 rounded-[4px] border border-accent-border bg-accent-deep px-3 py-1.5 text-xs font-semibold text-accent hover:bg-raised transition-colors no-underline"
            >
              <Workflow size={13} aria-hidden />
              <span>{tx('Chuỗi Tự Động & Undo', 'Studio Pipelines')}</span>
            </Link>
            {isFrozen ? (
              <Button size="sm" variant="primary" busy={unfreezeBusy} onClick={() => void handleUnfreeze()}>
                <Unlock size={13} aria-hidden />
                <span>{tx('Mở khóa ghi', 'Lift Write Freeze')}</span>
              </Button>
            ) : null}
            <Button size="sm" variant="danger" busy={panicBusy} onClick={() => void handlePanicStop()}>
              <ShieldAlert size={13} aria-hidden />
              <span>{tx('Dừng Khẩn Cấp (Panic Stop)', 'Panic Stop')}</span>
            </Button>
          </div>
        </div>

        {sessions.length > 0 ? (
          <div className="flex flex-wrap items-center gap-2 pt-2 border-t border-border-soft">
            <span className="font-mono text-[11px] text-secondary">
              {tx(`Phiên AI trực tuyến (${sessions.length}):`, `Live AI sessions (${sessions.length}):`)}
            </span>
            {sessions.map((s) => (
              <span
                key={s.id}
                className="inline-flex items-center gap-1.5 rounded-[4px] border border-border bg-well px-2 py-0.5 font-mono text-[11px] text-fg"
              >
                <span className="text-accent">●</span>
                <span>{s.clientName ?? 'mcp-agent'}</span>
                <span className="text-muted">({s.id.slice(0, 6)})</span>
                <button
                  type="button"
                  disabled={disconnectingId === s.id}
                  onClick={() => void handleDisconnectOne(s.id)}
                  className="ml-1 rounded-[3px] border border-danger-border bg-danger-surface px-1.5 py-0.2 text-[10px] text-danger hover:bg-raised cursor-pointer"
                >
                  {tx('Ngắt', 'Drop')}
                </button>
              </span>
            ))}
          </div>
        ) : null}
      </div>
    </Card>
  );
}

export function OverviewScreen() {
  const { tx } = useI18n();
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
        title={tx('Tổng quan Hệ thống', 'Overview')}
        subtitle={tx(
          'Trạng thái trực tiếp của trạm điều khiển, các phiên AI đang kết nối song song và thư mục máy chủ.',
          'Live control-plane telemetry, parallel MCP session matrix, and governed host workspaces.',
        )}
      />

      {typeof window !== 'undefined' ? (
        <ActiveHostStationAndPanicBar
          onMutated={() => {
            status.reload();
            approvals.reload();
            mission.reload();
          }}
        />
      ) : null}

      {hasFleet && instances.length === 0 ? (
        <Card className="border-l-2 border-l-accent">
          <div className="flex flex-wrap items-center justify-between gap-4">
            <div className="min-w-0 max-w-2xl">
              <h2 className="m-0 font-display text-base font-semibold text-fg">
                {tx('Cho phép AI làm việc trên máy tính này', 'Make this computer available to AI')}
              </h2>
              <p className="mt-2 mb-0 text-sm text-secondary leading-relaxed">
                {fleetState === 'stale' &&
                  tx(
                    'Danh sách Fleet ghi nhận gần nhất đang trống. Mở mục Fleet để kiểm tra trạng thái hiện tại. ',
                    'The last known Fleet inventory was empty. Check Fleet for the current status. ',
                  )}
                {tx(
                  'Bắt đầu ngay với thư mục gốc mặc định mà không cần chọn đường dẫn phức tạp hay cài tiện ích VS Code.',
                  'Start with a suggested workspace, without browsing folders or installing a VS Code extension. Host-level AI access still requires a signed owner session.',
                )}
              </p>
            </div>
            <Link
              to="/fleet"
              className="inline-flex min-h-10 items-center gap-2 rounded-[6px] border border-accent-border bg-accent-deep px-4 py-2 text-sm font-semibold text-accent hover:bg-raised transition-colors no-underline"
            >
              {tx('Thiết lập quyền AI', 'Set up AI access')}
            </Link>
          </div>
        </Card>
      ) : null}

      <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2 xl:grid-cols-4">
        <Stat
          label={tx('máy trạm đang chạy', 'instances running')}
          value={countValue(running, fleetState, tx)}
          icon={<Boxes size={17} aria-hidden="true" />}
          tone={fleetState === 'current' && running > 0 ? 'good' : 'default'}
        />
        <Stat
          label={tx('thư mục đã khởi tạo', 'folders provisioned')}
          value={countValue(instances.length, fleetState, tx)}
          icon={<FolderGit2 size={17} aria-hidden="true" />}
        />
        <Stat
          label={tx('cổng tunnel công khai', 'public tunnels')}
          value={countValue(liveTunnels, tunnelState, tx)}
          icon={<Share2 size={17} aria-hidden="true" />}
          tone={tunnelState === 'current' && liveTunnels > 0 ? 'warn' : 'default'}
        />
        <Stat
          label={tx('yêu cầu chờ duyệt', 'pending approvals')}
          value={countValue(pending, approvalState, tx)}
          icon={<ListChecks size={17} aria-hidden="true" />}
          tone={approvalState === 'current' && pending > 0 ? 'warn' : 'default'}
        />
      </div>

      {pending > 0 ? (
        <Card className="border-warn-border bg-warn-surface border-l-2 border-l-warn">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="text-[13px] text-warn tabular-nums">
              {approvalState === 'stale'
                ? tx(
                    `Ghi nhận gần nhất có ${pending} yêu cầu đang chờ phê duyệt. Mở mục Phê duyệt để kiểm tra.`,
                    `The last known snapshot showed ${pending} pending approval request${pending > 1 ? 's' : ''}. Open Approvals to check.`,
                  )
                : tx(
                    `Có ${pending} yêu cầu đang chờ bạn phê duyệt.`,
                    `${pending} approval request${pending > 1 ? 's' : ''} waiting for your decision.`,
                  )}
            </div>
            <Link
              to="/approvals"
              className="inline-flex items-center rounded-[4px] border border-warn-border bg-well px-3 py-1.5 text-xs font-medium text-warn hover:bg-raised transition-colors no-underline"
            >
              {tx('Xem phê duyệt', 'Review approvals')}
            </Link>
          </div>
        </Card>
      ) : null}

      {typeof window !== 'undefined' ? <LiveActivityStreamPanel /> : null}

      {mcpRuntime ? (
        <Card
          title={tx('Đa nhiệm Thần kinh & Mặt phẳng Giác quan', 'Neural Concurrency & Sensory Plane')}
          className="border-l-2 border-l-accent"
          hint={
            <span className="inline-flex items-center gap-1.5 rounded-[4px] bg-accent-surface px-2 py-0.5 font-mono text-[11px] text-accent">
              <Cpu size={11} aria-hidden="true" />
              {status.data?.server?.transport ?? 'streamable-http'}
            </span>
          }
        >
          <div className="grid gap-4 min-w-0">
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
              <div className="rounded-[6px] bg-accent-surface p-3.5 border-l-2 border-l-accent min-w-0">
                <div className="font-mono text-[11px] uppercase tracking-wider text-secondary">
                  {tx('Giới hạn phiên AI', 'Session cap')}
                </div>
                <div className="mt-1 font-mono text-base font-bold text-accent">
                  {mcpRuntime.unlimitedSessions ? 'UNLIMITED' : 'BOUNDED'}
                </div>
                <div className="mt-0.5 text-xs text-secondary truncate">
                  {mcpRuntime.unlimitedSessions
                    ? tx('∞ bộ não AI chạy song song', '∞ parallel AI brains')
                    : tx('giới hạn theo chính sách', 'governed session cap')}
                </div>
              </div>

              <div className="rounded-[6px] bg-well p-3.5 border-l-2 border-l-blue min-w-0">
                <div className="font-mono text-[11px] uppercase tracking-wider text-muted">
                  {tx('Bề mặt công cụ', 'Tool surface')}
                </div>
                <div className="mt-1 font-mono text-base font-bold text-fg tabular-nums truncate">
                  {toolSurfaceLabel}
                </div>
                <div className="mt-0.5 text-xs text-muted truncate">
                  {mcpRuntime.unlimitedTools
                    ? tx('mở toàn bộ giác quan máy chủ', 'unrestricted host organs')
                    : tx('lọc theo cấu hình preset', 'preset-scoped surface')}
                </div>
              </div>

              <div className="rounded-[6px] bg-well p-3.5 min-w-0">
                <div className="font-mono text-[11px] uppercase tracking-wider text-muted">
                  {tx('Phiên MCP đang mở', 'Active MCP sessions')}
                </div>
                <div className="mt-1 font-mono text-base font-bold text-fg tabular-nums">
                  {mcpRuntime.activeSessions}
                </div>
                <div className="mt-0.5 font-mono text-xs text-muted tabular-nums truncate">
                  {mcpRuntime.activeTransports}{' '}
                  {tx(
                    'kênh kết nối trực tiếp',
                    `live transport${mcpRuntime.activeTransports === 1 ? '' : 's'}`,
                  )}
                </div>
              </div>

              <div className="rounded-[6px] bg-well p-3.5 min-w-0">
                <div className="font-mono text-[11px] uppercase tracking-wider text-muted">
                  {tx('Lệnh đang xử lý song song', 'In-flight parallel calls')}
                </div>
                <div className="mt-1 font-mono text-base font-bold text-accent tabular-nums">
                  {mcpRuntime.inFlightRequests}
                </div>
                <div className="mt-0.5 text-xs text-muted truncate">
                  {tx('thực thi đồng thời', 'concurrent executions')}
                </div>
              </div>

              <div className="rounded-[6px] bg-well p-3.5 min-w-0">
                <div className="font-mono text-[11px] uppercase tracking-wider text-muted">
                  {tx('Tổng yêu cầu đã phục vụ', 'Total requests served')}
                </div>
                <div className="mt-1 font-mono text-base font-bold text-fg tabular-nums">
                  {mcpRuntime.totalRequestsServed}
                </div>
                <div className="mt-0.5 font-mono text-xs text-muted tabular-nums truncate">
                  {mcpRuntime.totalSessionsCreated} {tx('phiên đã tạo', 'created total')}
                </div>
              </div>

              <div className="rounded-[6px] bg-well p-3.5 min-w-0">
                <div className="font-mono text-[11px] uppercase tracking-wider text-muted">
                  {tx('Dung lượng gói tối đa', 'Max payload')}
                </div>
                <div className="mt-1 font-mono text-base font-bold text-blue tabular-nums">
                  {maxPayloadMb} MB
                </div>
                <div className="mt-0.5 text-xs text-muted truncate">
                  {tx('trần dữ liệu JSON-RPC', 'JSON-RPC body ceiling')}
                </div>
              </div>
            </div>

            <div className="rounded-[6px] bg-well/80 p-3.5 grid gap-3 min-w-0">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2 min-w-0">
                  <span className="font-mono text-[11px] font-semibold uppercase tracking-wider text-secondary">
                    {tx('Các phiên AI đang kết nối trực tiếp', 'Live Connected AI Agent Sessions')}
                  </span>
                  <span className="rounded-[4px] bg-subtle px-2 py-0.5 font-mono text-[11px] text-fg tabular-nums">
                    {mcpRuntime.sessions.length}
                  </span>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <Link
                    to="/settings"
                    className="inline-flex items-center gap-1.5 rounded-[4px] border border-accent-border bg-accent-deep px-2.5 py-1 text-xs font-medium text-accent hover:bg-raised transition-colors no-underline"
                  >
                    <Plug size={12} aria-hidden="true" />
                    {tx('Kết nối AI 1-Chạm', 'Connect AI Agent')}
                  </Link>
                  <Link
                    to="/tools"
                    className="inline-flex items-center gap-1.5 rounded-[4px] border border-border/80 bg-raised px-2.5 py-1 text-xs font-medium text-fg hover:border-border-strong transition-colors no-underline"
                  >
                    <Wrench size={12} aria-hidden="true" />
                    {tx('Xem giác quan & công cụ', 'Inspect Senses')}
                  </Link>
                </div>
              </div>

              {mcpRuntime.sessions.length === 0 ? (
                <div className="rounded-[6px] bg-panel p-3.5 border-l-2 border-l-blue">
                  <p className="m-0 text-xs text-secondary leading-relaxed">
                    {tx(
                      'Sẵn sàng đón nhận kết nối đồng thời từ Gemini, Claude, ChatGPT, Cursor, Codex và các tác tử MCP tuỳ chỉnh mà không cần xếp hàng chờ.',
                      'Ready for simultaneous connections from ChatGPT, Claude, Cursor, Codex, and custom MCP agents. Connect as many parallel sessions as your workflow requires with zero session queuing.',
                    )}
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
        title={tx('Không gian cô lập tác vụ (Worktrees)', 'Managed task isolations')}
        hint={tx('nhánh cục bộ trên máy · không đẩy lên GitHub', 'local worktrees · not GitHub remote branches')}
        className="border-l-2 border-l-blue"
      >
        <ErrorNote message={discard.error} />
        {mission.loading ? (
          <p className="m-0 text-sm text-muted" role="status">
            {tx('Đang tải danh sách vùng cô lập…', 'Loading task isolations…')}
          </p>
        ) : !Array.isArray(isolations) || (mission.error !== null && isolations.length === 0) ? (
          <p className="m-0 text-sm text-muted" role="status">
            {tx('Không thể kiểm tra trạng thái vùng cô lập.', 'Task isolation status unavailable.')}
          </p>
        ) : isolations.length === 0 ? (
          <p className="m-0 text-sm text-muted">
            {tx('Chưa có vùng cô lập tác vụ nào đang mở.', 'No managed task isolations.')}
          </p>
        ) : (
          <div className="grid gap-3">
            {mission.error !== null && (
              <p className="m-0 text-xs text-warn" role="status">
                {tx('Làm mới thất bại. Đang hiển thị danh sách ghi nhận gần nhất.', 'Refresh failed. Showing last known worktrees.')}
              </p>
            )}
            {isolations.map((isolation) => {
              const healthy = isolation.observedHealth === 'present_consistent';
              const eligible =
                healthy && (isolation.state === 'active' || isolation.state === 'rolled_back');
              const healthLabel: Record<string, string> = {
                present_consistent: tx('Sẵn sàng', 'Available'),
                missing_worktree: tx('Thiếu thư mục worktree', 'Worktree missing'),
                identity_mismatch: tx('Lệch định danh', 'Identity mismatch'),
                unverifiable: tx('Không thể xác minh', 'Unable to verify'),
                terminal_record: tx('Không khả dụng', 'Not available'),
              };
              const confirming = confirmDiscardId === isolation.id;
              return (
                <div
                  key={isolation.id}
                  className={cx(
                    'grid gap-2 rounded-[6px] border border-border/80 bg-well p-3.5 border-l-2 sm:flex sm:items-center sm:justify-between min-w-0',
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
                      {mission.error === null
                        ? tx('Tình trạng', 'Health')
                        : tx('Tình trạng gần nhất', 'Last known health')}
                      :{' '}
                      {healthLabel[isolation.observedHealth ?? ''] ??
                        tx('Chưa rõ tình trạng', 'Health unavailable')}
                    </p>
                    {confirming ? (
                      <p className="m-0 text-xs text-danger">
                        {tx(
                          'Xoá bỏ sẽ gỡ vĩnh viễn thư mục worktree và nhánh tác vụ cục bộ này (bao gồm thay đổi chưa lưu). Các nhánh trên kho chính không bị ảnh hưởng.',
                          'Discard permanently removes this local worktree and local task branch, including uncommitted changes. Back up any needed files first. Remote GitHub branches are unaffected.',
                        )}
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
                                  toast('success', tx('Đã dọn vùng cô lập cục bộ', 'Local isolation discarded'));
                                })
                            }
                          >
                            {tx('Xác nhận xoá', 'Confirm discard')}
                          </Button>
                          <Button
                            size="sm"
                            variant="ghost"
                            disabled={discard.busy}
                            onClick={() => setConfirmDiscardId(null)}
                          >
                            {tx('Huỷ', 'Cancel')}
                          </Button>
                        </>
                      ) : (
                        <Button
                          size="sm"
                          variant="danger"
                          disabled={discard.busy}
                          onClick={() => setConfirmDiscardId(isolation.id)}
                        >
                          {tx('Dọn dẹp…', 'Discard…')}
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
          title={tx('Trạm điều khiển trung tâm', 'Control plane')}
          hint={
            {
              current: tx('trực tuyến', 'live'),
              loading: tx('đang tải', 'loading'),
              stale: tx('gần nhất', 'last known'),
              unavailable: tx('ngoại tuyến', 'unavailable'),
            }[statusState]
          }
          className="border-l-2 border-l-blue"
        >
          <div className="grid grid-cols-1 min-w-0">
            <div className="flex items-center justify-between gap-4 py-2.5 border-b border-border-soft text-[13px]">
              <span className="text-muted shrink-0">{tx('Chế độ chính sách', 'Policy mode')}</span>
              <Code>{status.data?.policy?.mode ?? '—'}</Code>
            </div>
            <div className="flex items-center justify-between gap-4 py-2.5 border-b border-border-soft text-[13px] min-w-0">
              <span className="text-muted shrink-0">{tx('Thư mục gốc', 'Workspace')}</span>
              <Code className="truncate">{status.data?.workspace?.projectRoot ?? '—'}</Code>
            </div>
            <div className="flex items-center justify-between gap-4 py-2.5 text-[13px]">
              <span className="text-muted shrink-0">{tx('Phiên bản', 'Version')}</span>
              <Code className="tabular-nums">{status.data?.server?.version ?? '—'}</Code>
            </div>
          </div>
          {statusState === 'stale' && (
            <p className="mt-2 mb-0 text-xs text-muted" role="status">
              {tx(
                'Làm mới thất bại. Đang hiển thị trạng thái ghi nhận gần nhất.',
                'Refresh failed. Showing the last known control-plane status.',
              )}
            </p>
          )}
        </Card>

        <Card
          title={tx('Xem nhanh Máy trạm Fleet', 'Fleet quick view')}
          hint={tx('máy chủ MCP theo từng thư mục', 'per-folder MCP servers')}
          className="border-l-2 border-l-accent"
        >
          {fleet.error !== null && instances.length > 0 ? (
            <p className="mt-0 mb-2 text-xs text-warn" role="status">
              {tx('Làm mới thất bại. Đang hiển thị danh sách gần nhất.', 'Refresh failed. Showing last known instances.')}
            </p>
          ) : null}
          {fleet.loading ? (
            <SkeletonRows rows={3} />
          ) : !Array.isArray(fleet.data?.instances) ||
            (fleet.error !== null && instances.length === 0) ? (
            <p className="m-0 text-sm text-muted" role="status">
              {tx('Không thể tải trạng thái Fleet.', 'Fleet status unavailable.')}
            </p>
          ) : (
            <DataTable
              head={[
                tx('Máy trạm', 'Instance'),
                tx('Cổng MCP', 'MCP port'),
                tx('Trạng thái', 'Fleet state'),
              ]}
              rows={instances.map((i) => [
                <div key="id" className="flex items-center gap-2 min-w-0">
                  {i.name ? <span className="font-medium text-fg truncate">{i.name}</span> : null}
                  <Code>{i.id}</Code>
                </div>,
                <Code key="p" className="tabular-nums">
                  {i.port}
                </Code>,
                <StatePill key="s" value={i.state} />,
              ])}
              empty={
                <EmptyState
                  icon={<Boxes size={22} aria-hidden="true" />}
                  title={tx('Chưa có máy trạm nào', 'No instances yet')}
                  hint={tx(
                    'Khởi tạo một thư mục bên mục Fleet để cấp riêng máy chủ MCP độc lập.',
                    'Provision a folder from the Fleet screen to give it its own governed MCP server.',
                  )}
                />
              }
            />
          )}
        </Card>
      </div>

      {observedIds && bindings === 0 && mission.error === null ? null : (
        <Card
          title={tx('Phiên uỷ quyền Capsule', 'Workspace Capsules')}
          className="border-l-2 border-l-warn"
        >
          <dl className="m-0 grid grid-cols-1 gap-3 text-sm sm:grid-cols-2">
            <div className="rounded-[6px] bg-well p-3.5">
              <dt className="text-xs text-muted">
                {tx('Liên kết Capsule đang hoạt động', 'Active capsule bindings')}
              </dt>
              <dd className="m-0 mt-1 font-mono text-base font-semibold text-fg tabular-nums">
                {countValue(bindings ?? 0, freshness(mission, observedBindings), tx)}
              </dd>
            </div>
            <div className="rounded-[6px] bg-well p-3.5">
              <dt className="text-xs text-muted">
                {tx('Định danh tác tử phân biệt', 'Distinct principal IDs')}
              </dt>
              <dd className="m-0 mt-1 font-mono text-base font-semibold text-fg tabular-nums">
                {countValue(principalIds ?? 0, freshness(mission, observedIds), tx)}
              </dd>
            </div>
          </dl>
          <p className="mt-2.5 mb-0 text-xs text-muted">
            {tx(
              'Số liệu này phản ánh số phiên kết nối được uỷ quyền, không đồng nghĩa với các luồng cô lập độc lập.',
              'These counts do not verify independent users or isolated run slots.',
            )}
          </p>
        </Card>
      )}
    </div>
  );
}
