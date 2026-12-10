import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { CallToolResultSchema, type CallToolResult } from '@modelcontextprotocol/sdk/types.js';

type Tool = 'game_run_project' | 'game_screenshot' | 'game_input_action' | 'artifact_get' | 'game_stop_project';
type Stage = 'before' | 'after';
type Frame = { id: string; bytes: Buffer };
const ACTION = 'fixture_move_right';
const SIG = Buffer.from('89504e470d0a1a0a', 'hex');

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function receipt(result: CallToolResult, rich = false, mutation = false): Record<string, unknown> {
  const first = result.content[0];
  if (result.isError || result.content.length !== (rich ? 2 : 1) ||
      first?.type !== 'text' || first.text.length > 8192) throw new Error('Invalid SDK tool receipt');
  let value: unknown;
  try { value = JSON.parse(first.text); } catch { throw new Error('Invalid SDK receipt JSON'); }
  const payload = record(value);
  if (mutation && (payload.execution !== 'executed' || typeof payload.operationId !== 'string' ||
      !/^op_[0-9a-f]{24}$/.test(payload.operationId))) throw new Error('Missing executed mutation receipt');
  return record(payload.data);
}

function frame(result: CallToolResult, retrieved = false): Frame {
  const data = receipt(result, true);
  const artifact = record(data.artifact);
  const image = result.content[1];
  if (image?.type !== 'image' || image.mimeType !== 'image/png' || !image.data.length ||
      image.data.length > 4096 || (retrieved && data.inline !== true)) throw new Error('Invalid inline tile image');
  const bytes = Buffer.from(image.data, 'base64');
  if (bytes.length < 24 || bytes.toString('base64') !== image.data || !bytes.subarray(0, 8).equals(SIG) ||
      bytes.readUInt32BE(16) !== 8 || bytes.readUInt32BE(20) !== 5) throw new Error('Invalid 8x5 tile PNG');
  const hash = createHash('sha256').update(bytes).digest('hex');
  if (artifact.id !== 'art_' + hash || artifact.sha256 !== hash || artifact.bytes !== bytes.length ||
      artifact.width !== 8 || artifact.height !== 5 || artifact.sourceTool !== 'game_screenshot' ||
      artifact.mimeType !== 'image/png') throw new Error('Tile artifact receipt does not match PNG');
  return { id: artifact.id as string, bytes };
}

// Preserve the primary failure if release or stop also fails.
async function withCleanup<T>(work: () => Promise<T>, cleanup: () => Promise<void>): Promise<T> {
  const errors: unknown[] = [];
  let output!: T;
  try { output = await work(); } catch (error) { errors.push(error); }
  finally { try { await cleanup(); } catch (error) { errors.push(error); } }
  if (errors.length > 1) throw new AggregateError(errors, 'Tile operation and cleanup both failed');
  if (errors.length) throw errors[0];
  return output;
}

/**
 * Only five public tools, through one already authenticated SDK client whose workspace is the fixed tile project.
 * The owner must supply a fresh private manager, return its sole running ID (throw on ambiguity), and drain it
 * unconditionally, even on lost launch replies. A stop receipt indicates a request, not observed child exit.
 */
export async function verifyManagedSdkGameFlow(
  client: Pick<Client, 'callTool'>,
  ownedRunningSessionId: () => string | undefined,
  check: (stage: Stage, bytes: Buffer) => void,
  runtimePort: number,
): Promise<{ sessionId: string; beforeId: string; afterId: string }> {
  if (!Number.isSafeInteger(runtimePort) || runtimePort < 1024 || runtimePort > 65535 || runtimePort === 9090 ||
      ownedRunningSessionId() !== undefined) throw new Error('Expected a fresh private tile fixture');

  const phase = AbortSignal.timeout(20_000);
  let sessionId: string;
  const call = async (name: Tool, args: Record<string, unknown>, signal = phase): Promise<CallToolResult> => {
    if (name !== 'game_run_project' && ownedRunningSessionId() !== sessionId) {
      throw new Error('Managed tile session no longer matches its owner');
    }
    signal.throwIfAborted();
    try {
      const raw = await client.callTool({ name, arguments: args }, CallToolResultSchema, { timeout: 2_000, signal });
      return CallToolResultSchema.parse(raw);
    } catch { throw new Error(name + ' did not return a valid SDK reply'); }
  };

  // Never guess a process ID or select another running process from a failed launch.
  try {
    const run = receipt(await call('game_run_project', {}), false, true);
    if (run.mode !== 'run' || run.status !== 'running' || typeof run.sessionId !== 'string' ||
        !/^proc_[0-9a-f]{8}$/.test(run.sessionId) || run.sessionId !== ownedRunningSessionId()) {
      throw new Error('Unmatched launch');
    }
    sessionId = run.sessionId;
  } catch {
    throw new Error('Managed launch unresolved; fixture owner must drain its private manager');
  }

  const capture = async (stage: Stage, initial?: Frame): Promise<Frame> => {
    const notReady = 'Godot screenshot unavailable: No running Godot game found on 127.0.0.1:' + runtimePort +
      '. Start the game with the FolderForge runtime bridge autoload enabled, then retry.. This operation requires the updated runtime bridge.';
    const attempts = stage === 'before' ? 48 : 12;
    for (let i = 0; i < attempts; i++) {
      const result = await call('game_screenshot', {});
      const first = result.content[0];
      if (!(stage === 'before' && result.isError && result.content.length === 1 &&
            first?.type === 'text' && first.text === notReady)) {
        const current = frame(result);
        // The only permissible stale frame after a successful press is the already verified initial PNG.
        if (!initial || !current.bytes.equals(initial.bytes)) {
          check(stage, current.bytes);
          return current;
        }
      }
      if (i + 1 < attempts) await delay(stage === 'before' ? 200 : 50, undefined, { signal: phase });
    }
    throw new Error('Timed out waiting for the ' + stage + ' tile screenshot');
  };
  const input = async (pressed: boolean) => {
    const data = receipt(await call('game_input_action', { action: ACTION, pressed },
      pressed ? phase : AbortSignal.timeout(2_500)), false, true);
    if (data.action !== ACTION || data.pressed !== pressed) throw new Error('Unmatched tile input acknowledgement');
  };

  return withCleanup(async () => {
    const before = await capture('before');
    // Release even if the press reply was lost. Never re-dispatch the press or switch ownership.
    const after = await withCleanup(async () => {
      await input(true);
      return capture('after', before);
    }, () => input(false));
    for (const [stage, original] of [['before', before], ['after', after]] as const) {
      const stored = frame(await call('artifact_get', { id: original.id, includeContent: true }), true);
      if (stored.id !== original.id || !stored.bytes.equals(original.bytes)) throw new Error('Retrieved the wrong tile artifact');
      check(stage, stored.bytes);
    }
    return { sessionId, beforeId: before.id, afterId: after.id };
  }, async () => {
    const stopped = receipt(await call('game_stop_project', { sessionId }, AbortSignal.timeout(2_500)), false, true);
    if (stopped.sessionId !== sessionId || (stopped.status !== 'killed' && stopped.status !== 'exited')) {
      throw new Error('Unmatched managed stop acknowledgement');
    }
  });
}
