import { createHash, randomUUID } from 'node:crypto';
import { spawn, execFile } from 'node:child_process';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, rename, rm, stat, lstat, readFile, writeFile, link, unlink } from 'node:fs/promises';
import { homedir, totalmem } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';

export const exec = promisify(execFile);
const dataHome = process.platform === 'linux'
  ? process.env.XDG_DATA_HOME || join(homedir(), '.local', 'share')
  : join(homedir(), 'Library', 'Application Support');
export const root = resolve(process.env.Q4CHAT_LOCAL_DIR || join(dataHome, 'q4chat', 'local'));
const controller = new AbortController();
export const localSignal = controller.signal;

export function manageSignals() {
  for (const name of ['SIGINT', 'SIGTERM']) process.once(name, () => {
    process.exitCode = name === 'SIGINT' ? 130 : 143;
    controller.abort(new Error('Interrupted. Rerun the same command to continue.'));
  });
}

export async function platformMemory() {
  if (process.platform === 'linux' && process.arch === 'arm64') {
    const { stdout } = await exec('nvidia-smi', ['--query-gpu=name', '--format=csv,noheader'], { timeout: 15000 })
      .catch(() => { throw new Error('Cannot query the NVIDIA GPU. Check the DGX Spark driver and nvidia-smi.'); });
    // Linux excludes firmware-reserved memory from MemTotal on the 128 GB SKU.
    if (!/^(?:NVIDIA\s+)?GB10$/i.test(stdout.trim()) || totalmem() < 110 * 2 ** 30) {
      throw new Error('This local profile requires a single NVIDIA GB10 in a 128 GB DGX Spark.');
    }
    return totalmem() / 2 ** 30;
  }
  if (process.platform !== 'darwin' || process.arch !== 'arm64') {
    throw new Error('Local deployment requires native arm64 Node on Apple Silicon or a 128 GB NVIDIA DGX Spark.');
  }
  const { stdout } = await exec('/usr/bin/sw_vers', ['-productVersion']);
  if (Number(stdout.split('.')[0]) < 15) throw new Error('Local deployment requires macOS 15 or newer.');
  const { stdout: bytes } = await exec('/usr/sbin/sysctl', ['-n', 'hw.memsize']);
  return Number(bytes) / 2 ** 30;
}

export function privateDir(path) {
  return mkdir(path, { recursive: true, mode: 0o700 });
}

export async function info(path) {
  try { return await stat(path); } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

export async function sha256(path) {
  const hash = createHash('sha256');
  const stream = createReadStream(path, { highWaterMark: 1024 * 1024, signal: localSignal });
  for await (const bytes of stream) hash.update(bytes);
  return hash.digest('hex');
}

export async function verified(path, asset) {
  const file = await info(path);
  return file?.isFile() && file.size === asset.bytes && await sha256(path) === asset.sha256;
}

export async function assertOrdinary(path) {
  try {
    if (!(await lstat(path)).isFile()) throw new Error('Expected a regular managed file at ' + path);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

function alive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 1) return true;
  try { process.kill(pid, 0); return true; } catch (error) { return error.code !== 'ESRCH'; }
}

export async function withLock(filename, work) {
  await privateDir(dirname(filename));
  const candidate = filename + '.' + randomUUID();
  await writeFile(candidate, String(process.pid) + '\n', { flag: 'wx', mode: 0o600 });
  let acquired = false;
  let announced = false;
  try {
    while (!acquired) {
      localSignal.throwIfAborted();
      try {
        await link(candidate, filename);
        acquired = true;
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
        const owner = await readFile(filename, 'utf8').catch(error => {
          if (error.code === 'ENOENT') return null;
          throw error;
        });
        if (owner === null) continue;
        const pid = Number(owner);
        if (!alive(pid)) {
          throw new Error('A previous installation stopped abruptly. After confirming PID ' + pid +
            ' has exited, remove the lock file ' + filename + ' and retry. Partial weights are preserved.');
        }
        if (!announced) process.stderr.write('Waiting for another q4chat installation…\n');
        announced = true;
        await sleep(1000, undefined, { signal: localSignal });
      }
    }
    return await work();
  } finally {
    if (acquired) await unlink(filename);
    await unlink(candidate);
  }
}

export function child(command, args, options = {}) {
  const proc = spawn(command, args, options);
  const finished = new Promise((resolve, reject) => {
    proc.once('error', reject);
    proc.once('close', (code, signal) => resolve({ code, signal }));
  });
  // Callers may need to finish a handshake before awaiting process exit.
  finished.catch(() => {});
  return { proc, finished };
}

export async function run(command, args, options) {
  localSignal.throwIfAborted();
  const { proc, finished } = child(command, args, options);
  const stop = () => proc.kill('SIGTERM');
  localSignal.addEventListener('abort', stop, { once: true });
  try {
    const result = await finished;
    localSignal.throwIfAborted();
    return result;
  } finally {
    localSignal.removeEventListener('abort', stop);
  }
}

export function onDeviceEnv() {
  return {
    PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
    HOME: homedir(),
    LANG: 'en_US.UTF-8',
    TERM: process.env.TERM || 'dumb',
    TMPDIR: process.env.TMPDIR || '/tmp',
    HF_HUB_OFFLINE: '1',
    TRANSFORMERS_OFFLINE: '1',
    HF_HUB_DISABLE_TELEMETRY: '1',
    PYTHONNOUSERSITE: '1',
    PYTHONDONTWRITEBYTECODE: '1',
    TOKENIZERS_PARALLELISM: 'false',
  };
}

export async function getAsset(asset, output) {
  await privateDir(dirname(output));
  if (await verified(output, asset)) return;
  const temp = output + '.' + randomUUID();
  try {
    const response = await fetch(asset.url, { signal: AbortSignal.any([localSignal, AbortSignal.timeout(180_000)]) });
    if (!response.ok || !response.body) throw new Error('HTTP ' + response.status + ' downloading ' + asset.url);
    await pipeline(response.body, createWriteStream(temp, { flags: 'wx', mode: 0o600 }), { signal: localSignal });
    if (!await verified(temp, asset)) throw new Error('Checksum failed for ' + asset.url);
    await rename(temp, output);
  } finally {
    await rm(temp, { force: true });
  }
}
