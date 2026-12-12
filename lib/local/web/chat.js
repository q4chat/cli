import { renderMarkdown } from '/markdown.js';

const get = id => document.getElementById(id);
const secret = location.hash.slice(1);
const conversation = get('conversation');
const input = get('prompt');
const status = get('status');
const settings = get('settings');
const historyPanel = get('history-panel');
const imageInput = get('image');
let current = { id: crypto.randomUUID(), revision: 0, messages: [] };
let savedChats = [];
let config;
let active;
let busy = false;
let image;
let readingImage = false;

function post(path, body, signal) {
  return fetch(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Q4Chat-Session': secret },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal,
  });
}

async function json(path, body) {
  const response = await post(path, body);
  const value = await response.json();
  if (!response.ok) throw new Error(value.error || 'The local connection is unavailable.');
  return value;
}

function updateControls() {
  const locked = !config || busy || readingImage || Boolean(active);
  get('send').disabled = locked || !(input.value.trim() || image);
  get('new').disabled = locked;
  get('stop').hidden = !active;
  get('attach').disabled = locked;
  get('thinking').disabled = locked;
  for (const button of get('history-list').querySelectorAll('button')) button.disabled = locked;
}

function drawHistory() {
  const list = get('history-list');
  list.replaceChildren(...savedChats.map(chat => {
    const row = document.createElement('li');
    const select = document.createElement('button');
    select.type = 'button';
    select.className = 'history-chat';
    select.textContent = select.title = chat.title;
    if (current.id === chat.id) select.setAttribute('aria-current', 'true');
    select.addEventListener('click', () => changeHistory(async () => {
      const saved = await json('/history/load', { id: chat.id });
      reset({ id: chat.id, ...saved });
      if (matchMedia('(max-width: 700px)').matches) setHistoryOpen(false);
    }));
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'history-delete';
    remove.textContent = '×';
    remove.setAttribute('aria-label', 'Delete ' + chat.title);
    remove.addEventListener('click', () => {
      if (!window.confirm('Delete this chat from this computer?')) return;
      void changeHistory(async () => {
        await json('/history/delete', { id: chat.id });
        if (current.id === chat.id) reset();
        await refreshHistory();
      });
    });
    row.append(select, remove);
    return row;
  }));
  get('history-empty').hidden = Boolean(savedChats.length);
  updateControls();
}

async function refreshHistory() {
  savedChats = await json('/history/list');
  drawHistory();
}

async function changeHistory(work) {
  if (busy || active) return;
  busy = true;
  updateControls();
  try {
    await work();
  } catch (error) {
    status.textContent = error.message;
  } finally {
    busy = false;
    updateControls();
  }
}

function setHistoryOpen(open) {
  historyPanel.hidden = !open;
  get('history-toggle').setAttribute('aria-expanded', String(open));
}

function setImage(value) {
  image = value;
  get('attachment').hidden = !image;
  if (image) {
    get('image-preview').src = image.url;
    get('image-name').textContent = image.name;
  } else {
    get('image-preview').removeAttribute('src');
    get('image-name').textContent = '';
    imageInput.value = '';
  }
  updateControls();
}

function addTurn(message, live = false) {
  const { role, content } = message;
  const turn = document.createElement('article');
  const title = document.createElement('h2');
  title.textContent = role === 'user' ? 'You' : 'Qwen4';
  turn.className = 'turn ' + role;
  turn.append(title);
  const details = document.createElement('details');
  const thought = document.createElement('div');
  const summary = document.createElement('summary');
  summary.textContent = 'Thinking';
  details.className = 'thought';
  details.hidden = !message.reasoning;
  thought.className = 'markdown';
  details.append(summary, thought);
  if (message.reasoning) renderMarkdown(thought, message.reasoning);
  if (role === 'assistant') turn.append(details);

  const text = document.createElement('div');
  text.className = role === 'assistant' && !live ? 'markdown' : 'turn-text';
  if (typeof content === 'string') {
    if (role === 'assistant' && !live) renderMarkdown(text, content);
    else text.textContent = content;
  } else {
    text.textContent = content[0].text;
    const attached = document.createElement('img');
    attached.src = content[1].image_url.url;
    attached.alt = 'Attached image';
    attached.className = 'sent-image';
    turn.append(attached);
  }
  turn.append(text);
  if (role === 'assistant' && !live) {
    const meta = document.createElement('p');
    meta.className = 'metrics';
    const { speed, ttft, tokens } = message.metrics ?? {};
    meta.textContent = [
      Number.isFinite(speed) ? speed.toFixed(1) + ' tok/s' : 'Token speed unavailable',
      Number.isFinite(ttft) ? 'First token ' + ttft + ' ms' : '',
      Number.isFinite(tokens) ? tokens + ' tokens' : '',
    ].filter(Boolean).join(' · ');
    turn.append(meta);
  }
  conversation.append(turn);
  return { turn, details, thought, text };
}

function scrollToLatest() {
  conversation.scrollTop = conversation.scrollHeight;
}

function drawConversation() {
  conversation.querySelectorAll('.turn').forEach(turn => turn.remove());
  get('empty').hidden = Boolean(current.messages.length);
  current.messages.forEach(message => addTurn(message));
  scrollToLatest();
}

function reset(chat = { id: crypto.randomUUID(), revision: 0, messages: [] }) {
  current = chat;
  input.value = '';
  status.textContent = '';
  setImage(undefined);
  drawConversation();
  drawHistory();
  input.focus();
}

