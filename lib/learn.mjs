// 示范录制：从“放松”和“做动作”两类时段里，找出能认出这个动作的条件。
//
// 思路：
//   1. 每个参数取放松时的中位数当基准，再看每次示范里它“持续偏离了多少”。
//      用持续 200 毫秒的偏离量而不是峰值，普通眨眼和毛刺就不会被当成动作。
//   2. 三次示范都明显偏离、放松时却不怎么偏离的参数，就是候选。
//   3. 左右成对的参数只动了一边时，另一边“没动”也是条件，否则双眼一起闭会被当成 wink。
//   4. 用真正的规则引擎把录像回放一遍。放松时有误触，就再加条件；持续时间也由回放结果定。
//   5. 手柄按键这类只有“按下”“松开”两个值的参数不会抖，不用等也不用冷却，否则连按会漏掉。
import { replay } from './history.mjs';

const HOLD_MS = 200;
const GRACE_MS = 600;      // 听到提示到做出动作、以及收回动作都有延迟
const MIN_EFFECT = 0.12;   // 偏离量至少占参数量程的比例
export const MAX_PICKED = 3;

export function buildTimeline({ settle = 1500, rest = 6000, act = 2000, between = 1800, repeats = 3 } = {}) {
  const out = [];
  let at = 0;
  const add = (kind, ms) => { out.push({ kind, from: at, to: at + ms }); at += ms; };
  add('settle', settle);
  add('rest', rest);
  for (let i = 0; i < repeats; i += 1) { add('act', act); add('rest', between); }
  return out;
}

/** 有的参数名义量程很大、平时用不到，按实际动作幅度算；有的容易跟着别的动作一起变，压低排名。 */
function traits(name, min, max) {
  const range = Math.max(1e-6, max - min);
  if (/^FaceAngle/.test(name)) return { scale: 30, weight: 1 };
  if (/^FacePosition/.test(name)) return { scale: range, weight: 0.4 };
  if (/PlusMouth/.test(name)) return { scale: range, weight: 0.3 };
  if (/^(Voice|Mouse|Mocopi)|^Eye(Left|Right)[XY]$/.test(name)) return { scale: range, weight: 0.6 };
  if (/^Hand/.test(name)) return { scale: range, weight: 0.8 };
  return { scale: range, weight: 1 };
}

const family = (name) => {
  if (/MouthOpen$/.test(name)) return 'mouth-open';
  if (/MouthSmile$/.test(name)) return 'smile';
  if (/^Brow/.test(name)) return 'brow';
  if (/^EyeOpen/.test(name)) return 'eye-open';
  if (/^Eye(Left|Right)[XY]$/.test(name)) return `gaze-${name.at(-1)}`;
  if (/^Voice/.test(name)) return 'voice';
  return name;
};

function mirrorOf(name) {
  if (!/^(EyeOpen|Brow|Hand)(Left|Right)/.test(name) || /Position|Angle/.test(name)) return null;
  return name.includes('Left') ? name.replace('Left', 'Right') : name.replace('Right', 'Left');
}

const median = (list) => {
  const s = [...list].sort((a, b) => a - b);
  return s.length ? s[Math.floor(s.length / 2)] : 0;
};

/** 在给定时段内，朝 sign 方向至少持续 HOLD_MS 的最大偏离量。 */
function sustained(rows, col, base, sign) {
  let best = -Infinity;
  for (let i = 0; i < rows.length; i += 1) {
    let low = Infinity;
    for (let j = i; j < rows.length; j += 1) {
      low = Math.min(low, sign * (rows[j].v[col] - base));
      if (low <= best) break;
      if (rows[j].t - rows[i].t >= HOLD_MS) { best = low; break; }
    }
  }
  return best === -Infinity ? 0 : best;
}

/** 录像里只出现过两个值的就是按键。“有没有检测到脸、手”也只有两个值，但会闪断，不算 */
function isButton({ source, param }, { index, rows }) {
  const col = index.get(`${source}:${param}`);
  if (col === undefined || /Found$/.test(param)) return false;
  return new Set(rows.map((r) => r.v[col]).filter((v) => !Number.isNaN(v))).size === 2;
}

const round = (v, scale) => Number(v.toFixed(scale <= 2 ? 2 : scale <= 60 ? 1 : 0));

