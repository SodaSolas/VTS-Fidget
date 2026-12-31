import { call, h } from './dom.js';
import { connectView, guideBar, guideStep, guideText } from './guide.js';
import { getLang, setLang, t, tr } from './i18n.js';
import { canKeepAny, grouped, isGrouped, isState, joinOf, joinText, moveGroup, neverReleases, removeCondition, stateNames, switchJoin } from './logic.js';
import { picker, pickerIsOpen, whenPickerCloses } from './picker.js';
import { dragThreshold, isRange, plotSpans, plotValue, readColors, shifted, shiftedText } from './plot.js';
import { createRecorder } from './record.js';
import { createReplay, parseLog } from './replay.js';
import { fromText, toText } from './share.js';

const $ = (id) => document.getElementById(id);
const uid = () => crypto.randomUUID();
const clientId = uid();
const SPAN_MS = 8000; // 曲线显示最近多久

let config = null;
let problems = {};
let catalog = { input: [], live2d: [], hotkeys: [], expressions: [], items: [] };
let state = { conn: 'connecting', model: { loaded: false, id: '', name: '' } };
let live = { face: null, rules: {} };
let serverGone = false;
let update = null;                          // 更新的状态；演示模式没有这项功能
let checked = false;                        // 这次打开后成功查过更新
let reopenBy = 0;                           // 正在换新版本，这个时间之前断线都算正常
let demo = { phase: 'idle' };
let recorder = null;                        // 打开着的示范录制
let viewer = null;                          // 打开着的日志回放
let openId = localStorage.getItem('open');  // 正在编辑的规则；null 为开始页
let refresh = () => {};                     // 更新右侧实时内容
let tracks = [];                            // 当前页面上的曲线
let firedId = null;                         // 引导期间成功触发过的规则
const rows = new Map();                     // ruleId → 更新左栏那一行
const logs = [];                            // 运行记录，旧的在前
const history = new Map();                  // ruleId → {key, samples: [{t, values, phase}]}

let toastTimer;
function toast(text, undo) {
  $('toast').replaceChildren(text, ...(undo ? [h('button', { onclick: () => { $('toast').hidden = true; undo(); } }, t('撤销'))] : []));
  $('toast').hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { $('toast').hidden = true; }, undo ? 8000 : 4500);
}

// ---------- 保存 ----------
let saveSeq = 0;
async function save() {
  const seq = ++saveSeq;
  try {
    const r = await call('PUT', '/api/config', { config, clientId });
    if (seq !== saveSeq) return; // 期间又改过，以后一次的结果为准
    problems = r.problems;
    if (JSON.stringify(r.config) !== JSON.stringify(config)) {
      config = r.config;
      render();
    } else {
      renderStatus();
    }
  } catch (err) {
    toast(t`没有保存成功：${err.message}`);
  }
}
const change = (fn) => { fn(); render(); save(); };

function closeRecorder() {
  recorder?.dispose();
  recorder = null;
  viewer = null;
}

function open(id) {
  closeRecorder();
  openId = id;
  if (id) localStorage.setItem('open', id);
  else localStorage.removeItem('open');
  render();
}

// ---------- 句子里的控件 ----------
function select(value, options, onpick, label, cls = '') {
  const el = h('select', { label, class: cls, onchange: () => onpick(el.value) });
  for (const o of options) {
    if (!o.group) el.append(new Option(o[1], o[0]));
    else if (o.items.length) el.append(Object.assign(h('optgroup', {}, o.items.map(([v, text]) => new Option(text, v))), { label: o.group }));
  }
  el.value = value;
  return el;
}

function number(value, onpick, label, props = {}) {
  const el = h('input', {
    type: 'number', step: 'any', value, label, ...props,
    onchange: () => {
      if (el.value === '' || !Number.isFinite(el.valueAsNumber)) el.value = value;
      else onpick(el.valueAsNumber);
    },
  });
  return el;
}

/** 选项里没有已保存的值时（换了模型、还没连接）补一项，避免显示成别的东西 */
function keep(groups, value, text) {
  const known = groups.some((g) => (g.group ? g.items : [g]).some(([v]) => v === value));
  return known ? groups : [...groups, [value, text]];
}

const byName = (list) => list.map((p) => p.name).sort((a, b) => a.localeCompare(b));
function inputGroups(prefix = '') {
  const items = (custom) => byName(catalog.input.filter((p) => p.custom === custom)).map((n) => [prefix + n, n]);
  return [{ group: t('面捕与输入参数'), items: items(false) }, { group: t('自定义参数'), items: items(true) }];
}

const infoOf = (c) => (isState(c) ? { min: 0, max: 1 } : catalog[c.source].find((x) => x.name === c.param));
function rangeOf(c) {
  const p = infoOf(c);
  const pts = [p?.min ?? 0, p?.max ?? 1, c.value, ...(isRange(c) ? [c.value2] : [])];
  const lo = Math.min(...pts);
  const hi = Math.max(...pts);
  return hi > lo ? [lo, hi] : [lo, lo + 1];
}

// ---------- 曲线 ----------
matchMedia('(prefers-color-scheme: dark)').addEventListener('change', readColors);

// 手动拖过的以拖到的地方为准，服务端会把那时的水平当成新的起点
const shiftOf = (rule, i) => (rule.adapt && rule.conditions[i]?.rest !== null && live.rules[rule.id]?.shifts?.[i]) || 0;
const xAt = (at, now) => 1 - (now - at) / SPAN_MS;

function drawCondition(canvas, rule, c, i, now) {
  const samples = history.get(rule.id)?.samples ?? [];
  plotValue(canvas, shifted(c, shiftOf(rule, i)), rangeOf(c), samples.map((s) => [xAt(s.t, now), s.values[i]]));
}

