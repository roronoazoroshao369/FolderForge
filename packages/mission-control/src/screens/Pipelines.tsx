import { useCallback, useEffect, useState } from 'react';
import {
  CheckCircle2,
  Clock,
  FileCheck2,
  FolderOutput,
  History,
  Layers,
  Play,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  Sparkles,
  XCircle,
} from 'lucide-react';
import { api } from '../api';
import { useI18n } from '../i18n';
import { MediaPreviewDeck, extractMediaItemsFromPayload } from '../MediaPreviewDeck';
import {
  Banner,
  Button,
  Card,
  Code,
  EmptyState,
  ErrorNote,
  Field,
  Input,
  PageHeader,
  SkeletonRows,
  cx,
  useToast,
} from '../ui';

interface StudioRecipeItem {
  id: string;
  badge: string;
  titleVi: string;
  titleEn: string;
  summaryVi: string;
  summaryEn: string;
  inputLabelVi: string;
  inputLabelEn: string;
  defaultDemoRelativePath: string;
  defaultOutputDir: string;
  stepsPreview: string[];
}

interface PipelineStepResult {
  index: number;
  label: string;
  tool: string;
  ok: boolean;
  durationMs: number;
  summary: string;
}

interface PipelineRunResult {
  runId: string;
  recipeId: string;
  ok: boolean;
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  usedDemoInput: boolean;
  inputPath: string;
  outputDir: string;
  generatedFiles: string[];
  steps: PipelineStepResult[];
  previews?: unknown[];
  error?: string | undefined;
}

interface UndoEntryItem {
  id: string;
  relativePath: string;
  targetPath: string;
  kind: 'overwrite' | 'delete' | 'created';
  tool: string;
  actorId: string;
  createdAt: string;
  byteSize: number;
  sha256?: string | undefined;
  restoredAt?: string | undefined;
}

interface UndoVaultPayload {
  totalSnapshots: number;
  totalBytes: number;
  maxBytes: number;
  maxEntries: number;
  entries: UndoEntryItem[];
}

interface PipelinesOverviewPayload {
  recipes?: StudioRecipeItem[];
  recentRuns?: PipelineRunResult[];
  undoSummary?: UndoVaultPayload;
}

