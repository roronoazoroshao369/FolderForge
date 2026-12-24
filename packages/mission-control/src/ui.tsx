import { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import type {
  InputHTMLAttributes,
  MouseEvent,
  ReactNode,
  SelectHTMLAttributes,
  TextareaHTMLAttributes,
} from 'react';
import { CheckCircle2, Info, Loader2, Search, X, XCircle } from 'lucide-react';
import { useI18n } from './i18n';

/* ---------- utilities ---------- */

export function cx(...parts: Array<string | false | null | undefined>): string {
  return parts.filter(Boolean).join(' ');
}

export function Code(props: { children: ReactNode; className?: string; title?: string }) {
  return (
    <code title={props.title} className={cx('font-mono text-xs text-blue break-words', props.className)}>
      {props.children}
    </code>
  );
}

/* ---------- buttons & forms ---------- */

export function Button(props: {
  variant?: 'primary' | 'danger' | 'ghost' | 'subtle';
  size?: 'sm' | 'md';
  busy?: boolean;
  disabled?: boolean;
  onClick?: (event: MouseEvent<HTMLButtonElement>) => void;
  children: ReactNode;
  title?: string;
  type?: 'button' | 'submit';
  className?: string;
}) {
  const variant = props.variant ?? 'subtle';
  const size = props.size ?? 'md';
  return (
    <button
      type={props.type ?? 'button'}
      title={props.title}
      disabled={props.disabled || props.busy}
      onClick={props.onClick}
      className={cx(
        'inline-flex items-center justify-center gap-1.5 rounded-[4px] border font-medium transition-colors duration-150 cursor-pointer',
        'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/35',
        'disabled:opacity-50 disabled:cursor-not-allowed',
        size === 'sm' ? 'px-2.5 py-1.5 text-xs' : 'px-3.5 py-2 text-[13px]',
        variant === 'primary' && 'border-accent-border bg-accent-surface text-accent hover:bg-accent-deep',
        variant === 'danger' && 'border-danger-border bg-danger-surface text-danger hover:border-danger',
        variant === 'ghost' && 'border-transparent text-muted hover:text-fg hover:bg-raised',
        variant === 'subtle' && 'border-border bg-raised text-fg hover:border-border-strong hover:bg-hover',
        props.className,
      )}
    >
      {props.busy ? <Loader2 size={14} className="animate-spin" aria-hidden /> : null}
      {props.children}
    </button>
  );
}

export function Input(props: InputHTMLAttributes<HTMLInputElement>) {
  return (
    <input
      {...props}
      className={cx(
        'w-full rounded-[4px] border border-border bg-well px-3 py-2 text-[13px] text-fg placeholder:text-muted transition-colors',
        'focus:border-accent-border focus-visible:outline-none focus-visible:border-accent focus-visible:ring-2 focus-visible:ring-accent/30',
        props.className,
      )}
    />
  );
}

export function Textarea(props: TextareaHTMLAttributes<HTMLTextAreaElement>) {
  return (
    <textarea
      {...props}
      className={cx(
        'w-full resize-y rounded-[4px] border border-border bg-well px-3 py-2 text-[13px] text-fg placeholder:text-muted transition-colors',
        'focus:border-accent-border focus-visible:outline-none focus-visible:border-accent focus-visible:ring-2 focus-visible:ring-accent/30',
        props.className,
      )}
    />
  );
}

export function Select(props: SelectHTMLAttributes<HTMLSelectElement>) {
  return (
    <select
      {...props}
      className={cx(
        'w-full min-w-0 rounded-[4px] border border-border bg-well px-2.5 py-2 text-[13px] text-fg transition-colors',
        'focus:border-accent-border focus-visible:outline-none focus-visible:border-accent focus-visible:ring-2 focus-visible:ring-accent/30',
        props.className,
      )}
    />
  );
}

export function Field(props: { label: string; children: ReactNode; className?: string }) {
  return (
    <label className={cx('grid gap-1.5 min-w-0', props.className)}>
      <span className="font-mono text-[11px] uppercase tracking-[0.06em] text-secondary">{props.label}</span>
      {props.children}
    </label>
  );
}

export function SearchInput(props: { value: string; onChange: (v: string) => void; placeholder?: string }) {
  return (
    <div className="relative">
      <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-muted" aria-hidden />
      <Input
        value={props.value}
        onChange={(e) => props.onChange(e.target.value)}
        placeholder={props.placeholder}
        aria-label={props.placeholder ?? 'Search'}
        className="pl-8"
      />
    </div>
  );
}

/* ---------- surfaces ---------- */

export function Card(props: {
  title?: string;
  hint?: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  return (
    <section
      className={cx(
        'rounded-[8px] border border-border/80 bg-panel shadow-card overflow-hidden',
        props.className,
      )}
    >
      {props.title ? (
        <header className="flex flex-wrap items-center justify-between gap-3 px-5 py-3 border-b border-border-soft bg-subtle/60">
          <h2 className="m-0 font-display text-xs font-semibold uppercase tracking-[0.09em] text-secondary">
            {props.title}
          </h2>
          <div className="flex flex-wrap items-center gap-2">
            {props.hint ? <span className="font-mono text-[11px] text-muted">{props.hint}</span> : null}
            {props.actions}
          </div>
        </header>
      ) : null}
      <div className="p-5">{props.children}</div>
    </section>
  );
}

export function Stat(props: {
  label: string;
  value: ReactNode;
  icon?: ReactNode;
  tone?: 'default' | 'good' | 'warn' | 'bad';
}) {
  const tone = props.tone ?? 'default';
  return (
    <div
      className={cx(
        'rounded-[8px] border border-border/80 border-l-2 bg-well/90 p-4 flex items-center gap-3.5 min-w-0',
        tone === 'good' && 'border-l-accent',
        tone === 'warn' && 'border-l-warn',
        tone === 'bad' && 'border-l-danger',
        tone === 'default' && 'border-l-border-strong',
      )}
    >
      {props.icon ? (
        <div
          className={cx(
            'grid place-items-center w-9 h-9 rounded-[4px] border shrink-0',
            tone === 'good' && 'border-accent-border bg-accent-surface text-accent',
            tone === 'warn' && 'border-warn-border bg-warn-surface text-warn',
            tone === 'bad' && 'border-danger-border bg-danger-surface text-danger',
            tone === 'default' && 'border-border bg-raised text-blue',
          )}
        >
          {props.icon}
        </div>
      ) : null}
      <div className="min-w-0">
        <div className="font-display text-2xl font-bold leading-tight tabular-nums text-fg">{props.value}</div>
        <div className="font-mono text-[11px] uppercase tracking-[0.05em] text-muted truncate">{props.label}</div>
      </div>
    </div>
  );
}

const STATE_STYLES: Record<string, { dot: string; pill: string; pulse?: boolean }> = {
  running: { dot: 'bg-accent', pill: 'border-accent-border bg-accent-surface text-accent', pulse: true },
  enabled: { dot: 'bg-accent', pill: 'border-accent-border bg-accent-surface text-accent' },
  current: { dot: 'bg-accent', pill: 'border-accent-border bg-accent-surface text-accent' },
  healthy: { dot: 'bg-accent', pill: 'border-accent-border bg-accent-surface text-accent' },
  approved: { dot: 'bg-accent', pill: 'border-accent-border bg-accent-surface text-accent' },
  failed: { dot: 'bg-danger', pill: 'border-danger-border bg-danger-surface text-danger' },
  denied: { dot: 'bg-danger', pill: 'border-danger-border bg-danger-surface text-danger' },
  starting: { dot: 'bg-warn', pill: 'border-warn-border bg-warn-surface text-warn', pulse: true },
  stopping: { dot: 'bg-warn', pill: 'border-warn-border bg-warn-surface text-warn', pulse: true },
  pending: { dot: 'bg-warn', pill: 'border-warn-border bg-warn-surface text-warn', pulse: true },
  'last known current': { dot: 'bg-warn', pill: 'border-warn-border bg-warn-surface text-warn' },
  stopped: { dot: 'bg-muted', pill: 'border-border bg-raised text-muted' },
  disabled: { dot: 'bg-muted', pill: 'border-border bg-raised text-muted' },
  registered: { dot: 'bg-muted', pill: 'border-border bg-raised text-muted' },
  'last known registered': { dot: 'bg-muted', pill: 'border-border bg-raised text-muted' },
};

const STATE_VI_LABELS: Record<string, string> = {
  running: 'đang chạy',
  stopped: 'đã dừng',
  starting: 'đang bật',
  stopping: 'đang dừng',
  failed: 'lỗi',
  enabled: 'đã bật',
  disabled: 'đã tắt',
  pending: 'chờ duyệt',
  healthy: 'ổn định',
  current: 'hiện tại',
  registered: 'đã đăng ký',
  'last known current': 'ghi nhận cuối: hiện tại',
  'last known registered': 'ghi nhận cuối: đã đăng ký',
  approved: 'đã duyệt',
  denied: 'đã từ chối',
  available: 'sẵn sàng',
  ready: 'sẵn sàng',
  degraded: 'suy giảm',
  missing: 'chưa cài',
  unknown: 'không rõ',
};

export function StatePill(props: { value: string }) {
  const { locale } = useI18n();
  const v = props.value || 'unknown';
  const style = STATE_STYLES[v] ?? { dot: 'bg-blue', pill: 'border-info-border bg-info-surface text-blue' };
  const label = locale === 'vi' ? (STATE_VI_LABELS[v] ?? v) : v;
  return (
    <span className={cx('inline-flex items-center gap-1.5 rounded-[3px] border px-2 py-0.5 font-mono text-[11px]', style.pill)}>
      <span className={cx('w-1.5 h-1.5 rounded-[2px]', style.dot, style.pulse && 'animate-pulse-dot')} aria-hidden />
      {label}
    </span>
  );
}

export function RiskBadge(props: { risk: string }) {
  const r = props.risk.toUpperCase();
  return (
    <span
      className={cx(
        'inline-flex rounded-[3px] border px-1.5 py-0.5 font-mono text-[11px] tracking-wider',
        r === 'LOW' && 'border-border bg-raised text-muted',
        r === 'MEDIUM' && 'border-warn-border bg-warn-surface text-warn',
        r === 'HIGH' && 'border-danger-border bg-danger-surface text-danger',
        r === 'CRITICAL' && 'border-danger bg-danger-surface text-danger font-semibold',
      )}
    >
      {r}
    </span>
  );
}

/* ---------- data display ---------- */

export function DataTable(props: { head: string[]; rows: ReactNode[][]; empty: ReactNode }) {
  if (props.rows.length === 0) return <>{props.empty}</>;
  return (
    <div className="overflow-x-auto rounded-[6px] border border-border/80">
      <table className="w-full border-collapse text-[13px] [&>tbody>tr:last-child>td]:border-b-0">
        <thead>
          <tr>
            {props.head.map((h) => (
              <th
                key={h}
                className="text-left px-3.5 py-2.5 font-mono text-[11px] uppercase tracking-[0.08em] text-secondary font-semibold border-b border-border bg-subtle/70"
              >
                {h}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {props.rows.map((cells, i) => (
            <tr key={i} className="hover:bg-raised/70 transition-colors">
              {cells.map((cell, j) => (
                <td key={j} className="px-3.5 py-2.5 border-b border-border-soft align-middle">
                  {cell}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function EmptyState(props: { icon?: ReactNode; title: string; hint?: string }) {
  return (
    <div className="flex flex-col items-center justify-center gap-2 py-10 px-4 text-center rounded-[6px] border border-dashed border-border bg-well/70">
      {props.icon ? <div className="text-muted mb-1">{props.icon}</div> : null}
      <div className="font-display text-sm font-medium text-fg">{props.title}</div>
      {props.hint ? <div className="text-xs text-muted max-w-sm leading-relaxed">{props.hint}</div> : null}
    </div>
  );
}

export function SkeletonRows(props: { rows?: number }) {
  return (
    <div className="grid gap-2" aria-hidden>
      {Array.from({ length: props.rows ?? 3 }).map((_, i) => (
        <div key={i} className="h-9 rounded-[4px] bg-raised animate-pulse" />
      ))}
    </div>
  );
}

export function ErrorNote(props: { message: string | null }) {
  if (!props.message) return null;
  return (
    <div
      role="alert"
      className="mt-3 rounded-[6px] border border-l-2 border-danger-border border-l-danger bg-danger-surface px-3.5 py-2.5 text-[13px] text-danger-soft animate-fade-in"
    >
      {props.message}
    </div>
  );
}

export function Banner(props: { tone: 'warn' | 'info' | 'danger'; children: ReactNode }) {
  return (
    <div
      className={cx(
        'rounded-[6px] border border-l-2 px-3.5 py-2.5 text-[13px]',
        props.tone === 'warn' && 'border-warn-border border-l-warn text-warn bg-warn-surface',
        props.tone === 'info' && 'border-info-border border-l-blue text-blue bg-info-surface',
        props.tone === 'danger' && 'border-danger-border border-l-danger text-danger-soft bg-danger-surface',
      )}
    >
      {props.children}
    </div>
  );
}

/* ---------- modal ---------- */

export function Modal(props: {
  open: boolean;
  title: string;
  size?: 'md' | 'lg' | 'xl';
  onClose: () => void;
  children: ReactNode;
}) {
  useEffect(() => {
    if (!props.open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') props.onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [props.open, props.onClose]);
  if (!props.open) return null;
  const sizeClass =
    props.size === 'xl'
      ? 'max-w-[820px]'
      : props.size === 'lg'
        ? 'max-w-[680px]'
        : 'max-w-[540px]';
  return (
    <div className="fixed inset-0 z-40 flex items-center justify-center p-2.5 sm:p-5">
      <div className="absolute inset-0 bg-scrim animate-fade-in" onClick={props.onClose} />
      <div
        role="dialog"
        aria-modal="true"
        aria-label={props.title}
        className={cx(
          'relative z-10 flex max-h-[calc(100dvh-1.25rem)] w-full min-h-0 flex-col overflow-hidden rounded-[10px] border border-border-strong border-t-2 border-t-accent bg-panel shadow-pop animate-slide-up sm:max-h-[calc(100dvh-2.5rem)]',
          sizeClass,
        )}
      >
        <div className="flex shrink-0 items-center justify-between gap-4 border-b border-border-soft bg-subtle/60 px-5 py-3.5">
          <h2 className="m-0 truncate font-display text-[15px] font-semibold tracking-tight text-fg">
            {props.title}
          </h2>
          <button
            type="button"
            onClick={props.onClose}
            aria-label="Close dialog"
            className="shrink-0 rounded-[4px] p-1.5 text-muted transition-colors hover:bg-raised hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/35 cursor-pointer"
          >
            <X size={16} />
          </button>
        </div>
        <div
          data-modal-scroll-content
          className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-5 py-4 sm:px-6 sm:py-5"
        >
          {props.children}
        </div>
      </div>
    </div>
  );
}

/* ---------- toasts (anti-overlap engine: bottom-right, deduplicating, max 2) ---------- */

export type ToastKind = 'success' | 'error' | 'info';
interface ToastItem {
  id: number;
  kind: ToastKind;
  message: string;
}

const ToastContext = createContext<(kind: ToastKind, message: string) => void>(() => undefined);

export function useToast(): (kind: ToastKind, message: string) => void {
  return useContext(ToastContext);
}

export function ToastProvider(props: { children: ReactNode }) {
  const [items, setItems] = useState<ToastItem[]>([]);
  const itemsRef = useRef<ToastItem[]>([]);
  const nextId = useRef(1);
  const timers = useRef<Map<number, ReturnType<typeof setTimeout>>>(new Map());

  const dismiss = useCallback((id: number) => {
    const existing = timers.current.get(id);
    if (existing !== undefined) {
      clearTimeout(existing);
      timers.current.delete(id);
    }
    const next = itemsRef.current.filter((t) => t.id !== id);
    itemsRef.current = next;
    setItems(next);
  }, []);

  const scheduleDismiss = useCallback(
    (id: number) => {
      const existing = timers.current.get(id);
      if (existing !== undefined) {
        clearTimeout(existing);
      }
      const handle = setTimeout(() => {
        dismiss(id);
      }, 3800);
      timers.current.set(id, handle);
    },
    [dismiss],
  );

  useEffect(() => {
    const activeTimers = timers.current;
    return () => {
      for (const handle of activeTimers.values()) {
        clearTimeout(handle);
      }
      activeTimers.clear();
    };
  }, []);

  const push = useCallback(
    (kind: ToastKind, message: string) => {
      const current = itemsRef.current;
      const last = current[current.length - 1];
      if (last && last.kind === kind && last.message === message) {
        scheduleDismiss(last.id);
        return;
      }
      const dupIdx = current.findIndex((t) => t.kind === kind && t.message === message);
      if (dupIdx !== -1) {
        const matched = current[dupIdx]!;
        const reordered = [...current.slice(0, dupIdx), ...current.slice(dupIdx + 1), matched].slice(-2);
        itemsRef.current = reordered;
        setItems(reordered);
        scheduleDismiss(matched.id);
        return;
      }
      const id = nextId.current++;
      const appended = [...current, { id, kind, message }];
      if (appended.length > 2) {
        for (const evicted of appended.slice(0, appended.length - 2)) {
          const handle = timers.current.get(evicted.id);
          if (handle !== undefined) {
            clearTimeout(handle);
            timers.current.delete(evicted.id);
          }
        }
      }
      const nextList = appended.slice(-2);
      itemsRef.current = nextList;
      setItems(nextList);
      scheduleDismiss(id);
    },
    [scheduleDismiss],
  );

  return (
    <ToastContext.Provider value={push}>
      {props.children}
      <div
        className="fixed bottom-3 inset-x-3 sm:inset-x-auto sm:bottom-5 sm:right-5 z-50 flex flex-col gap-2 sm:w-88 sm:max-w-[calc(100vw-2.5rem)] pointer-events-none"
        aria-live="polite"
      >
        {items.map((t) => (
          <div
            key={t.id}
            className={cx(
              'pointer-events-auto flex items-start gap-2.5 rounded-[8px] border border-l-2 px-3.5 py-2.5 shadow-pop animate-slide-up text-[13px] bg-panel/95 backdrop-blur-sm',
              t.kind === 'success'
                ? 'border-accent-border border-l-accent text-accent'
                : t.kind === 'info'
                  ? 'border-info-border border-l-blue text-blue'
                  : 'border-danger-border border-l-danger text-danger-soft',
            )}
          >
            {t.kind === 'success' ? (
              <CheckCircle2 size={15} className="mt-0.5 shrink-0" aria-hidden />
            ) : t.kind === 'info' ? (
              <Info size={15} className="mt-0.5 shrink-0" aria-hidden />
            ) : (
              <XCircle size={15} className="mt-0.5 shrink-0" aria-hidden />
            )}
            <span className="min-w-0 flex-1 break-words">{t.message}</span>
            <button
              type="button"
              onClick={() => dismiss(t.id)}
              aria-label="Dismiss notification"
              className="shrink-0 rounded-[4px] p-1 text-muted hover:bg-raised hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/35 transition-colors cursor-pointer"
            >
              <X size={14} />
            </button>
          </div>
        ))}
      </div>
    </ToastContext.Provider>
  );
}

/* ---------- page scaffolding ---------- */

export function PageHeader(props: { title: string; subtitle?: string; actions?: ReactNode }) {
  return (
    <div className="flex flex-wrap items-end justify-between gap-3 pb-3.5 border-b border-border-soft">
      <div className="min-w-0">
        <h1 className="m-0 font-display text-2xl font-bold tracking-tight text-fg">{props.title}</h1>
        {props.subtitle ? <p className="m-0 mt-1 text-[13px] text-secondary leading-relaxed">{props.subtitle}</p> : null}
      </div>
      {props.actions ? <div className="flex flex-wrap items-center gap-2">{props.actions}</div> : null}
    </div>
  );
}
