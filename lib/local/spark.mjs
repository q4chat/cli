import { createHash, randomUUID } from 'node:crypto';
import { createConnection, createServer } from 'node:net';
import { lstat, mkdir, realpath, rm, statfs } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { terminalChat } from '../chat.mjs';
import { apiKey, checkCompletion, validateRuntime } from './runtime.mjs';
import { draftFor } from './catalog.mjs';
import { tensorFoldArgs } from './tensorfold.mjs';
import { exec, localSignal, root, run, withLock } from './system.mjs';
import { openLocalWeb } from './web.mjs';
import { listenOnLoopback } from './ports.mjs';
import { thinkingOptions } from './protocol.mjs';

const scope = createHash('sha256').update(root).digest('hex').slice(0, 12);
const name = 'q4chat-spark-' + process.getuid() + '-' + scope;
const thinkingFor = model => model.runtime.draft ? 'tensorfold' : 'template';
const templateFor = model => thinkingOptions(thinkingFor(model), 'off').chat_template_kwargs;
// A short path also fits Linux's sockaddr_un when Q4CHAT_LOCAL_DIR is long.
const socketRoot = join('/tmp', name);
const containerSocket = '/run/q4chat/api.sock';

export async function sparkRuntime() {
  let host = process.env.DOCKER_HOST;
  if (!host || process.env.DOCKER_CONTEXT) {
    const context = await exec('docker', ['context', 'inspect', '--format', '{{.Endpoints.docker.Host}}'], { timeout: 30000 })
      .catch(() => { throw new Error('Cannot inspect the local Docker context. Check your Docker installation.'); });
    host = context.stdout.trim();
  }
  if (!host.startsWith('unix:///')) throw new Error('Select a local Unix-socket Docker context on the Spark.');
  const env = { ...process.env, DOCKER_HOST: host };
  delete env.DOCKER_CONTEXT;
  const docker = (args, options = {}) => {
    const argv = ['--host', host, ...args];
    const pinned = { ...options, env: { ...env, ...options.env } };
    return options.stdio ? run('docker', argv, pinned) : exec('docker', argv, { timeout: 30000, ...pinned });
  };
  return {
    prepareSpark: model => prepareSpark(docker, model),
    smokeTest: (model, path, memory, draft) => smokeTest(docker, model, path, draft),
    chat: (model, memory) => chat(docker, model, memory),
    serve: (model, memory, port, webChat, benchmark) => serve(docker, model, memory, port, webChat, benchmark),
  };
}

async function localImage(docker, runtime) {
  if (runtime.source) {
    try {
      const format = '{{.Id}} {{.Os}}/{{.Architecture}} {{index .Config.Labels "org.opencontainers.image.revision"}}';
      const { stdout } = await docker(['image', 'inspect', '--format', format, runtime.image]);
      const [id, platform, revision] = stdout.trim().split(' ');
      if (platform === 'linux/arm64' && revision === runtime.revision) return id;
      throw new Error('Unexpected TensorFold image platform or source revision for ' + runtime.image);
    } catch (error) {
      if (/no such (image|object)/i.test(error.stderr ?? '')) return null;
      throw error;
    }
  }
  // docker save/load can preserve a local tag and config ID but lose RepoDigests.
  for (const ref of [runtime.image, 'q4chat/spark-vllm:63a160da-arm64']) {
    try {
      const { stdout } = await docker(['image', 'inspect', '--format', '{{.Id}} {{.Os}}/{{.Architecture}}', ref]);
      const [id, platform] = stdout.trim().split(' ');
      const pinnedIds = [runtime.arm64Config, runtime.arm64Manifest, runtime.image.split('@')[1]];
      if (platform === 'linux/arm64' && (ref === runtime.image || pinnedIds.includes(id))) return id;
      throw new Error('Local vLLM image does not match the pinned ARM64 build: ' + ref);
    } catch (error) {
      if (!/no such (image|object)/i.test(error.stderr ?? '')) throw error;
    }
  }
  return null;
}

