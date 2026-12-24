import { isUtf8 } from 'node:buffer';
import {
  readFileSync,
  writeFileSync,
  statSync,
  existsSync,
  unlinkSync,
  mkdirSync,
  renameSync,
  copyFileSync,
  cpSync,
  readdirSync,
  lstatSync,
} from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { defineTool } from './registry.js';
import type { ToolContext, ToolDefinition, ToolResult } from '../core/types.js';
import { simpleDiff } from './diff-util.js';
import { openWorkspaceRootHandle, supportsWorkspaceRootHandlePlatform, type WorkspaceRootHandle } from '../workspace/workspace-root-handle.js';
import { captureUndoSnapshot } from '../workspace/undo-vault.js';

const TEXT_LIMIT = 2_000_000;
// Errors from the descriptor authority checks, rather than an individual
// unavailable/unsafe leaf, invalidate every byte already read in a batch.
const MANAGED_READ_FATAL_ERRORS = new Set([
  'WORKSPACE_ROOT_ATTACHMENT_CHANGED',
  'WORKSPACE_ROOT_FD_UNAVAILABLE',
  'WORKSPACE_ROOT_HANDLE_CLOSED',
  'Tool call cancelled before result delivery.',
]);

function isProbablyBinary(buf: Buffer): boolean {
  const len = Math.min(buf.length, 8000);
  for (let i = 0; i < len; i++) if (buf[i] === 0) return true;
  return false;
}

/** Slice line numbers, but return the original text between the selected endpoints. */
function readLineWindow(text: string, start: number, limit?: number): string {
  const breaks = /\r\n|[\r\n]/g;
  const starts = [0];
  while (breaks.exec(text) !== null) starts.push(breaks.lastIndex);
  // The final start may be text.length: it represents an empty line after a trailing break.
  const selected = starts.slice(start, start + (limit ?? starts.length));
  if (selected.length === 0) return '';
  breaks.lastIndex = selected[selected.length - 1]!;
  return text.slice(selected[0], breaks.exec(text)?.index ?? text.length);
}

function closeReadHandles(handles: WorkspaceRootHandle[]): void {
  let cleanupError: unknown;
  let failed = false;
  for (const handle of handles.reverse()) {
    try { handle.close(); } catch (error) {
      if (!failed) cleanupError = error;
      failed = true;
    }
  }
  if (failed) throw cleanupError;
}

/** Keep every successful managed read's directory identity through the final
 * broker await. Per-file diagnostics cannot turn an authority failure into a
 * partial successful batch. The callback is synchronous; neither path policy
 * nor descriptor-backed I/O yields between the two broker checks. */
async function withManagedFileReads<T>(ctx: ToolContext, read: (readFile: (path: string) => Buffer) => T): Promise<T> {
  const attachment = ctx.control?.workspaceAttachment;
  if (!attachment) throw new Error('WORKSPACE_BINDING_STALE');
  const before = await attachment();
  const grant = { canonicalRoot: before.canonicalRoot, workspaceFingerprint: before.workspaceFingerprint };
  if (grant.canonicalRoot !== ctx.projectRoot) throw new Error('WORKSPACE_ROOT_ATTACHMENT_CHANGED');
  const open = () => openWorkspaceRootHandle(grant, () => {
    if (ctx.container.projectRoot() !== grant.canonicalRoot) {
      throw new Error('WORKSPACE_ROOT_ATTACHMENT_CHANGED');
    }
    if (ctx.control?.signal?.aborted) throw new Error('Tool call cancelled before result delivery.');
  });
  // Eagerly check the root outside the batch's per-file catch, even when
  // every requested path is denied or the batch is empty.
  const root = open();
  const handles: WorkspaceRootHandle[] = [root];
  let first = true;
  try {
    const result = read(rawPath => {
      // Derive the lexical name, never a canonicalized alias. Reapply the
      // ordinary policy after the broker await before opening any leaf.
      ctx.container.policy.path.resolveSafe(rawPath, ctx.projectRoot);
      const leaf = relative(ctx.projectRoot, resolve(ctx.projectRoot, rawPath));
      if (!leaf || leaf === '..' || leaf.startsWith(`..${sep}`) || isAbsolute(leaf)) {
        throw new Error('WORKSPACE_ROOT_UNSAFE_LEAF');
      }
      const handle = first ? root : open();
      first = false;
      try {
        const bytes = handle.readRelativeLeaf(leaf);
        if (handle !== root) handles.push(handle);
        return bytes;
      } catch (error) {
        if (handle !== root) handle.close();
        throw error;
      }
    });
    const after = await attachment();
    if (after.canonicalRoot !== grant.canonicalRoot || after.workspaceFingerprint !== grant.workspaceFingerprint) {
      throw new Error('WORKSPACE_ROOT_ATTACHMENT_CHANGED');
    }
    for (const handle of handles) handle.assertCurrent();
    return result;
  } finally {
    closeReadHandles(handles);
  }
}

