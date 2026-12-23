import { useState } from 'react';
import { FolderGit2, FolderPlus } from 'lucide-react';
import { useAction, useApi } from '../hooks';
import { useI18n } from '../i18n';
import { Button, Card, Code, DataTable, EmptyState, ErrorNote, Input, PageHeader, SkeletonRows, StatePill, useToast } from '../ui';
import type { WorkspaceRecord } from '../types';

export function WorkspacesScreen() {
  const { tx } = useI18n();
  const toast = useToast();
  const ws = useApi<{ workspaces: WorkspaceRecord[] }>('/workspaces');
  const action = useAction();
  const [newPath, setNewPath] = useState('');

  const addFolder = async () => {
    const ok = await action.run('/workspaces/activate', { path: newPath.trim() });
    if (ok) {
      setNewPath('');
      ws.reload();
      toast('success', tx('Đã kích hoạt thư mục làm không gian làm việc', 'Folder activated as a workspace'));
    }
  };

  const reported = ws.data?.workspaces;
  let seenCurrent = false;
  const workspaces = Array.isArray(reported) && reported.every((w) => {
    if (!w || typeof w !== 'object') return false;
    const path = w.projectRoot ?? w.path ?? w.root;
    const marker = w.current ?? w.active ?? w.isCurrent;
    if (typeof path !== 'string' || !/\S/.test(path) || (marker !== undefined && typeof marker !== 'boolean')) return false;
    if (marker === true) {
      if (seenCurrent) return false;
      seenCurrent = true;
    }
    return true;
  }) ? reported : null;
  const stale = workspaces !== null && ws.error !== null;
  const count = workspaces === null
    ? (ws.loading
        ? tx('Đang tải danh sách thư mục làm việc…', 'Loading workspace list…')
        : tx('Chưa rõ số lượng thư mục làm việc', 'Workspace count unavailable'))
    : tx(
        `${stale ? 'Ghi nhận cuối: ' : ''}${workspaces.length} đã đăng ký`,
        `${stale ? 'Last known: ' : ''}${workspaces.length} registered`,
      );
  const rows = (workspaces ?? []).map((w) => {
    const path = w.projectRoot ?? w.path ?? w.root ?? '';
    const current = Boolean(w.current ?? w.active ?? w.isCurrent);
    const status = current ? 'current' : 'registered';
    return [
      <Code key="p" className="inline-block max-w-[320px] truncate align-middle">{path}</Code>,
      <StatePill key="s" value={stale ? `last known ${status}` : status} />,
      current ? (
        <span key="a" className="text-muted">—</span>
      ) : (
        <Button
          key="a"
          size="sm"
          variant="primary"
          disabled={action.busy}
          onClick={() => void action.run('/workspaces/switch', { path }).then((ok) => {
            if (ok) {
              ws.reload();
              toast('success', tx(`Đã chuyển sang ${path}`, `Switched to ${path}`));
            }
          })}
        >
          {tx('Chuyển sang', 'Switch')}
        </Button>
      ),
    ];
  });

  return (
    <div className="grid gap-6">
      <PageHeader
        title={tx('Thư mục làm việc', 'Workspaces')}
        subtitle={tx(
          'Các thư mục đã kích hoạt — lệnh công cụ không chỉ định đường dẫn sẽ chạy trong thư mục hiện tại.',
          'Activated folders — path-less tool calls run in the current one.',
        )}
      />
      <Card
        title={tx('Thêm thư mục', 'Add a folder')}
        hint={tx(
          'kích hoạt bất kỳ thư mục nào làm không gian làm việc được quản trị',
          'activate any folder as a governed workspace',
        )}
      >
        <div className="flex flex-wrap gap-3">
          <div className="flex-1 min-w-60">
            <Input
              value={newPath}
              onChange={(e) => setNewPath(e.target.value)}
              placeholder={tx('/duong-dan/tuyet-doi/toi/thu-muc', '/absolute/path/to/folder')}
              aria-label={tx('Đường dẫn thư mục cần kích hoạt', 'Folder path to activate')}
            />
          </div>
          <Button variant="primary" disabled={!newPath.trim() || action.busy} busy={action.busy} onClick={() => void addFolder()}>
            <FolderPlus size={14} aria-hidden /> {tx('Thêm thư mục', 'Add folder')}
          </Button>
        </div>
        <ErrorNote message={action.error} />
      </Card>
      <Card title={tx('Thư mục đã kích hoạt', 'Activated workspaces')} hint={<span role="status">{count}</span>}>
        {stale ? (
          <p className="mt-0 text-sm text-muted">
            {tx(
              'Làm mới thất bại. Thư mục làm việc hiện tại có thể đã thay đổi.',
              'Refresh failed. The current workspace may have changed.',
            )}
          </p>
        ) : null}
        {workspaces === null && ws.loading ? (
          <SkeletonRows rows={2} />
        ) : workspaces === null ? (
          <EmptyState
            icon={<FolderGit2 size={22} />}
            title={tx('Không thể tải danh sách thư mục làm việc', 'Workspace list unavailable')}
          />
        ) : (
          <DataTable
            head={[
              tx('Thư mục làm việc', 'Workspace'),
              tx('Trạng thái', 'Status'),
              tx('Thao tác', 'Action'),
            ]}
            rows={rows}
            empty={
              <EmptyState
                icon={<FolderGit2 size={22} />}
                title={
                  stale
                    ? tx('Danh sách thư mục ghi nhận gần nhất đang trống', 'Last known workspace list was empty')
                    : tx('Chưa đăng ký thư mục làm việc nào', 'No workspaces registered')
                }
                hint={
                  stale
                    ? undefined
                    : tx(
                        'Thêm một thư mục ở trên để bắt đầu quản trị.',
                        'Add a folder above to start governing it.',
                      )
                }
              />
            }
          />
        )}
      </Card>
    </div>
  );
}
