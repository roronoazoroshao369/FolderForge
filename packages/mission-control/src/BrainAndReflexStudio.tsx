import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Activity,
  Brain,
  Check,
  ChevronDown,
  ChevronRight,
  Clock,
  Copy,
  Cpu,
  Eye,
  Plus,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Stethoscope,
  Trash2,
} from 'lucide-react';
import { api } from './api';
import { useI18n } from './i18n';
import {
  Banner,
  Button,
  Card,
  Code,
  EmptyState,
  ErrorNote,
  Field,
  Input,
  SearchInput,
  Select,
  SkeletonRows,
  StatePill,
  Textarea,
  cx,
  useToast,
} from './ui';

export type BrainStudioTab = 'brain' | 'reflex' | 'doctor';

export interface BrainAndReflexStudioProps {
  initialTab?: BrainStudioTab | undefined;
  defaultCollapsed?: boolean | undefined;
  className?: string | undefined;
}

export interface BrainMemoryItem {
  key: string;
  content: string;
  tags: string[];
  projectScope: string;
  score: number | null;
  updatedAt: string;
}

export interface ReflexScheduleItem {
  id: string;
  name: string;
  kind: 'timer' | 'watch';
  activeInMemory: boolean;
  intervalSec: number | null;
  watchTargetPath: string | null;
  runCount: number;
  maxRuns: number;
  lastFiredAt: string | null;
  noteOrCommandHint: string;
}

export interface ReflexEventItem {
  id: string;
  scheduleId: string;
  scheduleName: string;
  firedAt: string;
  trigger: string;
  detail: string;
}

export interface DoctorFindingItem {
  id: string;
  status: 'pass' | 'warn' | 'fail';
  title: string;
  detail: string;
}

