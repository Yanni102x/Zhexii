# 发布说明

**当前状态：V 0.1.3 开发预览候选，仅供未签名审阅，尚未正式发布。** 公开源码仓库为 [Yanni102x/Zhexii](https://github.com/Yanni102x/Zhexii)，国内源码镜像为 [Gitee](https://gitee.com/yanni102x/zhexii)；本次变更见 [V 0.1.3 更新说明](release-notes-v0.1.3.md)，最终验证和交付结果由[本轮验证记录](update-validation-v0.1.3.md)补齐。[V 0.1.2 更新说明](release-notes-v0.1.2.md)保留历史事实。

Windows 候选在实际 Release 检查、下载和交互式安装入口上加入强制独立验签。当前生产公钥为空，更新及正式签名发布均失败关闭；没有生产公钥、受控签名来源、可信公开资产、隔离验收环境和所需授权时，只能制作未签名审阅包。源码公开、Actions artifact 和本地构建不是公开 Release。本轮本地自动回归、构建及安装包静态验收已通过，输入身份和结果见[本轮验证记录](update-validation-v0.1.3.md)；真实 GUI、安装交互、重启及跨版本升级保留数据未执行。

产品名称为 **Zhexii（褶隙）**。Windows 构建输出 `Zhexii.exe` 与 `Zhexii_<版本>_x64-setup.exe`；发布收集脚本从 Tauri 配置读取名称。升级时沿用 `cn.peoples.todo` 数据目录与既有同步格式。

## 发布结构与边界

源码仓库保存代码、迁移、图标、锁文件、测试和文档。可执行文件与安装包放在 GitHub Release 或 Actions 构建产物中，不提交 `target/`、`dist/`、任务数据库、备份或本地配置。

当前版本由以下位置共同维护，`pnpm version:check` 会检查一致性：

- `package.json`
- `src-tauri/Cargo.toml` 与 `src-tauri/Cargo.lock`
- `src-tauri/tauri.conf.json`
- 设置页与更新检查通过 `src/data/version.ts` 读取 `package.json` 中的版本，无需单独修改前端版本文本

## 更新检查接入状态

Windows 客户端固定访问 GitHub `Yanni102x/Zhexii` 或 Gitee `yanni102x/zhexii` 的公开 Release，获取实际版本说明和 Windows x64 NSIS 安装包。0.1.3 候选要求元数据及分离签名，下载授权和启动安装器前均须验证，缺钥或缺签不能回退摘要检查。安装需要用户明确操作；旧 V 0.1.1 模拟版本首次必须可信手动安装新版。

协议与限制见[软件更新说明](updates.md)。发布安装包名须为 `Zhexii-<版本>-windows-x64-setup.exe` 或 Tauri 原始的 `Zhexii_<版本>_x64-setup.exe`。同时上传覆盖全部交付文件的 `SHA256SUMS.txt`。V0.1.2 采用 GitHub digest/校验清单的旧信任模型；首个强制验签版本必须额外要求下面的独立签名，不得以 digest 或重算清单代替。Gitee 必须另建相同版本的 Release，复制完全相同的安装包、元数据、签名及其他交付字节；只同步 Git 源码不足以更新。

### 独立更新签名协议与发布前置条件

0.1.3 候选已接入 Rust/Node 验签、collector、CLI 及独立 publisher；以下记录当前协议与发布前置条件，最终实现和构建证据仍须核对[本轮验证记录](update-validation-v0.1.3.md)。没有生产信任根、受控签名材料或真实升级证据时，不称作正式签名发布。

- 公开信任配置为 `config/update-trust.json`，schema 为 `1`，`keys` 初始为空。生产客户端编译内置公钥；空集合必须拒绝更新，不能填测试钥、随机占位钥或从下载资产接受公钥。
- 元数据为 `Zhexii-<版本>-windows-x64-update.json`；分离签名为同名 `.json.sig`，恰好 64 个原始 Ed25519 字节。非空原始 UTF-8 元数据上限 16 KiB，不带 BOM；v1 发布工具要求固定字段顺序 `schema/product/version/platform/arch/installer/size/sha256` 的紧凑 JSON，末尾恰好一个 LF，并检查该精确编码。客户端对收到的全部原始字节验签并严格检查字段；不能重新序列化或转换换行后替代收到的字节。
- 元数据固定 schema `1`、产品 `cn.peoples.todo`、平台 `windows`、架构 `x86_64`，并绑定 `version/installer/size/sha256`。最终安装包实际字节产生长度与小写 SHA-256，不由调用方任意填写。拒绝错钥、缺签、超限、身份不符、版本套用及大小/摘要不符。
- 先完成最终安装器的全部处理，再生成元数据并由受控流程签署；之后把 metadata、sig 和其他资产一起纳入 SHA 清单。清单不 hash 自身，metadata 不引用清单摘要，避免循环依赖。
- collector 回读及无 checkout publisher 均独立验签并核对最终安装器；正式模式无钥或无材料时失败关闭。签名材料只绑定当前最终产物及其构建来源。审阅包必须带 `UPDATE-REVIEW-ONLY.txt`，不具备更新/正式发布资格，不能成为正式 tag 的回退。
- 生产私钥不进入源码、普通构建环境、缓存、artifact 或日志；此阶段不读取、生成或操作生产私钥。生产签名选择外部受控流程或另行审阅的受保护任务，不能为了 CI 通过临时生成测试签名。

V0.1.1 需可信手动引导；V0.1.2 的旧二进制不会因服务端新增 sidecar 获得验签能力。首次安装含可信公钥的新客户端应通过独立确认来源；旧自动更新若被使用，必须明示首次跳转仍采用旧信任模型。新验签客户端须升级到严格更高的合法签名版本，不能把“安装了首个验签版本”记为已完成这条验签链路。

常规轮换先由旧钥签署包含旧+新公钥的桥接客户端，再签后续版本并逐步移除旧钥。latest-only 发现不保证找到历史桥接版，需预先确定手动桥接路径。私钥泄露后，应通过独立可信渠道恢复，不能只信已泄露钥签的远程换钥声明。

此协议只认证绑定的安装器，不认证独立 GUI/Agent、发布说明、整个清单或源码；它不提供完整新鲜度/抗冻结保证，也不等于 Windows Authenticode。正式公钥确认、签名来源及两个公开来源的实际升级结果分别记录，详见 [V0.1.3 升级验收准备](update-validation-v0.1.3.md)。

## 首次创建公开仓库

当前公开仓库已使用干净导出建立独立历史；以下步骤仅用于新的独立导出。

原工作仓库的 Git 历史含有作者邮箱和旧版本本机路径。仅修改 `.gitignore` 无法清理这些历史；首次开源请使用下面的全新源码导出。

1. 运行版本、隐私、测试和构建检查。
2. 使用白名单导出命令创建一个新的源码目录：

```sh
pnpm source:export --output ../Zhexii-0.1.3-open-source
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
- **Build Windows artifacts**：手动触发且不提供签名发布输入，或推送 `v*` 标签时，执行 Windows x64 构建及显式 `--unsigned-review` 收集，只上传审阅 artifact。稳定 tag push 也不会自动公开发布。包内 `UPDATE-REVIEW-ONLY.txt` 内容精确为 `UNSIGNED REVIEW ONLY - NOT FOR UPDATE OR RELEASE` 加一个 LF；它没有更新或正式发布资格。
- 标签必须精确等于 `v` 加当前应用版本；不一致会失败。
- Windows 构建与源码检查保持 `contents: read`。独立 Release 作业仅为下载本次 artifact 和发布资产授予 `actions: read`、`contents: write`，使用 CI 自带令牌，不需要个人访问 Token；SHA-256 检查与独立 metadata/sig 验签均须通过，不能将摘要检查视为独立验签。已有 Release 拒绝覆盖；Pages 权限仍独立用于网页发布。
- 第二阶段须在原仓库的精确稳定标签上执行 `workflow_dispatch`，成套提供 `source_run_id`、`release_tag`、`metadata_base64`、`signature_base64`。`release_tag` 必须等于所选标签；metadata 是原始 UTF-8 字节的标准 Base64，解码最多 16 KiB；signature 解码后恰好 64 字节。只传部分材料失败，输入不是私钥。
- 无 checkout publisher 从 API 核对源 run 属于同仓库、同工作流、成功的稳定 tag push；源 run 的标签和提交须与当前标签、dispatch 提交相同。它只下载绑定的审阅 artifact，验证清单和审阅标记，再组装 sidecar 并用固定公钥独立验证安装器，发布前复查标签提交，拒绝覆盖已有 Release。下载材料的 JS、公钥和任意路径不能成为信任根。
- 标签复查与 `gh release create --verify-tag` 不是原子的提交绑定：最后复查后仍可能移动标签。管理员须保护发布标签，限制创建、修改与删除权限，并限制默认分支工作流修改和签名发布 dispatch 权限；这些是发布前需核实的仓库管理条件，本地测试不证明它们已启用。若采用受保护 environment 管理签名或发布审核，也须另行配置与取证，当前不能宣称已有该门禁。
- publisher 固定公钥初始也为空，必须与 `config/update-trust.json` 经审阅同步；因此无生产钥时第二阶段明确失败。受控签名须针对第一阶段最终安装器及其来源，不因具备 dispatch 输入就自动获得正式发布资格。
- Action 使用固定提交 SHA；更新时先核对上游版本和行为。
- 独立 Ed25519 更新签名与 Windows Authenticode 分开记录。本阶段没有配置生产私钥或确认受控签名来源；正式公钥、签名材料和门禁结果必须另取证。若未来增加 Authenticode，另行审阅证书管理并在生成独立签名元数据前完成最终 EXE 签名。

公开仓库的执行状态以 [GitHub Actions](https://github.com/Yanni102x/Zhexii/actions) 为准；推送后核对 Source checks 的权限、托管 runner、依赖下载与检查结果。

## 本地构建与收集

正常退出运行中的程序，避免 Windows 锁定 EXE。建议使用干净检出或刚导出的源码目录：

```sh
pnpm install --frozen-lockfile
pnpm version:check
pnpm privacy:check
pnpm test
pnpm app:build
pnpm release:prepare --unsigned-review
```

`release:prepare` 精确复制主程序、NSIS 安装包、已构建的 Agent、MIT `LICENSE`、第三方声明和版本说明，生成使用说明及覆盖交付文件的 `SHA256SUMS.txt`。上面的显式审阅模式生成标记文件，不具备更新或发布资格。正式签名收集必须成对传 `--metadata <原始元数据文件> --signature <64字节签名文件>`，与 `--unsigned-review` 互斥；裸命令或部分参数拒绝，且无生产钥时正式模式失败。此处只描述已核对的 CLI，不表示执行过签名收集或公开发布。收集脚本检查 GUI/Agent 为 Windows x64，核对 GUI 和安装包的产品名与版本；NSIS stub 可为 x86，不能据此拒绝 x64 安装包。默认输出 `release/v<版本>/`，已有目录拒绝覆盖。

自定义审阅输出仍须显式指定模式：

```sh
pnpm release:prepare --unsigned-review --output release/Zhexii-0.1.3-review
```

正式模式的命令形状如下，仅在生产公钥及受控签名材料齐备后使用；示例不生成或读取私钥：

```sh
pnpm release:prepare --metadata Zhexii-0.1.3-windows-x64-update.json --signature Zhexii-0.1.3-windows-x64-update.json.sig --output release/Zhexii-0.1.3-signed
```

发布前还须核对[第三方许可记录](dependency-licenses.md)、锁摘要、声明资源和维护者签认。0.1.3 的 `ring` 已在既有锁定包及声明中，本轮提升为直接依赖；最终 NSIS 静态解包中的原生声明已与源码逐字节核对，真实安装后的文件位置和人工许可签认仍未验收。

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
