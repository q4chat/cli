import { positiveInt, writeAtomic } from '../config.mjs';
import { release, sparkModel, modelById, checkSource, contextFor, catalogUrl } from './catalog.mjs';
import { manageSignals, platformMemory, withLock } from './system.mjs';
import { installation, installLock, pullWeights, register } from './weights.mjs';
import * as nano from './runtime.mjs';

export const localHelp = `Local deployment · Node.js 22.18+ (arm64)
  Apple Silicon, macOS 15+      qwen4-35b-a3b-mlx-4bit
  DGX Spark, 128 GB, Linux      qwen4-35b-a3b-fp8 (vLLM, Docker with GPU access)

  local pull <model-id> [--source huggingface|modelscope]
  local setup [--model <model-id>] [--model-dir <path>] [--source <name>] [--dflash]
  local chat [--model <model-id>]
  local serve [--model <model-id>] [--port 8088]
  local key                  Print the local API Bearer key

Choose a released checkpoint at ${catalogUrl}.`;

const flags = {
  pull: ['source'],
  setup: ['model', 'model-dir', 'source', 'dflash'],
  chat: ['model'],
  serve: ['model', 'port'],
  key: [],
};

export async function local(args, values) {
  const [action, argument, ...extra] = args;
  if (!action || action === 'help' || values.help) return console.log(localHelp);
  if (!Object.hasOwn(flags, action) || extra.length || (action === 'pull' ? !argument : argument !== undefined)) {
    throw new Error('Run q4chat local --help for local commands.');
  }
  if (Object.keys(values).some(flag => !flags[action].includes(flag))) throw new Error('An option is unavailable for local ' + action + '.');
  if (values['model-dir'] && values.source) throw new Error('Choose either --model-dir or a download source.');
  const [major, minor] = process.versions.node.split('.').map(Number);
  if (major < 22 || (major === 22 && minor < 18)) throw new Error('Install Node.js 22.18 or newer.');

  const defaultModel = process.platform === 'linux' ? sparkModel.id : release.defaultModel;
  const modelId = action === 'pull' ? argument : values.model ??
    (action === 'setup' ? defaultModel : await nano.defaultInstalledModel());
  if (action !== 'key' && !modelId) {
    throw new Error('Install a model with q4chat local setup --model ' + defaultModel + '.');
  }
  const model = action === 'key' ? null : modelById(modelId);
  if (model && (model.runtime?.platform ?? 'darwin') !== process.platform) {
    throw new Error('Choose the local checkpoint for your platform. Run q4chat local --help.');
  }
  const source = values.source ?? 'huggingface';
  if (action === 'pull' || action === 'setup') checkSource(model, source);
  if (!['key', 'pull'].includes(action) && !model.runtime) {
    throw new Error(model.id + ' can be downloaded, but has no local runtime. See ' + catalogUrl);
  }
  const draftModel = values.dflash ? model.runtime?.draft : null;
  if (values.dflash && !draftModel) throw new Error('DFlash2 has not been validated for ' + model.id + '.');
  if (draftModel) checkSource(draftModel, source);
  const port = action === 'serve' ? positiveInt(values.port ?? 8088, 'port', 65535) : null;
  manageSignals();
  const memory = await platformMemory();
  if (action === 'key') return nano.printLocalKey();
  const runtime = model === sparkModel && action !== 'pull'
    ? await import('./spark.mjs').then(spark => spark.sparkRuntime()) : nano;
  if (action === 'chat') return runtime.chat(model, memory);
  if (action === 'serve') return runtime.serve(model, memory, port);
  if (action === 'setup') contextFor(model, memory);

  await withLock(installLock(model), async () => {
    if (action === 'setup' && model === sparkModel) await runtime.prepareSpark(model);
    const previous = await installation(model);
    const weights = await pullWeights(model, source, values['model-dir']);
    const same = previous.path === weights.path && JSON.stringify(previous.verified) === JSON.stringify(weights.verified);
    const record = {
      ...weights, model: model.id, revision: model.revision,
      runnable: Boolean(same && previous.runnable), runtime: same ? previous.runtime : undefined,
      draft: same ? previous.draft : undefined,
    };
    // Keep a working external installation until its replacement passes inference.
    if (action === 'pull' || !previous.runnable || same) await register(model, record);
    if (action === 'setup') {
      const draft = draftModel ? await withLock(installLock(draftModel), async () => {
        const files = await pullWeights(draftModel, source);
        await register(draftModel, files);
        return files;
      }) : undefined;
      await runtime.smokeTest(model, record.path, memory, draft?.path);
      await register(model, { ...record, runnable: true, runtime: model.runtime.id, draft });
      await writeAtomic(nano.defaultModelPath, JSON.stringify({ model: model.id }) + '\n');
      console.log('Ready: ' + record.path + '\nNext: q4chat local chat or q4chat local serve');
    } else {
      console.log('Downloaded and verified: ' + record.path);
    }
  });
}
