import test from 'node:test';
import assert from 'node:assert/strict';
import { buildTimeline, learn, score } from '../lib/learn.mjs';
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