interface ContextDiagnostic {
  requestedLines: number;
  lineEndingMismatch: boolean;
  whitespaceNormalizedMatch: boolean;
  nearest: {
    startLine: number;
    endLine: number;
    score: number;
    text: string;
  } | null;
}

function normalizedWhitespace(value: string): string {
  return value.replace(/\r\n?/g, '\n').replace(/[ \t]+/g, ' ').trim();
}

function lineSimilarity(a: string, b: string): number {
  const left = new Set(normalizedWhitespace(a).toLowerCase().split(/\W+/).filter(Boolean));
  const right = new Set(normalizedWhitespace(b).toLowerCase().split(/\W+/).filter(Boolean));
  if (left.size === 0 && right.size === 0) return 1;
  const intersection = [...left].filter((token) => right.has(token)).length;
  const union = new Set([...left, ...right]).size;
  return union === 0 ? 0 : intersection / union;
}

function diagnoseContext(before: string, requested: string): ContextDiagnostic {
  const normalizedBefore = before.replace(/\r\n?/g, '\n');
  const normalizedRequested = requested.replace(/\r\n?/g, '\n');
  const requestedLines = normalizedRequested.split('\n');
  const fileLines = normalizedBefore.split('\n');
  const windowSize = Math.max(1, requestedLines.length);
  let best: ContextDiagnostic['nearest'] = null;

  for (let start = 0; start < Math.max(1, fileLines.length - windowSize + 1); start++) {
    const window = fileLines.slice(start, start + windowSize);
    const score =
      requestedLines.reduce(
        (sum, line, index) => sum + lineSimilarity(line, window[index] ?? ''),
        0
      ) / windowSize;
    if (!best || score > best.score) {
      best = {
        startLine: start + 1,
        endLine: start + window.length,
        score: Number(score.toFixed(4)),
        text: window.slice(0, 12).join('\n').slice(0, 4000),
      };
    }
  }

  return {
    requestedLines: requestedLines.length,
    lineEndingMismatch: !before.includes(requested) && normalizedBefore.includes(normalizedRequested),
    whitespaceNormalizedMatch:
      !before.includes(requested) &&
      normalizedWhitespace(before).includes(normalizedWhitespace(requested)),
    nearest: best,
  };
}

function contextFailure(label: string, before: string, requested: string) {
  const diagnostic = diagnoseContext(before, requested);
  const hints = [
    diagnostic.lineEndingMismatch ? 'line endings differ' : null,
    diagnostic.whitespaceNormalizedMatch ? 'whitespace-normalized text matches' : null,
    diagnostic.nearest
      ? `nearest candidate lines ${diagnostic.nearest.startLine}-${diagnostic.nearest.endLine} (score ${diagnostic.nearest.score})`
      : null,
  ].filter(Boolean);
  return {
    ok: false as const,
    error: `${label} ${hints.length ? hints.join('; ') + '.' : ''}`.trim(),
    data: { reason: 'context_not_found', diagnostic },
  };
}

type FileEditPlan = { after?: string; result: ToolResult };

function nonUtf8Edit(): ToolResult {
  return { ok: false, error: 'Contextual edit requires valid UTF-8. No edit was applied.' };
}

