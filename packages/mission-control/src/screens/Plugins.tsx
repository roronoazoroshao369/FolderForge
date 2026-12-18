import { Puzzle } from 'lucide-react';
import { useAction, useApi } from '../hooks';
import {
  Button,
  Card,
  Code,
  DataTable,
  EmptyState,
  ErrorNote,
  PageHeader,
  SkeletonRows,
  StatePill,
  useToast,
} from '../ui';
import type { PluginRecord } from '../types';

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function displayText(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined;
}

function indexRow(value: unknown): value is Record<string, unknown> {
  return record(value) && Boolean(displayText(value.id) ?? displayText(value.name));
}

// Display only bounded index observations. This does not verify a signature, install a package, or launch a plugin.
function describeIndexEntry(entry: Record<string, unknown>) {
  const publisher = record(entry.publisher) ? entry.publisher : undefined;
  const moderation = record(entry.moderation) ? entry.moderation.state : undefined;
  const label = moderation === 'listed' ? 'Listed' : moderation === 'yanked' ? 'Yanked'
    : moderation === 'security-hold' ? 'Security hold' : 'Not reported';
  const namedVersion = Boolean(displayText(entry.id) && displayText(entry.version));
  const publisherId = displayText(entry.publisherId);
  const matchingPublisher = Boolean(publisherId && publisher?.id === publisherId);
  const positive = entry.trusted === true && namedVersion && matchingPublisher && entry.signatureValid === true
    && publisher?.state === 'active' && moderation === 'listed';
  return {
    id: displayText(entry.id) ?? displayText(entry.name),
    publisher: (matchingPublisher ? displayText(publisher?.name) : displayText(entry.publisher))
      ?? publisherId ?? 'Not reported',
    version: displayText(entry.version) ?? '—',
    moderation: label,
    trust: entry.trusted === false ? 'Not trusted by index' : positive ? 'Trusted by index' : 'Not confirmed',
  };
}

export function PluginsScreen() {
  const toast = useToast();
  const plugins = useApi<{ plugins: PluginRecord[] }>('/plugins');
  const market = useApi<{
    plugins?: unknown;
    results?: unknown;
    entries?: unknown;
  }>('/marketplace');
  const action = useAction();
  const reportedPlugins = plugins.data?.plugins;
  const installed = Array.isArray(reportedPlugins) && reportedPlugins.every(p =>
    record(p) && displayText(p.id) &&
    (p.version === undefined || typeof p.version === 'string') &&
    (p.enabled === undefined || typeof p.enabled === 'boolean'),
  ) ? reportedPlugins : null;
  const staleInstalled = installed !== null && plugins.error !== null;
  const installedCount = installed === null
    ? plugins.loading ? 'Loading installed plugins…' : 'Installed count unavailable'
    : `${staleInstalled ? 'Last known: ' : ''}${installed.length} installed`;
  const reported = market.data?.plugins ?? market.data?.results ?? market.data?.entries;
  const entries = Array.isArray(reported) && reported.every(indexRow) ? reported.map(describeIndexEntry) : null;
  const staleIndex = entries !== null && market.error !== null;

  return (
    <div className="grid gap-6">
      <PageHeader title="Plugins & Marketplace" subtitle="Local plugins and the marketplace index." />

      <Card title="Installed plugins" hint={<span role="status">{installedCount}</span>}>
        {staleInstalled && installed.length > 0 ? (
          <p className="mt-0 text-sm text-muted">Refresh failed. Plugin states may have changed.</p>
        ) : null}
        {plugins.loading ? (
          <SkeletonRows rows={2} />
        ) : installed === null ? (
          <EmptyState icon={<Puzzle size={22} />} title="Installed plugin list unavailable" />
        ) : (
          <DataTable
            head={['Plugin', 'Version', 'State', 'Action']}
            rows={installed.map((p) => [
              <Code key="id">{p.id}</Code>,
              <Code key="v">{p.version ?? '—'}</Code>,
              <StatePill key="s" value={p.enabled ? 'enabled' : 'disabled'} />,
              <Button
                key="a"
                size="sm"
                variant={p.enabled ? 'danger' : 'primary'}
                disabled={action.busy}
                onClick={() =>
                  void action
                    .run(`/plugins/${encodeURIComponent(p.id)}/${p.enabled ? 'disable' : 'enable'}`)
                    .then((ok) => {
                      if (ok) {
                        plugins.reload();
                        toast('success', `${p.id} ${p.enabled ? 'disabled' : 'enabled'}`);
                      }
                    })
                }
              >
                {p.enabled ? 'Disable' : 'Enable'}
              </Button>,
            ])}
            empty={<EmptyState icon={<Puzzle size={22} />} title={staleInstalled ? 'Last known plugin list was empty' : 'No plugins installed'} />}
          />
        )}
        <ErrorNote message={action.error ?? plugins.error} />
      </Card>

      <Card title="Marketplace index" hint="Installation and tool availability are not checked here.">
        {staleIndex ? <p role="status" className="mt-0 text-sm text-muted">Last known index. The latest refresh failed.</p> : null}
        {entries === null && market.loading ? (
          <SkeletonRows rows={2} />
        ) : entries === null ? (
          <EmptyState icon={<Puzzle size={22} />} title="Marketplace index unavailable" />
        ) : (
          <DataTable
            head={['Package', 'Publisher', 'Version', 'Moderation', 'Index trust']}
            rows={entries.map((e) => [
              <Code key="id">{e.id}</Code>,
              <Code key="p">{e.publisher}</Code>,
              <Code key="v">{e.version}</Code>,
              e.moderation,
              e.trust,
            ])}
            empty={
              <EmptyState
                icon={<Puzzle size={22} />}
                title={staleIndex ? 'Last known index was empty' : 'Marketplace index is empty'}
                hint={staleIndex ? undefined : 'Sync an index to browse package listings.'}
              />
            }
          />
        )}
      </Card>
    </div>
  );
}
