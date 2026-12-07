import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { loadConfigFromFile } from 'vite';

const root = new URL('../', import.meta.url);
/** 只读取仓库或已安装前端依赖的源码文本，不加载应用、数据库或凭据。 */
function source(path) { return readFileSync(new URL(path, root), 'utf8'); }
const config = JSON.parse(source('src-tauri/tauri.conf.json'));
const { csp, devCsp } = config.app.security;

/** 检查静态策略的显式拒绝项；本测试不实现浏览器的 CSP 匹配算法。 */
function assertDenied(policy) {
  for (const directive of ['default-src', 'base-uri', 'object-src', 'frame-src', 'worker-src', 'form-action', 'script-src-attr', 'style-src-attr', 'font-src', 'media-src']) {
    assert.deepEqual(policy[directive], ["'none'"], directive);
  }
}

/** 限定遍历 src 下的 TS/TSX 文件，用于发现需要重新审查的原始样式写入入口。 */
function codeFiles(directory = new URL('src/', root)) {
  const files = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = new URL(entry.name + (entry.isDirectory() ? '/' : ''), directory);
    if (entry.isDirectory()) files.push(...codeFiles(path));
    else if (/\.tsx?$/.test(entry.name)) files.push(path);
  }
  return files;
}

test('桌面策略显式拒绝不需要的资源，保留 Tauri 默认的资源 CSP 加固', /* 核对已安装 schema 中的配置字段以及生产、开发策略的拒绝项。 */ () => {
  const schema = JSON.parse(source('node_modules/@tauri-apps/cli/config.schema.json'));
  const properties = schema.definitions.SecurityConfig.properties;
  for (const key of ['csp', 'devCsp', 'dangerousDisableAssetCspModification', 'assetProtocol']) assert.ok(properties[key]);
  assertDenied(csp);
  assertDenied(devCsp);
  assert.equal(config.app.security.dangerousDisableAssetCspModification, false);
  assert.deepEqual(config.app.security.assetProtocol, { enable: false, scope: [] });
  // 不显式设置 script/style-src-elem，避免遮蔽 Tauri 向父指令追加的 hash/nonce。
  for (const policy of [csp, devCsp]) {
    assert.equal(policy['script-src-elem'], undefined);
    assert.equal(policy['style-src-elem'], undefined);
  }
});

test('生产没有内联放行、通配来源、eval 或外网连接', /* 检查实际配置的来源列表，而不把字符串断言称为运行时隔离验证。 */ () => {
  for (const [name, policy] of Object.entries({ csp, devCsp })) {
    assert.equal(typeof policy, 'object');
    for (const [directive, sources] of Object.entries(policy)) {
      assert.ok(Array.isArray(sources) && sources.length > 0, directive);
      assert.equal(new Set(sources).size, sources.length, directive);
      for (const value of sources) {
        assert.equal(value.includes('*'), false, `${name}: ${directive}`);
        assert.doesNotMatch(value, /unsafe-eval|wasm-unsafe-eval|unsafe-hashes|^blob:|^(?:https?|wss?):$/);
        if (value === "'unsafe-inline'") assert.ok(name === 'devCsp' && ['script-src', 'style-src'].includes(directive));
      }
    }
  }
  assert.deepEqual(csp['connect-src'], ['ipc://localhost', 'http://ipc.localhost']);
  assert.deepEqual(csp['script-src'], ["'self'"]);
  assert.deepEqual(csp['style-src'], ["'self'"]);
  assert.deepEqual(csp['img-src'], ["'self'", 'data:']);
});

