# 本轮保留的后端安全边界

> 静态源码记录。本文描述当前磁盘源码能证明的行为与边界，不把配置弱点等同于已验证的公网漏洞。

## 范围与判断口径

- 核对对象：原生 Tauri 后端中的同步连接测试、通知连接测试、同步 HTTP 传输、GitHub Contents 读取，以及桌面 capability 和 CSP 配置。
- 入口分三类理解：Tauri WebView 到 Rust 命令的本地 IPC；独立 Agent 的 stdio 与其显式权限；本机或远程网络上的 HTTP 监听服务。
- 当前核对到的 `src-tauri/src/lib.rs` 注册了本文所述 Tauri 命令，没有发现将这些命令映射为 HTTP 路由或启动通用 HTTP 服务的代码。静态检索不能证明运行环境、打包产物和未来改动的所有网络行为。
- 不访问本机设置、`.local` 文件、数据库、备份或凭据；不执行联网、构建、安装或启动应用。

## 1. 原生同步 HTTP 与凭据风险

### 已核实行为

- 原生同步提供方为 `folder`、`webdav`、`github`、`s3`，配置模型与说明见 `src-tauri/src/sync.rs`。远端读取按提供方分派于 `src-tauri/src/sync/transport.rs`。
- WebDAV URL 来自用户同步配置，HTTP Basic 凭据由 `basic_auth(username, password)` 交给 `http_get_snapshot`；传输层没有在这条原生路径强制 HTTPS。配置 HTTP URL 时，Basic 凭据及同步内容可能以明文经过网络。
- S3 使用可配置 endpoint 与签名请求（`src-tauri/src/sync/s3.rs`、`src-tauri/src/sync/transport.rs`）。当前静态代码没有证明所有自定义 endpoint 都必须是 HTTPS；若使用 HTTP，任务数据及签名认证材料面临链路暴露或篡改风险。维护者应复核 endpoint 校验的完整路径。
- GitHub 默认 API 地址为 `https://api.github.com`，但 `github_api_base` 接受非空自定义地址（`src-tauri/src/sync/github.rs`）。Token 会放入 Authorization Bearer 头。默认地址是 HTTPS，不代表自定义地址一定安全。
- GitHub 仓库和分支字段会用于构造 Contents API 路径；请求使用 `ureq`，超时为 25 秒，见 `src-tauri/src/sync/transport.rs`。
- 文件夹提供方走本地文件系统，不涉及 HTTP 凭据传输。
- 桌面手动同步与连接测试均由 Tauri 命令调用。`sync_now_db` 和 `sync_test_db` 在 `src-tauri/src/lib.rs` 注册；同步页面通过 `src/data/sync.ts` 调用。这里能证明的是应用内调用能力，未找到这些函数对应的远程 HTTP 监听入口。
- `SECURITY.md` 和 `docs/architecture.md` 已记录原生同步凭据本机明文存储、JSON 备份可能包含凭据，以及原生兼容同步无端到端加密。
- 本节的“HTTP 可用”指配置的原生客户端目标 URL 可使用 HTTP 的静态路径，不表示应用启动了 HTTP 服务端。

### 连接测试边界

- `sync_test_db` 在 `src-tauri/src/sync.rs` 读取已保存配置，检查提供方已启用，然后执行 `read_sync_source` 并返回远端文档字节数或“文件尚不存在”。注释及调用路径说明不创建目录、不执行同步写入或合并。
- 它不获取 `SyncLock`，也没有可见的调用间隔、次数计数或节流。多次 IPC 调用可并发发起远端读取；它与 `sync_application` 的实际同步可能同时进行。
- 正常自动同步由 `sync::spawn` 每 10 秒检查一次是否到达配置间隔，默认 5 分钟，最小配置间隔 1 分钟；`sync_application` 以进程内 `try_lock` 阻止同步任务彼此并发。这些约束不覆盖独立的连接测试入口。
- 该锁是同一应用进程内的协调机制，不是跨进程或网络访问控制，也不约束独立的远端请求方。
- 这是静态调用边界与资源使用限制，尚未测量大量并发探测的实际影响。连接测试可访问配置指定的远端目标；静态代码未足以证明它能被公网任意主体直接触发。

