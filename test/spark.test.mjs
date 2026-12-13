import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, mkdir, writeFile, readFile, rm, symlink, stat, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { sparkModel } from '../lib/local/catalog.mjs';
import { thinkingOptions } from '../lib/local/protocol.mjs';

const cli = fileURLToPath(new URL('../bin/q4chat.mjs', import.meta.url));
const preload = fileURLToPath(new URL('./fixtures/spark-platform', import.meta.url));
const tools = fileURLToPath(new URL('./fixtures/spark-tools', import.meta.url));
test('The release manifest includes the full Spark FP8 checkpoint and ARM64 image', async () => {
  const manifest = JSON.parse(await readFile(new URL('../lib/local/release.json', import.meta.url), 'utf8'));
  assert.deepEqual(manifest.models.find(model => model.id === sparkModel.id), sparkModel);
  assert.equal(sparkModel.files.length, 52);
  assert.equal(sparkModel.files.filter(f => f.path.endsWith('.safetensors')).length, 33);
  assert.equal(sparkModel.files.reduce((sum, f) => sum + f.bytes, 0), 60201767132);
  for (const file of sparkModel.files) {
    assert.match(file.sha256, /^[0-9a-f]{64}$/);
    assert.ok(file.urls.huggingface.includes('/resolve/' + sparkModel.revision + '/'));
  }
  assert.match(sparkModel.runtime.image, /@sha256:[a-f0-9]{64}$/);
});

test('Spark web chat maps thinking settings to the selected runtime', () => {
  assert.deepEqual(thinkingOptions('template', 'off'), { chat_template_kwargs: { reasoning_effort: 'off' } });
  assert.deepEqual(thinkingOptions('tensorfold', 'off'), { chat_template_kwargs: { enable_thinking: false } });
  assert.deepEqual(thinkingOptions('tensorfold', 'high'), { chat_template_kwargs: { reasoning_effort: 'high' } });
});

