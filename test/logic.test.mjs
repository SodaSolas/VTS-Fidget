import test from 'node:test';
import assert from 'node:assert/strict';
import { Engine, testCondition } from '../lib/engine.mjs';
import { sanitizeConfig } from '../lib/config.mjs';
import { canKeepAny, isGrouped, joinOf, moveGroup, neverReleases, removeCondition, switchJoin } from '../public/logic.js';

const cond = (param, over = {}) => ({ source: 'input', param, op: 'gt', value: 0.5, ...over });
const ruleOf = (conditions, over = {}) => sanitizeConfig({ rules: [{ id: 'r', holdMs: 0, cooldownMs: 0, conditions, ...over }] }).rules[0];
const engineOf = (...args) => { const e = new Engine(); e.setRules([ruleOf(...args)]); return e; };
const tick = (e, v, now = 0) => e.tick(new Map(Object.entries(v).map(([k, x]) => [`input:${k}`, x])), { modelID: '', halted: false }, now);
/** 依次给出 [时间, 数值]，收集触发和结束 */
const events = (e, list) => list.flatMap(([t, v]) => tick(e, v, t).events.map((x) => `${x.type}@${t}`));

const CASES = Array.from({ length: 8 }, (_, n) => [n & 4, n & 2, n & 1].map((x) => (x ? 1 : 0)));
/** 八种组合里哪些会触发 */
const table = (rule) => CASES.map(([A, B, C]) => {
  const e = new Engine();
  e.setRules([rule]);
  return tick(e, { A, B, C }).events.length === 1;
});
const truth = (fn) => CASES.map(([a, b, c]) => Boolean(fn(a, b, c)));
const abc = (logic, tied = [], not = []) => ruleOf(['A', 'B', 'C'].map((p) => cond(p, { tied: tied.includes(p), not: not.includes(p) })), { logic });

test('取反：四种比较方式都正好相反，刚好等于阈值也是', () => {
  for (const op of ['gt', 'lt', 'between', 'outside']) {
    const c = { op, value: 0.2, value2: 0.6, margin: 0.05 };
    for (const v of [0, 0.2, 0.4, 0.6, 1]) assert.equal(testCondition({ ...c, not: true }, v, false), !testCondition(c, v, false), `${op} ${v}`);
  }
  assert.equal(testCondition({ op: 'gt', value: 0, margin: 0, not: true }, 0, false), true, '“没有检测到手”');
});

test('取反：没有数据不算满足，已经满足的也会结束', () => {
  for (const op of ['gt', 'lt', 'between', 'outside']) {
    for (const v of [undefined, null, NaN]) for (const was of [true, false]) assert.equal(testCondition({ op, value: 0.2, value2: 0.6, margin: 0.05, not: true }, v, was), false);
  }
  assert.deepEqual(events(engineOf([cond('A', { not: true })]), [[0, {}], [30, { A: 0 }], [60, { A: NaN }], [90, { A: 0 }]]), ['enter@30', 'exit@60', 'enter@90']);
});

test('取反：回差让它更不容易松开，方向没有反', () => {
  const met = (op, v, was) => testCondition({ op, value: 0.3, value2: 0.7, margin: 0.1, not: true }, v, was);
  assert.deepEqual([met('gt', 0.35, false), met('gt', 0.35, true), met('gt', 0.45, true)], [false, true, false]);
  assert.deepEqual([met('lt', 0.25, false), met('lt', 0.25, true), met('lt', 0.15, true)], [false, true, false]);
  assert.deepEqual([met('between', 0.35, false), met('between', 0.35, true), met('between', 0.5, true)], [false, true, false]);
  assert.deepEqual([met('outside', 0.75, false), met('outside', 0.75, true), met('outside', 0.85, true)], [false, true, false]);
  // 在阈值附近抖动，只触发一次
  const shaky = Array.from({ length: 20 }, (_, i) => [i * 30, { A: i % 2 ? 0.52 : 0.48 }]);
  assert.deepEqual(events(engineOf([cond('A', { not: true, margin: 0.05 })]), shaky), ['enter@0']);
});

test('取反：范围比回差还窄时也松得开', () => {
  const c = { op: 'between', value: 0.5, value2: 0.54, margin: 0.05, not: true };
  assert.equal(testCondition(c, 0.52, true), false);
});

