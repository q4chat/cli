import { randomBytes } from 'node:crypto';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { chmod, lstat, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { readJson, writeAtomic } from '../config.mjs';
import { contextFor, draftFor, setupCommand } from './catalog.mjs';
import { adapterEnvironment, installTool } from './tools.mjs';
import { child, exec, localSignal, onDeviceEnv, root, run, withLock } from './system.mjs';
import { checkRegisteredWeights, installation } from './weights.mjs';
import { openLocalWeb } from './web.mjs';

export const defaultModelPath = join(root, 'default-model.json');
const keyFile = join(root, 'api-key');

async function readKey() {
  let info;
  try { info = await lstat(keyFile); } catch (error) { if (error.code === 'ENOENT') return ''; throw error; }
  if (!info.isFile() || info.uid !== process.getuid()) throw new Error('Local API key must be a private file owned by you.');
  if ((info.mode & 0o077) !== 0) await chmod(keyFile, 0o600);
  const key = (await readFile(keyFile, 'utf8')).trim();
  if (!/^q4local_[A-Za-z0-9_-]{43}$/.test(key)) throw new Error('The local API key file is invalid: ' + keyFile);
  return key;
}

export async function printLocalKey() {
  const key = await readKey();
  if (!key) throw new Error('Start q4chat local serve once to create your local API key.');
  console.log(key);
}

export async function apiKey() {
  return withLock(keyFile + '.lock', async () => {
    const existing = await readKey();
    if (existing) return existing;
    const value = 'q4local_' + randomBytes(32).toString('base64url');
    await writeAtomic(keyFile, value + '\n');
    return value;
  });
}

export async function smokeTest(model, path, memory, draft) {
  const nano = await installTool('nano');
  const start = performance.now();
  let result;
  try {
    const prompt = draft ? 'In one sentence, explain why the sky looks blue.' : 'Reply with the word OK.';
    result = await exec(nano, ['run', path, prompt, '--context', String(contextFor(model, memory)),
      '--max-tokens', draft ? '48' : '16', '--no-think', '--json', ...(draft ? ['--draft', draft] : [])],
    { env: onDeviceEnv(), signal: localSignal, timeout: 180_000, maxBuffer: 256 * 1024 });
  } catch {
    localSignal.throwIfAborted();
    throw new Error('Nano inference failed. Check available unified memory, then rerun ' + setupCommand(model) + '.');
  }
  let metrics;
  try { metrics = JSON.parse(result.stdout); } catch {}
  if (typeof metrics?.text !== 'string' || !metrics.text.trim() || !(metrics.reply_tokens > 0)) {
    throw new Error('Nano produced no text. Check the runtime and rerun ' + setupCommand(model) + '.');
  }
  if (draft && !(metrics.speculative_accepted > 0)) throw new Error('The DFlash2 smoke test did not accept speculative tokens.');
  console.log('First reply verified in ' + ((performance.now() - start) / 1000).toFixed(2) + ' s.');
}

export async function validateRuntime(model, memory) {
  if (!model.runtime) throw new Error(model.id + ' supports download only. See https://qwen4.chat/models#model-downloads.');
  const context = contextFor(model, memory);
  const record = await installation(model);
  if (!record.runnable || record.runtime !== model.runtime.id) {
    throw new Error('Finish installation with ' + setupCommand(model) + '.');
  }
  const bad = await checkRegisteredWeights(model, record);
  if (bad.length) throw new Error('Repair or reimport these files before running: ' + bad.join(', ') + '. Run ' + setupCommand(model) + '.');
  if (record.draft || (model.runtime.platform === 'linux' && model.runtime.draft)) {
    const draft = draftFor(model);
    if (!draft || !record.draft) throw new Error('Reinstall the draft with ' + setupCommand(model) + '.');
    const problems = await checkRegisteredWeights(draft, record.draft);
    if (problems.length) throw new Error('Repair the DFlash2 files: ' + problems.join(', ') + '. Run ' +
      setupCommand(model) + (model.runtime.platform === 'linux' ? '.' : ' --dflash.'));
  }
  return { record, context };
}

export async function chat(model, memory) {
  const { record, context } = await validateRuntime(model, memory);
  const binary = await installTool('nano');
  const result = await run(binary, ['chat', record.path, '--context', String(context),
    ...(record.draft ? ['--draft', record.draft.path] : [])], {
    stdio: 'inherit', env: onDeviceEnv(),
  });
  if (result.code !== 0) throw new Error('Nano chat exited unsuccessfully. Rerun ' + setupCommand(model) + ' to check the model.');
}

function waitForReady(proc, finished, port) {
  const output = createInterface({ input: proc.stdout });
  let conflict = false;
  proc.stderr.setEncoding('utf8');
  proc.stderr.on('data', chunk => { if (/address already in use|EADDRINUSE/i.test(chunk)) conflict = true; });
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => fail(new Error('Local adapter readiness timed out.')), 120_000);
    const abort = () => fail(localSignal.reason);
    const done = () => {
      clearTimeout(timeout);
      localSignal.removeEventListener('abort', abort);
      output.off('line', line);
      proc.stdout.resume(); // Drain any upstream metrics without writing them to logs.
    };
    const fail = error => { done(); reject(error); };
    const line = (value) => {
      let notice;
      try { notice = JSON.parse(value); } catch { return; }
      if (notice?.event === 'ready' && notice.host === '127.0.0.1' && Number.isInteger(notice.port) &&
          notice.port >= port && notice.port <= Math.min(port + 99, 65535)) {
        done();
        resolve(notice.port);
      }
    };
    output.on('line', line);
    localSignal.addEventListener('abort', abort, { once: true });
    finished.then(() => fail(new Error(conflict
      ? 'No free API port starting at ' + port + '. Choose another --port.'
      : 'Local API adapter exited during startup. Check your model with q4chat local setup.')), fail);
    if (localSignal.aborted) abort();
  });
}

