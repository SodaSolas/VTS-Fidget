import test from 'node:test';
import assert from 'node:assert/strict';
import { Engine, composeInjections, testCondition } from '../lib/engine.mjs';
import { ruleProblems, sanitizeConfig } from '../lib/config.mjs';

const mkRule = (over = {}) => sanitizeConfig({ rules: [{
  id: 'r1', holdMs: 0, minActiveMs: 0, cooldownMs: 0,
  conditions: [{ source: 'input', param: 'Eye', op: 'lt', value: 0.3 }],
  actions: [{ id: 'a1', type: 'param', param: 'Cheek', value: 1, fadeMs: 0 }],
  ...over,
}] }).rules[0];
const vals = (o) => new Map(Object.entries(o).map(([k, v]) => [`input:${k}`, v]));
const ctx = { modelID: 'm1', halted: false };
const run = (e, v, now, c = ctx) => e.tick(vals(v), c, now);
const types = (r) => r.events.map((x) => x.type);

test('四种比较方式与缺失值', () => {
  const c = (op) => ({ op, value: 0.2, value2: 0.6, margin: 0 });
  assert.equal(testCondition(c('gt'), 0.3, false), true);
  assert.equal(testCondition(c('lt'), 0.3, false), false);
  assert.equal(testCondition(c('between'), 0.6, false), true);
  assert.equal(testCondition(c('outside'), 0.1, false), true);
  assert.equal(testCondition(c('outside'), 0.4, false), false);
  assert.equal(testCondition(c('gt'), undefined, false), false);
});

test('回差只在已满足时放宽', () => {
  const c = { op: 'gt', value: 0.5, value2: 0, margin: 0.1 };
  assert.equal(testCondition(c, 0.45, false), false);
  assert.equal(testCondition(c, 0.45, true), true);
  assert.equal(testCondition(c, 0.39, true), false);
});

test('只在进入时触发一次，松开后可再次触发', () => {
  const e = new Engine();
  e.setRules([mkRule()]);
  assert.deepEqual(types(run(e, { Eye: 0.1 }, 0)), ['enter']);
  assert.deepEqual(types(run(e, { Eye: 0.1 }, 30)), []);
  assert.deepEqual(types(run(e, { Eye: 0.9 }, 60)), ['exit']);
  assert.deepEqual(types(run(e, { Eye: 0.1 }, 90)), ['enter']);
});

test('all / any 组合三个条件', () => {
  const conditions = ['A', 'B', 'C'].map((param) => ({ source: 'input', param, op: 'gt', value: 0.5 }));
  const all = new Engine(); all.setRules([mkRule({ conditions })]);
  const any = new Engine(); any.setRules([mkRule({ conditions, logic: 'any' })]);
  assert.deepEqual(types(run(all, { A: 1, B: 1, C: 0 }, 0)), []);
  assert.deepEqual(types(run(any, { A: 0, B: 1, C: 0 }, 0)), ['enter']);
  assert.deepEqual(types(run(all, { A: 1, B: 1, C: 1 }, 30)), ['enter']);
});

test('触发后还有任意一个条件满足就保持，全都松开才结束', () => {
  const conditions = ['A', 'B'].map((param) => ({ source: 'input', param, op: 'gt', value: 0.5 }));
  const steps = [ // A、B、普通规则这时的事件、打开选项后的事件
    [1, 0, [], []], [0, 1, [], []], // 只满足一条，怎么都不会触发
    [1, 1, ['enter'], ['enter']],
    [1, 0, ['exit'], []], [0, 1, [], []], // 换成另一条满足也算
    [0, 0, [], ['exit']],
    [1, 0, [], []], // 结束以后又要两条都满足
    [1, 1, ['enter'], ['enter']],
  ];
  for (const [keepAny, at] of [[false, 2], [true, 3]]) {
    const e = new Engine();
    e.setRules([mkRule({ conditions, keepAny })]);
    steps.forEach((s, i) => assert.deepEqual(types(run(e, { A: s[0], B: s[1] }, i * 30)), s[at], `${keepAny} 第 ${i} 步`));
  }
});

