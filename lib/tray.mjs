// 打包后的 exe 没有窗口，靠托盘图标打开界面和退出。图标是个小程序（installer/tray.cs），带在 exe 里，用时放到数据目录。
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import sea from 'node:sea';

function unpack(dir) {
  const file = path.join(dir, 'tray.exe');
  const body = Buffer.from(sea.getRawAsset('tray.exe'));
  if (!fs.existsSync(file) || !fs.readFileSync(file).equals(body)) fs.writeFileSync(file, body);
  return file;
}

/** 返回收起图标的函数。图标出不来不影响插件本身，界面里也能退出。 */
export function showTray(dir, { open, quit }) {
  try {
    const child = spawn(unpack(dir), { stdio: ['pipe', 'pipe', 'ignore'] });
    child.on('error', () => {});
    child.stdin.on('error', () => {});
    child.stdout.setEncoding('utf8').on('data', (text) => {
      if (text.includes('quit')) quit();
      else if (text.includes('open')) open();
    });
    return () => new Promise((resolve) => {
      if (child.exitCode !== null || !child.pid) { resolve(); return; }
      child.once('exit', resolve);
      child.stdin.end();
      setTimeout(resolve, 2000);
    });
  } catch {
    return async () => {};
  }
}

/** 弹窗说明为什么没启动成功，关掉弹窗才返回 */
export function showMessage(dir, text) {
  return new Promise((resolve) => {
    try {
      fs.mkdirSync(dir, { recursive: true });
      spawn(unpack(dir), ['--message', text], { stdio: 'ignore' }).once('error', resolve).once('exit', resolve);
    } catch { resolve(); }
  });
}
