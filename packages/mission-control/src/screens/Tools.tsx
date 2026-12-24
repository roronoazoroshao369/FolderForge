import { useState } from 'react';
import type { ReactNode } from 'react';
import {
  Cpu,
  Eye,
  Gamepad2,
  RefreshCw,
  ShieldCheck,
  Terminal,
  Wrench,
  X,
  Zap,
} from 'lucide-react';
import { api } from '../api';
import { useApi } from '../hooks';
import { useI18n } from '../i18n';
import {
  Button,
  Card,
  Code,
  cx,
  EmptyState,
  PageHeader,
  RiskBadge,
  SearchInput,
  SkeletonRows,
} from '../ui';
import type {
  CapabilityManifest,
  CapabilityStatus,
  HostCapabilityEntry,
  ToolRecord,
  ToolsCatalog,
} from '../types';
import { BrainAndReflexStudio } from '../BrainAndReflexStudio';
import { ToolPlaygroundModal } from '../ToolPlaygroundModal';

export interface CapabilitiesSnapshot {
  data: CapabilityManifest | null;
  loading: boolean;
  error: string | null;
  reload?: () => void;
}

interface SensoryOrganSpec {
  id: string;
  labelEn: string;
  labelVi: string;
  subtitleEn: string;
  subtitleVi: string;
  accentBorder: string;
  groups: readonly string[];
  icon: ReactNode;
}

const SENSORY_ORGANS: readonly SensoryOrganSpec[] = [
  {
    id: 'vision',
    labelEn: 'Vision & Eyes',
    labelVi: 'Thị giác & Đôi mắt',
    subtitleEn: 'Browser DOM, screenshots, and live desktop sight',
    subtitleVi: 'Trình duyệt, chụp màn hình, OCR và quan sát trực tiếp máy tính',
    accentBorder: 'border-l-blue',
    groups: ['browser', 'desktop', 'display', 'vision'],
    icon: <Eye size={14} aria-hidden="true" />,
  },
  {
    id: 'motor',
    labelEn: 'Motor Hands & Shell',
    labelVi: 'Đôi tay & Dòng lệnh',
    subtitleEn: 'Filesystem, terminal, processes, git, code, search, build',
    subtitleVi: 'Tệp tin, terminal, tiến trình, git, mã nguồn, tìm kiếm & biên dịch',
    accentBorder: 'border-l-accent',
    groups: ['file', 'terminal', 'process', 'git', 'code', 'search', 'build'],
    icon: <Terminal size={14} aria-hidden="true" />,
  },
  {
    id: 'cortex',
    labelEn: '3D & Game Cortex',
    labelVi: 'Vỏ não Đồ hoạ, Game & Văn phòng',
    subtitleEn: 'Godot engine, creative pipelines, raster, vector, media',
    subtitleVi: 'Godot, Blender, 2D/3D asset, âm thanh, giọng nói & Office Pro',
    accentBorder: 'border-l-warn',
    groups: ['game', 'creative', 'art', 'media', 'office'],
    icon: <Gamepad2 size={14} aria-hidden="true" />,
  },
  {
    id: 'governance',
    labelEn: 'Memory & Governance',
    labelVi: 'Trí nhớ dài hạn & Phản xạ',
    subtitleEn: 'Workspaces, memory, workflows, capsules, and isolations',
    subtitleVi: 'Trí nhớ ngữ nghĩa SQLite, phản xạ tự động, chính sách & Audit',
    accentBorder: 'border-l-danger',
    groups: [
      'workspace',
      'memory',
      'workflow',
      'agent',
      'security',
      'capsule',
      'isolation',
      'policy',
      'audit',
    ],
    icon: <ShieldCheck size={14} aria-hidden="true" />,
  },
];

const CAPABILITY_BADGE_STYLES: Record<CapabilityStatus, { dot: string; pill: string }> = {
  available: {
    dot: 'bg-accent',
    pill: 'border-accent-border bg-accent-surface text-accent',
  },
  degraded: {
    dot: 'bg-warn',
    pill: 'border-warn-border bg-warn-surface text-warn',
  },
  missing: {
    dot: 'bg-muted',
    pill: 'border-border-soft bg-subtle text-muted',
  },
};

