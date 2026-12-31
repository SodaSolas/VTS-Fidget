import path from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createApp } from './lib/app.mjs';

const root = path.dirname(fileURLToPath(import.meta.url));
const demo = process.argv.includes('--demo');
const httpPort = Number(process.env.PORT) || (demo ? 8788 : 8787);
const url = `http://localhost:${httpPort}`;
const openBrowser = () => {
  if (process.argv.includes('--open') && process.platform === 'win32') execFile('explorer.exe', [url], () => {});
};

let mock;
let app;
try {
  if (demo) {
    const { MockVts } = await import('./test/mock-vts.mjs');
    mock = await new MockVts({ animate: true }).listen(0);
  }
  app = await createApp({
    dataDir: path.join(root, demo ? 'data-demo' : 'data'),
    httpPort,
    vtsPort: mock?.port,
  });
} catch (err) {
  if (err.code !== 'EADDRINUSE') throw err;
  console.log(`端口 ${httpPort} 已被占用，插件多半已经在运行：${url}`);
  openBrowser();
  process.exit(1);
}

console.log(`VTS-Fidget 已启动${demo ? '（演示模式，连接的是模拟 VTube Studio）' : ''}`);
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
