import test from 'node:test';
import assert from 'node:assert/strict';
import { sanitizeConfig } from '../lib/config.mjs';
import { fromText, toText } from '../public/share.js';

const rulesOf = (n) => sanitizeConfig({ rules: Array.from({ length: n }, (_, i) => ({
  name: `规则 ${i} “歪头”😀`, logic: 'all', times: 2, keepAny: true, adapt: true,
  conditions: [{ source: 'input', param: 'FaceAngleZ', op: 'gt', value: 12.5, margin: 1.5, not: true }, { source: 'state', param: 'FaceLost' }],
  actions: [{ type: 'expression', file: '哭.exp3.json', fadeTime: 0.05 }, { type: 'hotkey', hotkeyID: 'x', hotkeyName: '挥手' }],
})) }).rules;
const noIds = (rules) => rules.map(({ id, ...r }) => ({ ...r, actions: r.actions.map(({ id: _, ...a }) => a) }));

test('规则变成字符串再读回来，内容不变', async () => {
  const rules = rulesOf(3);
  const text = await toText(rules);
  assert.match(text, /^VTS-Fidget:1:[\w-]+\.$/);
  assert.deepEqual(await fromText(text), noIds(rules));
  assert.deepEqual(noIds(sanitizeConfig({ rules: await fromText(text) }).rules), noIds(rules), '补上编号后能直接用');
});

test('混进聊天文字、被换行也能读；导出的文件内容也能读', async () => {
  const rules = rulesOf(1);
  const text = await toText(rules);
  const broken = text.replace(/(.{40})/g, '$1\r\n  ');
  assert.deepEqual(await fromText(`给你，粘贴就行：${broken} thanks`), noIds(rules));
  assert.deepEqual(await fromText(`\uFEFF${JSON.stringify({ app: 'VTS-Fidget', version: 1, rules })}`), rules);
});

test('不完整、改坏了、不是规则，都说明原因', async () => {
  const text = await toText(rulesOf(2));
  await assert.rejects(fromText(text.slice(0, -20)), /不完整/);
  for (const at of [16, 40, text.length - 6]) {
    const bad = text.slice(0, at) + (text[at] === 'A' ? 'B' : 'A') + text.slice(at + 1);
    await assert.rejects(fromText(bad), /不完整/, `第 ${at} 个字`);
  }
  await assert.rejects(fromText(text.replace(':1:', ':2:')), /先更新/);
  await assert.rejects(fromText('你好'), /不是 VTS-Fidget/);
  await assert.rejects(fromText('{"app":"VTS-Mutter"}'), /不是 VTS-Fidget/);
  await assert.rejects(fromText(await toText([])), /没有规则/);
});