function drawResult(canvas, rule, now) {
  const samples = history.get(rule.id)?.samples ?? [];
  const spans = [];
  // 同一阶段的连续采样合成一整块再画，逐个画会在接缝处留下竖纹
  for (let k = 0; k < samples.length;) {
    const { t: from, phase } = samples[k];
    while (k < samples.length && samples[k].phase === phase) k += 1;
    if (phase === 'active' || phase === 'arming') spans.push([xAt(from, now), k < samples.length ? xAt(samples[k].t, now) : 1, phase]);
  }
  plotSpans(canvas, spans);
}

// ---------- 误触回放 ----------
const replays = new Map(); // ruleId → {length, spans}
let replayTimer;
function askReplay(rule, delay = 150) {
  clearTimeout(replayTimer);
  replayTimer = setTimeout(async () => {
    if (state.conn !== 'ready' || !rule.conditions.length || rule.conditions.some((c) => !c.param)) return;
    try {
      replays.set(rule.id, await call('POST', '/api/replay', { rule }));
      renderStatus();
    } catch { /* 下一轮会再试 */ }
  }, delay);
}
setInterval(() => {
  const rule = !recorder && !viewer && config?.rules.find((r) => r.id === openId);
  if (rule && !pointerDown) askReplay(rule, 0);
}, 4000);

function spanText(ms) {
  const sec = Math.round(ms / 1000);
  return sec < 60 ? t`${sec} 秒` : sec % 60 && sec < 300 ? t`${Math.floor(sec / 60)} 分 ${sec % 60} 秒` : t`${Math.round(sec / 60)} 分钟`;
}

const calm = matchMedia('(prefers-reduced-motion: reduce)');
let lastDraw = 0;
function frame(now) {
  if (now - lastDraw >= (calm.matches ? 500 : 0)) {
    lastDraw = now;
    for (const draw of tracks) draw(serverGone ? lastSample : now);
  }
  requestAnimationFrame(frame);
}

let lastSample = 0;
function record() {
  const now = performance.now();
  lastSample = now;
  for (const rule of config?.rules ?? []) {
    const s = live.rules[rule.id];
    if (!s) continue;
    const key = rule.conditions.map((c) => `${c.source}:${c.param}`).join();
    let rec = history.get(rule.id);
    if (!rec || rec.key !== key) history.set(rule.id, (rec = { key, samples: [] }));
    rec.samples.push({ t: now, values: s.values, phase: s.phase });
    while (rec.samples.length && now - rec.samples[0].t > SPAN_MS + 500) rec.samples.shift();
  }
}

// ---------- 条件 ----------
const LOST_HOLD_MS = 3000;
function conditionView(rule, c, i) {
  const key = c.param && `${c.source}:${c.param}`;
  const state = isState(c);
  const params = [
    { group: t('状态'), items: Object.entries(stateNames()).map(([v, text]) => [`state:${v}`, text]) },
    ...inputGroups('input:'),
    { group: t('Live2D 参数（模型输出）'), items: byName(catalog.live2d).map((n) => [`live2d:${n}`, n]) },
  ];
  const first = number(c.value, (v) => change(() => { c.value = v; c.rest = null; }), t('阈值'));
  const second = isRange(c) && number(c.value2, (v) => change(() => { c.value2 = v; c.rest = null; }), t('第二个阈值'));
  const moved = h('span', { hidden: true, title: t('自动适应挪过以后，实际用的阈值') });
  const reading = h('span', { class: 'now' });
  const canvas = h('canvas');

  // 过程中只改数字、画面和回放次数，松手才保存
  const [, hi] = rangeOf(c);
  if (!state) dragThreshold(canvas, c, rangeOf(c), {
    onmove: (which, v) => { c.rest = null; (which === 'value' ? first : second).value = v; askReplay(rule); },
    ondone: () => change(() => {}),
  });

  const not = h('input', { type: 'checkbox', checked: c.not, onchange: () => change(() => { c.not = not.checked; }) });
  const join = i > 0 && (rule.logic === 'sequence' ? t('然后')
    : select(joinOf(rule, i), ['and', 'or'].map((v) => [v, joinText(v)]), () => change(() => switchJoin(rule, i)), t('和上一条的关系')));

  const known = infoOf(c);
  const stuck = !state && known && known.max > known.min && neverReleases(c, known.min, known.max)
    && h('p', { class: 'stuck' }, t`这条满足以后松不开：${c.param} 只在 ${known.min} 到 ${known.max} 之间变，加上回差就出不去了。把回差改小，或者挪一下阈值。`);

  const el = h('div', { class: 'track' },
    h('div', { class: 'say' },
      join, c.not && h('b', {}, t('没有')),
      picker(key, params, {
        placeholder: t('选择参数'), label: t`条件 ${i + 1} 的参数`, cls: 'param', missing: t`${c.param}（当前没有）`,
        onpick: (v) => change(() => {
          const at = v.indexOf(':');
          const [source, param] = [v.slice(0, at), v.slice(at + 1)];
          if (source === 'state' || state) Object.assign(c, newCondition({ tied: c.tied }), source === 'state' && { margin: 0 });
          Object.assign(c, { source, param, rest: null });
          // 低头、挡一下脸都会丢一小会儿，默认的 100 毫秒太短
          if (param === 'FaceLost' && source === 'state' && rule.holdMs === 100) rule.holdMs = LOST_HOLD_MS;
        }),
      }),
      !state && [select(c.op, [['gt', t('大于')], ['lt', t('小于')], ['between', t('介于')], ['outside', t('超出')]], (v) => change(() => {
        c.op = v;
        if (isRange(c) && c.value2 <= c.value) c.value2 = hi;
      }), t('比较方式')),
      first, second && t('到'), second],
      h('div', { class: 'minor' },
        !state && h('label', { title: t('满足之后，要往回超过这个量才算不满足，防止在阈值附近抖动') }, t('回差 '),
          number(c.margin, (v) => change(() => { c.margin = v; }), t('回差'), { min: 0 })),
        !state && h('label', { class: 'not', title: t('反过来：没有这样才算满足，例如“没有歪头”。参数没有数据时不算') }, not, t('没有才算')),
        moved,
        h('button', { class: 'text', onclick: () => change(() => removeCondition(rule, i)) }, t('移除'))),
      stuck),
    canvas, reading);

  tracks.push((now) => drawCondition(canvas, rule, c, i, now));
  return {
    el,
    update(value, met) {
      const ok = typeof value === 'number';
      reading.textContent = ok && state ? (value > 0.5 ? t('是') : t('否')) : ok ? value.toFixed(Math.abs(value) >= 100 ? 0 : 2) : c.param ? t('没有数据') : '';
      reading.classList.toggle('none', !ok);
      el.classList.toggle('hit', met === true);
      moved.textContent = shiftedText(c, shiftOf(rule, i));
      moved.hidden = !moved.textContent;
    },
  };
}

