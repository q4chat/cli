import { createHash, randomUUID } from 'node:crypto';
import { lstat, readFile, unlink, writeFile, mkdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { request } from './api.mjs';
import { hostedUrl, normalizeBase, writeAtomic } from './config.mjs';

const encode = (value) => JSON.stringify(value, null, 2) + '\n';
const digest = (value) => value === null ? null : createHash('sha256').update(value).digest('hex');

async function current(path) {
  try {
    const info = await lstat(path);
    if (!info.isFile() || info.size > 2 * 1024 * 1024) throw new Error('Expected a regular configuration file under 2 MB.');
    return await readFile(path, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

function object(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Expected a JSON object. Existing settings are unchanged.');
  return value;
}

function configPath(tool) {
  if (tool === 'qwen-code') return join(homedir(), '.qwen', 'settings.json');
  return join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'opencode', 'opencode.json');
}

async function confirm(message, yes) {
  if (yes) return;
  if (!process.stdin.isTTY) throw new Error('Use an interactive terminal to confirm, or add --yes to approve this change.');
  const input = createInterface({ input: process.stdin, output: process.stderr });
  try {
    if ((await input.question(message + ' [y/N] ')).trim().toLowerCase() !== 'y') throw new Error('Cancelled.');
  } finally { input.close(); }
}

function fragment(tool, settings, envKey) {
  const { baseUrl, model } = settings;
  if (tool === 'qwen-code') {
    return { modelProviders: { openai: [{ id: model, name: 'q4chat: ' + model, baseUrl, envKey, wireApi: 'chat-completions' }] } };
  }
  return { provider: { q4chat: { npm: '@ai-sdk/openai-compatible', name: 'q4chat', options: {
    baseURL: baseUrl, apiKey: '{env:' + envKey + '}',
  }, models: { [model]: { name: model } } } } };
}

function merge(tool, previous, additions) {
  if (tool === 'qwen-code') {
    const providers = object(previous.modelProviders ?? {});
    const models = providers.openai ?? [];
    if (!Array.isArray(models)) throw new Error('Expected modelProviders.openai to be an array.');
    const model = additions.modelProviders.openai[0];
    if (models.some(entry => entry?.id === model.id)) throw new Error('That model ID is already configured. Review the existing entry before applying.');
    return { ...previous, modelProviders: { ...providers, openai: [...models, model] } };
  }
  const providers = object(previous.provider ?? {});
  if (Object.hasOwn(providers, 'q4chat')) throw new Error('The q4chat provider is already configured.');
  return { ...previous, provider: { ...providers, ...additions.provider } };
}

async function verifyTools(settings) {
  const response = await request(settings, '/chat/completions', {
    model: settings.model, max_tokens: 64, stream: false,
    messages: [{ role: 'user', content: 'Call q4chat_connection_check exactly once.' }],
    tools: [{ type: 'function', function: { name: 'q4chat_connection_check', description: 'A connectivity check', parameters: { type: 'object', properties: {} } } }],
    tool_choice: { type: 'function', function: { name: 'q4chat_connection_check' } },
  });
  const body = await response.json();
  if (!body.choices?.[0]?.message?.tool_calls?.some(call => call.function?.name === 'q4chat_connection_check')) {
    throw new Error('The endpoint did not return the expected tool call. No configuration was applied.');
  }
}

export async function connect(tool, options, settings) {
  if (tool === 'restore') {
    if (!options.backup) throw new Error('Pass --backup with a q4chat receipt path.');
    const receipt = object(JSON.parse(await readFile(options.backup, 'utf8')));
    if (!['qwen-code', 'opencode'].includes(receipt.tool) || typeof receipt.path !== 'string' ||
        typeof receipt.after !== 'string' || !/^[0-9a-f]{64}$/.test(receipt.after) ||
        (receipt.before !== null && typeof receipt.before !== 'string') ||
        resolve(options.backup) !== resolve(dirname(receipt.path), receipt.name ?? '') ||
        !/^\.q4chat-backup-[0-9a-f-]+\.json$/.test(receipt.name ?? '')) throw new Error('Invalid q4chat backup receipt.');
    if (digest(await current(receipt.path)) !== receipt.after) throw new Error('The configuration changed after installation. Restore your backup manually.');
    await confirm('Restore ' + receipt.path + '?', options.yes);
    if (digest(await current(receipt.path)) !== receipt.after) throw new Error('The configuration changed while waiting for confirmation.');
    if (receipt.before === null) await unlink(receipt.path);
    else await writeAtomic(receipt.path, receipt.before);
    console.log('Restored ' + receipt.path);
    return;
  }
  if (!['qwen-code', 'opencode'].includes(tool)) throw new Error('Choose qwen-code or opencode.');
  const envKey = options['env-key'] ?? 'Q4CHAT_API_KEY';
  if (!/^[A-Z_][A-Z0-9_]*$/.test(envKey)) throw new Error('Use an environment variable name for --env-key.');
  const path = options.file ? resolve(options.file) : configPath(tool);
  const additions = fragment(tool, settings, envKey);
  const before = await current(path);
  const unrecognizedJsonc = !options.file && tool === 'opencode' && before === null && await current(path + 'c') !== null;
  if (!options.json) process.stderr.write('Provider settings for ' + path + '\n');
  process.stdout.write(encode(additions));
  if (!options.apply) return;
  if (unrecognizedJsonc) throw new Error('An existing OpenCode JSONC file takes precedence. Merge the preview into that file manually.');
  let previous;
  try { previous = before === null ? {} : object(JSON.parse(before)); }
  catch { throw new Error('Existing configuration requires plain JSON for an automatic merge. Apply the preview manually.'); }
  const after = encode(merge(tool, previous, additions));
  const key = process.env[envKey]?.trim();
  if (!key) throw new Error('Set ' + envKey + ' for the tool before applying its configuration.');
  if (envKey === 'Q4CHAT_API_KEY' && normalizeBase(process.env.Q4CHAT_BASE_URL ?? hostedUrl) !== settings.baseUrl) {
    throw new Error('Set Q4CHAT_BASE_URL to this endpoint or choose a dedicated --env-key before applying.');
  }
  await confirm('Check the model endpoint and apply to ' + path + '?', options.yes);
  await verifyTools({ ...settings, key });
  if (digest(await current(path)) !== digest(before)) throw new Error('Settings changed during verification. Run the command again.');
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const name = '.q4chat-backup-' + randomUUID() + '.json';
  const backup = join(dirname(path), name);
  await writeFile(backup, encode({ tool, path, name, before, after: digest(after) }), { mode: 0o600, flag: 'wx' });
  await writeAtomic(path, after);
  process.stderr.write('Applied. Backup receipt: ' + backup + '\n');
}
