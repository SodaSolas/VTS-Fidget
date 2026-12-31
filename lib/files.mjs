// 界面文件和数据目录的位置：源码运行与打包成 exe 时不同。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sea from 'node:sea';
import { fileURLToPath } from 'node:url';

export const packaged = sea.isSea();
const root = packaged
  ? path.dirname(process.execPath)
  : path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

export async function readPublic(name) {
  if (packaged) return Buffer.from(sea.getRawAsset(name));
  return fs.promises.readFile(path.join(root, 'public', name));
}

export const version = JSON.parse(packaged
  ? sea.getAsset('package.json', 'utf8')
  : fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version;

/** 数据默认放在程序旁边；那里写不了（例如装在 Program Files）就放到用户目录。 */
export function dataDir(name) {
  const beside = path.join(root, name);
  try {
    fs.mkdirSync(beside, { recursive: true });
    fs.accessSync(beside, fs.constants.W_OK);
    return beside;
  } catch {
    return path.join(process.env.APPDATA ?? os.homedir(), 'VTS-Fidget', name);
  }
}
