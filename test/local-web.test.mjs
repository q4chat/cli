import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { startLocalWeb } from '../lib/local/web.mjs';

test('Local Web Chat protects API configuration and relays model streaming', async t => {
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
    signal: new AbortController().signal, completionOptions: { reasoning_effort: 'off' } });
  t.after(() => web.close());
  const url = new URL(web.url);
  const headers = { origin: url.origin, 'x-q4chat-session': url.hash.slice(1), 'content-type': 'application/json' };
  const makePost = (path, extra = {}) => fetch(url.origin + path, { method: 'POST', headers, ...extra });

  const html = await fetch(url.origin);
  assert.equal(html.status, 200);
  assert.match(html.headers.get('content-security-policy'), /frame-ancestors 'none'/);
  assert.ok(!(await html.text()).includes(key));
  const config = await makePost('/session');
  assert.deepEqual(await config.json(), { baseUrl: endpoint, model: 'qwen4' });
  assert.equal((await makePost('/key', { headers: { ...headers, origin: 'https://example.com' } })).status, 403);
  assert.equal((await makePost('/key', { headers: { origin: url.origin } })).status, 403);
  assert.equal((await fetch(url.origin + '/key')).status, 404);
  assert.deepEqual(await (await makePost('/key')).json(), { key });
  assert.equal((await makePost('/chat', { body: JSON.stringify({ messages: [] }) })).status, 400);
  const reply = await makePost('/chat', {
    body: JSON.stringify({ model: 'ignored', messages: [{ role: 'user', content: 'Say OK.' }] }),
  });
  assert.match(await reply.text(), /"content":"OK"/);
  assert.deepEqual(calls, [{ auth: 'Bearer ' + key, body: { model: 'qwen4',
    messages: [{ role: 'user', content: 'Say OK.' }], stream: true, max_tokens: 512, reasoning_effort: 'off' } }]);
});
