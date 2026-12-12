import { useMemo, useState } from 'react';
import { ScrollText } from 'lucide-react';
import { useApi } from '../hooks';
import { Card, Code, DataTable, EmptyState, ErrorNote, PageHeader, RiskBadge, SearchInput, SkeletonRows } from '../ui';
import type { AuditRecord } from '../types';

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
  const audit = useApi<unknown>('/audit?limit=50', 8000);
  const [filter, setFilter] = useState('');

  const observed = useMemo(() => observedEvents(audit.data), [audit.data]);
  const events = observed ?? [];
  const stale = audit.error !== null && observed !== null;

  const q = filter.trim().toLowerCase();
  const filtered = q
    ? events.filter(
        (e) =>
          (e.type ?? '').toLowerCase().includes(q) ||
          (e.summary ?? '').toLowerCase().includes(q) ||
          (e.status ?? e.risk ?? '').toLowerCase().includes(q),
      )
    : events;
  const count = q ? `${filtered.length} of ${events.length}` : `${events.length} ${events.length === 1 ? 'event' : 'events'}`;
  const hint = observed === null ? (audit.loading ? 'Loading…' : 'Count unavailable')
    : `${stale ? 'Last known: ' : ''}${count}`;

  return (
    <div className="grid gap-6">
      <PageHeader title="Audit" subtitle="Every governed action, recorded. Latest 50 events." />
      <Card title="Audit log" hint={hint}>
        <div className="mb-4 max-w-md">
          <SearchInput value={filter} onChange={setFilter} placeholder="Filter by type, summary, or status" />
        </div>
        {audit.loading ? (
          <SkeletonRows rows={5} />
        ) : observed === null ? (
          <EmptyState icon={<ScrollText size={22} />} title="Audit log unavailable" />
        ) : (
          <DataTable
            head={['Time', 'Type', 'Summary', 'Risk']}
            rows={filtered.map((e, i) => [
              <Code key={`t${i}`} className="whitespace-nowrap">{e.ts ?? e.timestamp ?? e.time ?? '—'}</Code>,
              <Code key={`y${i}`}>{e.type ?? '—'}</Code>,
              <span key={`s${i}`} className="inline-block max-w-[420px] truncate align-middle" title={e.summary}>
                {e.summary ?? '—'}
              </span>,
              e.risk ? <RiskBadge key={`x${i}`} risk={e.risk} /> : <span key={`x${i}`} className="text-muted">{e.status ?? '—'}</span>,
            ])}
            empty={
              <EmptyState
                icon={<ScrollText size={22} />}
                title={q ? 'No events match this list' : stale ? 'Last known list was empty' : 'No recent audit events'}
                hint="This list shows recorded actions, not current process state."
              />
            }
          />
        )}
        <ErrorNote message={audit.error} />
      </Card>
    </div>
  );
}