interface DoctorReportState {
  passCount: number;
  warnCount: number;
  failCount: number;
  osRootScopeLabel: string;
  osRootHealthy: boolean;
  findings: DoctorFindingItem[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function formatTimestamp(raw: string | null | undefined, locale: 'vi' | 'en'): string {
  if (!raw) return '—';
  const parsed = Date.parse(raw);
  if (Number.isNaN(parsed)) return raw;
  try {
    return new Date(parsed).toLocaleString(locale === 'vi' ? 'vi-VN' : 'en-US', {
      hour12: false,
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
  } catch {
    return raw.slice(0, 19);
  }
}

function normalizeMemories(payload: unknown): BrainMemoryItem[] {
  const rawList = Array.isArray(payload)
    ? payload
    : isRecord(payload)
      ? (payload.memories ?? payload.results ?? payload.items ?? [])
      : [];
  if (!Array.isArray(rawList)) return [];

  return rawList
    .filter(isRecord)
    .map((item, idx): BrainMemoryItem => {
      const key =
        (typeof item.key === 'string' && item.key.trim()) ||
        (typeof item.id === 'string' && item.id.trim()) ||
        `memory-${idx + 1}`;
      const content =
        (typeof item.content === 'string' && item.content) ||
        (typeof item.value === 'string' && item.value) ||
        (typeof item.summary === 'string' && item.summary) ||
        '';
      const tags = Array.isArray(item.tags)
        ? item.tags.filter((t): t is string => typeof t === 'string' && t.trim().length > 0)
        : typeof item.tags === 'string'
          ? item.tags
              .split(',')
              .map((s) => s.trim())
              .filter(Boolean)
          : [];
      const projectScope =
        (typeof item.project === 'string' && item.project) ||
        (typeof item.projectKey === 'string' && item.projectKey) ||
        (typeof item.projectRoot === 'string' && item.projectRoot) ||
        (typeof item.scope === 'string' && item.scope) ||
        'global';
      const rawScore = item.score ?? item.bm25Score ?? item.rank;
      const score = typeof rawScore === 'number' && Number.isFinite(rawScore) ? rawScore : null;
      const updatedAt =
        (typeof item.updatedAt === 'string' && item.updatedAt) ||
        (typeof item.createdAt === 'string' && item.createdAt) ||
        (typeof item.ts === 'string' && item.ts) ||
        '';

      return { key, content, tags, projectScope, score, updatedAt };
    });
}

function normalizeReflexPayload(payload: unknown): {
  schedules: ReflexScheduleItem[];
  events: ReflexEventItem[];
} {
  const rec = isRecord(payload) ? payload : {};
  const rawSchedules = Array.isArray(payload)
    ? payload
    : Array.isArray(rec.schedules)
      ? rec.schedules
      : Array.isArray(rec.items)
        ? rec.items
        : [];
  const rawEvents = Array.isArray(rec.events)
    ? rec.events
    : Array.isArray(rec.recentEvents)
      ? rec.recentEvents
      : [];

  const schedules: ReflexScheduleItem[] = rawSchedules.filter(isRecord).map((s, idx) => {
    const id =
      (typeof s.id === 'string' && s.id.trim()) ||
      (typeof s.scheduleId === 'string' && s.scheduleId.trim()) ||
      `sched-${idx + 1}`;
    const name = (typeof s.name === 'string' && s.name.trim()) || id;
    const rawKind = String(s.kind ?? s.type ?? s.action ?? 'timer').toLowerCase();
    const kind: 'timer' | 'watch' =
      rawKind.includes('watch') || typeof s.watchTargetPath === 'string' ? 'watch' : 'timer';
    const activeInMemory = Boolean(s.activeInMemory ?? s.active ?? s.running ?? false);
    const intervalSec =
      typeof s.intervalSec === 'number' && Number.isFinite(s.intervalSec) ? s.intervalSec : null;
    const watchTargetPath =
      typeof s.watchTargetPath === 'string' && s.watchTargetPath.trim().length > 0
        ? s.watchTargetPath
        : typeof s.targetPath === 'string' && s.targetPath.trim().length > 0
          ? s.targetPath
          : null;
    const runCount = typeof s.runCount === 'number' && Number.isFinite(s.runCount) ? s.runCount : 0;
    const maxRuns = typeof s.maxRuns === 'number' && Number.isFinite(s.maxRuns) ? s.maxRuns : 10;
    const lastFiredAt = typeof s.lastFiredAt === 'string' ? s.lastFiredAt : null;
    const noteOrCommandHint =
      (typeof s.noteOrCommandHint === 'string' && s.noteOrCommandHint) ||
      (typeof s.note === 'string' && s.note) ||
      '';

    return {
      id,
      name,
      kind,
      activeInMemory,
      intervalSec,
      watchTargetPath,
      runCount,
      maxRuns,
      lastFiredAt,
      noteOrCommandHint,
    };
  });

  const events: ReflexEventItem[] = rawEvents.filter(isRecord).map((ev, idx) => {
    const id =
      (typeof ev.id === 'string' && ev.id) ||
      `${String(ev.scheduleId ?? 'ev')}-${String(ev.firedAt ?? ev.ts ?? idx)}`;
    const scheduleId = typeof ev.scheduleId === 'string' ? ev.scheduleId : '—';
    const scheduleName =
      (typeof ev.scheduleName === 'string' && ev.scheduleName) ||
      (typeof ev.name === 'string' && ev.name) ||
      scheduleId;
    const firedAt =
      (typeof ev.firedAt === 'string' && ev.firedAt) ||
      (typeof ev.ts === 'string' && ev.ts) ||
      (typeof ev.timestamp === 'string' && ev.timestamp) ||
      '';
    const trigger =
      (typeof ev.trigger === 'string' && ev.trigger) ||
      (typeof ev.kind === 'string' && ev.kind) ||
      'reflex';
    const detail =
      (typeof ev.noteOrCommandHint === 'string' && ev.noteOrCommandHint) ||
      (typeof ev.detail === 'string' && ev.detail) ||
      (typeof ev.summary === 'string' && ev.summary) ||
      (typeof ev.changedFile === 'string' && ev.changedFile) ||
      '';
    return { id, scheduleId, scheduleName, firedAt, trigger, detail };
  });

  return { schedules, events };
}

function normalizeDoctorPayload(payload: unknown): DoctorReportState {
  const rec = isRecord(payload) ? payload : {};
  const rawFindings = Array.isArray(rec.findings)
    ? rec.findings
    : Array.isArray(rec.checks)
      ? rec.checks
      : Array.isArray(rec.items)
        ? rec.items
        : [];

  const findings: DoctorFindingItem[] = rawFindings.filter(isRecord).map((f, idx) => {
    const rawStatus = String(f.status ?? f.level ?? f.severity ?? (f.ok === false ? 'fail' : 'pass')).toLowerCase();
    const status: 'pass' | 'warn' | 'fail' =
      rawStatus === 'fail' || rawStatus === 'error' || rawStatus === 'critical'
        ? 'fail'
        : rawStatus === 'warn' || rawStatus === 'warning' || rawStatus === 'degraded'
          ? 'warn'
          : 'pass';
    const id =
      (typeof f.id === 'string' && f.id) ||
      (typeof f.code === 'string' && f.code) ||
      `check-${idx + 1}`;
    const title =
      (typeof f.title === 'string' && f.title) ||
      (typeof f.name === 'string' && f.name) ||
      id;
    const detail =
      (typeof f.detail === 'string' && f.detail) ||
      (typeof f.message === 'string' && f.message) ||
      (typeof f.summary === 'string' && f.summary) ||
      '';
    return { id, status, title, detail };
  });

  const summaryRec = isRecord(rec.summary) ? rec.summary : {};
  const passCount =
    typeof summaryRec.pass === 'number'
      ? summaryRec.pass
      : findings.filter((f) => f.status === 'pass').length;
  const warnCount =
    typeof summaryRec.warn === 'number'
      ? summaryRec.warn
      : findings.filter((f) => f.status === 'warn').length;
  const failCount =
    typeof summaryRec.fail === 'number'
      ? summaryRec.fail
      : findings.filter((f) => f.status === 'fail').length;

  const scopeRec = isRecord(rec.osRootScope)
    ? rec.osRootScope
    : isRecord(rec.rootScope)
      ? rec.rootScope
      : null;

  const osRootScopeLabel = scopeRec
    ? String(scopeRec.root ?? scopeRec.path ?? scopeRec.label ?? 'OS Root')
    : typeof rec.osRootScope === 'string'
      ? rec.osRootScope
      : typeof rec.projectRoot === 'string'
        ? rec.projectRoot
        : 'OS Root (/ · C:\\)';

  const osRootHealthy = scopeRec
    ? scopeRec.ok !== false && scopeRec.enabled !== false
    : failCount === 0;

  return {
    passCount,
    warnCount,
    failCount,
    osRootScopeLabel,
    osRootHealthy,
    findings,
  };
}

function normalizeHealedItems(payload: unknown): string[] {
  if (!isRecord(payload)) return [];
  const raw = payload.healed ?? payload.repairs ?? payload.actions ?? [];
  if (!Array.isArray(raw)) return [];
  return raw
    .map((item) => {
      if (typeof item === 'string') return item;
      if (isRecord(item)) {
        return String(item.message ?? item.detail ?? item.title ?? item.action ?? item.id ?? '');
      }
      return '';
    })
    .filter((s) => s.trim().length > 0);
}

export function BrainAndReflexStudio(props: BrainAndReflexStudioProps = {}) {
  const { tx, locale } = useI18n();
  const toast = useToast();

  const [collapsed, setCollapsed] = useState<boolean>(Boolean(props.defaultCollapsed));
  const [tab, setTab] = useState<BrainStudioTab>(props.initialTab ?? 'brain');

  /* --- Tab 1: Semantic Brain state --- */
  const [brainQuery, setBrainQuery] = useState<string>('');
  const [memories, setMemories] = useState<BrainMemoryItem[]>([]);
  const [brainLoading, setBrainLoading] = useState<boolean>(false);
  const [brainError, setBrainError] = useState<string | null>(null);
  const [showAddMemory, setShowAddMemory] = useState<boolean>(false);
  const [memKey, setMemKey] = useState<string>('');
  const [memContent, setMemContent] = useState<string>('');
  const [memTags, setMemTags] = useState<string>('');
  const [brainBusyKey, setBrainBusyKey] = useState<string | null>(null);
  const [copiedMemKey, setCopiedMemKey] = useState<string | null>(null);

  /* --- Tab 2: Autonomy Reflexes state --- */
  const [schedules, setSchedules] = useState<ReflexScheduleItem[]>([]);
  const [reflexEvents, setReflexEvents] = useState<ReflexEventItem[]>([]);
  const [reflexLoading, setReflexLoading] = useState<boolean>(false);
  const [reflexError, setReflexError] = useState<string | null>(null);
  const [showCreateReflex, setShowCreateReflex] = useState<boolean>(false);
  const [reflexMode, setReflexMode] = useState<'create_timer' | 'watch_path'>('create_timer');
  const [reflexName, setReflexName] = useState<string>('');
  const [reflexIntervalSec, setReflexIntervalSec] = useState<string>('60');
  const [reflexMaxRuns, setReflexMaxRuns] = useState<string>('20');
  const [reflexWatchPath, setReflexWatchPath] = useState<string>('.');
  const [reflexHint, setReflexHint] = useState<string>('');
  const [reflexBusyId, setReflexBusyId] = useState<string | null>(null);

  /* --- Tab 3: Self-Healing Doctor state --- */
  const [doctor, setDoctor] = useState<DoctorReportState | null>(null);
  const [doctorLoading, setDoctorLoading] = useState<boolean>(false);
  const [healingBusy, setHealingBusy] = useState<boolean>(false);
  const [doctorError, setDoctorError] = useState<string | null>(null);
  const [healedItems, setHealedItems] = useState<string[] | null>(null);

  const loadMemories = useCallback(
    async (q: string) => {
      if (typeof window === 'undefined') return;
      setBrainLoading(true);
      setBrainError(null);
      try {
        const res = await api<unknown>(`/brain/memories?q=${encodeURIComponent(q.trim())}`);
        setMemories(normalizeMemories(res));
      } catch (err: unknown) {
        setBrainError(
          err instanceof Error && err.message.trim().length > 0
            ? err.message
            : tx('Không thể truy vấn chỉ mục Trí nhớ Ngữ nghĩa.', 'Failed to load semantic memories.'),
        );
      } finally {
        setBrainLoading(false);
      }
    },
    [tx],
  );

  const loadReflexes = useCallback(async () => {
    if (typeof window === 'undefined') return;
    setReflexLoading(true);
    setReflexError(null);
    try {
      const res = await api<unknown>('/autonomy/schedules');
      const parsed = normalizeReflexPayload(res);
      setSchedules(parsed.schedules);
      setReflexEvents(parsed.events);
    } catch (err: unknown) {
      setReflexError(
        err instanceof Error && err.message.trim().length > 0
          ? err.message
          : tx('Không thể tải danh sách Phản xạ Tự động.', 'Failed to load autonomy schedules.'),
      );
    } finally {
      setReflexLoading(false);
    }
  }, [tx]);

  const loadDoctor = useCallback(async () => {
    if (typeof window === 'undefined') return;
    setDoctorLoading(true);
    setDoctorError(null);
    try {
      const res = await api<unknown>('/doctor');
      setDoctor(normalizeDoctorPayload(res));
    } catch (err: unknown) {
      setDoctorError(
        err instanceof Error && err.message.trim().length > 0
          ? err.message
          : tx('Không thể tải báo cáo Bác sĩ Hệ thống.', 'Failed to load system doctor diagnostics.'),
      );
    } finally {
      setDoctorLoading(false);
    }
  }, [tx]);

  useEffect(() => {
    if (typeof window === 'undefined' || collapsed) return;
    if (tab === 'brain') {
      if (brainQuery.trim().length === 0) {
        void loadMemories('');
        return;
      }
      const timer = setTimeout(() => {
        void loadMemories(brainQuery);
      }, 180);
      return () => clearTimeout(timer);
    }
    if (tab === 'reflex') {
      void loadReflexes();
      return;
    }
    void loadDoctor();
  }, [brainQuery, collapsed, loadDoctor, loadMemories, loadReflexes, tab]);

  const handleSaveMemory = async () => {
    const cleanKey = memKey.trim();
    const cleanContent = memContent.trim();
    if (!cleanKey || !cleanContent || brainBusyKey !== null) return;
    const tags = memTags
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);

    setBrainBusyKey('__create__');
    setBrainError(null);
    try {
      const payload = { key: cleanKey, content: cleanContent, tags };
      await api<unknown>('/brain/memories', {
        method: 'POST',
        body: payload as unknown as BodyInit,
      });
      setMemKey('');
      setMemContent('');
      setMemTags('');
      setShowAddMemory(false);
      toast('success', tx(`Đã ghim ký ức "${cleanKey}" vào Brain FTS5`, `Pinned memory "${cleanKey}"`));
      await loadMemories(brainQuery);
    } catch (err: unknown) {
      const msg =
        err instanceof Error && err.message.trim().length > 0
          ? err.message
          : tx('Không thể lưu ký ức mới.', 'Failed to save memory.');
      setBrainError(msg);
      toast('error', msg);
    } finally {
      setBrainBusyKey(null);
    }
  };

  const handleDeleteMemory = async (key: string) => {
    if (brainBusyKey !== null) return;
    setBrainBusyKey(key);
    setBrainError(null);
    try {
      await api<unknown>(`/brain/memories/${encodeURIComponent(key)}`, {
        method: 'DELETE',
      });
      toast('success', tx(`Đã xóa ký ức "${key}"`, `Deleted memory "${key}"`));
      await loadMemories(brainQuery);
    } catch (err: unknown) {
      const msg =
        err instanceof Error && err.message.trim().length > 0
          ? err.message
          : tx('Không thể xóa ký ức.', 'Failed to delete memory.');
      setBrainError(msg);
      toast('error', msg);
    } finally {
      setBrainBusyKey(null);
    }
  };

  const handleCopyMemory = (key: string, content: string) => {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      navigator.clipboard.writeText(content).then(
        () => {
          setCopiedMemKey(key);
          setTimeout(() => setCopiedMemKey((prev) => (prev === key ? null : prev)), 1800);
          toast('success', tx('Đã sao chép nội dung ký ức', 'Copied memory content'));
        },
        () => {
          toast('error', tx('Không thể sao chép nội dung', 'Failed to copy memory content'));
        },
      );
    }
  };

  const handleCreateSchedule = async () => {
    if (reflexBusyId !== null) return;
    const cleanName = reflexName.trim() || (reflexMode === 'create_timer' ? 'heartbeat-timer' : 'workspace-watcher');
    const parsedInterval = Math.max(5, Number.parseInt(reflexIntervalSec, 10) || 60);
    const parsedMaxRuns = Math.max(1, Number.parseInt(reflexMaxRuns, 10) || 20);
    const cleanWatch = reflexWatchPath.trim() || '.';

    setReflexBusyId('__create__');
    setReflexError(null);
    try {
      const payload =
        reflexMode === 'create_timer'
          ? {
              action: 'create_timer',
              kind: 'timer',
              name: cleanName,
              intervalSec: parsedInterval,
              maxRuns: parsedMaxRuns,
              noteOrCommandHint: reflexHint.trim(),
            }
          : {
              action: 'watch_path',
              kind: 'watch',
              name: cleanName,
              watchTargetPath: cleanWatch,
              maxRuns: parsedMaxRuns,
              noteOrCommandHint: reflexHint.trim(),
            };

      await api<unknown>('/autonomy/schedules', {
        method: 'POST',
        body: payload as unknown as BodyInit,
      });
      setReflexName('');
      setReflexHint('');
      setShowCreateReflex(false);
      toast('success', tx(`Đã kích hoạt phản xạ "${cleanName}"`, `Created reflex "${cleanName}"`));
      await loadReflexes();
    } catch (err: unknown) {
      const msg =
        err instanceof Error && err.message.trim().length > 0
          ? err.message
          : tx('Không thể tạo lịch phản xạ tự động.', 'Failed to create autonomy schedule.');
      setReflexError(msg);
      toast('error', msg);
    } finally {
      setReflexBusyId(null);
    }
  };

  const handleCancelSchedule = async (id: string) => {
    if (reflexBusyId !== null) return;
    setReflexBusyId(id);
    setReflexError(null);
    try {
      await api<unknown>(`/autonomy/schedules/${encodeURIComponent(id)}`, {
        method: 'DELETE',
      });
      toast('success', tx(`Đã hủy lịch phản xạ "${id}"`, `Cancelled schedule "${id}"`));
      await loadReflexes();
    } catch (err: unknown) {
      const msg =
        err instanceof Error && err.message.trim().length > 0
          ? err.message
          : tx('Không thể hủy lịch phản xạ.', 'Failed to cancel schedule.');
      setReflexError(msg);
      toast('error', msg);
    } finally {
      setReflexBusyId(null);
    }
  };

  const handleSelfHeal = async () => {
    if (healingBusy) return;
    setHealingBusy(true);
    setDoctorError(null);
    try {
      const res = await api<unknown>('/doctor/heal', {
        method: 'POST',
        body: {} as unknown as BodyInit,
      });
      const healed = normalizeHealedItems(res);
      setHealedItems(healed);
      if (isRecord(res) && (Array.isArray(res.findings) || Array.isArray(res.checks) || isRecord(res.summary))) {
        setDoctor(normalizeDoctorPayload(res));
      } else {
        await loadDoctor();
      }
      toast(
        'success',
        healed.length > 0
          ? tx(`Đã tự động sửa ${healed.length} hạng mục hệ thống`, `Self-healed ${healed.length} system item(s)`)
          : tx('Chẩn đoán hoàn tất — hệ thống đang khỏe mạnh 100%', 'Diagnostics complete — all checks healthy'),
      );
    } catch (err: unknown) {
      const msg =
        err instanceof Error && err.message.trim().length > 0
          ? err.message
          : tx('Quy trình tự chữa lành gặp lỗi.', 'Self-heal execution failed.');
      setDoctorError(msg);
      toast('error', msg);
    } finally {
      setHealingBusy(false);
    }
  };

  const activeLiveReflexCount = useMemo(
    () => schedules.filter((s) => s.activeInMemory).length,
    [schedules],
  );

  const tabs: ReadonlyArray<{
    id: BrainStudioTab;
    label: string;
    badge: string;
    icon: typeof Brain;
  }> = [
    {
      id: 'brain',
      label: tx('Trí nhớ Ngữ nghĩa AI', 'Semantic Brain'),
      badge: `${memories.length}`,
      icon: Brain,
    },
    {
      id: 'reflex',
      label: tx('Phản xạ & Lịch Tự động', 'Autonomy Reflexes'),
      badge: `${activeLiveReflexCount}/${schedules.length}`,
      icon: Clock,
    },
    {
      id: 'doctor',
      label: tx('Bác sĩ Tự Chữa Lành', 'Self-Healing Doctor'),
      badge: doctor ? `${doctor.passCount}✓` : 'OS',
      icon: Stethoscope,
    },
  ];

  return (
    <Card
      title={tx('Trung Tâm Não Bộ, Phản Xạ & Tự Chữa Lành', 'Semantic Brain, Reflex & Doctor Studio')}
      hint={
        <span className="inline-flex items-center gap-1.5">
          <Cpu size={12} className="text-accent" aria-hidden />
          <span>{tx('SQLite FTS5 · Timer/fs.watch · 1-Click Heal', 'SQLite FTS5 · Timer/fs.watch · 1-Click Heal')}</span>
        </span>
      }
      actions={
        <Button
          size="sm"
          variant="ghost"
          onClick={() => setCollapsed((prev) => !prev)}
          title={collapsed ? tx('Mở rộng bảng điều khiển', 'Expand studio') : tx('Thu gọn bảng điều khiển', 'Collapse studio')}
        >
          {collapsed ? <ChevronRight size={14} aria-hidden /> : <ChevronDown size={14} aria-hidden />}
          <span>{collapsed ? tx('Mở rộng', 'Expand') : tx('Thu gọn', 'Collapse')}</span>
        </Button>
      }
      className={cx('border-t-2 border-t-accent', props.className)}
    >
      {collapsed ? (
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-secondary">
          <span>
            {tx(
              'Đã thu gọn gọn gàng — bấm Mở rộng để tra cứu Trí nhớ BM25, quản lý Phản xạ Tự động hoặc Chẩn đoán 1-Chạm.',
              'Collapsed for compact view — click Expand to access Semantic Brain, Autonomy Reflexes, or 1-Click Self-Heal.',
            )}
          </span>
          <Button size="sm" variant="subtle" onClick={() => setCollapsed(false)}>
            <Sparkles size={12} aria-hidden />
            <span>{tx('Mở Studio', 'Open Studio')}</span>
          </Button>
        </div>
      ) : (
        <div className="grid gap-4">
          {/* 3-Tab Tactical Switcher */}
          <div
            role="tablist"
            aria-label={tx('Các phân hệ Trí nhớ, Phản xạ và Bác sĩ', 'Brain, Reflex, and Doctor tabs')}
            className="grid grid-cols-1 gap-2 rounded-[6px] border border-border-soft bg-well p-1.5 sm:grid-cols-3"
          >
            {tabs.map((item) => {
              const Icon = item.icon;
              const active = tab === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  onClick={() => setTab(item.id)}
                  className={cx(
                    'flex items-center justify-between gap-2 rounded-[4px] border px-3 py-2 text-left text-xs font-medium transition-colors cursor-pointer',
                    active
                      ? 'border-accent-border bg-accent-surface text-accent'
                      : 'border-transparent bg-transparent text-secondary hover:bg-raised hover:text-fg',
                  )}
                >
                  <span className="inline-flex items-center gap-2 min-w-0">
                    <Icon size={14} className="shrink-0" aria-hidden />
                    <span className="truncate font-display font-semibold">{item.label}</span>
                  </span>
                  <span
                    className={cx(
                      'shrink-0 rounded-[3px] border px-1.5 py-0.5 font-mono text-[11px] tabular-nums',
                      active
                        ? 'border-accent-border bg-well text-accent'
                        : 'border-border bg-subtle text-muted',
                    )}
                  >
                    {item.badge}
                  </span>
                </button>
              );
            })}
          </div>

          {/* =================================================================
              TAB 1: SEMANTIC BRAIN (BM25 SQLite FTS5)
             ================================================================= */}
          {tab === 'brain' ? (
            <div role="tabpanel" className="grid gap-3.5">
              <div className="flex flex-wrap items-center gap-2.5">
                <div className="min-w-60 flex-1">
                  <SearchInput
                    value={brainQuery}
                    onChange={setBrainQuery}
                    placeholder={tx(
                      'Tìm ký ức liên dự án (BM25 SQLite FTS5)...',
                      'Search cross-project memories (BM25 SQLite FTS5)...',
                    )}
                  />
                </div>
                <span className="rounded-[4px] border border-info-border bg-info-surface px-2.5 py-1.5 font-mono text-[11px] text-blue">
                  BM25 SQLite FTS5
                </span>
                <Button
                  size="sm"
                  variant="ghost"
                  busy={brainLoading}
                  onClick={() => void loadMemories(brainQuery)}
                >
                  <RefreshCw size={13} aria-hidden />
                  <span>{tx('Làm mới', 'Refresh')}</span>
                </Button>
                <Button
                  size="sm"
                  variant="primary"
                  onClick={() => setShowAddMemory((prev) => !prev)}
                >
                  <Plus size={13} aria-hidden />
                  <span>{tx('Ghim Ký Ức Mới', 'Pin Memory')}</span>
                </Button>
              </div>

              {showAddMemory ? (
                <div className="grid gap-3 rounded-[6px] border border-accent-border bg-subtle p-3.5">
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <Field label={tx('Khóa định danh (Key *):', 'Memory Key *:')}>
                      <Input
                        value={memKey}
                        onChange={(e) => setMemKey(e.target.value)}
                        placeholder={tx('vd: deploy-cloudflare-rule', 'e.g. deploy-cloudflare-rule')}
                      />
                    </Field>
                    <Field label={tx('Thẻ phân loại (cách nhau dấu phẩy):', 'Tags (comma-separated):')}>
                      <Input
                        value={memTags}
                        onChange={(e) => setMemTags(e.target.value)}
                        placeholder={tx('vd: infra, tunnel, oauth', 'e.g. infra, tunnel, oauth')}
                      />
                    </Field>
                  </div>
                  <Field label={tx('Nội dung ký ức cần lưu:', 'Memory Content *:')}>
                    <Textarea
                      rows={3}
                      value={memContent}
                      onChange={(e) => setMemContent(e.target.value)}
                      placeholder={tx(
                        'Ghi lại quy tắc, đường dẫn dự án hoặc quyết định kiến trúc để mọi AI nhớ lâu dài...',
                        'Store reusable project context, conventions, or architecture notes for all AI agents...',
                      )}
                    />
                  </Field>
                  <div className="flex justify-end gap-2">
                    <Button size="sm" variant="ghost" onClick={() => setShowAddMemory(false)}>
                      {tx('Hủy', 'Cancel')}
                    </Button>
                    <Button
                      size="sm"
                      variant="primary"
                      busy={brainBusyKey === '__create__'}
                      disabled={!memKey.trim() || !memContent.trim()}
                      onClick={() => void handleSaveMemory()}
                    >
                      <Check size={13} aria-hidden />
                      <span>{tx('Lưu vào Brain', 'Save Memory')}</span>
                    </Button>
                  </div>
                </div>
              ) : null}

              {brainLoading && memories.length === 0 ? (
                <SkeletonRows rows={3} />
              ) : memories.length === 0 ? (
                <div className="rounded-[6px] border border-border-soft bg-well px-4 py-2">
                  <EmptyState
                    icon={<Brain size={22} />}
                    title={
                      brainQuery.trim()
                        ? tx('Không tìm thấy ký ức khớp từ khóa', 'No semantic memories matched your query')
                        : tx('Kho Trí nhớ Ngữ nghĩa đang trống', 'No semantic memories stored yet')
                    }
                    hint={tx(
                      'Bấm "Ghim Ký Ức Mới" hoặc gọi công cụ memory_semantic_search từ AI để lưu tri thức xuyên suốt các dự án.',
                      'Click "Pin Memory" above or use memory_semantic_search from any connected AI agent.',
                    )}
                  />
                </div>
              ) : (
                <div className="grid grid-cols-1 gap-2.5 lg:grid-cols-2">
                  {memories.map((mem) => (
                    <article
                      key={mem.key}
                      className="flex flex-col justify-between gap-2.5 rounded-[6px] border border-border bg-well p-3.5"
                    >
                      <div className="grid gap-1.5 min-w-0">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <Code className="font-semibold">{mem.key}</Code>
                          <div className="flex items-center gap-1.5">
                            {mem.score !== null ? (
                              <span className="rounded-[3px] border border-accent-border bg-accent-surface px-1.5 py-0.5 font-mono text-[11px] text-accent tabular-nums">
                                BM25 {mem.score.toFixed(2)}
                              </span>
                            ) : null}
                            <span className="rounded-[3px] border border-border bg-subtle px-1.5 py-0.5 font-mono text-[11px] text-muted truncate max-w-[150px]">
                              {mem.projectScope}
                            </span>
                          </div>
                        </div>
                        <p className="m-0 text-xs text-fg whitespace-pre-wrap break-words">
                          {mem.content}
                        </p>
                      </div>

                      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border-soft pt-2">
                        <div className="flex flex-wrap items-center gap-1">
                          {mem.tags.map((tag) => (
                            <span
                              key={tag}
                              className="rounded-[3px] border border-border-soft bg-raised px-1.5 py-0.5 font-mono text-[11px] text-secondary"
                            >
                              {tag}
                            </span>
                          ))}
                          {mem.updatedAt ? (
                            <span className="font-mono text-[11px] text-muted tabular-nums">
                              {formatTimestamp(mem.updatedAt, locale)}
                            </span>
                          ) : null}
                        </div>

                        <div className="flex items-center gap-1">
                          <Button
                            size="sm"
                            variant="ghost"
                            onClick={() => handleCopyMemory(mem.key, mem.content)}
                            title={tx('Sao chép ký ức', 'Copy memory')}
                          >
                            {copiedMemKey === mem.key ? (
                              <Check size={12} className="text-accent" aria-hidden />
                            ) : (
                              <Copy size={12} aria-hidden />
                            )}
                          </Button>
                          <Button
                            size="sm"
                            variant="danger"
                            busy={brainBusyKey === mem.key}
                            onClick={() => void handleDeleteMemory(mem.key)}
                            title={tx('Xóa ký ức này', 'Delete memory')}
                          >
                            <Trash2 size={12} aria-hidden />
                          </Button>
                        </div>
                      </div>
                    </article>
                  ))}
                </div>
              )}

              <ErrorNote message={brainError} />
            </div>
          ) : null}

          {/* =================================================================
              TAB 2: AUTONOMY REFLEXES (Timers & fs.watch Monitors)
             ================================================================= */}
          {tab === 'reflex' ? (
            <div role="tabpanel" className="grid gap-3.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="inline-flex items-center gap-1.5 rounded-[4px] border border-accent-border bg-accent-surface px-2.5 py-1 font-mono text-[11px] font-semibold text-accent">
                    <span className="h-2 w-2 rounded-full bg-accent animate-pulse" aria-hidden />
                    <span>
                      {activeLiveReflexCount} {tx('đang sống trong RAM (activeInMemory)', 'activeInMemory live')}
                    </span>
                  </span>
                  <span className="font-mono text-[11px] text-muted">
                    {reflexEvents.length} {tx('sự kiện phản xạ gần đây', 'recent fired events')}
                  </span>
                </div>

                <div className="flex items-center gap-2">
                  <Button
                    size="sm"
                    variant="ghost"
                    busy={reflexLoading}
                    onClick={() => void loadReflexes()}
                  >
                    <RefreshCw size={13} aria-hidden />
                    <span>{tx('Làm mới', 'Refresh')}</span>
                  </Button>
                  <Button
                    size="sm"
                    variant="primary"
                    onClick={() => setShowCreateReflex((prev) => !prev)}
                  >
                    <Plus size={13} aria-hidden />
                    <span>{tx('Tạo Hẹn Giờ / Canh Thư Mục', 'Create Timer / Watcher')}</span>
                  </Button>
                </div>
              </div>

              {showCreateReflex ? (
                <div className="grid gap-3 rounded-[6px] border border-accent-border bg-subtle p-3.5">
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                    <Field label={tx('Loại phản xạ:', 'Reflex Type:')}>
                      <Select
                        value={reflexMode}
                        onChange={(e) =>
                          setReflexMode(
                            e.target.value === 'watch_path' ? 'watch_path' : 'create_timer',
                          )
                        }
                      >
                        <option value="create_timer">
                          {tx('Bộ hẹn giờ chu kỳ (Interval Timer)', 'Interval Timer (setInterval)')}
                        </option>
                        <option value="watch_path">
                          {tx('Canh thay đổi file (fs.watch)', 'Path File Monitor (fs.watch)')}
                        </option>
                      </Select>
                    </Field>
                    <Field label={tx('Tên lịch phản xạ:', 'Schedule Name:')}>
                      <Input
                        value={reflexName}
                        onChange={(e) => setReflexName(e.target.value)}
                        placeholder={
                          reflexMode === 'create_timer' ? 'ci-health-pulse' : 'watch-incoming-drops'
                        }
                      />
                    </Field>
                    <Field label={tx('Số lần kích hoạt tối đa (maxRuns):', 'Max Runs (maxRuns):')}>
                      <Input
                        type="number"
                        min={1}
                        max={1000}
                        value={reflexMaxRuns}
                        onChange={(e) => setReflexMaxRuns(e.target.value)}
                      />
                    </Field>
                  </div>

                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    {reflexMode === 'create_timer' ? (
                      <Field label={tx('Chu kỳ lặp (giây, tối thiểu 5s):', 'Interval Seconds (min 5s):')}>
                        <Input
                          type="number"
                          min={5}
                          max={86400}
                          value={reflexIntervalSec}
                          onChange={(e) => setReflexIntervalSec(e.target.value)}
                        />
                      </Field>
                    ) : (
                      <Field label={tx('Đường dẫn theo dõi (fs.watch):', 'Target Path to Watch (fs.watch):')}>
                        <Input
                          value={reflexWatchPath}
                          onChange={(e) => setReflexWatchPath(e.target.value)}
                          placeholder="./src"
                        />
                      </Field>
                    )}

                    <Field label={tx('Ghi chú / Gợi ý lệnh khi kích hoạt:', 'Note or Command Hint:')}>
                      <Input
                        value={reflexHint}
                        onChange={(e) => setReflexHint(e.target.value)}
                        placeholder={tx(
                          'Kiểm tra log build hoặc thông báo khi có file mới...',
                          'Reminder payload recorded when reflex fires...',
                        )}
                      />
                    </Field>
                  </div>

                  <div className="flex justify-end gap-2">
                    <Button size="sm" variant="ghost" onClick={() => setShowCreateReflex(false)}>
                      {tx('Hủy', 'Cancel')}
                    </Button>
                    <Button
                      size="sm"
                      variant="primary"
                      busy={reflexBusyId === '__create__'}
                      onClick={() => void handleCreateSchedule()}
                    >
                      <Check size={13} aria-hidden />
                      <span>{tx('Kích hoạt Phản xạ', 'Activate Reflex')}</span>
                    </Button>
                  </div>
                </div>
              ) : null}

              {reflexLoading && schedules.length === 0 ? (
                <SkeletonRows rows={3} />
              ) : schedules.length === 0 ? (
                <div className="rounded-[6px] border border-border-soft bg-well px-4 py-2">
                  <EmptyState
                    icon={<Clock size={22} />}
                    title={tx('Chưa có lịch hẹn giờ hay bộ canh file nào', 'No autonomy schedules registered')}
                    hint={tx(
                      'Tạo bộ hẹn giờ định kỳ hoặc canh thư mục fs.watch để AI chủ động ghi nhận biến động hệ thống.',
                      'Create an interval timer or fs.watch path monitor to capture autonomous reflex events.',
                    )}
                  />
                </div>
              ) : (
                <div className="grid grid-cols-1 gap-2.5 lg:grid-cols-2">
                  {schedules.map((sched) => (
                    <div
                      key={sched.id}
                      className="flex flex-col justify-between gap-2.5 rounded-[6px] border border-border bg-well p-3.5"
                    >
                      <div className="flex flex-wrap items-start justify-between gap-2">
                        <div className="grid gap-1 min-w-0">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="font-display text-sm font-semibold text-fg">
                              {sched.name}
                            </span>
                            <Code className="text-[11px] text-muted">{sched.id}</Code>
                          </div>
                          <div className="flex flex-wrap items-center gap-2 font-mono text-[11px] text-secondary">
                            <span className="inline-flex items-center gap-1 rounded-[3px] border border-border bg-subtle px-1.5 py-0.5">
                              {sched.kind === 'watch' ? (
                                <Eye size={11} className="text-blue" aria-hidden />
                              ) : (
                                <Clock size={11} className="text-accent" aria-hidden />
                              )}
                              {sched.kind === 'watch'
                                ? `fs.watch · ${sched.watchTargetPath ?? '.'}`
                                : `${sched.intervalSec ?? 60}s timer`}
                            </span>
                            <span className="tabular-nums">
                              {tx('Đã chạy:', 'Runs:')} {sched.runCount}/{sched.maxRuns}
                            </span>
                          </div>
                        </div>

                        <span
                          className={cx(
                            'inline-flex items-center gap-1.5 rounded-[3px] border px-2 py-0.5 font-mono text-[11px]',
                            sched.activeInMemory
                              ? 'border-accent-border bg-accent-surface text-accent'
                              : 'border-border bg-raised text-muted',
                          )}
                        >
                          <span
                            className={cx(
                              'h-1.5 w-1.5 rounded-full',
                              sched.activeInMemory ? 'bg-accent animate-pulse' : 'bg-muted',
                            )}
                            aria-hidden
                          />
                          {sched.activeInMemory
                            ? tx('ĐANG CHẠY (RAM)', 'LIVE IN-MEMORY')
                            : tx('ĐÃ TẮT / LƯU ĐĨA', 'INACTIVE')}
                        </span>
                      </div>

                      {sched.noteOrCommandHint ? (
                        <p className="m-0 text-xs text-secondary break-words">
                          {sched.noteOrCommandHint}
                        </p>
                      ) : null}

                      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border-soft pt-2">
                        <span className="font-mono text-[11px] text-muted tabular-nums">
                          {tx('Kích hoạt cuối:', 'Last fired:')}{' '}
                          {formatTimestamp(sched.lastFiredAt, locale)}
                        </span>
                        <Button
                          size="sm"
                          variant="danger"
                          busy={reflexBusyId === sched.id}
                          onClick={() => void handleCancelSchedule(sched.id)}
                        >
                          <Trash2 size={12} aria-hidden />
                          <span>{tx('Hủy lịch', 'Cancel')}</span>
                        </Button>
                      </div>
                    </div>
                  ))}
                </div>
              )}

              {/* Recent Fired Reflex Events */}
              {reflexEvents.length > 0 ? (
                <div className="grid gap-2 rounded-[6px] border border-border bg-subtle p-3">
                  <div className="flex items-center gap-1.5 font-mono text-[11px] font-semibold uppercase tracking-wider text-secondary">
                    <Activity size={12} className="text-accent" aria-hidden />
                    <span>
                      {tx('Nhật Ký Sự Kiện Phản Xạ Vừa Nổ (events[])', 'Recent Fired Reflex Events (events[])')}
                    </span>
                  </div>
                  <div className="max-h-[160px] overflow-y-auto divide-y divide-border-soft rounded-[4px] border border-border bg-well">
                    {reflexEvents.slice(0, 15).map((ev) => (
                      <div
                        key={ev.id}
                        className="flex flex-wrap items-center gap-2 px-3 py-1.5 text-xs"
                      >
                        <span className="font-mono text-[11px] text-muted tabular-nums">
                          {formatTimestamp(ev.firedAt, locale)}
                        </span>
                        <Code>{ev.scheduleName}</Code>
                        <span className="rounded-[3px] border border-border bg-subtle px-1.5 py-0.5 font-mono text-[11px] text-blue">
                          {ev.trigger}
                        </span>
                        <span className="min-w-0 flex-1 truncate text-secondary">
                          {ev.detail || '—'}
                        </span>
                      </div>
                    ))}
                  </div>
                </div>
              ) : null}

              <ErrorNote message={reflexError} />
            </div>
          ) : null}

          {/* =================================================================
              TAB 3: SELF-HEALING DOCTOR (GET /doctor + POST /doctor/heal)
             ================================================================= */}
          {tab === 'doctor' ? (
            <div role="tabpanel" className="grid gap-3.5">
              {/* Prominent 1-Click Self-Heal Hero Bar */}
              <div className="flex flex-wrap items-center justify-between gap-3 rounded-[6px] border border-accent-border bg-subtle p-3.5">
                <div className="grid gap-1 min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-display text-sm font-semibold text-fg">
                      {tx(
                        'Chẩn đoán Toàn diện & Tự động Phục hồi Cấu hình',
                        'Autonomous System Diagnostics & Self-Repair',
                      )}
                    </span>
                    {doctor ? (
                      <StatePill value={doctor.failCount > 0 ? 'failed' : 'healthy'} />
                    ) : null}
                  </div>
                  <p className="m-0 text-xs text-secondary">
                    {tx(
                      'Kiểm tra quyền ổ gốc OS-Root, thư mục trạng thái, chỉ mục SQLite Brain và tự động sửa lỗi cấu hình trong 1 chạm.',
                      'Audits OS-Root scope access, runtime directories, SQLite Brain index, and repairs drift in one click.',
                    )}
                  </p>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    size="sm"
                    variant="subtle"
                    busy={doctorLoading}
                    onClick={() => void loadDoctor()}
                  >
                    {!doctorLoading ? <RefreshCw size={13} aria-hidden /> : null}
                    <span>{tx('Quét lại', 'Re-check')}</span>
                  </Button>
                  <Button
                    variant="primary"
                    busy={healingBusy}
                    onClick={() => void handleSelfHeal()}
                  >
                    {!healingBusy ? <Stethoscope size={14} aria-hidden /> : null}
                    <span>
                      {tx(
                        'Tự Chẩn Đoán & Sửa Lỗi 1-Chạm',
                        '1-Click Diagnose & Self-Heal',
                      )}
                    </span>
                  </Button>
                </div>
              </div>

              {/* KPI Summary Strip */}
              {doctor ? (
                <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
                  <div className="rounded-[6px] border border-accent-border bg-well p-3">
                    <div className="font-display text-xl font-bold text-accent tabular-nums">
                      {doctor.passCount}
                    </div>
                    <div className="font-mono text-[11px] uppercase text-muted">
                      {tx('Đạt chuẩn (PASS)', 'Checks Passed')}
                    </div>
                  </div>
                  <div className="rounded-[6px] border border-warn-border bg-well p-3">
                    <div className="font-display text-xl font-bold text-warn tabular-nums">
                      {doctor.warnCount}
                    </div>
                    <div className="font-mono text-[11px] uppercase text-muted">
                      {tx('Cảnh báo (WARN)', 'Warnings')}
                    </div>
                  </div>
                  <div className="rounded-[6px] border border-danger-border bg-well p-3">
                    <div className="font-display text-xl font-bold text-danger tabular-nums">
                      {doctor.failCount}
                    </div>
                    <div className="font-mono text-[11px] uppercase text-muted">
                      {tx('Lỗi cần sửa (FAIL)', 'Failures')}
                    </div>
                  </div>
                  <div className="rounded-[6px] border border-info-border bg-well p-3 min-w-0">
                    <div className="truncate font-mono text-sm font-semibold text-blue" title={doctor.osRootScopeLabel}>
                      {doctor.osRootScopeLabel}
                    </div>
                    <div className="font-mono text-[11px] uppercase text-muted">
                      {doctor.osRootHealthy
                        ? tx('Phạm vi OS-Root: Mở', 'OS-Root Scope: Active')
                        : tx('Phạm vi OS-Root: Giới hạn', 'OS-Root Scope: Restricted')}
                    </div>
                  </div>
                </div>
              ) : null}

              {/* Healed Items Receipt */}
              {healedItems !== null ? (
                <Banner tone="info">
                  <div className="grid gap-1.5">
                    <div className="font-semibold text-fg">
                      {healedItems.length > 0
                        ? tx(
                            `Đã thực hiện sửa tự động ${healedItems.length} hạng mục (healed[]):`,
                            `Completed ${healedItems.length} self-healing repair action(s) (healed[]):`,
                          )
                        : tx(
                            'Không phát hiện hư hỏng nào cần can thiệp — mọi cấu phần đều đạt chuẩn!',
                            'Zero repairs needed — all inspected subsystems are already in optimal state!',
                          )}
                    </div>
                    {healedItems.length > 0 ? (
                      <ul className="m-0 pl-4 text-xs text-secondary grid gap-1">
                        {healedItems.map((item, idx) => (
                          <li key={`${idx}-${item}`}>
                            <Code className="text-accent">{item}</Code>
                          </li>
                        ))}
                      </ul>
                    ) : null}
                  </div>
                </Banner>
              ) : null}

              {/* Findings List */}
              {doctorLoading && !doctor ? (
                <SkeletonRows rows={3} />
              ) : !doctor || doctor.findings.length === 0 ? (
                <div className="rounded-[6px] border border-border-soft bg-well px-4 py-2">
                  <EmptyState
                    icon={<Stethoscope size={22} />}
                    title={tx('Sẵn sàng kiểm tra sức khỏe trạm FolderForge', 'System Doctor ready to inspect')}
                    hint={tx(
                      'Bấm nút Chẩn Đoán & Sửa Lỗi 1-Chạm để rà soát toàn bộ quyền hệ điều hành và dịch vụ MCP.',
                      'Run 1-Click Diagnose & Self-Heal above to inspect all runtime subsystems.',
                    )}
                  />
                </div>
              ) : (
                <div className="grid gap-2">
                  {doctor.findings.map((f) => (
                    <div
                      key={f.id}
                      className="flex flex-wrap items-center justify-between gap-2 rounded-[6px] border border-border bg-well px-3.5 py-2.5 text-xs"
                    >
                      <div className="flex items-center gap-2.5 min-w-0">
                        <span
                          className={cx(
                            'inline-flex items-center gap-1 rounded-[3px] border px-2 py-0.5 font-mono text-[11px] font-semibold uppercase shrink-0',
                            f.status === 'pass' &&
                              'border-accent-border bg-accent-surface text-accent',
                            f.status === 'warn' &&
                              'border-warn-border bg-warn-surface text-warn',
                            f.status === 'fail' &&
                              'border-danger-border bg-danger-surface text-danger',
                          )}
                        >
                          {f.status === 'pass' ? (
                            <ShieldCheck size={12} aria-hidden />
                          ) : (
                            <ShieldAlert size={12} aria-hidden />
                          )}
                          {f.status}
                        </span>
                        <div className="min-w-0">
                          <div className="font-semibold text-fg">{f.title}</div>
                          {f.detail ? (
                            <div className="text-secondary break-words">{f.detail}</div>
                          ) : null}
                        </div>
                      </div>
                      <Code className="text-[11px] text-muted">{f.id}</Code>
                    </div>
                  ))}
                </div>
              )}

              <ErrorNote message={doctorError} />
            </div>
          ) : null}
        </div>
      )}
    </Card>
  );
}