// An ASCII-only SVG can pass isUtf8 while declaring a different encoding.
// Check the proposed XML declaration, not comments or stylesheet instructions.
// Contextual writes emit UTF-8; do not silently change how a reader sees a label.
function svgEncodingRefusal(path: string, after: string): FileEditPlan | undefined {
  if (!/\.svg$/i.test(path) || !/^\uFEFF?<\?xml[ \t\r\n]/.test(after)) return;
  const end = after.indexOf('?>');
  if (end < 0) return;
  const encoding = /[ \t\r\n]encoding\s*=\s*(['"])([A-Za-z][A-Za-z0-9._-]*)\1/.exec(after.slice(0, end))?.[2];
  if (encoding && !/^utf-?8$/i.test(encoding) && /[\u0080-\uFFFF]/.test(after)) {
    return { result: { ok: false, error: 'Non-ASCII SVG edits require a UTF-8 declaration or no encoding declaration. No edit was applied.' } };
  }
}

function planBlockEdit(before: string, args: Record<string, unknown>): FileEditPlan {
  const oldText = String(args.oldText);
  // An empty separator splits UTF-16 code units, not occurrences of an exact block.
  if (oldText.length === 0) {
    return { result: { ok: false, error: 'oldText must be a non-empty string. No edit was applied.' } };
  }
  const expected = args.expectedOccurrences !== undefined ? Number(args.expectedOccurrences) : 1;
  const count = before.split(oldText).length - 1;
  if (count === 0) return { result: contextFailure('oldText not found in file.', before, oldText) };
  if (count !== expected) {
    return { result: { ok: false, error: `Found ${count} occurrences, expected ${expected}. Refusing to edit.` } };
  }
  const after = before.split(oldText).join(String(args.newText));
  const refusal = svgEncodingRefusal(String(args.path), after);
  if (refusal) return refusal;
  return { after, result: { ok: true, diff: simpleDiff(before, after, String(args.path)), data: { replaced: count } } };
}

function planFileWrite(before: string, args: Record<string, unknown>): FileEditPlan & { after: string } {
  const after = String(args.content);
  return { after, result: { ok: true, diff: simpleDiff(before, after, String(args.path)), data: { written: true } } };
}

function planFilePatch(before: string, args: Record<string, unknown>): FileEditPlan {
  let after: string;
  if (args.oldText) {
    if (!before.includes(String(args.oldText))) {
      return { result: contextFailure('Patch context not found.', before, String(args.oldText)) };
    }
    // Replace only the first match; newText is literal content, not a replacement template.
    after = before.replace(String(args.oldText), () => String(args.newText));
    const refusal = svgEncodingRefusal(String(args.path), after);
    if (refusal) return refusal;
  } else {
    after = String(args.newText);
  }
  return { after, result: { ok: true, diff: simpleDiff(before, after, String(args.path)), data: { patched: true } } };
}

/** Hold the edited inode or missing destination's ancestor chain through live
 * authority checks. This is not an OS sandbox or an atomic CAS against an
 * unrelated writer. Never fall back to a pathname write. */
async function managedFileEdit(
  args: Record<string, unknown>,
  ctx: ToolContext,
  planEdit: (before: string, args: Record<string, unknown>) => FileEditPlan,
  missing: 'error' | 'context' | 'create' = 'error',
): Promise<ToolResult> {
  const attachment = ctx.control?.workspaceAttachment;
  if (!attachment) throw new Error('WORKSPACE_BINDING_STALE');
  const initial = await attachment();
  const grant = { canonicalRoot: initial.canonicalRoot, workspaceFingerprint: initial.workspaceFingerprint };
  if (grant.canonicalRoot !== ctx.projectRoot) throw new Error('WORKSPACE_ROOT_ATTACHMENT_CHANGED');
  const rawPath = String(args.path);
  const leaf = relative(ctx.projectRoot, resolve(ctx.projectRoot, rawPath));
  const handle = openWorkspaceRootHandle(grant, () => {
    if (ctx.container.projectRoot() !== grant.canonicalRoot) throw new Error('WORKSPACE_ROOT_ATTACHMENT_CHANGED');
    if (ctx.control?.signal?.aborted) throw new Error('Tool call cancelled before result delivery.');
  });
  const revalidate = async (): Promise<void> => {
    const current = await attachment();
    if (current.canonicalRoot !== grant.canonicalRoot || current.workspaceFingerprint !== grant.workspaceFingerprint) {
      throw new Error('WORKSPACE_ROOT_ATTACHMENT_CHANGED');
    }
    handle.assertCurrent();
    // The current hard path denials apply before reading, before writing and
    // before delivering any context or diff, including after broker awaits.
    ctx.container.policy.path.resolveSafe(rawPath, ctx.projectRoot);
  };
  let mutationStarted = false;
  try {
    try {
      ctx.container.policy.path.resolveSafe(rawPath, ctx.projectRoot);
      if (!leaf || leaf === '..' || leaf.startsWith(`..${sep}`) || isAbsolute(leaf)) {
        throw new Error('WORKSPACE_ROOT_UNSAFE_LEAF');
      }
      let edit: ReturnType<WorkspaceRootHandle['prepareRelativeLeafEdit']>;
      try {
        edit = handle.prepareRelativeLeafEdit(leaf, missing === 'create');
      } catch (error) {
        if (missing !== 'context' || (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        // A contextual patch of a missing file historically reports an empty
        // context diagnostic. Revalidate held authority before returning it;
        // neither read nor create anything via a pathname after this failure.
        await revalidate();
        return planEdit('', args).result;
      }
      // Full replacements do not reuse source text. Refusals still pass through
      // the same live authority check before returning to the caller.
      const plan: FileEditPlan = missing !== 'create' && !edit.beforeIsUtf8
        ? { result: nonUtf8Edit() }
        : planEdit(edit.before, args);
      await revalidate();
      if (plan.after !== undefined) {
        edit.commit(plan.after, () => { mutationStarted = true; });
        await revalidate();
      }
      return plan.result;
    } finally { handle.close(); }
  } catch (error) {
    if (!mutationStarted) throw error;
    return {
      ok: false,
      error: 'WORKSPACE_EDIT_OUTCOME_UNCERTAIN: edit may have completed; result withheld. Do not retry automatically.',
      execution: 'outcome_uncertain',
    };
  }
}

/** Copy only identity-bound regular leaves in the supported managed scope.
 * A failed or interrupted mutation may have changed its pinned destination;
 * never retry or clean up by a name that could now identify another inode. */
async function managedFileCopy(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
  const attachment = ctx.control?.workspaceAttachment;
  if (!attachment) throw new Error('WORKSPACE_BINDING_STALE');
  const initial = await attachment();
  const grant = { canonicalRoot: initial.canonicalRoot, workspaceFingerprint: initial.workspaceFingerprint };
  if (grant.canonicalRoot !== ctx.projectRoot) throw new Error('WORKSPACE_ROOT_ATTACHMENT_CHANGED');
  const from = String(args.from);
  const to = String(args.to);
  const paths = (): [string, string] => {
    const lexical = (raw: string): string => {
      ctx.container.policy.path.resolveSafe(raw, ctx.projectRoot);
      const leaf = relative(ctx.projectRoot, resolve(ctx.projectRoot, raw));
      if (!leaf || leaf === '..' || leaf.startsWith(`..${sep}`) || isAbsolute(leaf)) {
        throw new Error('WORKSPACE_ROOT_UNSAFE_LEAF');
      }
      return leaf;
    };
    return [lexical(from), lexical(to)];
  };
  const handles: WorkspaceRootHandle[] = [];
  const open = (): WorkspaceRootHandle => {
    const handle = openWorkspaceRootHandle(grant, () => {
      if (ctx.container.projectRoot() !== grant.canonicalRoot) throw new Error('WORKSPACE_ROOT_ATTACHMENT_CHANGED');
      if (ctx.control?.signal?.aborted) throw new Error('Tool call cancelled before result delivery.');
    });
    handles.push(handle);
    return handle;
  };
  const revalidate = async (): Promise<void> => {
    const current = await attachment();
    if (current.canonicalRoot !== grant.canonicalRoot || current.workspaceFingerprint !== grant.workspaceFingerprint) {
      throw new Error('WORKSPACE_ROOT_ATTACHMENT_CHANGED');
    }
    paths();
    for (const handle of handles) handle.assertCurrent();
  };
  let mutationStarted = false;
  try {
    try {
      const [sourcePath, destinationPath] = paths();
      const directoryHandle = open();
      const copiedDirectory = await directoryHandle.copyDirectoryTree(
        sourcePath,
        destinationPath,
        (path) => { ctx.container.policy.path.resolveSafe(path, ctx.projectRoot); },
        revalidate,
        () => { mutationStarted = true; },
      );
      if (copiedDirectory) {
        return { ok: true, data: { copied: true, directory: true, from, to } };
      }
      const sourceHandle = open();
      const destinationHandle = open();
      const source = sourceHandle.prepareRegularCopySource(sourcePath);
      const destination = destinationHandle.prepareRegularCopyDestination(destinationPath, args.overwrite === true);
      await revalidate();
      destination.commit(source, () => { mutationStarted = true; });
      await revalidate();
      return { ok: true, data: { copied: true, directory: false, from, to } };
    } finally {
      closeReadHandles(handles);
    }
  } catch (error) {
    if (!mutationStarted) throw error;
    return {
      ok: false,
      error: 'WORKSPACE_COPY_OUTCOME_UNCERTAIN: copy may have completed or partially changed its destination; result withheld. Do not retry automatically.',
      execution: 'outcome_uncertain',
    };
  }
}

/** Managed regular-leaf unlink with held parents and live grant checks.
 * Namespace races between the final identity check and unlink are not atomic. */
async function managedFileDelete(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
  const attachment = ctx.control?.workspaceAttachment;
  if (!attachment) throw new Error('WORKSPACE_BINDING_STALE');
  const initial = await attachment();
  const grant = { canonicalRoot: initial.canonicalRoot, workspaceFingerprint: initial.workspaceFingerprint };
  if (grant.canonicalRoot !== ctx.projectRoot) throw new Error('WORKSPACE_ROOT_ATTACHMENT_CHANGED');
  const rawPath = String(args.path);
  const leaf = relative(ctx.projectRoot, resolve(ctx.projectRoot, rawPath));
  const checkPath = (): void => {
    ctx.container.policy.path.resolveSafe(rawPath, ctx.projectRoot);
    if (!leaf || leaf === '..' || leaf.startsWith(`..${sep}`) || isAbsolute(leaf)) {
      throw new Error('WORKSPACE_ROOT_UNSAFE_LEAF');
    }
  };
  const handle = openWorkspaceRootHandle(grant, () => {
    if (ctx.container.projectRoot() !== grant.canonicalRoot) throw new Error('WORKSPACE_ROOT_ATTACHMENT_CHANGED');
    if (ctx.control?.signal?.aborted) throw new Error('Tool call cancelled before result delivery.');
  });
  const revalidate = async (): Promise<void> => {
    const current = await attachment();
    if (current.canonicalRoot !== grant.canonicalRoot || current.workspaceFingerprint !== grant.workspaceFingerprint) {
      throw new Error('WORKSPACE_ROOT_ATTACHMENT_CHANGED');
    }
    checkPath();
    handle.assertCurrent();
  };
  let mutationStarted = false;
  try {
    try {
      checkPath();
      const deletion = handle.prepareRegularDelete(leaf);
      await revalidate();
      deletion.commit(() => { mutationStarted = true; });
      await revalidate();
      return { ok: true, data: { deleted: rawPath } };
    } finally { handle.close(); }
  } catch (error) {
    if (!mutationStarted) throw error;
    return {
      ok: false,
      error: 'WORKSPACE_DELETE_OUTCOME_UNCERTAIN: deletion may have completed; result withheld. Do not retry automatically.',
      execution: 'outcome_uncertain',
    };
  }
}

/**
 * Directory copies must never import symlinks or special filesystem entries.
 * A copied symlink can re-introduce an out-of-workspace alias even when the
 * source directory itself passed PathPolicy.resolveSafe().
 */
function assertCopyTreeSafe(sourceAbs: string, validatePath: (path: string) => void): void {
  const st = lstatSync(sourceAbs);
  if (st.isSymbolicLink()) {
    throw new Error(`Refusing to copy a symbolic link: ${sourceAbs}`);
  }
  if (st.isFile()) return;
  if (!st.isDirectory()) {
    throw new Error(`Refusing to copy a non-regular filesystem entry: ${sourceAbs}`);
  }

  validatePath(sourceAbs);
  for (const name of readdirSync(sourceAbs)) {
    const child = join(sourceAbs, name);
    const childStat = lstatSync(child);
    if (childStat.isSymbolicLink()) {
      throw new Error(`Refusing to copy a directory containing a symbolic link: ${child}`);
    }
    validatePath(child);
    if (childStat.isDirectory()) assertCopyTreeSafe(child, validatePath);
    else if (!childStat.isFile()) {
      throw new Error(`Refusing to copy a non-regular filesystem entry: ${child}`);
    }
  }
}

export function fileTools(): ToolDefinition[] {
  return [
    defineTool({
      name: 'file_read',
      description: `Read a workspace text file of up to ${TEXT_LIMIT} bytes. Optional offset/limit select lines after loading, not byte ranges.`,
      group: 'file',
      mutates: false,
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          offset: { type: 'number', description: 'Start line (0-based).' },
          limit: { type: 'number', description: 'Max lines to return.' },
        },
        required: ['path'],
      },
      handler: async (args, ctx) => {
        const rawPath = String(args.path);
        const abs = ctx.container.policy.path.resolveSafe(rawPath, ctx.projectRoot);
        let buf: Buffer;
        let size: number;
        if (ctx.control?.workspaceAttachment && supportsWorkspaceRootHandlePlatform()) {
          buf = await withManagedFileReads(ctx, read => read(rawPath));
          size = buf.length;
          // A failed descriptor or broker check above must never fall back to
          // the ordinary pathname reader on supported managed paths.
        } else {
          const st = statSync(abs);
          if (st.size > TEXT_LIMIT) {
            return { ok: false, error: `File too large (${st.size} bytes). file_read supports up to ${TEXT_LIMIT} bytes; offset/limit select lines after loading.` };
          }
          buf = readFileSync(abs);
          size = st.size;
        }
        if (isProbablyBinary(buf)) {
          return { ok: true, data: { binary: true, size, path: rawPath } };
        }
        let text = ctx.container.policy.secret.redact(buf.toString('utf8'));
        if (args.offset !== undefined || args.limit !== undefined) {
          text = readLineWindow(text, Number(args.offset ?? 0), args.limit === undefined ? undefined : Number(args.limit));
        }
        return { ok: true, data: { content: text, size } };
      },
    }),

    defineTool({
      name: 'file_read_many',
      description: 'Read multiple text files. Returns a files map; includeMetadata adds per-path outcomes and counts of requested, selected, and omitted input positions.',
      group: 'file',
      mutates: false,
      inputSchema: {
        type: 'object',
        properties: {
          paths: { type: 'array', items: { type: 'string' } },
          maxFiles: { type: 'number', description: 'Input positions to select before removing literal duplicates (default 25).' },
          maxBytes: { type: 'number', description: 'Total input bytes allowed for returned text (default 500000). A file that does not fit is skipped.' },
          includeMetadata: { type: 'boolean', description: 'Also list outcomes for unique selected paths: text, binary, byte_budget, or error. Unselected paths are not inspected.' },
        },
        required: ['paths'],
      },
      handler: async (args, ctx) => {
        // The result is keyed by the literal request path. Keep the original selection
        // boundary, but don't reread or charge a repeated key inside that selection.
        const requested = args.paths as string[];
        const selected = requested.slice(0, Number(args.maxFiles ?? 25));
        const paths = new Set(selected);
        const maxBytes = Number(args.maxBytes ?? 500_000);
        const managed = ctx.control?.workspaceAttachment && supportsWorkspaceRootHandlePlatform();
        const readBatch = (readFile: (path: string) => Buffer) => {
          let total = 0;
          const detailed = args.includeMetadata === true;
          // Detailed outcomes must have a matching own data entry for every literal name.
          // Leave the ordinary response's historical map untouched.
          const files: Record<string, string> = detailed ? Object.create(null) as Record<string, string> : {};
          type Status = 'text' | 'binary' | 'byte_budget' | 'error';
          const outcomes: Array<{ path: string; status: Status }> | undefined = detailed ? [] : undefined;
          const record = (path: string, status: Status, value: string) => {
            files[path] = value;
            outcomes?.push({ path, status });
          };
          for (const p of paths) {
            try {
              const buf = readFile(p);
              if (isProbablyBinary(buf)) {
                record(p, 'binary', '[binary file omitted]');
                continue;
              }
              if (total + buf.length > maxBytes) {
                record(p, 'byte_budget', '[skipped: byte budget exceeded]');
                continue;
              }
              total += buf.length;
              record(p, 'text', ctx.container.policy.secret.redact(buf.toString('utf8')));
            } catch (err) {
              if (managed && err instanceof Error && MANAGED_READ_FATAL_ERRORS.has(err.message)) throw err;
              record(p, 'error', `[error: ${String(err)}]`);
            }
          }
          if (!outcomes) return { files };
          return { files, metadata: {
            requestedPositions: requested.length, selectedPositions: selected.length,
            omittedPositions: requested.length - selected.length, outcomes,
          } };
        };
        const data = managed
          ? await withManagedFileReads(ctx, readBatch)
          : readBatch(p => readFileSync(ctx.container.policy.path.resolveSafe(p, ctx.projectRoot)));
        return { ok: true, data };
      },
    }),

    defineTool({
      name: 'file_write',
      description: 'Create or overwrite a text file within the workspace. Returns a diff.',
      group: 'file',
      mutates: true,
      inputSchema: {
        type: 'object',
        properties: { path: { type: 'string' }, content: { type: 'string' } },
        required: ['path', 'content'],
      },
      handler: async (args, ctx) => {
        if (ctx.control?.workspaceAttachment && supportsWorkspaceRootHandlePlatform()) {
          return managedFileEdit(args, ctx, planFileWrite, 'create');
        }
        const abs = ctx.container.policy.path.resolveSafe(String(args.path), ctx.projectRoot);
        const existedBefore = existsSync(abs);
        const before = existedBefore ? readFileSync(abs, 'utf8') : '';
        const plan = planFileWrite(before, args);
        try {
          captureUndoSnapshot({
            projectRoot: ctx.projectRoot,
            targetAbsPath: abs,
            kind: existedBefore ? 'overwrite' : 'created',
            tool: 'file_write',
            actorId: ctx.control?.principal?.id,
          });
        } catch {
          /* best-effort undo vault capture */
        }
        mkdirSync(dirname(abs), { recursive: true });
        writeFileSync(abs, plan.after, 'utf8');
        return plan.result;
      },
    }),

    defineTool({
      name: 'file_edit_block',
      description: 'Replace an exact text block in a file. Refuses on occurrence mismatch.',
      group: 'file',
      mutates: true,
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          oldText: { type: 'string' },
          newText: { type: 'string' },
          expectedOccurrences: { type: 'number' },
        },
        required: ['path', 'oldText', 'newText'],
      },
      handler: async (args, ctx) => {
        if (ctx.control?.workspaceAttachment && supportsWorkspaceRootHandlePlatform()) {
          return managedFileEdit(args, ctx, planBlockEdit);
        }
        const abs = ctx.container.policy.path.resolveSafe(String(args.path), ctx.projectRoot);
        const bytes = readFileSync(abs);
        if (!isUtf8(bytes)) return nonUtf8Edit();
        const plan = planBlockEdit(bytes.toString('utf8'), args);
        if (plan.after !== undefined) {
          try {
            captureUndoSnapshot({
              projectRoot: ctx.projectRoot,
              targetAbsPath: abs,
              kind: 'overwrite',
              tool: 'file_edit_block',
              actorId: ctx.control?.principal?.id,
            });
          } catch {
            /* best-effort undo vault capture */
          }
          writeFileSync(abs, plan.after, 'utf8');
        }
        return plan.result;
      },
    }),

    defineTool({
      name: 'file_patch',
      description: 'Apply a simple unified-style patch (single-file add/replace blocks).',
      group: 'file',
      mutates: true,
      inputSchema: {
        type: 'object',
        properties: { path: { type: 'string' }, oldText: { type: 'string' }, newText: { type: 'string' } },
        required: ['path', 'newText'],
      },
      handler: async (args, ctx) => {
        if (ctx.control?.workspaceAttachment && supportsWorkspaceRootHandlePlatform()) {
          return managedFileEdit(args, ctx, planFilePatch, args.oldText ? 'context' : 'create');
        }
        const abs = ctx.container.policy.path.resolveSafe(String(args.path), ctx.projectRoot);
        const existedBefore = existsSync(abs);
        const bytes = existedBefore ? readFileSync(abs) : undefined;
        if (args.oldText && bytes && !isUtf8(bytes)) return nonUtf8Edit();
        const plan = planFilePatch(bytes?.toString('utf8') ?? '', args);
        if (plan.after !== undefined) {
          try {
            captureUndoSnapshot({
              projectRoot: ctx.projectRoot,
              targetAbsPath: abs,
              kind: existedBefore ? 'overwrite' : 'created',
              tool: 'file_patch',
              actorId: ctx.control?.principal?.id,
            });
          } catch {
            /* best-effort undo vault capture */
          }
          mkdirSync(dirname(abs), { recursive: true });
          writeFileSync(abs, plan.after, 'utf8');
        }
        return plan.result;
      },
    }),

    defineTool({
      name: 'file_move',
      description:
        'Move or rename a file or directory within the workspace. Managed Linux x64 and arm64 ' +
        'workspaces do not support this operation. Checks both paths and requires overwrite=true ' +
        'when the destination already exists.',
      group: 'file',
      mutates: true,
      inputSchema: {
        type: 'object',
        properties: {
          from: { type: 'string', description: 'Source path.' },
          to: { type: 'string', description: 'Destination path.' },
          overwrite: { type: 'boolean', description: 'Allow replacing an existing destination on supported workspaces.' },
        },
        required: ['from', 'to'],
      },
      handler: async (args, ctx) => {
        const fromAbs = ctx.container.policy.path.resolveSafe(String(args.from), ctx.projectRoot);
        const toAbs = ctx.container.policy.path.resolveSafe(String(args.to), ctx.projectRoot);
        if (ctx.control?.workspaceAttachment && supportsWorkspaceRootHandlePlatform()) {
          // Node's renameSync cannot bind the source inode or atomically refuse an existing destination.
          return {
            ok: false,
            error: 'WORKSPACE_ROOT_MOVE_UNSUPPORTED: Managed workspaces on this platform do not support file_move.',
            execution: 'not_started',
          };
        }
        if (!existsSync(fromAbs)) return { ok: false, error: `Source does not exist: ${args.from}` };
        if (existsSync(toAbs) && args.overwrite !== true) {
          return { ok: false, error: `Destination exists: ${args.to}. Pass overwrite=true to replace.` };
        }
        mkdirSync(dirname(toAbs), { recursive: true });
        renameSync(fromAbs, toAbs);
        return { ok: true, data: { moved: true, from: String(args.from), to: String(args.to) } };
      },
    }),

    defineTool({
      name: 'file_copy',
      description:
        'Copy a file or directory within the workspace. Directories are copied ' +
        'recursively in legacy mode. Managed Linux x64/arm64 descriptor-backed copy supports ' +
        'regular files and safe directory trees with existing parents; a managed directory ' +
        'destination must be new. Unsupported managed platforms fail closed. Regular-file ' +
        'overwrite requires overwrite=true.',
      group: 'file',
      mutates: true,
      inputSchema: {
        type: 'object',
        properties: {
          from: { type: 'string', description: 'Source path.' },
          to: { type: 'string', description: 'Destination path.' },
          overwrite: { type: 'boolean', description: 'Allow replacing an existing destination where supported; managed directory copies require a new destination directory.' },
        },
        required: ['from', 'to'],
      },
      handler: async (args, ctx) => {
        if (ctx.control?.workspaceAttachment) {
          if (!supportsWorkspaceRootHandlePlatform()) {
            return {
              ok: false,
              error: 'WORKSPACE_ROOT_COPY_UNSUPPORTED_PLATFORM: Managed file_copy requires Linux x64 or arm64.',
              execution: 'not_started',
            };
          }
          return managedFileCopy(args, ctx);
        }
        const fromAbs = ctx.container.policy.path.resolveSafe(String(args.from), ctx.projectRoot);
        const toAbs = ctx.container.policy.path.resolveSafe(String(args.to), ctx.projectRoot);
        if (!existsSync(fromAbs)) return { ok: false, error: `Source does not exist: ${args.from}` };
        if (existsSync(toAbs) && args.overwrite !== true) {
          return { ok: false, error: `Destination exists: ${args.to}. Pass overwrite=true to replace.` };
        }
        mkdirSync(dirname(toAbs), { recursive: true });
        const sourceStat = lstatSync(fromAbs);
        if (sourceStat.isSymbolicLink()) {
          return { ok: false, error: `Refusing to copy a symbolic link: ${args.from}` };
        }
        const isDir = sourceStat.isDirectory();
        if (isDir) {
          assertCopyTreeSafe(fromAbs, (path) => {
            ctx.container.policy.path.resolveSafe(path, ctx.projectRoot);
          });
          cpSync(fromAbs, toAbs, { recursive: true, force: args.overwrite === true });
        } else {
          if (!sourceStat.isFile()) {
            return { ok: false, error: `Refusing to copy a non-regular filesystem entry: ${args.from}` };
          }
          copyFileSync(fromAbs, toAbs);
        }
        return { ok: true, data: { copied: true, directory: isDir, from: String(args.from), to: String(args.to) } };
      },
    }),

    defineTool({
      name: 'list_directory',
      description:
        'List the entries of a directory within the workspace. Returns files and ' +
        'subdirectories with type and size. Non-recursive by default. Recursive results include unreadDirectories when already-listed subdirectories could not be enumerated.',
      group: 'file',
      mutates: false,
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Directory path (default workspace root).' },
          recursive: { type: 'boolean', description: 'Recurse into subdirectories.' },
          maxEntries: { type: 'number', description: 'Cap on returned entries (default 1000).' },
        },
      },
      handler: async (args, ctx) => {
        const target = args.path !== undefined ? String(args.path) : '.';
        const rootAbs = ctx.container.policy.path.resolveSafe(target, ctx.projectRoot);
        if (!existsSync(rootAbs)) return { ok: false, error: `Directory does not exist: ${target}` };
        if (!statSync(rootAbs).isDirectory()) return { ok: false, error: `Not a directory: ${target}` };
        const max = Number(args.maxEntries ?? 1000);
        const recursive = args.recursive === true;
        const entries: Array<{ path: string; type: 'file' | 'dir'; size: number }> = [];
        const skippedUnsafe: Array<{ path: string; reason: 'symlink' | 'special' | 'path_escape' }> = [];
        const unreadDirectories: string[] = [];
        let truncated = false;

        const normalizedRelative = (abs: string): string =>
          relative(ctx.projectRoot, abs).split(sep).join('/');

        const walk = (dir: string): boolean => {
          if (truncated) return true;
          let names: string[];
          try {
            // Re-validate immediately before every directory traversal. This
            // prevents ordinary nested symlink escapes; lstat below ensures we
            // never intentionally follow a symlink entry.
            ctx.container.policy.path.resolveSafe(dir, ctx.projectRoot);
            names = readdirSync(dir).sort();
          } catch {
            return false;
          }
          for (const name of names) {
            if (entries.length >= max) {
              truncated = true;
              break;
            }
            const abs = join(dir, name);
            const rel = normalizedRelative(abs);
            // Skip anything the path policy denies (secrets, node_modules, .git internals).
            if (ctx.container.policy.path.isDenied(abs, ctx.projectRoot)) continue;
            let st;
            try {
              st = lstatSync(abs);
            } catch {
              continue;
            }
            if (st.isSymbolicLink()) {
              skippedUnsafe.push({ path: rel, reason: 'symlink' });
              continue;
            }
            if (!st.isDirectory() && !st.isFile()) {
              skippedUnsafe.push({ path: rel, reason: 'special' });
              continue;
            }
            try {
              ctx.container.policy.path.resolveSafe(abs, ctx.projectRoot);
            } catch {
              skippedUnsafe.push({ path: rel, reason: 'path_escape' });
              continue;
            }
            const isDir = st.isDirectory();
            entries.push({
              path: rel,
              type: isDir ? 'dir' : 'file',
              size: isDir ? 0 : st.size,
            });
            if (recursive && isDir && !walk(abs)) unreadDirectories.push(rel);
          }
          return true;
        };
        if (!walk(rootAbs)) return { ok: false, error: 'Unable to read the requested directory.' };

        return {
          ok: true,
          data: {
            path: relative(ctx.projectRoot, rootAbs).split(sep).join('/') || '.',
            recursive,
            count: entries.length,
            truncated,
            skippedUnsafe,
            ...(unreadDirectories.length ? { unreadDirectories } : {}),
            entries,
          },
        };
      },
    }),

    defineTool({
      name: 'file_delete',
      description: 'Delete a file within the workspace. Managed Linux supports regular single-link leaves only. Requires approval by default.',
      group: 'file',
      mutates: true,
      inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
      handler: async (args, ctx) => {
        if (ctx.control?.workspaceAttachment && supportsWorkspaceRootHandlePlatform()) {
          return managedFileDelete(args, ctx);
        }
        const abs = ctx.container.policy.path.resolveSafe(String(args.path), ctx.projectRoot);
        if (!existsSync(abs)) return { ok: false, error: 'File does not exist.' };
        try {
          captureUndoSnapshot({
            projectRoot: ctx.projectRoot,
            targetAbsPath: abs,
            kind: 'delete',
            tool: 'file_delete',
            actorId: ctx.control?.principal?.id,
          });
        } catch {
          /* best-effort undo vault capture */
        }
        unlinkSync(abs);
        return { ok: true, data: { deleted: String(args.path) } };
      },
    }),
  ];
}
