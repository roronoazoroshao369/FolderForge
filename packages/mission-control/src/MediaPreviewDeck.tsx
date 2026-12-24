import { useEffect, useMemo, useState } from 'react';
import {
  Film,
  Image as ImageIcon,
  Pause,
  Play,
  SkipBack,
  SkipForward,
  Volume2,
  ZoomIn,
} from 'lucide-react';
import { useI18n } from './i18n';
import { Button, Code, cx } from './ui';

export interface ExtractedMediaItem {
  id: string;
  kind: 'image' | 'flipbook' | 'audio';
  label: string;
  mimeType: string;
  base64Data: string;
  width?: number | undefined;
  height?: number | undefined;
  columns?: number | undefined;
  frameCount?: number | undefined;
  fps?: number | undefined;
}

function isPlainRecord(val: unknown): val is Record<string, unknown> {
  return typeof val === 'object' && val !== null && !Array.isArray(val);
}

/**
 * Extracts inline base64 PNG/JPEG/WebP images, Sprite/VFX Flipbooks, and WAV audio
 * blocks from `/tools/invoke` or `/pipelines/run` responses.
 */
export function extractMediaItemsFromPayload(payload: unknown): ExtractedMediaItem[] {
  if (!isPlainRecord(payload)) return [];
  const items: ExtractedMediaItem[] = [];
  const seenBase64Prefix = new Set<string>();

  const resultObj = isPlainRecord(payload.result) ? payload.result : payload;
  const inferredColumns =
    typeof resultObj.columns === 'number' && resultObj.columns >= 1 ? Math.round(resultObj.columns) : undefined;
  const inferredFrames =
    typeof resultObj.frameCount === 'number' && resultObj.frameCount >= 1
      ? Math.round(resultObj.frameCount)
      : undefined;
  const inferredFps =
    typeof resultObj.fps === 'number' && resultObj.fps >= 1 ? Math.round(resultObj.fps) : undefined;
  const inferredWidth =
    typeof resultObj.sheetWidth === 'number'
      ? resultObj.sheetWidth
      : typeof resultObj.width === 'number'
        ? resultObj.width
        : undefined;
  const inferredHeight =
    typeof resultObj.sheetHeight === 'number'
      ? resultObj.sheetHeight
      : typeof resultObj.height === 'number'
        ? resultObj.height
        : undefined;

  const pushUnique = (item: ExtractedMediaItem) => {
    const key = `${item.mimeType}:${item.base64Data.slice(0, 96)}:${item.base64Data.length}`;
    if (seenBase64Prefix.has(key)) return;
    seenBase64Prefix.add(key);
    items.push(item);
  };

  // 1. Explicit `previews` array from Studio Pipeline Runs
  if (Array.isArray(payload.previews)) {
    payload.previews.forEach((raw, idx) => {
      if (!isPlainRecord(raw) || typeof raw.base64Data !== 'string' || !raw.base64Data) return;
      const kind = raw.kind === 'flipbook' ? 'flipbook' : 'image';
      pushUnique({
        id: `preview-${idx}`,
        kind,
        label: typeof raw.label === 'string' ? raw.label : `Preview ${idx + 1}`,
        mimeType: typeof raw.mimeType === 'string' ? raw.mimeType : 'image/png',
        base64Data: raw.base64Data,
        ...(typeof raw.width === 'number' ? { width: raw.width } : {}),
        ...(typeof raw.height === 'number' ? { height: raw.height } : {}),
        ...(typeof raw.columns === 'number' ? { columns: raw.columns } : {}),
        ...(typeof raw.frameCount === 'number' ? { frameCount: raw.frameCount } : {}),
        ...(typeof raw.fps === 'number' ? { fps: raw.fps } : {}),
      });
    });
  }

  // 2. MCP `content` blocks (`{ type: 'image' | 'audio', data, mimeType }`)
  const contentBlocks = Array.isArray(payload.content)
    ? payload.content
    : Array.isArray(resultObj.content)
      ? resultObj.content
      : [];

  contentBlocks.forEach((block, idx) => {
    if (!isPlainRecord(block) || typeof block.data !== 'string' || block.data.length < 16) return;
    const mime = typeof block.mimeType === 'string' ? block.mimeType : '';
    if (block.type === 'audio' || block.kind === 'audio' || mime.startsWith('audio/')) {
      pushUnique({
        id: `audio-${idx}`,
        kind: 'audio',
        label: `WAV / Audio Output #${idx + 1}`,
        mimeType: mime || 'audio/wav',
        base64Data: block.data,
      });
    } else if (block.type === 'image' || block.kind === 'image' || mime.startsWith('image/')) {
      const isFlip = Boolean(inferredFrames && inferredFrames > 1 && inferredColumns && inferredColumns >= 1);
      pushUnique({
        id: `img-${idx}`,
        kind: isFlip ? 'flipbook' : 'image',
        label: isFlip ? 'Spritesheet / VFX Flipbook' : `Rendered Asset #${idx + 1}`,
        mimeType: mime || 'image/png',
        base64Data: block.data,
        ...(inferredWidth !== undefined ? { width: inferredWidth } : {}),
        ...(inferredHeight !== undefined ? { height: inferredHeight } : {}),
        ...(inferredColumns !== undefined ? { columns: inferredColumns } : {}),
        ...(inferredFrames !== undefined ? { frameCount: inferredFrames } : {}),
        ...(inferredFps !== undefined ? { fps: inferredFps } : {}),
      });
    }
  });

  // 3. Direct base64 fields inside `result` (`previewBase64Png`, `audioBase64Wav`, etc.)
  const directImageKeys = ['previewBase64Png', 'imageBase64', 'pngBase64', 'atlasBase64'];
  for (const key of directImageKeys) {
    const val = resultObj[key];
    if (typeof val === 'string' && val.length > 24) {
      const isFlip = Boolean(inferredFrames && inferredFrames > 1 && inferredColumns && inferredColumns >= 1);
      pushUnique({
        id: `direct-${key}`,
        kind: isFlip ? 'flipbook' : 'image',
        label: isFlip ? 'Spritesheet Flipbook' : key,
        mimeType: 'image/png',
        base64Data: val,
        ...(inferredWidth !== undefined ? { width: inferredWidth } : {}),
        ...(inferredHeight !== undefined ? { height: inferredHeight } : {}),
        ...(inferredColumns !== undefined ? { columns: inferredColumns } : {}),
        ...(inferredFrames !== undefined ? { frameCount: inferredFrames } : {}),
        ...(inferredFps !== undefined ? { fps: inferredFps } : {}),
      });
    }
  }

  const directAudioKeys = ['audioBase64', 'wavBase64', 'audioData'];
  for (const key of directAudioKeys) {
    const val = resultObj[key];
    if (typeof val === 'string' && val.length > 24) {
      pushUnique({
        id: `direct-audio-${key}`,
        kind: 'audio',
        label: 'Synthesized Audio (WAV)',
        mimeType: 'audio/wav',
        base64Data: val,
      });
    }
  }

  return items;
}

