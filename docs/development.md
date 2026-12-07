# 开发说明

## 环境

项目当前以 Windows x64 为主要验证平台。网页/PWA 构建只需要 Node.js 与 pnpm，命令、离线验收和 Pages 配置见 [网页版说明](web.md)。

安卓端的 JDK、SDK、NDK 环境和 `pnpm android:*` 命令见 [安卓版说明](android.md)。手机界面位于 `src/mobile/`，原生移动端与桌面端共用 SQLite 和同步实现；桌面窗口插件通过条件编译隔离。

- Node.js 24；pnpm 11.7.0，版本由 `package.json` 固定。
- Rust 1.90+；本次验证工具链为 Rust 1.100.0。
- Visual Studio C++ Build Tools、Windows SDK 和 WebView2 Runtime。

首次安装依赖需要访问 npm 与 crates.io。仓库不内置用户目录、凭据或强制镜像。若本地需要镜像，可参考 `config/cargo-mirror.example.toml`，另存为被忽略的 `src-tauri/.cargo/config.toml`。

## 命令

```sh
pnpm install --frozen-lockfile
pnpm dev
pnpm app
pnpm test
pnpm build
pnpm web:build
pnpm web:preview
pnpm version:check
pnpm privacy:check
pnpm agent:build          # 构建本地 MCP stdio 服务
pnpm agent:test           # Agent 事务、规则及协议回归
```

```sh
cd src-tauri
cargo test --locked --lib
cargo check --locked --all-targets
```

依赖已经缓存时可添加 `--offline`；首次构建不要强制离线。

前端测试直接使用 Node 测试运行器及 TypeScript 模块加载钩子，通过 fake-indexeddb 验证浏览器事务，不引入额外测试运行框架。Rust 测试主要使用内存 SQLite、临时文件夹和仅监听回环地址的 WebDAV、SMTP 等协议桩。可用 `PEOPLES_TODO_TEST_TMP` 指定支持该变量的测试文件目录；统一重定向系统临时文件时另设 `TEMP` / `TMP`，其他平台按系统约定设置。

结构与事务回归包括：

- `tests/state-subscriptions.test.mjs`：selector 快照缓存、相等判断和精确订阅。
- `tests/state-step-actions.test.mjs`、`tests/task-mutations.test.mjs`：新增步骤恢复父任务、保存失败回滚和避免重复任务写入。
- `tests/repeat-cases.json`、`tests/repeat-invalid.json`：TypeScript 与 Rust 共用的重复日期及坏规则样例。
- `src-tauri/src/completion_tests.rs`、`agent/tests.rs`：共享完成核心、幂等请求和步骤失败回滚。
- `src-tauri/src/snapshot_tests.rs`：另一连接在导出过程中提交后，备份仍保持一致读取快照。
- `notification_binding.rs` 内的 `channel_mutation_*` 测试：等待发送时数据库与其他渠道可继续工作。

这些检查不等于完成 Windows 安装器、全局热键、系统通知、自动启动和真实云端同步的验收。

## GitHub 真实同步联调

已配置 GitHub 同步时，可显式运行下列命令。它只读取本机应用设置中的同步配置，使用两个独立的内存数据库和合成任务，不读取本机任务或附件。

```sh
node scripts/test-live-github.mjs --app-config
```

也可通过 `--config <local-json>` 传入采用应用同步配置格式的本地 JSON。凭据文件应保存在被忽略的本机目录中；测试启动器通过子进程环境传递凭据，不将它们写入日志或源码。

测试会在配置的仓库创建 `codex/sync-check-*` 临时分支及独立测试文件，调用实际 Rust 同步代码，覆盖首次上传、双向同步、中文内容、步骤、设置、附件元数据、旧界面编辑、冲突合并、任务及清单删除与恢复、重复同步，以及旧路径迁入 `PeoplesTodo-Sync/` 后保留旧副本。结束后检查原分支新旧路径同步文件的 SHA 未变，并删除临时分支；失败时也执行清理。

需要当前仓库的 Contents 读写权限。GitHub 仍只传附件元数据；该测试不验收 WebDAV 或 S3。普通 `cargo test` 和 CI 默认跳过真实联网测试，不会自动使用本机云端账户。

本机使用 Cargo 镜像或缓存时，可通过 `PEOPLES_TODO_CARGO_CONFIG` 指定本机配置文件；设置 `PEOPLES_TODO_CARGO_OFFLINE=1` 只禁止 Cargo 下载依赖，GitHub 联调仍会联网。

