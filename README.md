# 褶隙 · Zhexii

![褶隙图标](src-tauri/icons/128x128.png)

**收起纷繁，留一道余地。**

**当前状态：V 0.1.3 开发预览候选，仅供未签名审阅。** 源码地址为 [GitHub 项目仓库](https://github.com/Yanni102x/Zhexii)与 [Gitee 国内源码镜像](https://gitee.com/yanni102x/zhexii)。候选已接入保存失败恢复、强制 Ed25519 更新验签、桌面 CSP 和搜索优化；生产公钥仍为空，更新与正式签名发布失败关闭。本轮自动回归、构建与候选静态验收已通过，详情见[本轮验证记录](docs/update-validation-v0.1.3.md)，真实 GUI、安装与跨版本升级尚未执行。变更见 [V 0.1.3 更新说明](docs/release-notes-v0.1.3.md)，发布条件见[发布说明](docs/releasing.md)。V 0.1.1 的模拟入口需可信手动引导；V 0.1.2 不具备强制验签能力，历史事实见 [V 0.1.2 更新说明](docs/release-notes-v0.1.2.md)。

当前应用与安装包采用「褶隙 / Zhexii」名称及折面图标。设计来源、动效和接入说明见 [品牌说明](docs/branding.md)，[图标与动态预览](docs/brand/zhexii/index.html)可查看完整方案。有限近似核查的范围与未完成事项见 [核查记录](docs/brand/zhexii/review.md)。

本地优先的 Windows / Android / 网页待办清单，使用 React、TypeScript、Tauri 2 和 SQLite 构建。桌面交互参考 Microsoft To Do，安卓界面参考现代 Apple UI 的大标题、分组卡片与半透明导航。

默认无需账号，数据保存在当前设备的应用数据目录。可自行配置 WebDAV、GitHub 或 S3 同步；Windows 端还支持文件夹同步。本项目为独立实现，与 Microsoft 无隶属或授权关系。

## 功能

- **任务管理**：清单与分组、步骤、备注、重要标记、截止日期、提醒、重复任务、附件。
- **每日安排**：我的一天、到期计划、昨日未完成与重要任务建议。
- **高效操作**：搜索、键盘导航、多选、批量操作、拖拽排序、撤销删除。
- **完成反馈**：勾选完成后先保存，再短暂淡出并收起任务；保存失败保留任务，减少动态效果时跳过动画。
- **快速捕获**：默认 `Ctrl+Alt+N` 唤起独立窗口，第一行作为标题，其余内容作为备注；保存后可定位目标清单。
- **外观**：浅色、深色、宣纸、跟随系统主题，以及 8 种可独立选择的配色；清单图标支持按用途分组的 96 个 emoji 备选和自定义输入。
- **界面语言**：默认简体中文，可在设置顶部切换 English，立即生效并保存；桌面、手机、快速捕获、日期与提示文案统一切换。
- **本地数据**：SQLite、JSON 备份、可选自有存储同步，无内置分析或遥测上报。
- **Agent 接口**：独立 MCP stdio 服务，支持任务、清单和步骤操作，规则按需读取、默认分页摘要，支持版本检查和幂等重试；默认只读。
- **Windows 软件更新**：GitHub / Gitee 真实发布检查、自动检查频率、实际字节下载进度、取消重试；候选要求独立 Ed25519 签名绑定最终安装器，当前缺生产公钥时拒绝更新。保存恢复未完成时阻止打开安装器；安装仍由用户点击确认。

全新数据首次启动默认跟随系统主题；原生版创建 5 条、网页版创建 3 条可删除的引导任务。已有用户升级不会被重复加入引导。

## 使用

网页版支持主屏幕安装、离线任务、可选本机密码保护、加密备份和网页更新，并可配置与原生格式兼容的 GitHub 私有仓库 / WebDAV / S3 同步。同步凭据仅保留在当前页面，远端文档没有端到端加密，附件文件仍由原生版管理。无需苹果开发者会员；本地构建运行 `pnpm web:build`、`pnpm web:preview`。GitHub Pages 手动发布、跨域配置与能力边界见 [网页版说明](docs/web.md)。

源码位于 [GitHub](https://github.com/Yanni102x/Zhexii) 和 [Gitee](https://gitee.com/yanni102x/zhexii)。可按下文构建开发预览候选；在线更新还需经确认的生产公钥、受控签名及实际公开的安装包、元数据和原始签名。源码提交与稳定标签构建均不会自动创建正式 Release。两阶段签名发布与 Gitee 镜像要求见[发布说明](docs/releasing.md)。

- 免安装 EXE 可直接运行，但需要系统具备 WebView2 Runtime。
- “便携版”表示免安装，**数据仍在当前用户的应用数据目录中**，不会自动放在 EXE 旁。
- 关闭主窗口会退出应用；退出后系统提醒和快速捕获不再运行。
- 所有快捷键统一位于 **设置 → 快捷键**。全局快捷键冲突时，可在这里改用其他组合。
- 快速捕获未勾选“我的一天”时，任务只进入选定清单；成功提示中的“查看”可定位任务。

更多说明见 [使用指南](docs/usage.md) 和 [数据与隐私](docs/privacy.md)。

Agent 接入：运行 `pnpm agent:build` 构建独立服务，按 [接口说明](docs/agent-api.md) 配置 MCP 客户端。业务语义见 [Agent 程序规则](docs/agent-rules.md)，服务也会向 agent 直接提供这些规则。

## 开发

主要验证平台：**Windows x64**。其他桌面平台尚未完成验收。

新增安卓 ARM64 构建入口与手机界面，环境准备、构建命令和首版功能边界见 [安卓版说明](docs/android.md)。浏览器窗口缩窄到 760px 以下即可预览手机界面。

环境要求：

- Node.js 24；pnpm 11.7.0。
- Rust 1.90 或更高版本，以及 Windows MSVC 构建工具。
- Windows SDK 和 WebView2 Runtime。

```sh
pnpm install --frozen-lockfile
pnpm dev                 # 网页开发预览，使用 IndexedDB 本地保存
pnpm app                 # Tauri 桌面开发
pnpm test                # 前端数据回归
pnpm build               # Tauri 前端生产构建
pnpm web:build           # PWA 生产构建，输出 dist-web/
pnpm web:preview         # 本地预览 PWA
```

```sh
cd src-tauri
cargo test --locked --lib
cargo check --locked --all-targets
```

桌面打包：

```sh
pnpm app:build           # Windows x64 EXE 与 NSIS 安装包
```

首次下载依赖需要联网。项目不强制使用第三方包镜像；本地镜像配置请放入被忽略的本机配置中。

详见 [开发说明](docs/development.md) 和 [发布说明](docs/releasing.md)。

## 目录

```text
.github/             GitHub 检查、构建及问题模板
config/              无凭据的可选配置示例
docs/                使用、隐私、架构、开发与发布文档
scripts/             版本检查、公开文件检查与干净源码导出
src/                 React / TypeScript 界面与业务逻辑
src-tauri/           Rust 桌面集成、SQLite 迁移、图标及配置
tests/               前端数据回归测试
CONTRIBUTING.md      贡献约定
SECURITY.md          安全问题与敏感信息处理
```

`node_modules/`、`dist/`、`dist-web/`、`src-tauri/target/`、本地数据库、日志、备份和凭据均不属于公开源码。

## 数据与限制

- 数据库默认位于 `%APPDATA%\cn.peoples.todo\peoples-todo.db`；附件位于同目录的 `files/`。
- JSON 备份包含任务、清单、步骤和设置，**不是脱敏样例**，可能包含同步凭据；不要提交到仓库或附到公开 Issue。
- JSON 备份不包含附件本体或附件关联元数据；完整离线迁移需在退出应用后备份整个应用数据目录。
- 同步使用记录级最后写入优先（LWW），同一任务在多台设备同时编辑仍可能覆盖一侧修改；请同时升级各设备。
- GitHub 同步只传附件元数据；文件夹、WebDAV 和 S3 可传附件本体。
- 各同步方式统一使用 `PeoplesTodo-Sync/` 专用目录；WebDAV 首次同步自动创建目录。旧路径首次迁移会保留原文件，各设备应一起升级。
- 不提供共享清单、任务分配或 Outlook 集成；系统通知点击定位仍受桌面插件能力限制。
- 候选的独立更新签名与 Windows Authenticode 分开管理；当前未配置 Windows 代码签名，程序和安装包可能显示未知发布者。生产更新公钥和签名来源尚未确认，未签名审阅包不能用于更新或正式发布。

## 贡献与安全

提交改动前请阅读 [贡献约定](CONTRIBUTING.md)。提交公开问题时只使用合成任务和已脱敏截图，不要上传数据库、同步文件、备份或凭据。安全问题按 [安全说明](SECURITY.md) 处理。

## 许可证

本项目代码与仓库内原创图标采用 [MIT 许可证](LICENSE)，允许商用、修改和再分发，需保留版权与许可声明。第三方依赖继续遵循各自的许可证；范围、锁摘要、许可正文及未解决的来源问题见[第三方许可记录](docs/dependency-licenses.md)与[完整声明](docs/THIRD_PARTY_NOTICES.txt)。素材权利链和维护者签认仍需单独完成。

本仓库使用 `pnpm source:export` 导出的干净源码建立独立 Git 历史。后续导出和公开更新步骤见 [开源准备指南](docs/open-source.md)，脱敏范围及验证记录见 [公开源码检查记录](docs/public-source-review.md)。
