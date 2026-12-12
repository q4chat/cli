import { performance } from 'node:perf_hooks';

export async function request(settings, path, body) {
  const response = await fetch(settings.baseUrl + path, {
    method: body ? 'POST' : 'GET',
    headers: {
      ...(settings.key ? { Authorization: 'Bearer ' + settings.key } : {}),
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    redirect: 'error',
    signal: settings.signal ? AbortSignal.any([settings.signal, AbortSignal.timeout(120_000)]) : AbortSignal.timeout(120_000),
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error('Endpoint returned HTTP ' + response.status +
      (response.status === 503 ? '. Check service availability or select a configured endpoint.' : ''));
  }
  return response;
}

function processEvent(event) {
  const payload = event.split(/\r?\n/).filter(line => line.startsWith('data:'))
    .map(line => line.slice(5).replace(/^ /, '')).join('\n');
  if (!payload) return null;
  if (payload === '[DONE]') return { done: true };
  const chunk = JSON.parse(payload);
  if (chunk.error) throw new Error('The streaming endpoint reported an error.');
  return chunk;
}

export function completionBody(settings, messages, stream, reportUsage = true) {
  return {
    model: settings.model, messages, stream,
    max_tokens: settings.maxTokens,
    ...(settings.reasoningEffort ? { reasoning_effort: settings.reasoningEffort } : {}),
    ...(settings.chatTemplateKwargs ? { chat_template_kwargs: settings.chatTemplateKwargs } : {}),
    ...(stream && reportUsage ? { stream_options: { include_usage: true } } : {}),
  };
}

export async function streamCompletion(settings, messages, onText, reportUsage = true) {
  const start = performance.now();
  const response = await request(settings, '/chat/completions', completionBody(settings, messages, true, reportUsage));
  if (!response.headers.get('content-type')?.includes('text/event-stream') || !response.body) {
    await response.body?.cancel();
    throw new Error('Expected an SSE completion stream.');
  }

  let first = null, last = null, usage = null, text = '', pending = '', finished = false, done = false;
  const decoder = new TextDecoder();
  function receive(chunk) {
    if (chunk.usage) usage = chunk.usage;
    const choice = chunk.choices?.[0];
    if (choice?.finish_reason) finished = true;
    const content = choice?.delta?.content;
    if (typeof content === 'string' && content) {
      last = performance.now();
      first ??= last;
      text += content;
      onText(content);
    }
  }
  for await (const bytes of response.body) {
    pending += decoder.decode(bytes, { stream: true });
    const events = pending.split(/\r?\n\r?\n/);
    pending = events.pop();
    for (const event of events) {
      const chunk = processEvent(event);
      if (!chunk) continue;
      if (chunk.done) {
        done = true;
        break;
      }
      receive(chunk);
    }
    if (done) break;
    if (pending.length > 1048576) throw new Error('Endpoint exceeded the SSE event size limit.');
  }
  const tail = done ? null : processEvent(pending + decoder.decode());
  if (tail?.done) done = true;
  else if (tail) receive(tail);
  if (!finished && !done) throw new Error('The completion stream ended before the final event.');
  if (first === null) throw new Error('The completion produced no visible text.');
  return {
    text, usage,
    ttft_ms: Math.round(first - start),
    total_ms: Math.round(performance.now() - start),
    generation_tokens_per_second: last > first && Number.isSafeInteger(usage?.completion_tokens)
      ? Math.round((usage.completion_tokens * 1000 / (last - first)) * 10) / 10 : null,
  };
}