// ---------- 动作 ----------
const actionTypes = () => [['hotkey', t('触发热键')], ['expression', t('打开表情')], ['item', t('放出道具')], ['param', t('写入参数')]];
const hotkeyTypes = () => ({
  TriggerAnimation: t('动画'), ChangeIdleAnimation: t('待机动画'), ToggleExpression: t('表情'), RemoveAllExpressions: t('清除表情'),
  ToggleItemScene: t('道具场景'), RemoveAllItems: t('清空道具'), ExecuteItemAction: t('道具动作'), DownloadRandomWorkshopItem: t('随机道具'),
  ChangeVTSModel: t('换模型'), MoveModel: t('移动模型'), ChangeBackground: t('换背景'), TakeScreenshot: t('截图'),
  ScreenColorOverlay: t('屏幕染色'), ArtMeshColorPreset: t('颜色预设'), LoadEffectPreset: t('特效'), ToggleModelSound: t('音效开关'),
});
// 不用等也不用冷却的规则多半接着按键，按一下比平常的渐变还短，所以渐变也要短
const QUICK = { fadeTime: 0.05, fadeMs: 50 };
const isQuick = (rule) => rule.holdMs === 0 && rule.cooldownMs === 0;
const newAction = (type, quick = false) => {
  const a = actionDefaults(type);
  if (quick) for (const k of Object.keys(QUICK)) if (k in a) a[k] = QUICK[k];
  return a;
};
const actionDefaults = (type) => ({
  hotkey: { id: uid(), type, hotkeyID: '', hotkeyName: '', onExit: 'none' },
  expression: { id: uid(), type, file: '', fadeTime: 0.25 },
  item: { id: uid(), type, file: '', x: 0, y: 0, size: 0.32, fadeTime: 0.25 },
  param: { id: uid(), type, param: '', mode: 'set', value: 1, fadeMs: 150 },
}[type]);

function actionView(rule, a, i) {
  const words = {
    hotkey: () => [
      picker(a.hotkeyID, [{ items: catalog.hotkeys.map((k) => [k.id, k.name, hotkeyTypes()[k.type] ?? '']) }], {
        placeholder: t('选择热键'), label: t('热键'), missing: t`${a.hotkeyName}（当前模型没有）`,
        onpick: (v) => change(() => {
          a.hotkeyID = v;
          a.hotkeyName = catalog.hotkeys.find((k) => k.id === v)?.name ?? '';
        }),
      }),
      t('，条件结束时'),
      select(a.onExit, [['none', t('不处理')], ['again', t('再触发一次')]], (v) => change(() => { a.onExit = v; }), t('条件结束时'))],
    expression: () => [
      picker(a.file, [{ items: catalog.expressions.map((x) => [x.file, x.name || x.file]) }], {
        placeholder: t('选择表情'), label: t('表情'), missing: t`${a.file}（当前模型没有）`,
        onpick: (v) => change(() => { a.file = v; }),
      }),
      t('，用'), number(a.fadeTime, (v) => change(() => { a.fadeTime = v; }), t('渐变秒数'), { min: 0, max: 2 }), t('秒渐变，条件结束时关闭')],
    item: () => {
      const n = (k, label, props) => number(a[k], (v) => change(() => { a[k] = v; }), label, props);
      return [
        picker(a.file, [{ items: catalog.items.map((x) => [x.file, x.file]) }], {
          placeholder: t('选择道具'), label: t('道具'), missing: t`${a.file}（没有找到）`,
          onpick: (v) => change(() => { a.file = v; }),
        }),
        t('，横'), n('x', t('横向位置，-1 到 1'), { min: -1.5, max: 1.5, step: 0.1, title: t('0 是屏幕中间，-1 是最左，1 是最右') }),
        t('竖'), n('y', t('纵向位置，-1 到 1'), { min: -1.5, max: 1.5, step: 0.1, title: t('0 是屏幕中间，-1 是最下，1 是最上') }),
        t('大小'), n('size', t('大小，0 到 1'), { min: 0.01, max: 1, step: 0.05 }), t('，条件结束时收走')];
    },
    param: () => [
      picker(a.param, inputGroups(), {
        placeholder: t('选择参数'), label: t('写入的参数'), cls: 'param', missing: t`${a.param}（当前没有）`,
        extra: ['+new', t('新建自定义参数…')],
        onpick: (v, query) => {
          if (v === '+new') openParamDialog((name) => change(() => { a.param = name; }), query);
          else change(() => { a.param = v; });
        },
      }),
      select(a.mode, [['set', t('改成')], ['add', t('加上')]], (v) => change(() => { a.mode = v; }), t('写入方式')),
      number(a.value, (v) => change(() => { a.value = v; }), t('写入的值')),
      t('，用'), number(a.fadeMs, (v) => change(() => { a.fadeMs = v; }), t('渐变毫秒'), { min: 0 }), t('毫秒渐变')],
  }[a.type]();

  const ready = a.hotkeyID || a.file || a.param;
  const test = h('button', {
    class: 'text', disabled: !ready || state.conn !== 'ready',
    onclick: async () => {
      test.disabled = true;
      try { await call('POST', '/api/test', { action: a }); } catch (err) { toast(t`没有执行成功：${err.message}`); }
      test.disabled = false;
    },
  }, t('试一下'));

  return h('li', {},
    h('div', { class: 'say' },
      select(a.type, actionTypes(), (v) => change(() => { rule.actions[i] = newAction(v, isQuick(rule)); }), t('动作类型')), words),
    h('div', { class: 'tools' }, test,
      h('button', { class: 'text', onclick: () => change(() => rule.actions.splice(i, 1)) }, t('移除'))));
}

