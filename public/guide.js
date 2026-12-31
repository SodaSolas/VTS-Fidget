// 第一次使用的引导：跟着真实状态走，做成一步才进下一步。
import { h } from './dom.js';
import { t, tr } from './i18n.js';

const steps = () => [t('连上 VTube Studio'), t('做一条规则'), t('选触发什么'), t('做一次看看')];

/**
 * 现在该做第几步，从 0 数；4 表示全做完了。
 * @param {{ready: boolean, rule: object|undefined, issues: string[], fired: boolean}} now rule 是正打开的规则
 */
export function guideStep({ ready, rule, issues, fired }) {
  if (fired && rule) return 4;
  if (!ready) return 0;
  if (!rule) return 1;
  return issues.length ? 2 : 3;
}

/** 每一步的说明 */
export function guideText(step, { conn, gone, recording, rule, noHotkeys, issues, paused, noFace }) {
  if (step === 0) {
    if (gone) return t('插件没有在运行，重新打开 VTS-Fidget 再继续。');
    return rule ? t('和 VTube Studio 断开了，或者还没有载入模型。恢复后会接着刚才的步骤。') : t('照下面做，做到哪一步会自己往下走。');
  }
  if (step === 1) {
    if (recording === 'result') return t('看看三次是不是都认出来了。满意就点“建成规则”，不满意就重录。');
    if (recording) return t('给动作起个名字，然后点“开始录制”，跟着提示做三遍。');
    return t('开着摄像头，就选“示范录制”。没有摄像头，先选“鼠标移到右侧”试试效果。');
  }
  if (step === 2) {
    if (noHotkeys && rule.actions.some((a) => a.type === 'hotkey' && !a.hotkeyID)) {
      return t('这个模型还没有热键。到 VTube Studio 里给它加一个，再点“重新读取”；也可以把下面的“触发热键”换成别的动作。');
    }
    if (rule.conditions.length && rule.conditions.every((c) => c.param) && rule.actions.some((a) => !(a.hotkeyID || a.file || a.param))) return t('在下面“就”那一栏，点粉红色下划线的地方，选条件满足时要触发什么。');
    return t`规则还差一点：${issues.map(tr).join(t('；'))}。`;
  }
  if (step === 3) {
    if (paused) return t('规则现在全部暂停了，点左边的“继续运行”。');
    if (!rule.enabled) return t('这条规则没有启用，在左边的列表里把它勾上。');
    if (noFace) return t('现在没有检测到人脸，规则先暂停了。打开 VTube Studio 的面捕，再做一次动作。');
    return t('现在做一次动作，看模型有没有反应。没反应就看曲线：线要越过阈值，阈值可以直接上下拖。');
  }
  return t('成了，规则已经触发。它在后台一直有效，关掉这个网页也行，双击右下角的托盘图标可以再打开。');
}

/** 顶上那一条：步骤、说明和按钮 */
export function guideBar(step, text, { finish, reload }) {
  return [
    h('ol', {}, steps().map((name, i) => {
      const li = h('li', { class: i < step ? 'done' : i === step ? 'at' : '' }, name);
      if (i === step) li.setAttribute('aria-current', 'step');
      return li;
    })),
    h('div', { class: 'tell' },
      h('p', { role: 'status' }, text),
      h('div', { class: 'row' },
        reload && h('button', { onclick: reload }, t('重新读取')),
        step === 4 ? h('button', { class: 'go', onclick: finish }, t('完成')) : h('button', { class: 'text', onclick: finish }, t('跳过引导')))),
  ];
}

/** 还没连上时占满右侧的说明 */
export function connectView({ conn, port, reconnect, settings }) {
  const at = { offline: 0, connecting: 0, approval: 1, denied: 1, ready: 2 }[conn];
  const rows = [
    [t('打开插件 API'), [t`启动 VTube Studio，在它的设置里找到插件那一栏，打开 API 开关。端口要和这里一样，现在是 ${port}。`],
      h('button', { onclick: settings }, t('改端口'))],
    [t('点“允许”'), conn === 'denied' ? [t('刚才被拒绝了。点“重新连接”，再到 VTube Studio 的弹窗里点“允许”。')] : [t('VTube Studio 会弹窗，问要不要让 VTS-Fidget 连接。只问这一次。')],
      conn === 'denied' && h('button', { class: 'go', onclick: reconnect }, t('重新连接'))],
    [t('载入模型'), [t('在 VTube Studio 里选一个模型，规则要用到它的热键和参数。')]],
  ];
  return h('div', { class: 'start connect' },
    h('h2', {}, t('先连上 VTube Studio')),
    h('p', {}, t('VTS-Fidget 盯着模型的参数，做出某个动作时替你按热键、开表情。这些都要通过 VTube Studio 来做。')),
    h('ol', {}, rows.map(([title, text, button], i) => h('li', { class: i < at ? 'done' : i === at ? 'at' : '' },
      h('b', {}, title), h('span', {}, i < at ? t('好了') : text), i === at && button))));
}
