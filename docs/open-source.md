# 开源与源码更新指南

当前产品名称为「褶隙 / Zhexii」，候选版本为 V 0.1.3，沿用仓库根目录的 [MIT 许可证](../LICENSE)。源码仓库地址为 [Yanni102x/Zhexii](https://github.com/Yanni102x/Zhexii)，国内源码镜像地址为 [yanni102x/zhexii](https://gitee.com/yanni102x/zhexii)。独立源码导出与远端可见性分别核验，公开仓库还需单独提供合法签名的 Release 才能用于在线更新。本指南说明源码范围、独立导出和后续更新方式。

**V 0.1.3 当前仅供未签名开发审阅，尚未正式发布。** 候选接入保存失败恢复、强制更新验签、桌面 CSP 与搜索优化；生产信任公钥仍为空，缺钥或缺签拒绝更新及正式签名发布。最终测试、构建与交付须按[本轮验证记录](update-validation-v0.1.3.md)的实际结果核对，真实 GUI、安装、重启与跨版本升级尚未执行。变更见 [V 0.1.3 更新说明](release-notes-v0.1.3.md)；[V 0.1.2 更新说明](release-notes-v0.1.2.md)和 V 0.1.1 的[清理审计](cleanup-review.md)保留为历史记录。

## 源码包包含什么

- React / TypeScript 前端、Rust 后端、SQLite 迁移和原生配置。
- 当前品牌图标、图形源文件、PWA 资源和生成脚本。
- 依赖清单与锁文件、自动化测试、使用和开发文档。
- MIT 许可证、[第三方许可清单](dependency-licenses.md)与原始声明、贡献指南、安全说明、问题模板和 GitHub 工作流。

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

Windows 构建工作流可手动触发，或由匹配当前版本的标签触发；第一阶段均只生成带 `UPDATE-REVIEW-ONLY.txt` 的未签名审阅 artifact，稳定 tag push 不自动创建公开 Release。第二阶段由原仓库精确稳定标签上的手动 dispatch 提供源 run、标签、原始元数据及签名；无 checkout publisher 核对构建来源与标签提交，使用固定生产公钥独立验签后才可发布，拒绝覆盖已有 Release。当前公钥为空，正式流程失败关闭；生产公钥、受控签名来源、隔离验收环境及 GUI/安装/发布授权仍待补齐。Gitee 二进制镜像需独立上传同一交付字节；Pages 仍仅手动发布。首次可信引导、残余标签竞态及发布条件见[发布说明](releasing.md)。

## 保留的兼容名称

产品界面与安装包使用 Zhexii。`peoples-todo` 包名、`cn.peoples.todo` 应用标识、数据库名称、`PeoplesTodo-Sync/` 同步目录和 Agent 接口中的已有名称保留，以兼容已有数据与客户端配置。`package.json` 的 `private: true` 用于避免误发 npm 包，不影响以源码形式开源。

## 后续更新

日常开发继续使用原工作目录；公开工作副本保留自己的 `.git`、公开提交身份以及 GitHub、Gitee 两个远端。每次先导出到新的临时目录，复查差异，再将通过检查的源码文件同步到公开工作副本、提交并分别推送到 GitHub 和 Gitee，核对两边的 `main` 提交一致。Gitee 镜像使用同一公开工作副本手动推送，未配置平台间自动同步。不要复制原项目的 `.git`，也不要覆盖公开工作副本已有的 `.git`。

在工作副本中运行下列命令，可再次生成不含原 Git 历史的独立源码目录。目标必须位于项目外且尚不存在。

```sh
pnpm source:export --output ../Zhexii-0.1.3-open-source
```

修改代码、文档或配置后应重新执行扫描和导出。扫描规则与验证边界见 [公开源码检查记录](public-source-review.md)，敏感问题处理见 [安全说明](../SECURITY.md)。
