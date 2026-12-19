#!/usr/bin/env node
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const mode = process.argv[2] ?? 'success';
const auxiliaryFile = process.argv[3];
const failUntil = Number(process.argv[4] ?? 0);
let launchCount = 0;

if (auxiliaryFile && mode === 'initialize-timeout') {
  writeFileSync(auxiliaryFile, String(process.pid), 'utf8');
}

if (auxiliaryFile && ['count-starts', 'slow-initialize-counted', 'initialize-fail-until'].includes(mode)) {
  launchCount = existsSync(auxiliaryFile)
    ? Number(readFileSync(auxiliaryFile, 'utf8')) + 1
    : 1;
  writeFileSync(auxiliaryFile, String(launchCount), 'utf8');
}

if (mode === 'initialize-fail-until' && launchCount <= failUntil) {
  process.stderr.write(`transient initialize failure ${launchCount}/${failUntil}\n`);
  process.exit(1);
}

let catalogRevision = 1;
let listCount = 0;
let pingAnswered = false;
const cancelledIds = new Set();

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function initialize(id, params) {
  const protocolVersion = mode === 'unsupported-protocol'
    ? '2099-01-01'
    : mode === 'legacy-protocol'
      ? '2024-11-05'
      : params?.protocolVersion;
  const listChanged =
    mode === 'list-change' ||
    mode === 'list-change-delayed' ||
    mode === 'list-change-invalid-refresh';
  send({
    jsonrpc: '2.0',
    id,
    result: {
      protocolVersion,
      capabilities: { tools: listChanged ? { listChanged: true } : {} },
      serverInfo: { name: 'diagnostic-fixture', version: '1.0.0' },
    },
  });
}

function tool(name) {
  return {
    name,
    description: `${name} tool.`,
    inputSchema: {
      type: 'object',
      properties: { text: { type: 'string' } },
    },
  };
}

function callResult(id, text) {
  send({
    jsonrpc: '2.0',
    id,
    result: { content: [{ type: 'text', text: String(text) }] },
  });
}

function recordCancellation(requestId) {
  cancelledIds.add(requestId);
  if (auxiliaryFile && mode === 'cancel-call') {
    writeFileSync(auxiliaryFile, JSON.stringify([...cancelledIds]), 'utf8');
  }
}

if (mode === 'exit-before-init') {
  process.stderr.write('Playwright adapter boot failed: invalid adapter arguments\n');
  process.exit(1);
}

if (mode === 'stderr-flood-exit') {
  process.stderr.write(`${'x'.repeat(24 * 1024)}\nOPENAI_API_KEY=sk-${'a'.repeat(32)}\n`);
  process.exit(1);
}

