// 打包成单个 exe：esbuild 合并源码 → Node 单文件程序（SEA）→ 换图标 → 注入。
// 用法：npm install && npm run build
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { inject } from 'postject';
import { rcedit } from 'rcedit';
import { sign } from '../installer/sign.mjs';

process.chdir(path.join(path.dirname(fileURLToPath(import.meta.url)), '..'));
if (process.platform !== 'win32') throw new Error('只能在 Windows 上打包');
const { version } = JSON.parse(fs.readFileSync('package.json', 'utf8'));
const exe = 'dist/VTS-Fidget.exe';

/**
 * 去掉 node.exe 原有的数字签名：内容改动后签名会失效，留着反而会被当成损坏的程序。
 * 再标成图形程序，打开时就没有黑色窗口。
 */
function patchHeader(file) {
  const b = fs.readFileSync(file);
  const optional = b.readUInt32LE(0x3c) + 24;
  const plus = b.readUInt16LE(optional) === 0x20b; // PE32+
  const entry = optional + (plus ? 112 : 96) + 4 * 8; // 第 5 项是证书表
  const at = b.readUInt32LE(entry) || b.length;
  b.writeUInt16LE(2, optional + 68); // 子系统：2 是图形，3 是控制台
  b.fill(0, entry, entry + 8);
  b.writeUInt32LE(0, optional + 64); // 校验和
  fs.writeFileSync(file, b.subarray(0, at));
}

fs.rmSync('build', { recursive: true, force: true });
fs.mkdirSync('build', { recursive: true });
fs.mkdirSync('dist', { recursive: true });

// 托盘图标，用 Windows 自带的编译器
fs.writeFileSync('build/tray.cs', fs.readFileSync('installer/tray.cs', 'utf8').replace('VERSION', version));
execFileSync(path.join(process.env.WINDIR, 'Microsoft.NET/Framework64/v4.0.30319/csc.exe'), [
  '/nologo', '/utf8output', '/codepage:65001', '/optimize', '/target:winexe', '/platform:x64',
  '/r:System.Windows.Forms.dll', '/r:System.Drawing.dll', '/win32icon:assets\\icon.ico', '/out:build\\tray.exe', 'build\\tray.cs',
], { stdio: 'inherit' });
sign('build/tray.exe'); // 它会被打进 exe 里，要先签

await build({
  entryPoints: ['server.mjs'], outfile: 'build/app.cjs',
  bundle: true, platform: 'node', format: 'cjs', target: 'node22',
  logOverride: { 'empty-import-meta': 'silent' }, // 打包后走 sea 分支，用不到 import.meta.url
});
fs.writeFileSync('build/sea.json', JSON.stringify({
  main: 'build/app.cjs', output: 'build/app.blob', disableExperimentalSEAWarning: true,
  assets: { 'package.json': 'package.json', 'tray.exe': 'build/tray.exe', ...Object.fromEntries(fs.readdirSync('public').map((f) => [f, `public/${f}`])) },
}));
execFileSync(process.execPath, ['--experimental-sea-config', 'build/sea.json'], { stdio: 'inherit' });

fs.copyFileSync(process.execPath, exe);
patchHeader(exe);
await rcedit(exe, {
  icon: 'assets/icon.ico', 'file-version': version, 'product-version': version,
  'version-string': {
    ProductName: 'VTS-Fidget', FileDescription: 'VTS-Fidget', CompanyName: 'Saisaki',
    LegalCopyright: 'Saisaki', OriginalFilename: 'VTS-Fidget.exe', InternalName: 'VTS-Fidget',
  },
});
await inject(exe, 'NODE_SEA_BLOB', fs.readFileSync('build/app.blob'), {
  sentinelFuse: 'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2',
});
sign(exe); // 签完不能再改内容
console.log(`${exe}  ${(fs.statSync(exe).size / 1024 / 1024).toFixed(1)} MB`);
