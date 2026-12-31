import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { createApp } from '../lib/app.mjs';
import { MockVts } from './mock-vts.mjs';
import { buildTimeline } from '../lib/learn.mjs';
import { person } from './sim-face.mjs';
import { parseLog } from '../public/replay.js';

// 测试用的短时间表，正式的要十几秒
const timeline = buildTimeline({ settle: 200, rest: 1500, act: 900, between: 800, repeats: 3 });

async function until(fn, what, ms = 4000) {
  const end = performance.now() + ms;
  while (performance.now() < end) {
    if (await fn()) return;
    await sleep(10);
  }
  assert.fail(`等待超时：${what}`);
}

async function setup(t, prepare = () => {}) {
  const mock = await new MockVts().listen(0);
  prepare(mock);
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vts-pt-'));
  const app = await createApp({ dataDir, httpPort: 0, vtsPort: mock.port, timeline });
  const call = async (method, url, body, headers = {}) => {
    const res = await fetch(`http://127.0.0.1:${app.port}${url}`, { method, body: JSON.stringify(body), headers });
    return { status: res.status, body: await res.json() };
  };
  const put = (rules, extra = {}) => call('PUT', '/api/config', { config: { port: mock.port, rules, ...extra } });
  t.after(async () => {
    await app.close();
    mock.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  return { mock, app, call, put, dataDir };
}

const wink = (actions, over = {}) => ({
  id: 'r1', name: 'wink', holdMs: 60, cooldownMs: 0, minActiveMs: 0,
  conditions: [
    { source: 'input', param: 'EyeOpenLeft', op: 'lt', value: 0.3 },
    { source: 'input', param: 'EyeOpenRight', op: 'gt', value: 0.5 },
  ],
  actions, ...over,
});
const model = (app) => until(() => app.runtime.model.loaded, '模型');

describe('集成', { concurrency: true }, () => {

test('两个条件同时满足才触发热键，结束时再按一次；令牌可复用', async (t) => {
  const { mock, app, put, dataDir } = await setup(t);
  await model(app);
  await put([wink([{ id: 'a', type: 'hotkey', hotkeyID: 'hk-glasses', onExit: 'again' }])]);
  const hits = () => mock.of('HotkeyTriggerRequest').length;

  mock.tracking.EyeOpenLeft = 0.1;
  mock.tracking.EyeOpenRight = 0.1;
  await sleep(250);
  assert.equal(hits(), 0, '双眼闭合不该触发');
  mock.tracking.EyeOpenRight = 0.8;
  await until(() => hits() === 1, '触发');
  await sleep(200);
  assert.equal(hits(), 1, '保持期间不重复触发');
  mock.tracking.EyeOpenLeft = 0.8;
  await until(() => hits() === 2, '结束时再触发');

  assert.ok(fs.existsSync(path.join(dataDir, 'token.txt')));
  mock.dropConnections();
  await until(() => app.runtime.vts.state !== 'ready', '断线');
  await until(() => app.runtime.vts.state === 'ready', '重连', 8000);
  assert.equal(mock.tokens.size, 1, '重连不该重新申请令牌');
});

test('写入默认参数：渐入覆盖，松开后立即还给面捕', async (t) => {
  const { mock, app, put } = await setup(t);
  await model(app);
  await put([wink([{ id: 'a', type: 'param', param: 'MouthSmile', mode: 'set', value: 1, fadeMs: 150 }])]);
  mock.tracking.EyeOpenLeft = 0.1;
  await until(() => mock.value('MouthSmile') === 1, '写入到位');
  const weights = mock.of('InjectParameterDataRequest').map((d) => d.parameterValues[0].weight);
  assert.ok(weights.some((w) => w > 0 && w < 1), '应有渐变过程');
  const steadyFrom = mock.of('InjectParameterDataRequest').length;
  await sleep(1300);
  const steady = mock.of('InjectParameterDataRequest').slice(steadyFrom).map((d) => d.parameterValues[0].weight);
  assert.ok(steady.length > 10 && steady.every((w) => w === 1), '到位后持续发送且不抖动');
  mock.tracking.EyeOpenLeft = 0.8;
  await until(() => mock.value('MouthSmile') === 0.4, '还给面捕', 700);
});

test('新建自定义参数并写入', async (t) => {
  const { mock, app, call, put } = await setup(t);
  await model(app);
  assert.equal((await call('POST', '/api/parameter', { name: 'a b', min: 0, max: 1, defaultValue: 0 })).status, 400);
  assert.equal((await call('POST', '/api/parameter', { name: 'CheekPink', min: 0, max: 1, defaultValue: 0 })).status, 200);
  await put([wink([{ id: 'a', type: 'param', param: 'CheekPink', value: 0.7, fadeMs: 0 }])]);
  mock.tracking.EyeOpenLeft = 0.1;
  await until(() => mock.value('CheekPink') === 0.7, '写入');
});

test('表情跟随条件；监测 Live2D 输出参数', async (t) => {
  const { mock, app, put } = await setup(t);
  await model(app);
  await put([wink([{ id: 'a', type: 'expression', file: 'blush.exp3.json' }], {
    conditions: [{ source: 'live2d', param: 'ParamMouthOpenY', op: 'gt', value: 0.5 }],
  })]);
  mock.live2d.ParamMouthOpenY = 0.9;
  await until(() => mock.expressions['blush.exp3.json'], '表情打开');
  mock.live2d.ParamMouthOpenY = 0;
  await until(() => !mock.expressions['blush.exp3.json'], '表情关闭');
});

test('人脸丢失会结束规则；断线重连后关掉遗留表情', async (t) => {
  const { mock, app, put } = await setup(t);
  await model(app);
  await put([wink([{ id: 'a', type: 'expression', file: 'blush.exp3.json' }])]);
  mock.tracking.EyeOpenLeft = 0.1;
  await until(() => mock.expressions['blush.exp3.json'], '打开');
  mock.face = false;
  await until(() => !mock.expressions['blush.exp3.json'], '丢脸后关闭');
  mock.face = true;
  await until(() => mock.expressions['blush.exp3.json'], '再次打开');
  mock.dropConnections();
  mock.tracking.EyeOpenLeft = 0.8;
  await until(() => !mock.expressions['blush.exp3.json'], '重连后关闭', 8000);
});

const away = (over = {}) => ({
  id: 'away', name: '待机', holdMs: 400, cooldownMs: 0, conditions: [{ source: 'state', param: 'FaceLost' }],
  actions: [{ id: 'z', type: 'expression', file: 'angry.exp3.json' }], ...over,
});

test('没有检测到人脸：离开够久才触发，别的规则照样暂停，回来就结束', async (t) => {
  const { mock, app, put } = await setup(t);
  await model(app);
  await put([away(), wink([{ id: 'a', type: 'expression', file: 'blush.exp3.json' }])]);
  mock.tracking.EyeOpenLeft = 0.1;
  await until(() => mock.expressions['blush.exp3.json'], '平时的规则');
  assert.equal(mock.expressions['angry.exp3.json'], false);
  mock.face = false;
  await until(() => app.runtime.status.away.phase === 'arming', '开始计时');
  assert.equal(mock.expressions['angry.exp3.json'], false, '还没到时间');
  await until(() => mock.expressions['angry.exp3.json'], '待机表情');
  assert.equal(mock.expressions['blush.exp3.json'], false, '平时的规则暂停');
  mock.face = true;
  await until(() => !mock.expressions['angry.exp3.json'] && mock.expressions['blush.exp3.json'], '回来后恢复');
});

test('没有检测到人脸：一直没开面捕也算；其他软件在喂面捕时不算', async (t) => {
  const { mock, app, put } = await setup(t, (m) => { m.face = false; });
  await model(app);
  await put([away({ holdMs: 0 })]);
  await until(() => mock.expressions['angry.exp3.json'], '没开面捕');
  mock.performer = () => ({ FaceAngleX: Math.sin(performance.now() / 200) * 10 });
  await until(() => !mock.expressions['angry.exp3.json'], '有别的软件在喂');
  mock.performer = null;
  await until(() => mock.expressions['angry.exp3.json'], '不喂了', 6000);
});

test('从没检测到人脸时照常运行', async (t) => {
  const { mock, app, put } = await setup(t, (m) => { m.face = false; });
  await model(app);
  await put([wink([{ id: 'a', type: 'hotkey', hotkeyID: 'hk-wave' }])]);
  mock.tracking.EyeOpenLeft = 0.1;
  await until(() => mock.of('HotkeyTriggerRequest').length === 1, '触发');
});

test('热键冷却时，结束的那一次会重试到成功', async (t) => {
  const { mock, app, put } = await setup(t, (m) => { m.hotkeyCooldownMs = 1200; });
  await model(app);
  await put([wink([{ id: 'a', type: 'hotkey', hotkeyID: 'hk-glasses', onExit: 'again' }])]);
  mock.tracking.EyeOpenLeft = 0.1;
  await until(() => mock.of('HotkeyTriggerRequest').length === 1, '触发');
  mock.tracking.EyeOpenLeft = 0.8;
  await until(() => mock.hotkeysDone === 2, '重试到成功');
  const n = mock.of('HotkeyTriggerRequest').length;
  await sleep(700);
  assert.equal(mock.of('HotkeyTriggerRequest').length, n, '成功后不再重试');
});

test('退出插件时关掉自己打开的表情', async () => {
  const mock = await new MockVts().listen(0);
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vts-pt-'));
  const app = await createApp({ dataDir, httpPort: 0, vtsPort: mock.port });
  await model(app);
  await fetch(`http://127.0.0.1:${app.port}/api/config`, {
    method: 'PUT',
    body: JSON.stringify({ config: { port: mock.port, rules: [wink([{ id: 'a', type: 'expression', file: 'blush.exp3.json' }])] } }),
  });
  mock.tracking.EyeOpenLeft = 0.1;
  await until(() => mock.expressions['blush.exp3.json'], '打开');
  await app.close();
  assert.equal(mock.expressions['blush.exp3.json'], false);
  mock.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

test('示范录制：从请求到算出能用的条件，期间规则不触发', async (t) => {
  const { mock, app, call, put } = await setup(t);
  await model(app);
  await until(() => app.runtime.catalog.input.length > 0, '参数列表');
  await put([wink([{ id: 'a', type: 'hotkey', hotkeyID: 'hk-wave' }])]);
  const act = person({ seed: 5, move: 'wink', timeline, talk: false });
  assert.equal((await call('POST', '/api/demo/start')).status, 200);
  const from = performance.now();
  mock.performer = () => act(performance.now() - from);
  await until(() => app.runtime.demo.phase !== 'recording', '录制结束', 9000);
  const { phase, result, error } = app.runtime.demo;
  assert.equal(phase, 'done', error);
  assert.equal(result.hits, 3);
  assert.equal(result.falses, 0);
  assert.deepEqual(result.candidates.filter((c) => c.picked).map((c) => `${c.condition.param} ${c.condition.op}`),
    ['EyeOpenLeft lt', 'EyeOpenRight gt']);
  assert.equal(mock.of('HotkeyTriggerRequest').length, 0, '录制时规则应暂停');

  const { body } = await call('POST', '/api/demo/evaluate', { conditions: [result.candidates[0].condition] });
  assert.equal(body.hits, 3);
  const conditions = result.candidates.filter((c) => c.picked).map((c) => c.condition);
  const back = await call('POST', '/api/replay', { rule: { conditions, holdMs: result.holdMs } });
  assert.equal(back.body.spans.length, 3, '同一段录像回放应触发三次');
});

test('录制时断线会失败并说明原因', async (t) => {
  const { mock, app, call } = await setup(t);
  await model(app);
  await call('POST', '/api/demo/start');
  mock.dropConnections();
  await until(() => app.runtime.demo.phase === 'failed', '失败');
  assert.match(app.runtime.demo.error, /断开/);
});

test('道具：条件满足时放出，结束时只收走自己放的', async (t) => {
  const { mock, app, put } = await setup(t);
  mock.scene.set('users-own', 'heart.png');
  await model(app);
  await until(() => app.runtime.catalog.items.length === 2, '道具列表');
  await put([wink([{ id: 'a', type: 'item', file: 'heart.png', y: 0.5 }])]);
  mock.tracking.EyeOpenLeft = 0.1;
  await until(() => mock.scene.size === 2, '放出');
  mock.tracking.EyeOpenLeft = 0.8;
  await until(() => mock.scene.size === 1, '收走');
  assert.ok(mock.scene.has('users-own'));
});

test('用户拒绝授权后不再反复弹窗', async (t) => {
  const { app } = await setup(t, (m) => { m.deny = true; });
  await until(() => app.runtime.vts.state === 'denied', '拒绝');
  await sleep(3500);
  assert.equal(app.runtime.vts.state, 'denied');
});

test('导出日志：规则、参数范围和录像都在，能拿回来重放，没有授权令牌', async (t) => {
  const { mock, app, call, put, dataDir } = await setup(t);
  await model(app);
  await put([wink([{ id: 'a', type: 'hotkey', hotkeyID: 'hk-glasses' }])]);
  mock.tracking.EyeOpenLeft = 0.1;
  await until(() => mock.of('HotkeyTriggerRequest').length === 1, '触发');
  const text = await (await fetch(`http://127.0.0.1:${app.port}/api/log`)).text();
  assert.match(text, /state ready model=\S/);
  assert.match(text, /fire wink：触发/);
  assert.match(text, /^input:EyeOpenLeft\t0\.1\t[\d.]+\t0\.1$/m);
  const { traces } = app.runtime.recent();
  assert.equal(traces['input:EyeOpenLeft'].split(' ').length, traces.ms.split(' ').length);
  const { rules: [rule], times, columns } = parseLog(text);
  const again = await call('POST', '/api/replay', { rule, recording: { times, columns } });
  assert.equal(again.body.spans.length, 1, '打开日志重放应触发一次');
  const token = fs.readFileSync(path.join(dataDir, 'token.txt'), 'utf8').trim();
  assert.ok(token && !text.includes(token));
});

test('拒绝其他网页发来的请求', async (t) => {
  const { call } = await setup(t);
  assert.equal((await call('PUT', '/api/config', { config: {} }, { origin: 'https://evil.example' })).status, 403);
});

});