function formatBytes(bytes: number): string {
  if (bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function PipelinesScreen() {
  const { locale, tx } = useI18n();
  const toast = useToast();

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [recipes, setRecipes] = useState<StudioRecipeItem[]>([]);
  const [recentRuns, setRecentRuns] = useState<PipelineRunResult[]>([]);
  const [undoVault, setUndoVault] = useState<UndoVaultPayload | null>(null);

  const [selectedRecipeId, setSelectedRecipeId] = useState<string>('vfx-shader-and-flipbook-pack');
  const [customInputPath, setCustomInputPath] = useState('');
  const [customOutputDir, setCustomOutputDir] = useState('');
  const [runningRecipeId, setRunningRecipeId] = useState<string | null>(null);
  const [activeRun, setActiveRun] = useState<PipelineRunResult | null>(null);

  const [snapshotPath, setSnapshotPath] = useState('');
  const [busySnapshot, setBusySnapshot] = useState(false);
  const [restoringId, setRestoringId] = useState<string | null>(null);

  const loadAll = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [pipeRes, undoRes] = await Promise.all([
        api<PipelinesOverviewPayload>('/pipelines/recipes'),
        api<UndoVaultPayload>('/undo-vault'),
      ]);
      if (Array.isArray(pipeRes?.recipes)) {
        setRecipes(pipeRes.recipes);
      }
      if (Array.isArray(pipeRes?.recentRuns)) {
        setRecentRuns(pipeRes.recentRuns);
      }
      if (undoRes && Array.isArray(undoRes.entries)) {
        setUndoVault(undoRes);
      } else if (pipeRes?.undoSummary) {
        setUndoVault(pipeRes.undoSummary);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    void loadAll();
  }, [loadAll]);

  const selectedRecipe =
    recipes.find((r) => r.id === selectedRecipeId) ?? recipes[0] ?? null;

  const handleRunPipeline = async (recipe: StudioRecipeItem, forceDemo: boolean) => {
    setRunningRecipeId(recipe.id);
    setError(null);
    try {
      const res = await api<{ ok: boolean; run: PipelineRunResult; recentRuns?: PipelineRunResult[] }>(
        '/pipelines/run',
        {
          method: 'POST',
          body: {
            recipeId: recipe.id,
            inputPath: forceDemo ? '' : customInputPath.trim(),
            outputDir: customOutputDir.trim() || recipe.defaultOutputDir,
            useDemoInput: forceDemo || customInputPath.trim().length === 0,
          },
        },
      );
      if (res?.run) {
        setActiveRun(res.run);
      }
      if (Array.isArray(res?.recentRuns)) {
        setRecentRuns(res.recentRuns);
      }
      const freshUndo = await api<UndoVaultPayload>('/undo-vault').catch(() => null);
      if (freshUndo && Array.isArray(freshUndo.entries)) {
        setUndoVault(freshUndo);
      }
      toast(
        res?.ok ? 'success' : 'error',
        res?.ok
          ? tx(
              `Chuỗi tự động hoàn tất (${res.run.durationMs}ms · ${res.run.generatedFiles.length} tệp xuất)!`,
              `Pipeline completed (${res.run.durationMs}ms · ${res.run.generatedFiles.length} output files)!`,
            )
          : (res?.run?.error ?? tx('Chuỗi tự động gặp lỗi.', 'Pipeline failed.')),
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setError(msg);
      toast('error', msg);
    } finally {
      setRunningRecipeId(null);
    }
  };

  const handleManualSnapshot = async () => {
    const clean = snapshotPath.trim();
    if (!clean) return;
    setBusySnapshot(true);
    try {
      const res = await api<{ ok: boolean; vault?: UndoVaultPayload }>('/undo-vault/snapshot', {
        method: 'POST',
        body: { path: clean },
      });
      if (res?.vault) {
        setUndoVault(res.vault);
      } else {
        await loadAll();
      }
      setSnapshotPath('');
      toast('success', tx(`Đã chụp bản sao an toàn cho ${clean}`, `Captured backup snapshot for ${clean}`));
    } catch (err) {
      toast('error', err instanceof Error ? err.message : String(err));
    } finally {
      setBusySnapshot(false);
    }
  };

  const handleRestoreUndo = async (entry: UndoEntryItem) => {
    setRestoringId(entry.id);
    try {
      const res = await api<{ ok: boolean; action: string; vault?: UndoVaultPayload }>(
        '/undo-vault/restore',
        {
          method: 'POST',
          body: { id: entry.id },
        },
      );
      if (res?.vault) {
        setUndoVault(res.vault);
      } else {
        await loadAll();
      }
      toast(
        'success',
        tx(
          `Đã khôi phục nguyên vẹn tệp ${entry.relativePath}!`,
          `Restored ${entry.relativePath} from Undo Vault!`,
        ),
      );
    } catch (err) {
      toast('error', err instanceof Error ? err.message : String(err));
    } finally {
      setRestoringId(null);
    }
  };

  const activeMediaItems = activeRun ? extractMediaItemsFromPayload(activeRun) : [];

  return (
    <div className="grid gap-6 min-w-0">
      <PageHeader
        title={tx('Chuỗi Tự Động Studio & Kho Khôi Phục Nhanh', 'Studio Pipelines & 1-Click Undo Vault')}
        subtitle={tx(
          'Tự động hóa dây chuyền sản xuất Đồ họa 2D/3D, Aseprite, Photoshop, PBR & VFX Flipbook chỉ với 1 cú nhấp — đi kèm bảo hiểm hoàn tác tệp 0600 tức thì.',
          '1-click Creative & Game Asset production pipelines (PSD, Aseprite, PBR, 24 FPS VFX) paired with 0600-protected instant file undo.',
        )}
        actions={
          <Button size="sm" variant="subtle" onClick={() => void loadAll()}>
            <RefreshCw size={13} aria-hidden />
            <span>{tx('Làm mới', 'Refresh')}</span>
          </Button>
        }
      />

      <ErrorNote message={error} />

      <Card
        title={tx('Dây Chuyền Sản Xuất Game & Đồ Họa 1-Chạm (Studio Recipes)', '1-Click Studio Production Pipelines')}
        hint={tx(
          'Hoạt động 100% nội sinh thuần TypeScript — không bắt buộc cài đặt Photoshop hay Aseprite trên máy',
          '100% built-in pure TypeScript execution — works even without Photoshop or Aseprite installed',
        )}
        className="border-l-2 border-l-accent"
      >
        {loading && recipes.length === 0 ? (
          <SkeletonRows rows={4} />
        ) : (
          <div className="grid gap-4 min-w-0">
            <div className="grid gap-3 md:grid-cols-2 min-w-0">
              {recipes.map((recipe) => {
                const active = selectedRecipe?.id === recipe.id;
                const isRunning = runningRecipeId === recipe.id;
                return (
                  <div
                    key={recipe.id}
                    onClick={() => {
                      setSelectedRecipeId(recipe.id);
                      setCustomInputPath('');
                      setCustomOutputDir(recipe.defaultOutputDir);
                    }}
                    className={cx(
                      'grid gap-2.5 rounded-[8px] border p-4 cursor-pointer transition-colors min-w-0',
                      active
                        ? 'border-accent-border bg-accent-surface'
                        : 'border-border bg-well hover:border-border-strong hover:bg-raised',
                    )}
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="inline-flex items-center gap-1.5 rounded-[4px] border border-accent-border bg-panel px-2 py-0.5 font-mono text-[10px] font-semibold text-accent">
                        <Layers size={11} aria-hidden />
                        {recipe.badge}
                      </span>
                      <Button
                        size="sm"
                        variant="primary"
                        busy={isRunning}
                        onClick={(e) => {
                          e.stopPropagation();
                          setSelectedRecipeId(recipe.id);
                          void handleRunPipeline(recipe, true);
                        }}
                      >
                        <Play size={12} aria-hidden />
                        <span>{tx('Chạy thử 1-Chạm', '1-Click Demo Run')}</span>
                      </Button>
                    </div>

                    <h3 className="m-0 text-sm font-semibold text-fg leading-snug">
                      {locale === 'vi' ? recipe.titleVi : recipe.titleEn}
                    </h3>
                    <p className="m-0 text-xs text-secondary leading-relaxed">
                      {locale === 'vi' ? recipe.summaryVi : recipe.summaryEn}
                    </p>

                    <div className="flex flex-wrap gap-1.5 pt-1">
                      {recipe.stepsPreview.map((step, idx) => (
                        <span
                          key={step}
                          className="rounded-[4px] border border-border-soft bg-panel px-2 py-0.5 font-mono text-[10px] text-muted"
                        >
                          {idx + 1}. {step}
                        </span>
                      ))}
                    </div>
                  </div>
                );
              })}
            </div>

            {selectedRecipe ? (
              <div className="grid gap-3 rounded-[6px] border border-border-strong bg-panel p-4 min-w-0">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <Sparkles size={14} className="text-accent" aria-hidden />
                    <strong className="text-xs font-semibold text-fg">
                      {tx('Chạy trên tệp dự án tùy chọn:', 'Run on custom workspace path:')}
                    </strong>
                    <Code className="text-[11px]">{selectedRecipe.id}</Code>
                  </div>
                </div>

                <div className="grid gap-3 md:grid-cols-2">
                  <Field label={locale === 'vi' ? selectedRecipe.inputLabelVi : selectedRecipe.inputLabelEn}>
                    <Input
                      value={customInputPath}
                      onChange={(e) => setCustomInputPath(e.target.value)}
                      placeholder={selectedRecipe.defaultDemoRelativePath}
                    />
                  </Field>
                  <Field label={tx('Thư mục xuất kết quả (Workspace)', 'Output Directory (Workspace)')}>
                    <Input
                      value={customOutputDir}
                      onChange={(e) => setCustomOutputDir(e.target.value)}
                      placeholder={selectedRecipe.defaultOutputDir}
                    />
                  </Field>
                </div>

                <div className="flex flex-wrap items-center justify-end gap-2">
                  <Button
                    size="sm"
                    variant="subtle"
                    busy={runningRecipeId === selectedRecipe.id}
                    onClick={() => void handleRunPipeline(selectedRecipe, true)}
                  >
                    <Sparkles size={12} aria-hidden />
                    <span>{tx('Tự sinh tệp mẫu & Chạy ngay', 'Seed Demo Asset & Run')}</span>
                  </Button>
                  <Button
                    size="sm"
                    variant="primary"
                    busy={runningRecipeId === selectedRecipe.id}
                    onClick={() => void handleRunPipeline(selectedRecipe, false)}
                  >
                    <Play size={12} aria-hidden />
                    <span>{tx('Thực thi Chuỗi Tự Động', 'Execute Studio Pipeline')}</span>
                  </Button>
                </div>
              </div>
            ) : null}

            {activeRun ? (
              <div className="grid gap-3 rounded-[8px] border border-accent-border bg-subtle p-4 min-w-0">
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border-soft pb-2.5">
                  <div className="flex flex-wrap items-center gap-2">
                    {activeRun.ok ? (
                      <span className="inline-flex items-center gap-1.5 rounded-[4px] border border-accent-border bg-accent-surface px-2.5 py-0.5 font-mono text-xs font-semibold text-accent">
                        <CheckCircle2 size={13} aria-hidden />
                        {tx('HOÀN TẤT THÀNH CÔNG', 'PIPELINE SUCCEEDED')}
                      </span>
                    ) : (
                      <span className="inline-flex items-center gap-1.5 rounded-[4px] border border-danger-border bg-danger-surface px-2.5 py-0.5 font-mono text-xs font-semibold text-danger">
                        <XCircle size={13} aria-hidden />
                        {tx('GẶP LỖI THỰC THI', 'PIPELINE FAILED')}
                      </span>
                    )}
                    <Code className="text-[11px]">{activeRun.runId}</Code>
                    <span className="inline-flex items-center gap-1 font-mono text-xs text-secondary tabular-nums">
                      <Clock size={12} aria-hidden />
                      {activeRun.durationMs}ms
                    </span>
                  </div>
                  <span className="inline-flex items-center gap-1.5 font-mono text-xs text-muted">
                    <FolderOutput size={13} className="text-blue" aria-hidden />
                    {activeRun.outputDir}
                  </span>
                </div>

                {activeMediaItems.length > 0 ? <MediaPreviewDeck items={activeMediaItems} /> : null}

                <div className="grid gap-2">
                  {activeRun.steps.map((step) => (
                    <div
                      key={`${step.index}-${step.tool}`}
                      className="flex flex-wrap items-center justify-between gap-2 rounded-[6px] border border-border bg-well px-3 py-2 text-xs"
                    >
                      <div className="flex items-center gap-2 min-w-0">
                        <span
                          className={cx(
                            'inline-flex h-5 w-5 items-center justify-center rounded-[4px] font-mono text-[11px] font-bold shrink-0',
                            step.ok
                              ? 'bg-accent-surface text-accent'
                              : 'bg-danger-surface text-danger',
                          )}
                        >
                          {step.index}
                        </span>
                        <span className="font-medium text-fg truncate">{step.label}</span>
                        <Code className="text-[11px]">{step.tool}</Code>
                      </div>
                      <span className="font-mono text-[11px] text-secondary tabular-nums">
                        {step.summary}
                      </span>
                    </div>
                  ))}
                </div>

                {activeRun.generatedFiles.length > 0 ? (
                  <div className="grid gap-1.5 rounded-[6px] border border-border bg-well p-3">
                    <div className="flex items-center gap-1.5 font-mono text-[11px] uppercase tracking-wider text-secondary">
                      <FileCheck2 size={12} className="text-accent" aria-hidden />
                      {tx(
                        `Tệp thành phẩm đã ghi ra đĩa (${activeRun.generatedFiles.length})`,
                        `Generated Workspace Artifacts (${activeRun.generatedFiles.length})`,
                      )}
                    </div>
                    <div className="flex flex-wrap gap-1.5">
                      {activeRun.generatedFiles.map((f) => (
                        <Code key={f} className="text-[11px]">
                          {f}
                        </Code>
                      ))}
                    </div>
                  </div>
                ) : null}
              </div>
            ) : null}
          </div>
        )}
      </Card>

      {/* BOTTOM SECTION: 1-Click Undo Vault */}
      <Card
        title={tx('Kho Khôi Phục Nhanh 1-Chạm (Undo Vault)', '1-Click File Undo Vault')}
        hint={
          undoVault ? (
            <span className="font-mono text-[11px] text-accent tabular-nums">
              {undoVault.totalSnapshots} / {undoVault.maxEntries}{' '}
              {tx('bản chụp', 'snapshots')} · {formatBytes(undoVault.totalBytes)}
            </span>
          ) : undefined
        }
        className="border-l-2 border-l-blue"
      >
        <div className="grid gap-4 min-w-0">
          <Banner tone="info">
            <div className="flex items-start gap-2.5">
              <ShieldCheck size={15} className="mt-0.5 shrink-0 text-accent" aria-hidden />
              <span className="text-xs leading-relaxed">
                {tx(
                  'Mỗi khi tác tử AI gọi lệnh ghi đè (file_write, file_edit_block, file_patch) hoặc xóa tệp (file_delete), FolderForge tự động niêm phong bản gốc (quyền 0600 + kiểm định SHA-256) vào Kho Undo trước khi chạm vào đĩa. Bạn có thể hoàn tác nguyên trạng chỉ bằng 1 cú nhấp!',
                  'Before any agent mutates or deletes a workspace file (file_write, file_edit_block, file_patch, file_delete), FolderForge automatically captures a 0600 SHA-256 verified backup so you can restore in one click.',
                )}
              </span>
            </div>
          </Banner>

          <div className="flex flex-wrap items-end gap-2">
            <div className="flex-1 min-w-[240px]">
              <Field label={tx('Chụp bản sao dự phòng thủ công trước khi thử nghiệm', 'Capture Manual File Checkpoint')}>
                <Input
                  value={snapshotPath}
                  onChange={(e) => setSnapshotPath(e.target.value)}
                  placeholder="README.md hoặc src/main.gd"
                />
              </Field>
            </div>
            <Button
              variant="subtle"
              busy={busySnapshot}
              disabled={!snapshotPath.trim()}
              onClick={() => void handleManualSnapshot()}
            >
              <History size={13} aria-hidden />
              <span>{tx('Chụp bản sao ngay', 'Snapshot File')}</span>
            </Button>
          </div>

          {!undoVault || undoVault.entries.length === 0 ? (
            <EmptyState
              icon={<RotateCcw size={22} />}
              title={tx('Kho Undo hiện đang trống', 'No Undo Snapshots Recorded Yet')}
              hint={tx(
                'Bất kỳ tệp nào được AI chỉnh sửa hoặc xóa sẽ tự động xuất hiện tại đây kèm nút Khôi phục 1-Chạm.',
                'Files modified or deleted by AI tools will automatically appear here with 1-click restoration.',
              )}
            />
          ) : (
            <div className="grid gap-2">
              {undoVault.entries.map((entry) => {
                const isRestoring = restoringId === entry.id;
                return (
                  <div
                    key={entry.id}
                    className="flex flex-wrap items-center justify-between gap-3 rounded-[6px] border border-border bg-well px-3.5 py-2.5 min-w-0"
                  >
                    <div className="grid gap-1 min-w-0">
                      <div className="flex flex-wrap items-center gap-2 min-w-0">
                        <span
                          className={cx(
                            'rounded-[4px] border px-1.5 py-0.5 font-mono text-[10px] uppercase font-semibold',
                            entry.kind === 'delete'
                              ? 'border-danger-border bg-danger-surface text-danger'
                              : entry.kind === 'created'
                                ? 'border-info-border bg-info-surface text-blue'
                                : 'border-warn-border bg-warn-surface text-warn',
                          )}
                        >
                          {entry.kind}
                        </span>
                        <Code className="text-xs font-semibold text-fg">{entry.relativePath}</Code>
                        <span className="font-mono text-[11px] text-muted tabular-nums">
                          {formatBytes(entry.byteSize)}
                        </span>
                        {entry.restoredAt ? (
                          <span className="rounded-[4px] border border-accent-border bg-accent-surface px-1.5 py-0.5 font-mono text-[10px] text-accent">
                            {tx('Đã khôi phục', 'Restored')}
                          </span>
                        ) : null}
                      </div>
                      <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 font-mono text-[11px] text-muted">
                        <span>tool: {entry.tool}</span>
                        <span>actor: {entry.actorId}</span>
                        <span className="tabular-nums">{entry.createdAt.slice(0, 19).replace('T', ' ')}Z</span>
                        {entry.sha256 ? <span>sha256:{entry.sha256.slice(0, 10)}</span> : null}
                      </div>
                    </div>

                    <Button
                      size="sm"
                      variant="primary"
                      busy={isRestoring}
                      onClick={() => void handleRestoreUndo(entry)}
                    >
                      <RotateCcw size={12} aria-hidden />
                      <span>
                        {entry.kind === 'created'
                          ? tx('Hoàn tác (Gỡ tệp mới tạo)', 'Undo Created File')
                          : tx('Khôi phục 1-Chạm', '1-Click Restore')}
                      </span>
                    </Button>
                  </div>
                );
              })}
            </div>
          )}

          {recentRuns.length > 0 ? (
            <div className="grid gap-1.5 pt-2 border-t border-border-soft">
              <span className="font-mono text-[11px] uppercase tracking-wider text-muted">
                {tx(`Lịch sử chạy Chuỗi Tự Động gần đây (${recentRuns.length})`, `Recent Pipeline Executions (${recentRuns.length})`)}
              </span>
              <div className="flex flex-wrap gap-1.5">
                {recentRuns.slice(0, 6).map((r) => (
                  <span
                    key={r.runId}
                    className="inline-flex items-center gap-1.5 rounded-[4px] border border-border bg-panel px-2.5 py-1 font-mono text-[11px] text-secondary"
                  >
                    <span className={r.ok ? 'text-accent' : 'text-danger'}>●</span>
                    <span>{r.recipeId}</span>
                    <span className="text-muted tabular-nums">({r.durationMs}ms)</span>
                  </span>
                ))}
              </div>
            </div>
          ) : null}
        </div>
      </Card>
    </div>
  );
}
