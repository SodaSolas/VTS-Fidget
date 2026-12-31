import { call, h } from './dom.js';
import { picker, pickerIsOpen, whenPickerCloses } from './picker.js';
import { dragThreshold, isRange, plotSpans, plotValue, readColors } from './plot.js';
import { createRecorder } from './record.js';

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
let openId = localStorage.getItem('open');  // 正在编辑的规则；null 为开始页
let refresh = () => {};                     // 更新右侧实时内容
let tracks = [];                            // 当前页面上的曲线
const rows = new Map();                     // ruleId → 更新左栏那一行
const history = new Map();                  // ruleId → {key, samples: [{t, values, phase}]}

let toastTimer;
function toast(text, undo) {
  $('toast').replaceChildren(text, ...(undo ? [h('button', { onclick: () => { $('toast').hidden = true; undo(); } }, '撤销')] : []));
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
    toast(`没有保存成功：${err.message}`);
  }
}
const change = (fn) => { fn(); render(); save(); };

function closeRecorder() {
  recorder?.dispose();
  recorder = null;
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
    else if (o.items.length) el.append(Object.assign(h('optgroup', {}, o.items.map(([v, t]) => new Option(t, v))), { label: o.group }));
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
  return [{ group: '面捕与输入参数', items: items(false) }, { group: '自定义参数', items: items(true) }];
}

function rangeOf(c) {
  const p = catalog[c.source].find((x) => x.name === c.param);
  const pts = [p?.min ?? 0, p?.max ?? 1, c.value, ...(isRange(c) ? [c.value2] : [])];
  const lo = Math.min(...pts);
  const hi = Math.max(...pts);
  return hi > lo ? [lo, hi] : [lo, lo + 1];
}

// ---------- 曲线 ----------
matchMedia('(prefers-color-scheme: dark)').addEventListener('change', readColors);

const xAt = (t, now) => 1 - (now - t) / SPAN_MS;

function drawCondition(canvas, rule, c, i, now) {
  const samples = history.get(rule.id)?.samples ?? [];
  plotValue(canvas, c, rangeOf(c), samples.map((s) => [xAt(s.t, now), s.values[i]]));
}

function drawResult(canvas, rule, now) {
  const samples = history.get(rule.id)?.samples ?? [];
  const spans = [];
  // 同一阶段的连续采样合成一整块再画，逐个画会在接缝处留下竖纹
  for (let k = 0; k < samples.length;) {
    const { t, phase } = samples[k];
    while (k < samples.length && samples[k].phase === phase) k += 1;
    if (phase === 'active' || phase === 'arming') spans.push([xAt(t, now), k < samples.length ? xAt(samples[k].t, now) : 1, phase]);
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
  const rule = !recorder && config?.rules.find((r) => r.id === openId);
  if (rule && !pointerDown) askReplay(rule, 0);
}, 4000);

function spanText(ms) {
  const sec = Math.round(ms / 1000);
  return sec < 60 ? `${sec} 秒` : sec % 60 && sec < 300 ? `${Math.floor(sec / 60)} 分 ${sec % 60} 秒` : `${Math.round(sec / 60)} 分钟`;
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
  const t = performance.now();
  lastSample = t;
  for (const rule of config?.rules ?? []) {
    const s = live.rules[rule.id];
    if (!s) continue;
    const key = rule.conditions.map((c) => `${c.source}:${c.param}`).join();
    let rec = history.get(rule.id);
    if (!rec || rec.key !== key) history.set(rule.id, (rec = { key, samples: [] }));
    rec.samples.push({ t, values: s.values, phase: s.phase });
    while (rec.samples.length && t - rec.samples[0].t > SPAN_MS + 500) rec.samples.shift();
  }
}

