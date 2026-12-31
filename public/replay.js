// 日志回放：打开别人导出的日志，在最近一分钟的录像上看规则会不会触发，改好再把规则发回去。
import { call, h } from './dom.js';
import { t } from './i18n.js';
import { canKeepAny, grouped, isState, joinOf, joinText, stateNames } from './logic.js';
import { dragThreshold, isRange, plotSpans, plotValue, shifted, shiftedText } from './plot.js';

const opText = (op) => ({ gt: t('大于'), lt: t('小于'), between: t('介于'), outside: t('超出') }[op]);

/** 读懂导出的日志，格式见 lib/log.mjs 的 report 和 lib/app.mjs 的 exportLog。读不了就抛出说明。 */
export function parseLog(text) {
  const all = text.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n'); // 经过聊天软件或记事本，换行可能变了
  const [, name, version] = /^(VTS-\w+) (\S+)\n/.exec(all) ?? [];
  if (name === 'VTS-Mutter') throw new Error(t('这是 VTS-Mutter 的日志，这里只能打开 VTS-Fidget 的'));
  if (name !== 'VTS-Fidget') throw new Error(t('这不是 VTS-Fidget 导出的日志'));
  const parts = all.split(/^==== (.+) ====\n/m);
  const section = (title) => {
    const at = parts.indexOf(title);
    try { return at < 0 ? {} : JSON.parse(parts[at + 1]); } catch { return {}; }
  };
  const { ms = '', seconds, checksPerSecond, ...traces } = section('last minute');
  const list = (s) => String(s).split(' ').map((x) => (x === '-' ? null : Number(x)));
  const times = ms ? list(ms) : [];
  if (times.length < 2) throw new Error(t('这份日志里没有录像。导出时要连着 VTube Studio，并且至少有一条规则'));
  const columns = Object.fromEntries(Object.entries(traces).map(([key, s]) => [key, list(s)])
    .filter(([, v]) => v.length === times.length));
  if (times.some((x) => !Number.isFinite(x)) || Object.values(columns).flat().some((x) => x !== null && !Number.isFinite(x))) {
    throw new Error(t('日志内容不完整，请重新导出一份'));
  }
  const rules = (section('config').rules ?? []).filter((r) => r.conditions?.some((c) => c.param));
  if (!rules.length) throw new Error(t('这份日志里没有规则'));
  const status = section('state').rules ?? {};
  return {
    version, times, columns, rules,
    shifts: Object.fromEntries(rules.map((r) => [r.id, (r.adapt && status[r.id]?.shifts) || []])), // 导出时自动适应挪了多少
    exported: section('system').exported ?? '', model: section('state').model?.name ?? '',
  };
}

const keyOf = (c) => `${c.source}:${c.param}`;

/** 日志里没有参数的上下限，按常见的几种量程猜一个能装下所有数值的 */
export function rangeFor(values, c) {
  const all = [...values.filter((v) => v !== null), c.value, ...(isRange(c) ? [c.value2] : [])];
  const lo = Math.min(...all);
  const hi = Math.max(...all);
  const fits = [[0, 1], [-1, 1], [-30, 30], [-90, 90]].find(([a, b]) => lo >= a && hi <= b);
  return fits ?? [Math.floor(lo), Math.ceil(hi)];
}

