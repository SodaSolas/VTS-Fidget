// 把 VTS 客户端和规则引擎接起来：轮询参数 → 判定 → 执行动作。
import { EventEmitter } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { Engine, composeInjections, paramKey } from './engine.mjs';
import { ruleProblems } from './config.mjs';
import { History, replay } from './history.mjs';
import { buildTimeline, evaluate, learn } from './learn.mjs';
import { ERR, VtsClient } from './vts.mjs';

const FACE_EVERY_MS = 300;
const FACE_PARAMS = ['FaceAngleX', 'FaceAngleY', 'FaceAngleZ', 'EyeOpenLeft', 'EyeOpenRight', 'MouthOpen'];
const FED_MS = 3000;
const CATALOG_EVERY_MS = 4000;
const LIVE2D_IDLE_EVERY_MS = 1000;
const REST_EVERY_MS = 5000;
const TEST_MS = 1500;
const EXIT_RETRY_MS = 500;
const EXIT_RETRIES = 14; // 热键冷却的说法不一（5 帧或 5 秒），按较长的留足余量

export class Runtime extends EventEmitter {
  status = {};
  model = { loaded: false, id: '', name: '' };
  faceFound = null;
  /** 供界面选择用：参数、热键、表情 */
  catalog = { input: [], live2d: [], hotkeys: [], expressions: [], items: [] };
  /** 示范录制的进度与结果，phase: idle | recording | done | failed */
  demo = { phase: 'idle' };

  #engine = new Engine();
  #running = false;
  #loopDone = Promise.resolve();
  #live2dValues = new Map();
  #inputMeta = new Map();
  // 从没见过人脸就不算“丢失”：只用鼠标/麦克风，或由其他软件经 API 喂数据时，
  // VTS 会一直回答没有人脸（真机确认过，注入时带 faceFound: true 也一样）。
  #faceSeen = false;
  #facePose = '';
  #faceMovedAt = -Infinity;
  #nextFace = 0;
  #nextCatalog = 0;
  #nextLive2d = 0;
  #nextRest = 0;
  #chains = new Map(); // actionId → 上一次执行的 Promise，保证同一动作的进入/退出严格按顺序
  #owed = new Map();   // actionId → 已打开、还没关掉的表情
  #lastWarn = new Map();
  #catalogJson = '';
  #history = new History();
  #demoStart = 0;
  #demoRecording = null;
  #itemFilesStale = true;

