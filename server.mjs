import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from './lib/app.mjs';
import { Store } from './lib/config.mjs';
import { dataDir, packaged, version } from './lib/files.mjs';
import { installed, removeOld, replaceSelf, runSetup } from './lib/install.mjs';
import { Log } from './lib/log.mjs';
import { showMessage, showTray } from './lib/tray.mjs';
import { Updater } from './lib/update.mjs';
import { setLang, t, tr } from './public/i18n.js';

const demo = process.argv.includes('--demo');
const httpPort = Number(process.env.PORT) || (demo ? 8788 : 8787);
const url = `http://localhost:${httpPort}`;
const data = dataDir(demo ? 'data-demo' : 'data');
const log = new Log(data);
const openBrowser = () => {
  if (process.platform === 'win32') execFile('explorer.exe', [url], () => {});
};
const wantsBrowser = process.argv.includes('--open') || (packaged && !process.argv.includes('--no-open'));

async function main() {
  log.watch();
  log.write('start', `${version} packaged=${packaged} installed=${installed} port=${httpPort} ${process.argv.slice(2).join(' ')}`);
  setLang(new Store(data).loadConfig().lang);
  let mock;
  let person;
  if (demo) {
    const { MockVts } = await import('./test/mock-vts.mjs');
    ({ person } = await import('./test/sim-face.mjs'));
    mock = await new MockVts({ animate: true }).listen(0);
  }

  let app;
  let hideTray = async () => {};
  const close = async () => {
    await Promise.all([app.close().catch(() => {}), hideTray()]);
    mock?.close();
  };
  let closing = false;
  const quit = async () => {
    if (closing) return;
    closing = true;
    log.write('quit');
    await close();
    process.exit(0);
  };

  const makeUpdater = (enabled) => new Updater({
    repo: 'SodaSolas/VTS-Fidget', version, enabled,
    dir: path.join(os.tmpdir(), 'VTS-Fidget-update'),
    assetName: (v) => (installed || !packaged ? `VTS-Fidget-Setup-${v}.exe` : 'VTS-Fidget.exe'),
    // 从源码运行时只提醒有新版本，不替人改代码
    install: packaged ? (file) => (installed ? runSetup(file) : replaceSelf(file, close)) : null,
    error: process.argv.includes('--update-failed') ? '没有装上，现在还是原来的版本。可以到下载页手动更新' : null,
  });

  try {
    app = await createApp({
      dataDir: data, httpPort, vtsPort: mock?.port, makeUpdater: demo ? undefined : makeUpdater, quit, log,
    });
  } catch (err) {
    mock?.close();
    if (err.code !== 'EADDRINUSE') throw err;
    log.write('start', 'port in use');
    // 多半已经在运行，再打开一次就是想看界面
    if (wantsBrowser) openBrowser();
    console.error(t`端口 ${httpPort} 已被占用，插件多半已经在运行：${url}`);
    process.exit(1);
  }

  // 演示模式里，录制时让模拟的人跟着提示做左眼 wink
  if (demo) {
    app.runtime.on('demo', () => {
      const { phase, timeline, startedAt } = app.runtime.demo;
      const act = phase === 'recording' && person({ seed: startedAt % 1000, move: 'wink', timeline });
      mock.performer = act ? () => act(Date.now() - startedAt) : null;
    });
  }

  if (packaged) {
    removeOld();
    hideTray = showTray(data, { open: openBrowser, quit });
    // 安装和卸载时用这个文件请它退出，见 installer/setup.iss。先删掉文件，表示看到了
    const flag = path.join(data, 'quit');
    fs.rmSync(flag, { force: true });
    setInterval(() => {
      if (!fs.existsSync(flag)) return;
      try { fs.rmSync(flag, { force: true }); } catch { /* 正在写，不影响退出 */ }
      quit();
    }, 300);
  }

  console.log(t`VTS-Fidget ${version} 已启动${demo ? t('（演示模式，连接的是模拟 VTube Studio）') : ''}`);
  console.log(t`配置界面：${url}`);
  console.log(t('关闭这个窗口即退出插件。'));
  if (wantsBrowser) openBrowser();
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(sig, quit);
}

main().catch(async (err) => {
  log.write('start-failed', err.stack ?? err);
  console.error(t`启动失败：${err.stack ?? err}`);
  if (packaged) await showMessage(data, t`启动失败：${tr(err.message)}`);
  process.exit(1);
});
