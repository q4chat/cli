import { createHash } from 'node:crypto';
import { downloadSources, sourceUrl } from './catalog.mjs';
import { upstream } from './transport.mjs';
import { localSignal } from './system.mjs';

const sampleBytes = 256 * 1024;
const labels = { huggingface: 'Hugging Face', modelscope: 'ModelScope', 'hf-mirror': 'HF Mirror' };

function sampleFile(files) {
  return files.reduce((largest, file) => file.bytes > largest.bytes ? file : largest);
}

async function sample(file, source, signal) {
  const size = Math.min(file.bytes, sampleBytes);
  const response = await upstream(sourceUrl(file, source),
    { 'Accept-Encoding': 'identity', Range: 'bytes=0-' + (size - 1) }, 'GET', signal);
  const range = response.headers.get('content-range');
  const encoding = response.headers.get('content-encoding');
  const valid = (response.status === 206 && range === `bytes 0-${size - 1}/${file.bytes}`) ||
    (response.status === 200 && size === file.bytes);
  if (!valid || encoding && encoding !== 'identity' || !response.body) {
    await response.body?.cancel();
    throw new Error('HTTP ' + response.status + ' or invalid range');
  }
  const reader = response.body.getReader();
  const hash = size === file.bytes ? createHash('sha256') : null;
  let received = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      received += value.byteLength;
      if (received > size) throw new Error('Mirror returned too many bytes');
      hash?.update(value);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  if (received !== size || hash && hash.digest('hex') !== file.sha256) throw new Error('Sample size or checksum mismatch');
  return received;
}

export async function probeMirrors(packages) {
  return Promise.all(downloadSources.map(async source => {
    const name = labels[source];
    if (!packages.every(files => files.every(file => sourceUrl(file, source)))) {
      return { source, name, error: 'No matching pinned checkpoint' };
    }
    const signal = AbortSignal.any([localSignal, AbortSignal.timeout(9000)]);
    const start = performance.now();
    try {
      const sizes = await Promise.all(packages.map(files => sample(sampleFile(files), source, signal)));
      const elapsed = Math.max(1, performance.now() - start);
      return { source, name, elapsed, bytesPerSecond: sizes.reduce((sum, size) => sum + size, 0) / (elapsed / 1000) };
    } catch {
      return { source, name, error: 'Unreachable or invalid download sample' };
    }
  }));
}

export function reportMirrors(results) {
  for (const entry of results) {
    console.log(entry.name + ' · ' + (entry.error ?? Math.round(entry.elapsed) + ' ms · ' +
      (entry.bytesPerSecond / 1_000_000).toFixed(2) + ' MB/s sample'));
  }
  const ranked = results.filter(entry => !entry.error).sort((a, b) => b.bytesPerSecond - a.bytesPerSecond);
  if (ranked.length) console.log('Recommended for this network: --source ' + ranked[0].source);
  return ranked.map(entry => entry.source);
}