// ---------- 规则 ----------
const newCondition = (over = {}) => ({ source: 'input', param: '', op: 'gt', value: 0.5, value2: 1, margin: 0.05, rest: null, not: false, tied: false, ...over });
const newRule = (name, conditions, holdMs) => ({
  id: uid(), name, enabled: true, modelID: '', modelName: '', logic: 'all',
  times: 1, gapMs: 600, conditions, holdMs, minActiveMs: 0, cooldownMs: 300, keepAny: false, adapt: false, actions: [newAction('hotkey')],
});
const templates = () => [
  [t('左眼 wink'), t('左眼闭上，同时右眼睁着'), () => newRule(t('左眼 wink'), [
    newCondition({ param: 'EyeOpenLeft', op: 'lt', value: 0.3 }),
    newCondition({ param: 'EyeOpenRight', op: 'gt', value: 0.5 })], 200)],
  [t('惊讶'), t('两只眼睛睁大，同时张嘴'), () => newRule(t('惊讶'), [
    newCondition({ param: 'EyeOpenLeft', op: 'gt', value: 0.8 }),
    newCondition({ param: 'EyeOpenRight', op: 'gt', value: 0.8 }),
    newCondition({ param: 'MouthOpen', op: 'gt', value: 0.5 })], 200)],
  [t('待机'), t('镜头里没有人脸时，例如离开座位'), () => newRule(t('待机'), [
    newCondition({ source: 'state', param: 'FaceLost', margin: 0 })], LOST_HOLD_MS)],
  [t('鼠标移到右侧'), t('不用摄像头，适合先试试效果'), () => newRule(t('鼠标移到右侧'), [
    newCondition({ param: 'MousePositionX', op: 'gt', value: 0.6 })], 100)],
  [t('空白规则'), t('自己选参数'), () => newRule(t('新规则'), [newCondition()], 100)],
];

function stateOf(rule) {
  const s = live.rules[rule.id];
  if (!rule.enabled) return t('停用');
  if (problems[rule.id]?.length) return t('未完成');
  if (!s) return t('未连接');
  if (config.paused) return t('暂停');
  if (demo.phase === 'recording') return t('录制中');
  if (!state.model.loaded) return t('没有模型');
  if (rule.modelID && rule.modelID !== state.model.id) return t('模型不符');
  if (!s.runnable) return t('人脸丢失');
  if (s.steps > 1 && s.phase !== 'active' && s.step > 0) return (rule.logic === 'sequence' ? t`第 ${s.step}/${s.steps} 步` : t`第 ${s.step}/${s.steps} 次`);
  return { idle: t('等待'), arming: t('确认中'), active: t('生效'), cooldown: t('冷却') }[s.phase];
}
const isLive = (rule) => live.rules[rule.id]?.phase === 'active';

/** 一行设置：左边是名字，右边和上面的曲线对齐 */
const option = (name, ...controls) => h('div', { class: 'opt' }, h('span', {}, name), h('div', {}, controls));

