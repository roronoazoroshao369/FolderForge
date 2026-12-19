import { useEffect, useState } from 'react';
import { BrowserRouter, NavLink, Navigate, Route, Routes, useLocation } from 'react-router-dom';
import {
  Boxes,
  Cpu,
  FolderGit2,
  LayoutDashboard,
  ListChecks,
  Menu,
  Puzzle,
  ScrollText,
  Settings as SettingsIcon,
  Share2,
  Wrench,
  X,
} from 'lucide-react';
import { getToken } from './api';
import { useApi } from './hooks';
import { ToastProvider, cx } from './ui';
import type { StatusSnapshot } from './types';
import { OverviewScreen } from './screens/Overview';
import { FleetScreen } from './screens/Fleet';
import { ToolsScreen } from './screens/Tools';
import { TunnelsScreen } from './screens/Tunnels';
import { WorkspacesScreen } from './screens/Workspaces';
import { PluginsScreen } from './screens/Plugins';
import { ApprovalsScreen } from './screens/Approvals';
import { AuditScreen } from './screens/Audit';
import { SettingsScreen } from './screens/Settings';

const NAV = [
  { to: '/', label: 'Overview', code: '01', icon: LayoutDashboard, end: true },
  { to: '/fleet', label: 'Fleet', code: '02', icon: Boxes },
  { to: '/tools', label: 'Tools & Senses', code: '03', icon: Wrench },
  { to: '/tunnels', label: 'Tunnels', code: '04', icon: Share2 },
  { to: '/workspaces', label: 'Workspaces', code: '05', icon: FolderGit2 },
  { to: '/plugins', label: 'Plugins', code: '06', icon: Puzzle },
  { to: '/approvals', label: 'Approvals', code: '07', icon: ListChecks },
  { to: '/audit', label: 'Audit', code: '08', icon: ScrollText },
  { to: '/settings', label: 'Settings & MCP', code: '09', icon: SettingsIcon },
] as const;