test('Spark CLI download, offline setup, reuse, SSE and cleanup', { timeout: 90000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'q4chat-spark-'));
  const local = join(dir, 'local');
  const bin = join(dir, 'bin');
  await mkdir(bin);
  for (const tool of ['docker', 'nvidia-smi', 'curl']) await symlink(tools, join(bin, tool));
  const files = ['config.json', 'tokenizer-compat/config.json'].map(path => {
    const url = 'https://example.invalid/' + path;
    const bytes = Buffer.from('test asset: ' + url);
    return { path, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'), urls: { huggingface: url } };
  });
  const manifest = join(dir, 'files.json');
  await writeFile(manifest, JSON.stringify(files));
  const requests = [];
  let authenticated = 0;
  let allowAnonymous = false;
  const server = createServer(async (req, res) => {
    const key = (await readFile(join(local, 'api-key'), 'utf8')).trim();
    if (req.headers.authorization === 'Bearer ' + key) authenticated++;
    if (req.headers.authorization !== 'Bearer ' + key && !allowAnonymous) return res.writeHead(401).end();
    if (req.url === '/v1/models') return res.end(JSON.stringify({ data: [{ id: sparkModel.runtime.apiModel }] }));
    const chunks = [];
    for await (const part of req) chunks.push(part);
    const body = JSON.parse(Buffer.concat(chunks));
    requests.push(body);
    if (body.stream) {
      res.setHeader('Content-Type', 'text/event-stream');
      return res.end('data: {"choices":[{"delta":{"content":"Hello"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
    }
    if (body.tools) return res.end(JSON.stringify({ choices: [{ message: { tool_calls: [
      { type: 'function', function: { name: 'echo', arguments: '{"value":"OK"}' } },
    ] } }] }));
    res.end(JSON.stringify({ choices: [{ message: { content: 'OK' } }] }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const env = { ...process.env, PATH: bin + ':' + process.env.PATH, Q4CHAT_LOCAL_DIR: local, HF_HOME: join(dir, 'hf'),
    FIXTURE_DIR: dir, FIXTURE_FILES: manifest, FIXTURE_CONFIG: sparkModel.runtime.arm64Config,
    FIXTURE_PORT: String(server.address().port), Q4CHAT_OFFLINE: '0', DOCKER_HOST: '', DOCKER_CONTEXT: '' };
  const processes = new Set();
  t.after(async () => {
    for (const proc of processes) proc.kill('SIGKILL');
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await rm(dir, { recursive: true, force: true });
    const scope = createHash('sha256').update(local).digest('hex').slice(0, 12);
    await rm(join('/tmp', 'q4chat-spark-' + process.getuid() + '-' + scope), { recursive: true, force: true });
  });
  function start(args, extra = {}) {
    const proc = spawn(process.execPath, ['--import', preload, cli, 'local', ...args], { env: { ...env, ...extra } });
    processes.add(proc);
    let output = '';
    for (const stream of [proc.stdout, proc.stderr]) stream.on('data', chunk => { output += chunk; });
    const done = once(proc, 'close').then(([code]) => { processes.delete(proc); return { code, output }; });
    return { proc, done, output: () => output };
  }
  async function command(args, extra, expected = 0) {
    const { code, output } = await start(args, extra).done;
    assert.equal(code, expected, output);
    return output;
  }
  async function ready(session, message) {
    for (let tries = 0; tries < 200; tries++) {
      if (session.output().includes(message)) return;
      if (session.proc.exitCode !== null) break;
      await sleep(50);
    }
    assert.fail(session.output() || 'no startup output');
  }
  const id = sparkModel.id;
  const store = join(local, 'models', id, sparkModel.revision);
  const keyFile = join(local, 'api-key');
  assert.match(await command(['pull', id], { Q4CHAT_OFFLINE: '1' }, 1), /Offline setup needs/);
  await writeFile(join(store, 'staging', 'config.json'), 'test');
  await command(['pull', id, '--source', 'huggingface']);
  await command(['pull', id], { Q4CHAT_OFFLINE: '1' });
  assert.match(await command(['setup'], { Q4CHAT_OFFLINE: '1' }, 1), /Load the approved image/);
  assert.match(await command(['setup', '--dflash'], {}, 1), /DFlash2/);
  await command(['setup']);
  const offline = { Q4CHAT_OFFLINE: '1', FIXTURE_IMPORTED: '1' };
  assert.match(await command(['setup'], { ...offline, FIXTURE_CONFIG: 'sha256:wrong' }, 1), /pinned ARM64 build/);
  const external = join(dir, 'snapshot');
  await mkdir(join(external, 'tokenizer-compat'), { recursive: true });
  for (const f of files) await symlink(join(store, 'weights', f.path), join(external, f.path));
  await command(['setup', '--model-dir', external], offline);
  const key = (await command(['key'])).trim();
  assert.match(key, /^q4local_\S{43}$/);
  assert.equal((await stat(keyFile)).mode & 0o777, 0o600);

  const spare = createServer().listen(0, '127.0.0.1');
  await once(spare, 'listening');
  const port = String(spare.address().port);
  await new Promise(resolve => spare.close(resolve));
  const gate = join(dir, 'start-gate');
  const serving = start(['serve', '--port', port], { ...offline, FIXTURE_START_GATE: gate,
    DOCKER_CONTEXT: 'spark', DOCKER_HOST: 'tcp://unused.invalid:2375' });
  // The CLI owns the public listener even before the container can bind its socket.
  for (let i = 0; i < 200 && !await stat(gate + '.waiting').catch(() => null); i++) await sleep(25);
  assert.ok(await stat(gate + '.waiting'));
  const beforeBind = authenticated;
  const contender = createServer().listen(Number(port), '127.0.0.1');
  try {
    await assert.rejects(once(contender, 'listening'), { code: 'EADDRINUSE' });
    await assert.rejects(fetch('http://127.0.0.1:' + port + '/v1/models'));
    assert.equal(authenticated, beforeBind);
  } finally {
    if (contender.listening) contender.close();
    await writeFile(gate, '');
  }
  await ready(serving, 'Press Ctrl-C');
  const stateFile = join(dir, 'container.json');
  const state = JSON.parse(await readFile(stateFile, 'utf8'));
  assert.equal(state.args[state.args.indexOf('--network') + 1], 'host');
  assert.equal(state.args[state.args.indexOf('--uds') + 1], '/run/q4chat/api.sock');
  assert.equal((await stat(state.mounts[0].Source)).mode & 0o777, 0o700);
  assert.ok(state.args.includes(sparkModel.runtime.arm64Config));
  assert.equal(state.args[state.args.indexOf('--max-model-len') + 1], '262144');
  assert.equal(state.args[state.args.indexOf('--max-num-seqs') + 1], '8');
  assert.equal(state.args[state.args.indexOf('--gpu-memory-utilization') + 1], '0.62');
  assert.deepEqual(JSON.parse(state.args[state.args.indexOf('--engram-config') + 1]), { disk_offload: true });
  assert.deepEqual(JSON.parse(state.args[state.args.indexOf('--speculative-config') + 1]),
    { method: 'mtp', num_speculative_tokens: 1, index_share_for_mtp_iteration: true });
  assert.ok(state.args.includes('type=bind,"source=' + await realpath(join(external, 'config.json')) + '",target=/model/config.json,readonly'));
  const probe = fileURLToPath(new URL('../scripts/check-spark.mjs', import.meta.url));
  const acceptance = spawn(process.execPath, [probe, '--port', port], {
    env: { ...env, NODE_OPTIONS: '--import=' + preload },
  });
  let report = '';
  acceptance.stdout.on('data', bytes => { report += bytes; });
  assert.equal((await once(acceptance, 'close'))[0], 0, report);
  const checks = JSON.parse(report);
  assert.equal(checks.profile, sparkModel.runtime.id);
  assert.deepEqual(checks.results, { localKey: 'pass', authentication: 'pass', modelList: 'pass',
    text: 'pass', stream: 'pass', toolCall: 'pass' });
  assert.ok(!report.includes(key));
  assert.match(await command(['serve'], offline, 1), /already active/);
  assert.match(await command(['setup'], { ...offline, DOCKER_HOST: 'tcp://example.invalid:2375' }, 1), /local Unix-socket/);
  async function converse() {
    const chat = start(['chat'], { ...offline, FIXTURE_TTY: '1' });
    await ready(chat, '> ');
    chat.proc.stdin.write('Hi\n');
    await ready(chat, 'Hello');
    chat.proc.stdin.write('/exit\n');
    assert.equal((await chat.done).code, 0);
  }
  await converse();
  assert.equal(JSON.parse(await readFile(stateFile, 'utf8')).id, state.id);
  const beforeAttach = authenticated;
  await writeFile(stateFile, JSON.stringify({ ...state, mounts: [], labels: { ...state.labels, 'q4chat.port': env.FIXTURE_PORT } }));
  assert.match(await command(['chat'], { ...offline, FIXTURE_TTY: '1' }, 1), /Restart the active Spark service/);
  assert.equal(authenticated, beforeAttach);
  await writeFile(stateFile, JSON.stringify(state));
  const selection = join(dir, 'selected-context');
  await writeFile(selection, 'unix:///another/docker.sock');
  serving.proc.kill('SIGINT');
  const stopped = await serving.done;
  assert.equal(stopped.code, 130);
  assert.doesNotMatch(stopped.output, /operation was aborted/i);
  await assert.rejects(stat(stateFile), { code: 'ENOENT' });
  await assert.rejects(stat(state.mounts[0].Source), { code: 'ENOENT' });
  await rm(selection);
  await converse();
  await assert.rejects(stat(stateFile), { code: 'ENOENT' });

  const fallback = start(['serve', '--port', env.FIXTURE_PORT], offline);
  await ready(fallback, 'Press Ctrl-C');
  assert.match(fallback.output(), new RegExp('Base URL: http://127[.]0[.]0[.]1:' + (Number(env.FIXTURE_PORT) + 1) + '/v1'));
  fallback.proc.kill('SIGINT');
  assert.equal((await fallback.done).code, 130);
  allowAnonymous = true;
  assert.match(await command(['setup'], offline, 1), /without a Bearer key/);
  await assert.rejects(stat(stateFile), { code: 'ENOENT' });
  await writeFile(join(store, 'weights', files[0].path), 'wrong');
  assert.match(await command(['serve'], offline, 1), /Repair or reimport.*config.json/);
  const ops = (await readFile(join(dir, 'operations'), 'utf8')).trim().split('\n');
  assert.equal(ops.filter(op => op === 'download').length, 2);
  assert.equal(ops.filter(op => op === 'pull image').length, 1);
  assert.equal(ops.filter(op => op === 'create').length, ops.filter(op => op === 'remove').length);
  assert.equal(requests.filter(body => body.stream).length, 3);

  allowAnonymous = false;
  const assets = paths => paths.map(path => {
    const url = 'https://example.invalid/' + path;
    const bytes = Buffer.from('test asset: ' + url);
    return { path, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'), urls: { huggingface: url } };
  });
  await writeFile(manifest, JSON.stringify([...files, ...assets(['tokenizer-compat/tokenizer.json', 'tokenizer-compat/chat_template.jinja'])]));
  const draftEnv = { FIXTURE_DRAFT: JSON.stringify(assets(['config.json', 'model.safetensors'])) };
  const recipe = sparkModel.recipes.tensorfold;
  assert.match(await command(['setup', '--recipe', 'mia'], {}, 1), /--recipe vllm or --recipe tensorfold/);
  await command(['setup', '--recipe', 'tensorfold', '--source', 'huggingface'], draftEnv);
  assert.equal(JSON.parse(await readFile(join(store, 'installed.json'))).runtime, recipe.id);
  const tensorFold = start(['serve', '--port', port], { ...offline, ...draftEnv });
  await ready(tensorFold, 'Press Ctrl-C');
  const { args } = JSON.parse(await readFile(stateFile, 'utf8'));
  for (const [option, value] of Object.entries({ '--entrypoint': 'tensorfold-native', '--context': '524288',
    '--parallel': '16', '--unix-socket': '/run/q4chat/api.sock', '--drafter': '/dflash2', '--network': 'none' })) {
    assert.equal(args[args.indexOf(option) + 1], value);
  }
  assert.ok(args.includes('TF_FLASHNEXT_DECODE_GRAPH=0'));
  assert.ok(args.some(a => a.endsWith('target=/model/tokenizer.json,readonly')));
  assert.ok(args.some(a => a.endsWith('target=/dflash2/model.safetensors,readonly')));
  assert.deepEqual(requests.at(-1).chat_template_kwargs, { enable_thinking: false });
  const benchmark = await command(['benchmark', '--runs', '1'], { ...offline, ...draftEnv });
  assert.equal(JSON.parse(benchmark).runs.length, 1);
  assert.equal(requests.at(-1).stream, true);
  assert.deepEqual(requests.at(-1).chat_template_kwargs, { enable_thinking: false });
  assert.equal(JSON.parse(await readFile(stateFile, 'utf8')).labels['q4chat.runtime'], recipe.id);
  tensorFold.proc.kill('SIGTERM');
  await tensorFold.done;
  await command(['setup', '--recipe', 'vllm'], offline);
  const restored = JSON.parse(await readFile(join(store, 'installed.json')));
  assert.equal(restored.runtime, sparkModel.runtime.id);
  assert.equal(restored.draft, undefined);
});
