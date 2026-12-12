import { marked } from '/vendor/marked.js';
import DOMPurify from '/vendor/purify.js';

const tags = ['a', 'blockquote', 'br', 'code', 'del', 'em', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'hr',
  'input', 'li', 'ol', 'p', 'pre', 'strong', 'table', 'tbody', 'td', 'th', 'thead', 'tr', 'ul'];

export function renderMarkdown(node, value) {
  const fragment = DOMPurify.sanitize(marked.parse(value, { gfm: true, breaks: true }), {
    ALLOWED_TAGS: tags,
    ALLOWED_ATTR: ['align', 'checked', 'disabled', 'href', 'start', 'type'],
    ALLOW_DATA_ATTR: false,
    RETURN_DOM_FRAGMENT: true,
  });
  for (const link of fragment.querySelectorAll('a')) {
    if (!/^(https?:\/\/|mailto:)/i.test(link.getAttribute('href') || '')) link.removeAttribute('href');
    else {
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
    }
  }
  for (const input of fragment.querySelectorAll('input')) {
    if (input.type !== 'checkbox') input.remove();
    else input.disabled = true;
  }
  node.replaceChildren(fragment);
}
