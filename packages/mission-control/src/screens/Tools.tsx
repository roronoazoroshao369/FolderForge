import { useState } from 'react';
import { Wrench } from 'lucide-react';
import { useApi } from '../hooks';
import { Card, Code, EmptyState, PageHeader, RiskBadge, SearchInput, SkeletonRows } from '../ui';
import type { ToolRecord, ToolsCatalog } from '../types';

export function ToolsScreen() {
  const catalog = useApi<ToolsCatalog>('/tools');
  const [filter, setFilter] = useState('');
  return <ToolsCatalogView catalog={catalog} filter={filter} onFilterChange={setFilter} />;
}

export function ToolsCatalogView({ catalog, filter, onFilterChange }: {
  catalog: { data: ToolsCatalog | null; loading: boolean; error: string | null };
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
