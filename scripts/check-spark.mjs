#!/usr/bin/env node
// On-device acceptance report. Keep all inputs synthetic and output fields allowlisted.
import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseArgs, promisify } from 'node:util';
import { positiveInt } from '../lib/config.mjs';
import { streamCompletion } from '../lib/api.mjs';
import { sparkModel } from '../lib/local/catalog.mjs';
import { installation } from '../lib/local/weights.mjs';
import { defaultApiPort } from '../lib/local/ports.mjs';
import { thinkingOptions } from '../lib/local/protocol.mjs';

const { values } = parseArgs({ options: { port: { type: 'string', default: String(defaultApiPort) } } });
const baseUrl = 'http://127.0.0.1:' + positiveInt(values.port, 'port', 65535) + '/v1';
const model = 'qwen4-35b-a3b';
const version = JSON.parse(readFileSync(new URL('../package.json', import.meta.url))).version;
const results = {};
const { runtime: profile } = await installation(sparkModel);
let key;
async function check(name, work) {
  if (!['localKey', 'authentication'].includes(name) && (results.localKey !== 'pass' || results.authentication !== 'pass')) {
    results[name] = 'fail';
    return;
  }
  try {
    results[name] = await work() ? 'pass' : 'fail';
  } catch {
    results[name] = 'fail';
  }
}
async function call(path, body, auth = true) {
  return fetch(baseUrl + path, {
    method: body ? 'POST' : 'GET', redirect: 'error', signal: AbortSignal.timeout(120000),
    headers: { ...(auth ? { Authorization: 'Bearer ' + key } : {}), ...(body && { 'Content-Type': 'application/json' }) },
    body: body ? JSON.stringify(body) : undefined,
  });
}
const messages = [{ role: 'user', content: 'Reply with the word OK.' }];
const body = { model, messages, max_tokens: 128, temperature: 0,
  ...thinkingOptions(profile === sparkModel.recipes.tensorfold.id ? 'tensorfold' : 'template', 'off') };
await check('localKey', async () => {
  const cli = fileURLToPath(new URL('../bin/q4chat.mjs', import.meta.url));
  const { stdout } = await promisify(execFile)(process.execPath, [cli, 'local', 'key'], { timeout: 20000 });
  key = stdout.trim();
  return /^q4local_[A-Za-z0-9_-]{43}$/.test(key);
});
await check('authentication', async () => {
  const response = await call('/models', null, false);
  await response.body?.cancel();
  return response.status === 401;
});
await check('modelList', async () => {
  const response = await call('/models');
  return response.ok && (await response.json()).data?.some(entry => entry.id === model);
});
await check('text', async () => {
  const response = await call('/chat/completions', body);
  return response.ok && (await response.json()).choices?.[0]?.message?.content?.trim();
});
await check('stream', async () => {
  const result = await streamCompletion({ baseUrl, key, model, maxTokens: 128, chatTemplateKwargs: body.chat_template_kwargs },
    messages, () => {});
  return result.text.trim();
});
await check('toolCall', async () => {
  const response = await call('/chat/completions', { ...body, tool_choice: 'auto',
    messages: [{ role: 'user', content: 'Call the echo tool once with value OK.' }],
    tools: [{ type: 'function', function: { name: 'echo', description: 'Returns the supplied text.',
      parameters: { type: 'object', properties: { value: { type: 'string' } }, required: ['value'] } } }],
  });
  const tool = response.ok && (await response.json()).choices?.[0]?.message?.tool_calls?.[0]?.function;
  return tool?.name === 'echo' && JSON.parse(tool.arguments).value === 'OK';
});
console.log(JSON.stringify({ profile, cliVersion: version, results }, null, 2));
if (Object.values(results).includes('fail')) process.exitCode = 1;