test('混用：括号怎么算，和取反一起也对', () => {
  assert.deepEqual(table(abc('all', ['C'])), truth((a, b, c) => a && (b || c)));
  assert.deepEqual(table(abc('all', ['B'])), truth((a, b, c) => (a || b) && c));
  assert.deepEqual(table(abc('any', ['C'])), truth((a, b, c) => a || (b && c)));
  assert.deepEqual(table(abc('any', ['B'])), truth((a, b, c) => (a && b) || c));
  assert.deepEqual(table(abc('all', ['C'], ['C'])), truth((a, b, c) => a && (b || !c)));
  assert.deepEqual(table(abc('all', [], ['B'])), truth((a, b, c) => a && !b && c));
});

test('混用：组里换着满足不算中断；做满几次也照样数', () => {
  const conditions = [cond('A'), cond('B'), cond('C', { tied: true })];
  assert.deepEqual(events(engineOf(conditions, { holdMs: 100 }), [[0, { A: 1, B: 1, C: 0 }], [60, { A: 1, B: 0, C: 1 }], [120, { A: 1, B: 0, C: 1 }], [150, { A: 1, B: 0, C: 0 }]]),
    ['enter@120', 'exit@150']);
  assert.deepEqual(events(engineOf(conditions, { times: 2 }), [[0, { A: 1, B: 1, C: 0 }], [60, { A: 1, B: 0, C: 0 }], [120, { A: 1, B: 0, C: 1 }]]), ['enter@120']);
});

test('依次满足：取反的那一步，要重新变成“没有”才算', () => {
  const tiltThenBack = () => engineOf([cond('A'), cond('A', { not: true })], { logic: 'sequence', gapMs: 500 });
  assert.deepEqual(events(tiltThenBack(), [[0, { A: 0 }], [100, { A: 1 }], [900, { A: 1 }], [1000, { A: 0 }]]), ['enter@1000'], '歪头再回正');
  assert.deepEqual(events(tiltThenBack(), [[0, { A: 0 }], [500, { A: 0 }]]), []);
  const other = () => engineOf([cond('A'), cond('B', { not: true })], { logic: 'sequence', gapMs: 500 });
  assert.deepEqual(events(other(), [[0, { A: 1, B: 0 }], [100, { A: 1, B: 0 }]]), [], '嘴本来就闭着，不算第二步');
  assert.deepEqual(events(other(), [[0, { A: 1, B: 0 }], [100, { A: 1, B: 1 }], [200, { A: 1, B: 0 }]]), ['enter@200']);
});

test('旧配置：没有新字段的规则，读出来和原来一样算', () => {
  for (const [logic, fn] of [['all', (a, b, c) => a && b && c], ['any', (a, b, c) => a || b || c]]) {
    const rule = ruleOf(['A', 'B', 'C'].map((p) => cond(p)), { logic });
    assert.equal(rule.logic, logic);
    assert.ok(rule.conditions.every((c) => c.not === false && c.tied === false));
    assert.deepEqual(table(rule), truth(fn));
  }
});

test('规整：没有意义的括号去掉，结果不变', () => {
  const shape = (r) => [r.logic, ...r.conditions.map((c) => c.tied)];
  assert.deepEqual(shape(abc('all', ['A', 'C'])), ['all', false, false, true]);
  assert.deepEqual(shape(abc('all', ['B', 'C'])), ['any', false, false, false]);
  assert.deepEqual(shape(abc('any', ['B', 'C'])), ['all', false, false, false]);
  assert.deepEqual(shape(abc('sequence', ['B', 'C'])), ['sequence', false, false, false]);
  assert.deepEqual(shape(ruleOf([cond('A', { tied: true })])), ['all', false]);
  assert.deepEqual(shape(ruleOf([])), ['all']);
});

