import test from 'node:test';
import assert from 'node:assert/strict';
import { buildTimeline, evaluate, learn, score } from '../lib/learn.mjs';
import { History, replay } from '../lib/history.mjs';
import { FACE_META, record } from './sim-face.mjs';

const timeline = buildTimeline();
const SEEDS = [1, 2, 3, 4, 5, 6];
const study = (opts, fps) => learn(record({ timeline, ...opts }, fps), 0, timeline, FACE_META);
const picked = (r) => r.candidates.filter((c) => c.picked).map((c) => c.condition);
const ruleOf = (r) => ({ id: 'x', logic: 'all', times: 1, gapMs: 600, minActiveMs: 0, cooldownMs: 300, holdMs: r.holdMs, conditions: picked(r) });

test('各种动作：学会后换一段录像也认得，放松时不误触', () => {
  for (const move of ['wink', 'closeBoth', 'surprise', 'tilt', 'leftBrow']) {
    for (const seed of SEEDS) {
      const r = study({ seed, move });
      assert.equal(r.ok, true, `${move} ${seed}`);
      const again = score(ruleOf(r), record({ seed: seed + 1000, move, timeline }), 0, timeline);
      assert.deepEqual([again.hits, again.falses], [3, 0], `${move} ${seed}`);
    }
  }
});

test('wink 要求另一只眼睁着，双眼一起闭不会触发', () => {
  for (const seed of SEEDS) {
    const r = study({ seed, move: 'wink' });
    assert.deepEqual(picked(r).map((c) => `${c.param} ${c.op}`), ['EyeOpenLeft lt', 'EyeOpenRight gt']);
    assert.equal(score(ruleOf(r), record({ seed: seed + 9, move: 'closeBoth', timeline }), 0, timeline).spans.length, 0);
  }
});

test('面捕质量差：低帧率、噪声大、动作小、另一只眼跟着眯', () => {
  for (const seed of SEEDS) {
    const bad = { move: 'wink', noise: 0.08, gain: 0.7, squint: 0.15 };
    const r = study({ seed, ...bad }, 15);
    const again = score(ruleOf(r), record({ seed: seed + 1000, timeline, ...bad }, 15), 0, timeline);
    assert.deepEqual([again.hits, again.falses], [3, 0], `seed ${seed}`);
  }
});

test('漏做一次仍能学会，且持续时间不会被压低', () => {
  for (const seed of SEEDS) {
    const r = study({ seed, move: 'wink', skip: 1 });
    assert.equal(r.hits, 2);
    assert.ok(r.holdMs >= 200);
  }
});

test('什么都没做时说明原因，而不是硬凑一条规则', () => {
  for (const seed of SEEDS) {
    const r = study({ seed, move: 'nothing' });
    assert.equal(r.ok, false);
    assert.match(r.reason, /没有哪个参数/);
  }
});

test('录像：只保留最近一段，中途出现的参数算缺失，采样中断不连成一次', () => {
  const h = new History(1000);
  for (let t = 0; t <= 3000; t += 100) h.push(t, new Map([['input:A', 1], ...(t > 2500 ? [['input:B', 1]] : [])]));
  const s = h.slice();
  assert.equal(s.rows[0].t, 2000);
  const rule = (param) => ({ id: 'r', logic: 'all', times: 1, gapMs: 600, holdMs: 0, minActiveMs: 0, cooldownMs: 0, conditions: [{ source: 'input', param, op: 'gt', value: 0.5, margin: 0 }] });
  assert.deepEqual(replay(rule('B'), s).spans, [[2600, 3000]]);
  h.push(9000, new Map([['input:A', 1]]));
  const long = new History(1e6);
  for (const t of [0, 100, 5000, 5100]) long.push(t, new Map([['input:A', 1]]));
  assert.deepEqual(replay(rule('A'), long.slice()).spans, [[0, 100], [5000, 5100]]);
});

/** 在模拟的脸旁边加一个手柄：肩键只有 0 和 1，倾斜跟着它变但回落得慢 */
function withPad(opts, { rest = false } = {}) {
  const rec = record({ timeline, move: 'nothing', ...opts });
  const names = ['ControllerShoulderLeft', 'ControllerLean', 'HandLeftFound'];
  const width = rec.index.size;
  names.forEach((n, i) => rec.index.set(`input:${n}`, width + i));
  let lean = 0;
  for (const row of rec.rows) {
    const down = timeline.some((s) => s.kind === 'act' && row.t > s.from + 300 && row.t < s.to)
      || (rest && row.t > 4000 && row.t < 4150);
    lean += ((down ? 0.6 : 0) - lean) * 0.12;
    row.v = Float32Array.from([...row.v, down ? 1 : 0, lean, down ? 1 : 0]);
  }
  return rec;
}
const PAD_META = new Map([...FACE_META, ['ControllerShoulderLeft', { min: 0, max: 1 }], ['ControllerLean', { min: -1, max: 1 }], ['HandLeftFound', { min: 0, max: 1 }]]);

test('手柄按键：不等也不冷却，快速连按一次都不漏', () => {
  for (const seed of SEEDS) {
    const r = learn(withPad({ seed }), 0, timeline, PAD_META);
    assert.deepEqual([r.ok, r.button, r.holdMs, r.hits, r.falses], [true, true, 0, 3, 0]);
    assert.deepEqual(picked(r).map((c) => c.param), ['ControllerShoulderLeft'], '不带上跟着变的倾斜');

    // 每次按 60 到 170 毫秒，间隔 90 毫秒左右，和真实日志里的连按一样
    const rows = [];
    let presses = 0;
    for (let t = 0, i = 0; i < 40; i += 1) {
      const down = 60 + ((i * 37) % 110);
      for (const end = t + down; t < end; t += 1000 / 30) rows.push({ t, v: Float32Array.of(1) });
      for (const end = t + 90; t < end; t += 1000 / 30) rows.push({ t, v: Float32Array.of(0) });
      presses += 1;
    }
    const rule = { ...ruleOf(r), cooldownMs: 0 };
    assert.equal(replay(rule, { index: new Map([['input:ControllerShoulderLeft', 0]]), rows }).spans.length, presses);
  }
});

test('手柄按键：放松时碰到过，就按误触加长；检测到手、面捕参数不当成按键', () => {
  const r = learn(withPad({ seed: 1 }, { rest: true }), 0, timeline, PAD_META);
  assert.ok(r.holdMs >= 150, `${r.holdMs}`);
  assert.deepEqual([r.hits, r.falses], [3, 0]);
  const rec = withPad({ seed: 1 });
  const found = { source: 'input', param: 'HandLeftFound', op: 'gt', value: 0.5, value2: 0, margin: 0.1 };
  assert.equal(evaluate([found], rec, 0, timeline).button, false);
  assert.ok(evaluate([found], rec, 0, timeline).holdMs >= 100);
  assert.equal(study({ seed: 1, move: 'wink' }).button, false);
});