async function prepareSpark(docker, model) {
  const { stdout: storage } = await docker(['info', '--format', '{{.DockerRootDir}}'], { signal: localSignal })
    .catch(() => { throw new Error('Cannot reach Docker. Check that the local daemon is running and your user can access it.'); });
  let image = await localImage(docker, model.runtime);
  if (!image && process.env.Q4CHAT_OFFLINE === '1') {
    throw new Error('Offline setup requires the pinned ARM64 Docker image. Load the approved image archive first.');
  }
  if (!image && model.runtime.source) {
    const { source, revision, image: tag } = model.runtime;
    console.log('Building the MiaAI TensorFold image on the Spark. The initial CUDA build can take several minutes.');
    const built = await docker(['build', '--platform', 'linux/arm64', '--file', 'Dockerfile.source',
      '--label', 'org.opencontainers.image.revision=' + revision, '--tag', tag,
      source + '#' + revision + ':TensorFold'], { stdio: 'inherit' });
    if (built.code !== 0) throw new Error('TensorFold image build failed. Check the Docker build output and rerun setup.');
    image = await localImage(docker, model.runtime);
    if (!image) throw new Error('Docker could not resolve the TensorFold image after building it.');
  } else if (!image) {
    // The daemon may keep its storage in a directory inaccessible to this user.
    const disk = await statfs(storage.trim(), { bigint: true }).catch(() => null);
    if (disk && disk.bsize * disk.bavail < 11006086525n) {
      throw new Error('Insufficient space on the Docker volume for the 11 GB compressed vLLM image and its extracted layers.');
    }
    console.log('Pulling the pinned ARM64 vLLM image (11 GB compressed)…');
    const pulled = await docker(['pull', '--platform', 'linux/arm64', model.runtime.image], { stdio: 'inherit' });
    if (pulled.code !== 0) throw new Error('Docker image pull failed. Check Docker storage and registry access, then rerun setup.');
    image = await localImage(docker, model.runtime);
    if (!image) throw new Error('Docker could not resolve the pinned ARM64 image after download.');
  }
  try {
    const { stdout } = await docker(['run', '--rm', '--pull=never', '--platform', 'linux/arm64', '--gpus', 'all',
      '--entrypoint', 'nvidia-smi', image, '--query-gpu=name', '--format=csv,noheader'], { signal: localSignal, timeout: 60000 });
    if (!/^(?:NVIDIA\s+)?GB10$/i.test(stdout.trim())) throw new Error('GB10 unavailable');
  } catch {
    localSignal.throwIfAborted();
    throw new Error('Docker cannot access the GB10. Check the NVIDIA Container Toolkit and Docker GPU runtime.');
  }
}

async function currentContainer(docker) {
  let stdout;
  try {
    ({ stdout } = await docker(['container', 'inspect', '--format',
      '[{{json .Id}},{{json .State.Status}},{{json .Config.Labels}},{{json .Mounts}}]', name]));
  } catch (error) {
    if (/no such (container|object)/i.test(error.stderr ?? '')) return null;
    throw error;
  }
  const [id, state, labels, mounts] = JSON.parse(stdout);
  if (!/^[0-9a-f]{64}$/.test(id)) throw new Error('Could not identify the Spark container.');
  if (labels?.['q4chat.scope'] !== scope) throw new Error('Docker container name already in use: ' + name);
  const directory = directoryForSocket(labels['q4chat.socket']);
  const bound = mounts?.some(m => m.Type === 'bind' && m.Destination === '/run/q4chat' && m.Source === directory);
  return { id, state, labels, socketDir: bound ? directory : null };
}

async function removeContainer(docker, id) {
  try {
    await docker(['rm', '--force', id]);
  } catch (error) {
    if (!/no such (container|object)/i.test(error.stderr ?? '')) throw error;
  }
}

function directoryForSocket(token) {
  if (typeof token !== 'string' || !/^[a-f0-9]{32}$/.test(token)) return null;
  return join(socketRoot, token);
}

async function ensureSocketRoot() {
  await mkdir(socketRoot, { recursive: true, mode: 0o700 });
  const stat = await lstat(socketRoot);
  if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o077)) {
    throw new Error('Expected a private socket directory owned by you at ' + socketRoot);
  }
}

// Hold the TCP listener for the entire session. Each upstream connection goes
// to the private bind mount of one container, even when another service exits.
async function listenForContainer(directory, port) {
  const clients = new Set();
  const server = createServer({ allowHalfOpen: true }, client => {
    clients.add(client);
    const upstream = createConnection({ path: join(directory, 'api.sock'), allowHalfOpen: true });
    upstream.on('error', () => client.destroy());
    client.on('error', () => upstream.destroy());
    client.on('close', () => { clients.delete(client); upstream.destroy(); });
    client.pipe(upstream).pipe(client);
  });
  const actualPort = await listenOnLoopback(server, port ?? 0);
  return {
    endpoint: 'http://127.0.0.1:' + actualPort + '/v1',
    close: () => {
      const closed = new Promise(resolve => server.close(resolve));
      for (const client of clients) client.destroy();
      return closed;
    },
  };
}

function ownerAlive(labels) {
  const pid = Number(labels['q4chat.pid']);
  if (!Number.isSafeInteger(pid) || pid < 1) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return error.code !== 'ESRCH'; }
}

async function mountFile(args, directory, file, target) {
  const source = await realpath(join(directory, file));
  const field = '"source=' + source.replaceAll('"', '""') + '"';
  args.push('--mount', 'type=bind,' + field + ',target=' + target + ',readonly');
}

