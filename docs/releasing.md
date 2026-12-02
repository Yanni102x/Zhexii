# 发布说明

**当前状态：V 0.1.1 开发预览源码更新，尚未发布正式 Release，也尚不具备正式发布条件。** 公开源码仓库为 [Yanni102x/Zhexii](https://github.com/Yanni102x/Zhexii)，国内源码镜像为 [Gitee](https://gitee.com/yanni102x/zhexii)；本次版本说明见 [V 0.1.1 更新说明](release-notes-v0.1.1.md)，以下二进制与网页发布步骤供后续使用。

发布前仍需完善功能并完成验收、接入真实 Release 与安装包国内镜像，以及用真实的检查、下载和安装流程替换原生版的本地模拟更新。现有测试和构建结果不代表这些工作已经完成。

产品名称为 **Zhexii（褶隙）**。Windows 构建输出 `Zhexii.exe` 与 `Zhexii_<版本>_x64-setup.exe`；发布收集脚本从 Tauri 配置读取名称。升级时沿用 `cn.peoples.todo` 数据目录与既有同步格式。

## 发布结构与边界

源码仓库保存代码、迁移、图标、锁文件、测试和文档。可执行文件与安装包放在 GitHub Release 或 Actions 构建产物中，不提交 `target/`、`dist/`、任务数据库、备份或本地配置。

当前版本由以下位置共同维护，`pnpm version:check` 会检查一致性：

- `package.json`
- `src-tauri/Cargo.toml` 与 `src-tauri/Cargo.lock`
- `src-tauri/tauri.conf.json`
- 设置页与更新检查通过 `src/data/version.ts` 读取 `package.json` 中的版本，无需单独修改前端版本文本

## 更新检查接入状态

GitHub 源码仓库与 Gitee 国内源码镜像已公开；原生版的软件更新仍使用本地模拟提供方，设置中的 GitHub / Gitee 更新来源尚未接入真实服务。真实更新源、Release 地址与下载安装尚未接入，不能将其描述为已经支持在线升级。

后续可通过 `src/data/updates.ts` 的 `UpdateProvider` 接口替换模拟检查实现，再接入各平台的下载与安装流程。正式启用前应验证发布版本比较、超时、镜像版本一致性、平台与架构匹配，以及下载校验。自动检查调度、配置保存和设置界面已有基础实现。

## 首次创建公开仓库

当前公开仓库已使用干净导出建立独立历史；以下步骤仅用于新的独立导出。

原工作仓库的 Git 历史含有作者邮箱和旧版本本机路径。仅修改 `.gitignore` 无法清理这些历史；首次开源请使用下面的全新源码导出。

1. 运行版本、隐私、测试和构建检查。
2. 使用白名单导出命令创建一个新的源码目录：

```sh
pnpm source:export --output ../Zhexii-0.1.1-open-source
```

目标必须位于原项目外，且尚不存在。导出不包含 `.git`、依赖、构建缓存、安装包、数据库、附件、备份和日志。文件校验清单写在目标目录旁，只记录相对路径和 SHA-256，不包含原机器路径。

导出前检查源文件，复制后再对输出目录进行严格检查；目录链接、额外文件或敏感内容会阻止导出通过。文件按字节重新写入，不继承原文件的额外数据流。检查结果仅输出相对文件名、行号和问题类型，不回显疑似凭据。

3. 人工复查导出目录，再在其中新建 Git 仓库。按需要使用仓库级公开身份或平台 noreply 邮箱；不要复制原 `.git`。
4. 在 GitHub 创建目标仓库，再按页面给出的地址配置远端。
5. 保留根目录 `LICENSE` 中的 MIT 版权和许可声明；新增第三方代码或素材时一并保留其许可声明。

在新导出目录中，可用以下步骤准备首次提交。先将身份占位符替换为公开昵称和托管平台提供的 noreply 邮箱，避免新提交沿用本机全局 Git 身份：

```sh
git init -b main
git config --local user.name "<public-name>"
git config --local user.email "<public-noreply-email>"
git add .
git commit -m "Initial open-source release"
```

首次提交后，再添加目标公开仓库的远端地址并推送。以上命令只适用于新的导出目录。

此流程不会自动改写原仓库历史，也不会自动创建仓库、提交、推送或发布 Release。

只把新导出目录的内容上传到公开仓库。可通过 GitHub / Gitee 网页上传，或在导出目录中执行 `git init -b main`，使用专用公开身份创建第一次提交。不要复制原项目的 `.git`，也不要把本机曾生成的 EXE、APK、截图或日志混入源码包。

本次脱敏范围和核验记录见 [公开源码检查记录](public-source-review.md)。

## 网页发布

`pnpm web:build` 输出独立的 `dist-web/`，`Publish web app` 工作流仅允许从默认分支手动触发；推送不会自动发布。工作流运行版本、隐私、全部依赖高危漏洞、测试及构建检查，并核对 Pages 使用 HTTPS。首次需要在仓库 Pages 设置选择 GitHub Actions；不会自动创建仓库。

部署前核对 `config/pwa/sync-origins.json`，其中只放允许访问的公开 HTTPS 来源，不能含凭据。账号双重验证、默认分支保护、`github-pages` 部署审核及专用域名由仓库管理员配置。子目录不能隔离同源脚本。完整步骤和 CORS 要求见 [网页版说明](web.md)。本地开发任务未执行公开发布。

## GitHub 工作流

- **Source checks**：push、Pull Request 和手动触发，检查公开文件、版本、前端测试/构建及 Rust 测试/检查。
- **Build Windows artifacts**：手动触发或推送 `v*` 标签，构建 Windows x64 程序和 NSIS 安装包，并上传 Actions artifact。
- 标签必须精确等于 `v` 加当前应用版本；不一致会失败。
- Windows 构建与源码检查工作流只需要 `contents: read`，不会自动创建公开 Release，也不使用个人访问 Token。Pages 部署作业额外需要 `pages: write` 和 `id-token: write`，仅用于发布网页。
- Action 使用固定提交 SHA；更新时先核对上游版本和行为。
- 工作流未配置代码签名。若以后增加签名，请将证书和密码放入 GitHub Secrets，不放进源码或普通 artifact。

公开仓库的执行状态以 [GitHub Actions](https://github.com/Yanni102x/Zhexii/actions) 为准；推送后核对 Source checks 的权限、托管 runner、依赖下载与检查结果。

## 本地构建与收集

正常退出运行中的程序，避免 Windows 锁定 EXE。建议使用干净检出或刚导出的源码目录：

```sh
pnpm install --frozen-lockfile
pnpm version:check
pnpm privacy:check
pnpm test
pnpm app:build
pnpm release:prepare
```

`release:prepare` 复制指定的主程序、NSIS 安装包和 MIT `LICENSE`，检查主程序为 Windows x64，并生成 `SHA256SUMS.txt` 与说明文件。默认输出位于 `release/v<版本>/`；可用 `pnpm release:prepare --output release/Zhexii-<版本>` 收集到新的目录。目录已存在时拒绝覆盖，并同时核对可执行文件的产品名称与版本。

若使用自定义 `CARGO_TARGET_DIR`，请使用绝对路径，收集时保持同一环境变量。不要手工把整个构建目录打包公开。

公开二进制优先使用 GitHub 托管构建机产物。工作流对源码目录和 Cargo 目录做路径重映射；私人机器上的旧 EXE 可能保留编译路径，不应直接当作已脱敏发行物。

## 人工验收

发布前至少检查：

- 全新数据默认跟随系统主题，有引导任务；旧数据升级不重复加入引导。
- 主窗口可打开、关闭后完整退出，重复双击不会出现无窗口的残留实例。
- Ctrl+Alt+N 捕获能落库；查看定位正确，重启后任务仍在；失败重试不重复创建。
- 清单 emoji、排序、任务编辑、重复日期、删除撤销和备份行为符合文档。
- 真实同步服务仅使用专门测试账户，上传前确认无私人数据。
- 最终 artifact 只有公开程序、安装包、说明和校验文件，没有数据库、配置或日志。

Release 说明应记录变更、验收范围、WebView2 前置条件、签名状态和已知限制；不要承诺没有实际执行过的平台或服务验证。