test('界面：选的词就是显示的词，换括号不改词，移除后剩下的关系不变', () => {
  const words = (r) => r.conditions.slice(1).map((_, i) => joinOf(r, i + 1)).join();
  for (const logic of ['all', 'any']) for (const tied of [[], ['B'], ['C']]) for (const i of [1, 2]) {
    const rule = abc(logic, tied);
    const want = words(rule).split(',');
    want[i - 1] = want[i - 1] === 'and' ? 'or' : 'and';
    switchJoin(rule, i);
    assert.equal(words(rule), want.join());
    assert.equal(isGrouped(rule), want[0] !== want[1]);
    assert.deepEqual(ruleOf(rule.conditions, { logic: rule.logic }).conditions, rule.conditions, '服务端不用再改');
  }
  const rule = abc('any', ['C']);
  moveGroup(rule);
  assert.equal(words(rule), 'or,and');
  assert.deepEqual(table(rule), truth((a, b, c) => (a || b) && c));

  const left = (logic, tied, i) => { const r = abc(logic, tied); removeCondition(r, i); return words(r); };
  assert.deepEqual([0, 1, 2].map((i) => left('all', ['C'], i)), ['or', 'and', 'and']); // A 且 (B 或 C)
  assert.deepEqual([0, 1, 2].map((i) => left('any', ['B'], i)), ['or', 'or', 'and']); // (A 且 B) 或 C
});

test('松不开的条件：和引擎的判定一致', () => {
  const c = (over) => ({ op: 'gt', value: 0, value2: 0, margin: 0.1, not: false, ...over });
  assert.equal(neverReleases(c(), 0, 1), true, '按键阈值 0、回差 0.1，松到 0 也不算松开');
  assert.equal(neverReleases(c({ value: 0.5 }), 0, 1), false);
  assert.equal(neverReleases(c({ margin: 0 }), 0, 1), false);
  assert.equal(neverReleases(c(), -1, 1), false, '能到负数就松得开');

  const grid = Array.from({ length: 9 }, (_, i) => i / 8); // 用能精确表示的数，免得差在舍入上
  let stuck = 0;
  for (const op of ['gt', 'lt', 'between', 'outside']) for (const not of [false, true]) {
    for (const value of grid) for (const value2 of grid.filter((v) => v >= value)) for (const margin of [0, 0.125, 0.5]) {
      const one = c({ op, not, value, value2, margin });
      const free = Array.from({ length: 257 }, (_, i) => i / 256).some((x) => !testCondition(one, x, true));
      assert.equal(neverReleases(one, 0, 1), !free, JSON.stringify(one));
      if (!free) stuck += 1;
    }
  }
  assert.ok(stuck > 50, '两种情况都要测到');
});

test('检测到人脸：只有是和否，取反就是换成另一个', () => {
  const state = (over) => ruleOf([{ source: 'state', param: 'FaceLost', op: 'lt', value: 9, margin: 3, rest: 0, ...over }]).conditions[0];
  assert.deepEqual(state(), { source: 'state', param: 'FaceLost', op: 'gt', value: 0.5, value2: 1, margin: 0, rest: null, not: false, tied: false });
  assert.equal(state({ not: true }).param, 'FaceFound');
  assert.equal(state({ param: 'FaceFound', not: true }).param, 'FaceLost');
  assert.equal(state({ param: '乱写的' }).param, 'FaceLost');
});

test('人脸丢失时：只有看状态的规则继续运行，全部暂停时都停', () => {
  const lostRule = (id, conditions) => sanitizeConfig({ rules: [{ id, holdMs: 0, cooldownMs: 0, conditions }] }).rules[0];
  const e = new Engine();
  e.setRules([lostRule('away', [{ source: 'state', param: 'FaceLost' }]), lostRule('mouth', [cond('A')])]);
  const at = (lost, ctx, now) => e.tick(new Map([['input:A', 1], ['state:FaceLost', lost]]), { modelID: '', halted: false, ...ctx }, now)
    .events.map((x) => `${x.rule.id} ${x.type}`);
  assert.deepEqual(at(0, {}, 0), ['mouth enter']);
  assert.deepEqual(at(1, { faceLost: true }, 30), ['away enter', 'mouth exit']);
  assert.deepEqual(at(1, { faceLost: true, halted: true }, 60), ['away exit']);
  assert.deepEqual(at(0, {}, 90), ['mouth enter']);
});

test('“还剩一条就保持”只在有区别时才出现', () => {
  const able = (logic, tied, n = 3) => canKeepAny({ logic, conditions: [0, 1, 2].slice(0, n).map((i) => ({ tied: tied.includes(i) })) });
  assert.deepEqual([able('all', [], 1), able('all', [], 2), able('sequence', [], 2), able('any', [], 3)], [false, true, true, false]);
  assert.deepEqual([able('all', [2]), able('any', [2])], [true, true]);
});
