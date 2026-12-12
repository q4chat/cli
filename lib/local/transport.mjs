import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { localSignal } from './system.mjs';
import { sourceUrl } from './catalog.mjs';

const artifactDomains = ['huggingface.co', 'hf.co', 'hf-mirror.com', 'modelscope.cn', 'modelscope.net', 'aliyuncs.com'];

// aria2 owns staging, ranges, checksums, resuming and concurrency. Use Node's
// HTTPS transport for the pinned upstream objects on Macs with different TLS stacks.
export async function upstream(start, headers, method, signal) {
  let url = new URL(start);
  for (let redirects = 0; redirects <= 6; redirects++) {
    if (url.protocol !== 'https:' || url.port || url.username || url.password ||
        !artifactDomains.some(domain => url.hostname === domain || url.hostname.endsWith('.' + domain))) {
      throw new Error('Expected an HTTPS URL on a supported model artifact host.');
    }
    const response = await fetch(url, { method, headers, signal, redirect: 'manual' });
    if (![301, 302, 303, 307, 308].includes(response.status)) return response;
    await response.body?.cancel();
    const next = response.headers.get('location');
    if (!next) break;
    url = new URL(next, url);
  }
  throw new Error('Artifact redirect limit reached.');
}

export async function withArtifactTransport(files, source, work) {
  const token = randomUUID();
  const paths = new Map(files.map((file, index) => ['/' + token + '/' + index, file]));
  const server = createServer(async (request, response) => {
    const file = paths.get(request.url);
    const range = request.headers.range;
    if (!file || !['GET', 'HEAD'].includes(request.method) || (range && !/^bytes=\d+-\d*$/.test(range))) {
      response.writeHead(404).end();
      return;
    }

    const controller = new AbortController();
    response.on('close', () => controller.abort());
    const signal = AbortSignal.any([controller.signal, localSignal]);
    try {
      const remote = await upstream(sourceUrl(file, source), { 'Accept-Encoding': 'identity', ...(range ? { Range: range } : {}) },
        request.method, signal);
      if (!remote.ok || range && remote.status !== 206 ||
          remote.headers.get('content-encoding') && remote.headers.get('content-encoding') !== 'identity') {
        await remote.body?.cancel();
        response.writeHead(remote.status === 416 ? 416 : 502).end();
        return;
      }
      const headers = {};
      for (const name of ['content-length', 'content-range', 'accept-ranges', 'etag', 'last-modified']) {
        const value = remote.headers.get(name);
        if (value) headers[name] = value;
      }
      if (range) {
        const partial = headers['content-range']?.match(/^bytes (\d+)-(\d+)\/(\d+)$/);
        const requested = range.match(/^bytes=(\d+)-(\d*)$/);
        if (!partial || Number(partial[1]) !== Number(requested[1]) || Number(partial[3]) !== file.bytes ||
            (requested[2] && Number(partial[2]) !== Number(requested[2]))) {
          await remote.body?.cancel();
          response.writeHead(502).end();
          return;
        }
      } else if (headers['content-length'] && Number(headers['content-length']) !== file.bytes) {
        await remote.body?.cancel();
        response.writeHead(502).end();
        return;
      }
      response.writeHead(remote.status, headers);
      if (remote.body && request.method !== 'HEAD') await pipeline(Readable.fromWeb(remote.body), response, { signal });
      else response.end();
    } catch {
      if (!response.destroyed && !response.headersSent) response.writeHead(502).end();
      else if (!response.destroyed) response.destroy();
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const prefix = 'http://127.0.0.1:' + server.address().port + '/' + token + '/';
  try { return await work(files.map((_, index) => prefix + index)); }
  finally {
    await new Promise(resolve => {
      server.close(resolve);
      server.closeAllConnections();
    });
  }
}
