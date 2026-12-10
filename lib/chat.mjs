import { createInterface } from 'node:readline';
import { streamCompletion } from './api.mjs';

export async function terminalChat(settings, reportUsage = true) {
  if (!process.stdin.isTTY) throw new Error('Use ask for piped or JSON output.');
  const controller = new AbortController();
  const signal = settings.signal ? AbortSignal.any([settings.signal, controller.signal]) : controller.signal;
  const reader = createInterface({ input: process.stdin, output: process.stderr, prompt: '> ', signal });
  reader.once('SIGINT', () => controller.abort());
  reader.once('close', () => controller.abort());
  const history = [];
  try {
    reader.prompt();
    for await (const line of reader) {
      const prompt = line.trim();
      if (prompt === '/exit' || prompt === '/quit') break;
      if (prompt) {
        const input = [...history.slice(-28), { role: 'user', content: prompt }];
        const result = await streamCompletion({ ...settings, signal }, input, text => process.stdout.write(text), reportUsage);
        process.stdout.write('\n');
        history.splice(0, history.length, ...input, { role: 'assistant', content: result.text });
      }
      reader.prompt();
    }
  } catch (error) {
    if (!signal.aborted) throw error;
  } finally {
    reader.close();
  }
}