  constructor(config, store, { timeline = buildTimeline() } = {}) {
    super();
    this.timeline = timeline;
    this.store = store;
    this.vts = new VtsClient({
      getUrl: () => `ws://${this.config.host}:${this.config.port}`,
      loadToken: () => store.loadToken(),
      saveToken: (t) => store.saveToken(t),
    });
    this.vts.on('state', (s) => this.#onVtsState(s));
    this.vts.on('problem', (m) => this.#warn('vts', m));
    this.setConfig(config);
  }

  /** 开了自动适应、又不知道定阈值时平时在哪的条件，补上现在的水平。返回有没有补 */
  #fillRest(rules) {
    let filled = false;
    for (const c of rules.filter((r) => r.adapt).flatMap((r) => r.conditions)) {
      if (c.rest !== null || !c.param || c.source === 'state') continue;
      c.rest = this.#engine.restOf(paramKey(c));
      filled ||= c.rest !== null;
    }
    return filled;
  }

  setConfig(config) {
    this.#fillRest(config.rules);
    const moved = this.config && (this.config.port !== config.port || this.config.host !== config.host);
    this.config = config;
    this.problems = Object.fromEntries(config.rules.map((r) => [r.id, ruleProblems(r)]));
    this.#engine.setRules(config.rules.map((r) => (
      this.problems[r.id].length ? { ...r, enabled: false } : r
    )));
    if (moved && this.#running) this.vts.reconnect();
  }

  start() {
    this.#running = true;
    this.vts.start();
    this.#loopDone = this.#loop();
  }

  async stop() {
    this.#running = false;
    await this.#loopDone;
    if (this.vts.state === 'ready') await this.#closeOwed(2000);
    this.vts.stop();
  }

  /** 导出日志用。ranges 是最近几分钟每个参数的 [最小, 最大, 现在]；traces 是规则用到的参数最近一分钟的录像，拿回去能重放 */
  recent() {
    const { index, rows } = this.#history.slice();
    if (!rows.length) return { ranges: {}, traces: {} };
    const round = (x) => (Number.isFinite(x) ? Number(x.toFixed(3)) : null);
    const ranges = {};
    for (const [key, col] of index) {
      const seen = rows.map((r) => r.v[col]).filter(Number.isFinite);
      if (seen.length) ranges[key] = [seen.reduce((a, b) => Math.min(a, b)), seen.reduce((a, b) => Math.max(a, b)), seen.at(-1)].map(round);
    }
    const last = rows.at(-1).t;
    const minute = rows.filter((r) => last - r.t <= 60000);
    const used = new Set(this.config.rules.flatMap((r) => r.conditions.filter((c) => c.param).map(paramKey)));
    const traces = { ms: minute.map((r) => Math.round(r.t - last)).join(' ') };
    for (const key of used) if (index.has(key)) traces[key] = minute.map((r) => round(r.v[index.get(key)]) ?? '-').join(' ');
    return { seconds: Math.round((last - rows[0].t) / 1000), checksPerSecond: round((1000 * (minute.length - 1)) / Math.max(1, last - minute[0].t)), ranges, traces };
  }

  log(level, text) {
    this.emit('log', { at: Date.now(), level, text });
  }

  /** 同样的警告 5 秒内只记一次，否则每帧一条会把日志刷满。 */
  #warn(key, text) {
    const now = Date.now();
    const last = this.#lastWarn.get(key);
    if (last && last.text === text && now - last.at < 5000) return;
    this.#lastWarn.set(key, { text, at: now });
    this.log('warn', text);
  }

  #onVtsState(state) {
    if (state === 'ready') {
      this.#nextFace = this.#nextCatalog = this.#nextLive2d = 0;
      this.#itemFilesStale = true;
      this.log('info', '已连接 VTube Studio');
    } else if (state === 'approval') {
      this.log('info', '请在 VTube Studio 弹窗里点“允许”');
    } else if (state === 'denied') {
      this.log('warn', '授权被拒绝，点“重新连接”可以再次请求');
    } else if (state === 'offline') {
      if (this.model.loaded || this.faceFound !== null) this.log('warn', '与 VTube Studio 的连接断开');
      this.#engine.reset();
      this.#failDemo('录制时与 VTube Studio 的连接断开了，请重录一次。');
      this.status = {};
      this.faceFound = null;
      this.#faceSeen = false;
      this.#facePose = '';
      this.#faceMovedAt = -Infinity;
      this.model = { loaded: false, id: '', name: '' };
    }
    this.emit('state');
  }

  async #loop() {
    let next = performance.now();
    while (this.#running) {
      if (this.vts.state === 'ready') {
        try {
          await this.#step();
        } catch (err) {
          if (this.vts.state === 'ready') this.#warn('poll', `读取参数失败：${err.message}`);
        }
      }
      // 按固定节拍排下一次，而不是“做完再等一个间隔”：Windows 定时器颗粒约 15 毫秒，误差会一直累积
      next = Math.max(next + 1000 / this.config.pollHz, performance.now());
      await sleep(Math.max(1, next - performance.now()));
    }
  }

  async #step() {
    const now = performance.now();
    const watchesLive2d = this.config.rules.some((r) => r.conditions.some((c) => c.source === 'live2d'));
    const wantLive2d = this.model.loaded && (watchesLive2d || now >= this.#nextLive2d);
    const wantFace = now >= this.#nextFace;

    const [input, live2d, face] = await Promise.all([
      this.vts.request('InputParameterListRequest'),
      wantLive2d ? this.vts.request('Live2DParameterListRequest') : null,
      wantFace ? this.vts.request('FaceFoundRequest') : null,
    ]);

    if (face) {
      this.faceFound = face.found === true;
      if (this.faceFound) this.#faceSeen = true;
      this.#nextFace = now + FACE_EVERY_MS;
    }
    this.#onModel(input);

    const values = new Map();
    this.#inputMeta.clear();
    for (const [items, custom] of [[input.defaultParameters, false], [input.customParameters, true]]) {
      for (const p of items ?? []) {
        values.set(`input:${p.name}`, p.value);
        this.#inputMeta.set(p.name, { custom, defaultValue: p.defaultValue ?? 0, min: p.min, max: p.max });
      }
    }
    if (live2d && live2d.modelID === this.model.id) {
      this.#live2dValues = new Map((live2d.parameters ?? []).map((p) => [`live2d:${p.name}`, p.value]));
      if (!this.catalog.live2d.length) this.#nextCatalog = 0;
      this.catalog.live2d = (live2d.parameters ?? []).map(({ name, min, max }) => ({ name, min, max }));
      this.#nextLive2d = now + LIVE2D_IDLE_EVERY_MS;
    }
    for (const [k, v] of this.#live2dValues) values.set(k, v);
    if (this.faceFound !== null) {
      const lost = !this.faceFound && !this.#fedByOthers(values, now);
      values.set('state:FaceLost', lost ? 1 : 0);
      values.set('state:FaceFound', lost ? 0 : 1);
    }
    this.#history.push(now, values);
    if (this.demo.phase === 'recording' && now - this.#demoStart > this.timeline.at(-1).to) this.#finishDemo();

    if (now >= this.#nextCatalog) {
      this.#nextCatalog = now + CATALOG_EVERY_MS;
      this.refreshCatalog().catch((err) => this.#warn('catalog', `读取热键和表情失败：${err.message}`));
    }

    const halted = this.config.paused || !this.model.loaded || this.demo.phase === 'recording';
    const gone = this.#faceSeen && !this.faceFound;
    const ctx = {
      modelID: this.model.id, halted, faceLost: this.config.pauseWhenFaceLost && gone,
      learning: this.model.loaded && this.demo.phase !== 'recording' && !gone,
    };
    const { events, contributions, status } = this.#engine.tick(values, ctx, now);
    this.status = status;
    for (const ev of events) this.#dispatch(ev);
    await this.#inject(composeInjections(contributions, this.#inputMeta));
    this.emit('tick');
    if (now >= this.#nextRest) {
      this.#nextRest = now + REST_EVERY_MS;
      if (this.#fillRest(this.config.rules)) this.emit('rest');
    }
  }

  /**
   * 由其他软件经 API 喂面捕时，VTS 也说没有人脸，但脸的参数一直在动，不能当成没有人。
   * VTS 自己检测到过人脸就只听它的。规则自己写入的参数不看。
   */
  #fedByOthers(values, now) {
    if (this.#faceSeen) return false;
    const written = new Set(this.config.rules.flatMap((r) => r.actions).map((a) => a.param));
    const pose = FACE_PARAMS.filter((p) => !written.has(p)).map((p) => values.get(`input:${p}`)).join();
    if (this.#facePose && pose !== this.#facePose) this.#faceMovedAt = now;
    this.#facePose = pose;
    return now - this.#faceMovedAt < FED_MS;
  }

  #onModel({ modelLoaded, modelID, modelName }) {
    const id = modelLoaded ? modelID : '';
    if (id === this.model.id && modelLoaded === this.model.loaded) return;
    this.model = { loaded: modelLoaded === true, id, name: modelLoaded ? modelName : '' };
    this.#engine.reset();
    this.#failDemo('录制时换了模型，请重录一次。');
    this.#history.clear();
    this.#live2dValues.clear();
    this.catalog.live2d = [];
    this.#nextCatalog = 0;
    this.#nextLive2d = 0;
    // 断线重连后若还是同一个模型，把断线前打开的表情关掉；换了模型就不用管了
    // 道具不属于模型，换模型后仍在场景里，要照常收走
    for (const [key, o] of this.#owed) if (o.modelID !== id && o.action.type !== 'item') this.#owed.delete(key);
    if (id) this.#closeOwed();
    this.log('info', modelLoaded ? `当前模型：${modelName}` : '当前没有加载模型');
    this.emit('state');
  }

  // ---------- 示范录制与回放 ----------
  #setDemo(demo) {
    this.demo = demo;
    this.emit('demo');
  }

  startDemo() {
    if (this.vts.state !== 'ready') throw new Error('还没连上 VTube Studio');
    if (!this.model.loaded) throw new Error('VTube Studio 里还没有加载模型');
    this.#demoStart = performance.now();
    this.#setDemo({ phase: 'recording', timeline: this.timeline, startedAt: Date.now() });
  }

  cancelDemo() { this.#setDemo({ phase: 'idle' }); }

  #failDemo(error) {
    if (this.demo.phase === 'recording') this.#setDemo({ phase: 'failed', error });
  }

  #finishDemo() {
    this.#demoRecording = this.#history.slice(this.#demoStart);
    try {
      const result = learn(this.#demoRecording, this.#demoStart, this.timeline, this.#inputMeta);
      if (result.ok) this.#setDemo({ phase: 'done', timeline: this.timeline, result });
      else this.#setDemo({ phase: 'failed', error: result.reason });
    } catch (err) {
      this.#setDemo({ phase: 'failed', error: `分析录像时出错：${err.message}` });
    }
  }

  /** 用户在结果页改了条件后，在同一段录像上重新打分。 */
  evaluateDemo(conditions) {
    if (!this.#demoRecording) throw new Error('还没有录像');
    return evaluate(conditions, this.#demoRecording, this.#demoStart, this.timeline);
  }

  /** 规则放在最近几分钟的录像上会触发几次。时间以“多少毫秒以前”表示。 */
  replayRule(rule) {
    const { from, to, spans } = replay(rule, this.#history.slice());
    return { length: to - from, spans: spans.map(([a, b]) => [to - a, to - b]) };
  }

  // ---------- 供界面选择的列表 ----------
  async #loadItemFiles() {
    // 读取道具列表会让 VTS 卡一下，所以只在连接后和用户要求时各读一次
    this.#itemFilesStale = false;
    try {
      const r = await this.vts.request('ItemListRequest', {
        includeAvailableSpots: false, includeItemInstancesInScene: false, includeAvailableItemFiles: true,
      }, 20_000);
      this.catalog.items = (r.availableItemFiles ?? []).map(({ fileName, type }) => ({ file: fileName, type }));
    } catch (err) {
      this.#warn('items', `读取道具列表失败：${err.message}`);
    }
  }

  reloadCatalog() {
    this.#itemFilesStale = true;
    return this.refreshCatalog();
  }

  async refreshCatalog() {
    const loaded = this.model.loaded;
    if (this.#itemFilesStale) await this.#loadItemFiles();
    const [hk, ex] = await Promise.all([
      loaded ? this.vts.request('HotkeysInCurrentModelRequest') : {},
      loaded ? this.vts.request('ExpressionStateRequest', { details: false }) : {},
    ]);
    this.catalog.hotkeys = (hk.availableHotkeys ?? []).map(({ name, type, hotkeyID, file }) => (
      { id: hotkeyID, name: name || file || type, type }
    ));
    this.catalog.expressions = (ex.expressions ?? []).map(({ name, file }) => ({ name, file }));
    this.catalog.input = [...this.#inputMeta].map(([name, m]) => (
      { name, custom: m.custom, min: m.min, max: m.max }
    ));
    const json = JSON.stringify(this.catalog);
    if (json !== this.#catalogJson) {
      this.#catalogJson = json;
      this.emit('catalog');
    }
  }

  async #inject(items) {
    // 逐个参数发送：其中一个被别的插件占用时，不影响其余参数
    await Promise.all(items.map(async ({ mode, ...value }) => {
      try {
        await this.vts.request('InjectParameterDataRequest', { mode, parameterValues: [value] });
      } catch (err) {
        this.#warn(`inject:${value.id}`, `写入参数 ${value.id} 失败：${err.message}`);
      }
    }));
  }

  #dispatch({ type, rule }) {
    this.log(type === 'enter' ? 'fire' : 'info', type === 'enter' ? `${rule.name || '未命名规则'}：触发` : `${rule.name || '未命名规则'}：结束`);
    for (const a of rule.actions) {
      if (a.type === 'param') continue; // 参数写入由每帧的注入负责
      this.#enqueue(a, () => (type === 'enter' ? this.#enter(a) : this.#exit(a)));
    }
  }

  #enqueue(a, job) {
    const next = (this.#chains.get(a.id) ?? Promise.resolve())
      .then(job)
      .catch((err) => this.#warn(`action:${a.id}`, `${describe(a)} 执行失败：${err.message}`));
    this.#chains.set(a.id, next);
    return next;
  }

  async #enter(a) {
    if (a.type === 'expression') {
      this.#owed.set(a.id, { action: a, modelID: this.model.id });
      await this.vts.request('ExpressionActivationRequest', { expressionFile: a.file, fadeTime: a.fadeTime, active: true });
    } else if (a.type === 'item') {
      await this.#exit(a); // 上次没收走的先收掉，避免越放越多
      const { instanceID } = await this.vts.request('ItemLoadRequest', itemPayload(a));
      this.#owed.set(a.id, { action: a, modelID: this.model.id, instanceID });
    } else {
      this.#owed.delete(a.id);
      await this.vts.request('HotkeyTriggerRequest', { hotkeyID: a.hotkeyID });
      // 只有第一次真的触发成功，退出时才需要“再按一次”，否则开关会反过来
      if (a.onExit === 'again') this.#owed.set(a.id, { action: a, modelID: this.model.id });
    }
  }

  async #exit(a) {
    const owed = this.#owed.get(a.id);
    if (!owed) return;
    if (a.type === 'expression') {
      await this.vts.request('ExpressionActivationRequest', { expressionFile: a.file, fadeTime: a.fadeTime, active: false });
      this.#owed.delete(a.id);
      return;
    }
    for (let attempt = 0; ; attempt += 1) {
      if (this.#owed.get(a.id) !== owed) return; // 等待期间换了模型或断线
      try {
        if (a.type === 'item') await this.#unloadItem(owed.instanceID);
        else await this.vts.request('HotkeyTriggerRequest', { hotkeyID: a.hotkeyID });
        this.#owed.delete(a.id);
        return;
      } catch (err) {
        const retryable = [ERR.HOTKEY_COOLDOWN, ERR.HOTKEY_QUEUE_FULL, ERR.ITEM_UNLOAD_BLOCKED].includes(err.errorID);
        if (!retryable || attempt >= EXIT_RETRIES) {
          this.#owed.delete(a.id);
          throw err;
        }
        await sleep(EXIT_RETRY_MS);
      }
    }
  }

  #unloadItem(instanceID) {
    return this.vts.request('ItemUnloadRequest', {
      unloadAllInScene: false, unloadAllLoadedByThisPlugin: false,
      allowUnloadingItemsLoadedByUserOrOtherPlugins: false, instanceIDs: [instanceID], fileNames: [],
    });
  }

  /** 关掉所有由本插件打开的表情和道具；开关类热键只在正常退出时处理（VTS 重启后状态未知，乱按会按反）。 */
  async #closeOwed(hotkeyBudgetMs = 0) {
    const jobs = [];
    for (const [key, { action }] of [...this.#owed]) {
      if (action.type !== 'hotkey' || hotkeyBudgetMs) jobs.push(this.#enqueue(action, () => this.#exit(action)));
      else this.#owed.delete(key);
    }
    const all = Promise.allSettled(jobs);
    await (hotkeyBudgetMs ? Promise.race([all, sleep(hotkeyBudgetMs)]) : all);
  }

  /** 界面上的“试一下”。 */
  async testAction(a) {
    if (this.vts.state !== 'ready') throw new Error('还没连上 VTube Studio');
    if (a.type === 'hotkey') {
      await this.vts.request('HotkeyTriggerRequest', { hotkeyID: a.hotkeyID });
      return;
    }
    if (a.type === 'item') {
      const { instanceID } = await this.vts.request('ItemLoadRequest', itemPayload(a));
      await sleep(TEST_MS);
      await this.#unloadItem(instanceID);
      return;
    }
    if (a.type === 'expression') {
      const send = (active) => this.vts.request('ExpressionActivationRequest', { expressionFile: a.file, fadeTime: a.fadeTime, active });
      await send(true);
      await sleep(TEST_MS);
      await send(false);
      return;
    }
    const send = (level) => {
      const [{ mode, ...value }] = composeInjections([{ action: a, level }], this.#inputMeta);
      return this.vts.request('InjectParameterDataRequest', { mode, parameterValues: [value] });
    };
    const until = performance.now() + TEST_MS;
    while (performance.now() < until) {
      await send(1);
      await sleep(50);
    }
    await send(0);
  }

  async createParameter({ name, min, max, defaultValue }) {
    if (this.vts.state !== 'ready') throw new Error('还没连上 VTube Studio');
    if (!/^[A-Za-z0-9]{4,32}$/.test(name ?? '')) throw new Error('参数名需要 4~32 个英文字母或数字，不能有空格');
    if (![min, max, defaultValue].every(Number.isFinite)) throw new Error('最小值、最大值、默认值都要填数字');
    if (min >= max) throw new Error('最小值要小于最大值');
    await this.vts.request('ParameterCreationRequest', {
      parameterName: name, explanation: 'Created by VTS-Fidget', min, max, defaultValue,
    });
    this.#inputMeta.set(name, { custom: true, defaultValue, min, max });
    await this.refreshCatalog();
    this.log('info', `已创建自定义参数 ${name}`);
  }
}

const describe = (a) => (a.type === 'hotkey' ? `热键“${a.hotkeyName || a.hotkeyID}”`
  : a.type === 'item' ? `道具 ${a.file}` : `表情 ${a.file}`);

const itemPayload = (a) => ({
  fileName: a.file, positionX: a.x, positionY: a.y, size: a.size, rotation: 0, fadeTime: a.fadeTime,
  order: 10, failIfOrderTaken: false, smoothing: 0, censored: false, flipped: false, locked: false,
  unloadWhenPluginDisconnects: true, customDataBase64: '',
});
