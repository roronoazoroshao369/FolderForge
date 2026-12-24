import { useEffect, useState } from 'react';
import { BrowserRouter, NavLink, Navigate, Route, Routes, useLocation } from 'react-router-dom';
import {
  Boxes,
  Command,
  Cpu,
  FolderGit2,
  LayoutDashboard,
  ListChecks,
  Menu,
  Puzzle,
  ScrollText,
  Settings as SettingsIcon,
  Share2,
  Workflow,
  Wrench,
  X,
} from 'lucide-react';
import { getToken } from './api';
import { CommandPalette, triggerOpenCommandPalette } from './CommandPalette';
import { useApi } from './hooks';
import { I18nProvider, LocaleSwitch, useI18n } from './i18n';
import { ToastProvider, cx } from './ui';
import type { StatusSnapshot } from './types';
import { OverviewScreen } from './screens/Overview';
import { FleetScreen } from './screens/Fleet';
import { ToolsScreen } from './screens/Tools';
import { TunnelsScreen } from './screens/Tunnels';
import { WorkspacesScreen } from './screens/Workspaces';
import { PluginsScreen } from './screens/Plugins';
import { PipelinesScreen } from './screens/Pipelines';
import { ApprovalsScreen } from './screens/Approvals';
import { AuditScreen } from './screens/Audit';
import { SettingsScreen } from './screens/Settings';

const NAV = [
  { to: '/', vi: 'Tổng quan', en: 'Overview', code: '01', icon: LayoutDashboard, end: true },
  { to: '/fleet', vi: 'Máy trạm Fleet', en: 'Fleet', code: '02', icon: Boxes },
  { to: '/tools', vi: 'Công cụ & Giác quan', en: 'Tools & Senses', code: '03', icon: Wrench },
  { to: '/tunnels', vi: 'Cổng Tunnels', en: 'Tunnels', code: '04', icon: Share2 },
  { to: '/workspaces', vi: 'Thư mục làm việc', en: 'Workspaces', code: '05', icon: FolderGit2 },
  { to: '/plugins', vi: 'Kho Plugins & MCP', en: 'Plugins', code: '06', icon: Puzzle },
  { to: '/pipelines', vi: 'Chuỗi Tự Động & Undo', en: 'Pipelines & Undo', code: '07', icon: Workflow },
  { to: '/approvals', vi: 'Phê duyệt', en: 'Approvals', code: '08', icon: ListChecks },
  { to: '/audit', vi: 'Nhật ký Audit', en: 'Audit', code: '09', icon: ScrollText },
  { to: '/settings', vi: 'Cài đặt & MCP', en: 'Settings & MCP', code: '10', icon: SettingsIcon },
] as const;

