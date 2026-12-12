import { spawn } from 'node:child_process';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const assets = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/chat.css': ['chat.css', 'text/css; charset=utf-8'],
  '/chat.js': ['chat.js', 'text/javascript; charset=utf-8'],
};

function json(response, status, value) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify(value));
}

function matchesToken(value, token) {
  const input = Buffer.from(typeof value === 'string' ? value : '', 'utf8');
  return input.length === token.length && timingSafeEqual(input, token);
}

async function messagesFrom(request) {
  const limit = 128 * 1024;
  const chunks = [];
  let bytes = 0;
  for await (const chunk of request) {
    bytes += chunk.length;
    if (bytes > limit) throw new Error('Conversation exceeds the local request size limit.');
    chunks.push(chunk);
  }
  const { messages } = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  if (!Array.isArray(messages) || messages.length === 0 || messages.length > 64 ||
      !messages.every(message => message && ['user', 'assistant'].includes(message.role) &&
        typeof message.content === 'string' && message.content.length <= 32_000) ||
      messages.at(-1).role !== 'user') {
    throw new Error('Enter a message or start a new chat.');
  }
  return messages.map(({ role, content }) => ({ role, content }));
}

export async function startLocalWeb({ endpoint, key, model, signal, completionOptions = {} }) {
  const target = new URL(endpoint + '/chat/completions');
  if (target.protocol !== 'http:' || target.hostname !== '127.0.0.1' || target.username || target.password ||
      target.pathname !== '/v1/chat/completions' || target.search || target.hash) {
    throw new Error('Local Web Chat requires a loopback inference endpoint.');
  }
  const secret = randomBytes(32).toString('base64url');
  const token = Buffer.from(secret);
  let host;
  const server = createServer(async (request, response) => {
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('Referrer-Policy', 'no-referrer');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('X-Frame-Options', 'DENY');
    response.setHeader('Content-Security-Policy',
      "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'");
    if (request.headers.host !== host) return json(response, 403, { error: 'Open the loopback URL printed by q4chat.' });
    const path = request.url;
    if (request.method === 'GET' && Object.hasOwn(assets, path)) {
      const [file, type] = assets[path];
      try {
        const body = await readFile(new URL('./web/' + file, import.meta.url));
        response.writeHead(200, { 'Content-Type': type }).end(body);
      } catch {
        json(response, 500, { error: 'Local Web Chat files are unavailable.' });
      }
      return;
    }
    if (request.method !== 'POST' || !['/session', '/key', '/chat'].includes(path)) {
      return json(response, 404, { error: 'Not found.' });
    }
    if (request.headers.origin !== 'http://' + host || !matchesToken(request.headers['x-q4chat-session'], token)) {
      return json(response, 403, { error: 'Reopen the private Web Chat link from q4chat.' });
    }
    if (path === '/session') return json(response, 200, { baseUrl: endpoint, model });
    if (path === '/key') return json(response, 200, { key });
    if (request.headers['content-type'] !== 'application/json') {
      return json(response, 415, { error: 'Expected JSON.' });
    }
    const disconnected = new AbortController();
    response.once('close', () => disconnected.abort());
    const stop = AbortSignal.any([signal, disconnected.signal, AbortSignal.timeout(300_000)]);
    let messages;
    try {
      messages = await messagesFrom(request);
    } catch (error) {
      if (!response.destroyed) json(response, 400, { error: error.message });
      return;
    }
    try {
      const remote = await fetch(target, {
        method: 'POST',
        redirect: 'error',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key },
        body: JSON.stringify({ model, messages, stream: true, max_tokens: 512, ...completionOptions }),
        signal: stop,
      });
      const type = remote.headers.get('content-type') || '';
      if (!remote.ok || !remote.body || !type.includes('text/event-stream')) {
        const detail = await remote.json().catch(() => null);
        return json(response, remote.ok ? 502 : remote.status, {
          error: detail?.error?.message || detail?.detail || 'The local model could not complete this request.',
        });
      }
      response.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
      await pipeline(Readable.fromWeb(remote.body), response, { signal: stop });
    } catch {
      if (response.destroyed) return;
      if (!response.headersSent) json(response, 502, { error: 'The local model is unavailable or timed out.' });
      else response.destroy();
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  host = '127.0.0.1:' + server.address().port;
  return {
    url: 'http://' + host + '/#' + secret,
    close: () => new Promise(resolve => {
      server.close(resolve);
      server.closeAllConnections();
    }),
  };
}

export async function openLocalWeb(options) {
  const web = await startLocalWeb(options);
  console.log('Local Web Chat: ' + web.url);
  const opener = process.platform === 'darwin' ? 'open' : 'xdg-open';
  const browser = spawn(opener, [web.url], { stdio: 'ignore' });
  browser.on('error', () => {});
  return web;
}
