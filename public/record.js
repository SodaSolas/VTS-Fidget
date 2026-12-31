// 示范录制：准备 → 跟着提示做三遍 → 看结果并采用。
import { call, h } from './dom.js';
import { dragThreshold, plotSpans, plotValue } from './plot.js';
import { hintOf } from './picker.js';
import { t, tr } from './i18n.js';

const opText = (op) => (op === 'gt' ? t('大于') : t('小于'));
const MAX_PICKED = 3;

/**
 * @param {{name: string, ruleId: string|null}} target ruleId 为空时新建规则
 * @param {{render: () => void, close: () => void, apply: (target, found) => void,
 *          track: (draw: () => void) => void, toast: (text: string) => void, status: () => object}} app
 */
export function createRecorder(target, app) {
  let stage = 'setup';
  let error = '';
  let sound = true;
  let audio = null;
  let demo = null;
  let found = null;

  const beep = (hz) => {
    if (!sound || !audio) return;
    const osc = audio.createOscillator();
    const gain = audio.createGain();
    osc.frequency.value = hz;
    gain.gain.setValueAtTime(0.12, audio.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.001, audio.currentTime + 0.22);
    osc.connect(gain).connect(audio.destination);
    osc.start();
    osc.stop(audio.currentTime + 0.25);
  };

  async function start() {
    error = '';
    if (sound) { audio ??= new AudioContext(); audio.resume(); }
    try { await call('POST', '/api/demo/start'); } catch (err) { error = err.message; app.render(); }
  }

  function setup() {
    const name = h('input', { value: target.name, maxLength: 60, placeholder: t('例如：左眼 wink'), id: 'demo-name', oninput: () => { target.name = name.value; } });
    const tone = h('input', { type: 'checkbox', checked: sound, onchange: () => { sound = tone.checked; } });
    const s = app.status();
    return h('div', { class: 'start demo' },
      h('h2', {}, t('示范录制')),
      h('p', {}, t('大约 19 秒。先放松几秒，照常说话、眨眼，让它知道什么不算；再跟着提示把动作做三遍。录的时候所有规则暂停。')),
      h('label', { class: 'field' }, t('动作名称'), name),
      h('label', { class: 'tick' }, tone, t('播放提示音（闭眼的动作用得上）')),
      s.face === false && h('p', { class: 'note' }, t('现在没有检测到人脸。录鼠标、麦克风之类的动作没问题，录表情要先打开面捕。')),
      h('p', { class: 'error' }, error),
      h('div', { class: 'row' },
        h('button', { class: 'go', disabled: !s.ready, onclick: start }, s.ready ? t('开始录制') : t('还没连上模型')),
        h('button', { onclick: app.close }, t('返回'))));
  }

  function running() {
    const { timeline, startedAt } = demo;
    const total = timeline.at(-1).to;
    const cue = h('h2');
    const count = h('div', { class: 'count' });
    const head = h('i', { class: 'head' });
    const strip = h('div', { class: 'strip' }, timeline.filter((s) => s.kind === 'act').map((s) => {
      const b = h('span');
      b.style.left = `${(s.from / total) * 100}%`;
      b.style.width = `${((s.to - s.from) / total) * 100}%`;
      return b;
    }), head);
    const view = h('div', { class: 'cue', role: 'status' }, cue, count, strip,
      h('button', { onclick: () => { call('POST', '/api/demo/cancel'); stage = 'setup'; app.render(); } }, t('取消')));
    let at = -1;
    app.track(() => {
      const ms = Date.now() - startedAt;
      const i = Math.max(0, timeline.findIndex((s) => ms < s.to));
      const seg = timeline[i];
      if (i !== at) {
        if (at >= 0 && seg.kind === 'act') beep(880);
        if (at >= 0 && timeline[at].kind === 'act') beep(440);
        at = i;
        cue.textContent = { settle: t('准备'), act: t`做“${target.name || t('动作')}”，保持住`, rest: i === 1 ? t('放松，照常说话、眨眼') : t('松开') }[seg.kind];
        view.classList.toggle('act', seg.kind === 'act');
      }
      count.textContent = ms > total ? t('正在分析') : Math.max(1, Math.ceil((seg.to - ms) / 1000));
      head.style.left = `${Math.min(100, (ms / total) * 100)}%`;
    });
    return view;
  }

  let evalSeq = 0;
  async function rescore() {
    const conditions = found.candidates.filter((c) => c.picked).map((c) => c.condition);
    if (!conditions.length) return;
    const seq = ++evalSeq;
    try {
      const r = await call('POST', '/api/demo/evaluate', { conditions });
      if (seq !== evalSeq || stage !== 'result') return;
      Object.assign(found, r);
      app.render();
    } catch (err) { app.toast(err.message); }
  }

  function result() {
    const total = demo.timeline.at(-1).to;
    const shades = demo.timeline.filter((s) => s.kind === 'act').map((s) => [s.from / total, s.to / total]);
    const picked = found.candidates.filter((c) => c.picked);
    const good = found.hits === found.total && found.falses === 0;
    const verdict = !picked.length ? t('至少勾选一个参数。')
      : good ? t`${found.total} 次都认出来了，放松时没有误触。`
        : t`${found.total} 次里认出 ${found.hits} 次，${found.falses ? t`误触 ${found.falses} 次` : t('没有误触')}。`;

    const rows = found.candidates.map((c) => {
      const { condition } = c;
      const value = h('b', {}, String(condition.value));
      const box = h('input', {
        type: 'checkbox', checked: c.picked, disabled: !c.picked && picked.length >= MAX_PICKED,
        onchange: () => { c.picked = box.checked; app.render(); rescore(); },
      });
      const canvas = h('canvas');
      const range = [Math.min(c.min, condition.value), Math.max(c.max, condition.value)];
      const points = found.times.map((ms, i) => [ms / total, c.curve[i]]);
      app.track(() => plotValue(canvas, condition, range, points, shades));
      dragThreshold(canvas, condition, range, { onmove: (_, v) => { value.textContent = String(v); }, ondone: rescore });
      return h('div', { class: `track${c.picked ? '' : ' off'}` },
        h('label', { class: 'pickline' }, box,
          h('span', {}, h('span', { class: 'param' }, condition.param), ` ${opText(condition.op)} `, value,
            h('small', {}, c.kind === 'guard' ? t`${hintOf(condition.param)}，这边要保持不动` : hintOf(condition.param)))),
        canvas, h('span'));
    });
    const outcome = h('canvas');
    app.track(() => plotSpans(outcome, picked.length ? found.spans.map((s) => [s.from / total, s.to / total, s.ok ? 'active' : 'wrong']) : [], shades));

    return h('div', { class: 'rule demo-result' },
      h('div', { class: 'title' }, h('h2', {}, target.name || t('新动作'))),
      h('p', { class: 'verdict' }, h('strong', {}, verdict), good ? '' : t(' 勾选别的参数或拖动阈值线试试，还不行就重录。')),
      h('section', {}, rows,
        h('div', { class: 'track result' }, h('strong', {}, found.holdMs ? t`触发，需持续 ${found.holdMs} 毫秒` : t('触发，按下就算')), outcome, h('span')),
        h('div', { class: 'axis' }, h('span', {}, t('有底色的是你做动作的时段，空心框是误触')))),
      h('div', { class: 'row' },
        h('button', { class: 'go', disabled: !picked.length, onclick: () => app.apply(target, { conditions: picked.map((c) => c.condition), holdMs: found.holdMs, button: found.button }) },
          target.ruleId ? t('用到这条规则') : t('建成规则')),
        h('button', { onclick: () => { stage = 'setup'; app.render(); } }, t('重录')),
        h('button', { onclick: app.close }, t('不要了'))));
  }

  return {
    get stage() { return stage; },
    view: () => ({ setup, running, result }[stage]()),
    count: () => (stage === 'result' ? found.candidates.length : 1),
    /** 服务端推来的录制状态 */
    update(next) {
      demo = next;
      if (next.phase === 'recording') stage = 'running';
      else if (next.phase === 'done' && stage === 'running') { stage = 'result'; found = structuredClone(next.result); beep(660); }
      else if (next.phase === 'failed' && stage === 'running') { stage = 'setup'; error = tr(next.error); }
      else return;
      app.render();
    },
    dispose() {
      if (stage === 'running') call('POST', '/api/demo/cancel').catch(() => {});
      audio?.close();
    },
  };
}
