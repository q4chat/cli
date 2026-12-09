#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { createInterface } from 'node:readline/promises';
import { config, hostedUrl, positiveInt, saveConfig, saveKey } from '../lib/config.mjs';
import { completionBody, request, streamCompletion } from '../lib/api.mjs';
import { connect } from '../lib/connect.mjs';
import { browserLogin } from '../lib/browser-login.mjs';

const help = `q4chat — terminal client for compatible model endpoints

  ask [prompt]          Read a prompt and optional piped text
  chat                  Start a terminal conversation
  models                List models exposed by the endpoint
  local --help          Download or run an Apple Silicon checkpoint
  login                 Authorize this terminal in your browser
  login --key-stdin     Verify a key and save it for this base URL
  logout                Remove the saved key for this base URL
  config [show|set]     View or save endpoint, model and output limit
  usage | balance       Read account data from the hosted gateway
  benchmark [prompt]    Measure streamed first-token and completion latency
  compare <id> <id>     Benchmark model IDs against the same prompt
  connect qwen-code     Preview provider configuration
  connect opencode      Preview provider configuration
  connect restore       Restore a change using --backup <receipt>

  --base-url <url>      OpenAI-compatible API root, including /v1 when required
  --model <id>          Model identifier as listed by the endpoint
  --max-tokens <n>      Maximum output tokens
  --json                JSON output for automation
  --runs <n>            Benchmark repetitions, default 3
  --prompt <text>       Prompt for compare
  --no-stream-usage     Omit stream_options for backends without usage support
  --apply [--yes]       Approve and apply an integration preview
  --file <path>         Explicit configuration path for connect
  --env-key <name>      Credential environment variable for connect
  --no-browser          Print the authorization URL without opening it
`;

async function pipe(maxBytes) {
  const chunks = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    if (size > maxBytes) throw new Error('Piped input exceeds ' + maxBytes + ' bytes.');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function messages(args) {
  const input = process.stdin.isTTY ? '' : (await pipe(1024 * 1024)).trim();
  const prompt = [args.join(' ').trim(), input].filter(Boolean).join('\n\n');
  if (!prompt) throw new Error('Enter a prompt or pipe text into ask.');
  return [{ role: 'user', content: prompt }];
}

const json = (value) => console.log(JSON.stringify(value, null, 2));
const benchmarkPrompt = 'In three sentences, explain why the sky appears blue.';

async function measure(settings, prompt, runs, reportUsage) {
  const results = [];
  for (let index = 0; index < runs; index++) {
    const { text, ...metrics } = await streamCompletion(settings, [{ role: 'user', content: prompt }], () => {}, reportUsage);
    results.push(metrics);
  }
  return { model: settings.model, base_url: settings.baseUrl, max_tokens: settings.maxTokens, runs: results };
}

async function main() {
  const { positionals, values } = parseArgs({ allowPositionals: true, options: {
    help: { type: 'boolean', short: 'h' }, version: { type: 'boolean' }, json: { type: 'boolean' },
    'base-url': { type: 'string' }, model: { type: 'string' }, 'max-tokens': { type: 'string' },
    'no-stream-usage': { type: 'boolean' }, runs: { type: 'string' }, prompt: { type: 'string' }, 'key-stdin': { type: 'boolean' },
    'no-browser': { type: 'boolean' }, apply: { type: 'boolean' }, yes: { type: 'boolean' },
    file: { type: 'string' }, 'env-key': { type: 'string' }, backup: { type: 'string' },
    source: { type: 'string' }, 'model-dir': { type: 'string' }, port: { type: 'string' }, dflash: { type: 'boolean' },
  } });
  const [verb, ...args] = positionals;
  if (values.version) return console.log(JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version);
  if (verb === 'local') return (await import('../lib/local/index.mjs')).local(args, values);
  if (values.source !== undefined || values['model-dir'] !== undefined || values.port !== undefined || values.dflash !== undefined) {
    throw new Error('Use these options with q4chat local.');
  }
  if (!verb || values.help || verb === 'help') return console.log(help.trimEnd());
  const settings = await config(values);
  const reportUsage = !values['no-stream-usage'];

  switch (verb) {
    case 'config': {
      if (args[0] === 'set') await saveConfig(settings);
      else if (args.length && args[0] !== 'show') throw new Error('Use config show or config set.');
      const { key, ...publicSettings } = settings;
      return json({ ...publicSettings, credentialConfigured: Boolean(key) });
    }
    case 'models':
    case 'usage':
    case 'balance': {
      const response = await request(settings, '/' + verb);
      const data = await response.json();
      if (verb === 'models' && !values.json) return console.log((data.data ?? []).map(model => model.id).join('\n'));
      return json(data);
    }
    case 'login': {
      if (!values['key-stdin']) {
        if (settings.baseUrl !== hostedUrl) throw new Error('For a custom endpoint, provide a key with login --key-stdin or its environment variable.');
        const key = await browserLogin({
          open: !values['no-browser'],
          onPrompt: (url, check) => process.stderr.write('Open ' + url + '\nVerification code: ' + check + '\n'),
        });
        await saveKey(settings.baseUrl, key);
        return console.log('Terminal authorized. Saved the hosted API key.');
      }
      if (process.stdin.isTTY) throw new Error('Pipe the API key into login --key-stdin.');
      const key = (await pipe(4096)).trim();
      if (!key || /\s/.test(key)) throw new Error('Expected one API key on stdin.');
      const response = await request({ ...settings, key }, '/models');
      await response.body?.cancel();
      await saveKey(settings.baseUrl, key);
      return console.log('Saved a verified endpoint credential.');
    }
    case 'logout':
      await saveKey(settings.baseUrl, '');
      return console.log('Removed the saved endpoint credential.');
    case 'ask': {
      const input = await messages(args);
      if (values.json) {
        const response = await request(settings, '/chat/completions', completionBody(settings, input, false));
        return json(await response.json());
      }
      await streamCompletion(settings, input, text => process.stdout.write(text), reportUsage);
      return process.stdout.write('\n');
    }
    case 'chat': {
      if (!process.stdin.isTTY || values.json) throw new Error('Use ask for piped or JSON output.');
      const reader = createInterface({ input: process.stdin, output: process.stderr });
      const history = [];
      try {
        for (;;) {
          const line = (await reader.question('> ')).trim();
          if (line === '/exit' || line === '/quit') break;
          if (!line) continue;
          const input = [...history.slice(-28), { role: 'user', content: line }];
          const result = await streamCompletion(settings, input, text => process.stdout.write(text), reportUsage);
          process.stdout.write('\n');
          history.splice(0, history.length, ...input, { role: 'assistant', content: result.text });
        }
      } finally { reader.close(); }
      return;
    }
    case 'benchmark': {
      const runs = positiveInt(values.runs ?? 3, 'runs', 10);
      return json(await measure(settings, args.join(' ') || benchmarkPrompt, runs, reportUsage));
    }
    case 'compare': {
      if (args.length < 2 || args.length > 5) throw new Error('Choose two to five model IDs for compare.');
      const runs = positiveInt(values.runs ?? 3, 'runs', 10);
      const prompt = values.prompt || benchmarkPrompt;
      const results = [];
      for (const model of args) results.push(await measure(await config({ ...values, model }), prompt, runs, reportUsage));
      return json({ results });
    }
    case 'connect':
      return connect(args[0], values, settings);
    default: throw new Error('Unknown command. Run q4chat --help.');
  }
}

main().catch(error => {
  process.stderr.write('q4chat: ' + error.message + '\n');
  process.exitCode ||= 1;
});