async function createContainer(docker, model, directory, action, socketToken, key, draft) {
  const { runtime } = model;
  const image = await localImage(docker, runtime);
  if (!image) throw new Error('The configured Spark image is missing. Run q4chat local setup for this recipe.');
  const args = ['create', '--name', name, '--pull=never', '--platform', 'linux/arm64',
    '--label', 'q4chat.scope=' + scope, '--label', 'q4chat.runtime=' + runtime.id,
    '--label', 'q4chat.model=' + model.revision, '--label', 'q4chat.path=' + directory,
    '--label', 'q4chat.socket=' + socketToken,
    '--mount', 'type=bind,source=' + directoryForSocket(socketToken) + ',target=/run/q4chat',
    '--label', 'q4chat.action=' + action, '--label', 'q4chat.pid=' + process.pid,
    '--gpus', 'all', '--shm-size', '16g', '--ulimit', 'memlock=-1', '--ulimit', 'stack=67108864'];
  // Mount only pinned files. HF snapshot symlinks point outside their snapshot,
  // and external directories can contain additional, unverified Python modules.
  for (const file of model.files) {
    await mountFile(args, directory, file.path, '/model/' + file.path);
  }
  if (runtime.draft) {
    for (const file of draftFor(model).files) await mountFile(args, draft, file.path, '/dflash2/' + file.path);
    for (const file of ['tokenizer.json', 'chat_template.jinja']) {
      await mountFile(args, directory, 'tokenizer-compat/' + file, '/model/' + file);
    }
    const { environment, command } = tensorFoldArgs(runtime, containerSocket);
    args.push('--network', 'none', '--user', process.getuid() + ':' + process.getgid(), '--env', 'HOME=/tmp',
      '--env', 'TENSORFOLD_API_KEY', ...environment, '--entrypoint', 'tensorfold-native', image, ...command);
    const { stdout } = await docker(args, { env: { TENSORFOLD_API_KEY: key } });
    return stdout.trim();
  }
  args.push('--network', 'host', '--env', 'VLLM_HOST_IP=127.0.0.1',
    '--env', 'GLOO_SOCKET_IFNAME=lo', '--env', 'NCCL_SOCKET_IFNAME=lo',
    '--volume', name + '-' + runtime.id + '-cache:/root/.cache',
    '--env', 'HF_HUB_OFFLINE=1', '--env', 'TRANSFORMERS_OFFLINE=1', '--env', 'VLLM_NO_USAGE_STATS=1',
    '--env', 'VLLM_API_KEY', '--entrypoint', 'vllm', image, 'serve', '/model',
    '--uds', containerSocket, '--served-model-name', runtime.apiModel,
    '--gpu-memory-utilization', '0.62', '--max-model-len', String(runtime.context), '--max-num-seqs', '8',
    '--enable-prefix-caching', '--tensor-parallel-size', '1', '--disable-flashinfer-autotune',
    '--kv-cache-dtype', 'fp8', '--trust-remote-code', '--engram-config', '{"disk_offload":true}',
    '--reasoning-parser', 'qwen4', '--tool-call-parser', 'qwen4', '--enable-auto-tool-choice',
    '--speculative-config', '{"method":"mtp","num_speculative_tokens":1,"index_share_for_mtp_iteration":true}');
  const { stdout } = await docker(args, { env: { VLLM_API_KEY: key } });
  return stdout.trim();
}

async function waitForModel(docker, id, directory, endpoint, model, key, signal) {
  const engine = model.runtime.draft ? 'TensorFold' : 'vLLM';
  console.error('Loading Qwen4 in ' + engine + '. Initial GPU compilation can take several minutes.');
  let socketReady = false;
  let nextProgress = Date.now() + 30000;
  for (;;) {
    signal.throwIfAborted();
    if (!socketReady) {
      const socket = await lstat(join(directory, 'api.sock')).catch(error => {
        if (error.code !== 'ENOENT') throw error;
      });
      if (socket) {
        if (!socket.isSocket()) throw new Error('Expected a Unix socket from the Spark container.');
        // vLLM creates the socket as root. Only this user can traverse its private parent.
        if (!model.runtime.draft) await docker(['exec', id, 'chmod', '0666', containerSocket], { signal });
        socketReady = true;
      }
    }
    if (socketReady) {
      const probe = await fetch(endpoint + '/models', {
        redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(3000)]),
      }).catch(() => null);
      if (probe) {
        const status = probe.status;
        await probe.body?.cancel();
        if (status === 401) break;
        if (status === 200) throw new Error(engine + ' accepted a model request without a Bearer key.');
      }
    }
    const { stdout } = await docker(['inspect', '--format', '{{.State.Running}}', id], { signal });
    if (stdout.trim() !== 'true') {
      const logs = await docker(['logs', '--tail', '15', id]).catch(() => ({}));
      const tail = ((logs.stdout ?? '') + (logs.stderr ?? '')).replaceAll(key, '[redacted]').trim();
      throw new Error(engine + ' exited during startup. ' + tail);
    }
    if (Date.now() >= nextProgress) {
      console.error('Still loading or compiling. Follow startup with: docker logs -f ' + name);
      nextProgress = Date.now() + 30000;
    }
    await sleep(1000, undefined, { signal });
  }
  await checkCompletion(endpoint, key, model.runtime.apiModel, { chat_template_kwargs: templateFor(model) }, signal);
}

