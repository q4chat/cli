import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { root } from './system.mjs';

export const catalogUrl = 'https://qwen4.chat/models#model-downloads';
export const release = JSON.parse(readFileSync(new URL('./release.json', import.meta.url), 'utf8'));
export const sparkModel = JSON.parse(readFileSync(new URL('./spark-model.json', import.meta.url), 'utf8'));
for (const file of sparkModel.files) {
  file.urls = { huggingface: 'https://huggingface.co/' + sparkModel.repository +
    '/resolve/' + sparkModel.revision + '/' + file.path };
}
release.models.push(sparkModel);

export function modelById(id) {
  const model = release.models.find(model => model.id === id);
  if (!model) throw new Error('Unknown local model "' + id + '". See ' + catalogUrl);
  return model;
}

export function checkSource(model, source, files = model.files) {
  if (!files.every(file => Object.hasOwn(file.urls, source))) {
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
  return 'q4chat local setup --model ' + model.id;
}
