const get = id => document.getElementById(id);
const secret = location.hash.slice(1);
const conversation = get('conversation');
const input = get('prompt');
const status = get('status');
const settings = get('settings');
const history = [];
let config;
let active;

function post(path, body, signal) {
  return fetch(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Q4Chat-Session': secret },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal,
  });
}

async function json(path) {
  const response = await post(path);
  const value = await response.json();
  if (!response.ok) throw new Error(value.error || 'The local connection is unavailable.');
  return value;
}

function updateControls() {
  get('send').disabled = !config || Boolean(active) || !input.value.trim();
  get('new').disabled = !config || Boolean(active);
  get('stop').hidden = !active;
}

function addTurn(role, content) {
  const turn = document.createElement('article');
  const title = document.createElement('h2');
  const text = document.createElement('p');
  title.textContent = role === 'user' ? 'You' : 'Qwen4';
  text.textContent = content;
  turn.className = 'turn ' + role;
  turn.append(title, text);
  conversation.append(turn);
  return text;
}

function scrollToLatest() {
  conversation.scrollTop = conversation.scrollHeight;
}

async function receive(stream, target) {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let complete = false;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let newline;
      while ((newline = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, newline).trimEnd();
        buffer = buffer.slice(newline + 1);
        if (!line.startsWith('data:')) continue;
        const data = line.slice(5).trim();
        if (data === '[DONE]') {
          complete = true;
          continue;
        }
        const event = JSON.parse(data);
        if (event.error) throw new Error(event.error.message || String(event.error));
        const text = event.choices?.[0]?.delta?.content;
        if (typeof text === 'string') {
          const follow = conversation.scrollHeight - conversation.scrollTop - conversation.clientHeight < 72;
          target.append(document.createTextNode(text));
          if (follow) scrollToLatest();
        }
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  if (!complete) throw new Error('The response ended before it finished.');
}

get('composer').addEventListener('submit', async event => {
  event.preventDefault();
  const content = input.value.trim();
  if (!config || !content || active) return;
  get('empty').hidden = true;
  history.push({ role: 'user', content });
  const sent = addTurn('user', content);
  const answer = addTurn('assistant', '');
  status.textContent = 'Generating…';
  input.value = '';
  active = new AbortController();
  updateControls();
  scrollToLatest();
  try {
    const response = await post('/chat', { messages: history }, active.signal);
    if (!response.ok || !response.body) throw new Error((await response.json()).error);
    await receive(response.body, answer);
    if (!answer.textContent.trim()) throw new Error('The model returned no text.');
    history.push({ role: 'assistant', content: answer.textContent });
    status.textContent = '';
  } catch (error) {
    const stopped = active.signal.aborted;
    if (stopped && answer.textContent) {
      history.push({ role: 'assistant', content: answer.textContent });
    } else {
      history.pop();
      sent.closest('.turn').remove();
      answer.closest('.turn').remove();
      if (!history.length) get('empty').hidden = false;
      if (!input.value) input.value = content;
    }
    status.textContent = stopped ? 'Stopped.' : error.message || 'The local request failed.';
  } finally {
    active = undefined;
    updateControls();
    input.focus();
  }
});

input.addEventListener('input', updateControls);
input.addEventListener('keydown', event => {
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
    event.preventDefault();
    get('composer').requestSubmit();
  }
});
get('stop').addEventListener('click', () => active?.abort());
get('new').addEventListener('click', () => {
  history.length = 0;
  conversation.querySelectorAll('.turn').forEach(turn => turn.remove());
  get('empty').hidden = false;
  input.value = '';
  status.textContent = '';
  updateControls();
  input.focus();
});

get('api').addEventListener('click', () => settings.showModal());
settings.addEventListener('close', () => {
  get('key').textContent = '••••••••';
  get('key-toggle').textContent = 'Reveal';
  get('api-status').textContent = '';
});
get('key-toggle').addEventListener('click', async () => {
  const button = get('key-toggle');
  if (button.textContent === 'Hide') {
    get('key').textContent = '••••••••';
    button.textContent = 'Reveal';
    return;
  }
  button.disabled = true;
  try {
    const { key } = await json('/key');
    if (!settings.open) return;
    get('key').textContent = key;
    button.textContent = 'Hide';
  } catch (error) {
    get('api-status').textContent = error.message;
  } finally {
    button.disabled = false;
  }
});

for (const [id, value] of [
  ['copy-url', () => config.baseUrl],
  ['copy-model', () => config.model],
  ['copy-key', async () => (await json('/key')).key],
]) {
  get(id).addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(await value());
      get('api-status').textContent = 'Copied.';
    } catch {
      get('api-status').textContent = 'Select the value and copy it manually.';
    }
  });
}

json('/session').then(value => {
  config = value;
  get('model').textContent = get('api-model').textContent = config.model;
  get('url').textContent = config.baseUrl;
  get('summary').textContent = 'Running on your computer.';
  input.disabled = get('api').disabled = false;
  updateControls();
}).catch(error => {
  get('summary').textContent = error.message;
});