// ---------- 条件 ----------
function conditionView(rule, c, i) {
  const key = c.param && `${c.source}:${c.param}`;
  const params = [
    ...inputGroups('input:'),
    { group: 'Live2D 参数（模型输出）', items: byName(catalog.live2d).map((n) => [`live2d:${n}`, n]) },
  ];
  const first = number(c.value, (v) => change(() => { c.value = v; }), '阈值');
  const second = isRange(c) && number(c.value2, (v) => change(() => { c.value2 = v; }), '第二个阈值');
  const reading = h('span', { class: 'now' });
  const canvas = h('canvas');

  // 过程中只改数字、画面和回放次数，松手才保存
  const [, hi] = rangeOf(c);
  dragThreshold(canvas, c, rangeOf(c), {
    onmove: (which, v) => { (which === 'value' ? first : second).value = v; askReplay(rule); },
    ondone: () => change(() => {}),
  });

  const el = h('div', { class: 'track' },
    h('div', { class: 'say' },
      picker(key, params, {
        placeholder: '选择参数', label: `条件 ${i + 1} 的参数`, cls: 'param', missing: `${c.param}（当前没有）`,
        onpick: (v) => change(() => {
          const at = v.indexOf(':');
          c.source = v.slice(0, at);
          c.param = v.slice(at + 1);
        }),
      }),
      select(c.op, [['gt', '大于'], ['lt', '小于'], ['between', '介于'], ['outside', '超出']], (v) => change(() => {
        c.op = v;
        if (isRange(c) && c.value2 <= c.value) c.value2 = hi;
      }), '比较方式'),
      first, second && '到', second,
      h('div', { class: 'minor' },
        h('label', { title: '满足之后，要往回超过这个量才算不满足，防止在阈值附近抖动' }, '回差 ',
          number(c.margin, (v) => change(() => { c.margin = v; }), '回差', { min: 0 })),
        h('button', { class: 'text', onclick: () => change(() => rule.conditions.splice(i, 1)) }, '移除'))),
    canvas, reading);

  tracks.push((now) => drawCondition(canvas, rule, c, i, now));
  return {
    el,
    update(value, met) {
      const ok = typeof value === 'number';
      reading.textContent = ok ? value.toFixed(Math.abs(value) >= 100 ? 0 : 2) : c.param ? '没有数据' : '';
      reading.classList.toggle('none', !ok);
      el.classList.toggle('hit', met === true);
    },
  };
}

// ---------- 动作 ----------
const ACTION_TYPES = [['hotkey', '触发热键'], ['expression', '打开表情'], ['item', '放出道具'], ['param', '写入参数']];
const HOTKEY_TYPES = {
  TriggerAnimation: '动画', ChangeIdleAnimation: '待机动画', ToggleExpression: '表情', RemoveAllExpressions: '清除表情',
  ToggleItemScene: '道具场景', RemoveAllItems: '清空道具', ExecuteItemAction: '道具动作', DownloadRandomWorkshopItem: '随机道具',
  ChangeVTSModel: '换模型', MoveModel: '移动模型', ChangeBackground: '换背景', TakeScreenshot: '截图',
  ScreenColorOverlay: '屏幕染色', ArtMeshColorPreset: '颜色预设', LoadEffectPreset: '特效', ToggleModelSound: '音效开关',
};
const newAction = (type) => ({
  hotkey: { id: uid(), type, hotkeyID: '', hotkeyName: '', onExit: 'none' },
  expression: { id: uid(), type, file: '', fadeTime: 0.25 },
  item: { id: uid(), type, file: '', x: 0, y: 0, size: 0.32, fadeTime: 0.25 },
  param: { id: uid(), type, param: '', mode: 'set', value: 1, fadeMs: 150 },
}[type]);