// Serialize discovery and startup, then let a chat attach while serve owns the container.
async function acquire(docker, model, directory, action, port, key, draft) {
  return withLock(join(root, 'spark-start.lock'), async () => {
    await ensureSocketRoot();
    const existing = await currentContainer(docker);
    if (existing) {
      const { labels, socketDir } = existing;
      if (!ownerAlive(labels) || existing.state === 'exited' || existing.state === 'dead') {
        await removeContainer(docker, existing.id);
        if (socketDir) await rm(socketDir, { recursive: true, force: true });
      } else if (existing.state === 'running' && labels['q4chat.action'] === 'serve' && action !== 'serve' &&
          labels['q4chat.runtime'] === model.runtime.id && labels['q4chat.model'] === model.revision &&
          labels['q4chat.path'] === directory) {
        if (!socketDir) throw new Error('Restart the active Spark service with this version to use its private socket.');
        // Attach through this container's socket, including after its public port is reused.
        const relay = await listenForContainer(socketDir);
        try {
          await checkCompletion(relay.endpoint, key, model.runtime.apiModel, { chat_template_kwargs: templateFor(model) });
          return relay;
        } catch (error) {
          await relay.close();
          throw error;
        }
      } else {
        throw new Error('A q4chat Spark session is already active. Stop it before starting another model service.');
      }
    }

    const socketToken = randomUUID().replaceAll('-', '');
    const socketDir = directoryForSocket(socketToken);
    await mkdir(socketDir, { mode: 0o700 });
    let relay;
    let id;
    const close = async () => {
      await relay?.close();
      if (id) await removeContainer(docker, id);
      await rm(socketDir, { recursive: true, force: true });
    };
    try {
      relay = await listenForContainer(socketDir, port);
      id = await createContainer(docker, model, directory, action, socketToken, key, draft);
      localSignal.throwIfAborted();
      await docker(['start', id]);
      const signal = AbortSignal.any([localSignal, AbortSignal.timeout(30 * 60_000)]);
      await waitForModel(docker, id, socketDir, relay.endpoint, model, key, signal);
      return { id, endpoint: relay.endpoint, close };
    } catch (error) {
      await close();
      throw error;
    }
  });
}

async function smokeTest(docker, model, path, draft) {
  const key = await apiKey();
  const session = await acquire(docker, model, path, 'setup', null, key, draft);
  await session.close();
  console.log('Verified authenticated model discovery and the first ' + (draft ? 'TensorFold' : 'vLLM') + ' reply.');
}

async function chat(docker, model, memory) {
  if (!process.stdin.isTTY) throw new Error('Local chat requires an interactive terminal.');
  const { record } = await validateRuntime(model, memory);
  const key = await apiKey();
  const session = await acquire(docker, model, record.path, 'chat', null, key, record.draft?.path);
  try {
    await terminalChat({ baseUrl: session.endpoint, key, model: model.runtime.apiModel, maxTokens: 1024,
      chatTemplateKwargs: templateFor(model), signal: localSignal });
  } finally {
    await session.close();
  }
}

async function serve(docker, model, memory, port, webChat = false, benchmark) {
  const { record } = await validateRuntime(model, memory);
  const key = await apiKey();
  const { id, endpoint, close } = await acquire(docker, model, record.path, benchmark ? 'benchmark' : 'serve', port, key, record.draft?.path);
  let web;
  try {
    if (benchmark) return await benchmark({ baseUrl: endpoint, key, model: model.runtime.apiModel, checkpoint: model.id,
      chatTemplateKwargs: templateFor(model), signal: localSignal }, model.runtime.draft ? 'tensorfold-dflash2' : 'vllm-mtp');
    console.log('Base URL: ' + endpoint + '\nModel: ' + model.runtime.apiModel +
      '\nLocal Bearer key: q4chat local key\nPress Ctrl-C to stop.');
    if (webChat) {
      web = await openLocalWeb({ endpoint, key, model: model.runtime.apiModel,
        vision: true, thinking: thinkingFor(model), signal: localSignal });
    }
    const result = await docker(['wait', id], { timeout: 0, signal: localSignal }).catch(error => {
      if (error.name === 'AbortError' && localSignal.aborted) return null;
      throw error;
    });
    if (result) throw new Error('Spark server stopped (container exit ' + result.stdout.trim() + ').');
  } finally {
    await web?.close();
    await close();
  }
}