test('还剩一条就保持：依次满足、括号、至少保持、暂停', () => {
  const conditions = ['A', 'B', 'C'].map((param) => ({ source: 'input', param, op: 'gt', value: 0.5 }));
  const seq = new Engine();
  seq.setRules([mkRule({ conditions: conditions.slice(0, 2), logic: 'sequence', keepAny: true })]);
  run(seq, { A: 1, B: 0 }, 0); run(seq, { A: 1, B: 0 }, 15);
  assert.deepEqual(types(run(seq, { A: 1, B: 1 }, 30)), ['enter']);
  assert.deepEqual(types(run(seq, { A: 1, B: 0 }, 60)), [], '最后一步松开，前一步还在');
  assert.deepEqual(types(run(seq, { A: 0, B: 0 }, 90)), ['exit']);

  const group = new Engine(); // A 或 (B 且 C)
  group.setRules([mkRule({ conditions: conditions.map((c, i) => ({ ...c, tied: i === 2 })), logic: 'any', keepAny: true })]);
  assert.deepEqual(types(run(group, { A: 0, B: 1, C: 0 }, 0)), []);
  assert.deepEqual(types(run(group, { A: 1, B: 1, C: 0 }, 30)), ['enter']);
  assert.deepEqual(types(run(group, { A: 0, B: 1, C: 0 }, 60)), []);
  assert.deepEqual(types(run(group, { A: 0, B: 0, C: 0 }, 90)), ['exit']);

  const slow = new Engine();
  slow.setRules([mkRule({ conditions: conditions.slice(0, 2), keepAny: true, minActiveMs: 200 })]);
  run(slow, { A: 1, B: 1 }, 0);
  assert.deepEqual(types(run(slow, { A: 0, B: 0 }, 100)), []);
  assert.deepEqual(types(run(slow, { A: 0, B: 0 }, 200)), ['exit']);
  run(slow, { A: 1, B: 1 }, 230);
  assert.deepEqual(types(run(slow, { A: 1, B: 0 }, 260, { ...ctx, halted: true })), ['exit'], '暂停时照样结束');
});

test('持续时间不够（普通眨眼）不触发', () => {
  const e = new Engine();
  e.setRules([mkRule({ holdMs: 300 })]);
  run(e, { Eye: 0.1 }, 0);
  run(e, { Eye: 0.1 }, 150);
  run(e, { Eye: 0.9 }, 200);
  assert.deepEqual(types(run(e, { Eye: 0.1 }, 320)), []);
  assert.deepEqual(types(run(e, { Eye: 0.1 }, 619)), []);
  assert.deepEqual(types(run(e, { Eye: 0.1 }, 620)), ['enter']);
});

test('至少保持与冷却', () => {
  const e = new Engine();
  e.setRules([mkRule({ minActiveMs: 1000, cooldownMs: 500 })]);
  run(e, { Eye: 0.1 }, 0);
  assert.deepEqual(types(run(e, { Eye: 0.9 }, 500)), []);
  assert.deepEqual(types(run(e, { Eye: 0.9 }, 1000)), ['exit']);
  assert.deepEqual(types(run(e, { Eye: 0.1 }, 1400)), []);
  assert.deepEqual(types(run(e, { Eye: 0.1 }, 1500)), ['enter']);
});

test('渐变，并在归零时补发一帧', () => {
  const e = new Engine();
  e.setRules([mkRule({ actions: [{ id: 'a1', type: 'param', param: 'Cheek', value: 1, fadeMs: 100 }] })]);
  const levels = (r) => r.contributions.map((c) => c.level);
  run(e, { Eye: 0.9 }, 0);
  assert.deepEqual(levels(run(e, { Eye: 0.1 }, 50)), [0.5]);
  assert.deepEqual(levels(run(e, { Eye: 0.1 }, 100)), [1]);
  assert.deepEqual(levels(run(e, { Eye: 0.1 }, 133)), [1], '到位后必须稳定，不能来回跳');
  assert.deepEqual(levels(run(e, { Eye: 0.1 }, 166)), [1]);
  assert.deepEqual(levels(run(e, { Eye: 0.9 }, 300)), [0]);
  assert.deepEqual(levels(run(e, { Eye: 0.9 }, 330)), []);
});

test('暂停、换模型限定、禁用都会让生效中的规则退出', () => {
  for (const [c, patch] of [
    [{ ...ctx, halted: true }, {}],
    [{ ...ctx, modelID: 'other' }, { modelID: 'm1' }],
  ]) {
    const e = new Engine();
    e.setRules([mkRule(patch)]);
    assert.deepEqual(types(run(e, { Eye: 0.1 }, 0)), ['enter']);
    assert.deepEqual(types(run(e, { Eye: 0.1 }, 30, c)), ['exit']);
  }
});

test('生效期间修改或删除规则，用旧定义退出并释放参数；只改名不受影响', () => {
  const e = new Engine();
  const r = mkRule();
  e.setRules([r]);
  run(e, { Eye: 0.1 }, 0);
  e.setRules([{ ...r, name: '新名字' }]);
  assert.deepEqual(types(run(e, { Eye: 0.1 }, 30)), []);
  e.setRules([]);
  const out = run(e, { Eye: 0.1 }, 60);
  assert.deepEqual(types(out), ['exit']);
  assert.deepEqual(out.contributions.map((c) => c.level), [0]);
});

