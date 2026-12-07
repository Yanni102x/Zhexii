import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const source = join(projectRoot, 'src/assets/app-icon.svg');
const icons = join(projectRoot, 'src-tauri/icons');
const scratchRoot = join(projectRoot, '.tmp');
const require = createRequire(import.meta.url);
const cli = require.resolve('@tauri-apps/cli/tauri.js');

mkdirSync(scratchRoot, { recursive: true });
mkdirSync(icons, { recursive: true });
const temporary = mkdtempSync(join(scratchRoot, 'icons-'));

try {
  const desktop = join(temporary, 'desktop');
  const master = join(temporary, 'master');
  /** 调用 Tauri 图标工具从统一 SVG 生成指定目录的图标，透传额外尺寸参数并在失败时抛错。 */
  const render = (output, extra = []) => execFileSync(
    process.execPath,
    [cli, 'icon', source, '--output', output, ...extra],
    { cwd: projectRoot, stdio: 'pipe' },
  );

  render(desktop);
  render(master, ['--png', '1024']);

  // Static and animated editions share the exact same paths and colors.
  const svg = readFileSync(source, 'utf8');
  const motion = readFileSync(join(projectRoot, 'src/assets/app-icon-motion.css'), 'utf8');
  const animated = svg.replace('</defs>', `</defs>\n  <style>\n${motion}\n  </style>`);
  if (animated === svg) throw new Error('Icon source must contain a defs element');

  // Keep desktop assets only; Tauri also generates unused mobile subdirectories.
  const files = readdirSync(desktop, { withFileTypes: true })
    .filter(/* 只复制桌面所需的 PNG、ICO 和 ICNS 文件，排除移动端目录 */ (entry) => entry.isFile() && /\.(?:png|ico|icns)$/.test(entry.name));
  for (const { name } of files) copyFileSync(join(desktop, name), join(icons, name));
  copyFileSync(join(master, '1024x1024.png'), join(icons, 'source.png'));
  copyFileSync(join(desktop, '32x32.png'), join(projectRoot, 'src/assets/favicon.png'));
  writeFileSync(join(projectRoot, 'src/assets/app-icon-animated.svg'), animated);
  console.log(`Generated ${files.length} desktop icons, the 1024px PNG, browser favicon and animated SVG from app-icon.svg.`);
} finally {
  // Remove only the unique temporary directory created by this invocation.
  if (dirname(temporary) !== scratchRoot) throw new Error('Unexpected icon temporary directory');
  rmSync(temporary, { recursive: true, force: true });
}
