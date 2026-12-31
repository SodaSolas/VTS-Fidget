// 规则引擎：纯状态机，不碰网络也不读时钟，时间由外部传入，方便测试。
//
// 每条规则的生命周期：
//   idle ──条件满足──▶ arming ──持续 holdMs──▶ active ──条件不满足且已过 minActiveMs──▶ cooldown ──▶ idle
// 打开了 keepAny 的规则，触发后要等所有条件都不满足才算“条件不满足”。
//
// 多步规则（连做几次、依次满足）在 arming 与 active 之间会反复经过 partial：完成了前几步，等下一步。
// 相邻两步的间隔超过 gapMs 就从头再来；每一步都要求条件重新满足一次，一直保持着不算下一步。
//
// 打开了自动适应（adapt）的规则，阈值会跟着平时的水平慢慢挪，见 rest.mjs。
import { RestLevels, glide, shifted, wantedShift } from './rest.mjs';

/** 数值在不在条件说的范围里。m 是放宽多少，负数就是收窄 */
function inRange(c, value, m) {
  switch (c.op) {
    case 'gt': return value > c.value - m;
    case 'lt': return value < c.value + m;
    case 'between': {
      const by = Math.max(m, (c.value - c.value2) / 4); // 收窄时中间总要留一段，否则取反后永远松不开
      return value >= c.value - by && value <= c.value2 + by;
    }
    case 'outside': return value < c.value + m || value > c.value2 - m;
    default: return false;
  }
}

/**
 * 单个条件判定。wasMet 为真时按 margin 放宽阈值（回差），避免在阈值附近反复抖动。
 * 取反的条件在范围外才算满足，放宽它就是收窄原来的范围。没有数据时，取反也不算满足。
 */
export function testCondition(c, value, wasMet) {
  if (typeof value !== 'number' || Number.isNaN(value)) return false;
  const m = wasMet ? c.margin : 0;
  return c.not ? !inRange(c, value, -m) : inRange(c, value, m);
}

const STUCK_MS = 30_000;

/** 条件里有“检测到人脸”这类状态的规则，人脸丢失时也要照常判定 */
export const watchesState = (rule) => rule.conditions.some((c) => c.source === 'state');

export const paramKey = (c) => `${c.source}:${c.param}`;

const newState = () => ({
  phase: 'idle', armedAt: 0, activeAt: 0, cooldownUntil: 0,
  step: 0, fresh: true, holding: false, lastGood: 0,
  met: [], levels: new Map(), shifts: [],
});

// 改名不该打断正在生效的规则
const fingerprint = ({ name, ...rest }) => JSON.stringify(rest);

/**
 * 把规则拆成若干步，每一步是“当前各条件的满足情况 → 这一步是否成立”。
 * 标了 tied 的条件和上一条括成一组，组内的关系和组间相反：
 *   all 是 A 且 (B 或 C)，any 是 A 或 (B 且 C)。没有 tied 时每条自成一组，就是普通的全部、任意一个。
 */
function stepsOf(rule) {
  if (rule.logic === 'sequence') return rule.conditions.map((_, i) => (met) => met[i]);
  const groups = [];
  rule.conditions.forEach((c, i) => {
    if (c.tied && i > 0) groups.at(-1).push(i);
    else groups.push([i]);
  });
  const whole = rule.logic === 'any'
    ? (met) => groups.some((g) => g.every((i) => met[i]))
    : (met) => groups.every((g) => g.some((i) => met[i]));
  return Array.from({ length: rule.times ?? 1 }, () => whole);
}

export class Engine {
  #rules = [];
  #states = new Map();
  #orphanExits = []; // 规则生效期间被修改或删除，用旧定义补发的退出事件
  #orphanReleases = [];
  #lastTick = null;
  #rest = new RestLevels();