export async function checkCompletion(endpoint, key, model, options = { reasoning_effort: 'off' }, parentSignal = localSignal) {
  const headers = { Authorization: 'Bearer ' + key };
  const signal = AbortSignal.any([parentSignal, AbortSignal.timeout(180_000)]);
  const list = await fetch(endpoint + '/models', { headers, signal, redirect: 'error' });
  if (!list.ok || !(await list.json()).data?.some(entry => entry.id === model)) {
    throw new Error('The local API did not list the configured model.');
  }
  const response = await fetch(endpoint + '/chat/completions', {
    method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, signal, redirect: 'error',
    body: JSON.stringify({ model, messages: [{ role: 'user', content: 'Reply with the word OK.' }],
      max_tokens: 16, ...options }),
  });
  if (!response.ok || !(await response.json()).choices?.[0]?.message?.content?.trim()) {
    await response.body?.cancel().catch(() => {});
    throw new Error('The local API could not generate the startup test reply. Run q4chat local setup again.');
  }
}

export async function serve(model, memory, port, webChat = false, benchmark) {
  const { record, context } = await validateRuntime(model, memory);
  const binary = await installTool('nano');
  const environment = await adapterEnvironment();
  const key = await apiKey();
  const wrapper = fileURLToPath(new URL('./adapter-entry.py', import.meta.url));
  const { proc, finished } = child(environment.python, ['-I', '-B', wrapper, environment.adapter, record.path,
    '--binary', binary, '--knobs', environment.knobs, ...(record.draft ? ['--draft', record.draft.path] : ['--no-draft']),
    '--reasoning-effort', 'off',
    '--host', '127.0.0.1', '--port', String(port), '--context', String(context), '--max-tokens', '2048'],
  { detached: true, stdio: ['ignore', 'pipe', 'pipe'], env: { ...onDeviceEnv(), NANOATTENTION_API_KEY: key } });
  let stopped = false;
  let force;
  let web;
  const stop = () => {
    if (stopped || !proc.pid) return;
    stopped = true;
    proc.kill('SIGTERM');
    force = setTimeout(() => {
      try { process.kill(-proc.pid, 'SIGKILL'); } catch {}
    }, 6000);
    force.unref();
  };
  localSignal.addEventListener('abort', stop, { once: true });
  const start = performance.now();
  try {
    const actualPort = await waitForReady(proc, finished, port);
    const endpoint = 'http://127.0.0.1:' + actualPort + '/v1';
    await checkCompletion(endpoint, key, model.runtime.apiModel);
    if (benchmark) return await benchmark({ baseUrl: endpoint, key, model: model.runtime.apiModel, checkpoint: model.id,
      reasoningEffort: 'off', signal: localSignal }, record.draft ? 'nanoattention-dflash2' : 'nanoattention');
    console.log('Local API ready in ' + ((performance.now() - start) / 1000).toFixed(2) + ' s.');
    console.log('Base URL: ' + endpoint + '\nModel: ' + model.runtime.apiModel +
      '\nLocal Bearer key: q4chat local key\nPress Ctrl-C to stop.');
    if (webChat) {
      web = await openLocalWeb({ endpoint, key, model: model.runtime.apiModel, thinking: 'nano', signal: localSignal });
    }
    const result = await finished;
    if (!localSignal.aborted && result.code !== 0) throw new Error('The local API stopped unexpectedly.');
  } finally {
    await web?.close();
    if (proc.exitCode === null && proc.signalCode === null) stop();
    await finished.catch(() => {});
    if (proc.pid) {
      // Clean up a native process even if an adapter exited abruptly.
      try { process.kill(-proc.pid, 'SIGKILL'); } catch {}
    }
    clearTimeout(force);
    localSignal.removeEventListener('abort', stop);
  }
}

export async function defaultInstalledModel() {
  return (await readJson(defaultModelPath)).model;
}