test('开发只为 React 前导脚本、Vite CSS 和本机 HMR 增加所需来源', /* 验证开发放宽点与实际固定端口相符，其他资源策略与生产一致。 */ () => {
  assert.equal(config.build.devUrl, 'http://localhost:5273');
  assert.deepEqual(devCsp['script-src'], ["'self'", "'unsafe-inline'"]);
  assert.deepEqual(devCsp['style-src'], ["'self'", "'unsafe-inline'"]);
  assert.deepEqual(devCsp['connect-src'], ["'self'", ...csp['connect-src'], 'ws://localhost:5273', 'ws://127.0.0.1:5273']);
  for (const directive of Object.keys(csp)) {
    if (!['script-src', 'style-src', 'connect-src'].includes(directive)) assert.deepEqual(devCsp[directive], csp[directive], directive);
  }
  const viteClient = source('node_modules/vite/dist/client/client.mjs');
  assert.match(viteClient, /function updateStyle\(/);
  assert.match(viteClient, /style\.textContent = content/);
  assert.match(viteClient, /new WebSocket\(/);
  assert.match(source('node_modules/@vitejs/plugin-react/dist/index.js'), /getPreambleCode\(base\)/);
});

test('专用桌面开发配置发送 devCsp，PWA 原配置保持独立', /* 用 Vite 内存 runner 解析配置，不监听端口、不生成配置 bundle、不启动 GUI。 */ async () => {
  const projectPath = fileURLToPath(root);
  const desktop = await loadConfigFromFile({ command: 'serve', mode: 'development' }, fileURLToPath(new URL('vite.desktop.config.ts', root)), projectPath, 'silent', undefined, 'runner');
  assert.ok(desktop);
  const expected = Object.entries(devCsp).map(/* 将期望指令转成响应头文本，检查配置读取的是同一份 devCsp。 */ ([directive, sources]) => `${directive} ${sources.join(' ')}`).join('; ');
  assert.equal(desktop.config.server.headers['Content-Security-Policy'], expected);
  assert.equal(desktop.config.server.host, 'localhost');
  assert.equal(desktop.config.server.port, 5273);
  assert.equal(desktop.config.server.strictPort, true);
  assert.deepEqual(desktop.config.server.hmr, { protocol: 'ws', host: 'localhost', port: 5273 });
  const original = await loadConfigFromFile({ command: 'serve', mode: 'web' }, fileURLToPath(new URL('vite.config.ts', root)), projectPath, 'silent', undefined, 'runner');
  assert.equal(original.config.server.headers?.['Content-Security-Policy'], undefined);
  const pkg = JSON.parse(source('package.json'));
  assert.equal(pkg.scripts['dev:desktop'], 'vite --config vite.desktop.config.ts');
  assert.equal(config.build.beforeDevCommand, 'pnpm dev:desktop');
  assert.equal(pkg.scripts.dev, 'vite');
});

test('主窗口与快速捕获共享本地入口，模块导入和 CSS 不需要远程源', /* 检查两个 WebView 的源码入口及当前 CSS 资源需求，入口源码变化时要求重新核对。 */ () => {
  assert.equal(config.app.windows[0].label, 'main');
  assert.match(source('src-tauri/src/lib.rs'), /WebviewUrl::App\("index\.html"\.into\(\)\)/);
  assert.match(source('src-tauri/src/capture.rs'), /WINDOW_LABEL: &str = "capture"/);
  assert.match(source('src/main.tsx'), /label === 'capture' \? <CaptureApp/);
  assert.match(source('index.html'), /src="\/src\/main\.tsx"/);
  assert.match(source('src/app/SettingsDialog.tsx'), /import\('@tauri-apps\/plugin-autostart'\)/);
  for (const entry of readdirSync(new URL('src/styles/', root))) {
    if (entry.endsWith('.css')) assert.doesNotMatch(source(`src/styles/${entry}`), /@font-face|@import|url\(/i, entry);
  }
  assert.match(source('src/styles/tokens.css'), /Segoe UI/);
  assert.match(source('src/pwa/client.ts'), /isNative\(\) \|\| import\.meta\.env\.MODE !== 'web'/);
});

test('二维码使用 PNG data URL，附件通过原生系统程序打开', /* 核对生成器默认 MIME 及调用方，避免为官方授权网页或任意文件增加 WebView 来源。 */ () => {
  const notification = source('src/app/NotificationSettings.tsx');
  assert.match(notification, /QRCode\.toDataURL\(url,/);
  assert.match(notification, /src=\{qr\}/);
  assert.match(source('node_modules/qrcode/lib/renderer/canvas.js'), /opts\.type \|\| 'image\/png'/);
  assert.match(source('src/data/store.ts'), /isNative\(\) \? tauriBackend : browserBackend/);
  assert.match(source('src/data/backendTauri.ts'), /invoke\(/);
  const commands = source('src-tauri/src/commands.rs');
  const openAttachment = commands.slice(commands.indexOf('pub fn attachment_open('), commands.indexOf('pub fn attachment_reveal('));
  assert.match(openAttachment, /Command::new\("explorer"\)/);
  assert.match(openAttachment, /Command::new\("open"\)/);
  assert.match(openAttachment, /Command::new\("xdg-open"\)/);
  assert.equal(csp['img-src'].includes('asset:'), false);
});

test('当前 React DOM style 路径是属性写入，原始 style 属性仍拒绝', /* 核对依赖实现和自维护调用点；这些源码证据不能代替 WebView2 中的实际 CSSOM/CSP 行为验证。 */ () => {
  for (const mode of ['production', 'development']) {
    const react = source(`node_modules/react-dom/cjs/react-dom-client.${mode}.js`);
    const start = react.indexOf('function setValueForStyle(');
    const end = react.indexOf('function isCustomElement(', start);
    assert.ok(start >= 0 && end > start);
    const styleImplementation = react.slice(start, end);
    assert.match(styleImplementation, /style\.setProperty\(styleName, value\)/);
    assert.match(styleImplementation, /style\[styleName\] =/);
    assert.doesNotMatch(styleImplementation, /setAttribute|cssText/);
  }
  for (const path of codeFiles()) {
    assert.doesNotMatch(readFileSync(path, 'utf8'), /\.cssText\s*=|setAttribute\(\s*['"]style['"]|dangerouslySetInnerHTML|<style\b/, fileURLToPath(path));
  }
  assert.match(source('src/app/ListDialog.tsx'), /style=\{\{ margin: 0, padding: 0, border: 0, minWidth: 0 \}\}/);
  assert.match(source('src/hooks/useMobileLayout.ts'), /\.style\.setProperty\(/);
  assert.deepEqual(csp['style-src-attr'], ["'none'"]);
});
