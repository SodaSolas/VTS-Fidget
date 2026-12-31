// 条件之间的“并且”“或者”和括号怎么显示。怎么判定见 lib/engine.mjs 的 stepsOf。
import { h } from './dom.js';
import { t } from './i18n.js';

/** 不是参数、只有“是”和“否”的条件。数值由 lib/runtime.mjs 给出 */
export const stateNames = () => ({ FaceLost: t('没有检测到人脸'), FaceFound: t('检测到人脸') });
export const isState = (c) => c.source === 'state';

/** 第 i 条和上一条的关系：and | or。括在一组里的，和组外的关系相反 */
export const joinOf = (rule, i) => ((rule.logic === 'any') !== Boolean(rule.conditions[i].tied) ? 'or' : 'and');
export const joinText = (join) => ({ and: t('并且'), or: t('或者') }[join]);

export const isGrouped = (rule) => rule.logic !== 'sequence' && rule.conditions.some((c) => c.tied);

/** “还剩一条满足就保持”有没有意义：只有一条，或者本来就是任意一条都行时，开不开都一样 */
export const canKeepAny = (rule) => rule.conditions.length > 1 && (rule.logic !== 'any' || isGrouped(rule));

/** 词不变，括号换一边：A 或 (B 且 C) ⇄ (A 或 B) 且 C */
export function moveGroup(rule) {
  rule.logic = rule.logic === 'any' ? 'all' : 'any';
  for (const c of rule.conditions.slice(1)) c.tied = !c.tied;
}

/** 全都括在一起等于没括，这时去掉括号。服务端的 tidyGroups 也会这样整理 */
function tidy(rule) {
  const others = rule.conditions.slice(1);
  if (others.length && others.every((c) => c.tied)) moveGroup(rule);
}

/** 把第 i 条和上一条的关系换成另一种 */
export function switchJoin(rule, i) {
  rule.conditions[i].tied = !rule.conditions[i].tied;
  tidy(rule);
}

/** 移除一条。括号的第一条没了，下一条接着当第一条 */
export function removeCondition(rule, i) {
  const [gone] = rule.conditions.splice(i, 1);
  if (rule.conditions[i] && !gone.tied) rule.conditions[i].tied = false;
  tidy(rule);
}

/**
 * 条件满足以后，参数在 min 到 max 之间怎么变都不会不满足，就是松不开，多半是回差太大。
 * 判定要和 lib/engine.mjs 的 testCondition 一致。
 */
export function neverReleases({ op, value, value2, margin: m, not }, min, max) {
  const [lo, hi] = [value - m, value2 + m]; // 放宽以后的边界
  if (not) {
    const by = Math.max(-m, (value - value2) / 4);
    return {
      gt: max <= value + m, lt: min >= lo, outside: min >= lo && max <= hi,
      between: Math.max(min, value - by) > Math.min(max, value2 + by),
    }[op];
  }
  return {
    gt: min > lo, lt: max < value + m, between: min >= lo && max <= hi,
    outside: Math.max(min, value + m) > Math.min(max, value2 - m),
  }[op];
}

/** 把每条的元素按组包起来，同组的左边画一个括号。els 和 rule.conditions 一一对应 */
export function grouped(rule, els) {
  const groups = [];
  els.forEach((el, i) => {
    if (i > 0 && rule.conditions[i].tied) groups.at(-1).push(el);
    else groups.push([el]);
  });
  return groups.map((g) => {
    if (g.length === 1) return g[0];
    const box = h('div', { class: 'group', label: t('一组') }, g);
    box.setAttribute('role', 'group');
    return box;
  });
}