function ruleView(rule) {
  const i = config.rules.indexOf(rule);
  const conditions = rule.conditions.map((c, k) => conditionView(rule, c, k));
  const name = h('input', {
    value: rule.name, placeholder: t('规则名称'), maxLength: 60, label: t('规则名称'),
    onchange: () => { rule.name = name.value; renderList(); save(); },
  });
  const ms = (k, label) => number(rule[k], (v) => change(() => { rule[k] = v; }), label, { min: 0 });
  const adapt = h('input', { type: 'checkbox', checked: rule.adapt, onchange: () => change(() => {
    rule.adapt = adapt.checked;
    if (rule.adapt) for (const c of rule.conditions) c.rest ??= null;
  }) });
  const keepAny = h('input', { type: 'checkbox', checked: rule.keepAny, onchange: () => change(() => { rule.keepAny = keepAny.checked; }) });
  const problem = h('p', { class: 'problems' });
  const verdict = h('strong');
  const outcome = h('canvas');
  const result = h('div', { class: 'track result' }, verdict, outcome);
  tracks.push((now) => drawResult(outcome, rule, now));
  const pastLabel = h('span', { class: 'note' });
  const pastCanvas = h('canvas');
  const pastCount = h('span', { class: 'now' });
  const past = h('div', { class: 'track result past', title: t('把这条规则放在刚才的录像上重放一遍，改了阈值立刻就能看到会不会误触') }, pastLabel, pastCanvas, pastCount);
  tracks.push(() => {
    const r = replays.get(rule.id);
    plotSpans(pastCanvas, r?.length ? r.spans.map(([a, b]) => [1 - a / r.length, 1 - b / r.length, 'active']) : []);
  });
  const models = keep([
    ['', t('所有模型')], ...(state.model.loaded ? [[state.model.id, state.model.name]] : []),
  ], rule.modelID, rule.modelName);

  refresh = () => {
    const s = live.rules[rule.id];
    conditions.forEach((c, k) => c.update(s?.values[k], s?.met[k]));
    verdict.textContent = stateOf(rule);
    result.classList.toggle('hit', isLive(rule));
    const issues = problems[rule.id] ?? [];
    problem.textContent = issues.map(tr).join(t('；'));
    problem.hidden = !issues.length;
    const r = replays.get(rule.id);
    past.hidden = !r?.length;
    if (r?.length) {
      pastLabel.textContent = t`刚才 ${spanText(r.length)}里会触发`;
      pastCount.textContent = t`${r.spans.length} 次`;
    }
  };
  askReplay(rule);

  // 混着用时，选项里多出两种括法；选回其余几种就是去掉括号
  const mixed = isGrouped(rule);
  const logics = [...(mixed ? [['groups-all', t('以下每一组都满足')], ['groups-any', t('以下满足任意一组')]] : []),
    ['all', t('以下条件全部满足')], ['any', t('以下条件满足任意一个')], ['sequence', t('以下条件依次满足')]];
  const pickLogic = (v) => change(() => {
    if (v.startsWith('groups-')) { moveGroup(rule); return; }
    rule.logic = v;
    for (const c of rule.conditions) c.tied = false;
  });

  const view = h('div', { class: 'rule' },
    h('div', { class: 'title' }, name),
    h('section', {}, h('div', { class: 'lead' }, t('当'),
      rule.conditions.length > 1
        ? select(mixed ? `groups-${rule.logic}` : rule.logic, logics, pickLogic, t('条件关系'))
        : h('span', {}, t('以下条件满足')),
      h('div', { class: 'row' },
        h('button', { onclick: () => startRecorder({ name: rule.name, ruleId: rule.id }) }, t('示范录制')),
        rule.conditions.length < 3 && h('button', { onclick: () => change(() => rule.conditions.push(newCondition())) }, t('添加条件')))),
    grouped(rule, conditions.map((c) => c.el)),
    result,
    h('div', { class: 'axis' }, h('span', {}, t`${SPAN_MS / 1000} 秒前`), h('span', {}, t('现在'))),
    h('div', { class: 'opts' },
      option(t('触发'), h('div', { class: 'say' }, rule.logic === 'sequence'
        ? [t('每个条件持续'), ms('holdMs', t('持续毫秒')), t('毫秒才算，前后两步间隔不超过'), ms('gapMs', t('间隔毫秒')), t('毫秒')]
        : [t('持续'), ms('holdMs', t('持续毫秒')), t('毫秒才算，做满'), number(rule.times, (v) => change(() => { rule.times = v; }), t('次数'), { min: 1, max: 5, step: 1 }), t('次触发'),
          rule.times > 1 && [t('，两次间隔不超过'), ms('gapMs', t('间隔毫秒')), t('毫秒')]].flat())),
      option(t('保持'), h('div', { class: 'say' }, t('至少'), ms('minActiveMs', t('至少保持毫秒')), t('毫秒')),
        canKeepAny(rule) && h('label', { class: 'tick', title: t('触发的要求不变。触发以后，要等所有条件都不满足才结束') }, keepAny, t('还有任意一个条件满足就不结束'))),
      option(t('冷却'), h('div', { class: 'say' }, t('结束后'), ms('cooldownMs', t('冷却毫秒')), t('毫秒内不再触发'))),
      option(t('自动适应'), h('label', { class: 'tick', title: t('看最近两分钟平时的样子，灯光或坐姿变了，阈值就慢慢跟着挪一点，最多挪一半。动作本身要保持几分钟的规则别开') }, adapt, t('灯光和坐姿变了，阈值跟着挪'))),
      past)),
    h('section', {}, h('div', { class: 'lead' }, t('就'),
      rule.actions.length < 8 && h('div', { class: 'row' }, h('button', { onclick: () => change(() => rule.actions.push(newAction('hotkey'))) }, t('添加动作')))),
    h('ul', { class: 'acts' }, rule.actions.map((a, k) => actionView(rule, a, k))),
    problem),
    h('div', { class: 'foot' },
      h('div', { class: 'say' }, t('用于'), select(rule.modelID, models, (v) => change(() => {
        if (v !== rule.modelID) rule.modelName = v ? state.model.name : '';
        rule.modelID = v;
      }), t('适用模型'))),
      h('button', { class: 'text', disabled: i === 0, title: t('同一参数被多条规则改写时，靠上的优先'), onclick: () => change(() => {
        config.rules.splice(i - 1, 0, ...config.rules.splice(i, 1));
      }) }, t('上移')),
      h('button', { class: 'text', onclick: () => {
        const copy = structuredClone(rule);
        Object.assign(copy, { id: uid(), name: t`${rule.name} 副本` });
        copy.actions.forEach((a) => { a.id = uid(); });
        config.rules.splice(i + 1, 0, copy);
        open(copy.id);
        save();
      } }, t('复制')),
      h('button', { class: 'text', onclick: () => {
        config.rules.splice(i, 1);
        open((config.rules[i] ?? config.rules[i - 1])?.id ?? null);
        save();
        toast(t`已删除“${rule.name || t('未命名规则')}”`, () => { config.rules.splice(i, 0, rule); open(rule.id); save(); });
      } }, t('删除'))));
  view.style.setProperty('--count', Math.max(1, rule.conditions.length));
  return view;
}

