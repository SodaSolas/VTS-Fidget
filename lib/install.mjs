// 装上下载好的新版本。安装包装的，静默运行新安装包；单个 exe 的，原地换掉自己。
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const exe = process.execPath;
const old = `${exe}.old`;

/** 是不是用安装包装的 */
export const installed = fs.existsSync(path.join(path.dirname(exe), 'unins000.exe'));

/** 安装包会关掉这个进程、换好文件再重新打开。等到它退出而我们还活着，就是没装成。 */
export async function runSetup(file) {
  const child = spawn(file, [
    '/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART', '/RELAUNCH=1', `/DIR=${path.dirname(exe)}`,
  ], { detached: true, stdio: 'ignore' });
  await new Promise((resolve, reject) => { 
    child.once('error', () => reject(new Error('安装包打不开，可能被杀毒软件拦了。可以到下载页手动更新'))).once('exit', resolve);
  });
  throw new Error('没有装上，现在还是原来的版本。可以到下载页手动更新');
}

/** 运行中的 exe 不能覆盖，但可以改名。quit 要放开端口，新版本才能启动。 */
export async function replaceSelf(file, quit) {
  const next = `${exe}.new`;
  fs.copyFileSync(file, next); // 下载目录可能在别的盘，先放到旁边再改名
  fs.rmSync(old, { force: true });
  fs.renameSync(exe, old);
  try {
    fs.renameSync(next, exe);
  } catch (err) {
    fs.renameSync(old, exe);
    throw err;
  }
  await quit();
  // 用 start 打开才会有自己的窗口。路径走环境变量，免得里面的符号被 cmd 解释
  spawn('cmd.exe', ['/d', '/c', 'start "" "%VTS_FIDGET_EXE%" --no-open'], {
    env: { ...process.env, VTS_FIDGET_EXE: exe }, windowsVerbatimArguments: true, windowsHide: true, stdio: 'ignore',
  }).once('exit', () => process.exit(0)).once('error', () => process.exit(1));
}

/** 上次原地更新留下的旧文件。旧进程可能还没退干净，删不掉就等下次启动。 */
export function removeOld() {
  for (const file of [old, `${exe}.new`]) try { fs.rmSync(file, { force: true }); } catch { /* 同上 */ }
}