const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
lines.on('line', (line) => {
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return;
  }

  if (mode === 'malformed') {
    process.stdout.write('this is not json-rpc\n');
    return;
  }

  if (message.method === 'notifications/cancelled') {
    recordCancellation(message.params?.requestId);
    return;
  }

  if (message.id === 'server-ping-1' && message.method === undefined) {
    pingAnswered = Boolean(message.result && typeof message.result === 'object');
    return;
  }

  if (message.method === 'initialize') {
    if (mode === 'initialize-timeout') return;
    if (mode === 'stdout-no-newline-flood') {
      process.stdout.write('x'.repeat(4096));
      return;
    }
    if (mode === 'oversized-jsonrpc-line') {
      send({
        jsonrpc: '2.0',
        id: message.id,
        result: {
          protocolVersion: message.params?.protocolVersion,
          capabilities: {},
          serverInfo: { name: 'diagnostic-fixture', version: '1.0.0' },
          padding: 'x'.repeat(4096),
        },
      });
      return;
    }
    if (mode === 'slow-initialize-counted') {
      setTimeout(() => initialize(message.id, message.params), 50);
      return;
    }
    initialize(message.id, message.params);
    return;
  }

  if (message.method === 'ping') {
    if (mode === 'ignore-ping') return;
    send({ jsonrpc: '2.0', id: message.id, result: {} });
    return;
  }

  if (message.method === 'notifications/initialized') {
    if (mode === 'server-ping') {
      send({ jsonrpc: '2.0', id: 'server-ping-1', method: 'ping', params: {} });
    }
    if (mode === 'malformed-notification') {
      send({ jsonrpc: '2.0', method: 'notifications/unknown', params: 'invalid-but-ignorable' });
    }
    return;
  }

  if (message.method === 'tools/list') {
    if (mode === 'tools-list-timeout') return;
    if (mode === 'invalid-tools-list') {
      send({ jsonrpc: '2.0', id: message.id, result: {} });
      return;
    }
    if (mode === 'invalid-jsonrpc-response') {
      send({ jsonrpc: '1.0', id: message.id, result: { tools: [tool('bad-version')] } });
      return;
    }
    if (mode === 'server-ping') {
      const replyWhenReady = (remaining) => {
        if (pingAnswered || remaining <= 0) {
          send({
            jsonrpc: '2.0',
            id: message.id,
            result: { tools: [tool(pingAnswered ? 'ping-ok' : 'ping-missed')] },
          });
          return;
        }
        setTimeout(() => replyWhenReady(remaining - 1), 5);
      };
      replyWhenReady(20);
      return;
    }
    if (mode === 'paginated-tools') {
      const cursor = message.params?.cursor;
      if (cursor === undefined) {
        send({ jsonrpc: '2.0', id: message.id, result: { tools: [tool('page-one')], nextCursor: 'page-2' } });
      } else if (cursor === 'page-2') {
        send({ jsonrpc: '2.0', id: message.id, result: { tools: [tool('page-two')], nextCursor: 'page-3' } });
      } else if (cursor === 'page-3') {
        send({ jsonrpc: '2.0', id: message.id, result: { tools: [tool('page-three')] } });
      } else {
        send({ jsonrpc: '2.0', id: message.id, result: { tools: [] } });
      }
      return;
    }
    if (mode === 'large-tool-catalog' || mode === 'large-page-catalog' || mode === 'infinite-pagination') {
      const page = Number(message.params?.cursor ?? 0);
      const perPage = mode === 'large-tool-catalog' ? 1001 : 1;
      const pages = mode === 'large-tool-catalog' ? 10 : 1001;
      const result = {
        tools: Array.from({ length: perPage }, (_, index) => tool(`tool-${page}-${index}`)),
        ...(mode === 'infinite-pagination' || page + 1 < pages ? { nextCursor: String(page + 1) } : {}),
      };
      send({ jsonrpc: '2.0', id: message.id, result });
      return;
    }
    if (mode === 'pagination-cycle') {
      send({
        jsonrpc: '2.0',
        id: message.id,
        result: { tools: [tool(`cycle-${listCount += 1}`)], nextCursor: 'repeat' },
      });
      return;
    }
    if (
      mode === 'list-change' ||
      mode === 'list-change-delayed' ||
      mode === 'list-change-invalid-refresh' ||
      mode === 'unadvertised-list-change'
    ) {
      listCount += 1;
      if (mode === 'list-change-invalid-refresh' && listCount > 1) {
        send({ jsonrpc: '2.0', id: message.id, result: {} });
        return;
      }
      send({
        jsonrpc: '2.0',
        id: message.id,
        result: { tools: [tool(`echo-v${catalogRevision}`)] },
      });
      if (listCount === 1) {
        catalogRevision = 2;
        setTimeout(() => {
          send({ jsonrpc: '2.0', method: 'notifications/tools/list_changed', params: {} });
        }, mode === 'list-change-delayed' || mode === 'list-change-invalid-refresh' ? 100 : 10);
      }
      return;
    }
    send({
      jsonrpc: '2.0',
      id: message.id,
      result: { tools: [tool('echo')] },
    });
    return;
  }

  if (message.method === 'tools/call') {
    const name = String(message.params?.name ?? '');
    const args = message.params?.arguments ?? {};

    if (mode === 'crash-after-ready') {
      process.stderr.write('runtime browser crash\n');
      process.exit(7);
    }
    if (mode === 'crash-once' && auxiliaryFile && !existsSync(auxiliaryFile)) {
      writeFileSync(auxiliaryFile, 'crashed', 'utf8');
      process.stderr.write('runtime one-shot crash\n');
      process.exit(7);
    }
    if (mode === 'concurrent-calls') {
      const delayMs = Number(args.delayMs ?? 0);
      setTimeout(() => {
        if (name === 'fail') {
          send({
            jsonrpc: '2.0',
            id: message.id,
            error: {
              code: -32001,
              message: 'deliberate request failure',
              data: { tool: name },
            },
          });
          return;
        }
        callResult(message.id, args.text ?? name);
      }, delayMs);
      return;
    }
    if (mode === 'cancel-call') {
      if (name === 'cancel_status') {
        callResult(message.id, JSON.stringify([...cancelledIds]));
        return;
      }
      if (name === 'slow') {
        setTimeout(() => callResult(message.id, args.text ?? 'late-response'), 120);
        return;
      }
      callResult(message.id, args.text ?? name);
      return;
    }
    if (mode === 'delayed-call') {
      setTimeout(() => callResult(message.id, args.text ?? name), 150);
      return;
    }

    callResult(message.id, args.text ?? '');
  }
});
