// 装上下载好的新版本。安装包装的，静默运行新安装包；单个 exe 的，原地换掉自己。
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const exe = process.execPath;
const old = `${exe}.old`;

/** 是不是用安装包装的 */
export const installed = fs.existsSync(path.join(path.dirname(exe), 'unins000.exe'));

/**
 * 静默运行新安装包。它检查完、准备换文件时会建一个 quit 文件，这边看到就退出，之后由它重新打开插件；
 * 装到一半失败也由它把旧版打开（见 installer/setup.iss）。还没走到那一步它就结束了，说明没装成。
 */
export async function runSetup(file, quit) {
  const flag = path.join(path.dirname(file), 'quit');
  const failed = (why) => new Error(`${why}，现在还是原来的版本。可以到下载页手动更新`);
  let ended = false;
  await new Promise((resolve, reject) => {
    const cannot = () => reject(failed('安装包打不开，可能被杀毒软件拦了'));
    try {
      spawn(file, ['/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART', `/DIR=${path.dirname(exe)}`, `/QUITFLAG=${flag}`],
        { detached: true, stdio: 'ignore' }).once('error', cannot).once('spawn', resolve).once('exit', () => { ended = true; });
    } catch { cannot(); } // 文件不是程序时 spawn 会直接抛错
  });
  while (!fs.existsSync(flag)) {
    if (ended) throw failed('没有装上');
    await sleep(100);
  }
  await quit();
  process.exit(0);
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
