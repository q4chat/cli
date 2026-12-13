import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { root } from './system.mjs';

export const catalogUrl = 'https://qwen4.chat/models#model-downloads';
export const release = JSON.parse(readFileSync(new URL('./release.json', import.meta.url), 'utf8'));
export const sparkModel = modelById('qwen4-35b-a3b-fp8');
export const downloadSources = ['huggingface', 'modelscope', 'hf-mirror'];

export function normalizeSource(source = 'auto') {
  const value = source.toLowerCase();
  if (value === 'hf') return 'huggingface';
  if (value === 'auto' || downloadSources.includes(value)) return value;
  throw new Error('Choose auto, huggingface (hf), modelscope, or hf-mirror as the download source.');
}

export function sourceUrl(file, source) {
  if (source !== 'hf-mirror') return file.urls[source];
  if (!file.urls.huggingface) return undefined;
  const url = new URL(file.urls.huggingface);
  url.hostname = 'hf-mirror.com';
  return url.href;
}

export function draftFor(model) {
  return release.drafts[model.runtime?.draft];
}

export function modelById(id) {
  const model = release.models.find(model => model.id === id);
  if (!model) throw new Error('Unknown local model "' + id + '". See ' + catalogUrl);
  return model;
}

export function checkSource(model, source, files = model.files) {
  if (source !== 'auto' && !files.every(file => sourceUrl(file, source))) {
    throw new Error('Download source "' + source + '" is unavailable for ' + model.id + '. See ' + catalogUrl);
  }
}

export function modelRoot(model) {
  return join(root, 'models', model.id, model.revision);
}

export function contextFor(model, memory) {
  if (model.runtime.platform === 'linux') return model.runtime.context;
  if (!Number.isFinite(memory) || memory < model.runtime.minimumMemoryGiB) {
    throw new Error(model.id + ' requires at least ' + model.runtime.minimumMemoryGiB +
      ' GB of unified memory in this release. You can still download weights with q4chat local pull ' + model.id + '.');
  }
  return model.runtime.context;
}

export function setupCommand(model) {
  const recipe = Object.entries(model.recipes ?? {}).find(([, runtime]) => runtime.id === model.runtime?.id);
  return 'q4chat local setup --model ' + model.id + (recipe ? ' --recipe ' + recipe[0] : '');
}
