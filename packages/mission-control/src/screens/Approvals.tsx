import { ListChecks } from 'lucide-react';
import { useAction, useApi } from '../hooks';
import { useI18n } from '../i18n';
import { Button, Card, Code, DataTable, EmptyState, ErrorNote, PageHeader, RiskBadge, SkeletonRows, StatePill, useToast } from '../ui';
import type { ApprovalRecord } from '../types';

export function ApprovalsScreen() {
  const { tx } = useI18n();
  const toast = useToast();
  const approvals = useApi<{ pending?: ApprovalRecord[]; approvals?: ApprovalRecord[] }>('/approvals');
  const action = useAction();
  const reported = approvals.data?.pending ?? approvals.data?.approvals;
  const list = Array.isArray(reported) ? reported : null;
  const stale = approvals.error !== null && list !== null;

  const decide = async (id: string, decision: 'approve' | 'deny') => {
    const ok = await action.run(
      `/approvals/${encodeURIComponent(id)}/${decision}`,
      decision === 'approve' ? { scope: 'once' } : undefined,
    );
    if (ok) {
      approvals.reload();
      toast(
        'success',
        tx(
          decision === 'approve' ? 'Đã chấp thuận yêu cầu' : 'Đã từ chối yêu cầu',
          `Request ${decision}d`,
        ),
      );
    }
  };

  return (
    <div className="grid gap-6">
      <PageHeader
        title={tx('Phê duyệt', 'Approvals')}
        subtitle={tx(
          'Các công cụ mức HIGH/CRITICAL sẽ chờ tại đây khi chính sách yêu cầu con người quyết định.',
          'HIGH/CRITICAL tools wait here when the policy requires a human decision.',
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
          <DataTable
            head={[
              tx('Yêu cầu', 'Request'),
              tx('Công cụ', 'Tool'),
              tx('Rủi ro', 'Risk'),
              tx('Trạng thái', 'Status'),
              tx('Quyết định', 'Decision'),
            ]}
            rows={list.map((a) => [
              <Code key="id" className="inline-block max-w-[200px] truncate align-middle">{a.id}</Code>,
              <Code key="t">{a.tool ?? a.toolName ?? '—'}</Code>,
              a.risk ? <RiskBadge key="r" risk={a.risk} /> : <span key="r" className="text-muted">—</span>,
              <StatePill key="s" value={a.status ?? 'pending'} />,
              a.status === undefined || a.status === 'pending' ? (
                <span key="a" className="inline-flex gap-1.5">
                  <Button size="sm" variant="primary" disabled={action.busy} onClick={() => void decide(a.id, 'approve')}>
                    {tx('Chấp thuận', 'Approve')}
                  </Button>
                  <Button size="sm" variant="danger" disabled={action.busy} onClick={() => void decide(a.id, 'deny')}>
                    {tx('Từ chối', 'Deny')}
                  </Button>
                </span>
              ) : (
                <span key="a" className="text-muted">—</span>
              ),
            ])}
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
        )}
        <ErrorNote message={action.error ?? approvals.error} />
      </Card>
    </div>
  );
}
