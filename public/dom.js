import { tr } from './i18n.js';

/** 建元素：on* 绑事件，其余当属性；文本一律走 textContent，不拼 HTML。 */
export function h(tag, props = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'label') el.setAttribute('aria-label', v);
    else if (k === 'class') el.className = v;
    else el[k] = v;
  }
  el.append(...kids.flat().filter((x) => x !== null && x !== undefined && x !== false));
  return el;
}

export async function call(method, url, body = {}) {
  const res = await fetch(url, { method, body: JSON.stringify(body) });
  const data = await res.json();
  if (!res.ok) throw new Error(tr(data.error));
  return data;
}