function Shell() {
  const { tx } = useI18n();
  const location = useLocation();
  const [drawerOpen, setDrawerOpen] = useState(false);
  const status = useApi<StatusSnapshot>('/status', 8000);
  const active =
    NAV.find((n) => ('end' in n && n.end ? location.pathname === n.to : location.pathname.startsWith(n.to))) ??
    NAV[0];

  useEffect(() => {
    setDrawerOpen(false);
  }, [location.pathname]);

  const activeMcpSessions = status.data?.mcpRuntime?.activeSessions ?? 0;
  const inFlightCalls = status.data?.mcpRuntime?.inFlightRequests ?? 0;
  const activeTools = status.data?.tools?.active;
  const pendingApprovals = status.data?.pendingApprovals ?? 0;
  const hasToken = Boolean(getToken());
  const activeLabel = tx(active.vi, active.en);

  return (
    <div className="grid min-h-screen min-w-0 grid-cols-[minmax(0,1fr)] md:grid-cols-[252px_minmax(0,1fr)]">
      <a
        href="#mc-main-workspace"
        className="sr-only focus:not-sr-only focus:fixed focus:top-2 focus:left-2 focus:z-50 rounded-[4px] border border-accent-border bg-panel px-3 py-1.5 font-mono text-xs text-accent"
      >
        {tx('Chuyển đến vùng làm việc chính', 'Skip to main workspace')}
      </a>

      {/* Desktop Precision Command Rail */}
      <aside className="hidden md:flex md:sticky md:top-0 md:h-screen md:flex-col gap-5 p-4 border-r border-border/80 bg-well">
        <div className="flex items-center gap-3 px-1 pb-4 border-b border-border-soft">
          <span className="grid place-items-center w-9 h-9 rounded-[6px] border border-accent-border bg-accent-surface text-accent font-display text-sm font-bold tracking-tight shrink-0">
            FF
          </span>
          <div className="min-w-0 leading-tight">
            <strong className="block font-display text-sm tracking-tight text-fg truncate">FolderForge</strong>
            <span className="block font-mono text-[11px] uppercase tracking-[0.12em] text-muted">
              Mission Control
            </span>
          </div>
        </div>

        <nav aria-label="Primary navigation" className="flex flex-col gap-1">
          {NAV.map((item) => {
            const label = tx(item.vi, item.en);
            const showPendingBadge = item.to === '/approvals' && pendingApprovals > 0;
            return (
              <NavLink
                key={item.to}
                to={item.to}
                end={'end' in item && item.end}
                className={({ isActive }) =>
                  cx(
                    'flex items-center justify-between gap-2 rounded-[6px] border-l-2 px-3 py-2 text-[13px] transition-colors',
                    isActive
                      ? 'border-l-accent bg-accent-surface text-accent font-medium'
                      : 'border-l-transparent text-secondary hover:text-fg hover:bg-raised/80',
                  )
                }
              >
                <span className="flex items-center gap-2.5 min-w-0">
                  <item.icon size={15} aria-hidden />
                  <span className="truncate">{label}</span>
                </span>
                {showPendingBadge ? (
                  <span className="rounded-[4px] border border-warn-border bg-warn-surface px-1.5 py-0.5 font-mono text-[11px] font-semibold text-warn tabular-nums">
                    {pendingApprovals}
                  </span>
                ) : (
                  <span className="font-mono text-[11px] text-muted">{item.code}</span>
                )}
              </NavLink>
            );
          })}
        </nav>

        <div className="mt-auto grid gap-2 rounded-[8px] border border-border/70 bg-panel/70 p-3.5">
          <div className="flex items-center justify-between gap-2 font-mono text-[11px] uppercase tracking-[0.08em] text-accent">
            <span className="inline-flex items-center gap-1.5">
              <Cpu size={12} aria-hidden /> Neural Bus
            </span>
            <span>∞ AI</span>
          </div>
          <div className="grid grid-cols-2 gap-2 pt-1.5 border-t border-border-soft font-mono text-[11px]">
            <div>
              <div className="text-fg font-semibold tabular-nums">{activeMcpSessions}</div>
              <div className="text-[11px] text-muted">{tx('phiên MCP', 'MCP brains')}</div>
            </div>
            <div>
              <div className="text-fg font-semibold tabular-nums">{activeTools ?? '—'}</div>
              <div className="text-[11px] text-muted">{tx('công cụ/giác quan', 'senses/tools')}</div>
            </div>
          </div>
          <div className="font-mono text-[11px] text-muted pt-1.5 border-t border-border-soft">
            {tx('quản trị bởi policy + audit', 'governed by policy + audit')}
          </div>
        </div>
      </aside>

      {/* Mobile 375px Slide-Over Tactical Drawer (GPU transform + opacity only) */}
      {drawerOpen ? (
        <div className="fixed inset-0 z-40 md:hidden">
          <div
            className="absolute inset-0 bg-scrim animate-fade-in"
            onClick={() => setDrawerOpen(false)}
          />
          <aside
            id="mc-mobile-drawer"
            aria-label="Mobile navigation"
            className="relative z-10 flex h-full w-72 max-w-[84vw] flex-col gap-4 border-r border-border-strong bg-well p-4 shadow-pop animate-fade-in"
          >
            <div className="flex items-center justify-between gap-2 pb-3 border-b border-border-soft">
              <div className="flex items-center gap-2.5">
                <span className="grid place-items-center w-8 h-8 rounded-[6px] border border-accent-border bg-accent-surface text-accent font-display text-xs font-bold">
                  FF
                </span>
                <div>
                  <strong className="block font-display text-sm text-fg">FolderForge</strong>
                  <span className="block font-mono text-[11px] uppercase tracking-[0.1em] text-muted">
                    Mission Control
                  </span>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setDrawerOpen(false)}
                aria-label="Close navigation menu"
                className="rounded-[4px] p-1.5 text-muted hover:bg-raised hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/35 transition-colors cursor-pointer"
              >
                <X size={16} />
              </button>
            </div>
            <nav className="flex flex-col gap-1 overflow-y-auto">
              {NAV.map((item) => {
                const label = tx(item.vi, item.en);
                const showPendingBadge = item.to === '/approvals' && pendingApprovals > 0;
                return (
                  <NavLink
                    key={item.to}
                    to={item.to}
                    end={'end' in item && item.end}
                    className={({ isActive }) =>
                      cx(
                        'flex items-center justify-between gap-2 rounded-[6px] border-l-2 px-3 py-2.5 text-[13px] transition-colors',
                        isActive
                          ? 'border-l-accent bg-accent-surface text-accent font-medium'
                          : 'border-l-transparent text-secondary hover:text-fg hover:bg-raised/80',
                      )
                    }
                  >
                    <span className="flex items-center gap-2.5">
                      <item.icon size={15} aria-hidden />
                      {label}
                    </span>
                    {showPendingBadge ? (
                      <span className="rounded-[4px] border border-warn-border bg-warn-surface px-1.5 py-0.5 font-mono text-[11px] font-semibold text-warn tabular-nums">
                        {pendingApprovals}
                      </span>
                    ) : (
                      <span className="font-mono text-[11px] text-muted">{item.code}</span>
                    )}
                  </NavLink>
                );
              })}
            </nav>
          </aside>
        </div>
      ) : null}

      <main id="mc-main-workspace" className="min-w-0 flex flex-col">
        <header className="sticky top-0 z-20 flex items-center justify-between gap-3 px-4 sm:px-6 lg:px-8 py-3 border-b border-border/80 bg-glass backdrop-blur-md">
          <div className="flex items-center gap-2.5 min-w-0">
            <button
              type="button"
              onClick={() => setDrawerOpen(true)}
              aria-expanded={drawerOpen}
              aria-controls="mc-mobile-drawer"
              aria-label="Open navigation menu"
              className="inline-flex md:hidden items-center justify-center rounded-[4px] border border-border bg-raised p-1.5 text-fg hover:border-border-strong focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/35 transition-colors cursor-pointer"
            >
              <Menu size={16} />
            </button>
            <span className="w-2 h-2 rounded-[2px] bg-accent animate-pulse-dot shrink-0" aria-hidden />
            <span className="font-mono text-[11px] uppercase tracking-[0.1em] text-muted hidden sm:inline">
              [{active.code}]
            </span>
            <h1 className="m-0 font-display text-[15px] font-semibold tracking-tight truncate text-fg">
              {activeLabel}
            </h1>
          </div>

          <div className="flex items-center gap-1.5 sm:gap-2 shrink-0">
            {pendingApprovals > 0 ? (
              <NavLink
                to="/approvals"
                className="inline-flex items-center gap-1 rounded-[4px] border border-warn-border bg-warn-surface px-2 sm:px-2.5 py-1 font-mono text-[11px] font-semibold text-warn hover:bg-raised transition-colors tabular-nums"
              >
                <ListChecks size={12} aria-hidden />
                <span>{pendingApprovals}</span>
                <span className="hidden sm:inline">{tx('chờ duyệt', 'pending')}</span>
              </NavLink>
            ) : null}

            <NavLink
              to="/tools"
              title={tx(
                'Điều phối đa tác tử AI song song & Bus giác quan không giới hạn',
                'Parallel AI Agent Concurrency & Unrestricted Sensory Bus',
              )}
              className="hidden lg:inline-flex items-center gap-1.5 rounded-[4px] border border-border bg-well px-2.5 py-1 font-mono text-[11px] text-secondary hover:border-border-strong hover:text-fg transition-colors tabular-nums"
            >
              <span className="text-accent font-semibold">∞ AI</span>
              <span className="text-muted">·</span>
              <span>
                {activeMcpSessions} {tx('kết nối', 'active')}
              </span>
              {inFlightCalls > 0 ? (
                <>
                  <span className="text-muted">·</span>
                  <span className="text-warn">
                    {inFlightCalls} {tx('đang chạy', 'running')}
                  </span>
                </>
              ) : null}
            </NavLink>

            <button
              type="button"
              onClick={() => triggerOpenCommandPalette()}
              title={tx('Mở Bảng Lệnh Nhanh Toàn Cục (Ctrl+K / ⌘+K)', 'Open Global Command Palette (Ctrl+K / ⌘+K)')}
              className="inline-flex items-center gap-1.5 rounded-[4px] border border-accent-border/80 bg-accent-surface px-2 sm:px-2.5 py-1 font-mono text-[11px] font-semibold text-accent hover:bg-raised transition-colors cursor-pointer"
            >
              <Command size={12} aria-hidden />
              <span className="hidden md:inline">{tx('Lệnh nhanh', 'Search')}</span>
              <span className="hidden sm:inline rounded-[3px] bg-well px-1 py-0.2 text-[10px] text-fg">⌘K</span>
            </button>

            <LocaleSwitch />

            <NavLink
              to="/settings"
              className={({ isActive }) =>
                cx(
                  'hidden sm:inline-flex rounded-[4px] border px-2.5 sm:px-3 py-1 font-mono text-[11px] transition-colors',
                  isActive
                    ? 'border-accent-border bg-accent-surface text-accent'
                    : hasToken
                      ? 'border-border bg-well text-secondary hover:border-border-strong hover:text-fg'
                      : 'border-warn-border bg-warn-surface text-warn',
                )
              }
            >
              {hasToken ? tx('đã xác thực', 'auth · verified') : tx('nhập token', 'set token')}
            </NavLink>
          </div>
        </header>

        <div
          key={location.pathname}
          className="min-w-0 flex-1 w-full p-4 sm:p-6 lg:p-8 max-w-[1360px] mx-auto animate-fade-in"
        >
          <Routes>
            <Route path="/" element={<OverviewScreen />} />
            <Route path="/fleet" element={<FleetScreen />} />
            <Route path="/agent-loops" element={<Navigate to="/fleet" replace />} />
            <Route path="/responses" element={<Navigate to="/fleet" replace />} />
            <Route path="/tools" element={<ToolsScreen />} />
            <Route path="/tunnels" element={<TunnelsScreen />} />
            <Route path="/workspaces" element={<WorkspacesScreen />} />
            <Route path="/plugins" element={<PluginsScreen />} />
            <Route path="/pipelines" element={<PipelinesScreen />} />
            <Route path="/approvals" element={<ApprovalsScreen />} />
            <Route path="/audit" element={<AuditScreen />} />
            <Route path="/settings" element={<SettingsScreen />} />
            <Route path="*" element={<Navigate to="/" replace />} />
          </Routes>
        </div>

        {typeof window !== 'undefined' ? <CommandPalette /> : null}
      </main>
    </div>
  );
}

export function App() {
  // Served under /app by the dashboard server; plain / in vite dev.
  const basename = typeof window !== 'undefined' && window.location.pathname.startsWith('/app') ? '/app' : '/';
  return (
    <I18nProvider>
      <ToastProvider>
        <BrowserRouter basename={basename}>
          <Shell />
        </BrowserRouter>
      </ToastProvider>
    </I18nProvider>
  );
}
