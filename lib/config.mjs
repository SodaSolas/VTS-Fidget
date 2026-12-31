// 配置的读写、规整和校验。界面传来的内容一律先过 sanitize。
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

export const MAX_CONDITIONS = 3;
const MAX_ACTIONS = 8;
const VTS_LIMIT = 1_000_000;

const num = (v, dflt, min, max) => {
  const n = typeof v === 'number' ? v : NaN;
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : dflt;
};
const str = (v, max = 200) => (typeof v === 'string' ? v.slice(0, max) : '');
const oneOf = (v, list) => (list.includes(v) ? v : list[0]);
const list = (v, max) => (Array.isArray(v) ? v.slice(0, max) : []);
const id = (v) => (typeof v === 'string' && /^[\w-]{1,64}$/.test(v) ? v : randomUUID());

/** 状态只有“是”和“否”，阈值固定在中间；取反就是换成相反的那个状态 */
function stateCondition(c) {
  const lost = (c.param !== 'FaceFound') !== (c.not === true);
  return {
    source: 'state', param: lost ? 'FaceLost' : 'FaceFound', op: 'gt', value: 0.5, value2: 1,
    margin: 0, rest: null, not: false, tied: c.tied === true,
  };
}

function sanitizeCondition(c) {
  if (c?.source === 'state') return stateCondition(c);
  let value = num(c?.value, 0, -VTS_LIMIT, VTS_LIMIT);
  let value2 = num(c?.value2, value, -VTS_LIMIT, VTS_LIMIT);
  const op = oneOf(c?.op, ['gt', 'lt', 'between', 'outside']);
  if ((op === 'between' || op === 'outside') && value > value2) [value, value2] = [value2, value];
  return {
    source: oneOf(c?.source, ['input', 'live2d']),
    param: str(c?.param),
    op, value, value2,
    margin: num(c?.margin, 0, 0, VTS_LIMIT),
    // 定阈值时参数平时的水平，自动适应用；null 表示还不知道
    rest: Number.isFinite(c?.rest) ? num(c.rest, 0, -VTS_LIMIT, VTS_LIMIT) : null,
    not: c?.not === true,   // 取反：没有这样才算满足
    tied: c?.tied === true, // 和上一条括成一组，见 engine.mjs 的 stepsOf
  };
}

/** 去掉没有意义的括号：第一条前面没有别的；依次满足不分组；全括在一起等于没括，只是“且”“或”对调 */
function tidyGroups(rule) {
  const [first, ...others] = rule.conditions;
  if (first) first.tied = false;
  const whole = others.length > 0 && others.every((c) => c.tied);
  if (whole && rule.logic !== 'sequence') rule.logic = rule.logic === 'any' ? 'all' : 'any';
  if (whole || rule.logic === 'sequence') for (const c of others) c.tied = false;
  return rule;
}

function sanitizeAction(a) {
  const base = { id: id(a?.id), type: oneOf(a?.type, ['hotkey', 'expression', 'item', 'param']) };
  if (base.type === 'hotkey') {
    return {
      ...base,
      hotkeyID: str(a.hotkeyID),
      hotkeyName: str(a.hotkeyName),
      onExit: oneOf(a.onExit, ['none', 'again']),
    };
  }
  if (base.type === 'expression') {
    return { ...base, file: str(a.file), fadeTime: num(a.fadeTime, 0.25, 0, 2) };
  }
  if (base.type === 'item') {
    return {
      ...base,
      file: str(a.file),
      x: num(a.x, 0, -1.5, 1.5),
      y: num(a.y, 0, -1.5, 1.5),
      size: num(a.size, 0.32, 0.01, 1),
      fadeTime: num(a.fadeTime, 0.25, 0, 2),
    };
  }
  return {
    ...base,
    param: str(a?.param),
    mode: oneOf(a?.mode, ['set', 'add']),
    value: num(a?.value, 1, -VTS_LIMIT, VTS_LIMIT),
    fadeMs: num(a?.fadeMs, 150, 0, 10_000),
  };
}

