// 本机 HTTP 服务：提供配置界面，用 SSE 推送实时状态。只监听回环地址。
import http from 'node:http';
import { readPublic, version } from './files.mjs';
import { Log, report } from './log.mjs';
import { Store, sanitizeConfig } from './config.mjs';
import { fromColumns, replay } from './history.mjs';
import { Runtime } from './runtime.mjs';

const FILES = {
  '/': ['index.html', 'text/html'],
  '/app.js': ['app.js', 'text/javascript'],
  ...Object.fromEntries(['dom', 'en', 'guide', 'i18n', 'logic', 'picker', 'plot', 'record', 'replay', 'share'].map((n) => [`/${n}.js`, [`${n}.js`, 'text/javascript']])),
  '/style.css': ['style.css', 'text/css'],
  '/favicon.ico': ['favicon.ico', 'image/x-icon'],
};
const LIVE_EVERY_MS = 25; // 界面要画曲线，基本每次检测都推送
const MAX_BODY = 1024 * 1024;

/**
 * makeUpdater 收到“是否允许自动检查”，返回 Updater；不给就没有更新功能。
 * quit 退出整个程序，由界面上的按钮触发。
 */
export async function createApp({ dataDir, httpPort, vtsPort, timeline, makeUpdater, quit, log = new Log(dataDir) }) {
  const store = new Store(dataDir);
  let config = store.loadConfig();
  if (vtsPort) config.port = vtsPort;
  const runtime = new Runtime(config, store, { timeline });
  const updater = makeUpdater?.(() => config.checkUpdates);
  const clients = new Set();
  const logs = [];

  const send = (res, event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  const broadcast = (event, data) => { for (const res of clients) send(res, event, data); };
  const stateOf = () => ({ conn: runtime.vts.state, model: runtime.model });
  const liveOf = () => ({ face: runtime.faceFound, rules: runtime.status });
  const configOf = () => ({ config, problems: runtime.problems });

  runtime.on('state', () => { broadcast('state', stateOf()); broadcast('live', liveOf()); });
  runtime.on('catalog', () => broadcast('catalog', runtime.catalog));
  runtime.on('demo', () => broadcast('demo', runtime.demo));
  updater?.on('change', (d) => broadcast('update', d));
  runtime.on('log', (entry) => {
    logs.push(entry);
    if (logs.length > 200) logs.shift();
    broadcast('log', entry);
  });
  let lastLive = 0;
  runtime.on('tick', () => {
    const now = performance.now();
    if (now - lastLive < LIVE_EVERY_MS) return;
    lastLive = now;
    broadcast('live', liveOf());
  });

  runtime.on('state', () => {
    if (runtime.vts.state !== 'connecting') log.change('state', `${runtime.vts.state} model=${runtime.model.name || '-'}`);
  });
  runtime.on('log', ({ level, text }) => log.write(level, text));
  runtime.on('demo', () => log.change('demo', `${runtime.demo.phase} ${runtime.demo.error ?? runtime.demo.reason ?? ''}`));
  updater?.on('change', (d) => log.change('update', `${d.phase} latest=${d.latest} ${d.error ?? ''}`));

  runtime.on('rest', () => {
    broadcast('rest', Object.fromEntries(config.rules.map((r) => [r.id, r.conditions.map((c) => c.rest)])));
    try { store.saveConfig(config); } catch (err) { log.write('save-failed', err.message); }
  });

  const exportLog = async () => {
    const ask = (type) => (runtime.vts.state === 'ready' ? runtime.vts.request(type).catch((err) => err.message) : null);
    const { input, live2d, items, ...choices } = runtime.catalog;
    const { traces, ...recent } = runtime.recent();
    return report({
      name: 'VTS-Fidget', version, log, secrets: [store.loadToken()],
      sections: [
        ['state', { ...stateOf(), faceFound: runtime.faceFound, vtubeStudio: await ask('StatisticsRequest'), rules: runtime.status, problems: runtime.problems, demo: runtime.demo }],
        ['config', config],
        ['choices', { ...choices, items: items.length, input: input.length, live2d: live2d.length }],
        ['parameters [min, max, now]', Object.entries(recent.ranges).map(([key, r]) => `${key}\t${r.join('\t')}`).join('\n')],
        ['last minute', { seconds: recent.seconds, checksPerSecond: recent.checksPerSecond, ...traces }],
      ],
    });
  };

  const ruleFrom = (raw) => sanitizeConfig({ rules: [raw] }).rules[0];
  const api = {
    'PUT /api/config': ({ config: next, clientId }) => {
      config = sanitizeConfig({ ...next, host: config.host });
      runtime.setConfig(config); // 会补上自动适应要用的数值，所以先于保存
      store.saveConfig(config);
      broadcast('config', { ...configOf(), clientId });
      return configOf();
    },
    'POST /api/reconnect': () => { runtime.vts.reconnect(); },
    'POST /api/refresh': () => runtime.reloadCatalog(),
    'POST /api/demo/start': () => runtime.startDemo(),
    'POST /api/demo/cancel': () => runtime.cancelDemo(),
    'POST /api/demo/evaluate': ({ conditions }) => runtime.evaluateDemo(ruleFrom({ conditions }).conditions),
    // 带着 recording 就在它上面回放（打开别人的日志），否则用自己最近几分钟的录像
    'POST /api/replay': ({ rule, recording }) => (recording ? replay(ruleFrom(rule), fromColumns(recording)) : runtime.replayRule(ruleFrom(rule))),
    'POST /api/test': async ({ action }) => {
      await runtime.testAction(ruleFrom({ actions: [action] }).actions[0]);
    },
    'POST /api/parameter': (body) => runtime.createParameter(body),
    'POST /api/update/check': () => updater?.check(),
    'POST /api/update/apply': () => { updater?.apply(); }, // 进度从 stream 里看
    'POST /api/quit': () => { setTimeout(() => quit?.(), 100); }, // 先把这次请求答完
  };

  // 监听回环地址还不够：别的网页也能向 localhost 发请求，所以要核对 Host 和 Origin
  const isLocal = (host) => /^(127\.0\.0\.1|localhost):\d+$/.test(host ?? '');
  const allowed = (req) => isLocal(req.headers.host)
    && (!req.headers.origin || req.headers.origin === `http://${req.headers.host}`);

  const json = (res, code, body) => {
    res.writeHead(code, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(body ?? {}));
  };

  const server = http.createServer(async (req, res) => {
    try {
      if (!allowed(req)) { json(res, 403, { error: '只接受本机页面的请求' }); return; }
      const { pathname } = new URL(req.url, 'http://localhost');

      if (req.method === 'GET' && FILES[pathname]) {
        const [file, type] = FILES[pathname];
        const body = await readPublic(file);
        res.writeHead(200, { 'content-type': `${type}; charset=utf-8`, 'cache-control': 'no-store' });
        res.end(body);
        return;
      }
      if (req.method === 'GET' && pathname === '/api/stream') {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' });
        send(res, 'catalog', runtime.catalog);
        send(res, 'config', configOf());
        send(res, 'state', stateOf());
        send(res, 'demo', runtime.demo);
        if (updater) send(res, 'update', updater.state);
        send(res, 'live', liveOf());
        send(res, 'logs', logs);
        clients.add(res);
        res.on('close', () => clients.delete(res));
        return;
      }
      if (req.method === 'GET' && pathname === '/api/log') {
        const text = await exportLog();
        res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
        res.end(text);
        return;
      }
      const handler = api[`${req.method} ${pathname}`];
      if (!handler) { json(res, 404, { error: '没有这个地址' }); return; }
      let raw = '';
      req.setEncoding('utf8');
      for await (const chunk of req) {
        raw += chunk;
        if (raw.length > MAX_BODY) { json(res, 413, { error: '内容太大' }); req.destroy(); return; }
      }
      json(res, 200, await handler(raw ? JSON.parse(raw) : {}));
    } catch (err) {
      log.write('api-error', `${req.method} ${req.url} ${err.message}`);
      if (!res.headersSent) json(res, 400, { error: err.message });
    }
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(httpPort, '127.0.0.1', resolve);
  });
  runtime.start();
  updater?.start();

  return {
    runtime,
    port: server.address().port,
    async close() {
      updater?.stop();
      await runtime.stop();
      for (const res of clients) res.end();
      server.closeAllConnections();
      await new Promise((r) => { server.close(r); });
    },
  };
}