## 2. 通知连接检查与测试入口

- Windows 桌面前端 `src/app/NotificationSettings.tsx` 提供“检查连接”和“发送测试通知”按钮，分别调用 `notifications_check` 与 `notifications_test`。这些命令在 `src-tauri/src/lib.rs` 注册，并受 `#[cfg(windows)]` 条件编译。
- `notifications_check` 位于 `src-tauri/src/notification_binding.rs`：持会话锁，读取已保存渠道配置，对匹配渠道推进连接代次并唤醒工作线程，随后返回公开状态。QQ/微信连接工作线程由 `spawn_connection_worker` 启动；REST 渠道不以发送探测消息检查连接，而是报告 `unchecked`，见 `src-tauri/src/notification_connection.rs`。
- QQ/微信检查会更新本机连接工作线程状态；REST 状态为 `unchecked` 不能解释为服务端已验证凭据有效或消息已送达。
- `notifications_test` 仅选取已启用的配置渠道；未指定单一渠道时会选择全部启用渠道。它为每个渠道创建并行线程并调用 `send_message`，逐渠道返回结果。该操作会真实发送测试提醒，不只是连通性探测。
- 前端按钮在 loading/busy/binding 等 UI 状态下禁用，但这是界面交互约束。后端命令没有发现全局测试锁、速率限制、冷却时间或并发上限；重复 IPC 调用可重复触发测试。单次调用中的渠道任务会并行，发送时各渠道的 `channel_gate` 会串行化同一渠道发送。
- `send_message` 会在发送前重新读取并匹配当前启用账户身份；网络发送期间不持数据库锁。该身份复核保护配置替换边界，不构成频率限制。
- 目前证据指向 Windows Tauri 应用内本地 IPC 调用。没有发现通知测试命令由 Agent 工具暴露，也没有发现对应远程 HTTP 服务端点；不能将其描述成公网匿名可调用接口。

## 3. GitHub 响应读取上限与权限

- `src-tauri/src/sync/transport.rs` 的 `http_get_bytes` 对成功响应执行 `resp.into_reader().read_to_end(&mut buf)`，没有字节上限。HTTP 请求设有 25 秒 timeout；超时不是响应体大小上限。
- `src-tauri/src/sync/github.rs` 的 `github_snapshot` 使用 `http_get` 读取 Contents API JSON，随后解析 Base64 内容和 SHA。GitHub 文档正文因此随响应完整读入内存；这里没有针对响应字节数或解码后正文长度的硬上限。
- 同一个成功响应读取逻辑没有校验或预先限制 `Content-Length`；即使响应未提供长度，`read_to_end` 仍持续读取到 EOF 或请求错误。
- `http_get_bytes` 是共享 GET 传输路径，也被 WebDAV/S3 快照读取使用；GitHub 是本次重点核实的实际调用目标之一。同步附件和文件操作有独立路径，不应把文档读取结论泛化为所有传输均同一上限。
- GitHub 写回由 `github_write` 完成，要求 Token，并在更新时带读取到的 SHA；公开仓库读取可不带 Token。读取行为的授权由远端仓库可见性决定，写权限由 Token 决定。
- 调用入口是桌面 Tauri 的 `sync_now_db` 或 `sync_test_db`；连接测试只读，完整同步还会按配置读写远端。配置及调用均不等于公网 HTTP listener。当前没有发现可让任意远端客户端直接提交响应或调用此 Rust 函数的 HTTP 服务。
- 未验证超大响应在目标设备上的内存影响、ureq 版本和代理环境的实际行为，也未执行远端请求。建议维护者确认合理最大同步文档尺寸、在响应读取阶段增加明确字节预算，并为超限设置可理解的错误及回归覆盖。

## 4. Tauri capability 与 CSP

