import type { BrowseResult } from './types';

interface BrowseRequest {
  path: string | undefined;
  offset: number;
}

type BrowseAction =
  | { type: 'start'; request: BrowseRequest }
  | { type: 'success'; request: BrowseRequest; result: BrowseResult }
  | { type: 'failure'; request: BrowseRequest; error: string }
  | { type: 'message'; error: string | null };

interface BrowseView {
  browse: BrowseResult | null;
  pending: BrowseRequest | null;
  error: string | null;
  requestedPath: string | undefined;
}

export const initialBrowseView: BrowseView = { browse: null, pending: null, error: null, requestedPath: undefined };

export function reduceBrowse(view: BrowseView, action: BrowseAction): BrowseView {
  if (action.type === 'message') return { ...view, error: action.error };
  const { request } = action;
  if (action.type === 'start') {
    const append = request.offset > 0;
    if (append && (!view.browse || view.browse.path !== request.path || view.browse.nextOffset !== request.offset)) return view;
    return { browse: append ? view.browse : null, pending: request, requestedPath: request.path, error: null };
  }
  // Each load owns its request object, including retries for the exact same path and offset.
  if (view.pending !== request) return view;
  if (action.type === 'failure') return { ...view, pending: null, error: action.error };

  const result = action.result;
  if (request.offset === 0) return { ...view, browse: result, pending: null, error: null };
  if (!view.browse || result.path !== view.browse.path || result.offset !== request.offset) {
    return { ...view, pending: null, error: 'Could not append this folder page. Reload the folder to refresh its listing.' };
  }
  return {
    ...view, pending: null, error: null,
    browse: { ...result, directories: [...view.browse.directories, ...result.directories] },
  };
}
