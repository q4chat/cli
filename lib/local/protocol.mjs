const imageLimit = 2 * 1024 * 1024;
const bodyLimit = 12 * 1024 * 1024;
export const efforts = ['off', 'low', 'high', 'xhigh'];

export async function readLocalJson(request) {
  if (Number(request.headers['content-length']) > bodyLimit) throw new Error('Conversation exceeds the local request size limit.');
  const chunks = [];
  let bytes = 0;
  for await (const chunk of request) {
    bytes += chunk.length;
    if (bytes > bodyLimit) throw new Error('Conversation exceeds the local request size limit.');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

function validImage(url) {
  if (typeof url !== 'string' || url.length > Math.ceil(imageLimit / 3) * 4 + 32) return false;
  const match = /^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/]+={0,2})$/.exec(url);
  if (!match || match[2].length % 4 || Buffer.byteLength(match[2], 'base64') > imageLimit) return false;
  const head = Buffer.from(match[2].slice(0, 16), 'base64');
  if (match[1] === 'png') return head.subarray(0, 8).toString('hex') === '89504e470d0a1a0a';
  if (match[1] === 'jpeg') return head.subarray(0, 3).toString('hex') === 'ffd8ff';
  return head.subarray(0, 4).toString() === 'RIFF' && head.subarray(8, 12).toString() === 'WEBP';
}

export function parseMessages(messages, vision, forHistory = false) {
  if (!Array.isArray(messages) || !messages.length || messages.length > 64 ||
      messages.at(-1)?.role !== (forHistory ? 'assistant' : 'user')) throw new Error('Enter a message or start a new chat.');
  return messages.map((message, index) => {
    const role = index % 2 === 0 ? 'user' : 'assistant';
    if (message?.role !== role) throw new Error('Invalid conversation order.');
    let { content } = message;
    if (typeof content === 'string' && content.length <= (role === 'user' ? 32_000 : 128_000)) {
      if (!content.trim() && role === 'user') throw new Error('Enter a message.');
    } else if (role === 'user' && Array.isArray(content) && content.length === 2) {
      if (!vision) throw new Error('This runtime accepts text only. Open Web Chat with a vision-capable model to use images.');
      const [text, image] = content;
      const url = image?.image_url?.url;
      if (text?.type !== 'text' || typeof text.text !== 'string' || text.text.length > 32_000 ||
          image?.type !== 'image_url' || !validImage(url)) throw new Error('Attach a PNG, JPEG or WebP image of up to 2 MB.');
      content = [{ type: 'text', text: text.text }, { type: 'image_url', image_url: { url } }];
    } else {
      throw new Error('Invalid conversation content.');
    }
    const reasoning = role === 'assistant' && typeof message.reasoning === 'string' ? message.reasoning.slice(0, 128_000) : '';
    if (!forHistory) return { role, content };
    const metrics = message.metrics;
    const number = value => Number.isFinite(value) && value >= 0 ? value : null;
    return { role, content, ...(role === 'assistant' ? {
      reasoning, metrics: { speed: number(metrics?.speed), ttft: number(metrics?.ttft), tokens: number(metrics?.tokens) },
    } : {}) };
  });
}

export function thinkingOptions(adapter, effort) {
  if (!efforts.includes(effort)) throw new Error('Choose Off, Low, High or XHigh.');
  if (adapter === 'nano') return { reasoning_effort: effort };
  if (adapter === 'tensorfold' && effort === 'off') return { chat_template_kwargs: { enable_thinking: false } };
  if (adapter === 'template' || adapter === 'tensorfold') return { chat_template_kwargs: { reasoning_effort: effort } };
  return {};
}
