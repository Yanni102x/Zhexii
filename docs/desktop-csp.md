# 桌面 CSP 的策略与静态证据

本说明覆盖 Tauri 桌面 WebView 的生产策略、独立开发策略和可复查的本地源码证据。即使静态测试与配置解析通过，也不能证明 Windows WebView2 已完成运行时 CSP 兼容性验收。本文所列 GUI 检查均未执行；没有启动产品 GUI、安装器或真实同步。

## 策略边界

`src-tauri/tauri.conf.json` 的 `app.security.csp` 用于打包资源，`devCsp` 用于开发。保留 `dangerousDisableAssetCspModification: false`，让 Tauri 继续添加自己管理的脚本、样式 hash/nonce；未设置 `script-src-elem` 或 `style-src-elem`，避免这些更具体的指令遮蔽 Tauri 对父指令的追加。`assetProtocol` 显式关闭、scope 为空。

| 指令 | 生产 | 开发 | 原因 |
| --- | --- | --- | --- |
| `default-src` | `'none'` | 相同 | 未单独列出的资源默认拒绝 |
| `script-src` | `'self'` | `'self' 'unsafe-inline'` | 本地构建模块；开发额外支持 React 刷新前导脚本 |
| `script-src-attr` | `'none'` | 相同 | 拒绝 HTML 事件处理属性 |
| `style-src` | `'self'` | `'self' 'unsafe-inline'` | 构建输出 CSS；开发额外支持 Vite 注入的 `<style>` |
| `style-src-attr` | `'none'` | 相同 | 原始 style 属性未获准，见下文 React CSSOM 说明 |
| `img-src` | `'self' data:` | 相同 | 打包图标、PNG 二维码 |
| `connect-src` | `ipc://localhost http://ipc.localhost` | 额外 `'self' ws://localhost:5273 ws://127.0.0.1:5273` | Tauri IPC；开发模块请求、固定端口 HMR |
| `font-src` | `'none'` | 相同 | 当前字体均为系统字体，没有字体文件加载 |
| `media-src` | `'none'` | 相同 | 当前声音由 Web Audio 振荡器产生，没有媒体文件 |
| `base-uri`、`object-src`、`frame-src`、`worker-src`、`form-action` | `'none'` | 相同 | 当前桌面不需要 base 改写、嵌入对象、子框架、工作线程或 HTML 表单提交 |

两份策略都没有通配来源、`unsafe-eval`、`wasm-unsafe-eval`、`blob:`，也没有为网络更新、云同步或通知渠道放行外网地址。生产没有 `unsafe-inline`。`data:` 仅在图片指令放行；CSP 无法把它细分为只允许 `data:image/png`，因此它实际也允许其他 data 图片格式，这是当前二维码实现保留的范围。

没有配置 `frame-ancestors`：该指令不适用于 CSP meta，不能将跨平台的 meta 注入当作防嵌入证据。策略也不是 Rust 网络访问限制、Tauri 命令权限或 HTML 顶层导航白名单；这些边界继续由原生代码、capability 与导航处理负责。CSP 不能代替文本转义和命令参数校验。

## 开发入口为何需要独立配置

原 `vite.config.ts` 的实际端口是 **5273**，`strictPort: true`；设置 `TAURI_DEV_HOST` 时，其移动设备 HMR 分支使用 5274。桌面专用 `vite.desktop.config.ts` 复用原配置，但把服务器与 HMR 明确限制为 `localhost:5273`，从 `app.security.devCsp` 序列化 `Content-Security-Policy` 响应头。它不使用任意 `TAURI_DEV_HOST`，移动端继续使用原配置；它也不替换 PWA 的构建入口。

Tauri 的 schema 支持 `devCsp`，但不能据此假定桌面开发服务器发送了 CSP。本轮按实际 Cargo.lock 复核 `tauri 2.12.7` 的源码：`src/manager/webview.rs` 的 `PROXY_DEV_SERVER = cfg!(all(dev, mobile))`，桌面开发直接访问 `devUrl`；`src/protocol/tauri.rs` 的 CSP 响应头附加发生在 Tauri 协议处理路径。专用 Vite 配置保证开发文档响应实际具有同一策略来源，避免只填配置却没有送达策略。

