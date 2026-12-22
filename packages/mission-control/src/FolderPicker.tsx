import { useCallback, useEffect, useReducer, useState } from 'react';
import { ArrowUp, Check, FolderPlus, Home, Loader2, RotateCw } from 'lucide-react';
import { api } from './api';
import { initialBrowseView, reduceBrowse } from './folder-picker-listing';
import { Button, Input, Modal } from './ui';
import type { BrowseResult } from './types';

/**
 * Server-bounded directory picker. Browsing is restricted by the control
 * plane to the widest governable directory (status.workspace.browsePoint).
 */
interface FolderPickerProps {
  open: boolean;
  initialPath?: string;
  onClose: () => void;
  onSelect: (path: string) => void;
}

export function FolderPicker(props: FolderPickerProps) {
  // A new opening must not offer a previous opening's selection before its first read.
  return props.open ? <OpenFolderPicker key={props.initialPath} {...props} /> : null;
}

function rootLabel(rootPath: string): string {
  const trimmed = rootPath.trim();
  if (trimmed === '/') return 'OS Root (/)';
  if (/^[A-Za-z]:[\\/]*$/.test(trimmed)) {
    return `Drive ${trimmed[0]!.toUpperCase()}:\\`;
  }
  const cleaned = trimmed.replace(/[\\/]+$/, '');
  const parts = cleaned.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? rootPath;
}

function isInsideRoot(root: string, candidate: string): boolean {
  const normRootRaw = root.replace(/\\/g, '/').trim();
  const normCandRaw = candidate.replace(/\\/g, '/').trim();
  if (normRootRaw === '/') {
    return normCandRaw.startsWith('/');
  }
  const normRoot = normRootRaw.replace(/\/+$/, '').toLowerCase();
  const normCand = normCandRaw.replace(/\/+$/, '').toLowerCase();
  return normCand === normRoot || normCand.startsWith(normRoot + '/');
}

