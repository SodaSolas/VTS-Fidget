import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { server, ui } from '../public/en.js';
import { setLang, t, tr } from '../public/i18n.js';
import { literals } from './literals.mjs';

const HAN = /\p{Script=Han}/u;
const root = path.join(import.meta.dirname, '..');
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');
const filesIn = (dir, skip = []) => fs.readdirSync(path.join(root, dir)).filter((f) => /\.m?js$/.test(f) && !skip.includes(f)).map((f) => `${dir}/${f}`);

/** index.html 里的字：标签之间的，和三种会显示或朗读的属性 */
function pageTexts() {
  const html = read('public/index.html');
  return [...html.matchAll(/>([^<>]+)</g), ...html.matchAll(/(?:placeholder|aria-label|title)="([^"]+)"/g)]
    .map((m) => m[1].trim()).filter((s) => HAN.test(s));
}
const keysIn = (files) => files.flatMap((f) => literals(read(f)).map((x) => ({ ...x, file: f })));

const NOT_TRANSLATED = new Set(['中文', // 切换按钮自己
  '配置文件无法解析，已改名为 {0}，这次使用空配置。']); // 只写到控制台
const page = [...keysIn(filesIn('public', ['en.js'])), ...pageTexts().map((key) => ({ key, file: 'index.html' }))];
const back = keysIn(filesIn('lib'));

test('英文：每一句都有翻译', () => {
  const missing = (list, table) => list.filter(({ key }) => !Object.hasOwn(table, key) && !NOT_TRANSLATED.has(key)).map(({ file, key }) => `${file}：${key}`);
  assert.deepEqual(missing(page, ui), []);
  assert.deepEqual(missing(back, server), []);
  setLang('en');
  assert.deepEqual(keysIn(['server.mjs']).filter(({ key }) => t(key) === key && tr(key) === key), []);
  setLang('zh');
});

test('英文：没有用不上的条目，译文里没有漏下的中文，占位符对得上', () => {
  const used = new Set([...page, ...keysIn(['server.mjs'])].map(({ key }) => key));
  assert.deepEqual(Object.keys(ui).filter((key) => HAN.test(key) && !used.has(key)), []);
  const sent = new Set(back.map(({ key }) => key));
  assert.deepEqual(Object.keys(server).filter((key) => !sent.has(key)), []);
  for (const [key, en] of [...Object.entries(ui), ...Object.entries(server)]) {
    assert.ok(!HAN.test(en), en);
    const slots = (s) => (s.match(/\{\d\}/g) ?? []).sort().join();
    assert.equal(slots(en), slots(key), key);
  }
});

test('网页代码里的中文都经过 t，不会直接显示', () => {
  for (const file of filesIn('public', ['en.js', 'i18n.js'])) {
    const code = read(file);
    for (const { key, from } of literals(code)) assert.match(code.slice(from - 2, from), /t\($|t$/, `${file}：${key}`);
  }
});

test('后台消息按模板翻，里面嵌着的也翻，用户自己起的名字不动', (ctx) => {
  ctx.after(() => setLang('zh'));
  assert.equal(tr('还没有录像'), '还没有录像');
  setLang('en');
  assert.equal(t`已连接，模型 ${'小猫'}`, 'Connected, model 小猫');
  assert.equal(tr('还没有录像'), 'There is no recording yet');
  assert.equal(tr('左眼 wink：触发'), '左眼 wink: triggered');
  assert.equal(tr('热键“挥手” 执行失败：未连接到 VTube Studio'), 'Hotkey “挥手” failed: Not connected to VTube Studio');
  assert.equal(tr('Hotkey not found'), 'Hotkey not found');
  assert.equal(tr(null), null);
});
