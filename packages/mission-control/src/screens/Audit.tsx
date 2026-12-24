import { useMemo, useState } from 'react';
import { Eye, ScrollText, X } from 'lucide-react';
import { useApi } from '../hooks';
import { useI18n } from '../i18n';
import { Button, Card, Code, DataTable, EmptyState, ErrorNote, PageHeader, RiskBadge, SearchInput, SkeletonRows } from '../ui';
import type { AuditRecord } from '../types';
import { LiveActivityStreamPanel } from '../LiveActivityStreamPanel';

function observedEvents(data: unknown): AuditRecord[] | null {
  let rows = data;
  let canonical = false;
  if (data && typeof data === 'object' && !Array.isArray(data)) {
    const envelope = data as Record<string, unknown>;
    canonical = 'entries' in envelope;
    rows = canonical ? envelope.entries : envelope.events ?? envelope.audit;
  }
  if (!Array.isArray(rows)) return null;
  const fields = ['ts', 'timestamp', 'time', 'type', 'summary', 'status', 'risk'] as const;
  const nonblank = (value: unknown) => typeof value === 'string' && value.trim().length > 0;
  return rows.every((row) => row && typeof row === 'object' && !Array.isArray(row)
    && (canonical ? nonblank(row.ts) && nonblank(row.type) : fields.some((key) => typeof row[key] === 'string'))
    && fields.every((key) => row[key] == null || typeof row[key] === 'string'))
    ? rows as AuditRecord[] : null;
}