/** @param {{render: () => void, close: () => void, track: (draw: () => void) => void, toast: (text: string) => void, save: (rules: object[]) => void}} app */
export function createReplay(log, app) {
  const { times, columns } = log;
  const from = times[0];
  const span = Math.max(1, times.at(-1) - from);
  const rules = structuredClone(log.rules);
  const results = new Map(); // ruleId → {spans} 或 {error}
  let at = 0;
  let seq = 0;

  async function replay(rule) {
    const mine = ++seq;
    rule.asked = mine;
    const used = Object.fromEntries(rule.conditions.map(keyOf).filter((k) => columns[k]).map((k) => [k, columns[k]]));
    const { asked, ...plain } = rule;
    try {
      const { spans } = await call('POST', '/api/replay', { rule: plain, recording: { times, columns: used } });
      if (rule.asked !== mine) return; // 又改过了
      results.set(rule.id, spans);
      refresh();
    } catch (err) { app.toast(err.message); }
  }
  for (const rule of rules) replay(rule);

  let refresh = () => {};
  const plain = () => rules.map(({ asked, ...r }) => r);
  const changed = () => JSON.stringify(plain()) !== JSON.stringify(log.rules);

  function view() {
    const rule = rules[at];
    const title = (r) => r.name || t('未命名规则');
    const names = () => rules.map((r) => (results.has(r.id) ? t`${title(r)}，触发 ${results.get(r.id).length} 次` : title(r)));
    const pick = h('select', { label: t('规则'), onchange: () => { at = Number(pick.value); app.render(); } });
    pick.append(...rules.map((r, i) => new Option(title(r), i)));
    pick.value = at;
    const verdict = h('strong');
    const count = h('span', { class: 'now' });
    const outcome = h('canvas');
    const again = h('button', { onclick: () => { rules.splice(0, Infinity, ...structuredClone(log.rules)); rules.forEach(replay); app.render(); } }, t('恢复原样'));
    const out = h('button', { class: 'go', onclick: () => app.save(plain()) }, t('导出改好的规则'));

    const rows = rule.conditions.map((c, at) => {
      if (!c.param) return null;
      const shift = () => (c.rest === null ? 0 : log.shifts[rule.id][at] ?? 0);
      const values = columns[keyOf(c)];
      const field = (k, label) => {
        const el = h('input', { type: 'number', step: 'any', value: c[k], label, onchange: () => {
          if (Number.isFinite(el.valueAsNumber)) { c[k] = el.valueAsNumber; c.rest = null; replay(rule); app.render(); } else el.value = c[k];
        } });
        return el;
      };
      const first = field('value', t('阈值'));
      const second = isRange(c) && field('value2', t('第二个阈值'));
      const canvas = h('canvas');
      const moved = h('div', { class: 'minor', title: t('自动适应挪过以后，实际用的阈值') });
      const showMoved = () => { moved.textContent = shiftedText(c, shift()); moved.hidden = !moved.textContent; };
      showMoved();
      const say = h('div', { class: 'say' }, at > 0 && (rule.logic === 'sequence' ? t('然后') : joinText(joinOf(rule, at))), c.not && h('b', {}, t('没有')),
        h('span', { class: 'param' }, isState(c) ? stateNames()[c.param] : c.param), !isState(c) && [opText(c.op), first, second && t('到'), second], moved);
      if (!values) return h('div', { class: 'track' }, say, h('p', { class: 'note missing' }, t('日志里没有这个参数的录像')), h('span'));
      const range = rangeFor(values, c);
      const points = times.map((ms, i) => [(ms - from) / span, values[i]]);
      app.track(() => plotValue(canvas, shifted(c, shift()), range, points));
      if (!isState(c)) dragThreshold(canvas, c, range, {
        onmove: (which, v) => { c.rest = null; (which === 'value' ? first : second).value = v; showMoved(); },
        ondone: () => { replay(rule); refresh(); },
      });
      return h('div', { class: 'track' }, say, canvas, h('span'));
    });
    app.track(() => plotSpans(outcome, (results.get(rule.id) ?? []).map(([a, b]) => [(a - from) / span, (b - from) / span, 'active'])));

    const hold = h('input', { type: 'number', min: 0, value: rule.holdMs, label: t('持续毫秒'), onchange: () => {
      if (hold.valueAsNumber >= 0) { rule.holdMs = hold.valueAsNumber; replay(rule); refresh(); } else hold.value = rule.holdMs;
    } });
    refresh = () => {
      names().forEach((text, i) => { pick.options[i].text = text; });
      const spans = results.get(rule.id);
      verdict.textContent = t('会触发');
      count.textContent = spans ? t`${spans.length} 次` : '';
      again.disabled = out.disabled = !changed();
    };
    refresh();

    return h('div', { class: 'rule demo-result' },
      h('div', { class: 'title' }, h('h2', {}, t('日志回放'))),
      h('p', { class: 'note' }, t`版本 ${log.version}，导出于 ${log.exported}，模型 ${log.model || t('没有加载')}`),
      h('p', { class: 'verdict' }, t('曲线是导出前最后一分钟的录像。拖动阈值线，马上能看到会触发几次。这里的改动不影响你自己的规则。')),
      h('section', {},
        h('div', { class: 'lead' }, h('span', {}, t('规则')), pick),
        grouped(rule, rows),
        h('div', { class: 'track result' }, verdict, outcome, count),
        h('div', { class: 'axis ends' }, h('span', {}, t`${Math.round(span / 1000)} 秒前`), h('span', {}, t('导出时')))),
      h('div', { class: 'say' }, t('持续'), hold, t('毫秒才算')),
      rule.keepAny && canKeepAny(rule) && h('p', { class: 'note' }, t('触发后，还有任意一个条件满足就不结束')),
      h('div', { class: 'row' }, out, again, h('button', { onclick: app.close }, t('关闭'))));
  }

  return { view, count: () => rules[at].conditions.length };
}
