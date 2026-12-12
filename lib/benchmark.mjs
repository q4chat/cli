import { randomUUID } from 'node:crypto';
import { cpus, totalmem } from 'node:os';
import { streamCompletion } from './api.mjs';
import { config, hostedUrl, positiveInt } from './config.mjs';

export const benchmarkPrompt = 'Write a numbered guide with 12 detailed steps for setting up a small vegetable garden. Explain the purpose of each step in two sentences.';
export const benchmarkSuite = 'q4chat-garden-v1';

export function benchmarkOptions(values, tokenLimit = 32768) {
  return {
    runs: positiveInt(values.runs ?? 3, 'runs', 10),
    maxTokens: positiveInt(values['max-tokens'] ?? 128, 'max-tokens', tokenLimit),
    reportUsage: !values['no-stream-usage'],
    submit: Boolean(values.submit),
  };
}

export async function measure(settings, prompt, runs, reportUsage) {
  const results = [];
  for (let index = 0; index < runs; index++) {
    const { text, ...metrics } = await streamCompletion(settings, [{ role: 'user', content: prompt }], () => {}, reportUsage);
    results.push(metrics);
  }
  return { model: settings.model, base_url: settings.baseUrl, max_tokens: settings.maxTokens, runs: results };
}

export async function runBenchmark(settings, { runs, reportUsage, submit }, prompt = benchmarkPrompt, runtime = 'compatible') {
  let credential;
  if (submit) {
    if (prompt !== benchmarkPrompt || !['127.0.0.1', 'localhost', '[::1]'].includes(new URL(settings.baseUrl).hostname)) {
      throw new Error('Submission requires a local endpoint and the built-in benchmark prompt.');
    }
    ({ key: credential } = await config({ 'base-url': hostedUrl }));
    if (!credential) throw new Error('Run q4chat login to authorize benchmark submissions.');
  }

  const result = await measure(settings, prompt, runs, reportUsage);
  if (!submit) return result;
  const report = {
    id: randomUUID(), suite: benchmarkSuite, model: settings.checkpoint ?? result.model, runtime,
    hardware: { platform: process.platform, arch: process.arch, cpu: (cpus()[0]?.model || 'Unknown').trim().slice(0, 120), memory_gib: Math.round(totalmem() / 2 ** 30) },
    max_tokens: result.max_tokens,
    runs: result.runs.map(({ usage, ...metrics }) => ({ ...metrics, completion_tokens: usage?.completion_tokens ?? null })),
  };
  try {
    const response = await fetch(hostedUrl + '/benchmarks', {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15_000),
      headers: { Authorization: 'Bearer ' + credential, 'Content-Type': 'application/json' },
      body: JSON.stringify(report),
    });
    const receipt = await response.json();
    if (!response.ok || receipt.id !== report.id) throw new Error(receipt.error?.message || 'The server did not accept the result.');
    return { ...result, submission: receipt };
  } catch (error) {
    console.log(JSON.stringify(result, null, 2));
    throw new Error('Benchmark completed but upload failed: ' + error.message);
  }
}