桌面脚本已配置为 `dev:desktop: vite --config vite.desktop.config.ts`，Tauri `beforeDevCommand` 已接为 `pnpm dev:desktop`。`pnpm dev` 仍使用原 `vite.config.ts`，不能拿普通浏览器开发页当作桌面 CSP 验证。静态测试检查专用配置解析后的响应头和脚本串联；这些断言不是浏览器接收响应和实际连接成功的证据。

开发中的 `script-src 'unsafe-inline'` 对应已装 `@vitejs/plugin-react/dist/index.js` 的 `transformIndexHtml` 注入模块前导脚本；`style-src 'unsafe-inline'` 对应 Vite `dist/client/client.mjs` 的 `updateStyle` 创建 style 并赋 `textContent`。没有为便利 HMR 增加 eval。生产使用构建模块和 CSS，不继承这些内联例外。新增 nonce 机制可以进一步收紧开发策略，但需要同时正确处理 Vite 动态 CSS、前导脚本和响应 nonce，本次没有引入固定 nonce 或假称已完成该机制。

## 资源与源码证据

以下均来自当前磁盘源码及已安装依赖，不来自 GUI 运行记录。依赖源文件位置按包内路径描述，不把本机 Cargo 缓存绝对路径写入公开文档。

| 需求 | 源码证据 | CSP 决策 |
| --- | --- | --- |
| 主窗口与快速捕获 | 配置中的主窗口 `main`；`src-tauri/src/lib.rs` 以 `capture::WINDOW_LABEL` 和 `WebviewUrl::App("index.html".into())` 创建捕获窗；`src/main.tsx` 按窗口 label 选择 `App` / `CaptureApp` | 两个窗口共用本地入口和全局 security 策略 |
| IPC 与通道下载进度 | `src/data/backendTauri.ts` 的 `invoke`；`src/data/nativeUpdates.ts` 的 `invoke` / `Channel`；Tauri 2.12.7 `scripts/ipc-protocol.js` 向 `convertFileSrc(cmd, 'ipc')` 发 POST；`scripts/core.js` Windows 路径为 `http://ipc.localhost/...`，其他桌面为 `ipc://localhost/...` | 只放行这两个明确 IPC 来源；当前窗口未开启 HTTPS 自定义协议。将来启用 `useHttpsScheme` 时须复核 |
| 动态 import | `src/app/SettingsDialog.tsx` 的 autostart，`src/data/nativeUpdates.ts` 的 API/本地 store，`src/data/platform/files.ts` 的 dialog，`src/app/AndroidReminderSettings.tsx` 的 notification | 都是本地包导入，构建后来自自身资源；没有 CDN |
| CSS 与字体 | `src/main.tsx` 静态导入各 CSS；`src/styles/tokens.css` / `mobile.css` 选择系统字体；当前 `src/styles/*.css` 未使用 `@font-face`、`@import` 或 `url(...)` | CSS `'self'`；字体文件来源不开放。未来加字体文件时必须更新策略与测试 |
| 应用图标 | `src/components/AppIcon.tsx` 的打包 SVG 图片；`index.html` 的本地 favicon | 图片 `'self'`。动画 SVG 自含 style，其 WebView 中的实际表现仍待运行验证 |
| 通知二维码 | `src/app/NotificationSettings.tsx` 调 `verifiedBindingUrl` 后 `QRCode.toDataURL`，以 `<img src={qr}>` 显示；qrcode 1.5.4 的 `lib/renderer/canvas.js` 默认 `image/png`，浏览器入口使用该 canvas renderer | 图片额外 `data:`；授权 URL 仅为编码内容，WebView 不直接加载官方授权网页 |
| 附件打开 | `src-tauri/src/commands.rs` 的 `attachment_open` 使用 `explorer` / `open` / `xdg-open` | 不为附件增加 `asset:`、`file:`、远程图片或内嵌预览 |
| 外网与 PWA | `src/data/store.ts` 按 `isNative()` 选 tauri/backend；同步、更新、通知通过原生 invoke；`src/pwa/client.ts` 的 `startPwa()` 在 native 或非 web mode 时返回 | WebView 无外网连接来源；桌面 `worker-src 'none'`。PWA 的独立网页策略没有修改 |
| CSP 注入 | Tauri 2.12.7 `src/manager/mod.rs` 的 `set_csp`、`replace_csp_nonce`；tauri-codegen 2.7.6 `src/context.rs` / `embedded_assets.rs`；tauri-utils 2.10.4 `src/html2.rs` | 保持默认的 CSP 修改，实际最终 hash/nonce 响应须由原生构建/GUI复核 |