async function receive(stream, target, started, message) {
  const reader = stream.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = '';
  let complete = false;
  let first;
  let last;
  let tokens;
  function eventReceived(event) {
    const data = event.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n');
    if (!data) return;
    if (data.trim() === '[DONE]') {
      complete = true;
      return;
    }
    const item = JSON.parse(data);
    if (item.error) throw new Error(item.error.message || String(item.error));
    if (Number.isSafeInteger(item.usage?.completion_tokens)) tokens = item.usage.completion_tokens;
    const choice = item.choices?.[0];
    if (choice?.finish_reason) complete = true;
    const text = choice?.delta?.content;
    const reasoning = choice?.delta?.reasoning_content ?? choice?.delta?.reasoning;
    if (text || reasoning) {
      last = performance.now();
      first ??= last;
    }
    const follow = conversation.scrollHeight - conversation.scrollTop - conversation.clientHeight < 72;
    if (typeof reasoning === 'string' && reasoning) {
      target.details.hidden = false;
      message.reasoning += reasoning;
      target.thought.append(document.createTextNode(reasoning));
    }
    if (typeof text === 'string' && text) {
      message.content += text;
      target.text.append(document.createTextNode(text));
    }
    if (follow && (text || reasoning)) scrollToLatest();
  }
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += value;
      const events = buffer.split(/\r?\n\r?\n/);
      buffer = events.pop();
      for (const event of events) eventReceived(event);
      if (buffer.length > 1048576 || message.content.length + message.reasoning.length > 256000) {
        throw new Error('The model exceeded the local response limit.');
      }
    }
    if (buffer) eventReceived(buffer);
    if (!complete) throw new Error('The response ended before it finished.');
  } finally {
    message.metrics = {
      speed: tokens > 1 && last > first ? (tokens - 1) * 1000 / (last - first) : null,
      ttft: first === undefined ? null : Math.round(first - started), tokens: tokens ?? null,
    };
    await reader.cancel().catch(() => {});
  }
}

get('composer').addEventListener('submit', async event => {
  event.preventDefault();
  const content = input.value.trim();
  const attachment = image;
  if (!config || active || busy || readingImage || (!content && !attachment)) return;
  if (current.messages.length >= 64) {
    status.textContent = 'Start a new chat to continue beyond 32 turns.';
    return;
  }
  const user = { role: 'user', content: attachment ? [
    { type: 'text', text: content || 'Describe this image.' },
    { type: 'image_url', image_url: { url: attachment.url } },
  ] : content };
  const answer = { role: 'assistant', content: '', reasoning: '' };
  const messages = [...current.messages, user];
  active = new AbortController();
  get('empty').hidden = true;
  addTurn(user);
  const target = addTurn(answer, true);
  status.textContent = 'Generating…';
  input.value = '';
  setImage(undefined);
  scrollToLatest();
  let keep = false;
  try {
    const started = performance.now();
    const response = await post('/chat', { messages, thinking: get('thinking').value }, active.signal);
    if (!response.ok || !response.body) throw new Error((await response.json()).error);
    await receive(response.body, target, started, answer);
    if (!answer.content.trim() && !answer.reasoning.trim()) throw new Error('The model returned no text.');
    keep = true;
    status.textContent = answer.content.trim() ? '' : 'The model used the output limit for thinking. Try a lower Thinking level.';
  } catch (error) {
    const stopped = active.signal.aborted;
    keep = stopped && Boolean(answer.content.trim());
    status.textContent = stopped ? 'Stopped.' : error.message || 'The local request failed.';
    if (!keep) {
      if (!input.value) input.value = content;
      setImage(attachment);
    }
  } finally {
    if (keep) {
      current.messages = [...messages, answer];
      try {
        const saved = await json('/history/save', current);
        current.revision = saved.revision;
        await refreshHistory();
      } catch (error) {
        status.textContent = 'Reply is visible, but history could not be saved. ' + error.message;
      }
    }
    active = undefined;
    drawConversation();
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
get('new').addEventListener('click', () => reset());
get('history-toggle').addEventListener('click', () => setHistoryOpen(historyPanel.hidden));
setHistoryOpen(!matchMedia('(max-width: 700px)').matches);
get('attach').addEventListener('click', () => imageInput.click());
get('remove-image').addEventListener('click', () => setImage(undefined));
imageInput.addEventListener('change', () => {
  const file = imageInput.files[0];
  if (!file) return;
  if (!['image/png', 'image/jpeg', 'image/webp'].includes(file.type) || file.size > 2 * 1024 * 1024) {
    status.textContent = 'Choose a PNG, JPEG or WebP image of up to 2 MB.';
    imageInput.value = '';
    return;
  }
  readingImage = true;
  updateControls();
  const reader = new FileReader();
  reader.onload = () => {
    setImage({ name: file.name, url: reader.result });
    status.textContent = '';
    input.focus();
  };
  reader.onerror = () => { status.textContent = 'Could not read this image.'; };
  reader.onloadend = () => { readingImage = false; updateControls(); };
  reader.readAsDataURL(file);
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

json('/session').then(async value => {
  config = value;
  get('model').textContent = get('api-model').textContent = config.model;
  get('url').textContent = config.baseUrl;
  get('summary').textContent = config.vision ? 'Text and images run on your computer.' : 'Text chat runs on your computer.';
  get('attach').hidden = !config.vision;
  get('thinking-control').hidden = !config.thinking;
  input.disabled = get('api').disabled = false;
  updateControls();
  await refreshHistory();
}).catch(error => {
  get('summary').textContent = error.message;
});
