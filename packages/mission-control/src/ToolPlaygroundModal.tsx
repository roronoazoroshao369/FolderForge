import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  ChevronRight,
  Clock,
  Copy,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Terminal,
  Wrench,
  Zap,
} from 'lucide-react';
import { api } from './api';
import { useI18n } from './i18n';
import { MediaPreviewDeck, extractMediaItemsFromPayload } from './MediaPreviewDeck';
import {
  Banner,
  Button,
  Code,
  ErrorNote,
  Field,
  Input,
  Modal,
  RiskBadge,
  Select,
  Textarea,
  cx,
  useToast,
} from './ui';

export interface PlaygroundToolItem {
  name: string;
  group: string;
  risk: string;
  mutates: boolean;
  description?: string | undefined;
  inputSchema?: Record<string, unknown> | undefined;
}

export interface PlaygroundInvokeResponse {
  ok?: boolean | undefined;
  status?: string | undefined;
  httpStatus?: number | undefined;
  durationMs?: number | undefined;
  tool?: string | undefined;
  risk?: string | undefined;
  blocked?: boolean | undefined;
  isError?: boolean | undefined;
  approvalRequired?: boolean | undefined;
  approvalId?: string | undefined;
  error?: string | undefined;
  message?: string | undefined;
  result?: unknown;
  output?: unknown;
  content?: unknown;
}

export interface ToolPlaygroundModalProps {
  tool: PlaygroundToolItem | null;
  onClose: () => void;
}

type EditorMode = 'form' | 'json';
type PrimitiveSchemaKind = 'string' | 'number' | 'integer' | 'boolean' | 'enum';

interface ExtractedSchemaField {
  name: string;
  kind: PrimitiveSchemaKind;
  required: boolean;
  description: string;
  defaultValue?: unknown;
  enumValues: string[];
}

interface SamplePresetDefinition {
  id: string;
  labelVi: string;
  labelEn: string;
  args: Record<string, unknown>;
}

