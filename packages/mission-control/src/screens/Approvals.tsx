import { useState } from 'react';
import { Check, Copy, ListChecks, Smartphone } from 'lucide-react';
import { useAction, useApi } from '../hooks';
import { useI18n } from '../i18n';
import { Button, Card, Code, DataTable, EmptyState, ErrorNote, PageHeader, RiskBadge, SkeletonRows, StatePill, useToast } from '../ui';
import type { ApprovalRecord } from '../types';

function formatArgsPreview(args?: Record<string, unknown>): string | null {
  if (!args || typeof args !== 'object') return null;
  const keys = Object.keys(args);
  if (keys.length === 0) return null;
  try {
    const raw = JSON.stringify(args);
    return raw.length > 140 ? `${raw.slice(0, 137)}...` : raw;
  } catch {
    return null;
  }
}

function formatRemainingTtl(expiresAt?: number): string | null {
  if (typeof expiresAt !== 'number' || !Number.isFinite(expiresAt)) return null;
  const diffMs = expiresAt - Date.now();
  if (diffMs <= 0) return '0m';
  const mins = Math.ceil(diffMs / 60_000);
  return mins >= 60 ? `${Math.floor(mins / 60)}h${mins % 60}m` : `${mins}m`;
}

export function ApprovalsScreen() {
  const { tx } = useI18n();
  const toast = useToast();
  const approvals = useApi<{ pending?: ApprovalRecord[]; approvals?: ApprovalRecord[] }>('/approvals');
  const action = useAction();
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);

  const reported = approvals.data?.pending ?? approvals.data?.approvals;
  const list = Array.isArray(reported) ? reported : null;
  const stale = approvals.error !== null && list !== null;

  const decide = async (id: string, decision: 'approve' | 'deny', scope: 'once' | 'session' = 'once') => {
    const ok = await action.run(
      `/approvals/${encodeURIComponent(id)}/${decision}`,
      decision === 'approve' ? { scope } : undefined,
    );
    if (ok) {
      approvals.reload();
      toast(
        'success',
        decision === 'approve'
          ? scope === 'session'
            ? tx('Đã cho phép công cụ trong toàn bộ phiên này', 'Session allowance granted')
            : tx('Đã chấp thuận yêu cầu (1 lần)', 'Request granted once')
          : tx('Đã từ chối yêu cầu', 'Request denied'),
      );
    }
  };

  const copyQuickLink = (item: ApprovalRecord) => {
    if (typeof window === 'undefined' || !item.quickDecisionPath) return;
    const fullUrl = `${window.location.origin}${item.quickDecisionPath}`;
    if (navigator.clipboard?.writeText) {
      navigator.clipboard.writeText(fullUrl).then(
        () => {
          setCopiedId(item.id);
          setTimeout(() => setCopiedId((prev) => (prev === item.id ? null : prev)), 2000);
          toast('success', tx('Đã sao chép link duyệt nhanh di động (HMAC 1 lần)', 'Copied one-time mobile decision link'));
        },
        () => {
          toast('error', tx('Không thể sao chép liên kết', 'Unable to copy link'));
        },
      );
    }
  };

  const expandedRecord = list?.find((item) => item.id === expandedId) ?? null;

  return (
    <div className="grid gap-6">
      <PageHeader
        title={tx('Phê duyệt', 'Approvals')}
        subtitle={tx(
          'Các công cụ mức HIGH/CRITICAL sẽ chờ tại đây kèm tham số chi tiết trước khi con người quyết định.',
          'HIGH/CRITICAL tools wait here with redacted arguments when the policy requires a human decision.',
        )}
      />
      <Card
        title={tx('Yêu cầu phê duyệt', 'Approval requests')}
        hint={
          list?.length
            ? tx(
                `${stale ? 'Ghi nhận cuối: ' : ''}${list.length} hiển thị`,
                `${stale ? 'Last known: ' : ''}${list.length} shown`,
              )
            : undefined
        }
      >
        {stale && list.length > 0 ? (
          <p role="status" className="mt-0 text-sm text-muted">
            {tx(
              'Làm mới thất bại. Trạng thái yêu cầu có thể đã thay đổi.',
              'Refresh failed. Request statuses may have changed.',
            )}
          </p>
        ) : null}
        {approvals.loading ? (
          <SkeletonRows rows={2} />
        ) : list === null ? (
          <EmptyState
            icon={<ListChecks size={22} />}
            title={tx('Không thể tải danh sách phê duyệt', 'Approval list unavailable')}
          />
        ) : (
          <div className="grid gap-3">
            <DataTable
              head={[
                tx('Yêu cầu', 'Request'),
                tx('Công cụ & Tham số', 'Tool & Context'),
                tx('Rủi ro', 'Risk'),
                tx('Trạng thái', 'Status'),
                tx('Quyết định', 'Decision'),
              ]}
              rows={list.map((a) => {
                const effectiveState = a.status ?? a.state ?? 'pending';
                const argsPreview = formatArgsPreview(a.args);
                const ttlLabel = typeof window !== 'undefined' ? formatRemainingTtl(a.expiresAt) : null;
                const hasDetails = Boolean(argsPreview || a.reason || a.requesterId);

                return [
                  <div key="id" className="grid gap-1 min-w-0">
                    <Code className="inline-block max-w-[200px] truncate align-middle">{a.id}</Code>
                    {a.requesterId ? (
                      <span className="font-mono text-[11px] text-muted truncate max-w-[200px]" title={a.requesterId}>
                        {a.requesterId}
                      </span>
                    ) : null}
                  </div>,
                  <div key="t" className="grid gap-1 min-w-0 max-w-[360px]">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Code>{a.tool ?? a.toolName ?? '—'}</Code>
                      {ttlLabel && effectiveState === 'pending' ? (
                        <span className="rounded-[3px] border border-warn-border bg-warn-surface px-1.5 py-0.5 font-mono text-[10px] text-warn tabular-nums">
                          TTL {ttlLabel}
                        </span>
                      ) : null}
                    </div>
                    {a.reason ? (
                      <span className="text-xs text-secondary truncate" title={a.reason}>
                        {a.reason}
                      </span>
                    ) : null}
                    {argsPreview ? (
                      <button
                        type="button"
                        onClick={() => setExpandedId((prev) => (prev === a.id ? null : a.id))}
                        className="text-left rounded-[4px] border border-border-soft bg-well px-2 py-1 font-mono text-[11px] text-fg hover:border-accent-border transition-colors truncate cursor-pointer"
                        title={tx('Nhấp để xem đầy đủ JSON tham số đã lọc secret', 'Click to inspect full redacted JSON arguments')}
                      >
                        {argsPreview}
                      </button>
                    ) : hasDetails && typeof window !== 'undefined' ? (
                      <button
                        type="button"
                        onClick={() => setExpandedId((prev) => (prev === a.id ? null : a.id))}
                        className="w-fit font-mono text-[11px] text-accent hover:underline cursor-pointer bg-transparent border-0 p-0"
                      >
                        {tx('Chi tiết', 'Inspect')}
                      </button>
                    ) : null}
                  </div>,
                  a.risk ? <RiskBadge key="r" risk={a.risk} /> : <span key="r" className="text-muted">—</span>,
                  <StatePill key="s" value={effectiveState} />,
                  a.status === undefined && a.state === undefined || effectiveState === 'pending' ? (
                    <span key="a" className="inline-flex flex-wrap items-center gap-1.5">
                      <Button
                        size="sm"
                        variant="primary"
                        disabled={action.busy}
                        onClick={() => void decide(a.id, 'approve', 'once')}
                      >
                        {tx('Chấp thuận', 'Approve')}
                      </Button>
                      <Button
                        size="sm"
                        variant="subtle"
                        disabled={action.busy}
                        onClick={() => void decide(a.id, 'approve', 'session')}
                        title={tx('Cho phép công cụ này chạy trong suốt phiên hiện tại của tác tử', 'Allow this tool for the current agent session')}
                      >
                        {tx('Cho phép cả phiên', 'Allow session')}
                      </Button>
                      <Button
                        size="sm"
                        variant="danger"
                        disabled={action.busy}
                        onClick={() => void decide(a.id, 'deny')}
                      >
                        {tx('Từ chối', 'Deny')}
                      </Button>
                      {typeof window !== 'undefined' && a.quickDecisionPath ? (
                        <Button
                          size="sm"
                          variant="ghost"
                          onClick={() => copyQuickLink(a)}
                          title={tx('Sao chép liên kết xác nhận nhanh ký HMAC dùng 1 lần cho điện thoại/trình duyệt', 'Copy one-time HMAC mobile decision link')}
                        >
                          {copiedId === a.id ? <Check size={13} className="text-accent" aria-hidden /> : <Smartphone size={13} aria-hidden />}
                          <span>{copiedId === a.id ? tx('Đã chép', 'Copied') : tx('Link di động', 'Mobile link')}</span>
                        </Button>
                      ) : null}
                    </span>
                  ) : (
                    <span key="a" className="text-muted">—</span>
                  ),
                ];
              })}
              empty={
                <EmptyState
                  icon={<ListChecks size={22} />}
                  title={
                    stale
                      ? tx('Danh sách phê duyệt ghi nhận gần nhất đang trống', 'Last known approval list was empty')
                      : tx('Không có yêu cầu chờ duyệt', 'No pending approvals')
                  }
                  hint={
                    stale
                      ? undefined
                      : tx(
                          'Khi tác tử AI gọi thao tác HIGH/CRITICAL thuộc chính sách cần kiểm duyệt, yêu cầu sẽ xuất hiện tại đây.',
                          'When an agent hits a HIGH/CRITICAL action under a gated policy, it lands here.',
                        )
                  }
                />
              }
            />

            {typeof window !== 'undefined' && expandedRecord ? (
              <section
                aria-label={tx('Chi tiết tham số yêu cầu chờ duyệt', 'Redacted request payload inspector')}
                className="grid gap-2.5 rounded-[6px] border border-accent-border bg-subtle p-3.5"
              >
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border-soft pb-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <Code className="font-semibold">{expandedRecord.tool ?? expandedRecord.toolName ?? expandedRecord.id}</Code>
                    {expandedRecord.risk ? <RiskBadge risk={expandedRecord.risk} /> : null}
                    {expandedRecord.requesterId ? (
                      <span className="font-mono text-[11px] text-secondary">
                        requester: {expandedRecord.requesterId}
                      </span>
                    ) : null}
                  </div>
                  <div className="flex items-center gap-1.5">
                    {expandedRecord.quickDecisionPath ? (
                      <Button size="sm" variant="subtle" onClick={() => copyQuickLink(expandedRecord)}>
                        <Copy size={12} aria-hidden />
                        <span>{tx('Sao chép link duyệt nhanh', 'Copy quick link')}</span>
                      </Button>
                    ) : null}
                    <Button size="sm" variant="ghost" onClick={() => setExpandedId(null)}>
                      {tx('Đóng', 'Close')}
                    </Button>
                  </div>
                </div>
                {expandedRecord.reason ? (
                  <p className="m-0 text-xs text-secondary">{expandedRecord.reason}</p>
                ) : null}
                <pre className="m-0 max-h-[240px] overflow-auto rounded-[4px] border border-border bg-well p-3 font-mono text-xs text-fg">
                  {JSON.stringify(expandedRecord.args ?? {}, null, 2)}
                </pre>
              </section>
            ) : null}
          </div>
        )}
        <ErrorNote message={action.error ?? approvals.error} />
      </Card>
    </div>
  );
}