function actionView(rule, a, i) {
  const words = {
    hotkey: () => [
      picker(a.hotkeyID, [{ items: catalog.hotkeys.map((k) => [k.id, k.name, HOTKEY_TYPES[k.type] ?? '']) }], {
        placeholder: '选择热键', label: '热键', missing: `${a.hotkeyName}（当前模型没有）`,
        onpick: (v) => change(() => {
          a.hotkeyID = v;
          a.hotkeyName = catalog.hotkeys.find((k) => k.id === v)?.name ?? '';
        }),
      }),
      '，条件结束时',
      select(a.onExit, [['none', '不处理'], ['again', '再触发一次']], (v) => change(() => { a.onExit = v; }), '条件结束时')],
    expression: () => [
      picker(a.file, [{ items: catalog.expressions.map((x) => [x.file, x.name || x.file]) }], {
        placeholder: '选择表情', label: '表情', missing: `${a.file}（当前模型没有）`,
        onpick: (v) => change(() => { a.file = v; }),
      }),
      '，用', number(a.fadeTime, (v) => change(() => { a.fadeTime = v; }), '渐变秒数', { min: 0, max: 2 }), '秒渐变，条件结束时关闭'],
    item: () => {
      const n = (k, label, props) => number(a[k], (v) => change(() => { a[k] = v; }), label, props);
      return [
        picker(a.file, [{ items: catalog.items.map((x) => [x.file, x.file]) }], {
          placeholder: '选择道具', label: '道具', missing: `${a.file}（没有找到）`,
          onpick: (v) => change(() => { a.file = v; }),
        }),
        '，横', n('x', '横向位置，-1 到 1', { min: -1.5, max: 1.5, step: 0.1, title: '0 是屏幕中间，-1 是最左，1 是最右' }),
        '竖', n('y', '纵向位置，-1 到 1', { min: -1.5, max: 1.5, step: 0.1, title: '0 是屏幕中间，-1 是最下，1 是最上' }),
        '大小', n('size', '大小，0 到 1', { min: 0.01, max: 1, step: 0.05 }), '，条件结束时收走'];
    },
    param: () => [
      picker(a.param, inputGroups(), {
        placeholder: '选择参数', label: '写入的参数', cls: 'param', missing: `${a.param}（当前没有）`,
        extra: ['+new', '新建自定义参数…'],
        onpick: (v, query) => {
          if (v === '+new') openParamDialog((name) => change(() => { a.param = name; }), query);
          else change(() => { a.param = v; });
        },
      }),
      select(a.mode, [['set', '改成'], ['add', '加上']], (v) => change(() => { a.mode = v; }), '写入方式'),
      number(a.value, (v) => change(() => { a.value = v; }), '写入的值'),
      '，用', number(a.fadeMs, (v) => change(() => { a.fadeMs = v; }), '渐变毫秒', { min: 0 }), '毫秒渐变'],
  }[a.type]();

  const ready = a.hotkeyID || a.file || a.param;
  const test = h('button', {
    class: 'text', disabled: !ready || state.conn !== 'ready',
    onclick: async () => {
      test.disabled = true;
      try { await call('POST', '/api/test', { action: a }); } catch (err) { toast(`没有执行成功：${err.message}`); }
      test.disabled = false;
    },
  }, '试一下');

  return h('li', {},
    h('div', { class: 'say' },
      select(a.type, ACTION_TYPES, (v) => change(() => { rule.actions[i] = newAction(v); }), '动作类型'), words),
    h('div', { class: 'tools' }, test,
      h('button', { class: 'text', onclick: () => change(() => rule.actions.splice(i, 1)) }, '移除')));
}

// ---------- 规则 ----------
const newCondition = (over = {}) => ({ source: 'input', param: '', op: 'gt', value: 0.5, value2: 1, margin: 0.05, ...over });
const newRule = (name, conditions, holdMs) => ({
  id: uid(), name, enabled: true, modelID: '', modelName: '', logic: 'all',
  times: 1, gapMs: 600, conditions, holdMs, minActiveMs: 0, cooldownMs: 300, actions: [newAction('hotkey')],
});
const TEMPLATES = [
  ['左眼 wink', '左眼闭上，同时右眼睁着', () => newRule('左眼 wink', [
    newCondition({ param: 'EyeOpenLeft', op: 'lt', value: 0.3 }),
    newCondition({ param: 'EyeOpenRight', op: 'gt', value: 0.5 })], 200)],
  ['惊讶', '两只眼睛睁大，同时张嘴', () => newRule('惊讶', [
    newCondition({ param: 'EyeOpenLeft', op: 'gt', value: 0.8 }),
    newCondition({ param: 'EyeOpenRight', op: 'gt', value: 0.8 }),
    newCondition({ param: 'MouthOpen', op: 'gt', value: 0.5 })], 200)],
  ['鼠标移到右侧', '不用摄像头，适合先试试效果', () => newRule('鼠标移到右侧', [
    newCondition({ param: 'MousePositionX', op: 'gt', value: 0.6 })], 100)],
  ['空白规则', '自己选参数', () => newRule('新规则', [newCondition()], 100)],
];

function stateOf(rule) {
  const s = live.rules[rule.id];
  if (!rule.enabled) return '停用';
  if (problems[rule.id]?.length) return '未完成';
  if (!s) return '未连接';
  if (config.paused) return '暂停';
  if (demo.phase === 'recording') return '录制中';
  if (!state.model.loaded) return '没有模型';
  if (rule.modelID && rule.modelID !== state.model.id) return '模型不符';
  if (!s.runnable) return '人脸丢失';
  if (s.steps > 1 && s.phase !== 'active' && s.step > 0) return `第 ${s.step}/${s.steps} ${rule.logic === 'sequence' ? '步' : '次'}`;
  return { idle: '等待', arming: '确认中', active: '生效', cooldown: '冷却' }[s.phase];
}
const isLive = (rule) => live.rules[rule.id]?.phase === 'active';

