import test from 'node:test';
import assert from 'node:assert/strict';
import { guideStep, guideText } from '../public/guide.js';
import { ruleProblems, sanitizeConfig } from '../lib/config.mjs';

const rule = sanitizeConfig({ rules: [{ conditions: [{ param: 'MouthOpen' }], actions: [{ type: 'hotkey' }] }] }).rules[0];

test('引导：做成一步才进下一步，断线会退回第一步', () => {
  const at = (over) => guideStep({ ready: true, rule: undefined, issues: [], fired: false, ...over });
  assert.equal(at({ ready: false }), 0);
  assert.equal(at({}), 1);
  assert.equal(at({ rule, issues: ruleProblems(rule) }), 2);
  assert.equal(at({ rule }), 3);
  assert.equal(at({ rule, ready: false }), 0);
  assert.equal(at({ rule, fired: true }), 4);
  assert.equal(at({ fired: true }), 1, '规则删掉后回到做规则那一步');
});

test('引导：按卡住的原因给说明', () => {
  const text = (step, over) => guideText(step, { conn: 'ready', rule, issues: ruleProblems(rule), ...over });
  assert.match(text(2, {}), /选条件满足时要触发什么/);
  assert.match(text(2, { noHotkeys: true }), /还没有热键/);
  assert.match(text(2, { rule: { ...rule, conditions: [] }, issues: ['至少需要一个条件'] }), /至少需要一个条件/);
  assert.match(text(3, { noFace: true }), /没有检测到人脸/);
  assert.match(text(3, { paused: true }), /继续运行/);
  assert.match(text(3, { rule: { ...rule, enabled: false } }), /没有启用/);
});

test('引导：新用户会看到，旧版升级上来已经有规则的不打扰', () => {
  assert.equal(sanitizeConfig().guided, false);
  assert.equal(sanitizeConfig({ rules: [rule] }).guided, true);
  assert.equal(sanitizeConfig({ rules: [rule], guided: false }).guided, false, '走到一半时重新打开还能接着看');
  assert.equal(sanitizeConfig({ guided: true }).guided, true);
});
