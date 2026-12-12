import { spawn } from 'node:child_process';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { parseMessages, readLocalJson, thinkingOptions } from './protocol.mjs';

const assets = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/chat.css': ['chat.css', 'text/css; charset=utf-8'],
  '/chat.js': ['chat.js', 'text/javascript; charset=utf-8'],
  '/markdown.js': ['markdown.js', 'text/javascript; charset=utf-8'],
};
const modules = { '/vendor/marked.js': 'marked', '/vendor/purify.js': 'dompurify' };
const historyActions = new Set(['list', 'load', 'save', 'delete']);

function json(response, status, value) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify(value));
}

function matchesToken(value, token) {
  const input = Buffer.from(typeof value === 'string' ? value : '', 'utf8');
  return input.length === token.length && timingSafeEqual(input, token);
}

export async function startLocalWeb({ endpoint, key, model, signal, completionOptions = {}, vision = false, thinking, historyPath }) {
  const target = new URL(endpoint + '/chat/completions');
  if (target.hostname === 'localhost') target.hostname = '127.0.0.1';
  if (target.protocol !== 'http:' || !['127.0.0.1', '[::1]'].includes(target.hostname) || target.username || target.password ||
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
      "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'");
    if (request.headers.host !== host) return json(response, 403, { error: 'Open the loopback URL printed by q4chat.' });
    const path = request.url;
    if (request.method === 'GET' && (Object.hasOwn(assets, path) || Object.hasOwn(modules, path))) {
      try {
        const [file, type] = assets[path] ?? [null, 'text/javascript; charset=utf-8'];
        const url = file ? new URL('./web/' + file, import.meta.url) : new URL(import.meta.resolve(modules[path]));
        const body = await readFile(url);
        response.writeHead(200, { 'Content-Type': type }).end(body);
      } catch {
        json(response, 500, { error: 'Local Web Chat files are unavailable.' });
      }
      return;
    }
    const historyAction = path?.startsWith('/history/') ? path.slice('/history/'.length) : null;
    if (request.method !== 'POST' || !(['/session', '/key', '/chat'].includes(path) || historyActions.has(historyAction))) {
      return json(response, 404, { error: 'Not found.' });
    }
    if (request.headers.origin !== 'http://' + host || !matchesToken(request.headers['x-q4chat-session'], token)) {
      return json(response, 403, { error: 'Reopen the private Web Chat link from q4chat.' });
    }
    if (path === '/session') return json(response, 200, { baseUrl: endpoint, model, vision, thinking: Boolean(thinking) });
    if (path === '/key') return json(response, 200, { key: key || '' });
    if (request.headers['content-type'] !== 'application/json') {
      return json(response, 415, { error: 'Expected JSON.' });
    }
    if (historyActions.has(historyAction)) {
      try {
        const { chatHistory } = await import('./history.mjs');
        const input = historyAction === 'list' ? undefined : await readLocalJson(request);
        return json(response, 200, await chatHistory(historyAction, input, historyPath));
      } catch (error) {
        if (!response.destroyed) json(response, 400, { error: error.message });
        return;
      }
    }
    const disconnected = new AbortController();
    response.once('close', () => disconnected.abort());
    const stop = AbortSignal.any([signal, disconnected.signal, AbortSignal.timeout(300_000)].filter(Boolean));
    let body;
    try {
      const input = await readLocalJson(request);
      const effort = input.thinking ?? 'off';
      body = { model, messages: parseMessages(input.messages, vision), stream: true,
        max_tokens: effort === 'off' ? 512 : 2048, stream_options: { include_usage: true },
        ...completionOptions, ...thinkingOptions(thinking, effort) };
    } catch (error) {
      if (!response.destroyed) json(response, 400, { error: error.message });
      return;
    }
    try {
      const remote = await fetch(target, {
        method: 'POST',
        redirect: 'error',
        headers: { 'Content-Type': 'application/json', ...(key ? { Authorization: 'Bearer ' + key } : {}) },
        body: JSON.stringify(body),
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
  const opener = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'rundll32.exe' : 'xdg-open';
  const args = process.platform === 'win32' ? ['url.dll,FileProtocolHandler', web.url] : [web.url];
  const browser = spawn(opener, args, { stdio: 'ignore' });
  browser.on('error', () => {});
  return web;
}