  /** 参数平时的水平，还不知道就是 null */
  restOf(key) { return this.#rest.of(key); }

  /** 回放前先看一遍录像，这样开头那段也有“平时的水平”可用。时间要早于第一次 tick */
  prime(key, value, t) { this.#rest.push(key, value, t); }

  setRules(rules) {
    const next = new Map(rules.map((r) => [r.id, r]));
    for (const old of this.#rules) {
      const now = next.get(old.id);
      if (now && fingerprint(now) === fingerprint(old)) continue;
      const st = this.#states.get(old.id);
      if (!st) continue;
      if (st.phase === 'active') this.#orphanExits.push({ type: 'exit', rule: old });
      for (const a of old.actions) {
        if (st.levels.get(a.id) > 0) this.#orphanReleases.push({ action: a, level: 0 });
      }
      this.#states.delete(old.id);
    }
    this.#rules = rules;
  }

  /** 换模型或断线时调用：旧状态已经没有意义，直接丢弃，不发退出事件。 */
  reset() {
    this.#states.clear();
    this.#orphanExits = [];
    this.#orphanReleases = [];
    this.#lastTick = null;
  }

  /**
   * @param {Map<string, number>} values  键为 "input:名字"、"live2d:名字" 或 "state:名字"
   * @param {{modelID: string, halted: boolean, faceLost?: boolean, learning?: boolean}} ctx
   *   faceLost 为真时只运行看状态的规则；learning 为假时不更新平时的水平
   * @param {number} now 毫秒
   */
  tick(values, ctx, now) {
    const dt = this.#lastTick === null ? 0 : Math.max(0, now - this.#lastTick);
    this.#lastTick = now;
    const events = this.#orphanExits.splice(0);
    const contributions = this.#orphanReleases.splice(0);
    const status = {};
    if (ctx.learning ?? !ctx.halted) {
      for (const key of new Set(this.#rules.flatMap((r) => r.conditions.map(paramKey)))) this.#rest.push(key, values.get(key), now);
    }

    for (const rule of this.#rules) {
      let st = this.#states.get(rule.id);
      if (!st) this.#states.set(rule.id, (st = newState()));

      const current = rule.conditions.map((c) => values.get(paramKey(c)));
      // 正在做动作时不挪，免得做到一半判定变了。生效太久多半是环境变了、松不开，这时要挪
      const settled = st.phase === 'idle' || st.phase === 'cooldown' || (st.phase === 'active' && now - st.activeAt > STUCK_MS);
      st.shifts = rule.conditions.map((c, i) => {
        const level = rule.adapt ? this.#rest.of(paramKey(c)) : null;
        const from = st.shifts[i] ?? null;
        if (level === null || !settled) return from;
        const want = wantedShift(c, level);
        return from === null ? want : glide(from, want, dt); // 第一次知道平时的水平时直接到位
      });
      st.met = rule.conditions.map((c, i) => testCondition(shifted(c, st.shifts[i] ?? 0), current[i], st.met[i]));
      const steps = st.met.length ? stepsOf(rule) : [() => false];
      const last = steps.length - 1;
      const holds = () => (rule.keepAny ? st.met.some(Boolean) : steps[last](st.met)); // 触发后靠什么保持
      const restart = () => { st.step = 0; st.fresh = true; };
      const runnable = rule.enabled && !ctx.halted && !(ctx.faceLost && !watchesState(rule))
        && (!rule.modelID || rule.modelID === ctx.modelID);

      if (st.phase === 'active') {
        if (!runnable || (!holds() && now - st.activeAt >= rule.minActiveMs)) {
          st.cooldownUntil = now + rule.cooldownMs;
          st.phase = 'cooldown';
          restart();
          events.push({ type: 'exit', rule });
        }
      } else if (!runnable) {
        st.phase = now < st.cooldownUntil ? 'cooldown' : 'idle';
        restart();
      } else if (now < st.cooldownUntil) {
        st.phase = 'cooldown';
      } else {
        if (st.step > 0) {
          // 上一步一直保持着就不算间隔，例如歪着头等张嘴；松开过再满足的不算保持
          st.holding &&= steps[st.step - 1](st.met);
          if (st.holding) st.lastGood = now;
          if (st.phase !== 'arming' && now - st.lastGood > rule.gapMs) restart();
        }
        if (!steps[st.step](st.met)) {
          st.fresh = true;
          st.phase = st.step > 0 ? 'partial' : 'idle';
        } else if (st.fresh) {
          if (st.phase !== 'arming') {
            st.phase = 'arming';
            st.armedAt = now;
          }
          if (now - st.armedAt >= rule.holdMs) {
            if (st.step === last) {
              st.phase = 'active';
              st.activeAt = now;
              events.push({ type: 'enter', rule });
            } else {
              st.step += 1;
              st.fresh = false;
              st.holding = true;
              st.lastGood = now;
              st.phase = 'partial';
            }
          }
        }
      }

      for (const a of rule.actions) {
        if (a.type !== 'param') continue;
        const prev = st.levels.get(a.id) ?? 0;
        const goal = st.phase === 'active' ? 1 : 0;
        const step = a.fadeMs > 0 ? dt / a.fadeMs : 1;
        const level = goal >= prev ? Math.min(goal, prev + step) : Math.max(goal, prev - step);
        st.levels.set(a.id, level);
        // level 刚降到 0 的那一帧也要发出去：停止发送后 VTS 会把旧值保留约一秒，
        // 主动发一次“零影响”的数据才能立刻松手。
        if (level > 0 || prev > 0) contributions.push({ action: a, level });
      }

      status[rule.id] = {
        phase: st.phase,
        step: st.phase === 'active' ? steps.length : st.step,
        steps: steps.length,
        runnable,
        values: current.map((v) => v ?? null),
        met: [...st.met],
        shifts: st.shifts.map((x) => Number((x ?? 0).toFixed(4))),
      };
    }
    return { events, contributions, status };
  }
}

/**
 * 把各规则的参数写入合并成 VTS 注入数据。
 * - 覆盖（set）：同一参数被多条规则写入时，列表里靠上的规则优先。
 * - 叠加（add）：全部相加。
 * @param {Map<string, {custom: boolean, defaultValue: number}>} meta 输入参数信息
 */
export function composeInjections(contributions, meta) {
  const sets = new Map();
  const adds = new Map();
  for (const { action: a, level } of contributions) {
    if (a.mode === 'add') {
      adds.set(a.param, (adds.get(a.param) ?? 0) + a.value * level);
    } else {
      const cur = sets.get(a.param);
      if (!cur || (cur.level === 0 && level > 0)) sets.set(a.param, { value: a.value, level });
    }
  }
  const out = [];
  for (const [id, { value, level }] of sets) {
    const m = meta.get(id);
    if (m?.custom) {
      // 自定义参数通常没有面捕值可以混合，渐变直接在“默认值 → 目标值”之间插值
      out.push({ mode: 'set', id, weight: 1, value: m.defaultValue + (value - m.defaultValue) * level });
    } else {
      out.push({ mode: 'set', id, weight: level, value });
    }
  }
  for (const [id, value] of adds) out.push({ mode: 'add', id, value });
  return out;
}
