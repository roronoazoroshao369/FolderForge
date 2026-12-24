import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  Check,
  ChevronRight,
  Copy,
  Eye,
  Pause,
  Play,
  RefreshCw,
  ShieldAlert,
  Terminal,
  Trash2,
  X,
} from 'lucide-react';
import { api, getToken } from './api';
import { useI18n } from './i18n';
import {
  Button,
  Card,
  Code,
  EmptyState,
  ErrorNote,
  RiskBadge,
  SkeletonRows,
  cx,
  useToast,
} from './ui';

export interface LiveAuditEntry {
  id?: string | undefined;
  ts?: string | undefined;
  timestamp?: string | undefined;
  time?: string | undefined;
  createdAt?: string | undefined;
  type?: string | undefined;
  kind?: string | undefined;
  tool?: string | undefined;
  toolName?: string | undefined;
  risk?: string | undefined;
  durationMs?: number | undefined;
  latencyMs?: number | undefined;
  status?: string | undefined;
  ok?: boolean | undefined;
  summary?: string | undefined;
  message?: string | undefined;
  args?: unknown;
  arguments?: unknown;
  detail?: unknown;
  result?: unknown;
  client?: string | undefined;
}

export interface LiveActivityStreamPanelProps {
  className?: string | undefined;
  maxEntries?: number | undefined;
  pollIntervalMs?: number | undefined;
}

type StreamFilter = 'all' | 'tools' | 'approvals' | 'errors';
type StreamConnectionState = 'connecting' | 'sse' | 'polling' | 'idle';

interface NormalizedLiveEvent {
  uid: string;
  rawTs: string;
  timeLabel: string;
  type: string;
  tool: string;
  risk: string;
  durationMs: number | null;
  status: string;
  summary: string;
  inspectorPayload: {
    id: string;
    timestamp: string;
    type: string;
    tool: string;
    risk: string;
    status: string;
    durationMs: number | null;
    client?: string;
    args: unknown;
    detail: unknown;
  };
}

const SENSITIVE_KEY_PATTERN = /token|secret|password|authorization|cookie|api[_-]?key|credential/i;

function redactTelemetryValue(value: unknown, depth = 0): unknown {
  if (depth > 6) return '[TRUNCATED]';
  if (value === null || value === undefined) return value;
  if (Array.isArray(value)) {
    return value.slice(0, 50).map((item) => redactTelemetryValue(item, depth + 1));
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_KEY_PATTERN.test(k) && typeof v === 'string' && v.length > 0) {
        out[k] = '[REDACTED]';
      } else {
        out[k] = redactTelemetryValue(v, depth + 1);
      }
    }
    return out;
  }
  return value;
}