const POPULAR_TOOL_PRESETS: Record<string, ReadonlyArray<SamplePresetDefinition>> = {
  workspace_status: [
    {
      id: 'ws-default',
      labelVi: 'Kiểm tra trạng thái Workspace',
      labelEn: 'Inspect Workspace Status',
      args: {},
    },
  ],
  vision_ocr: [
    {
      id: 'ocr-ui-target',
      labelVi: 'Đọc chữ & Dò nút giao diện (VI+EN)',
      labelEn: 'OCR + Locate UI Button (VI+EN)',
      args: {
        imagePath: 'screenshots/dashboard.png',
        language: 'eng+vie',
        targetQuery: 'Connect',
      },
    },
  ],
  web_search: [
    {
      id: 'web-mcp',
      labelVi: 'Tìm kiếm tài liệu MCP nhanh',
      labelEn: 'Fast Web Search (MCP Spec)',
      args: {
        query: 'Model Context Protocol TypeScript Streamable HTTP',
        maxResults: 5,
        region: 'wt-wt',
      },
    },
  ],
  web_fetch_clean: [
    {
      id: 'fetch-md',
      labelVi: 'Đọc trang Web sạch sang Markdown',
      labelEn: 'Clean Fetch URL to Markdown',
      args: {
        url: 'https://modelcontextprotocol.io/introduction',
        maxChars: 12000,
        extractLinks: true,
      },
    },
  ],
  tts_speak: [
    {
      id: 'tts-greeting',
      labelVi: 'Tổng hợp giọng nói WAV thử nghiệm',
      labelEn: 'Synthesize Sample Speech WAV',
      args: {
        text: 'Xin chào! Trạm điều hành FolderForge đã sẵn sàng thực thi lệnh.',
        rate: 1.0,
        speakAloud: false,
        attachAudioBlock: true,
      },
    },
  ],
  memory_semantic_search: [
    {
      id: 'brain-search',
      labelVi: 'Truy vấn trí nhớ BM25 FTS5',
      labelEn: 'BM25 Semantic Recall Query',
      args: {
        action: 'search',
        query: 'cloudflare tunnel oauth setup',
      },
    },
    {
      id: 'brain-stats',
      labelVi: 'Thống kê chỉ mục Brain SQLite',
      labelEn: 'Inspect Brain Index Stats',
      args: {
        action: 'stats',
      },
    },
  ],
  autonomy_schedule: [
    {
      id: 'reflex-list',
      labelVi: 'Liệt kê lịch phản xạ đang chạy',
      labelEn: 'List Active Reflex Schedules',
      args: {
        action: 'list',
      },
    },
    {
      id: 'reflex-timer',
      labelVi: 'Tạo bộ hẹn giờ 60 giây mẫu',
      labelEn: 'Sample 60s Heartbeat Timer',
      args: {
        action: 'create_timer',
        name: 'build-health-check',
        intervalSec: 60,
        maxRuns: 5,
        noteOrCommandHint: 'Verify workspace build & tests remain green',
        notifyDesktop: false,
      },
    },
  ],
  archive_bundle: [
    {
      id: 'archive-readme',
      labelVi: 'Đóng gói nhanh README sang ZIP',
      labelEn: 'Bundle README into ZIP',
      args: {
        action: 'zip_pack',
        sourcePaths: ['README.md'],
        archivePath: 'tmp-playground/readme-sample.zip',
      },
    },
  ],
  game_balance_sim: [
    {
      id: 'sim-ttk',
      labelVi: 'Mô phỏng đối kháng Monte Carlo TTK',
      labelEn: 'Monte Carlo Combat TTK Duel',
      args: {
        mode: 'combat_ttk',
        iterations: 1000,
        seed: 42,
        mitigationModel: 'flat',
        fighterA: {
          name: 'Guardian',
          hp: 1250,
          attack: 92,
          defense: 36,
          attackSpeed: 1.15,
          critChance: 0.2,
          critMultiplier: 1.75,
        },
        fighterB: {
          name: 'Striker',
          hp: 940,
          attack: 118,
          defense: 18,
          attackSpeed: 1.45,
          critChance: 0.3,
          critMultiplier: 1.85,
        },
      },
    },
  ],
  psd_gimp_layer_inspect_and_raster: [
    {
      id: 'psd-inspect',
      labelVi: 'Đọc cấu trúc Layer tệp Photoshop (.psd)',
      labelEn: 'Inspect Photoshop .psd Layer Tree',
      args: {
        action: 'inspect_psd',
        inputPath: 'assets/ui/hud_mockup.psd',
      },
    },
    {
      id: 'psd-extract',
      labelVi: 'Tách toàn bộ Layer .psd ra ảnh PNG rời',
      labelEn: 'Extract .psd Layers to Lossless PNGs',
      args: {
        action: 'extract_psd_layers',
        inputPath: 'assets/ui/hud_mockup.psd',
        outputDir: 'assets/ui/hud_layers',
        includeHidden: false,
      },
    },
  ],
  shader_and_vfx_author: [
    {
      id: 'shader-dissolve',
      labelVi: 'Sinh Shader tan biến cháy cạnh Godot 4',
      labelEn: 'Generate Godot 4 Dissolve Burn Shader',
      args: {
        action: 'generate_shader_template',
        dialect: 'godot4',
        templatePreset: 'dissolve_burn',
      },
    },
    {
      id: 'vfx-fireball',
      labelVi: 'Kết xuất Spritesheet VFX Cầu lửa 16 khung',
      labelEn: 'Render 16-Frame Fireball VFX Flipbook PNG',
      args: {
        action: 'render_vfx_flipbook',
        vfxPreset: 'fireball_explosion',
        outputPath: 'tmp-playground/fireball_vfx.png',
        frameSize: 64,
        frameCount: 16,
        columns: 4,
        fps: 24,
        emitGodotSpriteFrames: true,
      },
    },
  ],
  universal_asset_linter_and_aseprite: [
    {
      id: 'lint-workspace-assets',
      labelVi: 'Quét chuẩn PoT, Alpha thừa & VRAM toàn dự án',
      labelEn: 'Lint Workspace Game Assets (PoT, Alpha, VRAM)',
      args: {
        action: 'lint_game_assets',
        inputPath: '.',
      },
    },
    {
      id: 'aseprite-inspect',
      labelVi: 'Đọc cấu trúc Frame & Tag tệp .aseprite',
      labelEn: 'Inspect Binary .aseprite Frames & Tags',
      args: {
        action: 'inspect_aseprite',
        inputPath: 'studio-pipelines/demo-inputs/slime_bounce.aseprite',
      },
    },
  ],
};