export function AuditScreen() {
  const { tx } = useI18n();
  const audit = useApi<unknown>('/audit?limit=50', 8000);
  const [filter, setFilter] = useState('');
  const [selectedIndex, setSelectedIndex] = useState<number | null>(null);
  const observed = useMemo(() => observedEvents(audit.data), [audit.data]);
  const events = observed ?? [];
  const stale = audit.error !== null && observed !== null;
  const q = filter.trim().toLowerCase();
  const filtered = q
    ? events.filter((e) => (e.type ?? '').toLowerCase().includes(q) || (e.summary ?? '').toLowerCase().includes(q) || (e.tool ?? '').toLowerCase().includes(q) || (e.status ?? e.risk ?? '').toLowerCase().includes(q))
    : events;
  const count = q
    ? tx(`${filtered.length} / ${events.length} sự kiện`, `${filtered.length} of ${events.length}`)
    : tx(`${events.length} sự kiện`, `${events.length} ${events.length === 1 ? 'event' : 'events'}`);
  const hint = observed === null
    ? (audit.loading ? tx('Đang tải…', 'Loading…') : tx('Chưa rõ số lượng', 'Count unavailable'))
    : tx(`${stale ? 'Ghi nhận cuối: ' : ''}${count}`, `${stale ? 'Last known: ' : ''}${count}`);

  const inspectedEvent = selectedIndex !== null ? filtered[selectedIndex] ?? null : null;

  return (
    <div className="grid gap-6">
      <PageHeader
        title={tx('Nhật ký Audit', 'Audit')}
        subtitle={tx(
          'Mọi thao tác được kiểm soát đều lưu vết. Hiển thị 50 sự kiện mới nhất và luồng SSE trực tiếp.',
          'Every governed action, recorded. Latest 50 events.',
        )}
      />

      {typeof window !== 'undefined' ? <LiveActivityStreamPanel /> : null}

      <Card title={tx('Nhật ký kiểm toán', 'Audit log')} hint={hint}>
        <div className="mb-4 max-w-md">
          <SearchInput
            value={filter}
            onChange={(val) => {
              setFilter(val);
              setSelectedIndex(null);
            }}
            placeholder={tx('Lọc theo loại, công cụ, tóm tắt hoặc trạng thái', 'Filter by type, summary, or status')}
          />
        </div>
        {audit.loading ? (
          <SkeletonRows rows={5} />
        ) : observed === null ? (
          <EmptyState
            icon={<ScrollText size={22} />}
            title={tx('Không thể tải nhật ký kiểm toán', 'Audit log unavailable')}
          />
        ) : (
          <div className="grid gap-3">
            <DataTable
              head={[
                tx('Thời gian', 'Time'),
                tx('Loại sự kiện', 'Type'),
                tx('Tóm tắt', 'Summary'),
                tx('Rủi ro', 'Risk'),
              ]}
              rows={filtered.map((e, i) => [
                <Code key={`t${i}`} className="whitespace-nowrap">{e.ts ?? e.timestamp ?? e.time ?? '—'}</Code>,
                <span key={`y${i}`} className="inline-flex items-center gap-1.5">
                  <Code>{e.type ?? '—'}</Code>
                  {e.tool ? <Code className="text-accent">{e.tool}</Code> : null}
                </span>,
                typeof window !== 'undefined' ? (
                  <button
                    key={`s${i}`}
                    type="button"
                    onClick={() => setSelectedIndex((prev) => (prev === i ? null : i))}
                    className="inline-flex max-w-[420px] items-center gap-1.5 text-left text-fg hover:text-accent transition-colors cursor-pointer bg-transparent border-0 p-0"
                    title={e.summary}
                  >
                    <span className="truncate">{e.summary ?? '—'}</span>
                    <Eye size={12} className="shrink-0 text-muted" aria-hidden />
                  </button>
                ) : (
                  <span key={`s${i}`} className="inline-block max-w-[420px] truncate align-middle" title={e.summary}>{e.summary ?? '—'}</span>
                ),
                e.risk ? <RiskBadge key={`x${i}`} risk={e.risk} /> : <span key={`x${i}`} className="text-muted">{e.status ?? '—'}</span>,
              ])}
              empty={
                <EmptyState
                  icon={<ScrollText size={22} />}
                  title={
                    q
                      ? tx('Không có sự kiện khớp danh sách lọc', 'No events match this list')
                      : stale
                        ? tx('Danh sách ghi nhận gần nhất đang trống', 'Last known list was empty')
                        : tx('Chưa có sự kiện kiểm toán gần đây', 'No recent audit events')
                  }
                  hint={tx(
                    'Danh sách này hiển thị các thao tác đã ghi nhận, không phản ánh trạng thái tiến trình hiện tại.',
                    'This list shows recorded actions, not current process state.',
                  )}
                />
              }
            />

            {typeof window !== 'undefined' && inspectedEvent ? (
              <section
                aria-label={tx('Chi tiết bản ghi kiểm toán', 'Audit event detail inspector')}
                className="grid gap-2 rounded-[6px] border border-accent-border bg-subtle p-3.5"
              >
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border-soft pb-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <Code className="font-semibold">{inspectedEvent.type ?? 'audit_event'}</Code>
                    {inspectedEvent.tool ? <Code className="text-accent">{inspectedEvent.tool}</Code> : null}
                    {inspectedEvent.risk ? <RiskBadge risk={inspectedEvent.risk} /> : null}
                    {typeof inspectedEvent.durationMs === 'number' ? (
                      <span className="font-mono text-[11px] text-muted tabular-nums">{inspectedEvent.durationMs}ms</span>
                    ) : null}
                  </div>
                  <Button size="sm" variant="ghost" onClick={() => setSelectedIndex(null)}>
                    <X size={13} aria-hidden />
                    <span>{tx('Đóng', 'Close')}</span>
                  </Button>
                </div>
                <pre className="m-0 max-h-[240px] overflow-auto rounded-[4px] border border-border bg-well p-3 font-mono text-xs text-fg">
                  {JSON.stringify(inspectedEvent, null, 2)}
                </pre>
              </section>
            ) : null}
          </div>
        )}
        <ErrorNote message={audit.error} />
      </Card>
    </div>
  );
}