## WebDAV 真实同步联调

已配置 WebDAV 同步时，可显式运行下列命令。它只读取本机同步配置，使用两个内存数据库、合成任务和小型测试附件，不读取本机任务或附件。

```sh
node scripts/test-live-webdav.mjs --app-config
```

同样支持 `--config <local-json>`、`PEOPLES_TODO_CARGO_CONFIG` 和 `PEOPLES_TODO_CARGO_OFFLINE`。目录地址必须使用 HTTPS，账号需有创建目录、读写及删除测试目录的权限。

测试在 `PeoplesTodo-Sync/integration-tests/check-*` 下创建唯一的临时目录，覆盖自动创建目录、首次上传、第二台设备下载、附件内容一致性、反向同步和已有目录下的重复同步。它会核对原配置新旧路径同步文件的校验值未变；结束或失败后删除该次测试目录并确认不存在，保留专用目录和共用的 `integration-tests/` 父目录。

普通 `cargo test` 和 CI 默认跳过此测试。该测试只验收 WebDAV，不代表已完成 S3 实际服务验证。

## 结构

| 路径 | 职责 |
| --- | --- |
| `src/app/` | 主窗口、侧栏、任务、详情和设置 |
| `src/capture/` | 独立快速捕获窗口 |
| `src/components/` | 图标、输入、弹层、日期与重复面板 |
| `src/data/` | actions、视图筛选、重复规则和后端适配 |
| `src/data/state/` | 状态类型、订阅和 selector 快照 |
| `src/data/platform/` | 文件选择、下载等平台操作 |
| `src/mobile/` | 移动页面编排、视图组件和导航 |
| `src/hooks/` | 字段保存、提醒、捕获事件和日期刷新 |
| `src/styles/` | 设计令牌和局部样式 |
| `src-tauri/src/` | 原生命令、共享业务、附件、窗口和通知 |
| `src-tauri/src/repository.rs` | SQLite 映射、写入与差量编辑 |
| `src-tauri/src/snapshot.rs` | 一致读取快照及备份导入 |
| `src-tauri/src/sync/` | 同步协议、存储、传输与附件 |
| `src-tauri/migrations/` | 按版本执行的 SQL 迁移 |
| `tests/` | 前端数据回归测试 |
| `scripts/` | 发布前检查和受控导出 |

架构与数据语义见 [架构说明](architecture.md)。

本轮清理范围、包体积基线、许可声明方式和发布前人工复核项见[清理复核记录](cleanup-review.md)。

本地 agent 的接入、工具参数、权限和重试方式见 [接口说明](agent-api.md)；完整业务规则见 [Agent 程序规则](agent-rules.md)。

图标的设计源、尺寸和重新生成命令见 [应用图标](branding.md)。

## 开发约定

- 保留现有数据结构和迁移兼容；不要用真实用户任务做测试夹具。
- Tauri 命令和 Agent 入口复用共享业务与 `repository`；公共持久化能力不放回 `commands.rs`。调用共享任务写入时，由入口持有覆盖完整操作的立即事务。
- 前端状态类型从 `src/data/state/types.ts` 导入；新订阅优先选择所需字段，派生对象按需要提供相等判断，不在快照读取时无条件创建新结果。
- 通知渠道变更先获取渠道锁、再获取数据库锁；不得持数据库锁等待渠道发送或执行网络请求。
- 对日期使用明确语义：截止日/提醒为本地日历时间，创建/更新时间为 UTC 瞬时。
- 快速捕获必须先确认持久化，再通知主窗口和关闭捕获窗口；同一请求重试必须幂等。
- 全局快捷键只能在本进程真实注册后报告“已生效”；不能把其他进程占用误认为成功。
- 修改主题时同时检查浅色、深色、宣纸和跟随系统；图标控件须具备可访问名称。
- 不添加本机路径、内网服务、个人邮箱、真实 Token、截图或任务备份。

## 构建

```sh
pnpm app:build
```

默认产物位于 `src-tauri/target/release/`。运行中的 EXE 会被 Windows 锁定；构建前先正常退出应用，或为 `CARGO_TARGET_DIR` 使用独立目录。不要为了打包强制终止用户进程。

自定义 `CARGO_TARGET_DIR` 后，发布收集脚本也需使用相同环境变量。详见 [发布说明](releasing.md)。