Tauri IPC 在自定义协议被阻挡时存在 postMessage 回退。本策略明确放行正常 fetch IPC 来源，不能把“回退后看似可用”当作正确来源配置的运行证据。

## React style 与原始 style 属性

当前 `createRoot` 的客户端渲染会在组件中接收样式对象。例如 `ListDialog` 的 fieldset 复位样式、`ui.tsx` 弹层位置与宽高、清单颜色、`useMobileLayout.ts` 的 `document.documentElement.style.setProperty`。检查已装 React DOM 的 `cjs/react-dom-client.production.js` 与 `.development.js`，其 `setValueForStyle` / `setValueForStyles` 取得 `node.style`，普通值通过 `style[styleName] = ...` 写入，自定义变量通过 `style.setProperty(...)` 写入。该路径没有把整个对象改成 `setAttribute('style', ...)` 或 `cssText`。

CSSOM 的单个属性写入与 HTML 中的原始 `style="..."`、直接 `setAttribute('style', ...)`、注入 `<style>` 是不同入口。因此不能仅看到 JSX `style={{ ... }}` 就推断必须开放全部内联样式。本次生产使用 `style-src 'self'` 和 `style-src-attr 'none'`；开发只因 Vite style 元素开放 style-src，仍拒绝原始样式属性。测试检查 React DOM 当前实现和自维护 TS/TSX 中危险入口，保证以后切换实现时要求重新审查；源码扫描不是完整数据流分析，也没有模拟浏览器 CSP 引擎。CSSOM 在目标 WebView2 中的实际布局、动画和违规事件仍待授权后验证。

## 验证方式与未执行项目

可运行专项 Node 测试：

```sh
node --test tests/desktop-csp.test.mjs
```

测试只读取项目源码、前端依赖与 Tauri schema，并用 Vite `runner` 在内存中解析配置；不启动开发服务器、不监听端口、不生成配置 bundle，不访问真实数据库或凭据。它校验策略拒绝项、IPC 来源、资源需求、开发响应头配置、开发脚本串联，以及 React style 的源码实现。全局测试经项目的 TypeScript loader 运行时也应验证该配置解析路径。全局集成中的前端、网页和 Rust 检查结果见 [V0.1.3 验证记录](update-validation-v0.1.3.md)；本专项本身不运行 Cargo。

以下均**未执行**，不得标记为运行兼容性通过：

- Windows 原生生产构建最终 CSP header/hash/nonce 及 WebView2 的 `securitypolicyviolation` 采集。
- 主窗口启动、重载、隐藏/恢复，快速捕获热键、输入、保存、关闭/再次显示，两窗口 IPC 与事件通信。
- 弹层定位、对话框宽高、清单配色、fieldset 样式复位、视口 CSS 变量和动画 SVG。
- 使用合成授权内容的二维码生成与显示；不需要真实绑定或真实通知来完成这项检查。
- 合成附件的选择与系统打开；不操作用户附件或 `.local`。
- 专用桌面开发响应头在 WebView 中的接收、React Fast Refresh、CSS HMR、WebSocket 断开/重连和错误浮层。
- 生产下原始内联脚本/事件属性/原始样式属性、远程脚本/图片/连接、iframe/object/worker 被拒绝的浏览器行为。
- 生产原生更新下载进度 Channel、离线错误提示等交互在新策略下的实际表现。无需真实云同步即可使用隔离合成条件验收。
- 非 Windows 桌面平台自定义协议及 CSSOM 的运行差异。

这些检查应在获准的隔离 GUI 环境中使用合成数据完成。静态通过不等于候选安装包或真实升级验收通过。
