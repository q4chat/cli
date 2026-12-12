import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { lstat, realpath, rename, rm, statfs, writeFile } from 'node:fs/promises';
import { readJson, writeAtomic } from '../config.mjs';
import { checkSource, modelRoot, sourceUrl } from './catalog.mjs';
import { installTool } from './tools.mjs';
import { withArtifactTransport } from './transport.mjs';
import { probeMirrors, reportMirrors } from './mirrors.mjs';
import { assertOrdinary, info, localSignal, onDeviceEnv, privateDir, run, verified } from './system.mjs';

const GB = 1_000_000_000;
function sizeText(bytes) {
  if (bytes >= GB) return (bytes / GB).toFixed(2) + ' GB';
  if (bytes >= 1_000_000) return (bytes / 1_000_000).toFixed(2) + ' MB';
  if (bytes >= 1_000) return (bytes / 1_000).toFixed(2) + ' KB';
  return bytes + ' bytes';
}
export const installLock = model => modelRoot(model) + '.lock';

function fingerprint(stat) {
  return [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(':');
}

async function inspect(directory, files, known = {}, managed = false) {
  const marks = {};
  const missing = [];
  for (const file of files) {
    const path = join(directory, file.path);
    const stat = await info(path);
    if (managed) await assertOrdinary(path);
    const mark = stat?.isFile() ? fingerprint(stat) : null;
    if (mark && stat.size === file.bytes && (known[file.path] === mark || await verified(path, file))) {
      const current = await info(path);
      if (current && fingerprint(current) === mark) {
        marks[file.path] = mark;
        continue;
      }
    }
    missing.push(file);
  }
  return { marks, missing };
}

export async function installation(model) {
  return readJson(join(modelRoot(model), 'installed.json'));
}

export async function register(model, record) {
  await writeAtomic(join(modelRoot(model), 'installed.json'), JSON.stringify(record, null, 2) + '\n');
}

function showPlan(model, source, directory, missing, reusable, status) {
  console.log([
    model.id + ' · ' + model.format + ' ' + model.quantization,
    model.repository + '@' + model.revision,
    'Source: ' + source,
    'Target: ' + directory,
    'Reusable: ' + reusable + '/' + model.files.length + ' files · Download: ' + sizeText(missing) + (status ? ' · ' + status : ''),
  ].join('\n'));
}

function hfSnapshot(model) {
  const hfHome = process.env.HF_HOME || join(process.env.XDG_CACHE_HOME || join(homedir(), '.cache'), 'huggingface');
  const hub = process.env.HF_HUB_CACHE || process.env.HUGGINGFACE_HUB_CACHE || join(hfHome, 'hub');
  return join(hub, 'models--' + model.repository.replaceAll('/', '--'), 'snapshots', model.revision);
}

async function fromExternal(model, input, source, known = {}) {
  const directory = await realpath(input).catch(error => {
    if (error.code === 'ENOENT') throw new Error('Model directory does not exist: ' + input);
    throw error;
  });
  if (!(await info(directory))?.isDirectory()) throw new Error('Expected a model directory: ' + input);
  const checked = await inspect(directory, model.files, known);
  if (checked.missing.length) throw new Error('Missing or incorrect files in ' + directory + ': ' +
    checked.missing.map(file => file.path).join(', ') + '. External files were left untouched.');
  showPlan(model, source, directory, 0, model.files.length, 'verified local copy');
  return { path: directory, verified: checked.marks, external: true };
}

async function discard(input) {
  await assertOrdinary(input);
  await rm(input, { force: true });
}

async function download(model, source, modelDirectory, files, stageDirectory) {
  await privateDir(stageDirectory);
  const useCurl = model.runtime?.platform === 'linux';
  const remaining = [];
  let completed = 0;
  let savedBytes = 0;
  for (const file of files) {
    const staged = join(stageDirectory, file.path);
    if (file.path.includes('/')) {
      for (const parent of [dirname(staged), dirname(join(modelDirectory, file.path))]) {
        await privateDir(parent);
        if (!(await lstat(parent)).isDirectory()) throw new Error('Expected a directory at ' + parent);
      }
    }
    await assertOrdinary(staged);
    await assertOrdinary(staged + '.aria2');
    const partial = await info(staged);
    const progress = await info(staged + '.aria2');
    if (await verified(staged, file)) {
      await rename(staged, join(modelDirectory, file.path));
      await discard(staged + '.aria2');
      completed++;
      continue;
    }
    if (partial && (partial.size > file.bytes || partial.size === file.bytes && !progress)) {
      await discard(staged);
      await discard(staged + '.aria2');
    } else if (partial && useCurl) {
      savedBytes += partial.size;
    } else if (partial && progress) {
      savedBytes += Math.min(file.bytes, partial.blocks * 512);
    }
    remaining.push(file);
  }

  const bytes = remaining.reduce((sum, file) => sum + file.bytes, 0) - savedBytes;
  showPlan(model, source, modelDirectory, Math.max(0, bytes), model.files.length - remaining.length,
    savedBytes ? sizeText(savedBytes) + ' of partial files on disk' : '');
  if (!remaining.length) return;
  if (process.env.Q4CHAT_OFFLINE === '1') {
    throw new Error('Offline setup needs verified local files: ' + remaining.map(file => file.path).join(', ') +
      '. Supply the pinned snapshot with --model-dir or import it into the Hugging Face cache.');
  }

  const { bsize, bavail } = await statfs(stageDirectory, { bigint: true });
  const free = bsize * bavail;
  if (free < BigInt(Math.ceil(Math.max(0, bytes) + 250_000_000))) {
    throw new Error('Insufficient free disk on the model volume. Need about ' + sizeText(bytes + 250_000_000) +
      ' and have ' + sizeText(Number(free)) + '.');
  }
  if (useCurl) {
    for (const file of remaining) {
      const staged = join(stageDirectory, file.path);
      console.log('Downloading ' + file.path + ' (' + sizeText(file.bytes) + ')');
      const result = await run('curl', [
        '--disable', '--fail', '--location', '--proto', '=https', '--proto-redir', '=https',
        '--retry', '3', '--connect-timeout', '30', '--speed-limit', '1', '--speed-time', '90',
        '--continue-at', '-', '--output', staged, sourceUrl(file, source),
      ], { stdio: 'inherit' }).catch(error => {
        if (error.code === 'ENOENT') throw new Error('Install curl on the Spark to download model files.');
        throw error;
      });
      if (result.code !== 0) {
        if (result.code === 33) await discard(staged); // Upstream refused this resume offset.
        throw new Error('Download failed for ' + file.path + '. Rerun the same command to resume.');
      }
      if (!await verified(staged, file)) {
        await discard(staged);
        throw new Error('Checksum failed for ' + file.path + '. Rerun the same command to retrieve it again.');
      }
      await rename(staged, join(modelDirectory, file.path));
    }
    return;
  }
  const aria = await installTool('aria2');
  const list = join(stageDirectory, 'download-list.txt');
  const result = await withArtifactTransport(remaining, source, async urls => {
    await writeFile(list, remaining.map((file, index) =>
      urls[index] + '\n  out=' + file.path + '\n  checksum=sha-256=' + file.sha256).join('\n') + '\n', { mode: 0o600 });
    return run(aria, [
      '--no-conf=true', '--dir=' + stageDirectory, '--input-file=' + list,
      '--continue=true', '--auto-file-renaming=false', '--allow-overwrite=false', '--file-allocation=none',
      '--check-integrity=true', '--max-concurrent-downloads=2', '--max-connection-per-server=1', '--split=1',
      '--check-certificate=true', '--enable-rpc=false', '--remote-time=false', '--summary-interval=5',
      '--retry-wait=3', '--max-tries=4', '--timeout=60', '--console-log-level=warn',
    ], { stdio: 'inherit', env: onDeviceEnv() });
  });
  const bad = [];
  for (const file of remaining) {
    const staged = join(stageDirectory, file.path);
    if (await verified(staged, file)) {
      await rename(staged, join(modelDirectory, file.path));
      await discard(staged + '.aria2');
      completed++;
    } else {
      bad.push(file.path);
      const stat = await info(staged);
      if (stat?.size === file.bytes && !await info(staged + '.aria2')) await discard(staged);
    }
  }
  if (bad.length) throw new Error('Download or checksum failed (aria2 exit ' + (result.code ?? result.signal) + '): ' +
    bad.join(', ') + '. Rerun the same command to resume or repair the missing files.');
  localSignal.throwIfAborted();
  console.log('Verified ' + completed + ' retrieved files.');
}

export async function pullWeights(model, source, external) {
  checkSource(model, source);
  const home = modelRoot(model);
  const prior = await installation(model);
  if (external) return fromExternal(model, resolve(external), 'existing directory',
    prior.path === resolve(external) ? prior.verified : {});
  if (prior.external && typeof prior.path === 'string') {
    try { return await fromExternal(model, prior.path, 'registered directory', prior.verified); }
    catch (error) { localSignal.throwIfAborted(); console.error(error.message); }
  }
  const cache = hfSnapshot(model);
  if (await info(cache)) {
    try { return await fromExternal(model, cache, 'Hugging Face cache'); }
    catch (error) { localSignal.throwIfAborted(); console.error(error.message); }
  }
  const directory = join(home, 'weights');
  await privateDir(directory);
  for (const folder of [directory, join(home, 'staging')]) {
    if (await info(folder) && !(await lstat(folder)).isDirectory()) {
      throw new Error('Expected a private managed directory at ' + folder);
    }
  }
  const checked = await inspect(directory, model.files, prior.path === directory ? prior.verified : {}, true);
  if (!checked.missing.length) showPlan(model, source, directory, 0, model.files.length);
  else if (source !== 'auto' || process.env.Q4CHAT_OFFLINE === '1') {
    await download(model, source === 'auto' ? 'huggingface' : source, directory, checked.missing, join(home, 'staging'));
  }
  else {
    const candidates = reportMirrors(await probeMirrors([checked.missing]));
    localSignal.throwIfAborted();
    if (!candidates.length) throw new Error('No mirror passed the network probe. Try an explicit --source to retry.');
    let pending = checked.missing;
    for (const [index, candidate] of candidates.entries()) {
      try {
        await download(model, candidate, directory, pending, join(home, 'staging'));
        break;
      } catch (error) {
        localSignal.throwIfAborted();
        if (index === candidates.length - 1) throw error;
        console.error(error.message + ' Trying ' + candidates[index + 1] + '.');
        pending = (await inspect(directory, pending, {}, true)).missing;
        if (!pending.length) break;
      }
    }
  }
  const final = await inspect(directory, model.files, checked.marks, true);
  if (final.missing.length) throw new Error('Verification failed: ' + final.missing.map(file => file.path).join(', '));
  return { path: directory, verified: final.marks, external: false };
}

export async function checkRegisteredWeights(model, installed) {
  if (!installed.path || !installed.verified) return ['model installation'];
  return (await inspect(installed.path, model.files, installed.verified, !installed.external)).missing.map(file => file.path);
}