function ruleView(rule) {
  const i = config.rules.indexOf(rule);
  const conditions = rule.conditions.map((c, k) => conditionView(rule, c, k));
  const name = h('input', {
    value: rule.name, placeholder: '规则名称', maxLength: 60, label: '规则名称',
    onchange: () => { rule.name = name.value; renderList(); save(); },
  });
  const ms = (k, label) => number(rule[k], (v) => change(() => { rule[k] = v; }), label, { min: 0 });
  const problem = h('p', { class: 'problems' });
  const verdict = h('strong');
  const outcome = h('canvas');
  const result = h('div', { class: 'track result' }, verdict, outcome);
  tracks.push((now) => drawResult(outcome, rule, now));
  const pastLabel = h('span', { class: 'note' });
  const pastCanvas = h('canvas');
  const pastCount = h('span', { class: 'now' });
  const past = h('div', { class: 'track result past', title: '把这条规则放在刚才的录像上重放一遍，改了阈值立刻就能看到会不会误触' }, pastLabel, pastCanvas, pastCount);
  tracks.push(() => {
    const r = replays.get(rule.id);
    plotSpans(pastCanvas, r?.length ? r.spans.map(([a, b]) => [1 - a / r.length, 1 - b / r.length, 'active']) : []);
  });
  const models = keep([
    ['', '所有模型'], ...(state.model.loaded ? [[state.model.id, state.model.name]] : []),
  ], rule.modelID, rule.modelName);

  refresh = () => {
    const s = live.rules[rule.id];
    conditions.forEach((c, k) => c.update(s?.values[k], s?.met[k]));
    verdict.textContent = stateOf(rule);
    result.classList.toggle('hit', isLive(rule));
    const issues = problems[rule.id] ?? [];
    problem.textContent = issues.join('；');
    problem.hidden = !issues.length;
    const r = replays.get(rule.id);
    past.hidden = !r?.length;
    if (r?.length) {
      pastLabel.textContent = `刚才 ${spanText(r.length)}里会触发`;
      pastCount.textContent = `${r.spans.length} 次`;
    }
  };
  askReplay(rule);

  const view = h('div', { class: 'rule' },
    h('div', { class: 'title' }, name),
    h('section', {}, h('div', { class: 'lead' }, '当',
      rule.conditions.length > 1
        ? select(rule.logic, [['all', '以下条件全部满足'], ['any', '以下条件满足任意一个'], ['sequence', '以下条件依次满足']], (v) => change(() => { rule.logic = v; }), '条件关系')
        : h('span', {}, '以下条件满足')),
    conditions.map((c) => c.el),
    result,
    h('div', { class: 'axis' }, h('span', {}, `${SPAN_MS / 1000} 秒前`), h('span', {}, '现在')),
    past,
    h('div', { class: 'under' },
      h('div', {},
        h('div', { class: 'say' }, rule.logic === 'sequence'
          ? ['每个条件持续', ms('holdMs', '持续毫秒'), '毫秒才算，前后两步间隔不超过', ms('gapMs', '间隔毫秒'), '毫秒']
          : ['持续', ms('holdMs', '持续毫秒'), '毫秒才算，做满', number(rule.times, (v) => change(() => { rule.times = v; }), '次数', { min: 1, max: 5, step: 1 }), '次触发',
            rule.times > 1 && ['，两次间隔不超过', ms('gapMs', '间隔毫秒'), '毫秒']].flat()),
        h('div', { class: 'say' }, '触发后至少保持', ms('minActiveMs', '至少保持毫秒'), '毫秒，结束后冷却', ms('cooldownMs', '冷却毫秒'), '毫秒')),
      h('div', { class: 'row' },
      h('button', { onclick: () => startRecorder({ name: rule.name, ruleId: rule.id }) }, '示范录制'),
      rule.conditions.length < 3 && h('button', { onclick: () => change(() => rule.conditions.push(newCondition())) }, '添加条件')))),
    h('section', {}, h('div', { class: 'lead' }, '就'),
    h('ul', { class: 'acts' }, rule.actions.map((a, k) => actionView(rule, a, k))),
    problem,
    rule.actions.length < 8 && h('button', { onclick: () => change(() => rule.actions.push(newAction('hotkey'))) }, '添加动作')),
    h('div', { class: 'foot' },
      h('div', { class: 'say' }, '用于', select(rule.modelID, models, (v) => change(() => {
        if (v !== rule.modelID) rule.modelName = v ? state.model.name : '';
        rule.modelID = v;
      }), '适用模型')),
      h('button', { class: 'text', disabled: i === 0, title: '同一参数被多条规则改写时，靠上的优先', onclick: () => change(() => {
        config.rules.splice(i - 1, 0, ...config.rules.splice(i, 1));
      }) }, '上移'),
      h('button', { class: 'text', onclick: () => {
        const copy = structuredClone(rule);
        Object.assign(copy, { id: uid(), name: `${rule.name} 副本` });
        copy.actions.forEach((a) => { a.id = uid(); });
        config.rules.splice(i + 1, 0, copy);
        open(copy.id);
        save();
      } }, '复制'),
      h('button', { class: 'text', onclick: () => {
        config.rules.splice(i, 1);
        open((config.rules[i] ?? config.rules[i - 1])?.id ?? null);
        save();
        toast(`已删除“${rule.name || '未命名规则'}”`, () => { config.rules.splice(i, 0, rule); open(rule.id); save(); });
      } }, '删除')));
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
    apply({ name, ruleId }, { conditions, holdMs }) {
      let rule = config.rules.find((r) => r.id === ruleId);
      if (!rule) { rule = newRule(name, [], holdMs); config.rules.push(rule); }
      Object.assign(rule, { conditions, holdMs, logic: 'all', times: 1, name: name || rule.name || '新动作' });
      open(rule.id);
      save();
    },
  });
  render();
}

