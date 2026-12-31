import { picker, pickerIsOpen, whenPickerCloses } from './picker.js';

const $ = (id) => document.getElementById(id);
const uid = () => crypto.randomUUID();
const clientId = uid();
const SPAN_MS = 8000; // 曲线显示最近多久

let config = null;
let problems = {};
let catalog = { input: [], live2d: [], hotkeys: [], expressions: [] };
let state = { conn: 'connecting', model: { loaded: false, id: '', name: '' } };
let live = { face: null, rules: {} };
let serverGone = false;
let openId = localStorage.getItem('open');  // 正在编辑的规则；null 为开始页
let refresh = () => {};                     // 更新右侧实时内容
let tracks = [];                            // 当前页面上的曲线
const rows = new Map();                     // ruleId → 更新左栏那一行
const history = new Map();                  // ruleId → {key, samples: [{t, values, phase}]}

/** 建元素：on* 绑事件，其余当属性；文本一律走 textContent，不拼 HTML。 */
function h(tag, props = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'label') el.setAttribute('aria-label', v);
    else if (k === 'class') el.className = v;
    else el[k] = v;
  }
  el.append(...kids.flat().filter((x) => x !== null && x !== undefined && x !== false));
  return el;
}

let toastTimer;
function toast(text, undo) {
  $('toast').replaceChildren(text, ...(undo ? [h('button', { onclick: () => { $('toast').hidden = true; undo(); } }, '撤销')] : []));
  $('toast').hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { $('toast').hidden = true; }, undo ? 8000 : 4500);
}

async function call(method, url, body = {}) {
  const res = await fetch(url, { method, body: JSON.stringify(body) });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error);
  return data;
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

function open(id) {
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

const isRange = (c) => c.op === 'between' || c.op === 'outside';
function rangeOf(c) {
  const p = catalog[c.source].find((x) => x.name === c.param);
  const pts = [p?.min ?? 0, p?.max ?? 1, c.value, ...(isRange(c) ? [c.value2] : [])];
  const lo = Math.min(...pts);
  const hi = Math.max(...pts);
  return hi > lo ? [lo, hi] : [lo, lo + 1];
}

// ---------- 曲线 ----------
let colors = {};
function readColors() {
  const probe = document.body.appendChild(h('i'));
  for (const name of ['ink', 'soft', 'line', 'hit', 'zone']) {
    probe.style.color = `var(--${name})`;
    colors[name] = getComputedStyle(probe).color;
  }
  colors.num = getComputedStyle(document.documentElement).getPropertyValue('--num');
  probe.remove();
}
matchMedia('(prefers-color-scheme: dark)').addEventListener('change', readColors);

function prepare(canvas) {
  const w = canvas.clientWidth;
  const hgt = canvas.clientHeight;
  const dpr = devicePixelRatio || 1;
  if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(hgt * dpr)) {
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(hgt * dpr);
  }
  const g = canvas.getContext('2d');
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.clearRect(0, 0, w, hgt);
  return [g, w, hgt];
}
const xAt = (t, now, w) => w - ((now - t) / SPAN_MS) * w;

function drawCondition(canvas, rule, c, i, now) {
  const [g, w, hgt] = prepare(canvas);
  const [lo, hi] = rangeOf(c);
  const pad = 6;
  const y = (v) => hgt - pad - ((Math.min(hi, Math.max(lo, v)) - lo) / (hi - lo)) * (hgt - pad * 2);
  const bands = {
    gt: [[c.value, null]], lt: [[null, c.value]],
    between: [[c.value, c.value2]], outside: [[null, c.value], [c.value2, null]],
  }[c.op];
  g.fillStyle = colors.zone;
  for (const [a, b] of bands) {
    const top = b === null ? 0 : y(b);
    g.fillRect(0, top, w, (a === null ? hgt : y(a)) - top);
  }
  g.fillStyle = colors.hit;
  for (const v of isRange(c) ? [c.value, c.value2] : [c.value]) g.fillRect(0, Math.round(y(v)) - 0.5, w, 1);

  const samples = history.get(rule.id)?.samples ?? [];
  g.strokeStyle = colors.ink;
  g.lineWidth = 1.75;
  g.lineJoin = 'round';
  g.beginPath();
  let pen = false;
  for (const s of samples) {
    const v = s.values[i];
    if (typeof v !== 'number') { pen = false; continue; }
    if (pen) g.lineTo(xAt(s.t, now, w), y(v));
    else g.moveTo(xAt(s.t, now, w), y(v));
    pen = true;
  }
  g.stroke();

  // 上下限刻度，说明整块绘图区代表的数值范围
  g.fillStyle = colors.soft;
  g.font = `12px ${colors.num}`;
  g.textBaseline = 'top';
  g.fillText(String(hi), 6, 5);
  g.textBaseline = 'bottom';
  g.fillText(String(lo), 6, hgt - 4);
}

