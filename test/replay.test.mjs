import test from 'node:test';
import assert from 'node:assert/strict';
import { parseLog, rangeFor } from '../public/replay.js';
import { shiftedText } from '../public/plot.js';
import { fromColumns, replay } from '../lib/history.mjs';
import { sanitizeConfig } from '../lib/config.mjs';

const wink = { id: 'r', name: 'wink', logic: 'all', times: 1, gapMs: 600, holdMs: 100, minActiveMs: 0, cooldownMs: 0, actions: [],
  conditions: [{ source: 'input', param: 'EyeOpenLeft', op: 'lt', value: 0.3, value2: 0, margin: 0 }] };
/** 和 1.3.0 导出的格式一样：一分钟，每秒十次，第 10 秒和第 30 秒各闭一次眼 */
function logText({ rules = [wink], last } = {}) {
  const times = Array.from({ length: 600 }, (_, i) => i * 100 - 59900);
  const eye = times.map((_, i) => ((i >= 100 && i < 105) || (i >= 300 && i < 310) ? 0.1 : i === 0 ? '-' : 0.8));
  const parts = [['system', { exported: '2026-12-31 20:00:00.000 UTC+8' }], ['state', { model: { name: '小猫' } }], ['config', { rules }],
    ['parameters [min, max, now]', 'input:EyeOpenLeft\t0.1\t0.8\t0.8'],
    ['last minute', last ?? { seconds: 60, checksPerSecond: 10, ms: times.join(' '), 'input:EyeOpenLeft': eye.join(' ') }], ['log', '2026-12-31 fire wink：触发']];
  return ['VTS-Fidget 1.3.0', ...parts.map(([t, c]) => `==== ${t} ====\n${typeof c === 'string' ? c : JSON.stringify(c, null, 1)}`)].join('\n\n');
}

test('日志回放：读出录像和规则，重放次数对得上，换行变了也能读', () => {
  for (const text of [logText(), logText().replace(/\n/g, '\r\n'), `\uFEFF${logText()}`]) {
    const log = parseLog(text);
    assert.deepEqual([log.version, log.model, log.rules.length, log.times.length], ['1.3.0', '小猫', 1, 600]);
    assert.equal(log.columns['input:EyeOpenLeft'][0], null);
    assert.equal(replay(log.rules[0], fromColumns(log)).spans.length, 2);
    assert.equal(replay({ ...log.rules[0], holdMs: 700 }, fromColumns(log)).spans.length, 1);
  }
});

test('日志回放：打不开时说明原因', () => {
  assert.throws(() => parseLog('随便一段文字'), /不是 VTS-Fidget/);
  assert.throws(() => parseLog('VTS-Mutter 1.1.2\n'), /VTS-Mutter 的日志/);
  assert.throws(() => parseLog(logText({ last: { seconds: null, ms: '' } })), /没有录像/);
  assert.throws(() => parseLog(logText({ rules: [] })), /没有规则/);
  assert.throws(() => parseLog(logText({ last: { ms: '0 100 200', 'input:EyeOpenLeft': '0.1 x 0.2' } })), /不完整/);
});

test('日志回放：1.3.0 的规则没有新字段也照旧；取反和括号照样算', () => {
  const old = parseLog(logText());
  assert.ok(!('not' in old.rules[0].conditions[0]));
  const plain = replay(old.rules[0], fromColumns(old)).spans;
  assert.deepEqual(replay(sanitizeConfig({ rules: old.rules }).rules[0], fromColumns(old)).spans, plain);

  const not = parseLog(logText({ rules: [{ ...wink, conditions: [{ ...wink.conditions[0], not: true }] }] }));
  const open = replay(not.rules[0], fromColumns(not)).spans;
  assert.equal(open.length, 3, '睁着的三段');
  assert.ok(open[0][0] > not.times[0], '开头那一格没有数据，不算');

  // 睁眼 且（闭眼 或 眼睛在 0.7~0.9）：等于睁眼；没录到的参数取反也不满足
  const eye = (over) => ({ ...wink.conditions[0], ...over });
  const mixed = (over) => replay({ ...wink, conditions: [eye({ not: true }), eye({}), eye({ op: 'between', value: 0.7, value2: 0.9, tied: true, ...over })] }, fromColumns(old)).spans;
  assert.deepEqual(mixed({}), open);
  assert.deepEqual(mixed({ param: 'Missing', not: true }), []);
});

test('自动适应挪过的阈值写成文字，没怎么挪就不写', () => {
  const c = { op: 'gt', value: 0.3, value2: 0.6 };
  assert.equal(shiftedText(c, -0.123), '现在按 0.18 算');
  assert.equal(shiftedText({ ...c, op: 'between' }, 0.1), '现在按 0.40~0.70 算');
  assert.deepEqual([shiftedText(c, 0), shiftedText(c, -0.009)], ['', '']);
});

test('日志回放：按数值猜量程', () => {
  const c = { op: 'gt', value: 0.5 };
  assert.deepEqual(rangeFor([0.1, null, 0.9], c), [0, 1]);
  assert.deepEqual(rangeFor([-0.2, 0.9], c), [-1, 1]);
  assert.deepEqual(rangeFor([-12, 5], c), [-30, 30]);
  assert.deepEqual(rangeFor([-12, 5], { op: 'between', value: 0, value2: 200.5 }), [-12, 201]);
});
