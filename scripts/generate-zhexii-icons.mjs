import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const output = join(root, 'docs/brand/zhexii');
const source = join(output, 'icon.svg');
const svg = readFileSync(source, 'utf8');
const motion = readFileSync(join(output, 'motion.css'), 'utf8');
const mark = svg.match(/  <g id="mark">[\s\S]*?<\/g>/)?.[0];
if (!mark || !svg.includes('</defs>')) throw new Error('Missing icon mark or gradient definitions');
const mono = `<svg xmlns="http://www.w3.org/2000/svg" width="512" height="512" viewBox="0 0 512 512" role="img" aria-label="褶隙单色标识">\n${mark.replaceAll(/url\(#[^)]+\)/g, '#234550')}\n</svg>\n`;
writeFileSync(join(output, 'mark-mono.svg'), mono);
writeFileSync(join(output, 'icon-animated.svg'), svg.replace('</defs>', `</defs>\n  <style>\n${motion}\n  </style>`));

const require = createRequire(import.meta.url);
const cli = require.resolve('@tauri-apps/cli/tauri.js');
const scratch = join(root, '.tmp');
mkdirSync(scratch, { recursive: true });
const temporary = mkdtempSync(join(scratch, 'zhexii-icons-'));
try {
  /** 调用 Tauri 图标工具转换指定源图，输出到临时目标目录并在工具失败时抛错。 */
  const render = (input, target, args = []) => execFileSync(process.execPath,
    [cli, 'icon', input, '--output', target, ...args], { cwd: root, stdio: 'pipe' });
  const desktop = join(temporary, 'desktop');
  const pngs = join(temporary, 'pngs');
  const monoPngs = join(temporary, 'mono');
  render(source, desktop);
  render(source, pngs, [16, 24, 32, 48, 64, 128, 256, 512, 1024].flatMap(/* 将每个像素尺寸展开为图标工具的 PNG 参数对 */ size => ['--png', String(size)]));
  render(join(output, 'mark-mono.svg'), monoPngs, ['--png', '512']);
  for (const size of [16, 24, 32, 48, 64, 128, 256, 512, 1024]) {
    copyFileSync(join(pngs, `${size}x${size}.png`), join(output, `icon-${size}.png`));
  }
  for (const type of ['ico', 'icns']) copyFileSync(join(desktop, `icon.${type}`), join(output, `icon.${type}`));
  copyFileSync(join(monoPngs, '512x512.png'), join(output, 'mark-mono.png'));
} finally {
  if (dirname(temporary) !== scratch) throw new Error('Unexpected icon temporary directory');
  rmSync(temporary, { recursive: true, force: true });
}
writeFileSync(join(output, 'provenance.json'), JSON.stringify({
  candidate: 'Zhexii',
  date: '2026-11-26',
  status: 'design candidate; limited visual review only',
  sourceFiles: ['icon.svg', 'motion.css', 'icon-animated.svg', 'mark-mono.svg'].map(/* 为每份品牌源文件记录文件名和内容摘要，供来源追踪 */ file => ({
    file, sha256: createHash('sha256').update(readFileSync(join(output, file))).digest('hex'),
  })),
}, null, 2) + '\n');
console.log('Generated Zhexii candidate: animated / monochrome SVG, 9 PNG sizes, ICO and ICNS.');
