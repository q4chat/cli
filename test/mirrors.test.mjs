import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { checkSource, draftFor, modelById, normalizeSource, sourceUrl } from '../lib/local/catalog.mjs';
import { probeMirrors, reportMirrors } from '../lib/local/mirrors.mjs';

test('mirror URLs retain the pinned revision and ModelScope coverage is explicit', () => {
  const mac = modelById('qwen4-35b-a3b-mlx-4bit');
  const spark = modelById('qwen4-35b-a3b-fp8');
  assert.equal(normalizeSource('HF'), 'huggingface');
  assert.equal(normalizeSource(), 'auto');
  assert.throws(() => normalizeSource('invalid'), /Choose auto/);
  for (const file of mac.files) {
    const hf = new URL(sourceUrl(file, 'huggingface'));
    const mirror = new URL(sourceUrl(file, 'hf-mirror'));
    const modelscope = new URL(sourceUrl(file, 'modelscope'));
    assert.equal(mirror.hostname, 'hf-mirror.com');
    assert.equal(mirror.pathname, hf.pathname);
    assert.match(modelscope.searchParams.get('Revision'), /^[a-f0-9]{40}$/);
    assert.equal(modelscope.searchParams.get('FilePath'), file.path);
  }
  checkSource(draftFor(mac), 'modelscope');
  assert.throws(() => checkSource(spark, 'modelscope'), /unavailable/);
});

test('mirror probe scores actual bytes and rejects a mismatched object', async t => {
  const bytes = Buffer.from('verified config');
  const file = { bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'),
    urls: { huggingface: 'https://huggingface.co/owner/repo/resolve/123/config.json',
      modelscope: 'https://modelscope.cn/api/v1/models/owner/repo/repo' } };
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(options.headers.Range, 'bytes=0-' + (bytes.length - 1));
    if (url.hostname === 'hf-mirror.com') return new Response('missing', { status: 404 });
    return new Response(url.hostname === 'modelscope.cn' ? bytes : Buffer.alloc(bytes.length), { status: 200 });
  });
  const probes = await probeMirrors([[file]]);
  assert.deepEqual(reportMirrors(probes), ['modelscope']);
});
