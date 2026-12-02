import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const scratch = join(root, '.tmp/web-icons');
const output = join(root, 'config/pwa');
mkdirSync(scratch, { recursive: true });
mkdirSync(output, { recursive: true });
// Keep the existing vector mark inside the circular mask safe area and use an opaque background.
const original = readFileSync(join(root, 'src/assets/app-icon.svg'), 'utf8');
const source = join(scratch, 'icon.svg');
writeFileSync(source, original.replace(/(<svg\b[^>]*>)/, '$1\n<rect width="512" height="512" fill="#FBF5E9"/><g transform="translate(51.2 51.2) scale(.8)">').replace('</svg>', '</g></svg>'));
for (const size of [180, 192, 512]) {
  execFileSync(process.execPath, [require.resolve('@tauri-apps/cli/tauri.js'), 'icon', source, '--output', scratch, '--png', String(size)], { cwd: root, stdio: 'inherit' });
  copyFileSync(join(scratch, `${size}x${size}.png`), join(output, `icon-${size}.png`));
}
