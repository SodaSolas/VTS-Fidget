// 可搜索的选择框：页面上看是一段带下划线的字，点开后输入文字筛选。
// 同一时间只会开一个，浮层挂在 body 上，不随规则区重建。

/** 常用参数的中文说明，既显示也参与搜索。没列到的只能按英文名搜。 */
const HINTS = {
  EyeOpenLeft: '左眼睁开', EyeOpenRight: '右眼睁开',
  EyeLeftX: '左眼珠左右', EyeLeftY: '左眼珠上下', EyeRightX: '右眼珠左右', EyeRightY: '右眼珠上下',
  MouthOpen: '张嘴', MouthSmile: '微笑嘴角', MouthX: '嘴左右', TongueOut: '吐舌头', CheekPuff: '鼓脸',
  Brows: '眉毛', BrowLeftY: '左眉高低', BrowRightY: '右眉高低', FaceAngry: '生气',
  FaceAngleX: '左右转头', FaceAngleY: '上下点头', FaceAngleZ: '歪头',
  FacePositionX: '脸左右位置', FacePositionY: '脸上下位置', FacePositionZ: '脸远近',
  MousePositionX: '鼠标左右', MousePositionY: '鼠标上下',
  VoiceVolume: '麦克风音量', VoiceFrequency: '麦克风音高', VoiceSilence: '麦克风静音',
  VoiceVolumePlusMouthOpen: '音量加张嘴', VoiceFrequencyPlusMouthSmile: '音高加微笑',
  HandLeftFound: '检测到左手', HandRightFound: '检测到右手', BothHandsFound: '检测到双手',
  HandDistance: '双手距离', HandLeftOpen: '左手张开', HandRightOpen: '右手张开',
  ParamAngleX: '左右转头', ParamAngleY: '上下点头', ParamAngleZ: '歪头',
  ParamEyeLOpen: '左眼睁开', ParamEyeROpen: '右眼睁开', ParamEyeLSmile: '左眼笑', ParamEyeRSmile: '右眼笑',
  ParamEyeBallX: '眼珠左右', ParamEyeBallY: '眼珠上下',
  ParamMouthOpenY: '张嘴', ParamMouthForm: '嘴型', ParamCheek: '脸红', ParamBreath: '呼吸',
  ParamBodyAngleX: '身体左右转', ParamBodyAngleY: '身体前后', ParamBodyAngleZ: '身体歪斜',
};

export const hintOf = (name) => HINTS[name] ?? '';

const el = (tag, cls, text = '') => Object.assign(document.createElement(tag), { className: cls, textContent: text });
let current = null; // {close}
let onClosed = () => {};

export const pickerIsOpen = () => current !== null;
export const whenPickerCloses = (fn) => { onClosed = fn; };

/**
 * @param {string} value 当前值
 * @param {{group?: string, items: [string, string, string?][]}[]} groups 每项为 [值, 文字, 说明?]
 * @param {{placeholder: string, label: string, cls?: string, missing?: string,
 *          extra?: [string, string], onpick: (value: string, query: string) => void}} opts
 *   missing：当前值不在列表里时显示的文字；extra：固定在底部、不受筛选影响的一项
 */
export function picker(value, groups, opts) {
  const chosen = groups.flatMap((g) => g.items).find(([v]) => v === value);
  const button = el('button', `pick ${opts.cls ?? ''} ${value ? '' : 'todo'}`, value ? chosen?.[1] ?? opts.missing : opts.placeholder);
  button.type = 'button';
  button.setAttribute('aria-label', `${opts.label}：${button.textContent}`);
  button.setAttribute('aria-haspopup', 'listbox');
  button.addEventListener('click', () => open(button, value, groups, opts));
  return button;
}

