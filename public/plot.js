// 画图与拖动阈值。横坐标一律用 0~1 的比例，由调用方换算时间。
import { t } from './i18n.js';

import { h } from './dom.js';

const PAD = 6;
export const colors = {};
export function readColors() {
  const probe = document.body.appendChild(h('i'));
  for (const name of ['ink', 'soft', 'line', 'hit', 'zone', 'shade']) {
    probe.style.color = `var(--${name})`;
    colors[name] = getComputedStyle(probe).color;
  }
  colors.num = getComputedStyle(document.documentElement).getPropertyValue('--num');
  probe.remove();
}

export const isRange = (c) => c.op === 'between' || c.op === 'outside';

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

/**
 * @param {[number, number|null][]} points [横向比例, 数值]
 * @param {[number, number][]} shades 需要衬底标出的时段（示范动作）
 */
export function plotValue(canvas, c, [lo, hi], points, shades = []) {
  const [g, w, hgt] = prepare(canvas);
  const y = (v) => hgt - PAD - ((Math.min(hi, Math.max(lo, v)) - lo) / (hi - lo)) * (hgt - PAD * 2);
  g.fillStyle = colors.shade;
  for (const [a, b] of shades) g.fillRect(a * w, 0, (b - a) * w, hgt);
  const op = c.not ? { gt: 'lt', lt: 'gt', between: 'outside', outside: 'between' }[c.op] : c.op; // 底色标在算满足的那一侧
  const bands = {
    gt: [[c.value, null]], lt: [[null, c.value]],
    between: [[c.value, c.value2]], outside: [[null, c.value], [c.value2, null]],
  }[op];
  g.fillStyle = colors.zone;
  if (shades.length) g.globalAlpha = 0.6; // 让衬底透出来
  for (const [a, b] of bands) {
    const top = b === null ? 0 : y(b);
    g.fillRect(0, top, w, (a === null ? hgt : y(a)) - top);
  }
  g.globalAlpha = 1;
  g.fillStyle = colors.hit;
  for (const v of isRange(c) ? [c.value, c.value2] : [c.value]) g.fillRect(0, Math.round(y(v)) - 0.5, w, 1);

  g.strokeStyle = colors.ink;
  g.lineWidth = 1.75;
  g.lineJoin = 'round';
  g.beginPath();
  let pen = false;
  for (const [x, v] of points) {
    if (typeof v !== 'number') { pen = false; continue; }
    if (pen) g.lineTo(x * w, y(v));
    else g.moveTo(x * w, y(v));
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

/** 自动适应把阈值挪了多少，画线和判定都按挪过的来 */
export const shifted = (c, by) => (by ? { ...c, value: c.value + by, value2: c.value2 + by } : c);

/** 挪过以后实际用的阈值，写在条件旁边；没怎么挪就是空的 */
export function shiftedText(c, by) {
  if (Math.abs(by) < 0.01) return '';
  const now = shifted(c, by);
  return t`现在按 ${[now.value, ...(isRange(c) ? [now.value2] : [])].map((v) => v.toFixed(2)).join('~')} 算`;
}

/** @param {[number, number, 'active'|'arming'|'wrong'][]} spans */
export function plotSpans(canvas, spans, shades = []) {
  const [g, w, hgt] = prepare(canvas);
  g.fillStyle = colors.shade;
  for (const [a, b] of shades) g.fillRect(a * w, 0, (b - a) * w, hgt);
  g.fillStyle = colors.line;
  g.fillRect(0, hgt / 2 - 0.5, w, 1);
  for (const [a, b, kind] of spans) {
    const tall = kind === 'arming' ? 5 : hgt - 18;
    const width = Math.max(2, (b - a) * w);
    g.fillStyle = kind === 'active' ? colors.hit : colors.soft;
    if (kind === 'wrong') {
      g.strokeStyle = colors.ink;
      g.lineWidth = 1.5;
      g.strokeRect(a * w + 0.75, (hgt - tall) / 2 + 0.75, Math.max(3, width - 1.5), tall - 1.5);
    } else g.fillRect(a * w, (hgt - tall) / 2, width, tall);
  }
}

/** 在曲线上上下拖动改阈值。过程中调用 onmove，松手调用 ondone。 */
export function dragThreshold(canvas, c, [lo, hi], { onmove, ondone }) {
  let dragging = null;
  const valueAt = (e) => {
    const box = canvas.getBoundingClientRect();
    const part = 1 - (e.clientY - box.top - PAD) / (box.height - PAD * 2);
    const v = lo + Math.min(1, Math.max(0, part)) * (hi - lo);
    return Number(v.toFixed(Math.max(0, 2 - Math.floor(Math.log10(hi - lo)))));
  };
  const move = (e) => {
    let v = valueAt(e);
    if (isRange(c)) v = dragging === 'value' ? Math.min(v, c.value2) : Math.max(v, c.value);
    c[dragging] = v;
    onmove(dragging, v);
  };
  canvas.title = t('上下拖动，调整阈值');
  canvas.addEventListener('pointerdown', (e) => {
    const v = valueAt(e);
    dragging = isRange(c) && Math.abs(v - c.value2) < Math.abs(v - c.value) ? 'value2' : 'value';
    canvas.setPointerCapture(e.pointerId);
    move(e);
  });
  canvas.addEventListener('pointermove', (e) => { if (dragging) move(e); });
  for (const type of ['pointerup', 'pointercancel']) {
    canvas.addEventListener(type, () => { if (dragging) { dragging = null; ondone(); } });
  }
}
