import { useState } from 'react';
import { RefreshCw, Wrench } from 'lucide-react';
import { api } from '../api';
import { useApi } from '../hooks';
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

export interface CapabilitiesSnapshot {
  data: CapabilityManifest | null;
  loading: boolean;
  error: string | null;
  reload?: () => void;
}

const CAPABILITY_BADGE_STYLES: Record<CapabilityStatus, { dot: string; pill: string }> = {
  available: { dot: 'bg-accent', pill: 'bg-accent-deep/60 text-accent' },
  degraded: { dot: 'bg-warn', pill: 'bg-[#403410]/70 text-warn' },
  missing: { dot: 'bg-muted', pill: 'bg-raised text-muted' },
};

function CapabilityBadge({ status }: { status: CapabilityStatus }) {
  const style = CAPABILITY_BADGE_STYLES[status] ?? CAPABILITY_BADGE_STYLES.missing;
  return (
    <span
      className={cx(
        'inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 font-mono text-[10px] shrink-0',
        style.pill,
      )}
    >
      <span className={cx('w-1.5 h-1.5 rounded-full', style.dot)} aria-hidden />
      {status}
    </span>
  );
}

function capabilityTooltip(entry: HostCapabilityEntry): string {
  const parts = [entry.version, entry.path, entry.detail].filter(
    (part): part is string => typeof part === 'string' && part.trim().length > 0,
  );
  return parts.length > 0 ? `${entry.label}: ${parts.join(' · ')}` : entry.label;
}

export function ToolsScreen() {
  const catalog = useApi<ToolsCatalog>('/tools');
  const capabilities = useApi<CapabilityManifest>('/capabilities', 30000);
  const [filter, setFilter] = useState('');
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
  const observed = Array.isArray(catalog.data?.tools) ? catalog.data.tools : null;
  const stale = catalog.error !== null;
  const tools = observed ?? [];
  const q = filter.trim().toLowerCase();
  const filtered = q
    ? tools.filter(
        (t) =>
          t.name.includes(q) ||
          t.group.includes(q) ||
          (t.description ?? '').toLowerCase().includes(q),
      )
    : tools;
  const byGroup = new Map<string, ToolRecord[]>();
  for (const t of filtered) {
    const list = byGroup.get(t.group) ?? [];
    list.push(t);
    byGroup.set(t.group, list);
  }
  const presets = Object.entries(catalog.data?.presets ?? {});

  const count = observed
    ? `${stale ? 'Last known: ' : ''}${filtered.length} of ${tools.length} tools`
    : catalog.loading ? 'Loading catalog…' : 'Tool count unavailable';

  const manifest = capabilities?.data ?? null;
  const capSummaryPill = manifest ? (
    <span className="inline-flex items-center gap-2 rounded-full border border-border bg-[#0c1220] px-2.5 py-0.5 font-mono text-[11px] text-fg">
      <span className="text-accent font-semibold">
        {manifest.summary.available} / {manifest.summary.total} ready
      </span>
      <span className="text-muted">
        {manifest.platform}/{manifest.arch}
      </span>
    </span>
  ) : null;

  const triggerRescan = onRescan ?? capabilities?.reload;

  return (
    <div className="grid gap-6">
      <PageHeader title="Tools" subtitle="Every governed tool in the registry, grouped by capability." />

      {stale && (observed !== null || presets.length > 0) ? (
        <p role="status" className="m-0 text-sm text-muted">Refresh failed. Showing the last known catalog data.</p>
      ) : null}
      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-6">
        {presets.map(([name, p]) => (
          <div key={name} className="rounded-xl border border-border bg-[#0c1220] p-4">
            <div className="flex items-center justify-between gap-2">
              <Code>{name}</Code>
              <span className="font-mono text-lg font-bold">{p.toolCount}</span>
            </div>
            <div className="mt-1 text-xs text-muted">{p.note ?? `${p.groups.length} groups · preset`}</div>
          </div>
        ))}
      </div>

      {capabilities !== undefined ? (
        <Card
          title="Host Capabilities & Senses"
          hint={capSummaryPill}
          actions={
            <Button
              size="sm"
              variant="subtle"
              busy={Boolean(rescanning)}
              disabled={Boolean(rescanning) || !triggerRescan}
              onClick={triggerRescan}
            >
              <RefreshCw size={12} aria-hidden /> Re-scan
            </Button>
          }
        >
          {!manifest && capabilities.loading ? (
            <SkeletonRows rows={2} />
          ) : !manifest ? (
            <p className="m-0 text-xs text-muted">Host capability scan pending.</p>
          ) : (
            <div className="grid gap-3">
              <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
                {manifest.capabilities.map((entry) => (
                  <div
                    key={entry.id}
                    title={capabilityTooltip(entry)}
                    className="flex items-center justify-between gap-2 rounded-lg border border-border bg-[#0c1220] px-3 py-2 min-w-0 hover:border-[#344360] transition-colors"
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
                  Senses ready:{' '}
                  <span className="font-mono text-fg">
                    {manifest.summary.sensesReady.join(', ')}
                  </span>
                </div>
              ) : null}
            </div>
          )}
        </Card>
      ) : null}

      <Card title="Catalog" hint={count}>
        <div className="mb-4 max-w-md">
          <SearchInput value={filter} onChange={onFilterChange} placeholder="Filter by name, group, or description" />
        </div>
        {!observed && catalog.loading ? (
          <SkeletonRows rows={6} />
        ) : !observed ? (
          <EmptyState icon={<Wrench size={22} />} title="Tool catalog unavailable" hint="No tool list is available to display." />
        ) : tools.length === 0 ? (
          <EmptyState icon={<Wrench size={22} />} title={stale ? 'Last known catalog was empty' : 'No tools listed'} />
        ) : filtered.length === 0 ? (
          <EmptyState icon={<Wrench size={22} />} title={stale ? 'No matches in the last known catalog' : 'No tools match'} hint="Try a different filter." />
        ) : (
          [...byGroup.entries()].map(([group, list]) => (
            <div key={group} className="mb-5 last:mb-0">
              <h3 className="m-0 mb-2 text-xs font-semibold">
                <Code>{group}</Code> <span className="text-muted font-normal">{list.length} {list.length === 1 ? 'tool' : 'tools'}</span>
              </h3>
              <div className="flex flex-wrap gap-1.5">
                {list.map((t) => (
                  <span
                    key={t.name}
                    title={t.description ?? t.name}
                    className="inline-flex items-center gap-1.5 rounded-full border border-border bg-[#0c1220] px-2.5 py-1 font-mono text-[11px] text-fg hover:border-[#344360] transition-colors"
                  >
                    {t.name}
                    <RiskBadge risk={t.risk} />
                  </span>
                ))}
              </div>
            </div>
          ))
        )}
      </Card>
    </div>
  );
}
