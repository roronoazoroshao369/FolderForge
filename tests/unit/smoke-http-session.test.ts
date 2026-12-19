import { once } from 'node:events';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, it } from 'vitest';

// Keep the release runner's other lanes (audit and command) out of this fixture.
const entry = pathToFileURL(join(process.cwd(), 'scripts/smoke-http.mjs')).href;
const { verifyReadSession } = await import(entry);
const key = 'fixture-key';
const session = 'fixture-session';
const instance = 'fixture-instance';
const version = '2024-11-05';

async function exercise(fault = '') {
  const calls: string[] = [];
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const packet = raw ? JSON.parse(raw) : {};
    const method = req.method === 'DELETE' ? 'DELETE' : packet.method;
    calls.push(method);
    const init = method === 'initialize';
    if (req.headers['x-api-key'] !== key || (init ? req.headers['mcp-session-id'] !== undefined :
      req.headers['mcp-session-id'] !== session || req.headers['mcp-protocol-version'] !== version)) {
      res.writeHead(400).end();
      return;
    }
    if (fault !== 'unidentified') res.setHeader('x-folderforge-instance-id', fault === 'instance' && !init ? 'different' : instance);
    if (method === 'DELETE') {
      res.writeHead(fault === 'delete' || fault === 'both' ? 500 : 200).end();
      return;
    }
    if (method === 'notifications/initialized') {
      res.writeHead('id' in packet || fault === 'notification' || fault === 'both' ? 400 : 202).end();
      return;
    }
    if (!(init && fault === 'missing')) {
      res.setHeader('mcp-session-id', fault === 'replacement' && !init ? 'different' : session);
    }
    const id = (fault === 'id' && !init) || (fault === 'init-id' && init) ? 'unrelated' : packet.id;
    let result;
    if (init) result = { protocolVersion: version, serverInfo: { version: '1.0.0' } };
    else if (method === 'tools/list') result = { tools: [{ name: fault === 'catalog' ? 'other' : 'file_read' }] };
    else if (method === 'tools/call' && packet.params.name === 'file_read' && packet.params.arguments.path === 'README.md') {
      result = { content: [{ type: 'text', text: JSON.stringify({ data: {
        content: fault === 'read' ? 'not folderforge release smoke' : 'folderforge release smoke\n',
      } }) }] };
    }
    const message = JSON.stringify({ jsonrpc: '2.0', id, result });
    if (method === 'tools/list') res.writeHead(200, { 'content-type': 'text/event-stream' }).end('data: ' + message + '\n\n');
    else res.writeHead(200, { 'content-type': 'application/json' }).end(message);
  });
  server.listen(0, '127.0.0.1');
  try {
    await once(server, 'listening');
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('Loopback port unavailable');
    const result = await verifyReadSession('http://127.0.0.1:' + addr.port + '/mcp', key, '1.0.0')
      .catch((err: Error) => err);
    return { calls, result };
  } finally {
    await new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); });
  }
}

it('keeps discovery and the read in the initialized HTTP smoke session, then retires it', async () => {
  const { calls, result } = await exercise();
  expect(calls).toEqual(['initialize', 'notifications/initialized', 'tools/list', 'tools/call', 'DELETE']);
  expect(result).toEqual({ tools: [{ name: 'file_read' }] });
});

it.each(['missing', 'unidentified', 'init-id', 'instance', 'both', 'notification', 'replacement', 'id', 'catalog', 'read', 'delete'])(
  'fails rather than accepting a broken smoke session: %s', async fault => {
    const { calls, result } = await exercise(fault);
    expect(result).toBeInstanceOf(Error);
    for (const marker of [key, session, instance]) expect(result.message).not.toContain(marker);
    if (fault === 'both') expect(result.message).toContain('HTTP 400 for notifications/initialized');
    // Do not send DELETE for an uncorrelated initialize response.
    if (fault === 'missing' || fault === 'init-id') expect(calls).toEqual(['initialize']);
    else expect(calls.at(-1)).toBe('DELETE');
    if (!['read', 'delete'].includes(fault)) expect(calls).not.toContain('tools/call');
  },
);
