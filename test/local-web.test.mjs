import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { startLocalWeb } from '../lib/local/web.mjs';

test('Local Web Chat protects API configuration and relays model streaming', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'q4chat-history-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const key = 'test-local-api-key';
  const calls = [];
  const api = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    calls.push({ body: JSON.parse(Buffer.concat(chunks)), auth: request.headers.authorization });
    response.writeHead(200, { 'Content-Type': 'text/event-stream' });
    response.end('data: {"choices":[{"delta":{"content":"OK"}}]}\n\ndata: [DONE]\n\n');
  });
  api.listen(0, '127.0.0.1');
  await once(api, 'listening');
  t.after(() => new Promise(resolve => api.close(resolve)));
  const endpoint = 'http://127.0.0.1:' + api.address().port + '/v1';
  const web = await startLocalWeb({ endpoint, model: 'qwen4', key,
    signal: new AbortController().signal, thinking: 'nano', historyPath: join(dir, 'history.sqlite') });
  t.after(() => web.close());
  const url = new URL(web.url);
  const headers = { origin: url.origin, 'x-q4chat-session': url.hash.slice(1), 'content-type': 'application/json' };
  const makePost = (path, extra = {}) => fetch(url.origin + path, { method: 'POST', headers, ...extra });

  const html = await fetch(url.origin);
  assert.equal(html.status, 200);
  assert.match(html.headers.get('content-security-policy'), /frame-ancestors 'none'/);
  assert.ok(!(await html.text()).includes(key));
  const config = await makePost('/session');
  assert.deepEqual(await config.json(), { baseUrl: endpoint, model: 'qwen4', vision: false, thinking: true });
  assert.equal((await makePost('/key', { headers: { ...headers, origin: 'https://example.com' } })).status, 403);
  assert.equal((await makePost('/key', { headers: { origin: url.origin } })).status, 403);
  assert.equal((await fetch(url.origin + '/key')).status, 404);
  assert.deepEqual(await (await makePost('/key')).json(), { key });
  assert.equal((await makePost('/chat', { body: JSON.stringify({ messages: [] }) })).status, 400);
  const reply = await makePost('/chat', {
    body: JSON.stringify({ model: 'ignored', thinking: 'low', messages: [{ role: 'user', content: 'Say OK.' }] }),
  });
  assert.match(await reply.text(), /"content":"OK"/);
  const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/oXUAAAAASUVORK5CYII=';
  const image = { role: 'user', content: [{ type: 'text', text: 'See image' }, { type: 'image_url', image_url: { url: png } }] };
  assert.equal((await makePost('/chat', { body: JSON.stringify({ messages: [image] }) })).status, 400);
  assert.equal((await makePost('/history/list', { headers: { origin: url.origin, 'content-type': 'application/json' } })).status, 403);
  const history = (action, value) => makePost('/history/' + action, { body: value && JSON.stringify(value) });
  const id = randomUUID();
  const messages = [{ role: 'user', content: 'Hello' }, { role: 'assistant', content: 'OK' }];
  assert.deepEqual(await (await history('save', { id, revision: 0, messages })).json(), { revision: 1 });
  assert.equal((await (await history('list')).json())[0].title, 'Hello');
  assert.equal((await (await history('load', { id })).json()).messages[1].content, 'OK');
  assert.equal((await history('delete', { id })).status, 200);
  assert.equal((await history('save', { id, revision: 1, messages })).status, 400);
  assert.deepEqual(await (await history('list')).json(), []);
  assert.deepEqual(calls, [{ auth: 'Bearer ' + key, body: { model: 'qwen4',
    messages: [{ role: 'user', content: 'Say OK.' }], stream: true, max_tokens: 2048, stream_options: { include_usage: true }, reasoning_effort: 'low' } }]);
});