function isPlainObject(val: unknown): val is Record<string, unknown> {
  return typeof val === 'object' && val !== null && !Array.isArray(val);
}

function extractPrimitiveSchemaFields(schema?: Record<string, unknown>): ExtractedSchemaField[] {
  if (!isPlainObject(schema) || !isPlainObject(schema.properties)) {
    return [];
  }
  const requiredSet = new Set<string>(
    Array.isArray(schema.required)
      ? schema.required.filter((item): item is string => typeof item === 'string')
      : [],
  );

  const fields: ExtractedSchemaField[] = [];
  for (const [key, rawProp] of Object.entries(schema.properties)) {
    if (!isPlainObject(rawProp)) continue;
    const description = typeof rawProp.description === 'string' ? rawProp.description : '';
    const enumArr = Array.isArray(rawProp.enum)
      ? rawProp.enum.filter((v): v is string | number | boolean => ['string', 'number', 'boolean'].includes(typeof v))
      : [];

    if (enumArr.length > 0) {
      fields.push({
        name: key,
        kind: 'enum',
        required: requiredSet.has(key),
        description,
        defaultValue: rawProp.default,
        enumValues: enumArr.map((v) => String(v)),
      });
      continue;
    }

    const rawType = Array.isArray(rawProp.type)
      ? rawProp.type.find((t): t is string => typeof t === 'string' && t !== 'null')
      : rawProp.type;

    if (rawType === 'string' || rawType === 'number' || rawType === 'integer' || rawType === 'boolean') {
      fields.push({
        name: key,
        kind: rawType,
        required: requiredSet.has(key),
        description,
        defaultValue: rawProp.default,
        enumValues: [],
      });
    }
  }
  return fields;
}

function buildInitialArgsFromSchema(fields: ReadonlyArray<ExtractedSchemaField>): Record<string, unknown> {
  const initial: Record<string, unknown> = {};
  for (const field of fields) {
    if (field.defaultValue !== undefined) {
      initial[field.name] = field.defaultValue;
    } else if (field.required && field.kind === 'enum' && field.enumValues[0] !== undefined) {
      initial[field.name] = field.enumValues[0];
    }
  }
  return initial;
}

function buildSynthesizedSampleArgs(fields: ReadonlyArray<ExtractedSchemaField>): Record<string, unknown> {
  const sample: Record<string, unknown> = {};
  for (const field of fields) {
    if (field.defaultValue !== undefined) {
      sample[field.name] = field.defaultValue;
      continue;
    }
    if (field.kind === 'enum' && field.enumValues[0] !== undefined) {
      sample[field.name] = field.enumValues[0];
    } else if (field.kind === 'boolean') {
      sample[field.name] = false;
    } else if (field.kind === 'number' || field.kind === 'integer') {
      sample[field.name] = 1;
    } else if (field.required) {
      sample[field.name] = '';
    }
  }
  return sample;
}