/** 回放并对照时间表打分。 */
export function score(rule, rec, start, timeline) {
  const { spans } = replay(rule, rec);
  const acts = timeline.filter((s) => s.kind === 'act');
  const hit = new Set();
  const falses = [];
  const ruled = [];
  for (const [a, b] of spans) {
    const from = a - start;
    const to = b - start;
    if (from < timeline[0].to) continue; // 准备阶段不算
    const i = acts.findIndex((s) => from >= s.from && from <= s.to + GRACE_MS);
    if (i >= 0) hit.add(i); else falses.push(to - from);
    ruled.push({ from, to, ok: i >= 0 });
  }
  return { hits: hit.size, total: acts.length, falses: falses.length, falseMs: falses, spans: ruled };
}

/** 先不设持续时间回放一遍，按“误触最长多久、示范最短多久”定出持续时间，再正式打分。 */
export function evaluate(conditions, rec, start, timeline) {
  const base = { id: 'learn', logic: 'all', times: 1, gapMs: 600, minActiveMs: 0, conditions };
  const raw = score({ ...base, holdMs: 0, cooldownMs: 0 }, rec, start, timeline);
  const longest = new Map();
  const acts = timeline.filter((s) => s.kind === 'act');
  for (const s of raw.spans.filter((x) => x.ok)) {
    const i = acts.findIndex((x) => s.from >= x.from && s.from <= x.to + GRACE_MS);
    longest.set(i, Math.max(longest.get(i) ?? 0, s.to - s.from));
  }
  // 漏做的那次里可能正好有个普通眨眼，太短的不能当成示范，否则持续时间会被压得过低
  const shortestAct = Math.min(...[...longest.values()].filter((ms) => ms >= HOLD_MS), 2000);
  const closesEye = conditions.some((c) => /^EyeOpen/.test(c.param) && c.op === 'lt');
  const button = conditions.length > 0 && conditions.every((c) => isButton(c, rec));
  const cooldownMs = button ? 0 : 300;
  const want = Math.max(button ? 0 : closesEye ? 200 : 100, ...raw.falseMs.map((ms) => ms + 60));
  const holdMs = Math.max(0, Math.round(Math.min(want, shortestAct * 0.6) / 10) * 10);
  const { falseMs, ...result } = score({ ...base, holdMs, cooldownMs }, rec, start, timeline);
  return { holdMs, button, ...result };
}

/**
 * @param {{index: Map<string, number>, rows: {t: number, v: Float32Array}[]}} rec 只看 input: 开头的参数
 * @param {number} start 录制开始时刻，与 rows 的 t 同一时钟
 * @param {Map<string, {min: number, max: number}>} meta
 */
