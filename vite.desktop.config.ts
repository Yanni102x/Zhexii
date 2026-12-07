import { readFileSync } from 'node:fs';
import { defineConfig, mergeConfig } from 'vite';
import baseConfig from './vite.config';

// 桌面开发直连 Vite，由服务器发送与 Tauri devCsp 相同的策略；网页/PWA 保持原入口。
const tauriConfig = JSON.parse(readFileSync(new URL('./src-tauri/tauri.conf.json', import.meta.url), 'utf8'));
const policy: Record<string, string[]> = tauriConfig.app.security.devCsp;
if (!policy || typeof policy !== 'object' || Array.isArray(policy)) {
  throw new Error('桌面开发必须配置 app.security.devCsp');
}
const csp = Object.entries(policy).map(/* 按 CSP 指令格式序列化配置，配置缺失或来源不是数组时拒绝启动。 */ ([directive, sources]) => {
  if (!Array.isArray(sources) || sources.length === 0) throw new Error(`桌面开发 CSP 指令缺少来源：${directive}`);
  return `${directive} ${sources.join(' ')}`;
}).join('; ');

export default defineConfig(mergeConfig(baseConfig, {
  server: {
    // 独立限制为桌面本机开发；移动端 TAURI_DEV_HOST 仍由原 vite.config.ts 处理。
    host: 'localhost',
    port: 5273,
    strictPort: true,
    hmr: { protocol: 'ws', host: 'localhost', port: 5273 },
    headers: { 'Content-Security-Policy': csp },
  },
}));
