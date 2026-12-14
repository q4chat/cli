import { once } from 'node:events';
import { config, positiveInt, writeAtomic } from '../config.mjs';
import { benchmarkOptions, runBenchmark } from '../benchmark.mjs';
import { release, sparkModel, modelById, checkSource, contextFor, draftFor, catalogUrl, normalizeSource } from './catalog.mjs';
import { probeMirrors, reportMirrors } from './mirrors.mjs';
import { localSignal, manageSignals, platformMemory, withLock } from './system.mjs';
import { installation, installLock, pullWeights, register } from './weights.mjs';
import * as nano from './runtime.mjs';
import { defaultApiPort } from './ports.mjs';

export const localHelp = `Local deployment · Node.js 22.18+ (arm64)
  Apple Silicon, macOS 15+      qwen4-35b-a3b-mlx-4bit
  DGX Spark, 128 GB, Linux      qwen4-35b-a3b-fp8 (vLLM or MiaAI TensorFold, Docker with GPU access)

  local mirrors [model-id] [--dflash]
  local pull <model-id> [--source auto|huggingface|modelscope|hf-mirror]
  local setup [--model <model-id>] [--model-dir <path>] [--source <name>] [--dflash] [--recipe vllm|tensorfold]
  Spark recipes: vllm (default), tensorfold (DFlash2 enabled)
  local chat [--model <model-id>]
  local serve [--model <model-id>] [--port ${defaultApiPort}]
  local web [--model <model-id>] [--port ${defaultApiPort}]   Open browser chat and start the local API
  local web --base-url http://127.0.0.1:1234/v1 --model <id> [--vision]
  local benchmark [--runs 3] [--max-tokens 128] [--submit]   Measure the installed model
  local key                  Print the local API Bearer key

Choose a released checkpoint at ${catalogUrl}.`;

const flags = {
  mirrors: ['dflash'],
  pull: ['source'],
  setup: ['model', 'model-dir', 'source', 'dflash', 'recipe'],
  chat: ['model'],
  serve: ['model', 'port'],
  web: ['model', 'port', 'base-url', 'vision'],
  benchmark: ['model', 'port', 'runs', 'max-tokens', 'submit', 'no-stream-usage', 'json'],
  key: [],
};

export async function local(args, values) {
  const [action, argument, ...extra] = args;
  if (!action || action === 'help' || values.help) return console.log(localHelp);
  if (!Object.hasOwn(flags, action) || extra.length || action === 'pull' && !argument ||
      argument !== undefined && !['pull', 'mirrors'].includes(action)) {
    throw new Error('Run q4chat local --help for local commands.');
  }
  if (Object.keys(values).some(flag => !flags[action].includes(flag))) throw new Error('An option is unavailable for local ' + action + '.');
  if (values['model-dir'] && values.source) throw new Error('Choose either --model-dir or a download source.');
  const [major, minor] = process.versions.node.split('.').map(Number);
  if (major < 22 || (major === 22 && minor < 18)) throw new Error('Install Node.js 22.18 or newer.');
  if (action === 'web' && values['base-url']) {
    if (values.port) throw new Error('Use --port only when starting the bundled inference server.');
    const settings = await config(values);
    manageSignals();
    const { openLocalWeb } = await import('./web.mjs');
    const web = await openLocalWeb({ endpoint: settings.baseUrl, key: settings.key, model: settings.model,
      vision: Boolean(values.vision), thinking: 'template', signal: localSignal });
    try {
      if (!localSignal.aborted) await once(localSignal, 'abort');
    } finally {
      await web.close();
    }
    return;
  }
  if (values.vision) throw new Error('Use --vision with --base-url for a vision-capable external local server.');

  const defaultModel = process.platform === 'linux' ? sparkModel.id : release.defaultModel;
  const modelId = action === 'mirrors' ? argument ?? defaultModel : action === 'pull' ? argument : values.model ??
    (action === 'setup' ? defaultModel : await nano.defaultInstalledModel());
  if (action !== 'key' && !modelId) {
    throw new Error('Install a model with q4chat local setup --model ' + defaultModel + '.');
  }
  let model = action === 'key' ? null : modelById(modelId);
  if (model && action !== 'mirrors' && (model.runtime?.platform ?? 'darwin') !== process.platform) {
    throw new Error('Choose the local checkpoint for your platform. Run q4chat local --help.');
  }
  const source = normalizeSource(values.source);
  if (action === 'pull' || action === 'setup') checkSource(model, source);
  if (!['key', 'pull', 'mirrors'].includes(action) && !model.runtime) {
    throw new Error(model.id + ' can be downloaded, but has no local runtime. See ' + catalogUrl);
  }
  const spark = model === sparkModel;
  if (values.recipe !== undefined && (!spark || !['vllm', 'tensorfold'].includes(values.recipe))) {
    throw new Error('On DGX Spark, choose --recipe vllm or --recipe tensorfold.');
  }
  if (spark && !['pull', 'mirrors'].includes(action)) {
    const tensorFold = model.recipes.tensorfold;
    const selected = action === 'setup' ? values.recipe === 'tensorfold' : (await installation(model)).runtime === tensorFold.id;
    if (selected) model = { ...model, runtime: tensorFold };
  }
  const draftModel = values.dflash || (spark && action === 'setup') ? draftFor(model) : null;
  if (values.dflash && !draftModel) throw new Error('DFlash2 has not been validated for ' + model.id + '.');
  if (draftModel) checkSource(draftModel, source);
  const port = ['serve', 'web', 'benchmark'].includes(action) ? positiveInt(values.port ?? defaultApiPort, 'port', 65535) : null;
  manageSignals();
  if (action === 'mirrors') {
    const packages = [model.files, ...(draftModel ? [draftModel.files] : [])];
    const eligible = reportMirrors(await probeMirrors(packages));
    localSignal.throwIfAborted();
    if (!eligible.length) throw new Error('No mirror passed the download probe for ' + model.id + '.');
    return;
  }
  const memory = await platformMemory();
  if (action === 'key') return nano.printLocalKey();
  const runtime = spark && action !== 'pull'
    ? await import('./spark.mjs').then(spark => spark.sparkRuntime()) : nano;
  if (action === 'chat') return runtime.chat(model, memory);
  if (action === 'serve' || action === 'web') return runtime.serve(model, memory, port, action === 'web');
  if (action === 'benchmark') {
    const options = benchmarkOptions(values, 2048);
    const result = await runtime.serve(model, memory, port, false, (settings, backend) =>
      runBenchmark({ ...settings, maxTokens: options.maxTokens }, options, undefined, backend));
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  if (action === 'setup') contextFor(model, memory);

  await withLock(installLock(model), async () => {
    if (action === 'setup' && spark) await runtime.prepareSpark(model);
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
      console.log('Ready: ' + record.path + '\nNext: q4chat local web or q4chat local chat');
    } else {
      console.log('Downloaded and verified: ' + record.path);
    }
  });
}