- `src-tauri/capabilities/default.json` 的 `windows` 范围为 `main` 与 `capture`，permissions 包括 `core:default`、窗口标题设置、通知、对话框和自启动插件默认权限。这表示该 capability 的插件权限授予匹配的两个 WebView 窗口。
- 主窗口标签 `main` 在 `src-tauri/tauri.conf.json` 声明；捕获窗口标签 `capture` 由 `src-tauri/src/lib.rs` 在 setup 中动态创建，载入同一应用内 `index.html`。因此 default capability 的 `capture` 项与真实标签一致。
- `src-tauri/capabilities/mobile.json` 单独针对 Android 的 `main` 窗口，权限集合不同；桌面 `default` capability 不应被理解成所有平台、所有窗口或整个操作系统权限。
- Rust 自定义命令通过 `tauri::generate_handler!` 在 `src-tauri/src/lib.rs` 注册。capability 中列出的插件权限与 Rust 命令注册是不同层次；不能仅凭 JSON 列表断言自定义命令未开放给应用 WebView，也不能把 WebView 可调用命令等同于远程 HTTP 监听。
- 本文所说的本地 IPC 是应用 WebView 与宿主 Rust 进程之间的命令调用边界；它需要有权运行/控制应用 WebView 的调用方，不代表外部网络客户端天然拥有该调用能力。
- `src-tauri/tauri.conf.json` 的 `app.security.csp` 为 `null`，即配置没有给应用 WebView 设置 CSP 策略。它扩大了前端内容加载和脚本执行的防护缺口；但静态配置本身不能证明存在可利用的注入、外部脚本来源或公网攻击链。开发服务器 URL 也不证明生产应用暴露 HTTP 服务。
- 本轮未实际检查运行中的 WebView、打包后的 capability 合并结果、开发模式来源或平台插件内部权限实现；这些应由维护者结合目标平台复核。

## 为什么保留诊断入口

- `sync_test_db` 与通知检查/测试由现有设置界面消费者调用，提供配置诊断和用户主动验证能力；删除接口会使现有按钮失效，并移除故障排查路径。
- 通知测试明确会向真实目标发送消息。已有界面提示单渠道失败不妨碍其他渠道，并说明平台接收不等同于最终送达；应保留此用户可见诊断语义。
- 当前依据只证明本地应用命令缺少后端节流和同步读取缺少体积上限，未证明远程匿名调用路径。以删除诊断接口代替边界改进会破坏已有消费者，且无法解决 HTTP 凭据明文或 GitHub 大响应读取问题。

## 后续建议与待复核

- 维护者复核原生 WebDAV、S3 自定义 endpoint、GitHub 自定义 API base 的 scheme 校验与重定向行为；在兼容性允许的设计讨论中明确 HTTP 的凭据和数据风险。
- 评估连接测试与通知测试的后端并发/频率预算、取消行为及 UI 反馈；选择方案前核对现有消费者和用户工作流，不应将前端按钮禁用视作安全边界。
- 为 GitHub Contents 文档读取定义并执行响应字节上限；同时核对解码后大小、超时和错误处理，避免以字符数限制替代网络读取字节预算。
- 维护者复核 Tauri v2 自定义命令的窗口可达范围、`main`/`capture` capability 的实际合并结果，以及桌面与 Android 配置差异；确认 CSP 为空是否为有意兼容决定，并评估可行的策略。
- 若后续发现远程 HTTP listener、Agent 转发或新的命令桥接，应单独审计身份验证、网络绑定地址、授权及速率边界；本记录没有覆盖尚未发现或运行时注入的服务。

## 静态证据范围与限制

- 已读取：`docs/architecture.md`、`SECURITY.md`、`src-tauri/src/sync.rs`、`src-tauri/src/sync/transport.rs`、`src-tauri/src/sync/github.rs`、`src-tauri/src/notification_binding.rs`、`src-tauri/src/notification_connection.rs`、`src-tauri/src/notification_channels.rs`、`src-tauri/src/lib.rs`、`src-tauri/src/capture.rs`、`src-tauri/tauri.conf.json`、`src-tauri/capabilities/default.json`、`src-tauri/capabilities/mobile.json`、`src/data/sync.ts`、`src/app/NotificationSettings.tsx`。
- 本文是对当前磁盘源码的静态核对，不是动态渗透测试、网络抓包、打包验证、依赖审计或运行时监听端口检查。