export function ToolPlaygroundModal(props: ToolPlaygroundModalProps) {
  const { tool, onClose } = props;
  const { tx, locale } = useI18n();
  const toast = useToast();

  const schemaFields = useMemo(
    () => extractPrimitiveSchemaFields(tool?.inputSchema),
    [tool?.inputSchema],
  );

  const presets = useMemo<ReadonlyArray<SamplePresetDefinition>>(() => {
    if (!tool) return [];
    const matched = POPULAR_TOOL_PRESETS[tool.name];
    if (matched && matched.length > 0) return matched;
    if (schemaFields.length > 0) {
      return [
        {
          id: 'schema-auto',
          labelVi: 'Điền mẫu từ Schema',
          labelEn: 'Auto-Fill Schema Defaults',
          args: buildSynthesizedSampleArgs(schemaFields),
        },
      ];
    }
    return [];
  }, [schemaFields, tool]);

  const [mode, setMode] = useState<EditorMode>('form');
  const [argsObject, setArgsObject] = useState<Record<string, unknown>>({});
  const [rawJson, setRawJson] = useState<string>('{}');
  const [jsonError, setJsonError] = useState<string | null>(null);
  const [running, setRunning] = useState<boolean>(false);
  const [invokeError, setInvokeError] = useState<string | null>(null);
  const [response, setResponse] = useState<PlaygroundInvokeResponse | null>(null);
  const [copiedOutput, setCopiedOutput] = useState<boolean>(false);

  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    if (!tool) return;
    const fields = extractPrimitiveSchemaFields(tool.inputSchema);
    const builtinPreset = POPULAR_TOOL_PRESETS[tool.name]?.[0];
    const seedArgs = builtinPreset ? { ...builtinPreset.args } : buildInitialArgsFromSchema(fields);
    setArgsObject(seedArgs);
    setRawJson(JSON.stringify(seedArgs, null, 2));
    setJsonError(null);
    setInvokeError(null);
    setResponse(null);
    setCopiedOutput(false);
    setMode(fields.length > 0 ? 'form' : 'json');
  }, [tool]);

  const applyArgsObject = useCallback((nextArgs: Record<string, unknown>) => {
    setArgsObject(nextArgs);
    setRawJson(JSON.stringify(nextArgs, null, 2));
    setJsonError(null);
  }, []);

  const handleFieldChange = (field: ExtractedSchemaField, rawValue: string) => {
    const next: Record<string, unknown> = { ...argsObject };
    if (rawValue === '' && !field.required) {
      delete next[field.name];
      applyArgsObject(next);
      return;
    }

    if (field.kind === 'boolean') {
      if (rawValue === 'true') next[field.name] = true;
      else if (rawValue === 'false') next[field.name] = false;
      else delete next[field.name];
    } else if (field.kind === 'integer') {
      const parsed = Number.parseInt(rawValue, 10);
      if (Number.isFinite(parsed)) next[field.name] = parsed;
      else next[field.name] = rawValue;
    } else if (field.kind === 'number') {
      const parsed = Number(rawValue);
      if (rawValue.trim().length > 0 && Number.isFinite(parsed)) next[field.name] = parsed;
      else next[field.name] = rawValue;
    } else {
      next[field.name] = rawValue;
    }
    applyArgsObject(next);
  };

  const handleRawJsonChange = (nextText: string) => {
    setRawJson(nextText);
    const trimmed = nextText.trim();
    if (trimmed.length === 0) {
      setArgsObject({});
      setJsonError(null);
      return;
    }
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (!isPlainObject(parsed)) {
        setJsonError(
          tx(
            'Tham số đầu vào phải là một đối tượng JSON hợp lệ (ví dụ: {}).',
            'Arguments payload must be a JSON object (e.g. {}).',
          ),
        );
        return;
      }
      setArgsObject(parsed);
      setJsonError(null);
    } catch (err: unknown) {
      setJsonError(
        err instanceof Error
          ? err.message
          : tx('Cú pháp JSON chưa hợp lệ.', 'Invalid JSON syntax.'),
      );
    }
  };

  const handleRunTool = async () => {
    if (!tool || running) return;
    let parsedArgs: Record<string, unknown> = argsObject;
    const trimmed = rawJson.trim();
    if (trimmed.length > 0) {
      try {
        const candidate: unknown = JSON.parse(trimmed);
        if (!isPlainObject(candidate)) {
          setJsonError(
            tx(
              'Tham số đầu vào phải là một đối tượng JSON hợp lệ (ví dụ: {}).',
              'Arguments payload must be a JSON object (e.g. {}).',
            ),
          );
          return;
        }
        parsedArgs = candidate;
      } catch (err: unknown) {
        setJsonError(
          err instanceof Error
            ? err.message
            : tx('Cú pháp JSON chưa hợp lệ.', 'Invalid JSON syntax.'),
        );
        return;
      }
    } else {
      parsedArgs = {};
    }

    setRunning(true);
    setInvokeError(null);
    const startedAt = typeof performance !== 'undefined' ? performance.now() : Date.now();

    try {
      const invokePayload = {
        name: tool.name,
        arguments: parsedArgs,
      };
      const result = await api<PlaygroundInvokeResponse>('/tools/invoke', {
        method: 'POST',
        body: invokePayload as unknown as BodyInit,
      });
      const elapsed = Math.max(
        1,
        Math.round((typeof performance !== 'undefined' ? performance.now() : Date.now()) - startedAt),
      );
      setResponse({
        ...result,
        durationMs: typeof result.durationMs === 'number' ? result.durationMs : elapsed,
      });
    } catch (err: unknown) {
      const elapsed = Math.max(
        1,
        Math.round((typeof performance !== 'undefined' ? performance.now() : Date.now()) - startedAt),
      );
      const errObj = err as Error & { code?: string; approvalId?: string };
      const msg =
        err instanceof Error && err.message.trim().length > 0
          ? err.message
          : tx('Lệnh chạy thử công cụ thất bại.', 'Tool invocation failed.');

      const looksLikeApproval =
        errObj?.code === 'APPROVAL_REQUIRED' ||
        /approval/i.test(msg);

      setResponse({
        ok: false,
        status: looksLikeApproval ? 'awaiting_approval' : 'blocked',
        blocked: !looksLikeApproval,
        approvalRequired: looksLikeApproval,
        ...(typeof errObj?.approvalId === 'string' ? { approvalId: errObj.approvalId } : {}),
        durationMs: elapsed,
        error: msg,
      });
      setInvokeError(msg);
    } finally {
      setRunning(false);
    }
  };

  const formattedOutput = useMemo<string>(() => {
    if (!response) return '';
    const payload =
      response.result ??
      response.output ??
      response.content ??
      response;
    return JSON.stringify(payload, null, 2);
  }, [response]);

  const handleCopyOutput = () => {
    if (!formattedOutput) return;
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      navigator.clipboard.writeText(formattedOutput).then(
        () => {
          setCopiedOutput(true);
          if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
          copyTimerRef.current = setTimeout(() => setCopiedOutput(false), 2000);
          toast('success', tx('Đã sao chép kết quả đầu ra', 'Copied tool output JSON'));
        },
        () => {
          toast('error', tx('Không thể sao chép kết quả', 'Unable to copy tool output'));
        },
      );
    }
  };

  const responseBadge = useMemo(() => {
    if (!response) return null;
    const isApproval =
      response.approvalRequired === true ||
      Boolean(response.approvalId) ||
      response.status === 'awaiting_approval' ||
      response.status === 'pending';
    if (isApproval) {
      return {
        tone: 'warn' as const,
        label: tx('Chờ phê duyệt (Awaiting Approval)', 'Awaiting Approval'),
      };
    }
    const isBlockedOrFailed =
      response.blocked === true ||
      response.ok === false ||
      response.isError === true ||
      response.status === 'blocked' ||
      response.status === 'denied' ||
      response.status === 'error';
    if (isBlockedOrFailed) {
      return {
        tone: 'danger' as const,
        label: response.blocked
          ? tx('Bị chặn bởi chính sách (Blocked)', 'Blocked')
          : tx('Báo lỗi thực thi (Error)', 'Blocked / Error'),
      };
    }
    return {
      tone: 'ok' as const,
      label: 'OK',
    };
  }, [response, tx]);

  return (
    <Modal
      open={Boolean(tool)}
      onClose={onClose}
      size="xl"
      title={
        tool
          ? `${tx('Phòng Thử Nghiệm Công Cụ', 'Interactive Tool Playground')} · ${tool.name}`
          : tx('Phòng Thử Nghiệm Công Cụ', 'Interactive Tool Playground')
      }
    >
      {tool ? (
        <div className="grid gap-4">
          {/* Tool Metadata Strip */}
          <div className="grid gap-2 rounded-[6px] border border-border bg-well p-3.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <span className="inline-flex items-center gap-1 rounded-[3px] border border-border-strong bg-raised px-2 py-0.5 font-mono text-[11px] uppercase tracking-wider text-secondary">
                  <Wrench size={11} aria-hidden />
                  {tool.group}
                </span>
                <Code className="text-[13px] font-semibold">{tool.name}</Code>
                <RiskBadge risk={tool.risk} />
                <span
                  className={cx(
                    'rounded-[3px] border px-2 py-0.5 font-mono text-[11px]',
                    tool.mutates
                      ? 'border-warn-border bg-warn-surface text-warn'
                      : 'border-accent-border bg-accent-surface text-accent',
                  )}
                >
                  {tool.mutates
                    ? tx('Có ghi / thay đổi', 'Mutating')
                    : tx('Chỉ đọc an toàn', 'Read-only')}
                </span>
              </div>

              {/* Mode Switcher */}
              <div
                role="tablist"
                aria-label={tx('Chế độ nhập tham số công cụ', 'Tool argument input mode')}
                className="inline-flex rounded-[4px] border border-border bg-subtle p-0.5"
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={mode === 'form'}
                  disabled={schemaFields.length === 0}
                  onClick={() => setMode('form')}
                  className={cx(
                    'rounded-[3px] px-2.5 py-1 font-mono text-[11px] font-medium transition-colors cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed',
                    mode === 'form'
                      ? 'bg-accent-surface text-accent border border-accent-border'
                      : 'text-muted hover:text-fg border border-transparent',
                  )}
                >
                  {tx('Biểu mẫu Thông minh', 'Smart Form')} ({schemaFields.length})
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={mode === 'json'}
                  onClick={() => setMode('json')}
                  className={cx(
                    'rounded-[3px] px-2.5 py-1 font-mono text-[11px] font-medium transition-colors cursor-pointer',
                    mode === 'json'
                      ? 'bg-accent-surface text-accent border border-accent-border'
                      : 'text-muted hover:text-fg border border-transparent',
                  )}
                >
                  {tx('Trình sửa Raw JSON', 'Raw JSON Editor')}
                </button>
              </div>
            </div>

            {tool.description ? (
              <p className="m-0 text-xs text-secondary">{tool.description}</p>
            ) : null}
          </div>

          {/* High/Critical Governance Hint */}
          {tool.risk.toUpperCase() === 'HIGH' || tool.risk.toUpperCase() === 'CRITICAL' ? (
            <Banner tone="warn">
              {tx(
                'Công cụ này thuộc nhóm rủi ro CAO/NGHIÊM TRỌNG. Nếu chính sách yêu cầu xác nhận người dùng, hệ thống sẽ tạo mã chờ duyệt tại mục Phê duyệt (/approvals).',
                'This tool is classified HIGH/CRITICAL risk. When human governance is active, invoking it issues an approval ticket under /approvals.',
              )}
            </Banner>
          ) : null}

          {/* 1-Click Sample Presets */}
          {presets.length > 0 ? (
            <div className="flex flex-wrap items-center gap-2 rounded-[6px] border border-border-soft bg-subtle px-3 py-2">
              <span className="inline-flex items-center gap-1.5 font-mono text-[11px] font-semibold uppercase tracking-wider text-accent">
                <Sparkles size={12} aria-hidden />
                <span>{tx('Mẫu thử 1-Chạm:', '1-Click Presets:')}</span>
              </span>
              {presets.map((preset) => (
                <button
                  key={preset.id}
                  type="button"
                  onClick={() => applyArgsObject({ ...preset.args })}
                  className="inline-flex items-center gap-1 rounded-[4px] border border-border bg-raised px-2.5 py-1 text-xs text-fg hover:border-accent-border hover:text-accent transition-colors cursor-pointer"
                >
                  <span>{locale === 'vi' ? preset.labelVi : preset.labelEn}</span>
                  <ChevronRight size={12} className="text-muted" aria-hidden />
                </button>
              ))}
              <button
                type="button"
                onClick={() => applyArgsObject({})}
                className="ml-auto inline-flex items-center gap-1 rounded-[4px] border border-transparent px-2 py-1 font-mono text-[11px] text-muted hover:bg-raised hover:text-fg transition-colors cursor-pointer"
              >
                <RefreshCw size={11} aria-hidden />
                <span>{tx('Đặt lại {}', 'Reset {}')}</span>
              </button>
            </div>
          ) : null}

          {/* Mode 1: Smart Form Mode */}
          {mode === 'form' && schemaFields.length > 0 ? (
            <div className="grid grid-cols-1 gap-3 rounded-[6px] border border-border bg-well p-4 sm:grid-cols-2">
              {schemaFields.map((field) => {
                const currentVal = argsObject[field.name];
                const stringVal =
                  currentVal === undefined || currentVal === null ? '' : String(currentVal);
                const labelBadge = `${field.name}${field.required ? ' *' : ''} (${field.kind})`;

                return (
                  <div
                    key={field.name}
                    className={cx(
                      'grid gap-1 min-w-0',
                      field.kind === 'string' && field.description.length > 70 && 'sm:col-span-2',
                    )}
                  >
                    <Field label={labelBadge}>
                      {field.kind === 'enum' ? (
                        <Select
                          value={stringVal}
                          aria-label={field.name}
                          onChange={(e) => handleFieldChange(field, e.target.value)}
                        >
                          {!field.required ? (
                            <option value="">{tx('— Mặc định / Bỏ trống —', '— Default / Omit —')}</option>
                          ) : null}
                          {field.enumValues.map((opt) => (
                            <option key={opt} value={opt}>
                              {opt}
                            </option>
                          ))}
                        </Select>
                      ) : field.kind === 'boolean' ? (
                        <Select
                          value={stringVal}
                          aria-label={field.name}
                          onChange={(e) => handleFieldChange(field, e.target.value)}
                        >
                          {!field.required ? (
                            <option value="">{tx('— Mặc định —', '— Default —')}</option>
                          ) : null}
                          <option value="true">true</option>
                          <option value="false">false</option>
                        </Select>
                      ) : (
                        <Input
                          type={field.kind === 'number' || field.kind === 'integer' ? 'number' : 'text'}
                          {...(field.kind === 'number'
                            ? { step: 'any' }
                            : field.kind === 'integer'
                              ? { step: '1' }
                              : {})}
                          value={stringVal}
                          aria-label={field.name}
                          placeholder={
                            field.defaultValue !== undefined
                              ? `${tx('Mặc định:', 'Default:')} ${String(field.defaultValue)}`
                              : field.required
                                ? tx('Bắt buộc nhập...', 'Required...')
                                : tx('Tùy chọn...', 'Optional...')
                          }
                          onChange={(e) => handleFieldChange(field, e.target.value)}
                        />
                      )}
                    </Field>
                    <div className="flex flex-wrap items-center justify-between gap-1 text-[11px] text-muted">
                      {field.description ? (
                        <span className="truncate" title={field.description}>
                          {field.description}
                        </span>
                      ) : (
                        <span />
                      )}
                      {field.required ? (
                        <span className="font-mono text-[11px] text-accent">
                          {tx('bắt buộc', 'required')}
                        </span>
                      ) : field.defaultValue !== undefined ? (
                        <span className="font-mono text-[11px] text-secondary">
                          default={JSON.stringify(field.defaultValue)}
                        </span>
                      ) : null}
                    </div>
                  </div>
                );
              })}
            </div>
          ) : (
            /* Mode 2: Raw JSON Editor Mode */
            <div className="grid gap-2 rounded-[6px] border border-border bg-well p-3.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1.5 font-mono text-[11px] uppercase tracking-wider text-secondary">
                  <Terminal size={12} className="text-blue" aria-hidden />
                  <span>{tx('Đối số JSON (Đồng bộ 2 chiều)', 'JSON Arguments Payload (Bidirectional Sync)')}</span>
                </span>
                <span
                  className={cx(
                    'rounded-[3px] border px-2 py-0.5 font-mono text-[11px]',
                    jsonError
                      ? 'border-danger-border bg-danger-surface text-danger-soft'
                      : 'border-accent-border bg-accent-surface text-accent',
                  )}
                >
                  {jsonError ? tx('JSON LỖI', 'INVALID JSON') : tx('JSON HỢP LỆ', 'VALID JSON')}
                </span>
              </div>
              <Textarea
                rows={7}
                value={rawJson}
                onChange={(e) => handleRawJsonChange(e.target.value)}
                aria-label={tx('Trình sửa đối số JSON của công cụ', 'Tool JSON arguments editor')}
                placeholder="{}"
                className="font-mono text-xs"
              />
              {jsonError ? (
                <div className="rounded-[4px] border border-danger-border bg-danger-surface px-3 py-2 font-mono text-xs text-danger-soft">
                  {jsonError}
                </div>
              ) : null}
            </div>
          )}

          {/* Action Bar */}
          <div className="flex flex-wrap items-center justify-between gap-3 border-t border-border-soft pt-2">
            <span className="font-mono text-[11px] text-muted">
              POST /tools/invoke · {Object.keys(argsObject).length}{' '}
              {tx('tham số đã gán', 'argument key(s)')}
            </span>
            <div className="flex items-center gap-2">
              <Button variant="ghost" onClick={onClose}>
                {tx('Đóng', 'Close')}
              </Button>
              <Button
                variant="primary"
                busy={running}
                disabled={Boolean(jsonError) || running}
                onClick={() => void handleRunTool()}
              >
                <Zap size={14} aria-hidden />
                <span>{tx('Chạy thử công cụ', 'Run Tool')}</span>
              </Button>
            </div>
          </div>

          <ErrorNote message={invokeError} />

          {/* Structured Invocation Response Panel */}
          {response && responseBadge ? (
            <section
              aria-label={tx('Kết quả thực thi công cụ', 'Tool invocation result')}
              className="grid gap-3 rounded-[6px] border border-border-strong bg-subtle p-4"
            >
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border-soft pb-2.5">
                <div className="flex flex-wrap items-center gap-2">
                  <span
                    className={cx(
                      'inline-flex items-center gap-1.5 rounded-[4px] border px-2.5 py-0.5 font-mono text-[11px] font-semibold',
                      responseBadge.tone === 'ok' &&
                        'border-accent-border bg-accent-surface text-accent',
                      responseBadge.tone === 'warn' &&
                        'border-warn-border bg-warn-surface text-warn',
                      responseBadge.tone === 'danger' &&
                        'border-danger-border bg-danger-surface text-danger',
                    )}
                  >
                    {responseBadge.tone === 'ok' ? (
                      <ShieldCheck size={13} aria-hidden />
                    ) : (
                      <ShieldAlert size={13} aria-hidden />
                    )}
                    <span>{responseBadge.label}</span>
                  </span>

                  {typeof response.durationMs === 'number' ? (
                    <span className="inline-flex items-center gap-1 rounded-[4px] border border-border bg-well px-2 py-0.5 font-mono text-[11px] text-secondary tabular-nums">
                      <Clock size={11} aria-hidden />
                      {Math.round(response.durationMs)}ms
                    </span>
                  ) : null}
                </div>

                <Button size="sm" variant="subtle" onClick={handleCopyOutput}>
                  {copiedOutput ? <Check size={13} aria-hidden /> : <Copy size={13} aria-hidden />}
                  <span>
                    {copiedOutput
                      ? tx('Đã sao chép', 'Copied')
                      : tx('Sao chép kết quả', 'Copy Output')}
                  </span>
                </Button>
              </div>

              {/* Approval Required Direct Notice & Link to /approvals */}
              {response.approvalRequired || response.approvalId ? (
                <div className="flex flex-wrap items-center justify-between gap-3 rounded-[6px] border border-warn-border bg-warn-surface px-3.5 py-2.5 text-xs text-warn">
                  <div className="grid gap-1 min-w-0">
                    <div className="font-semibold">
                      {tx(
                        'Lệnh thực thi đang chờ phê duyệt của người vận hành!',
                        'Execution is paused awaiting operator approval!',
                      )}
                    </div>
                    <div className="text-secondary">
                      {response.approvalId ? (
                        <>
                          {tx('Mã yêu cầu:', 'Approval ID:')}{' '}
                          <Code className="text-warn">{response.approvalId}</Code> ·{' '}
                        </>
                      ) : null}
                      {tx(
                        'Mở trang Phê duyệt để cấp quyền rồi bấm Chạy lại ngay bên dưới.',
                        'Approve this request in Approvals, then click Run Tool again.',
                      )}
                    </div>
                  </div>
                  <div className="flex items-center gap-2">
                    <a
                      href="/approvals"
                      className="inline-flex items-center gap-1.5 rounded-[4px] border border-warn-border bg-well px-3 py-1.5 font-mono text-xs font-semibold text-warn hover:bg-raised transition-colors no-underline"
                    >
                      <span>{tx('Mở /approvals →', 'Open /approvals →')}</span>
                    </a>
                    <Button
                      size="sm"
                      variant="primary"
                      busy={running}
                      onClick={() => void handleRunTool()}
                    >
                      <RefreshCw size={12} aria-hidden />
                      <span>{tx('Chạy lại', 'Re-run')}</span>
                    </Button>
                  </div>
                </div>
              ) : null}

              {extractMediaItemsFromPayload(response).length > 0 ? (
                <MediaPreviewDeck items={extractMediaItemsFromPayload(response)} />
              ) : null}

              <pre className="m-0 max-h-[280px] overflow-auto rounded-[4px] border border-border bg-well p-3 font-mono text-xs text-fg">
                {formattedOutput}
              </pre>
            </section>
          ) : null}
        </div>
      ) : null}
    </Modal>
  );
}
