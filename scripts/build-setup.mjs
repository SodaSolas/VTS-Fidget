// 把 dist/VTS-Fidget.exe 做成安装包。需要 Inno Setup 6（https://jrsoftware.org/isinfo.php）。
// 用法：npm run build:setup（会先打包 exe）。ISCC.exe 不在默认位置时用环境变量 ISCC 指定。
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { isccSignArgs } from '../installer/sign.mjs';
import { writeUpdateJson } from './write-update-json.mjs';

process.chdir(path.join(path.dirname(fileURLToPath(import.meta.url)), '..'));
const { version } = JSON.parse(fs.readFileSync('package.json', 'utf8'));

const iscc = [
  process.env.ISCC,
  ...[process.env['ProgramFiles(x86)'], process.env.ProgramFiles, process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Programs')]
    .filter(Boolean).map((dir) => path.join(dir, 'Inno Setup 6', 'ISCC.exe')),
].find((file) => file && fs.existsSync(file));
if (!iscc) throw new Error('没找到 Inno Setup 6，装好后再试，或用环境变量 ISCC 指定 ISCC.exe 的位置');

// exe 里带着 Node.js，分发时要附上它的许可证
fs.copyFileSync(path.join(path.dirname(process.execPath), 'LICENSE'), 'build/NODE-LICENSE.txt');

execFileSync(iscc, ['/Qp', `/DAppVersion=${version}`, ...isccSignArgs(), 'installer/setup.iss'], { stdio: 'inherit' });
const out = `dist/VTS-Fidget-Setup-${version}.exe`;
writeUpdateJson('dist/update.json', version, { [path.basename(out)]: out, 'VTS-Fidget.exe': 'dist/VTS-Fidget.exe' });
console.log(`${out}  ${(fs.statSync(out).size / 1024 / 1024).toFixed(1)} MB`);