function startRecorder(target) {
  closeRecorder();
  recorder = createRecorder(target, {
    render, toast,
    close: () => open(target.ruleId),
    track: (draw) => tracks.push(draw),
    status: () => ({ ready: state.conn === 'ready' && state.model.loaded, face: live.face }),
    apply({ name, ruleId }, { conditions, holdMs, button }) {
      let rule = config.rules.find((r) => r.id === ruleId);
      if (!rule) { rule = newRule(name, [], holdMs); config.rules.push(rule); }
      Object.assign(rule, { conditions: conditions.map((c) => newCondition(c)), holdMs, logic: 'all', times: 1, keepAny: false, adapt: !button, name: name || rule.name || t('新动作') });
      if (button) {
        rule.cooldownMs = 0;
        for (const a of rule.actions) { // 自己调过的渐变不动
          const usual = actionDefaults(a.type);
          for (const k of Object.keys(QUICK)) if (k in a && a[k] === usual[k]) a[k] = QUICK[k];
        }
      }
      open(rule.id);
      save();
    },
  });
  render();
}

function startView() {
  refresh = () => {};
  return h('div', { class: 'start' },
    h('h2', {}, config.rules.length ? t('新规则') : t('做第一条规则')),
    h('p', {}, t('参数到了你设的范围，就触发热键、打开表情，或者改写另一个参数。最省事的是做给它看，它自己找参数和阈值。')),
    h('ul', {}, h('li', { class: 'lead-item' }, h('button', { onclick: () => startRecorder({ name: '', ruleId: null }) },
      h('b', {}, t('示范录制')), h('span', {}, t('对着镜头把动作做三遍，大约 19 秒')))), templates().map(([title, hint, make]) => h('li', {}, h('button', {
      onclick: () => { const rule = make(); config.rules.push(rule); open(rule.id); save(); },
    }, h('b', {}, title), h('span', {}, hint))))));
}

// ---------- 引导 ----------
const connected = () => !serverGone && state.conn === 'ready' && state.model.loaded;
let guideKey = '';
function renderGuide() {
  const rule = recorder ? undefined : config.rules.find((r) => r.id === openId);
  $('guide').hidden = config.guided || viewer !== null || recorder?.stage === 'running';
  if (config.guided) { guideKey = ''; return; }
  const issues = problems[rule?.id] ?? [];
  if (rule && isLive(rule) && !issues.length) firedId = rule.id;
  const step = guideStep({ ready: connected(), rule, issues, fired: firedId === rule?.id });
  const noHotkeys = !catalog.hotkeys.length;
  const text = guideText(step, {
    gone: serverGone, recording: recorder?.stage, rule, issues, noHotkeys, paused: config.paused,
    noFace: rule && live.face === false && live.rules[rule.id]?.runnable === false,
  });
  const key = `${step}|${text}`;
  if (key === guideKey) return; // 没变就不重建，免得丢焦点、读屏软件反复播报
  guideKey = key;
  $('guide').replaceChildren(...guideBar(step, text, {
    finish: () => { config.guided = true; render(); save(); },
    reload: step === 2 && noHotkeys && (() => $('reload').click()),
  }));
}
$('show-guide').onclick = () => {
  $('settings').close();
  config.guided = false;
  firedId = null;
  open(null);
  save();
};

// ---------- 渲染 ----------
function renderList() {
  rows.clear();
  $('list').replaceChildren(...config.rules.map((rule) => {
    const label = h('span', { class: 'state' });
    const on = h('input', { type: 'checkbox', checked: rule.enabled, label: t`启用 ${rule.name}`, title: t('启用'), onchange: () => change(() => { rule.enabled = on.checked; }) });
    const li = h('li', { class: rule.id === openId ? 'open' : '' }, on,
      h('button', { onclick: () => open(rule.id) }, h('span', { class: 'name' }, rule.name || t('未命名规则')), label));
    rows.set(rule.id, () => {
      const text = stateOf(rule);
      if (label.textContent !== text) label.textContent = text;
      li.classList.toggle('live', isLive(rule));
    });
    return li;
  }));
}

function render() {
  if (!config) return;
  // 重建后把键盘焦点放回同一个位置
  const all = () => [...document.querySelectorAll('#list :is(input, button), #main :is(input, select, button)')];
  const focused = all().indexOf(document.activeElement);
  tracks = [];
  const rule = config.rules.find((r) => r.id === openId);
  if (recorder || viewer) refresh = () => {};
  const connecting = !config.guided && !connected() && !rule;
  $('main').replaceChildren(viewer ? viewer.view() : recorder ? recorder.view() : rule ? ruleView(rule) : connecting ? connectView({
    conn: state.conn, port: config.port,
    reconnect: () => $('reconnect').click(), settings: () => $('settings').showModal(),
  }) : startView());
  if (connecting) refresh = () => {};
  $('main').style.setProperty('--count', (viewer ?? recorder)?.count() ?? 1);
  renderList();
  if (focused >= 0) all()[focused]?.focus({ preventScroll: true });
  $('port').value = config.port;
  $('hz').value = config.pollHz;
  $('face').checked = config.pauseWhenFaceLost;
  $('check-updates').checked = config.checkUpdates;
  renderStatus();
}

function connText() {
  if (serverGone) return Date.now() < reopenBy ? t('正在换成新版本，几秒后自动回来') : t('插件没有在运行，请重新打开 VTS-Fidget');
  if (state.conn !== 'ready') {
    return {
      offline: t('没有连上 VTube Studio。确认它已启动，并在设置里打开了插件 API'),
      connecting: t('正在连接 VTube Studio…'),
      approval: t('请到 VTube Studio 的弹窗里点“允许”'),
      denied: t('授权被拒绝。到设置里点“重新连接”再试一次'),
    }[state.conn];
  }
  return state.model.loaded ? t`已连接，模型 ${state.model.name}` : t('已连接，还没有加载模型');
}

function renderStatus() {
  if (!config) return;
  const text = connText();
  if ($('conn').textContent !== text) $('conn').textContent = text; // 没变就不动，免得读屏软件反复播报
  $('conn').classList.toggle('bad', serverGone || state.conn !== 'ready');
  $('pause').textContent = config.paused ? t('继续运行') : t('全部暂停');
  $('pause').classList.toggle('go', config.paused);
  for (const update of rows.values()) update();
  refresh();
  renderGuide();
}

