# 开源与源码更新指南

当前产品名称为「褶隙 / Zhexii」，版本为 V 0.1.1，沿用仓库根目录的 [MIT 许可证](../LICENSE)。公开仓库为 [Yanni102x/Zhexii](https://github.com/Yanni102x/Zhexii)，国内源码镜像为 [yanni102x/zhexii](https://gitee.com/yanni102x/zhexii)。本指南说明源码范围、独立导出和后续更新方式。

**V 0.1.1 为开发预览源码更新，尚未发布正式 Release。** 功能仍在完善，真实更新链路尚待接入，原生版更新仍为本地模拟。源码公开和构建验证通过不代表功能已完善或已具备正式发布条件。完整变更见 [V 0.1.1 更新说明](release-notes-v0.1.1.md)。

## 源码包包含什么

- React / TypeScript 前端、Rust 后端、SQLite 迁移和原生配置。
- 当前品牌图标、图形源文件、PWA 资源和生成脚本。
- 依赖清单与锁文件、自动化测试、使用和开发文档。
- 许可证、贡献指南、安全说明、问题模板和 GitHub 工作流。

源码包不包含原 `.git`、私人提交身份、远端配置、用户任务、数据库、附件、备份、同步凭据、签名私钥、本机 SDK、依赖缓存或已构建程序。逐文件 SHA-256 清单位于源码目录旁的 `.manifest.json` 文件中。

## 本地验证

Node.js 24 和 pnpm 11.7.0 可运行网页版。Windows 桌面端还需要 Rust、MSVC 构建工具、Windows SDK 和 WebView2 Runtime；完整环境见 [开发说明](development.md)。

```sh
pnpm install --frozen-lockfile
pnpm version:check
pnpm privacy:check
pnpm test
pnpm build
pnpm web:build
```

```sh
cargo test --locked --manifest-path src-tauri/Cargo.toml --lib
cargo check --locked --manifest-path src-tauri/Cargo.toml --all-targets
```

构建桌面安装包使用 `pnpm app:build`。Android 环境与测试签名边界见 [安卓版说明](android.md)；本地 MCP 服务见 [Agent 接口](agent-api.md)。普通测试不会自动调用真实云端账户。

## 建立公开仓库

1. 使用干净源码目录或解压源码包，不复制原工作目录的 `.git`。
2. 在托管平台新建目标仓库，将源码目录内的文件提交进去，包括 `.github`、`.gitignore` 和锁文件。不要把构建缓存、个人配置或用户数据补回去。
3. 使用 Git 时，先配置打算公开的提交身份，再运行 `git init -b main` 并创建首次提交。按托管平台提供的实际地址配置远端。
4. 保留已有版权与许可声明。引入第三方代码、字体或素材时，同时保留对应许可和来源说明。
5. 首次推送后检查 Source checks 工作流。GitHub Actions、Pages 和 Release 均需在目标仓库中单独核对，源码导出不会创建远端仓库或自动公开发布。

Windows 构建工作流可手动触发，或由匹配当前版本的标签触发；工作流只收集构建产物，不自动创建公开 Release。Pages 仅手动发布。更新下载目前仍是模拟实现，不能描述为已支持真实在线升级。

## 保留的兼容名称

产品界面与安装包使用 Zhexii。`peoples-todo` 包名、`cn.peoples.todo` 应用标识、数据库名称、`PeoplesTodo-Sync/` 同步目录和 Agent 接口中的已有名称保留，以兼容已有数据与客户端配置。`package.json` 的 `private: true` 用于避免误发 npm 包，不影响以源码形式开源。

## 后续更新

日常开发继续使用原工作目录；公开工作副本保留自己的 `.git`、公开提交身份以及 GitHub、Gitee 两个远端。每次先导出到新的临时目录，复查差异，再将通过检查的源码文件同步到公开工作副本、提交并分别推送到 GitHub 和 Gitee，核对两边的 `main` 提交一致。Gitee 镜像使用同一公开工作副本手动推送，未配置平台间自动同步。不要复制原项目的 `.git`，也不要覆盖公开工作副本已有的 `.git`。

在工作副本中运行下列命令，可再次生成不含原 Git 历史的独立源码目录。目标必须位于项目外且尚不存在。

```sh
pnpm source:export --output ../Zhexii-0.1.1-open-source
```

修改代码、文档或配置后应重新执行扫描和导出。扫描规则与验证边界见 [公开源码检查记录](public-source-review.md)，敏感问题处理见 [安全说明](../SECURITY.md)。
