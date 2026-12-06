import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';

const site = 'https://qwen4.chat';

function openBrowser(url) {
  const command = process.platform === 'darwin' ? ['open', url] : process.platform === 'win32'
    ? ['rundll32.exe', 'url.dll,FileProtocolHandler', url] : ['xdg-open', url];
  const child = spawn(command[0], command.slice(1), { stdio: 'ignore', detached: true });
  child.on('error', () => {});
  child.unref();
}

export async function browserLogin({ open = true, origin = site, onPrompt, timeout = 600_000 }) {
  const endpoint = new URL('/api/cli/token', origin);
  const status = await fetch(endpoint, { redirect: 'error', signal: AbortSignal.timeout(10_000) });
  if (!status.ok || (await status.json()).available !== true) {
    throw new Error('Hosted browser authorization is unavailable. See https://qwen4.chat/api. Use login --key-stdin if you have a compatible endpoint key.');
  }

  const state = randomBytes(32).toString('base64url');
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  let finish;
  const result = new Promise(resolve => { finish = resolve; });
  let accepted = false;
  const server = createServer({ requestTimeout: 5000, keepAliveTimeout: 1000 }, (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const authority = '127.0.0.1:' + server.address().port;
    if (req.method !== 'GET' || req.headers.host !== authority || !req.url?.startsWith('/callback?') || req.url.length > 1024) {
      res.writeHead(400).end('Invalid authorization request.');
      return;
    }
    const target = new URL(req.url, 'http://' + authority);
    const receivedState = Buffer.from(target.searchParams.get('state') || '');
    const code = target.searchParams.get('code') || '';
    if (accepted || target.origin !== 'http://' + authority || target.pathname !== '/callback' ||
        receivedState.length !== state.length || !timingSafeEqual(receivedState, Buffer.from(state)) ||
        !/^[A-Za-z0-9_-]{60,600}$/.test(code)) {
      res.writeHead(400).end('Invalid authorization response.');
      return;
    }
    accepted = true;
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Authorization received. Return to your terminal.');
    finish(code);
  });

  let timer;
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const request = [server.address().port, state, challenge].join('.');
    const auth = new URL('/cli/authorize', origin);
    auth.searchParams.set('request', request);
    onPrompt(auth.href, state.slice(0, 8));
    if (open) openBrowser(auth.href);
    timer = setTimeout(() => finish(null), timeout);
    const code = await result;
    if (!code) throw new Error('Authorization timed out. Run q4chat login again.');
    const response = await fetch(endpoint, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15_000),
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code, verifier }),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error('Could not redeem the browser authorization (HTTP ' + response.status + ').');
    }
    const { api_key: key } = await response.json();
    if (typeof key !== 'string' || !/^q4_live_[A-Za-z0-9_-]{43}$/.test(key)) throw new Error('The server did not return a valid CLI key.');
    return key;
  } finally {
    clearTimeout(timer);
    server.close();
    server.closeAllConnections();
  }
}