function logLine({ at, level, text }) {
  return h('li', { class: level }, h('time', {}, new Date(at).toLocaleTimeString('zh-CN', { hour12: false })), h('span', {}, tr(text)));
}
const renderLogs = () => $('log').replaceChildren(...logs.map(logLine).reverse());

// ---------- 新建参数 ----------
let onParamCreated = null;
function openParamDialog(done, name = '') {
  onParamCreated = done;
  $('np-name').value = /^[A-Za-z0-9]{1,32}$/.test(name) ? name : '';
  $('np-error').textContent = '';
  $('param-dialog').showModal();
  $('np-name').focus();
}
$('np-ok').addEventListener('click', async (e) => {
  e.preventDefault();
  const name = $('np-name').value.trim();
  try {
    await call('POST', '/api/parameter', {
      name, min: $('np-min').valueAsNumber, max: $('np-max').valueAsNumber, defaultValue: $('np-def').valueAsNumber,
    });
    $('param-dialog').close();
    $('np-name').value = '';
    onParamCreated?.(name);
  } catch (err) {
    $('np-error').textContent = err.message;
  }
});

// ---------- 左栏与设置 ----------
/** 按配置里的语言重画不归 render 管的部分 */
function showLang() {
  setLang(config.lang);
  localStorage.setItem('lang', config.lang);
  guideKey = '';
  renderLogs();
  if (update) renderUpdate();
}
$('add').onclick = () => open(null);
$('pause').onclick = () => change(() => { config.paused = !config.paused; });
$('lang').onclick = () => { config.lang = getLang() === 'en' ? 'zh' : 'en'; showLang(); render(); save(); };
$('open-settings').onclick = () => $('settings').showModal();
$('reconnect').onclick = () => call('POST', '/api/reconnect').catch((err) => toast(err.message));
$('quit').onclick = () => call('POST', '/api/quit').then(() => $('settings').close(), (err) => toast(err.message));
$('check-updates').onchange = () => change(() => { config.checkUpdates = $('check-updates').checked; });
$('face').onchange = () => change(() => { config.pauseWhenFaceLost = $('face').checked; });
for (const [id, key] of [['port', 'port'], ['hz', 'pollHz']]) {
  $(id).onchange = () => change(() => { if ($(id).value) config[key] = $(id).valueAsNumber; });
}

// ---------- 更新 ----------
$('check-now').onclick = async () => {
  await call('POST', '/api/update/check').catch((err) => toast(err.message));
};
function renderUpdate() {
  const { version, phase, latest, page, progress, canInstall } = update;
  const error = tr(update.error);
  const busyText = { downloading: t`正在下载 ${latest}，${progress}%`, installing: t`正在安装 ${latest}，马上回来` }[phase];
  $('version').hidden = false;
  $('check-now').disabled = phase !== 'idle';
  $('version-text').textContent = t`当前版本 ${version}。${busyText
    ?? (phase === 'checking' ? t('正在检查…') : error ? `${error}。` : latest ? t`有新版本 ${latest}。` : checked ? t('已经是最新。') : '')}`;

  $('update').hidden = !latest;
  if (!latest) return;
  const link = h('a', { href: page, target: '_blank', rel: 'noreferrer' }, canInstall ? t('看看改了什么') : t('去下载'));
  $('update').replaceChildren(...(busyText ? [h('p', {}, busyText)] : [
    h('p', {}, t`有新版本 ${latest}`),
    h('div', { class: 'row' },
      canInstall && h('button', {
        class: 'go', title: t('更新时规则会停大约十秒'),
        onclick: () => call('POST', '/api/update/apply').catch((err) => toast(err.message)),
      }, error ? t('再试一次') : t('更新')),
      link),
    error && h('p', { class: 'note' }, error),
  ].filter(Boolean)));
}