function sanitizeRule(r) {
  return tidyGroups({
    id: id(r?.id),
    name: str(r?.name, 60),
    enabled: r?.enabled !== false,
    modelID: str(r?.modelID, 64),
    modelName: str(r?.modelName),
    logic: oneOf(r?.logic, ['all', 'any', 'sequence']),
    times: Math.round(num(r?.times, 1, 1, 5)),
    gapMs: num(r?.gapMs, 600, 50, 10_000),
    conditions: list(r?.conditions, MAX_CONDITIONS).map(sanitizeCondition),
    holdMs: num(r?.holdMs, 100, 0, 60_000),
    minActiveMs: num(r?.minActiveMs, 0, 0, 600_000),
    cooldownMs: num(r?.cooldownMs, 300, 0, 600_000),
    keepAny: r?.keepAny === true, // 触发后，还有任意一个条件满足就保持
    adapt: r?.adapt === true,
    actions: list(r?.actions, MAX_ACTIONS).map(sanitizeAction),
  });
}

export function sanitizeConfig(raw = {}) {
  const seen = new Set();
  const unique = (o) => {
    if (seen.has(o.id)) o.id = randomUUID();
    seen.add(o.id);
    return o;
  };
  return {
    version: 1,
    host: str(raw?.host) || '127.0.0.1',
    lang: oneOf(raw?.lang, ['zh', 'en']),
    port: Math.round(num(raw?.port, 8001, 1, 65535)),
    pollHz: Math.round(num(raw?.pollHz, 30, 5, 50)),
    paused: raw?.paused === true,
    checkUpdates: raw?.checkUpdates !== false,
    // 看过或跳过了引导。旧版的配置没有这一项，已经有规则的就不用再引导
    guided: typeof raw?.guided === 'boolean' ? raw.guided : list(raw?.rules, 1).length > 0,
    pauseWhenFaceLost: raw?.pauseWhenFaceLost !== false,
    rules: list(raw?.rules, 100).map(sanitizeRule).map((r) => {
      unique(r).actions.forEach(unique);
      return r;
    }),
  };
}

/** 返回让规则无法运行的问题。有问题的规则保留在配置里，但不参与执行。 */
export function ruleProblems(rule) {
  const out = [];
  if (!rule.conditions.length) out.push('至少需要一个条件');
  if (rule.conditions.some((c) => !c.param)) out.push('有条件还没选参数');
  if (rule.logic === 'sequence' && rule.conditions.length === 1) out.push('“依次满足”至少需要两个条件');
  if (!rule.actions.length) out.push('至少需要一个动作');
  for (const a of rule.actions) {
    if (a.type === 'hotkey' && !a.hotkeyID) out.push('有动作还没选热键');
    if (a.type === 'expression' && !a.file) out.push('有动作还没选表情');
    if (a.type === 'item' && !a.file) out.push('有动作还没选道具');
    if (a.type === 'param' && !a.param) out.push('有动作还没选要写入的参数');
    if (a.type === 'param' && a.param
      && rule.conditions.some((c) => c.source === 'input' && c.param === a.param)) {
      out.push(`${a.param} 既是条件又是写入目标，会自己触发自己`);
    }
  }
  return [...new Set(out)];
}

/** 第一次打开时跟着系统走，之后以用户选的为准。以前的版本只有中文，升级上来的保持中文。 */
const firstConfig = () => sanitizeConfig({ lang: Intl.DateTimeFormat().resolvedOptions().locale.startsWith('zh') ? 'zh' : 'en' });

export class Store {
  constructor(dir) {
    this.dir = dir;
    this.configFile = path.join(dir, 'config.json');
    this.tokenFile = path.join(dir, 'token.txt');
    fs.mkdirSync(dir, { recursive: true });
  }

  loadConfig() {
    if (!fs.existsSync(this.configFile)) return firstConfig();
    try {
      return sanitizeConfig(JSON.parse(fs.readFileSync(this.configFile, 'utf8')));
    } catch {
      const backup = `${this.configFile}.broken-${Date.now()}`;
      fs.renameSync(this.configFile, backup);
      console.warn(`配置文件无法解析，已改名为 ${path.basename(backup)}，这次使用空配置。`);
      return firstConfig();
    }
  }

  saveConfig(config) {
    const tmp = `${this.configFile}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(config, null, 2));
    fs.renameSync(tmp, this.configFile);
  }

  loadToken() {
    try { return fs.readFileSync(this.tokenFile, 'utf8').trim() || null; } catch { return null; }
  }

  saveToken(token) {
    fs.writeFileSync(this.tokenFile, token);
  }
}
