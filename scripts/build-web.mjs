import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const base = process.env.ARCLET_WEB_BASE || '/';
if (!/^\/(?:[A-Za-z0-9_-]+\/)*$/.test(base)) throw new Error('ARCLET_WEB_BASE must be / or a path such as /arclet/.');
const output = join(root, 'dist-web');
const configuredOrigins = JSON.parse(process.env.ARCLET_SYNC_ORIGINS || readFileSync(join(root, 'config/pwa/sync-origins.json'), 'utf8'));
if (!Array.isArray(configuredOrigins) || configuredOrigins.length > 20) throw new Error('Sync origins must be a JSON array of at most 20 HTTPS origins.');
const origins = [...new Set(configuredOrigins.map(/* 校验每个同步地址为无凭据、路径或通配符的 HTTPS 源，并统一格式 */ value => {
  const url = new URL(value);
  if (typeof value !== 'string' || url.protocol !== 'https:' || url.username || url.password || url.search || url.hash || url.pathname !== '/' || /[\s*'"<>]/.test(value)) {
    throw new Error('Each sync origin must be an exact HTTPS origin without credentials, paths or wildcards.');
  }
  return url.origin;
}))];
const csp = `default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self' ${origins.join(' ')}; worker-src 'self'; manifest-src 'self'; base-uri 'none'; object-src 'none'; frame-src 'none'; form-action 'none'`;
execFileSync(process.execPath, [require.resolve('typescript/bin/tsc'), '--noEmit'], { cwd: root, stdio: 'inherit' });
execFileSync(process.execPath, [join(dirname(require.resolve('vite/package.json')), 'bin/vite.js'), 'build', '--mode', 'web', '--outDir', output, '--base', base], { cwd: root, stdio: 'inherit' });
mkdirSync(join(output, 'icons'), { recursive: true });
// PWA 使用浏览器生产依赖声明，并让后续离线资源清单和摘要包含该文件。
copyFileSync(join(root, 'config/pwa/THIRD_PARTY_NOTICES.txt'), join(output, 'THIRD_PARTY_NOTICES.txt'));
for (const size of [180, 192, 512]) copyFileSync(join(root, `config/pwa/icon-${size}.png`), join(output, `icons/icon-${size}.png`));
const manifest = {
  id: './', name: '褶隙 · Zhexii', short_name: '褶隙', description: '让日常，有一点余地。离线也能记录的待办清单。',
  lang: 'zh-CN', start_url: './', scope: './', display: 'standalone',
  background_color: '#F5F5F7', theme_color: '#243D46',
  icons: [192, 512].map(/* 为安装清单生成各尺寸的普通及可遮罩 PNG 图标项 */ size => ({ src: `icons/icon-${size}.png`, sizes: `${size}x${size}`, type: 'image/png', purpose: 'any maskable' })),
};
writeFileSync(join(output, 'manifest.webmanifest'), JSON.stringify(manifest, null, 2) + '\n');
const htmlPath = join(output, 'index.html');
const html = readFileSync(htmlPath, 'utf8').replace('<head>', `<head>\n    <meta http-equiv="Content-Security-Policy" content="${csp}" />\n    <meta name="referrer" content="no-referrer" />\n    <meta name="arclet-sync-origins" content="${origins.join(' ')}" />`).replace('</head>', `  <link rel="manifest" href="${base}manifest.webmanifest" />
    <link rel="apple-touch-icon" sizes="180x180" href="${base}icons/icon-180.png" />
    <meta name="theme-color" content="#243D46" />
    <meta name="apple-mobile-web-app-capable" content="yes" />
    <meta name="apple-mobile-web-app-title" content="褶隙" />
  </head>`);
writeFileSync(htmlPath, html);
const assets = [];
/** 递归收集构建目录中的相对文件路径，供离线资产清单和内容摘要使用。 */
function collect(folder, prefix = '') {
  for (const entry of readdirSync(folder, { withFileTypes: true })) {
    const relative = `${prefix}${entry.name}`;
    if (entry.isDirectory()) collect(join(folder, entry.name), `${relative}/`);
    else assets.push(relative);
  }
}
collect(output);
assets.sort();
const hash = createHash('sha256');
const template = readFileSync(join(root, 'config/pwa/sw.js'), 'utf8');
hash.update(template);
for (const asset of assets) hash.update(asset).update(readFileSync(join(output, asset)));
const build = hash.digest('hex').slice(0, 20);
const worker = template
  .replace('__ARCLET_BUILD__', build).replace('__ARCLET_ASSETS__', JSON.stringify(assets));
writeFileSync(join(output, 'sw.js'), worker);
writeFileSync(join(output, '.nojekyll'), '');
console.log(`PWA ready: dist-web, base ${base}, build ${build}, ${assets.length} offline assets.`);
