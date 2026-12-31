// 最近几分钟的参数录像，以及用真正的规则引擎在录像上回放。
import { Engine, paramKey } from './engine.mjs';

const GAP_MS = 1000; // 采样中断超过这么久，前后就不能当成连续的

export class History {
  #index = new Map(); // 参数键 → 列号
  #rows = [];         // {t, v: Float32Array}
  #head = 0;

  constructor(spanMs = 5 * 60 * 1000) { this.spanMs = spanMs; }

  clear() { this.#index = new Map(); this.#rows = []; this.#head = 0; }

  push(t, values) {
    for (const key of values.keys()) if (!this.#index.has(key)) this.#index.set(key, this.#index.size);
    const v = new Float32Array(this.#index.size).fill(NaN);
    for (const [key, x] of values) v[this.#index.get(key)] = x;
    this.#rows.push({ t, v });
    while (t - this.#rows[this.#head].t > this.spanMs) this.#head += 1;
    if (this.#head > 2000) { this.#rows = this.#rows.slice(this.#head); this.#head = 0; }
  }

  slice(from = -Infinity, to = Infinity) {
    const rows = this.#rows.slice(this.#head).filter((r) => r.t >= from && r.t <= to);
    return { index: new Map(this.#index), rows };
  }
}

/** 把按列存的录像（日志里的格式，没有数据的地方是 null）还原成 History.slice 的样子 */
export function fromColumns({ times, columns }) {
  const keys = Object.keys(columns);
  return {
    index: new Map(keys.map((key, i) => [key, i])),
    rows: times.map((t, i) => ({ t, v: Float32Array.from(keys, (key) => columns[key][i] ?? NaN) })),
  };
}

/** @returns {{from: number, to: number, spans: [number, number][]}} spans 是规则生效的各个时段 */
export function replay(rule, { index, rows }) {
  if (!rows.length) return { from: 0, to: 0, spans: [] };
  const engine = new Engine();
  engine.setRules([{ ...rule, enabled: true, modelID: '', actions: [] }]);
  const cols = [...new Set(rule.conditions.map(paramKey))].map((key) => [key, index.get(key)]);
  const values = new Map();
  if (rule.adapt) {
    const span = rows.at(-1).t - rows[0].t + 1;
    for (const { t, v } of rows) for (const [key, col] of cols) engine.prime(key, v[col], t - rows[0].t - span);
  }
  const spans = [];
  let open = null;
  let last = rows[0].t;
  const close = (t) => { if (open !== null) { spans.push([open, t]); open = null; } };
  for (const { t, v } of rows) {
    if (t - last > GAP_MS) { engine.reset(); close(last); }
    last = t;
    for (const [key, col] of cols) values.set(key, v[col]);
    // 引擎的时间要从 0 开始往后走，日志里的录像却是负数
    for (const ev of engine.tick(values, { modelID: '', halted: false }, t - rows[0].t).events) {
      if (ev.type === 'enter') open = t;
      else close(t);
    }
  }
  close(last);
  return { from: rows[0].t, to: last, spans };
}