export function MediaPreviewDeck({ items }: { items: readonly ExtractedMediaItem[] }) {
  const { tx } = useI18n();
  const [activeIndex, setActiveIndex] = useState(0);
  const [zoom, setZoom] = useState<1 | 2 | 4>(2);
  const [pixelated, setPixelated] = useState(true);
  const [flipbookMode, setFlipbookMode] = useState(false);
  const [playing, setPlaying] = useState(true);
  const [fps, setFps] = useState(24);
  const [columns, setColumns] = useState(4);
  const [frameCount, setFrameCount] = useState(16);
  const [currentFrame, setCurrentFrame] = useState(0);

  const safeIndex = activeIndex < items.length ? activeIndex : 0;
  const current = items[safeIndex];

  useEffect(() => {
    setActiveIndex(0);
  }, [items.length]);

  useEffect(() => {
    if (!current) return;
    if (current.kind === 'flipbook') {
      setFlipbookMode(true);
      setColumns(Math.max(1, current.columns ?? 4));
      setFrameCount(Math.max(2, current.frameCount ?? 16));
      setFps(Math.min(60, Math.max(4, current.fps ?? 24)));
      setCurrentFrame(0);
      setPlaying(true);
    } else {
      setFlipbookMode(false);
    }
  }, [current]);

  useEffect(() => {
    if (!flipbookMode || !playing || !current || current.kind === 'audio') return;
    const total = Math.max(1, frameCount);
    const intervalMs = Math.max(16, Math.round(1000 / Math.max(1, fps)));
    const timer = setInterval(() => {
      setCurrentFrame((prev) => (prev + 1) % total);
    }, intervalMs);
    return () => clearInterval(timer);
  }, [flipbookMode, playing, fps, frameCount, current]);

  const rows = useMemo(() => {
    const cols = Math.max(1, columns);
    return Math.max(1, Math.ceil(Math.max(1, frameCount) / cols));
  }, [columns, frameCount]);

  if (!current || items.length === 0) return null;

  const dataUri = `data:${current.mimeType};base64,${current.base64Data}`;
  const colIdx = currentFrame % Math.max(1, columns);
  const rowIdx = Math.floor(currentFrame / Math.max(1, columns));
  const bgPosX = columns > 1 ? `${(colIdx / (columns - 1)) * 100}%` : '0%';
  const bgPosY = rows > 1 ? `${(rowIdx / (rows - 1)) * 100}%` : '0%';
  const previewBoxPx = 96 * zoom;

  return (
    <div className="grid gap-3 rounded-[6px] border border-accent-border/80 bg-panel p-3.5">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border-soft pb-2.5">
        <div className="flex flex-wrap items-center gap-2 min-w-0">
          <span className="inline-flex items-center gap-1.5 rounded-[4px] border border-accent-border bg-accent-surface px-2 py-0.5 font-mono text-[11px] font-semibold text-accent">
            {current.kind === 'audio' ? (
              <Volume2 size={12} aria-hidden />
            ) : flipbookMode ? (
              <Film size={12} aria-hidden />
            ) : (
              <ImageIcon size={12} aria-hidden />
            )}
            <span>
              {current.kind === 'audio'
                ? tx('Trình nghe thử Âm thanh', 'Inline Audio Player')
                : flipbookMode
                  ? tx('Hoạt ảnh Flipbook trực tiếp', 'Live Sprite Flipbook')
                  : tx('Xem trước Đồ họa / Kênh Alpha', 'Visual Asset Inspector')}
            </span>
          </span>
          <Code className="text-[11px]">{current.label}</Code>
          {current.width && current.height ? (
            <span className="font-mono text-[11px] text-muted tabular-nums">
              {current.width}×{current.height}px
            </span>
          ) : null}
        </div>

        {current.kind !== 'audio' ? (
          <div className="flex flex-wrap items-center gap-1.5">
            <Button
              size="sm"
              variant={pixelated ? 'primary' : 'subtle'}
              onClick={() => setPixelated((v) => !v)}
            >
              <span>{pixelated ? 'Pixel Crisp' : 'Smooth'}</span>
            </Button>
            <Button
              size="sm"
              variant="subtle"
              onClick={() => setZoom((z) => (z === 1 ? 2 : z === 2 ? 4 : 1))}
            >
              <ZoomIn size={12} aria-hidden />
              <span>{zoom}x</span>
            </Button>
            <Button
              size="sm"
              variant={flipbookMode ? 'primary' : 'subtle'}
              onClick={() => setFlipbookMode((v) => !v)}
            >
              <Film size={12} aria-hidden />
              <span>{tx('Chạy Flipbook', 'Flipbook Mode')}</span>
            </Button>
          </div>
        ) : null}
      </div>

      {items.length > 1 ? (
        <div className="flex flex-wrap items-center gap-1.5">
          {items.map((item, idx) => (
            <button
              key={item.id}
              type="button"
              onClick={() => setActiveIndex(idx)}
              className={cx(
                'rounded-[4px] border px-2.5 py-1 font-mono text-[11px] cursor-pointer transition-colors',
                idx === safeIndex
                  ? 'border-accent-border bg-accent-surface text-accent font-semibold'
                  : 'border-border bg-well text-secondary hover:text-fg',
              )}
            >
              {item.label}
            </button>
          ))}
        </div>
      ) : null}

      {current.kind === 'audio' ? (
        <div className="rounded-[6px] border border-border bg-well p-3">
          <audio controls src={dataUri} className="w-full" />
        </div>
      ) : flipbookMode ? (
        <div className="grid gap-3 md:grid-cols-[auto_minmax(0,1fr)] items-center">
          <div className="mc-checkerboard grid place-items-center rounded-[6px] border border-border p-4">
            <div
              role="img"
              aria-label={current.label}
              style={{
                width: `${previewBoxPx}px`,
                height: `${previewBoxPx}px`,
                backgroundImage: `url(${dataUri})`,
                backgroundSize: `${Math.max(1, columns) * 100}% ${rows * 100}%`,
                backgroundPosition: `${bgPosX} ${bgPosY}`,
                backgroundRepeat: 'no-repeat',
                imageRendering: pixelated ? 'pixelated' : 'auto',
              }}
            />
          </div>

          <div className="grid gap-2.5 rounded-[6px] border border-border/80 bg-well p-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-1.5">
                <Button
                  size="sm"
                  variant="subtle"
                  onClick={() => {
                    setPlaying(false);
                    setCurrentFrame((f) => (f - 1 + Math.max(1, frameCount)) % Math.max(1, frameCount));
                  }}
                >
                  <SkipBack size={12} aria-hidden />
                </Button>
                <Button
                  size="sm"
                  variant="primary"
                  onClick={() => setPlaying((p) => !p)}
                >
                  {playing ? <Pause size={12} aria-hidden /> : <Play size={12} aria-hidden />}
                  <span>{playing ? tx('Tạm dừng', 'Pause') : tx('Phát', 'Play')}</span>
                </Button>
                <Button
                  size="sm"
                  variant="subtle"
                  onClick={() => {
                    setPlaying(false);
                    setCurrentFrame((f) => (f + 1) % Math.max(1, frameCount));
                  }}
                >
                  <SkipForward size={12} aria-hidden />
                </Button>
              </div>
              <span className="rounded-[4px] border border-border bg-panel px-2 py-0.5 font-mono text-xs text-accent tabular-nums">
                Frame {currentFrame + 1} / {Math.max(1, frameCount)} · {fps} FPS
              </span>
            </div>

            <div className="grid grid-cols-3 gap-2 font-mono text-[11px]">
              <label className="grid gap-1 text-secondary">
                <span>FPS</span>
                <select
                  value={fps}
                  onChange={(e) => setFps(Number(e.target.value) || 24)}
                  className="rounded-[4px] border border-border bg-panel px-2 py-1 text-fg"
                >
                  {[6, 10, 12, 16, 24, 30, 60].map((val) => (
                    <option key={val} value={val}>
                      {val} FPS
                    </option>
                  ))}
                </select>
              </label>
              <label className="grid gap-1 text-secondary">
                <span>{tx('Số cột lưới', 'Grid Cols')}</span>
                <input
                  type="number"
                  min={1}
                  max={32}
                  value={columns}
                  onChange={(e) => setColumns(Math.max(1, Math.min(32, Number(e.target.value) || 1)))}
                  className="rounded-[4px] border border-border bg-panel px-2 py-1 text-fg tabular-nums"
                />
              </label>
              <label className="grid gap-1 text-secondary">
                <span>{tx('Tổng Frame', 'Frames')}</span>
                <input
                  type="number"
                  min={1}
                  max={128}
                  value={frameCount}
                  onChange={(e) => setFrameCount(Math.max(1, Math.min(128, Number(e.target.value) || 1)))}
                  className="rounded-[4px] border border-border bg-panel px-2 py-1 text-fg tabular-nums"
                />
              </label>
            </div>
          </div>
        </div>
      ) : (
        <div className="mc-checkerboard flex items-center justify-center overflow-auto rounded-[6px] border border-border p-4 max-h-[320px]">
          <img
            src={dataUri}
            alt={current.label}
            style={{
              transform: `scale(${zoom === 4 ? 2 : 1})`,
              transformOrigin: 'center center',
              maxHeight: zoom === 1 ? '180px' : '280px',
              imageRendering: pixelated ? 'pixelated' : 'auto',
            }}
            className="object-contain"
          />
        </div>
      )}
    </div>
  );
}