test('合并注入：靠上的覆盖优先，叠加求和，自定义参数从默认值插值', () => {
  const set = (param, value, level) => ({ action: { param, mode: 'set', value }, level });
  const add = (param, value, level) => ({ action: { param, mode: 'add', value }, level });
  const meta = new Map([['Mine', { custom: true, defaultValue: 2 }]]);
  assert.deepEqual(composeInjections([set('X', 1, 0.5), set('X', 9, 1)], meta), [{ mode: 'set', id: 'X', weight: 0.5, value: 1 }]);
  assert.deepEqual(composeInjections([set('X', 1, 0), set('X', 9, 1)], meta), [{ mode: 'set', id: 'X', weight: 1, value: 9 }]);
  assert.deepEqual(composeInjections([add('X', 4, 0.5), add('X', 1, 1)], meta), [{ mode: 'add', id: 'X', value: 3 }]);
  assert.deepEqual(composeInjections([set('Mine', 4, 0.5)], meta), [{ mode: 'set', id: 'Mine', weight: 1, value: 3 }]);
});

test('配置规整与校验', () => {
  const { rules, port } = sanitizeConfig({
    port: 'abc',
    rules: [
      { id: 'x', conditions: [1, 2, 3, 4, 5], actions: [] },
      { id: 'x', conditions: [{ param: 'P', op: 'between', value: 5, value2: 1 }], actions: [{ type: 'param', param: 'P' }] },
    ],
  });
  assert.equal(port, 8001);
  assert.equal(rules[0].conditions.length, 3);
  assert.notEqual(rules[0].id, rules[1].id);
  assert.deepEqual([rules[1].conditions[0].value, rules[1].conditions[0].value2], [1, 5]);
  assert.match(ruleProblems(rules[1]).join(), /自己触发自己/);
});

const pulses = (e, list, key = 'Eye') => {
  const out = [];
  for (const [t, v] of list) for (const x of types(run(e, typeof v === 'object' ? v : { [key]: v }, t))) out.push(`${x}@${t}`);
  return out;
};

test('连做两次：间隔内的第二次才触发，一直闭着只算一次', () => {
  const mk = () => { const e = new Engine(); e.setRules([mkRule({ times: 2, gapMs: 500 })]); return e; };
  assert.deepEqual(pulses(mk(), [[0, 0.1], [100, 0.9], [300, 0.1], [400, 0.9]]), ['enter@300', 'exit@400']);
  assert.deepEqual(pulses(mk(), [[0, 0.1], [100, 0.9], [700, 0.1], [800, 0.9]]), [], '间隔太久要重新数');
  assert.deepEqual(pulses(mk(), [[0, 0.1], [200, 0.1], [2000, 0.1]]), []);
  assert.deepEqual(pulses(mk(), [[0, 0.1], [2000, 0.1], [2100, 0.9], [2300, 0.1]]), ['enter@2300'], '间隔从松开时算起');
});

test('间隔太久后，迟来的那次算作新的第一次', () => {
  const e = new Engine();
  e.setRules([mkRule({ times: 2, gapMs: 500 })]);
  assert.deepEqual(pulses(e, [[0, 0.1], [100, 0.9], [900, 0.1], [1000, 0.9], [1200, 0.1]]), ['enter@1200']);
});

test('触发结束后要重新数满次数', () => {
  const e = new Engine();
  e.setRules([mkRule({ times: 2, gapMs: 500 })]);
  assert.deepEqual(pulses(e, [[0, 0.1], [100, 0.9], [200, 0.1], [300, 0.9], [400, 0.1], [500, 0.9], [600, 0.1]]),
    ['enter@200', 'exit@300', 'enter@600']);
});

test('依次满足：顺序反了不算，前一个一直保持着可以慢慢等', () => {
  const conditions = ['Tilt', 'Mouth'].map((param) => ({ source: 'input', param, op: 'gt', value: 0.5 }));
  const mk = () => { const e = new Engine(); e.setRules([mkRule({ logic: 'sequence', gapMs: 500, conditions })]); return e; };
  const s = (Tilt, Mouth) => ({ Tilt, Mouth });
  assert.deepEqual(pulses(mk(), [[0, s(1, 0)], [100, s(0, 0)], [300, s(0, 1)], [500, s(0, 0)]]), ['enter@300', 'exit@500']);
  assert.deepEqual(pulses(mk(), [[0, s(1, 0)], [5000, s(1, 0)], [5100, s(1, 1)]]), ['enter@5100']);
  assert.deepEqual(pulses(mk(), [[0, s(0, 1)], [100, s(1, 1)], [200, s(1, 1)]]), [], '嘴早就张着，不算第二步');
  assert.deepEqual(pulses(mk(), [[0, s(0, 1)], [100, s(0, 0)], [200, s(1, 0)]]), []);
});
