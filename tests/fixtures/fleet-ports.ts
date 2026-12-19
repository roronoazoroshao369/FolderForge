import { once } from 'node:events';
import { createServer, type AddressInfo } from 'node:net';

/** Keep the kernel-assigned port occupied throughout the callback. */
export async function withLoopbackListener<T>(use: (port: number) => Promise<T>): Promise<T> {
  const server = createServer(socket => socket.destroy());
  server.listen({ host: '127.0.0.1', port: 0, exclusive: true });
  await once(server, 'listening');
  try {
    return await use((server.address() as AddressInfo).port);
  } finally {
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
}

/** Reserve both together so the kernel cannot return the same port twice. */
export function stoppedFleetPorts(): Promise<[number, number]> {
  return withLoopbackListener(first =>
    withLoopbackListener(async second => [first, second] as [number, number]));
}