function startView() {
  refresh = () => {};
  return h('div', { class: 'start' },
    h('h2', {}, config.rules.length ? '新规则' : '做第一条规则'),
    h('p', {}, '参数到了你设的范围，就触发热键、打开表情，或者改写另一个参数。最省事的是做给它看，它自己找参数和阈值。'),
    h('ul', {}, h('li', { class: 'lead-item' }, h('button', { onclick: () => startRecorder({ name: '', ruleId: null }) },
      h('b', {}, '示范录制'), h('span', {}, '对着镜头把动作做三遍，大约 19 秒'))), TEMPLATES.map(([title, hint, make]) => h('li', {}, h('button', {
      onclick: () => { const rule = make(); config.rules.push(rule); open(rule.id); save(); },
    }, h('b', {}, title), h('span', {}, hint))))));
}

// ---------- 渲染 ----------
function renderList() {
  rows.clear();
  $('list').replaceChildren(...config.rules.map((rule) => {
    const label = h('span', { class: 'state' });
    const on = h('input', { type: 'checkbox', checked: rule.enabled, label: `启用 ${rule.name}`, title: '启用', onchange: () => change(() => { rule.enabled = on.checked; }) });
    const li = h('li', { class: rule.id === openId ? 'open' : '' }, on,
      h('button', { onclick: () => open(rule.id) }, h('span', { class: 'name' }, rule.name || '未命名规则'), label));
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
  if (recorder) refresh = () => {};
  $('main').replaceChildren(recorder ? recorder.view() : rule ? ruleView(rule) : startView());
  $('main').style.setProperty('--count', recorder?.count() ?? 1);
  renderList();
  if (focused >= 0) all()[focused]?.focus({ preventScroll: true });
  $('port').value = config.port;
  $('hz').value = config.pollHz;
  $('face').checked = config.pauseWhenFaceLost;
  $('check-updates').checked = config.checkUpdates;
  renderStatus();
}

function connText() {
  if (serverGone) return Date.now() < reopenBy ? '正在换成新版本，几秒后自动回来' : '插件没有在运行，请重新打开 VTS-Fidget';
  if (state.conn !== 'ready') {
    return {
      offline: '没有连上 VTube Studio。确认它已启动，并在设置里打开了插件 API',
      connecting: '正在连接 VTube Studio…',
      approval: '请到 VTube Studio 的弹窗里点“允许”',
      denied: '授权被拒绝。到设置里点“重新连接”再试一次',
    }[state.conn];
  }
  return state.model.loaded ? `已连接，模型 ${state.model.name}` : '已连接，还没有加载模型';
}

function renderStatus() {
  if (!config) return;
  const text = connText();
  if ($('conn').textContent !== text) $('conn').textContent = text; // 没变就不动，免得读屏软件反复播报
  $('conn').classList.toggle('bad', serverGone || state.conn !== 'ready');
  $('pause').textContent = config.paused ? '继续运行' : '全部暂停';
  $('pause').classList.toggle('go', config.paused);
  for (const update of rows.values()) update();
  refresh();
}

function logLine({ at, level, text }) {
  return h('li', { class: level }, h('time', {}, new Date(at).toLocaleTimeString('zh-CN', { hour12: false })), h('span', {}, text));
}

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
$('add').onclick = () => open(null);
$('pause').onclick = () => change(() => { config.paused = !config.paused; });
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
  const { version, phase, latest, page, progress, error, canInstall } = update;
  const busyText = { downloading: `正在下载 ${latest}，${progress}%`, installing: `正在安装 ${latest}，马上回来` }[phase];
  $('version').hidden = false;
  $('check-now').disabled = phase !== 'idle';
  $('version-text').textContent = `当前版本 ${version}。${busyText
    ?? (phase === 'checking' ? '正在检查…' : error ? `没有成功：${error}。` : latest ? `有新版本 ${latest}。` : checked ? '已经是最新。' : '')}`;

  $('update').hidden = !latest;
  if (!latest) return;
  const link = h('a', { href: page, target: '_blank', rel: 'noreferrer' }, canInstall ? '看看改了什么' : '去下载');
  $('update').replaceChildren(...(busyText ? [h('p', {}, busyText)] : [
    h('p', {}, `有新版本 ${latest}`),
    h('div', { class: 'row' },
      canInstall && h('button', {
        class: 'go', title: '更新时规则会停大约十秒',
        onclick: () => call('POST', '/api/update/apply').catch((err) => toast(err.message)),
      }, error ? '再试一次' : '更新'),
      link),
    error && h('p', { class: 'note' }, `没有更新成功：${error}`),
  ]));
}

// ---------- 导入导出 ----------
$('export').onclick = () => {
  const text = JSON.stringify({ app: 'VTS-Fidget', version: 1, rules: config.rules }, null, 2);
  const a = h('a', { href: URL.createObjectURL(new Blob([text], { type: 'application/json' })), download: 'vts-fidget-rules.json' });
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
};
$('import').onclick = () => $('import-file').click();
$('import-file').onchange = async () => {
  const [file] = $('import-file').files;
  $('import-file').value = '';
  if (!file) return;
  try {
    const data = JSON.parse(await file.text());
    if (data?.app !== 'VTS-Fidget' || !Array.isArray(data.rules)) throw new Error('这不是 VTS-Fidget 导出的规则文件');
    let lost = 0;
    const rules = data.rules.map((r) => {
      const rule = { ...r, id: uid(), actions: (r.actions ?? []).map((a) => ({ ...a, id: uid() })) };
      for (const a of rule.actions) lost += rematch(a);
      if (rule.modelID && rule.modelID !== state.model.id) Object.assign(rule, { modelID: '', modelName: '' });
      return rule;
    });
    if (!rules.length) throw new Error('文件里没有规则');
    config.rules.push(...rules);
    $('settings').close();
    open(rules[0].id);
    save();
    toast(`导入了 ${rules.length} 条规则${lost ? `，其中 ${lost} 个热键或表情在当前模型里没有同名的，要重新选` : ''}`);
  } catch (err) {
    toast(`没有导入：${err instanceof SyntaxError ? '文件内容不是有效的规则' : err.message}`);
  }
};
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
$('reload').onclick = () => call('POST', '/api/refresh').then(() => toast('已重新读取热键、表情和道具'), (err) => toast(err.message));

// ---------- 实时数据 ----------
/** 正开着下拉框、在输入或在拖阈值时先不重建，等操作完再说 */
let renderLater = false;
let pointerDown = false;
const busy = () => pointerDown || pickerIsOpen()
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
  if (firstLoad && !config.rules.some((r) => r.id === openId)) openId = config.rules[0]?.id ?? null;
  render();
});
on('logs', (d) => $('log').replaceChildren(...d.map(logLine).reverse()));
on('log', (d) => {
  $('log').prepend(logLine(d));
  while ($('log').children.length > 200) $('log').lastChild.remove();
});
stream.onerror = () => {
  serverGone = true;
  live = { face: null, rules: {} };
  renderStatus();
};
readColors();
requestAnimationFrame(frame);