function CapabilityBadge({ status }: { status: CapabilityStatus }) {
  const { locale } = useI18n();
  const style = CAPABILITY_BADGE_STYLES[status] ?? CAPABILITY_BADGE_STYLES.missing;
  const label =
    locale === 'vi'
      ? status === 'available'
        ? 'sẵn sàng'
        : status === 'degraded'
          ? 'hạn chế'
          : 'chưa cài'
      : status;
  return (
    <span
      className={cx(
        'inline-flex items-center gap-1.5 rounded-[4px] border px-2 py-0.5 font-mono text-[11px] shrink-0',
        style.pill,
      )}
    >
      <span className={cx('w-1.5 h-1.5 rounded-[2px]', style.dot)} aria-hidden="true" />
      {label}
    </span>
  );
}

function capabilityTooltip(entry: HostCapabilityEntry): string {
  const parts = [entry.version, entry.path, entry.detail].filter(
    (part): part is string => typeof part === 'string' && part.trim().length > 0,
  );
  return parts.length > 0 ? `${entry.label}: ${parts.join(' · ')}` : entry.label;
}

function matchesToolFilter(tool: ToolRecord, normalizedQuery: string): boolean {
  if (!normalizedQuery) return true;
  if (normalizedQuery.startsWith('organ:')) {
    const organId = normalizedQuery.slice('organ:'.length);
    const organ = SENSORY_ORGANS.find((item) => item.id === organId);
    if (organ) {
      return organ.groups.includes(tool.group);
    }
  }
  return (
    tool.name.toLowerCase().includes(normalizedQuery) ||
    tool.group.toLowerCase().includes(normalizedQuery) ||
    (tool.description ?? '').toLowerCase().includes(normalizedQuery)
  );
}

export function ToolsScreen() {
  const catalog = useApi<ToolsCatalog>('/tools');
  const capabilities = useApi<CapabilityManifest>('/capabilities', 30000);
  const [filter, setFilter] = useState(() => {
    if (typeof window === 'undefined') return '';
    try {
      return new URLSearchParams(window.location.search).get('q') ?? '';
    } catch {
      return '';
    }
  });
  const [rescanning, setRescanning] = useState(false);
  const [rescanData, setRescanData] = useState<CapabilityManifest | null>(null);

  const handleRescan = async () => {
    setRescanning(true);
    try {
      const fresh = await api<CapabilityManifest>('/capabilities?refresh=1');
      setRescanData(fresh);
      capabilities.reload();
    } catch {
      capabilities.reload();
    } finally {
      setRescanning(false);
    }
  };

  const effectiveCapabilities: CapabilitiesSnapshot =
    rescanData &&
    (!capabilities.data || rescanData.detectedAt >= capabilities.data.detectedAt)
      ? { ...capabilities, data: rescanData }
      : capabilities;

  return (
    <ToolsCatalogView
      catalog={catalog}
      capabilities={effectiveCapabilities}
      onRescan={() => void handleRescan()}
      rescanning={rescanning}
      filter={filter}
      onFilterChange={setFilter}
    />
  );
}

function localizePresetNote(name: string, rawNote: string | undefined, groupsCount: number, locale: 'vi' | 'en'): string {
  if (locale !== 'vi') {
    return rawNote ?? `${groupsCount} groups · preset`;
  }
  if (name === 'adaptive') {
    return 'Nhỏ gọn + cổng tìm kiếm ngữ nghĩa (vẫn gọi được 100% công cụ qua call_runtime_tool)';
  }
  if (name === 'unrestricted' || name === 'all') {
    return 'Mở 100% công cụ nội sinh + toàn bộ MCP gắn ngoài không giới hạn';
  }
  if (!rawNote) {
    return `${groupsCount} nhóm chức năng`;
  }
  return rawNote;
}

