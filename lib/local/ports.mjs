import { once } from 'node:events';

export const defaultApiPort = 9190;

export async function listenOnLoopback(server, firstPort = 0) {
  const lastPort = Math.min(firstPort + 99, 65535);
  for (let port = firstPort; port <= lastPort; port++) {
    server.listen(port, '127.0.0.1');
    try {
      await once(server, 'listening');
      return server.address().port;
    } catch (error) {
      if (error.code !== 'EADDRINUSE' || firstPort === 0) throw error;
    }
  }
  throw new Error('No free loopback API port between ' + firstPort + ' and ' + lastPort + '. Choose another --port.');
}