function OpenFolderPicker(props: FolderPickerProps) {
  const [{ browse, pending, error, requestedPath }, dispatch] = useReducer(reduceBrowse, initialBrowseView);
  const busy = pending !== null;
  const [creating, setCreating] = useState(false);
  const [newName, setNewName] = useState('');

  const load = useCallback(async (path?: string, offset = 0) => {
    const request = { path, offset };
    dispatch({ type: 'start', request });
    try {
      const result = await api<BrowseResult>('/fs/browse', {
        method: 'POST',
        body: path ? { path, offset } : { offset },
      });
      dispatch({ type: 'success', request, result });
    } catch (e) {
      dispatch({ type: 'failure', request, error: e instanceof Error ? e.message : String(e) });
    }
  }, []);

  useEffect(() => {
    void load(props.initialPath);
  }, [props.initialPath, load]);

  const createFolder = async () => {
    if (!browse || !newName.trim()) return;
    dispatch({ type: 'message', error: null });
    try {
      const result = await api<{ ok: boolean; path: string }>('/fs/mkdir', {
        method: 'POST',
        body: { path: browse.path, name: newName.trim() },
      });
      setCreating(false);
      setNewName('');
      await load(result.path);
    } catch (e) {
      dispatch({ type: 'message', error: e instanceof Error ? e.message : String(e) });
    }
  };

  const allowedRoots = browse?.allowedRoots ?? (browse?.root ? [browse.root] : []);
  const osRootTarget = browse?.osRoot && allowedRoots.some(r => isInsideRoot(r, browse.osRoot!))
    ? browse.osRoot
    : undefined;
  const homeTarget = browse
    ? (allowedRoots.some(r => isInsideRoot(r, browse.home)) ? browse.home : (allowedRoots[0] ?? browse.root))
    : undefined;

  return (
    <Modal open={props.open} title="Choose a folder" onClose={props.onClose}>
      <div className="grid gap-3">
        <div className="flex items-center gap-2 min-w-0">
          <code className="flex-1 min-w-0 truncate font-mono text-xs text-blue" title={browse?.path}>
            {browse?.path ?? '…'}
          </code>
          {osRootTarget ? (
            <Button size="sm" variant="subtle" title={`OS Root (${osRootTarget})`} onClick={() => void load(osRootTarget)} disabled={busy || !browse}>
              {osRootTarget === '/' ? 'OS /' : osRootTarget}
            </Button>
          ) : null}
          <Button size="sm" variant="ghost" title="Primary root / Home" onClick={() => void load(homeTarget)} disabled={busy || !browse}>
            <Home size={14} aria-hidden />
          </Button>
          <Button size="sm" variant="ghost" title="Up one level" onClick={() => void load(browse?.parent)} disabled={busy || !browse?.canGoUp}>
            <ArrowUp size={14} aria-hidden />
          </Button>
          <Button size="sm" variant="ghost" title="Reload" onClick={() => void load(browse?.path ?? requestedPath)} disabled={busy}>
            <RotateCw size={14} aria-hidden className={busy ? 'animate-spin' : ''} />
          </Button>
        </div>

        {allowedRoots.length > 1 ? (
          <div className="flex flex-wrap gap-1.5" aria-label="Governed roots">
            {allowedRoots.map((rootDir) => {
              const activeRoot = browse ? isInsideRoot(rootDir, browse.path) : false;
              return (
                <Button
                  key={rootDir}
                  size="sm"
                  variant={activeRoot ? 'primary' : 'subtle'}
                  disabled={busy}
                  title={rootDir}
                  onClick={() => void load(rootDir)}
                >
                  {rootLabel(rootDir)}
                </Button>
              );
            })}
          </div>
        ) : null}

        <div className="rounded-[4px] border border-border bg-well max-h-64 overflow-y-auto">
          {!browse && (busy || error === null) ? (
            <div role="status" className="flex items-center justify-center gap-2 p-4 text-xs text-muted">
              <Loader2 size={18} className="animate-spin" aria-hidden />
              Loading folders…
            </div>
          ) : browse && browse.directories.length === 0 ? (
            <div className="p-4 text-center text-xs text-muted">No visible subfolders.</div>
          ) : (
            <ul className="m-0 p-1 list-none">
              {browse?.directories.map((d) => (
                <li key={d.path}>
                  <button
                    type="button"
                    onClick={() => void load(d.path)}
                    className="w-full text-left px-2.5 py-1.5 rounded-[4px] text-[13px] font-mono text-fg hover:bg-raised transition-colors truncate"
                  >
                    {d.name}/
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>

        {browse && typeof browse.nextOffset === 'number' ? (
          <Button size="sm" variant="subtle" disabled={busy} onClick={() => void load(browse.path, browse.nextOffset!)}>
            Load more folders ({browse.directories.length} of {browse.total})
          </Button>
        ) : null}

        {creating ? (
          <div className="flex gap-2">
            <Input
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
              placeholder="new-folder-name"
              aria-label="New folder name"
              onKeyDown={(e) => {
                if (e.key === 'Enter') void createFolder();
              }}
            />
            <Button size="sm" variant="primary" disabled={!newName.trim()} onClick={() => void createFolder()}>
              Create
            </Button>
            <Button size="sm" variant="ghost" onClick={() => setCreating(false)}>
              Cancel
            </Button>
          </div>
        ) : (
          <Button size="sm" variant="subtle" className="w-fit" onClick={() => setCreating(true)}>
            <FolderPlus size={14} aria-hidden /> New folder here
          </Button>
        )}

        {error ? (
          <div className="rounded-[4px] border border-danger-border bg-danger-surface px-3 py-2 text-xs text-danger-soft">
            {error}
          </div>
        ) : null}

        <div className="flex items-center justify-between gap-2 pt-1 border-t border-border-soft">
          <span className="text-[11px] text-muted truncate">Browsing limited to {browse?.root ?? '…'}</span>
          <Button
            variant="primary"
            disabled={!browse || busy}
            onClick={() => {
              if (browse) props.onSelect(browse.path);
              props.onClose();
            }}
          >
            <Check size={14} aria-hidden /> Select this folder
          </Button>
        </div>
      </div>
    </Modal>
  );
}
