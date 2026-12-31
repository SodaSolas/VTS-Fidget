import { execFile } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { createApp } from './lib/app.mjs';
import { dataDir, packaged, version } from './lib/files.mjs';
import { installed, removeOld, replaceSelf, runSetup } from './lib/install.mjs';
import { Updater } from './lib/update.mjs';

const demo = process.argv.includes('--demo');
const httpPort = Number(process.env.PORT) || (demo ? 8788 : 8787);
const url = `http://localhost:${httpPort}`;
const wantsBrowser = process.argv.includes('--open') || (packaged && !process.argv.includes('--no-open'));
const openBrowser = () => {
  if (wantsBrowser && process.platform === 'win32') execFile('explorer.exe', [url], () => {});
};

/** 双击 exe 时窗口会随进程一起消失，出错要停住让人看清 */
function fail(message) {
  console.error(message);
  if (!packaged || !process.stdin.isTTY) process.exit(1);
  console.error('按回车键退出。');
  process.stdin.once('data', () => process.exit(1));
}

async function main() {
  let mock;
  let person;
  if (demo) {
    const { MockVts } = await import('./test/mock-vts.mjs');
    ({ person } = await import('./test/sim-face.mjs'));
    mock = await new MockVts({ animate: true }).listen(0);
  }
  let app;
  // 从源码运行时只提醒有新版本，不替人改代码
  const makeUpdater = (enabled) => new Updater({
    repo: 'SodaSolas/VTS-Fidget', version, enabled,
    dir: path.join(os.tmpdir(), 'VTS-Fidget-update'),
    assetName: (v) => (installed || !packaged ? `VTS-Fidget-Setup-${v}.exe` : 'VTS-Fidget.exe'),
    install: packaged ? (file) => (installed ? runSetup : replaceSelf)(file, () => app.close()) : null,
    error: process.argv.includes('--update-failed') ? '没有装上，现在还是原来的版本。可以到下载页手动更新' : null,
  });
  if (packaged) removeOld();
  try {
    app = await createApp({ dataDir: dataDir(demo ? 'data-demo' : 'data'), httpPort, vtsPort: mock?.port, makeUpdater: demo ? undefined : makeUpdater });
  } catch (err) {
    mock?.close();
    if (err.code !== 'EADDRINUSE') throw err;
    openBrowser();
    fail(`端口 ${httpPort} 已被占用，插件多半已经在运行：${url}`);
    return;
  }

  // 演示模式里，录制时让模拟的人跟着提示做左眼 wink
  if (demo) {
    app.runtime.on('demo', () => {
      const { phase, timeline, startedAt } = app.runtime.demo;
      const act = phase === 'recording' && person({ seed: startedAt % 1000, move: 'wink', timeline });
      mock.performer = act ? () => act(Date.now() - startedAt) : null;
    });
  }

  console.log(`VTS-Fidget ${version} 已启动${demo ? '（演示模式，连接的是模拟 VTube Studio）' : ''}`);
  console.log(`配置界面：${url}`);
  console.log('关闭这个窗口即退出插件。');
  openBrowser();

  let closing = false;
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    process.on(sig, async () => {
      if (closing) return;
      closing = true;
      await app.close().catch(() => {});
      mock?.close();
      process.exit(0);
    });
  }
}

main().catch((err) => fail(`启动失败：${err.stack ?? err}`));