export function ToolsCatalogView({
  catalog,
  capabilities,
  onRescan,
  rescanning,
  filter,
  onFilterChange,
}: {
  catalog: { data: ToolsCatalog | null; loading: boolean; error: string | null };
  capabilities?: CapabilitiesSnapshot;
  onRescan?: () => void;
  rescanning?: boolean;
  filter: string;
  onFilterChange: (value: string) => void;
}) {
  const { locale, tx } = useI18n();
  const [playgroundTool, setPlaygroundTool] = useState<ToolRecord | null>(null);
  const observed = Array.isArray(catalog.data?.tools) ? catalog.data.tools : null;
  const stale = catalog.error !== null;
  const tools = observed ?? [];
  const q = filter.trim().toLowerCase();
  const filtered = q ? tools.filter((t) => matchesToolFilter(t, q)) : tools;

  const byGroup = new Map<string, ToolRecord[]>();
  for (const t of filtered) {
    const list = byGroup.get(t.group) ?? [];
    list.push(t);
    byGroup.set(t.group, list);
  }

  const allGroupCounts = new Map<string, number>();
  for (const t of tools) {
    allGroupCounts.set(t.group, (allGroupCounts.get(t.group) ?? 0) + 1);
  }

  const presets = Object.entries(catalog.data?.presets ?? {});

  const count = observed
    ? locale === 'vi'
      ? `${stale ? 'Gần nhất: ' : ''}${filtered.length} / ${tools.length} công cụ`
      : `${stale ? 'Last known: ' : ''}${filtered.length} of ${tools.length} tools`
    : catalog.loading
      ? tx('Đang tải danh mục…', 'Loading catalog…')
      : tx('Chưa tải được số lượng công cụ', 'Tool count unavailable');

  const manifest = capabilities?.data ?? null;
  const capSummaryPill = manifest ? (
    <span className="inline-flex items-center gap-2 rounded-[4px] bg-well px-2.5 py-0.5 font-mono text-[11px] text-fg tabular-nums">
      <span className="text-accent font-semibold">
        {manifest.summary.available} / {manifest.summary.total} {tx('sẵn sàng', 'ready')}
      </span>
      <span className="text-muted">
        {manifest.platform}/{manifest.arch}
      </span>
    </span>
  ) : null;

  const triggerRescan = onRescan ?? capabilities?.reload;

  return (
    <div className="grid gap-6 min-w-0">
      <PageHeader
        title={tx('Công cụ & Giác quan AI', 'Tools')}
        subtitle={tx(
          'Toàn bộ hệ cơ quan giác quan, điều khiển máy tính, đồ hoạ và trí nhớ dành cho bộ não AI.',
          'Complete AI sensory and motor registry, mapped across host capabilities and governed tool groups.',
        )}
      />

      {typeof window !== 'undefined' ? <BrainAndReflexStudio /> : null}

      {stale && (observed !== null || presets.length > 0) ? (
        <p role="status" className="m-0 text-sm text-muted">
          {tx(
            'Làm mới thất bại. Đang hiển thị danh mục ghi nhận gần nhất.',
            'Refresh failed. Showing the last known catalog data.',
          )}
        </p>
      ) : null}

      {presets.length > 0 ? (
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
          {presets.map(([name, p]) => {
            const isFullPower = name === 'unrestricted' || name === 'full';
            const isReadonly = name === 'readonly';
            return (
              <div
                key={name}
                className={cx(
                  'rounded-[8px] border p-3.5 border-l-2 transition-colors min-w-0',
                  isFullPower
                    ? 'border-accent-border/80 bg-accent-surface border-l-accent'
                    : isReadonly
                      ? 'border-border/70 bg-well border-l-warn'
                      : 'border-border/70 bg-well border-l-blue',
                )}
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5 min-w-0">
                    <Code className={cx('whitespace-nowrap break-normal', isFullPower && 'text-accent font-semibold')}>
                      {name}
                    </Code>
                    {isFullPower ? (
                      <span className="rounded-[3px] bg-accent-deep px-1.5 py-0.5 font-mono text-[10px] uppercase tracking-wider text-accent shrink-0">
                        MAX
                      </span>
                    ) : null}
                  </div>
                  <span className="font-mono text-lg font-bold text-fg tabular-nums shrink-0">
                    {p.toolCount}
                  </span>
                </div>
                <div className="mt-1 text-xs text-muted">
                  {localizePresetNote(name, p.note, p.groups.length, locale)}
                </div>
              </div>
            );
          })}
        </div>
      ) : null}

      {capabilities !== undefined ? (
        <Card
          title={tx('Phần mềm & Năng lực trên máy chủ', 'Host Capabilities & Senses')}
          hint={capSummaryPill}
          className="border-l-2 border-l-blue"
          actions={
            <Button
              size="sm"
              variant="subtle"
              busy={Boolean(rescanning)}
              disabled={Boolean(rescanning) || !triggerRescan}
              onClick={triggerRescan}
            >
              <RefreshCw size={12} aria-hidden="true" /> {tx('Quét lại máy', 'Re-scan')}
            </Button>
          }
        >
          {!manifest && capabilities.loading ? (
            <SkeletonRows rows={2} />
          ) : !manifest ? (
            <p className="m-0 text-xs text-muted">
              {tx('Đang chờ quét năng lực máy chủ.', 'Host capability scan pending.')}
            </p>
          ) : (
            <div className="grid gap-3 min-w-0">
              <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
                {manifest.capabilities.map((entry) => (
                  <div
                    key={entry.id}
                    title={capabilityTooltip(entry)}
                    className="flex items-center justify-between gap-2 rounded-[6px] border border-border/70 bg-well/90 px-3 py-2.5 min-w-0 hover:border-border-strong transition-colors"
                  >
                    <div className="min-w-0">
                      <div className="text-xs font-medium text-fg truncate">{entry.label}</div>
                      <div className="text-[11px] text-muted truncate">
                        {entry.version ?? entry.detail ?? entry.category}
                      </div>
                    </div>
                    <CapabilityBadge status={entry.status} />
                  </div>
                ))}
              </div>
              {manifest.summary.sensesReady.length > 0 ? (
                <div className="text-xs text-muted">
                  {tx('Giác quan sẵn sàng:', 'Senses ready:')}{' '}
                  <span className="font-mono text-fg">
                    {manifest.summary.sensesReady.join(', ')}
                  </span>
                </div>
              ) : null}
            </div>
          )}
        </Card>
      ) : null}

      {observed && tools.length > 0 ? (
        <Card
          title={tx('Kiến trúc Cơ quan Giác quan AI', 'AI Sensory Organ Architecture')}
          hint={
            <span className="inline-flex items-center gap-1.5 rounded-[4px] bg-accent-surface px-2 py-0.5 font-mono text-[11px] text-accent">
              <Cpu size={11} aria-hidden="true" />
              {tx('điều phối toàn quyền', 'unrestricted organ routing')}
            </span>
          }
          className="border-l-2 border-l-accent"
        >
          <div className="grid gap-3.5 min-w-0">
            <div className="rounded-[6px] bg-accent-surface px-3.5 py-2.5 border-l-2 border-l-accent text-xs text-secondary leading-relaxed">
              {locale === 'vi' ? (
                <>
                  Khi bật chế độ <Code className="text-accent">unrestricted</Code> hoặc{' '}
                  <Code className="text-accent">full</Code>, bộ não AI có thể phối hợp đồng thời cả mắt nhìn, tay gõ, âm thanh và trí nhớ dài hạn không giới hạn.
                </>
              ) : (
                <>
                  With <Code className="text-accent">unrestricted</Code> or{' '}
                  <Code className="text-accent">full</Code> presets enabled, connected AI agents operate
                  across every active sense and motor group simultaneously without artificial tool caps.
                </>
              )}
            </div>

            <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 xl:grid-cols-4">
              {SENSORY_ORGANS.map((organ) => {
                const organToken = `organ:${organ.id}`;
                const active = q === organToken;
                const organToolCount = tools.filter((t) => organ.groups.includes(t.group)).length;
                const presentOrganGroups = organ.groups.filter((g) => allGroupCounts.has(g));
                return (
                  <button
                    key={organ.id}
                    type="button"
                    onClick={() => onFilterChange(active ? '' : organToken)}
                    className={cx(
                      'text-left rounded-[8px] border p-3.5 border-l-2 transition-colors min-w-0 cursor-pointer',
                      organ.accentBorder,
                      active
                        ? 'border-accent-border bg-raised'
                        : 'border-border/70 bg-well hover:border-border-strong hover:bg-raised',
                    )}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-fg truncate">
                        <span className="text-accent shrink-0">{organ.icon}</span>
                        <span className="truncate">
                          {locale === 'vi' ? organ.labelVi : organ.labelEn}
                        </span>
                      </span>
                      <span className="rounded-[4px] bg-subtle px-2 py-0.5 font-mono text-[11px] font-semibold text-fg tabular-nums shrink-0">
                        {organToolCount}
                      </span>
                    </div>
                    <p className="m-0 mt-1.5 text-[11px] text-muted leading-snug">
                      {locale === 'vi' ? organ.subtitleVi : organ.subtitleEn}
                    </p>
                    {presentOrganGroups.length > 0 ? (
                      <div className="mt-2.5 flex flex-wrap gap-1">
                        {presentOrganGroups.map((grp) => (
                          <span
                            key={grp}
                            className="rounded-[3px] bg-panel px-1.5 py-0.5 font-mono text-[11px] text-secondary"
                          >
                            {grp}
                          </span>
                        ))}
                      </div>
                    ) : null}
                  </button>
                );
              })}
            </div>

            <div className="flex flex-wrap items-center gap-1.5 pt-2 border-t border-border-soft">
              <button
                type="button"
                onClick={() => onFilterChange('')}
                className={cx(
                  'inline-flex items-center gap-1 rounded-[4px] border px-2.5 py-1 font-mono text-[11px] tabular-nums transition-colors cursor-pointer',
                  q.length === 0
                    ? 'border-accent-border bg-accent-deep text-accent font-semibold'
                    : 'border-border/70 bg-well text-secondary hover:border-border-strong hover:text-fg',
                )}
              >
                {tx(`Tất cả (${tools.length})`, `All (${tools.length})`)}
              </button>
              {[...allGroupCounts.entries()].map(([grp, grpCount]) => {
                const isSelected = q === grp.toLowerCase();
                return (
                  <button
                    key={grp}
                    type="button"
                    onClick={() => onFilterChange(isSelected ? '' : grp)}
                    className={cx(
                      'inline-flex items-center gap-1.5 rounded-[4px] border px-2.5 py-1 font-mono text-[11px] tabular-nums transition-colors cursor-pointer',
                      isSelected
                        ? 'border-accent-border bg-accent-deep text-accent font-semibold'
                        : 'border-border/70 bg-well text-fg hover:border-border-strong hover:bg-raised',
                    )}
                  >
                    <span>{grp}</span>
                    <span className="text-muted">({grpCount})</span>
                  </button>
                );
              })}
              {filter.trim().length > 0 ? (
                <button
                  type="button"
                  onClick={() => onFilterChange('')}
                  className="inline-flex items-center gap-1 rounded-[4px] border border-warn-border bg-warn-surface px-2.5 py-1 font-mono text-[11px] text-warn hover:bg-raised transition-colors cursor-pointer"
                >
                  <X size={12} aria-hidden="true" />
                  {tx('Xoá bộ lọc', 'Clear filter')}
                </button>
              ) : null}
            </div>
          </div>
        </Card>
      ) : null}

      <Card
        title={tx('Danh mục Công cụ Chi tiết', 'Catalog')}
        hint={count}
        className="border-l-2 border-l-accent"
      >
        <div className="mb-4 flex flex-wrap items-center gap-2">
          <div className="flex-1 min-w-0 max-w-md">
            <SearchInput
              value={filter}
              onChange={onFilterChange}
              placeholder={tx(
                'Tìm theo tên công cụ, nhóm hoặc chức năng…',
                'Filter by name, group, or description…',
              )}
            />
          </div>
          {filter.trim().length > 0 ? (
            <Button size="sm" variant="ghost" onClick={() => onFilterChange('')}>
              <X size={12} aria-hidden="true" /> {tx('Xoá lọc', 'Clear filter')}
            </Button>
          ) : null}
        </div>

        {!observed && catalog.loading ? (
          <SkeletonRows rows={6} />
        ) : !observed ? (
          <EmptyState
            icon={<Wrench size={22} aria-hidden="true" />}
            title={tx('Không tải được danh mục công cụ', 'Tool catalog unavailable')}
            hint={tx('Chưa có danh sách công cụ để hiển thị.', 'No tool list is available to display.')}
          />
        ) : tools.length === 0 ? (
          <EmptyState
            icon={<Wrench size={22} aria-hidden="true" />}
            title={
              stale
                ? tx('Danh mục ghi nhận gần nhất đang trống', 'Last known catalog was empty')
                : tx('Chưa có công cụ nào được đăng ký', 'No tools listed')
            }
          />
        ) : filtered.length === 0 ? (
          <EmptyState
            icon={<Wrench size={22} aria-hidden="true" />}
            title={
              stale
                ? tx('Không có kết quả khớp trong danh mục gần nhất', 'No matches in the last known catalog')
                : tx('Không tìm thấy công cụ phù hợp', 'No tools match')
            }
            hint={tx('Hãy thử từ khoá tìm kiếm khác.', 'Try a different filter.')}
          />
        ) : (
          <div className="grid gap-5">
            {[...byGroup.entries()].map(([group, list]) => (
              <div key={group} className="min-w-0">
                <h3 className="m-0 mb-2 text-xs font-semibold flex items-center gap-2">
                  <Code>{group}</Code>{' '}
                  <span className="text-muted font-normal tabular-nums">
                    {locale === 'vi'
                      ? `${list.length} công cụ`
                      : `${list.length} ${list.length === 1 ? 'tool' : 'tools'}`}
                  </span>
                </h3>
                <div className="flex flex-wrap gap-1.5">
                  {list.map((t) =>
                    typeof window !== 'undefined' ? (
                      <button
                        key={t.name}
                        type="button"
                        onClick={() => setPlaygroundTool(t)}
                        title={t.description ? `${t.description} (${tx('Nhấp để chạy thử', 'Click to run in Playground')})` : t.name}
                        className={cx(
                          'inline-flex items-center gap-1.5 rounded-[4px] border border-border/70 bg-well px-2.5 py-1 font-mono text-[11px] text-fg hover:border-accent-border hover:bg-raised transition-colors border-l-2 cursor-pointer',
                          t.mutates ? 'border-l-warn' : 'border-l-accent',
                        )}
                      >
                        <Zap size={11} className="text-accent shrink-0" aria-hidden />
                        <span className="break-all">{t.name}</span>
                        <RiskBadge risk={t.risk} />
                      </button>
                    ) : (
                      <span
                        key={t.name}
                        title={t.description ?? t.name}
                        className={cx(
                          'inline-flex items-center gap-1.5 rounded-[4px] border border-border/70 bg-well px-2.5 py-1 font-mono text-[11px] text-fg hover:border-border-strong hover:bg-raised transition-colors border-l-2',
                          t.mutates ? 'border-l-warn' : 'border-l-accent',
                        )}
                      >
                        <span className="break-all">{t.name}</span>
                        <RiskBadge risk={t.risk} />
                      </span>
                    ),
                  )}
                </div>
              </div>
            ))}
          </div>
        )}
      </Card>

      {typeof window !== 'undefined' ? (
        <ToolPlaygroundModal
          tool={playgroundTool}
          onClose={() => setPlaygroundTool(null)}
        />
      ) : null}
    </div>
  );
}
