import { createHash } from 'node:crypto';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { PNG } from 'pngjs';
import { describe, expect, it } from 'vitest';
import { verifyManagedSdkGameFlow } from '../integration/godot-managed-sdk-game-flow.js';

const sessionId = 'proc_cafe1234';
const port = 43171;
const operationId = 'op_' + '1'.repeat(24);
function result(data: unknown, mutation = false): CallToolResult {
  return { content: [{ type: 'text', text: JSON.stringify({ data, ...(mutation ? { operationId, execution: 'executed' } : {}) }) }] };
}
function png(x: number) {
  const image = new PNG({ width: 8, height: 5 });
  image.data.fill(255);
  image.data[(8 + x) * 4] = 0;
  return PNG.sync.write(image);
}
function picture(bytes: Buffer, inline = false): CallToolResult {
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const receipt = result({ artifact: { id: 'art_' + sha256, sha256, bytes: bytes.length, width: 8, height: 5,
    mimeType: 'image/png', sourceTool: 'game_screenshot' }, ...(inline ? { inline: true } : {}) });
  receipt.content.push({ type: 'image', mimeType: 'image/png', data: bytes.toString('base64') });
  return receipt;
}
const before = png(1), after = png(5);
const id = (bytes: Buffer) => 'art_' + createHash('sha256').update(bytes).digest('hex');
const beforeId = id(before), afterId = id(after);
const notReady = 'Godot screenshot unavailable: No running Godot game found on 127.0.0.1:43171. Start the game with the FolderForge runtime bridge autoload enabled, then retry.. This operation requires the updated runtime bridge.';

type Case = 'ok' | 'lostPress' | 'wrongLaunch' | 'wrongArtifact' | 'denied';
function scenario(variant: Case) {
  let owner: string | undefined;
  let n = 0;
  const calls: Array<[string, Record<string, unknown>]> = [];
  const client: Pick<Client, 'callTool'> = {
    async callTool({ name, arguments: args = {} }, _schema, opts) {
      expect(opts?.timeout).toBe(2_000);
      expect(opts?.signal).toBeDefined();
      calls.push([name, args]);
      switch (name) {
        case 'game_run_project':
          owner = sessionId;
          return result({ sessionId: variant === 'wrongLaunch' ? 'proc_deadbeef' : owner, mode: 'run', status: 'running' }, true);
        case 'game_stop_project':
          return result({ sessionId: args.sessionId, status: 'killed' }, true);
        case 'game_screenshot':
          if (variant === 'denied') return { isError: true, content: [{ type: 'text', text: 'Permission denied' }] };
          if (variant === 'ok' && n++ === 0) return { isError: true, content: [{ type: 'text', text: notReady }] };
          if (variant !== 'ok') n++;
          return picture(n <= (variant === 'ok' ? 3 : 1) ? before : after);
        case 'game_input_action':
          if (variant === 'lostPress' && args.pressed) throw new Error('lost reply');
          return result(args, true);
        case 'artifact_get':
          return picture(variant === 'wrongArtifact' || args.id === afterId ? after : before, true);
        default: throw new Error('Unexpected tool');
      }
    },
  };
  const checks: string[] = [];
  const run = () => verifyManagedSdkGameFlow(client, () => owner, (stage, bytes) => {
    expect(bytes.equals(stage === 'before' ? before : after)).toBe(true);
    checks.push(stage);
  }, port);
  return { run, calls, checks };
}

describe('managed tile SDK flow (scripted receipts; no Godot, server, socket or native evidence)', () => {
  it('uses one launch; retries only cold startup or the unchanged frame; retrieves the two actual artifact IDs', async () => {
    const f = scenario('ok');
    await expect(f.run()).resolves.toEqual({ sessionId, beforeId, afterId });
    expect(f.calls).toEqual([
      ['game_run_project', {}], ['game_screenshot', {}], ['game_screenshot', {}],
      ['game_input_action', { action: 'fixture_move_right', pressed: true }],
      ['game_screenshot', {}], ['game_screenshot', {}], ['game_input_action', { action: 'fixture_move_right', pressed: false }],
      ['artifact_get', { id: beforeId, includeContent: true }], ['artifact_get', { id: afterId, includeContent: true }],
      ['game_stop_project', { sessionId }],
    ]);
    expect(f.checks).toEqual(['before', 'after', 'before', 'after']);
  });

  it('releases a possibly-dispatched press and stops exactly its own game without retrying the press', async () => {
    const f = scenario('lostPress');
    await expect(f.run()).rejects.toThrow('game_input_action did not return');
    expect(f.calls.slice(2)).toEqual([
      ['game_input_action', { action: 'fixture_move_right', pressed: true }],
      ['game_input_action', { action: 'fixture_move_right', pressed: false }],
      ['game_stop_project', { sessionId }],
    ]);
  });

  it('leaves ambiguous launch cleanup to the private owner and never acts on an unverified ID', async () => {
    const f = scenario('wrongLaunch');
    await expect(f.run()).rejects.toThrow('fixture owner must drain');
    expect(f.calls).toEqual([['game_run_project', {}]]);
  });

  it('rejects an independently valid but swapped retrieved image', async () => {
    const f = scenario('wrongArtifact');
    await expect(f.run()).rejects.toThrow('Retrieved the wrong tile artifact');
    expect(f.calls.at(-1)).toEqual(['game_stop_project', { sessionId }]);
  });

  it('never retries an SDK denial as startup lag', async () => {
    const f = scenario('denied');
    await expect(f.run()).rejects.toThrow('Invalid SDK tool receipt');
    expect(f.calls).toEqual([['game_run_project', {}], ['game_screenshot', {}], ['game_stop_project', { sessionId }]]);
  });
});