// ---------- 导入导出 ----------
function download(blob, name) {
  const a = h('a', { href: URL.createObjectURL(blob), download: name });
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}
// ---------- 导入导出 ----------
let exporting = []; // 导出窗口里可选的规则
const chosenRules = () => ($('export-which').value === 'all' ? exporting : [exporting[$('export-which').value]]);
async function fillExport() {
  const rules = chosenRules();
  const text = await toText(rules);
  if (rules.length === chosenRules().length && rules[0] === chosenRules()[0]) $('export-text').value = text; // 等的时候可能又换了
}
function exportRules(rules) {
  if (!rules.length) { toast(t('还没有规则可以导出')); return; }
  exporting = structuredClone(rules);
  $('export-which').replaceChildren(new Option(t`全部 ${rules.length} 条`, 'all'), ...rules.map((r, i) => new Option(r.name || t('未命名规则'), i)));
  $('export-text').value = '';
  $('settings').close();
  $('export-dialog').showModal();
  fillExport().catch((err) => toast(t`没有导出：${err.message}`));
}
$('export').onclick = () => exportRules(config.rules);
$('export-which').onchange = () => fillExport().catch((err) => toast(t`没有导出：${err.message}`));
$('export-text').onfocus = () => $('export-text').select();
$('export-copy').onclick = async () => {
  try {
    await navigator.clipboard.writeText($('export-text').value);
  } catch { // 浏览器不给用剪贴板时，选中让用户自己复制
    $('export-text').focus();
    toast(t('浏览器没有让自动复制，已经选中整段，按 Ctrl+C 复制'));
    return;
  }
  $('export-dialog').close();
  toast(t('复制好了，发给对方粘贴就行'));
};
$('export-file').onclick = () => {
  const text = JSON.stringify({ app: 'VTS-Fidget', version: 1, rules: chosenRules() }, null, 2);
  download(new Blob([text], { type: 'application/json' }), 'vts-fidget-rules.json');
  $('export-dialog').close();
};
$('export-log').onclick = async () => {
  try {
    const res = await fetch('/api/log');
    if (!res.ok) throw new Error(tr((await res.json()).error));
    download(await res.blob(), `VTS-Fidget-log-${new Date().toLocaleString('sv').replace(/\D/g, '').slice(0, 12)}.txt`);
  } catch (err) { toast(t`没有导出：${err.message}`); }
};
$('open-log').onclick = () => $('log-file').click();
$('log-file').onchange = async () => {
  const [file] = $('log-file').files;
  $('log-file').value = '';
  if (!file) return;
  try {
    const log = parseLog(await file.text());
    closeRecorder();
    viewer = createReplay(log, { render, toast, track: (draw) => tracks.push(draw), save: exportRules, close: () => open(openId) });
    $('settings').close();
    render();
  } catch (err) { toast(t`没有打开：${err.message}`); }
};
$('import').onclick = () => {
  $('import-text').value = '';
  $('import-error').textContent = '';
  $('settings').close();
  $('import-dialog').showModal();
  $('import-text').focus();
};
$('import-pick').onclick = () => $('import-file').click();
$('import-ok').onclick = () => importRules($('import-text').value);
$('import-file').onchange = async () => {
  const [file] = $('import-file').files;
  $('import-file').value = '';
  if (file) importRules(await file.text());
};
async function importRules(text) {
  try {
    if (!text.trim()) throw new Error(t('先把字符串粘贴进来，或者选择文件'));
    let lost = 0;
    const rules = (await fromText(text)).map((r) => {
      const rule = { ...r, id: uid(), actions: (r.actions ?? []).map((a) => ({ ...a, id: uid() })) };
      for (const a of rule.actions) lost += rematch(a);
      if (rule.modelID && rule.modelID !== state.model.id) Object.assign(rule, { modelID: '', modelName: '' });
      return rule;
    });
    config.rules.push(...rules);
    $('import-dialog').close();
    open(rules[0].id);
    save();
    toast(t`导入了 ${rules.length} 条规则${lost ? t`，其中 ${lost} 个热键或表情在当前模型里没有同名的，要重新选` : ''}`);
  } catch (err) { $('import-error').textContent = t`没有导入：${err.message}`; }
}
/** 热键编号每个模型都不同，换到当前模型时按名字对应。返回 1 表示没对上。 */
function rematch(a) {
  if (!state.model.loaded) return 0;
  if (a.type === 'hotkey' && a.hotkeyID && !catalog.hotkeys.some((k) => k.id === a.hotkeyID)) {
    const same = catalog.hotkeys.find((k) => k.name === a.hotkeyName);
    if (!same) return 1;
    a.hotkeyID = same.id;
  }
  return a.type === 'expression' && a.file && !catalog.expressions.some((x) => x.file === a.file) ? 1 : 0;
}
$('reload').onclick = () => call('POST', '/api/refresh').then(() => toast(t('已重新读取热键、表情和道具')), (err) => toast(err.message));

// ---------- 实时数据 ----------
/** 正开着下拉框、在输入或在拖阈值时先不重建，等操作完再说 */
let renderLater = false;
let pointerDown = false;
const busy = () => pointerDown || pickerIsOpen() || viewer !== null
  || recorder?.stage === 'running' || recorder?.stage === 'result'
  || ($('main').contains(document.activeElement) && document.activeElement.matches('input, select'));
function renderWhenIdle() {
  if (busy()) renderLater = true;
  else { renderLater = false; render(); }
}
const settle = () => setTimeout(() => { if (renderLater) renderWhenIdle(); });
$('main').addEventListener('focusout', settle);
whenPickerCloses(settle);
addEventListener('pointerdown', () => { pointerDown = true; }, true);
for (const type of ['pointerup', 'pointercancel']) addEventListener(type, () => { pointerDown = false; settle(); }, true);

setLang(localStorage.getItem('lang') ?? (navigator.language.startsWith('zh') ? 'zh' : 'en')); // 等配置到了再以配置为准
const stream = new EventSource('/api/stream');
const on = (name, fn) => stream.addEventListener(name, (e) => fn(JSON.parse(e.data)));
on('catalog', (d) => { catalog = d; renderWhenIdle(); });
on('state', (d) => { state = d; serverGone = false; renderWhenIdle(); renderStatus(); });
on('demo', (d) => { demo = d; recorder?.update(d); renderStatus(); });
on('update', (d) => {
  if (update && update.version !== d.version) { location.reload(); return; } // 换过版本，页面也要用新的
  if (update?.phase === 'checking' && d.phase === 'idle' && !d.error) checked = true;
  if (d.phase === 'installing') reopenBy = Date.now() + 90_000;
  update = d;
  renderUpdate();
});
on('live', (d) => { live = d; record(); renderStatus(); });
on('config', (d) => {
  if (d.clientId === clientId) return;
  const firstLoad = !config;
  config = d.config;
  problems = d.problems;
  if (config.lang !== getLang()) showLang();
  if (firstLoad && !config.rules.some((r) => r.id === openId)) openId = config.rules[0]?.id ?? null;
  render();
});
// 自动适应刚知道了平时的水平；只补还空着的，不重画
on('rest', (d) => {
  for (const rule of config?.rules ?? []) rule.conditions.forEach((c, i) => { c.rest ??= d[rule.id]?.[i] ?? null; });
});
on('logs', (d) => { logs.splice(0, Infinity, ...d); renderLogs(); });
on('log', (d) => {
  logs.push(d);
  $('log').prepend(logLine(d));
  while (logs.length > 200) { logs.shift(); $('log').lastChild.remove(); }
});
stream.onerror = () => {
  serverGone = true;
  live = { face: null, rules: {} };
  renderStatus();
};
readColors();
requestAnimationFrame(frame);