export function learn(rec, start, timeline, meta) {
  const cut = (from, to) => rec.rows.filter((r) => r.t - start >= from && r.t - start <= to);
  const acts = timeline.filter((s) => s.kind === 'act').map((s) => cut(s.from + 100, s.to + 300));
  const rests = timeline.map((s, i) => [s, timeline[i - 1]]).filter(([s]) => s.kind === 'rest')
    .map(([s, prev]) => cut(s.from + (prev?.kind === 'act' ? GRACE_MS + 100 : 0), s.to));
  if (acts.some((a) => a.length < 5) || rests.flat().length < 10) {
    return { ok: false, reason: '录到的数据太少，连接可能中断过，请重录一次。' };
  }

  const stats = new Map();
  for (const [key, col] of rec.index) {
    const name = key.startsWith('input:') ? key.slice(6) : null;
    const m = name && meta.get(name);
    if (!m || rec.rows[0].v.length <= col) continue; // 录到一半才出现的参数没法比较
    const quiet = rests.flat().map((r) => r.v[col]).filter((v) => !Number.isNaN(v));
    if (!quiet.length) continue;
    const base = median(quiet);
    const noise = median(quiet.map((v) => Math.abs(v - base))) * 1.48;
    stats.set(name, { name, col, base, noise, ...traits(name, m.min, m.max) });
  }

  const candidates = [];
  for (const s of stats.values()) {
    const sides = [1, -1].map((sign) => {
      const levels = acts.map((rows) => sustained(rows, s.col, s.base, sign)).sort((a, b) => a - b);
      // 容许漏做一次：最弱的一次远低于其他次就不算它
      const kept = levels.length > 2 && levels[0] < levels[1] * 0.4 ? levels.slice(1) : levels;
      return { sign, effect: kept[0] };
    });
    const { sign, effect } = sides[0].effect >= sides[1].effect ? sides[0] : sides[1];
    if (effect < Math.max(MIN_EFFECT * s.scale, 4 * s.noise)) continue;
    const idle = Math.max(0, ...rests.map((rows) => sustained(rows, s.col, s.base, sign)));
    const depth = Math.min(effect * 0.85, Math.max(effect * 0.55, (idle + effect) / 2));
    const share = (x) => Math.min(1, Math.max(0, x) / s.scale);
    candidates.push({
      ...s, sign, effect, idle, kind: 'move',
      rank: s.weight * (0.35 * share(effect) + 0.65 * share(effect - idle)),
      condition: {
        source: 'input', param: s.name, op: sign > 0 ? 'gt' : 'lt',
        value: round(s.base + sign * depth, s.scale), value2: 0, margin: round(effect * 0.1, s.scale), rest: round(s.base, s.scale),
      },
    });
  }
  if (!candidates.length) {
    return { ok: false, reason: '没有哪个参数在每次示范里都明显变化。动作做大一点、保持到提示音再放松，或者先确认面捕正在工作。' };
  }
  candidates.sort((a, b) => b.rank - a.rank);

  const picked = [candidates[0]];
  const lead = candidates[0];
  const twin = stats.get(mirrorOf(lead.name));
  let guard = null;
  if (twin) {
    const moved = candidates.find((c) => c.name === twin.name && c.sign === lead.sign);
    const reach = Math.max(0, ...acts.map((rows) => sustained(rows, twin.col, twin.base, lead.sign)));
    if (moved && moved.effect >= 0.6 * lead.effect) {
      picked.push(moved);
    } else if (reach < 0.75 * lead.effect) {
      guard = {
        ...twin, kind: 'guard', sign: lead.sign,
        condition: {
          source: 'input', param: twin.name, op: lead.sign > 0 ? 'lt' : 'gt',
          value: round(twin.base + lead.sign * ((reach + lead.effect) / 2), twin.scale), value2: 0,
          margin: round(lead.effect * 0.1, twin.scale), rest: round(twin.base, twin.scale),
        },
      };
      picked.push(guard);
    }
  }

  const test = (list) => evaluate(list.map((c) => c.condition), rec, start, timeline);
  let result = test(picked);
  // 同样明显的另一处变化也算进来：惊讶是“眉毛抬高 + 张嘴”，只认张嘴的话打个哈欠也会触发
  // 按键不会和别的动作混淆，跟着它变的参数（例如手柄倾斜）回落得慢，加进来反而会漏掉连按
  if (picked.length === 1 && !result.button) {
    const second = candidates.find((c) => family(c.name) !== family(lead.name) && c.rank >= 0.5 * lead.rank);
    const r = second && test([lead, second]);
    if (r && r.hits >= result.hits && r.falses <= result.falses) { picked.push(second); result = r; }
  }
  while (result.falses > 0 && picked.length < MAX_PICKED) {
    const used = new Set(picked.map((c) => family(c.name)));
    let best = null;
    for (const c of candidates.filter((x) => !used.has(family(x.name))).slice(0, 8)) {
      const r = test([...picked, c]);
      if (r.hits >= result.hits && r.falses < (best?.r.falses ?? result.falses)) best = { c, r };
    }
    if (!best) break;
    picked.push(best.c);
    result = best.r;
  }

  const others = candidates.filter((c) => !picked.includes(c) && c.name !== guard?.name);
  const shown = [...picked, ...others].slice(0, 6);
  return {
    ok: true,
    ...result,
    candidates: shown.map((c) => ({
      condition: c.condition, kind: c.kind, picked: picked.includes(c),
      min: meta.get(c.name).min, max: meta.get(c.name).max,
      curve: rec.rows.map((r) => Number(r.v[c.col].toFixed(3))),
    })),
    times: rec.rows.map((r) => Math.round(r.t - start)),
  };
}