function open(anchor, value, groups, opts) {
  current?.close();
  const box = el('div', 'picker');
  const input = Object.assign(el('input'), { type: 'text', placeholder: '搜索', autocomplete: 'off', spellcheck: false });
  const list = el('div', 'options');
  list.id = 'picker-options';
  list.setAttribute('role', 'listbox');
  for (const [k, v] of Object.entries({ role: 'combobox', 'aria-expanded': 'true', 'aria-controls': list.id, 'aria-label': `搜索${opts.label}` })) input.setAttribute(k, v);
  box.append(input, list);

  let options = []; // [{value, node}]，只含当前可选的
  let active = -1;

  const setActive = (i, scroll = true) => {
    options[active]?.node.setAttribute('aria-selected', 'false');
    active = i;
    const node = options[i]?.node;
    if (!node) { input.removeAttribute('aria-activedescendant'); return; }
    node.setAttribute('aria-selected', 'true');
    input.setAttribute('aria-activedescendant', node.id);
    if (scroll) node.scrollIntoView({ block: 'nearest' });
  };
  const addOption = ([v, text, hint = hintOf(text)], parent) => {
    const node = el('div', `option${v === value ? ' chosen' : ''}`);
    const i = options.length;
    node.id = `picker-option-${i}`;
    node.setAttribute('role', 'option');
    node.setAttribute('aria-selected', 'false');
    node.append(el('span', '', text), el('small', '', hint));
    node.addEventListener('pointermove', () => { if (active !== i) setActive(i, false); });
    node.addEventListener('click', () => pick(v));
    options.push({ value: v, node });
    parent.append(node);
  };
  const fill = () => {
    const words = input.value.trim().toLowerCase().split(/\s+/).filter(Boolean);
    const hit = ([, text, hint = hintOf(text)]) => {
      const hay = `${text} ${hint}`.toLowerCase();
      return words.every((w) => hay.includes(w));
    };
    options = [];
    active = -1;
    list.replaceChildren();
    for (const g of groups) {
      const items = g.items.filter(hit);
      if (!items.length) continue;
      if (g.group) list.append(el('div', 'group', g.group));
      for (const item of items) addOption(item, list);
    }
    if (!options.length) list.append(el('div', 'none', words.length ? '没有匹配的' : '现在没有可选的'));
    if (opts.extra) addOption(opts.extra, list);
    const at = words.length ? 0 : options.findIndex((o) => o.value === value);
    list.scrollTop = 0;
    setActive(at < 0 ? 0 : at);
  };

  const place = () => {
    if (!anchor.isConnected) { close(); return; }
    const a = anchor.getBoundingClientRect();
    const below = innerHeight - a.bottom - 12;
    const above = a.top - 12;
    const up = below < 260 && above > below;
    box.style.maxHeight = `${Math.min(400, up ? above : below)}px`;
    box.style.left = `${Math.max(8, Math.min(a.left, innerWidth - box.offsetWidth - 8))}px`;
    box.style.top = up ? 'auto' : `${a.bottom + 4}px`;
    box.style.bottom = up ? `${innerHeight - a.top + 4}px` : 'auto';
  };
  const outside = (e) => { if (!box.contains(e.target)) close(); };
  const onScroll = (e) => { if (!box.contains(e.target)) place(); };
  function close() {
    if (current?.close !== close) return;
    current = null;
    box.remove();
    removeEventListener('pointerdown', outside, true);
    removeEventListener('scroll', onScroll, true);
    removeEventListener('resize', place);
    onClosed();
  }
  function pick(v) {
    const query = input.value.trim();
    anchor.focus({ preventScroll: true }); // 先还焦点，重建页面后才能落回原处
    close();
    if (v !== value) opts.onpick(v, query);
  }

  input.addEventListener('input', fill);
  input.addEventListener('keydown', (e) => {
    if (e.isComposing) return; // 输入法选字时的回车和方向键不归我们管
    const n = options.length;
    if (e.key === 'ArrowDown') setActive((active + 1) % n);
    else if (e.key === 'ArrowUp') setActive((active - 1 + n) % n);
    else if (e.key === 'Enter') { if (options[active]) pick(options[active].value); }
    else if (e.key === 'Escape') { anchor.focus({ preventScroll: true }); close(); }
    else if (e.key === 'Tab') { anchor.focus({ preventScroll: true }); close(); return; }
    else return;
    e.preventDefault();
  });

  current = { close };
  document.body.append(box);
  fill();
  place();
  options[active]?.node.scrollIntoView({ block: 'nearest' });
  addEventListener('pointerdown', outside, true);
  addEventListener('scroll', onScroll, true);
  addEventListener('resize', place);
  input.focus({ preventScroll: true });
}
