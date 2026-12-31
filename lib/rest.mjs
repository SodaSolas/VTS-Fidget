// 自动适应：估计每个参数“平时”在哪，灯光、坐姿变了就把阈值跟着挪一点。只做计算，时间由外部传入。
const SAMPLE_MS = 200;
const SPAN_MS = 120_000;   // 看最近两分钟
const ENOUGH_MS = 20_000;  // 攒够这么久才算数
const REFRESH_MS = 1000;
const MAX_PART = 0.5;      // 最多挪到“平时”和阈值距离的一半，再怎么变也不会挪过头
const GLIDE_MS = 8000;     // 慢慢挪过去，不会突然跳一下

const median = (list) => Float64Array.from(list).sort()[Math.floor(list.length / 2)];

/** 头转动时，动作会跟着起点一起平移；眼睛、嘴、眉毛两头固定，起点变了，动作到位时的数值变得少 */
const follow = (name) => (/Angle|Position/.test(name) ? 1 : 0.5);

export class RestLevels {
  #seen = new Map(); // 参数键 → {t: [], v: [], level, at}

  /** 每次检测都喂，只留够用的。人脸丢失时的数值不能算，由调用的人决定喂不喂 */
  push(key, value, now) {
    if (!Number.isFinite(value)) return;
    let s = this.#seen.get(key);
    if (!s) this.#seen.set(key, (s = { t: [], v: [], level: null, at: -Infinity }));
    if (s.t.length && now - s.t.at(-1) < SAMPLE_MS) return;
    s.t.push(now);
    s.v.push(value);
    let old = 0;
    while (now - s.t[old] > SPAN_MS) old += 1;
    if (old) { s.t.splice(0, old); s.v.splice(0, old); }
    // 按实际攒到的时间算，中断过的不算在内
    if (now - s.at >= REFRESH_MS && s.t.length * SAMPLE_MS >= ENOUGH_MS) {
      s.level = median(s.v);
      s.at = now;
    }
  }

  /** 平时的水平；还没攒够就是 null */
  of(key) { return this.#seen.get(key)?.level ?? null; }
}

/** 这个条件的阈值该挪多少。rest 是定阈值时平时的水平 */
export function wantedShift(c, level) {
  if (level === null || !Number.isFinite(c.rest)) return 0;
  const edges = c.op === 'between' || c.op === 'outside' ? [c.value, c.value2] : [c.value];
  const limit = MAX_PART * Math.min(...edges.map((v) => Math.abs(v - c.rest)));
  return Math.min(limit, Math.max(-limit, (level - c.rest) * follow(c.param)));
}

export const glide = (from, to, dt) => to + (from - to) * Math.exp(-dt / GLIDE_MS);
export const shifted = (c, by) => (by ? { ...c, value: c.value + by, value2: c.value2 + by } : c);
