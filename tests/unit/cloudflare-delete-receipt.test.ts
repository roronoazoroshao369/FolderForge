import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import { makeCloudflareClient } from '../../src/cloudflare/api-client.js';

describe('Cloudflare provider deletion receipt', () => {
  it('requires an exact positive provider acknowledgment, not just an HTTP success', async () => {
    const replies = [
      '<html>proxy error</html>',
      JSON.stringify({ result: { id: 'dns-id' } }),
      JSON.stringify({ success: true, result: { id: 'other-id' } }),
      JSON.stringify({ success: true, result: { id: 'dns-id' } }),
      JSON.stringify({ success: true, result: { id: 'tunnel-id', account_tag: 'other-account' } }),
      JSON.stringify({ success: true, result: { id: 'tunnel-id', account_tag: 'account-id' } }),
    ];
    const requests: string[] = [];
    const server = createServer((req, res) => {
      requests.push((req.method ?? '') + ' ' + req.url);
      res.end(replies.shift());
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    try {
      const port = (server.address() as AddressInfo).port;
      const client = makeCloudflareClient('fixture-token', { baseUrl: `http://127.0.0.1:${port}` });
      await expect(client.deleteDnsRecord('zone-id', 'dns-id')).rejects.toThrow(/acknowledge/i);
      await expect(client.deleteDnsRecord('zone-id', 'dns-id')).rejects.toThrow(/acknowledge/i);
      await expect(client.deleteDnsRecord('zone-id', 'dns-id')).rejects.toThrow(/acknowledge/i);
      await expect(client.deleteDnsRecord('zone-id', 'dns-id')).resolves.toBeUndefined();
      await expect(client.deleteTunnel('account-id', 'tunnel-id')).rejects.toThrow(/acknowledge/i);
      await expect(client.deleteTunnel('account-id', 'tunnel-id')).resolves.toBeUndefined();
      expect(requests).toEqual([
        ...Array(4).fill('DELETE /zones/zone-id/dns_records/dns-id'),
        ...Array(2).fill('DELETE /accounts/account-id/cfd_tunnel/tunnel-id'),
      ]);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
  });
});