function Shell() {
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
  const hasToken = Boolean(getToken());

  return (
    <div className="grid min-h-screen min-w-0 grid-cols-[minmax(0,1fr)] md:grid-cols-[248px_minmax(0,1fr)]">
      <a
        href="#mc-main-workspace"
        className="sr-only focus:not-sr-only focus:fixed focus:top-2 focus:left-2 focus:z-50 rounded-[4px] border border-accent-border bg-panel px-3 py-1.5 font-mono text-xs text-accent"
      >
        Skip to main workspace
      </a>

      {/* Desktop Precision Command Rail */}
      <aside className="hidden md:flex md:sticky md:top-0 md:h-screen md:flex-col gap-5 p-4 border-r border-border bg-well">
        <div className="flex items-center gap-3 px-1 pb-4 border-b border-border">
          <span className="grid place-items-center w-9 h-9 rounded-[4px] border border-accent-border bg-accent-surface text-accent font-display text-sm font-bold tracking-tight shrink-0">
            FF
          </span>
          <div className="min-w-0 leading-tight">
            <strong className="block font-display text-sm tracking-tight text-fg truncate">FolderForge</strong>
            <span className="block font-mono text-[10px] uppercase tracking-[0.14em] text-muted">
              Mission Control
            </span>
          </div>
        </div>

        <nav aria-label="Primary navigation" className="flex flex-col gap-1">
          {NAV.map((item) => (
            <NavLink
              key={item.to}
              to={item.to}
              end={'end' in item && item.end}
              className={({ isActive }) =>
                cx(
                  'flex items-center justify-between gap-2 rounded-[4px] border-l-2 px-3 py-2 text-[13px] transition-colors',
                  isActive
                    ? 'border-l-accent bg-accent-surface text-accent font-medium'
                    : 'border-l-transparent text-secondary hover:text-fg hover:bg-raised',
                )
              }
            >
              <span className="flex items-center gap-2.5 min-w-0">
                <item.icon size={15} aria-hidden />
                <span className="truncate">{item.label}</span>
              </span>
              <span className="font-mono text-[10px] text-muted">{item.code}</span>
            </NavLink>
          ))}
        </nav>

        <div className="mt-auto grid gap-2 rounded-[4px] border border-border bg-panel p-3">
          <div className="flex items-center justify-between gap-2 font-mono text-[10px] uppercase tracking-[0.1em] text-accent">
            <span className="inline-flex items-center gap-1.5">
              <Cpu size={12} aria-hidden /> Neural Bus
            </span>
            <span>∞ AI</span>
          </div>
          <div className="grid grid-cols-2 gap-2 pt-1 border-t border-border-soft font-mono text-[11px]">
            <div>
              <div className="text-fg font-semibold tabular-nums">{activeMcpSessions}</div>
              <div className="text-[10px] text-muted">MCP brains</div>
            </div>
            <div>
              <div className="text-fg font-semibold tabular-nums">{activeTools ?? '—'}</div>
              <div className="text-[10px] text-muted">senses/tools</div>
            </div>
          </div>
          <div className="font-mono text-[10px] text-muted pt-1 border-t border-border-soft">
            governed by policy + audit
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
            <div className="flex items-center justify-between gap-2 pb-3 border-b border-border">
              <div className="flex items-center gap-2.5">
                <span className="grid place-items-center w-8 h-8 rounded-[4px] border border-accent-border bg-accent-surface text-accent font-display text-xs font-bold">
                  FF
                </span>
                <div>
                  <strong className="block font-display text-sm text-fg">FolderForge</strong>
                  <span className="block font-mono text-[10px] uppercase tracking-[0.12em] text-muted">
                    Mission Control
                  </span>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setDrawerOpen(false)}
                aria-label="Close navigation menu"
                className="rounded-[4px] p-1.5 text-muted hover:bg-raised hover:text-fg transition-colors cursor-pointer"
              >
                <X size={16} />
              </button>
            </div>
            <nav className="flex flex-col gap-1 overflow-y-auto">
              {NAV.map((item) => (
                <NavLink
                  key={item.to}
                  to={item.to}
                  end={'end' in item && item.end}
                  className={({ isActive }) =>
                    cx(
                      'flex items-center justify-between gap-2 rounded-[4px] border-l-2 px-3 py-2.5 text-[13px] transition-colors',
                      isActive
                        ? 'border-l-accent bg-accent-surface text-accent font-medium'
                        : 'border-l-transparent text-secondary hover:text-fg hover:bg-raised',
                    )
                  }
                >
                  <span className="flex items-center gap-2.5">
                    <item.icon size={15} aria-hidden />
                    {item.label}
                  </span>
                  <span className="font-mono text-[10px] text-muted">{item.code}</span>
                </NavLink>
              ))}
            </nav>
          </aside>
        </div>
      ) : null}

      <main id="mc-main-workspace" className="min-w-0 flex flex-col">
        <header className="sticky top-0 z-20 flex items-center justify-between gap-3 px-4 sm:px-6 lg:px-8 py-3 border-b border-border bg-glass backdrop-blur-md">
          <div className="flex items-center gap-2.5 min-w-0">
            <button
              type="button"
              onClick={() => setDrawerOpen(true)}
              aria-expanded={drawerOpen}
              aria-controls="mc-mobile-drawer"
              aria-label="Open navigation menu"
              className="inline-flex md:hidden items-center justify-center rounded-[4px] border border-border bg-raised p-1.5 text-fg hover:border-border-strong transition-colors cursor-pointer"
            >
              <Menu size={16} />
            </button>
            <span className="w-2 h-2 rounded-[2px] bg-accent animate-pulse-dot shrink-0" aria-hidden />
            <span className="font-mono text-[11px] uppercase tracking-[0.1em] text-muted hidden sm:inline">
              [{active.code}]
            </span>
            <h1 className="m-0 font-display text-[15px] font-semibold tracking-tight truncate text-fg">
              {active.label}
            </h1>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <NavLink
              to="/tools"
              title="Parallel AI Agent Concurrency & Unrestricted Sensory Bus"
              className="hidden sm:inline-flex items-center gap-1.5 rounded-[4px] border border-border bg-well px-2.5 py-1 font-mono text-[11px] text-secondary hover:border-border-strong hover:text-fg transition-colors tabular-nums"
            >
              <span className="text-accent font-semibold">∞ AI</span>
              <span className="text-muted">·</span>
              <span>{activeMcpSessions} active</span>
              {inFlightCalls > 0 ? (
                <>
                  <span className="text-muted">·</span>
                  <span className="text-warn">{inFlightCalls} running</span>
                </>
              ) : null}
            </NavLink>

            <NavLink
              to="/settings"
              className={({ isActive }) =>
                cx(
                  'rounded-[4px] border px-2.5 sm:px-3 py-1 font-mono text-[11px] transition-colors',
                  isActive
                    ? 'border-accent-border bg-accent-surface text-accent'
                    : hasToken
                      ? 'border-border bg-well text-secondary hover:border-border-strong hover:text-fg'
                      : 'border-warn-border bg-warn-surface text-warn',
                )
              }
            >
              {hasToken ? 'auth · verified' : 'set token'}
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
            <Route path="/approvals" element={<ApprovalsScreen />} />
            <Route path="/audit" element={<AuditScreen />} />
            <Route path="/settings" element={<SettingsScreen />} />
            <Route path="*" element={<Navigate to="/" replace />} />
          </Routes>
        </div>
      </main>
    </div>
  );
}

export function App() {
  // Served under /app by the dashboard server; plain / in vite dev.
  const basename = window.location.pathname.startsWith('/app') ? '/app' : '/';
  return (
    <ToastProvider>
      <BrowserRouter basename={basename}>
        <Shell />
      </BrowserRouter>
    </ToastProvider>
  );
}
