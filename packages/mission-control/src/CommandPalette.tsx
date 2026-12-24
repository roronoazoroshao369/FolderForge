import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  ArrowRight,
  Command,
  Flame,
  Layers,
  Puzzle,
  Search,
  ShieldAlert,
  Sparkles,
  Wrench,
  X,
} from 'lucide-react';
import { api } from './api';
import { useI18n } from './i18n';
import type { ToolRecord, ToolsCatalog } from './types';
import { Code, cx, useToast } from './ui';

export const OPEN_COMMAND_PALETTE_EVENT = 'ff:open-command-palette';

export function triggerOpenCommandPalette(): void {
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent(OPEN_COMMAND_PALETTE_EVENT));
  }
}

function foldVietnamese(input: string): string {
  return input
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd');
}

interface PaletteItem {
  id: string;
  group: 'screen' | 'action' | 'bundle' | 'mcp' | 'tool';
  title: string;
  subtitle: string;
  badge: string;
  keywords: string;
  run: () => void | Promise<void>;
}

interface HubCatalogMini {
  presets?: Array<{
    id: string;
    title: string;
    subtitleVi: string;
    category: string;
  }>;
}

export function CommandPalette() {
  const { tx } = useI18n();
  const navigate = useNavigate();
  const toast = useToast();

  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);
  const [tools, setTools] = useState<ToolRecord[]>([]);
  const [presets, setPresets] = useState<Array<{ id: string; title: string; subtitleVi: string; category: string }>>([]);
  const [loadedCatalogs, setLoadedCatalogs] = useState(false);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onKeyDown = (ev: KeyboardEvent) => {
      if ((ev.metaKey || ev.ctrlKey) && ev.key.toLowerCase() === 'k') {
        ev.preventDefault();
        setOpen((prev) => !prev);
      } else if (ev.key === 'Escape') {
        setOpen(false);
      }
    };
    const onCustomOpen = () => setOpen(true);
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener(OPEN_COMMAND_PALETTE_EVENT, onCustomOpen);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener(OPEN_COMMAND_PALETTE_EVENT, onCustomOpen);
    };
  }, []);

  useEffect(() => {
    if (!open) return;
    setQuery('');
    setActiveIndex(0);
    const timer = setTimeout(() => inputRef.current?.focus(), 20);
    if (!loadedCatalogs) {
      setLoadedCatalogs(true);
      void Promise.allSettled([
        api<ToolsCatalog>('/tools').then((res) => {
          if (Array.isArray(res?.tools)) setTools(res.tools);
        }),
        api<HubCatalogMini>('/mcp-hub/catalog?universal=1').then((res) => {
          if (Array.isArray(res?.presets)) setPresets(res.presets);
        }),
      ]);
    }
    return () => clearTimeout(timer);
  }, [open, loadedCatalogs]);

  const executeQuickAction = useCallback(
    async (label: string, fn: () => Promise<void>) => {
      setOpen(false);
      try {
        await fn();
      } catch (err) {
        toast('error', `${label}: ${err instanceof Error ? err.message : String(err)}`);
      }
    },
    [toast],
  );

  const allItems = useMemo<PaletteItem[]>(() => {
    const go = (path: string) => () => {
      setOpen(false);
      navigate(path);
    };

    const base: PaletteItem[] = [
      {
        id: 'nav-overview',
        group: 'screen',
        title: tx('Tổng quan Hệ thống & Phiên AI Sống', 'Overview & Live AI Sessions'),
        subtitle: tx('Trạm chủ OS-Root, nhật ký SSE thời gian thực & điều phối AI', 'Active Host Station, live SSE stream & session matrix'),
        badge: '[01] /',
        keywords: 'tong quan overview home status os root',
        run: go('/'),
      },
      {
        id: 'nav-pipelines',
        group: 'screen',
        title: tx('Chuỗi Tự Động Studio & Kho Khôi Phục Undo', 'Studio Pipelines & 1-Click Undo Vault'),
        subtitle: tx('Chạy 1-chạm PSD -> Atlas, Aseprite -> Sheet, PBR, VFX 24FPS & hoàn tác tệp', '1-click PSD->Atlas, Aseprite->Sheet, PBR, 24FPS VFX & file restore'),
        badge: '[07] /pipelines',
        keywords: 'chuoi tu dong studio pipelines recipes undo khoi phuc psd aseprite vox vfx',
        run: go('/pipelines'),
      },
      {
        id: 'nav-plugins',
        group: 'screen',
        title: tx('Kho 64 Creative, Game & DCC MCP Hub', '64 Creative, Game & DCC MCP Hub'),
        subtitle: tx('Gắn 1-chạm Blender, Unreal, Photoshop, Substance, OBS, Wwise & Test Ping', 'Mount Blender, Unreal, Photoshop, Substance, OBS, Wwise & Test Ping'),
        badge: '[06] /plugins',
        keywords: 'kho plugins mcp hub blender unreal unity photoshop gimp substance',
        run: go('/plugins'),
      },
      {
        id: 'nav-tools',
        group: 'screen',
        title: tx('395 Công cụ, Giác quan & Trí nhớ Dài hạn', '395 Tools, Senses & Brain Studio'),
        subtitle: tx('Thử nghiệm công cụ trực tiếp, xem PNG/Flipbook/WAV & quản lý ký ức SQLite', 'Interactive Tool Playground, PNG/Flipbook/WAV preview & SQLite Brain'),
        badge: '[03] /tools',
        keywords: 'cong cu giac quan tools playground brain reflex doctor',
        run: go('/tools'),
      },
      {
        id: 'nav-tunnels',
        group: 'screen',
        title: tx('Cổng Tunnels & Tên miền Cố định Cloudflare', 'Tunnels & Fixed Cloudflare Domain'),
        subtitle: tx('Kết nối 1-Ô API Token tự động CNAME + DoH chống chặn DNS', '1-box Cloudflare token auto-CNAME + DoH verification'),
        badge: '[04] /tunnels',
        keywords: 'cong tunnels cloudflare domain https public url',
        run: go('/tunnels'),
      },
      {
        id: 'nav-settings',
        group: 'screen',
        title: tx('Kết nối AI 1-Chạm & Cài đặt Bảo mật', '1-Click AI Connect & Security Settings'),
        subtitle: tx('Tự cấu hình Claude, Cursor, VS Code, Gemini CLI, Codex & OAuth 2.1', 'Auto-configure Claude, Cursor, VS Code, Gemini Web & OAuth 2.1'),
        badge: '[10] /settings',
        keywords: 'cai dat settings oauth gemini claude chatgpt cursor connect',
        run: go('/settings'),
      },
      {
        id: 'nav-fleet',
        group: 'screen',
        title: tx('Máy trạm Fleet Đa Dự án', 'Fleet Multi-Workspace Instances'),
        subtitle: tx('Quản lý các tiến trình máy trạm cô lập theo từng dự án', 'Manage dedicated per-project FolderForge instances'),
        badge: '[02] /fleet',
        keywords: 'may tram fleet instances',
        run: go('/fleet'),
      },
      {
        id: 'nav-approvals',
        group: 'screen',
        title: tx('Hàng đợi Phê duyệt Lệnh Nhạy cảm', 'Operator Approval Queue'),
        subtitle: tx('Duyệt hoặc từ chối các thao tác mức HIGH / CRITICAL', 'Approve or deny HIGH / CRITICAL agent tool calls'),
        badge: '[08] /approvals',
        keywords: 'phe duyet approvals security',
        run: go('/approvals'),
      },
      {
        id: 'act-panic-stop',
        group: 'action',
        title: tx('Dừng Khẩn Cấp Toàn Bộ Phiên AI (Panic Stop)', 'Emergency Panic Stop (Disconnect All AI + Freeze)'),
        subtitle: tx('Ngắt tức thì mọi phiên MCP, từ chối lệnh chờ duyệt & khóa ghi tạm thời', 'Disconnect all live MCP sessions, deny pending approvals & enable write freeze'),
        badge: 'PANIC STOP',
        keywords: 'dung khan cap panic stop disconnect kill freeze khoa ghi',
        run: () =>
          executeQuickAction('Panic Stop', async () => {
            const res = await api<{ disconnectedSessions?: number; stoppedProcesses?: number }>(
              '/mcp-sessions/panic-stop',
              { method: 'POST', body: { freezeWrites: true } },
            );
            toast(
              'info',
              tx(
                `Đã ngắt ${res.disconnectedSessions ?? 0} phiên AI, dừng ${res.stoppedProcesses ?? 0} tiến trình và bật Khóa Ghi!`,
                `Disconnected ${res.disconnectedSessions ?? 0} AI sessions, stopped ${res.stoppedProcesses ?? 0} processes, and enabled Write Freeze!`,
              ),
            );
            navigate('/');
          }),
      },
      {
        id: 'act-doctor-heal',
        group: 'action',
        title: tx('Chạy Bác sĩ Hệ thống Tự Chữa Lành (Doctor Self-Heal)', 'Run Autonomous System Doctor Self-Heal'),
        subtitle: tx('Tự động kiểm tra và sửa quyền 0600, thư mục tạm & cấu hình máy trạm', 'Automatically repair permissions, directories, and host runtime state'),
        badge: 'SELF-HEAL',
        keywords: 'bac si doctor heal sua loi tu chua lanh',
        run: () =>
          executeQuickAction('Doctor Heal', async () => {
            await api('/doctor/heal', { method: 'POST', body: {} });
            toast('success', tx('Bác sĩ hệ thống đã hoàn tất tự chữa lành!', 'System Doctor self-heal completed!'));
          }),
      },
      {
        id: 'bundle-indie-2d',
        group: 'bundle',
        title: tx('Gắn Trọn Bộ Indie 2D & Pixel Studio (4 MCPs)', 'Mount Indie 2D & Pixel Studio Kit (4 MCPs)'),
        subtitle: 'Aseprite + Tiled Map + GIMP 3 + Godot 4 Editor (Facade BM25)',
        badge: 'STUDIO KIT',
        keywords: 'bundle combo indie 2d pixel aseprite tiled gimp godot',
        run: () =>
          executeQuickAction('Indie 2D Kit', async () => {
            await api('/mcp-hub/mount-bundle', { method: 'POST', body: { bundleId: 'indie-2d-kit' } });
            toast('success', tx('Đã gắn trọn bộ Indie 2D & Pixel Studio!', 'Mounted Indie 2D & Pixel Studio Kit!'));
            navigate('/plugins');
          }),
      },
      {
        id: 'bundle-aaa-3d',
        group: 'bundle',
        title: tx('Gắn Trọn Bộ AAA 3D, Substance & Unreal 5 (4 MCPs)', 'Mount AAA 3D, Substance & Unreal 5 Kit (4 MCPs)'),
        subtitle: 'Blender Live + Substance Painter + Unreal TCP & Blueprint',
        badge: 'STUDIO KIT',
        keywords: 'bundle combo aaa 3d blender substance painter unreal ue5',
        run: () =>
          executeQuickAction('AAA 3D & UE5 Kit', async () => {
            await api('/mcp-hub/mount-bundle', { method: 'POST', body: { bundleId: 'aaa-3d-ue5-kit' } });
            toast('success', tx('Đã gắn trọn bộ AAA 3D & Unreal 5!', 'Mounted AAA 3D & Unreal 5 Kit!'));
            navigate('/plugins');
          }),
      },
    ];

    const presetItems: PaletteItem[] = presets.map((p) => ({
      id: `mcp-${p.id}`,
      group: 'mcp',
      title: `MCP: ${p.title}`,
      subtitle: p.subtitleVi,
      badge: p.category,
      keywords: `${p.id} ${p.title} ${p.subtitleVi} ${p.category}`,
      run: () => {
        setOpen(false);
        navigate(`/plugins?q=${encodeURIComponent(p.id)}`);
      },
    }));

    const toolItems: PaletteItem[] = tools.map((t) => ({
      id: `tool-${t.name}`,
      group: 'tool',
      title: t.name,
      subtitle: t.description ?? t.group,
      badge: `${t.group} · ${t.risk}`,
      keywords: `${t.name} ${t.group} ${t.description ?? ''}`,
      run: () => {
        setOpen(false);
        navigate(`/tools?q=${encodeURIComponent(t.name)}`);
      },
    }));

    return [...base, ...presetItems, ...toolItems];
  }, [executeQuickAction, navigate, presets, toast, tools, tx]);

  const filtered = useMemo(() => {
    const q = foldVietnamese(query.trim());
    if (!q) return allItems.slice(0, 14);
    const tokens = q.split(/\s+/).filter(Boolean);
    return allItems
      .filter((item) => {
        const hay = foldVietnamese(`${item.title} ${item.subtitle} ${item.keywords}`);
        return tokens.every((tok) => hay.includes(tok));
      })
      .slice(0, 24);
  }, [allItems, query]);

  useEffect(() => {
    setActiveIndex(0);
  }, [query]);

  if (!open) return null;

  const safeActive = activeIndex < filtered.length ? activeIndex : 0;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={tx('Bảng điều lệnh nhanh toàn cục', 'Global Command Palette')}
      className="fixed inset-0 z-50 flex items-start justify-center bg-scrim p-4 pt-[10vh] backdrop-blur-sm animate-fade-in"
      onClick={() => setOpen(false)}
    >
      <div
        className="w-full max-w-2xl overflow-hidden rounded-[8px] border border-border-strong bg-panel shadow-pop"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center gap-2.5 border-b border-border px-4 py-3 bg-well">
          <Search size={16} className="text-accent shrink-0" aria-hidden />
          <input
            ref={inputRef}
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'ArrowDown') {
                e.preventDefault();
                setActiveIndex((i) => (filtered.length > 0 ? (i + 1) % filtered.length : 0));
              } else if (e.key === 'ArrowUp') {
                e.preventDefault();
                setActiveIndex((i) =>
                  filtered.length > 0 ? (i - 1 + filtered.length) % filtered.length : 0,
                );
              } else if (e.key === 'Enter' && filtered[safeActive]) {
                e.preventDefault();
                void filtered[safeActive]?.run();
              }
            }}
            placeholder={tx(
              'Tìm nhanh màn hình, 64 MCP (Blender, Unreal, PSD...), 395 công cụ hoặc gõ "Panic Stop"…',
              'Jump to any screen, 64 MCP presets, 395 tools, Studio Kits, or Panic Stop…',
            )}
            className="w-full bg-transparent font-sans text-sm text-fg placeholder:text-muted focus:outline-none"
          />
          <button
            type="button"
            onClick={() => setOpen(false)}
            aria-label={tx('Đóng bảng lệnh', 'Close command palette')}
            className="rounded-[4px] border border-border bg-panel px-2 py-1 font-mono text-[10px] text-muted hover:text-fg cursor-pointer"
          >
            ESC
          </button>
        </div>

        <div className="max-h-[380px] overflow-y-auto p-2 grid gap-1">
          {filtered.length === 0 ? (
            <div className="py-8 text-center text-xs text-muted">
              {tx('Không tìm thấy lệnh hoặc công cụ khớp từ khóa.', 'No matching commands, MCP presets, or tools.')}
            </div>
          ) : (
            filtered.map((item, idx) => {
              const selected = idx === safeActive;
              const isDanger = item.id === 'act-panic-stop';
              return (
                <button
                  key={item.id}
                  type="button"
                  onMouseEnter={() => setActiveIndex(idx)}
                  onClick={() => void item.run()}
                  className={cx(
                    'flex items-center justify-between gap-3 rounded-[6px] border px-3 py-2.5 text-left transition-colors cursor-pointer min-w-0',
                    selected
                      ? isDanger
                        ? 'border-danger-border bg-danger-surface text-danger'
                        : 'border-accent-border bg-accent-surface text-fg'
                      : 'border-transparent bg-transparent text-secondary hover:bg-raised',
                  )}
                >
                  <div className="flex items-start gap-2.5 min-w-0">
                    <span className="mt-0.5 shrink-0">
                      {isDanger ? (
                        <ShieldAlert size={15} className="text-danger" aria-hidden />
                      ) : item.group === 'bundle' ? (
                        <Layers size={15} className="text-accent" aria-hidden />
                      ) : item.group === 'mcp' ? (
                        <Puzzle size={15} className="text-blue" aria-hidden />
                      ) : item.group === 'tool' ? (
                        <Wrench size={15} className="text-warn" aria-hidden />
                      ) : item.group === 'action' ? (
                        <Flame size={15} className="text-accent" aria-hidden />
                      ) : (
                        <Sparkles size={15} className="text-accent" aria-hidden />
                      )}
                    </span>
                    <div className="min-w-0">
                      <div className="text-xs font-semibold text-fg truncate">{item.title}</div>
                      <div className="text-[11px] text-muted truncate">{item.subtitle}</div>
                    </div>
                  </div>
                  <div className="flex items-center gap-1.5 shrink-0">
                    <Code className="text-[10px] whitespace-nowrap">{item.badge}</Code>
                    <ArrowRight size={12} className="text-muted" aria-hidden />
                  </div>
                </button>
              );
            })
          )}
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border-soft bg-well px-4 py-2 font-mono text-[11px] text-muted">
          <span className="inline-flex items-center gap-1.5">
            <Command size={11} className="text-accent" aria-hidden />
            {tx('↑↓ di chuyển · Enter thực thi · Hỗ trợ tìm tiếng Việt không dấu', '↑↓ navigate · Enter execute · Bilingual fuzzy search')}
          </span>
          <button
            type="button"
            onClick={() => setOpen(false)}
            className="inline-flex items-center gap-1 text-secondary hover:text-fg cursor-pointer"
          >
            <X size={11} aria-hidden />
            <span>{tx('Đóng', 'Close')}</span>
          </button>
        </div>
      </div>
    </div>
  );
}
