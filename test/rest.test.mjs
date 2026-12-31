import test from 'node:test';
import assert from 'node:assert/strict';
import { RestLevels, wantedShift } from '../lib/rest.mjs';
import { Engine } from '../lib/engine.mjs';
import { buildTimeline, learn } from '../lib/learn.mjs';
import { FACE_META, record } from './sim-face.mjs';

test('自动适应：攒够时间才有平时的水平，偶尔的动作不影响，断开的时间不算', () => {
  const rest = new RestLevels();
  for (let t = 0; t < 19_000; t += 33) rest.push('a', 0.8, t);
  assert.equal(rest.of('a'), null);
  for (let t = 19_000; t < 60_000; t += 33) rest.push('a', t % 5000 < 1500 ? 0.1 : 0.8, t);
  assert.equal(rest.of('a'), 0.8);
  const gap = new RestLevels();
  for (const t of [0, 100_000]) gap.push('a', 0.8, t);
  assert.equal(gap.of('a'), null);
  gap.push('b', NaN, 0);
  assert.equal(gap.of('b'), null);
});

test('自动适应：头转动整段平移，眼睛只跟一半，最多挪到一半距离', () => {
  const c = (param, over = {}) => ({ param, op: 'lt', value: 0.3, value2: 0, rest: 0.8, ...over });
  const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} ${b}`);
  near(wantedShift(c('EyeOpenLeft'), 0.6), -0.1);
  near(wantedShift(c('EyeOpenLeft'), 0), -0.25);
  near(wantedShift(c('FaceAngleZ', { op: 'gt', value: 15, rest: 0 }), 5), 5);
  near(wantedShift(c('FaceAngleZ', { op: 'gt', value: 15, rest: 0 }), -40), -7.5);
  near(wantedShift(c('FaceAngleZ', { op: 'between', value: 4, value2: 15, rest: 0 }), 10), 2);
  assert.equal(wantedShift(c('EyeOpenLeft'), null), 0);
  assert.equal(wantedShift(c('EyeOpenLeft', { rest: null }), 0.5), 0);
});

/** 像真实运行一样一帧一帧过，不预先看录像。change 从头改变录像里的数值 */
function live(seed, { adapt, change = (n, v) => v }) {
  const line = buildTimeline();
  const learned = learn(record({ seed, move: 'wink', timeline: line }), 0, line, FACE_META);
  const conditions = learned.candidates.filter((c) => c.picked).map((c) => c.condition);
  const timeline = buildTimeline({ rest: 40_000, between: 3000, repeats: 12 });
  const rec = record({ seed, move: 'wink', timeline });
  const engine = new Engine();
  engine.setRules([{ id: 'r', enabled: true, modelID: '', logic: 'all', times: 1, gapMs: 600, holdMs: learned.holdMs, minActiveMs: 0, cooldownMs: 300, conditions, adapt, actions: [] }]);
  const acts = timeline.filter((s) => s.kind === 'act');
  let hits = 0;
  let falses = 0;
  for (const { t, v } of rec.rows) {
    const values = new Map([...rec.index].map(([k, i]) => [k, change(k, v[i])]));
    for (const ev of engine.tick(values, { modelID: '', halted: false }, t).events) {
      if (ev.type !== 'enter' || t < 30_000) continue; // 前面在熟悉环境
      if (acts.some((s) => t >= s.from && t <= s.to + 600)) hits += 1; else falses += 1;
    }
  }
  return [hits, falses];
}

test('自动适应：光线变暗后照样认得、不误触；没变化时和不开一样', () => {
  const dim = (n, v) => (n.startsWith('input:EyeOpen') ? v * 0.6 : v);
  const off = [0, 0];
  for (const seed of [1, 2, 3, 4, 5, 6]) {
    assert.deepEqual(live(seed, { adapt: true }), [12, 0], `没变化 ${seed}`);
    assert.deepEqual(live(seed, { adapt: true, change: dim }), [12, 0], `变暗 ${seed}`);
    live(seed, { adapt: false, change: dim }).forEach((n, i) => { off[i] += n; });
  }
  assert.ok(off[0] < 60 || off[1] > 0, `不开的话变暗应该会出错，否则这个测试没有意义：${off}`);
});

test('自动适应：取反的条件和直接写相反的条件挪得一样', () => {
  const seen = (condition) => {
    const engine = new Engine();
    engine.setRules([{ id: 'r', enabled: true, modelID: '', logic: 'all', times: 1, gapMs: 600, holdMs: 0, minActiveMs: 0, cooldownMs: 0, adapt: true, actions: [],
      conditions: [{ source: 'input', param: 'EyeOpenLeft', value: 0.4, value2: 0, margin: 0.02, rest: 0.8, ...condition }] }]);
    const out = [];
    for (let t = 0; t < 90_000; t += 33) {
      const { status, events } = engine.tick(new Map([['input:EyeOpenLeft', t % 5000 < 4000 ? 0.501 : 0.33]]), { modelID: '', halted: false }, t);
      out.push([status.r.met[0], status.r.shifts[0], events.map((e) => e.type)]);
    }
    return out;
  };
  const not = seen({ op: 'gt', not: true });
  assert.deepEqual(not, seen({ op: 'lt' }));
  assert.ok(not.at(-1)[1] < -0.1, '确实挪了');
  assert.ok(not.some(([met]) => met) && not.some(([met]) => !met));
});

test('自动适应：一直松不开的规则过 30 秒开始挪，挪开后结束', () => {
  const engine = new Engine();
  engine.setRules([{ id: 'r', enabled: true, modelID: '', logic: 'all', times: 1, gapMs: 600, holdMs: 0, minActiveMs: 0, cooldownMs: 0, adapt: true, actions: [],
    conditions: [{ source: 'input', param: 'EyeOpenLeft', op: 'lt', value: 0.4, value2: 0, margin: 0.02, rest: 0.8 }] }]);
  const ends = [];
  for (let t = 0; t < 120_000; t += 33) {
    for (const ev of engine.tick(new Map([['input:EyeOpenLeft', 0.36]]), { modelID: '', halted: false }, t).events) ends.push([ev.type, Math.round(t / 1000)]);
  }
  assert.equal(ends[0][0], 'enter');
  assert.equal(ends[1][0], 'exit');
  assert.ok(ends[1][1] >= 30 && ends[1][1] < 60, String(ends));
  assert.equal(ends.length, 2);
});