function formatClockTime(raw: string, locale: 'vi' | 'en'): string {
  if (!raw) return '—';
  if (/^\d{2}:\d{2}:\d{2}$/.test(raw.trim())) return raw.trim();
  const parsed = Date.parse(raw);
  if (Number.isNaN(parsed)) return raw.slice(0, 19);
  try {
    return new Date(parsed).toLocaleTimeString(locale === 'vi' ? 'vi-VN' : 'en-US', {
      hour12: false,
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
  } catch {
    const iso = new Date(parsed).toISOString();
    return iso.slice(11, 19);
  }
}

function deriveStatus(entry: LiveAuditEntry): string {
  if (typeof entry.status === 'string' && entry.status.trim().length > 0) {
    return entry.status.trim().toLowerCase();
  }
  if (entry.ok === false) return 'error';
  if (entry.ok === true) return 'ok';
  const kind = (entry.type ?? entry.kind ?? '').toLowerCase();
  if (kind.includes('error') || kind.includes('fail') || kind.includes('block') || kind.includes('deni')) {
    return 'error';
  }
  if (kind.includes('approval') || kind.includes('pending')) {
    return 'pending';
  }
  return 'ok';
}

function normalizeEntry(entry: LiveAuditEntry, indexFallback: number, locale: 'vi' | 'en'): NormalizedLiveEvent {
  const rawTs = entry.ts ?? entry.timestamp ?? entry.time ?? entry.createdAt ?? '';
  const type = (entry.type ?? entry.kind ?? 'tool_call').trim() || 'tool_call';
  const detailTool =
    entry.detail && typeof entry.detail === 'object' && !Array.isArray(entry.detail) && typeof (entry.detail as Record<string, unknown>).tool === 'string'
      ? ((entry.detail as Record<string, unknown>).tool as string)
      : undefined;
  const summaryPrefix =
    typeof entry.summary === 'string' && /^[a-z0-9_:-]+/i.test(entry.summary.trim())
      ? (entry.summary.trim().split(/[\s(]/)[0] ?? '').slice(0, 42)
      : '';
  const tool = (entry.tool ?? entry.toolName ?? detailTool ?? (type !== 'tool_call' && summaryPrefix ? summaryPrefix : '—')).trim() || '—';
  const risk = (entry.risk ?? 'LOW').trim().toUpperCase() || 'LOW';
  const rawDur = entry.durationMs ?? entry.latencyMs;
  const durationMs = typeof rawDur === 'number' && Number.isFinite(rawDur) ? Math.max(0, Math.round(rawDur)) : null;
  const status = deriveStatus(entry);
  const summary =
    (entry.summary ?? entry.message ?? '').trim() ||
    (tool !== '—'
      ? `${type} · ${tool}`
      : type);
  const uid =
    (typeof entry.id === 'string' && entry.id.trim().length > 0
      ? entry.id.trim()
      : `${rawTs}|${type}|${tool}|${summary}|${durationMs ?? indexFallback}`);

  const redactedArgs = redactTelemetryValue(entry.args ?? entry.arguments ?? null);
  const redactedDetail = redactTelemetryValue(entry.detail ?? entry.result ?? null);

  return {
    uid,
    rawTs,
    timeLabel: formatClockTime(rawTs, locale),
    type,
    tool,
    risk,
    durationMs,
    status,
    summary,
    inspectorPayload: {
      id: uid,
      timestamp: rawTs || '—',
      type,
      tool,
      risk,
      status,
      durationMs,
      ...(entry.client ? { client: entry.client } : {}),
      args: redactedArgs,
      detail: redactedDetail,
    },
  };
}

function matchesFilter(ev: NormalizedLiveEvent, filter: StreamFilter): boolean {
  if (filter === 'all') return true;
  const t = ev.type.toLowerCase();
  const s = ev.status.toLowerCase();
  if (filter === 'errors') {
    return (
      s === 'error' ||
      s === 'failed' ||
      s === 'blocked' ||
      s === 'denied' ||
      t.includes('error') ||
      t.includes('fail') ||
      t.includes('block') ||
      t.includes('deni') ||
      ev.risk === 'CRITICAL'
    );
  }
  if (filter === 'approvals') {
    return (
      t.includes('approval') ||
      s === 'pending' ||
      s === 'awaiting_approval' ||
      s === 'approved' ||
      s === 'denied' ||
      ev.risk === 'HIGH' ||
      ev.risk === 'CRITICAL'
    );
  }
  return ev.tool !== '—' || t.includes('tool') || t.includes('mcp') || t.includes('invoke');
}

function extractEntriesFromPayload(payload: unknown): LiveAuditEntry[] {
  if (!payload) return [];
  if (Array.isArray(payload)) {
    return payload.filter((item): item is LiveAuditEntry => Boolean(item && typeof item === 'object'));
  }
  if (typeof payload === 'object') {
    const rec = payload as Record<string, unknown>;
    const list = rec.entries ?? rec.events ?? rec.items;
    if (Array.isArray(list)) {
      return list.filter((item): item is LiveAuditEntry => Boolean(item && typeof item === 'object'));
    }
    if (
      typeof rec.type === 'string' ||
      typeof rec.tool === 'string' ||
      typeof rec.toolName === 'string' ||
      typeof rec.summary === 'string' ||
      typeof rec.ts === 'string' ||
      typeof rec.timestamp === 'string'
    ) {
      return [rec as LiveAuditEntry];
    }
  }
  return [];
}

export function LiveActivityStreamPanel(props: LiveActivityStreamPanelProps = {}) {
  const { tx, locale } = useI18n();
  const toast = useToast();

  const maxEntries = props.maxEntries ?? 80;
  const pollIntervalMs = props.pollIntervalMs ?? 4000;

  const [entries, setEntries] = useState<LiveAuditEntry[]>([]);
  const [queuedEntries, setQueuedEntries] = useState<LiveAuditEntry[]>([]);
  const [loading, setLoading] = useState<boolean>(true);
  const [streamState, setStreamState] = useState<StreamConnectionState>('connecting');
  const [paused, setPaused] = useState<boolean>(false);
  const [filter, setFilter] = useState<StreamFilter>('all');
  const [selectedUid, setSelectedUid] = useState<string | null>(null);
  const [copiedInspector, setCopiedInspector] = useState<boolean>(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const pausedRef = useRef<boolean>(false);
  pausedRef.current = paused;

  const clearedCutoffRef = useRef<Set<string>>(new Set());
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const mergeIncoming = useCallback(
    (incoming: LiveAuditEntry[], replaceSnapshot = false) => {
      if (incoming.length === 0 && !replaceSnapshot) return;
      const filteredIncoming = incoming.filter((item, idx) => {
        const key = normalizeEntry(item, idx, 'en').uid;
        return !clearedCutoffRef.current.has(key);
      });
      if (filteredIncoming.length === 0 && !replaceSnapshot) return;

      if (pausedRef.current) {
        setQueuedEntries((prev) => [...filteredIncoming, ...prev].slice(0, maxEntries));
        return;
      }

      setEntries((prev) => {
        const combined = replaceSnapshot ? [...filteredIncoming, ...prev] : [...filteredIncoming, ...prev];
        const seen = new Set<string>();
        const deduped: LiveAuditEntry[] = [];
        for (let i = 0; i < combined.length; i += 1) {
          const item = combined[i];
          if (!item) continue;
          const uid = normalizeEntry(item, i, 'en').uid;
          if (seen.has(uid)) continue;
          seen.add(uid);
          deduped.push(item);
          if (deduped.length >= maxEntries) break;
        }
        return deduped;
      });
    },
    [maxEntries],
  );

  const fetchAuditFallback = useCallback(
    async (markPollingMode: boolean) => {
      try {
        const res = await api<{ entries?: LiveAuditEntry[] }>('/audit?limit=30');
        const list = extractEntriesFromPayload(res);
        mergeIncoming(list, true);
        setErrorMessage(null);
        if (markPollingMode) {
          setStreamState('polling');
        }
      } catch (err: unknown) {
        const msg =
          err instanceof Error && err.message.trim().length > 0
            ? err.message
            : tx('Không thể tải luồng nhật ký thời gian thực.', 'Unable to fetch live activity stream.');
        setErrorMessage(msg);
      } finally {
        setLoading(false);
      }
    },
    [mergeIncoming, tx],
  );

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    if (typeof window === 'undefined') {
      setStreamState('idle');
      return;
    }

    let disposed = false;
    let es: EventSource | null = null;
    let fallbackTimer: ReturnType<typeof setInterval> | null = null;

    const startFallbackPolling = () => {
      if (disposed || fallbackTimer !== null) return;
      void fetchAuditFallback(true);
      fallbackTimer = setInterval(() => {
        if (!disposed && !pausedRef.current) {
          void fetchAuditFallback(true);
        }
      }, pollIntervalMs);
    };

    const stopFallbackPolling = () => {
      if (fallbackTimer !== null) {
        clearInterval(fallbackTimer);
        fallbackTimer = null;
      }
    };

    void fetchAuditFallback(false);

    if (typeof EventSource !== 'undefined') {
      try {
        const tok = getToken();
        const cleanTok = typeof tok === 'string' ? tok.trim() : '';
        const eventsUrl = cleanTok
          ? `/events?token=${encodeURIComponent(cleanTok)}`
          : '/events';
        es = new EventSource(eventsUrl);

        const handleRawFrame = (event: MessageEvent) => {
          if (disposed) return;
          if (typeof event.data !== 'string' || event.data.trim().length === 0) return;
          try {
            const parsed: unknown = JSON.parse(event.data);
            const batch = extractEntriesFromPayload(parsed);
            if (batch.length > 0) {
              mergeIncoming(batch, false);
            }
            setLoading(false);
          } catch {
            /* ignore heartbeat or non-JSON comment frames */
          }
        };

        es.onopen = () => {
          if (disposed) return;
          stopFallbackPolling();
          setStreamState('sse');
          setErrorMessage(null);
          setLoading(false);
        };

        es.onmessage = handleRawFrame;
        const customEventNames = ['audit', 'tool', 'tool_call', 'approval', 'error', 'activity', 'snapshot'];
        for (const evtName of customEventNames) {
          es.addEventListener(evtName, handleRawFrame as EventListener);
        }

        es.onerror = () => {
          if (disposed) return;
          startFallbackPolling();
        };
      } catch {
        startFallbackPolling();
      }
    } else {
      startFallbackPolling();
    }

    return () => {
      disposed = true;
      stopFallbackPolling();
      if (es !== null) {
        es.close();
      }
    };
  }, [fetchAuditFallback, mergeIncoming, pollIntervalMs]);

  const normalizedEvents = useMemo<NormalizedLiveEvent[]>(
    () => entries.map((entry, idx) => normalizeEntry(entry, idx, locale)),
    [entries, locale],
  );

  const visibleEvents = useMemo<NormalizedLiveEvent[]>(
    () => normalizedEvents.filter((item) => matchesFilter(item, filter)),
    [filter, normalizedEvents],
  );

  const selectedEvent = useMemo<NormalizedLiveEvent | null>(() => {
    if (!selectedUid) return null;
    return normalizedEvents.find((ev) => ev.uid === selectedUid) ?? null;
  }, [normalizedEvents, selectedUid]);

  const handleTogglePause = () => {
    if (paused) {
      setPaused(false);
      pausedRef.current = false;
      if (queuedEntries.length > 0) {
        const pending = queuedEntries;
        setQueuedEntries([]);
        mergeIncoming(pending, false);
      }
    } else {
      setPaused(true);
      pausedRef.current = true;
    }
  };

  const handleClearView = () => {
    for (const ev of normalizedEvents) {
      clearedCutoffRef.current.add(ev.uid);
    }
    setEntries([]);
    setQueuedEntries([]);
    setSelectedUid(null);
  };

  const handleCopyInspector = () => {
    if (!selectedEvent) return;
    const formatted = JSON.stringify(selectedEvent.inspectorPayload, null, 2);
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      navigator.clipboard.writeText(formatted).then(
        () => {
          setCopiedInspector(true);
          if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
          copyTimerRef.current = setTimeout(() => setCopiedInspector(false), 2000);
          toast('success', tx('Đã sao chép JSON Telemetry đã lọc bảo mật', 'Copied redacted telemetry JSON'));
        },
        () => {
          toast('error', tx('Không thể sao chép vào bộ nhớ tạm', 'Failed to copy telemetry JSON'));
        },
      );
    }
  };

  const filterOptions: ReadonlyArray<{ id: StreamFilter; label: string }> = [
    { id: 'all', label: tx('Tất cả', 'All') },
    { id: 'tools', label: tx('Công cụ', 'Tools') },
    { id: 'approvals', label: tx('Phê duyệt', 'Approvals') },
    { id: 'errors', label: tx('Lỗi', 'Errors') },
  ];

  const isLiveSse = streamState === 'sse' && !paused;

  return (
    <Card
      title={tx('Luồng Hoạt Động AI Thời Gian Thực', 'Live Agent Activity Console')}
      hint={
        <span className="inline-flex items-center gap-2">
          <span
            className={cx(
              'inline-flex items-center gap-1.5 rounded-[4px] border px-2 py-0.5 font-mono text-[11px] font-semibold tracking-wider',
              paused
                ? 'border-warn-border bg-warn-surface text-warn'
                : isLiveSse
                  ? 'border-accent-border bg-accent-surface text-accent'
                  : 'border-info-border bg-info-surface text-blue',
            )}
          >
            <span
              className={cx(
                'h-2 w-2 rounded-full',
                paused
                  ? 'bg-warn'
                  : isLiveSse
                    ? 'bg-accent animate-pulse'
                    : 'bg-blue',
              )}
              aria-hidden
            />
            {paused
              ? tx('TẠM DỪNG', 'PAUSED')
              : isLiveSse
                ? 'LIVE SSE'
                : streamState === 'polling'
                  ? tx('ĐỒNG BỘ ĐỊNH KỲ', 'POLL SYNC')
                  : tx('ĐANG KẾT NỐI', 'CONNECTING')}
          </span>
          <span className="rounded-[4px] border border-border bg-well px-2 py-0.5 font-mono text-[11px] text-secondary tabular-nums">
            {visibleEvents.length}/{normalizedEvents.length} {tx('sự kiện', 'events')}
          </span>
        </span>
      }
      actions={
        <div className="flex flex-wrap items-center gap-1.5">
          <Button
            size="sm"
            variant={paused ? 'primary' : 'subtle'}
            onClick={handleTogglePause}
            title={paused ? tx('Tiếp tục luồng trực tiếp', 'Resume live stream') : tx('Tạm dừng luồng trực tiếp', 'Pause live stream')}
          >
            {paused ? <Play size={13} aria-hidden /> : <Pause size={13} aria-hidden />}
            <span>{paused ? tx('Tiếp tục', 'Resume') : tx('Tạm dừng', 'Pause')}</span>
          </Button>
          <Button
            size="sm"
            variant="ghost"
            onClick={() => void fetchAuditFallback(false)}
            title={tx('Làm mới nhật ký ngay', 'Refresh feed now')}
          >
            <RefreshCw size={13} aria-hidden />
          </Button>
          <Button
            size="sm"
            variant="ghost"
            disabled={normalizedEvents.length === 0 && queuedEntries.length === 0}
            onClick={handleClearView}
            title={tx('Xóa danh sách đang hiển thị', 'Clear current console view')}
          >
            <Trash2 size={13} aria-hidden />
            <span>{tx('Xóa màn hình', 'Clear view')}</span>
          </Button>
        </div>
      }
      className={cx('border-t-2 border-t-accent', props.className)}
    >
      <div className="grid gap-3">
        {/* Filter Pill Strip */}
        <div
          role="tablist"
          aria-label={tx('Bộ lọc loại sự kiện trực tiếp', 'Live activity event filters')}
          className="flex flex-wrap items-center justify-between gap-2 rounded-[6px] border border-border-soft bg-well px-2.5 py-2"
        >
          <div className="flex flex-wrap items-center gap-1.5">
            {filterOptions.map((opt) => {
              const active = filter === opt.id;
              return (
                <button
                  key={opt.id}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  onClick={() => setFilter(opt.id)}
                  className={cx(
                    'rounded-[4px] border px-2.5 py-1 font-mono text-[11px] font-medium transition-colors cursor-pointer',
                    active
                      ? 'border-accent-border bg-accent-surface text-accent'
                      : 'border-transparent bg-transparent text-muted hover:bg-raised hover:text-fg',
                  )}
                >
                  {opt.label}
                </button>
              );
            })}
          </div>
          <span className="inline-flex items-center gap-1.5 font-mono text-[11px] text-muted">
            <Terminal size={12} className="text-accent" aria-hidden />
            <span>{tx('Nhấp vào dòng bất kỳ để soi Telemetry', 'Click any row to inspect telemetry')}</span>
          </span>
        </div>

        {/* Paused State Notice */}
        {paused ? (
          <div
            role="status"
            className="flex flex-wrap items-center justify-between gap-2 rounded-[6px] border border-warn-border bg-warn-surface px-3 py-2 text-xs text-warn"
          >
            <span className="inline-flex items-center gap-2 font-medium">
              <Pause size={13} aria-hidden />
              <span>
                {queuedEntries.length > 0
                  ? tx(
                      `Luồng đang tạm dừng — có ${queuedEntries.length} sự kiện mới đang chờ nạp.`,
                      `Stream paused — ${queuedEntries.length} new live event(s) buffered.`,
                    )
                  : tx(
                      'Luồng trực tiếp đang tạm dừng để bạn kiểm tra chi tiết.',
                      'Live stream is paused so you can inspect events safely.',
                    )}
              </span>
            </span>
            <Button size="sm" variant="subtle" onClick={handleTogglePause}>
              <Play size={12} aria-hidden />
              <span>{tx('Phát tiếp ngay', 'Resume stream')}</span>
            </Button>
          </div>
        ) : null}

        {/* Scrollable Console Feed */}
        {loading && normalizedEvents.length === 0 ? (
          <SkeletonRows rows={4} />
        ) : visibleEvents.length === 0 ? (
          <div className="rounded-[6px] border border-border-soft bg-well px-4 py-2">
            <EmptyState
              icon={<Activity size={22} />}
              title={
                filter !== 'all' && normalizedEvents.length > 0
                  ? tx('Không có sự kiện nào khớp bộ lọc hiện tại', 'No events match the active filter')
                  : tx('Chưa ghi nhận lệnh gọi công cụ trực tiếp nào', 'No live agent activity yet')
              }
              hint={tx(
                'Mọi lệnh gọi MCP từ Gemini, Claude, ChatGPT, Cursor hoặc CLI sẽ xuất hiện trực tiếp tại đây theo thời gian thực.',
                'Live MCP tool invocations from Gemini, Claude, ChatGPT, Cursor, and CLI agents stream here in real time.',
              )}
            />
          </div>
        ) : (
          <div
            role="log"
            aria-live={paused ? 'off' : 'polite'}
            aria-label={tx('Nhật ký luồng sự kiện trực tiếp', 'Live telemetry activity feed')}
            className="max-h-[320px] overflow-y-auto rounded-[6px] border border-border bg-well divide-y divide-border-soft"
          >
            {visibleEvents.map((ev) => {
              const isSelected = selectedEvent?.uid === ev.uid;
              const isError =
                ev.status === 'error' ||
                ev.status === 'failed' ||
                ev.status === 'blocked' ||
                ev.status === 'denied';
              const isPending = ev.status === 'pending' || ev.status === 'awaiting_approval';

              return (
                <button
                  key={ev.uid}
                  type="button"
                  onClick={() => setSelectedUid((prev) => (prev === ev.uid ? null : ev.uid))}
                  aria-expanded={isSelected}
                  className={cx(
                    'flex w-full flex-wrap items-center gap-2 px-3 py-2 text-left text-xs transition-colors cursor-pointer sm:flex-nowrap',
                    isSelected ? 'bg-raised' : 'hover:bg-hover',
                  )}
                >
                  <span className="shrink-0 font-mono text-[11px] text-muted tabular-nums">
                    {ev.timeLabel}
                  </span>

                  <span
                    className={cx(
                      'shrink-0 rounded-[3px] border px-1.5 py-0.5 font-mono text-[11px]',
                      isError
                        ? 'border-danger-border bg-danger-surface text-danger-soft'
                        : isPending
                          ? 'border-warn-border bg-warn-surface text-warn'
                          : 'border-border bg-subtle text-secondary',
                    )}
                  >
                    {ev.type}
                  </span>

                  <Code className="shrink-0 font-semibold">{ev.tool}</Code>

                  <span className="shrink-0">
                    <RiskBadge risk={ev.risk} />
                  </span>

                  <span className="shrink-0 font-mono text-[11px] text-muted tabular-nums">
                    {ev.durationMs !== null ? `${ev.durationMs}ms` : '—'}
                  </span>

                  <span
                    className={cx(
                      'shrink-0 rounded-[3px] border px-1.5 py-0.5 font-mono text-[11px]',
                      isError
                        ? 'border-danger-border bg-danger-surface text-danger'
                        : isPending
                          ? 'border-warn-border bg-warn-surface text-warn'
                          : 'border-accent-border bg-accent-surface text-accent',
                    )}
                  >
                    {isError ? (
                      <span className="inline-flex items-center gap-1">
                        <ShieldAlert size={11} aria-hidden />
                        {ev.status}
                      </span>
                    ) : (
                      ev.status
                    )}
                  </span>

                  <span className="min-w-0 flex-1 truncate text-secondary" title={ev.summary}>
                    {ev.summary}
                  </span>

                  <span className="ml-auto inline-flex shrink-0 items-center gap-1 font-mono text-[11px] text-muted">
                    <Eye size={12} aria-hidden />
                    <ChevronRight
                      size={12}
                      className={cx('transition-opacity', isSelected ? 'opacity-100 text-accent' : 'opacity-70')}
                      aria-hidden
                    />
                  </span>
                </button>
              );
            })}
          </div>
        )}

        {/* Inline Event Telemetry Inspector */}
        {selectedEvent ? (
          <section
            aria-label={tx('Trình soi Telemetry Sự kiện', 'Event Telemetry Inspector')}
            className="grid gap-2.5 rounded-[6px] border border-accent-border bg-subtle p-3.5"
          >
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border-soft pb-2.5">
              <div className="flex flex-wrap items-center gap-2 min-w-0">
                <span className="rounded-[3px] border border-accent-border bg-accent-surface px-2 py-0.5 font-mono text-[11px] font-semibold text-accent">
                  {tx('SOI TELEMETRY', 'TELEMETRY INSPECTOR')}
                </span>
                <Code>{selectedEvent.tool}</Code>
                <RiskBadge risk={selectedEvent.risk} />
                {selectedEvent.durationMs !== null ? (
                  <span className="font-mono text-[11px] text-muted tabular-nums">
                    {selectedEvent.durationMs}ms
                  </span>
                ) : null}
              </div>

              <div className="flex items-center gap-1.5">
                <Button size="sm" variant="primary" onClick={handleCopyInspector}>
                  {copiedInspector ? <Check size={13} aria-hidden /> : <Copy size={13} aria-hidden />}
                  <span>
                    {copiedInspector
                      ? tx('Đã chép JSON', 'Copied JSON')
                      : tx('Sao chép JSON', 'Copy JSON')}
                  </span>
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => setSelectedUid(null)}
                  title={tx('Đóng khung soi chi tiết', 'Close telemetry inspector')}
                >
                  <X size={14} aria-hidden />
                </Button>
              </div>
            </div>

            <pre className="m-0 max-h-[240px] overflow-auto rounded-[4px] border border-border bg-well p-3 font-mono text-xs text-fg">
              {JSON.stringify(selectedEvent.inspectorPayload, null, 2)}
            </pre>
          </section>
        ) : null}

        <ErrorNote message={errorMessage} />
      </div>
    </Card>
  );
}