function drawResult(canvas, rule, now) {
  const [g, w, hgt] = prepare(canvas);
  const samples = history.get(rule.id)?.samples ?? [];
  g.fillStyle = colors.line;
  g.fillRect(0, hgt / 2 - 0.5, w, 1);
  // 同一阶段的连续采样合成一整块再画，逐个画会在接缝处留下竖纹
  for (let k = 0; k < samples.length;) {
    const { t, phase } = samples[k];
    while (k < samples.length && samples[k].phase === phase) k += 1;
    if (phase !== 'active' && phase !== 'arming') continue;
    const x = xAt(t, now, w);
    const end = k < samples.length ? xAt(samples[k].t, now, w) : w;
    const tall = phase === 'active' ? hgt - 18 : 5;
    g.fillStyle = phase === 'active' ? colors.hit : colors.soft;
    g.fillRect(x, (hgt - tall) / 2, end - x, tall);
  }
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
  const canvas = h('canvas', { title: '上下拖动，调整阈值' });

  // 拖动阈值线：过程中只改数字和画面，松手才保存
  let dragging = null;
  const [lo, hi] = rangeOf(c);
  const valueAt = (e) => {
    const box = canvas.getBoundingClientRect();
    const part = 1 - (e.clientY - box.top - 6) / (box.height - 12);
    const v = lo + Math.min(1, Math.max(0, part)) * (hi - lo);
    return Number(v.toFixed(Math.max(0, 2 - Math.floor(Math.log10(hi - lo)))));
  };
  const move = (e) => {
    let v = valueAt(e);
    if (second) v = dragging === 'value' ? Math.min(v, c.value2) : Math.max(v, c.value);
    c[dragging] = v;
    (dragging === 'value' ? first : second).value = v;
  };
  canvas.addEventListener('pointerdown', (e) => {
    const v = valueAt(e);
    dragging = second && Math.abs(v - c.value2) < Math.abs(v - c.value) ? 'value2' : 'value';
    canvas.setPointerCapture(e.pointerId);
    move(e);
  });
  canvas.addEventListener('pointermove', (e) => { if (dragging) move(e); });
  for (const type of ['pointerup', 'pointercancel']) {
    canvas.addEventListener(type, () => { if (dragging) { dragging = null; change(() => {}); } });
  }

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
const ACTION_TYPES = [['hotkey', '触发热键'], ['expression', '打开表情'], ['param', '写入参数']];
const newAction = (type) => ({
  hotkey: { id: uid(), type, hotkeyID: '', hotkeyName: '', onExit: 'none' },
  expression: { id: uid(), type, file: '', fadeTime: 0.25 },
  param: { id: uid(), type, param: '', mode: 'set', value: 1, fadeMs: 150 },
}[type]);

function actionView(rule, a, i) {
  const words = {
    hotkey: () => [
      picker(a.hotkeyID, [{ items: catalog.hotkeys.map((k) => [k.id, k.name]) }], {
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
  conditions, holdMs, minActiveMs: 0, cooldownMs: 300, actions: [newAction('hotkey')],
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
  if (!state.model.loaded) return '没有模型';
  if (rule.modelID && rule.modelID !== state.model.id) return '模型不符';
  if (!s.runnable) return '人脸丢失';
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
  };

  const view = h('div', { class: 'rule' },
    h('div', { class: 'title' }, name),
    h('section', {}, h('div', { class: 'lead' }, '当',
      rule.conditions.length > 1
        ? select(rule.logic, [['all', '以下条件全部满足'], ['any', '以下条件满足任意一个']], (v) => change(() => { rule.logic = v; }), '条件关系')
        : h('span', {}, '以下条件满足')),
    conditions.map((c) => c.el),
    result,
    h('div', { class: 'axis' }, h('span', {}, `${SPAN_MS / 1000} 秒前`), h('span', {}, '现在')),
    h('div', { class: 'under' },
      h('div', { class: 'say' },
        '持续', ms('holdMs', '持续毫秒'), '毫秒才触发，至少保持', ms('minActiveMs', '至少保持毫秒'),
        '毫秒，结束后冷却', ms('cooldownMs', '冷却毫秒'), '毫秒'),
      rule.conditions.length < 3 && h('button', { onclick: () => change(() => rule.conditions.push(newCondition())) }, '添加条件'))),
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

function startView() {
  refresh = () => {};
  return h('div', { class: 'start' },
    h('h2', {}, config.rules.length ? '新规则' : '做第一条规则'),
    h('p', {}, '参数到了你设的范围，就触发热键、打开表情，或者改写另一个参数。先挑个接近的，数值之后看着曲线调。'),
    h('ul', {}, TEMPLATES.map(([title, hint, make]) => h('li', {}, h('button', {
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
  $('main').replaceChildren(rule ? ruleView(rule) : startView());
  renderList();
  if (focused >= 0) all()[focused]?.focus({ preventScroll: true });
  $('port').value = config.port;
  $('hz').value = config.pollHz;
  $('face').checked = config.pauseWhenFaceLost;
  renderStatus();
}

function connText() {
  if (serverGone) return '插件没有在运行，请重新打开 start.bat';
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
$('face').onchange = () => change(() => { config.pauseWhenFaceLost = $('face').checked; });
for (const [id, key] of [['port', 'port'], ['hz', 'pollHz']]) {
  $(id).onchange = () => change(() => { if ($(id).value) config[key] = $(id).valueAsNumber; });
}

// ---------- 实时数据 ----------
/** 正开着下拉框、在输入或在拖阈值时先不重建，等操作完再说 */
let renderLater = false;
let pointerDown = false;
const busy = () => pointerDown || pickerIsOpen()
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
