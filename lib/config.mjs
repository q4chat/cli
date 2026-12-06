import { mkdir, readFile, rename, writeFile, unlink } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

export const hostedUrl = 'https://qwen4.chat/v1';
export const configDir = process.env.Q4CHAT_CONFIG_DIR || join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'q4chat');
const configPath = join(configDir, 'config.json');
const credentialsPath = join(configDir, 'credentials.json');

export async function readJson(path) {
  try {
    const value = JSON.parse(await readFile(path, 'utf8'));
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Expected a JSON object');
    return value;
  } catch (error) {
    if (error.code === 'ENOENT') return {};
    if (error instanceof SyntaxError) throw new Error('Could not parse JSON configuration. Check its syntax before making changes.');
    throw error;
  }
}

export async function writeAtomic(path, data) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temp = join(dirname(path), '.q4chat-' + randomUUID());
  try {
    await writeFile(temp, data, { mode: 0o600, flag: 'wx' });
    await rename(temp, path);
  } finally {
    await unlink(temp).catch(error => { if (error.code !== 'ENOENT') throw error; });
  }
}

export function normalizeBase(value) {
  const url = new URL(value);
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if ((url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) || url.username || url.password || url.search || url.hash) {
    throw new Error('Use HTTPS or loopback HTTP, with no credentials, query, or fragment in the base URL.');
  }
  return url.href.replace(/\/+$/, '');
}

export function positiveInt(value, name, max) {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < 1 || number > max) throw new Error(name + ' must be between 1 and ' + max);
  return number;
}

export async function config(options) {
  const saved = await readJson(configPath);
  const url = normalizeBase(options['base-url'] ?? process.env.Q4CHAT_BASE_URL ?? saved.baseUrl ?? hostedUrl);
  const model = (options.model ?? process.env.Q4CHAT_MODEL ?? saved.model ?? 'qwen4-35b-a3b').trim();
  if (!model || model.length > 256 || /[\u0000-\u001f]/.test(model) || ['__proto__', 'constructor', 'prototype'].includes(model)) {
    throw new Error('Enter a valid model ID.');
  }
  const credentials = await readJson(credentialsPath);
  const envBase = normalizeBase(process.env.Q4CHAT_BASE_URL ?? hostedUrl);
  const key = (url === envBase ? process.env.Q4CHAT_API_KEY?.trim() : undefined) || credentials[url] || '';
  return { baseUrl: url, model, maxTokens: positiveInt(options['max-tokens'] ?? saved.maxTokens ?? 512, 'max-tokens', 32768), key };
}

export async function saveConfig(settings) {
  const { baseUrl, model, maxTokens } = settings;
  await writeAtomic(configPath, JSON.stringify({ baseUrl, model, maxTokens }, null, 2) + '\n');
}

export async function saveKey(url, key) {
  const keys = await readJson(credentialsPath);
  if (key) keys[url] = key;
  else delete keys[url];
  await writeAtomic(credentialsPath, JSON.stringify(keys, null, 2) + '\n');
}
