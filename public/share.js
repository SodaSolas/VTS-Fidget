// 规则和字符串互相转换，方便在聊天里发给别人。格式：VTS-Fidget:1:<压缩后的 JSON>.
// 结尾的点用来看出有没有少复制一截；压缩格式自带校验，中间错了也能发现。
import { t } from './i18n.js';

const VERSION = 1;
const MAX_TEXT = 1_000_000;
const MAX_JSON = 4_000_000;

async function through(bytes, stream, limit = Infinity) {
  const reader = new Blob([bytes]).stream().pipeThrough(stream).getReader();
  const parts = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return new Uint8Array(await new Blob(parts).arrayBuffer());
    size += value.length;
    if (size > limit) { reader.cancel().catch(() => {}); throw new Error('too large'); }
    parts.push(value);
  }
}

/** 编号导入时会重新生成，不用带上 */
const slim = (rules) => rules.map(({ id, ...r }) => ({ ...r, actions: r.actions.map(({ id: _, ...a }) => a) }));

export async function toText(rules) {
  const json = new TextEncoder().encode(JSON.stringify(slim(rules)));
  const packed = await through(json, new CompressionStream('deflate'));
  let raw = '';
  for (const b of packed) raw += String.fromCharCode(b);
  return `VTS-Fidget:${VERSION}:${btoa(raw).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '')}.`;
}

/** 读出规则：可以是字符串（前后混进别的字、中间被换行都行），也可以是导出的文件内容。读不了就抛出说明。 */
export async function fromText(text) {
  if (text.length > MAX_TEXT) throw new Error(t('内容太长，不像是规则'));
  const [, version, body, end] = /VTS-Fidget:(\d+):([\w-]*)(\.?)/.exec(text.replace(/\s+/g, '')) ?? [];
  let rules;
  if (version) {
    if (Number(version) > VERSION) throw new Error(t('这是更新版本的插件导出的，请先更新'));
    if (!end) throw new Error(t('字符串不完整，请重新复制整段'));
    try {
      const raw = atob(body.replaceAll('-', '+').replaceAll('_', '/'));
      const json = await through(Uint8Array.from(raw, (c) => c.charCodeAt(0)), new DecompressionStream('deflate'), MAX_JSON);
      rules = JSON.parse(new TextDecoder().decode(json));
    } catch { throw new Error(t('字符串不完整，请重新复制整段')); }
  } else {
    let data;
    try { data = JSON.parse(text.replace(/^\uFEFF/, '')); } catch { /* 下面一起说明 */ }
    if (data?.app !== 'VTS-Fidget') throw new Error(t('这不是 VTS-Fidget 导出的规则'));
    rules = data.rules;
  }
  if (!Array.isArray(rules) || !rules.length || rules.some((r) => typeof r !== 'object' || !r)) throw new Error(t('里面没有规则'));
  return rules;
}
