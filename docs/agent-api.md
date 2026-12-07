# 本地 Agent 接口

褶隙提供独立的 `arclet-agent` 可执行文件，通过 **MCP（Model Context Protocol）stdio** 向本机 agent 提供 14 个工具。读取、校验、业务副作用和持久化在 Rust 中完成，不依赖界面点击，也不让调用方直接操作 SQLite。

目前面向 Windows 桌面版。接口版本为 `1`；程序规则见 [Agent 程序规则 v1](agent-rules.md)。网页版和 Android 不提供这个进程入口。原有桌面安装包不会自动配置 MCP 客户端。

## 轻量上下文约定

接口保留完整操作能力，把详细内容放在显式读取入口：

- 初始化只返回简短的必要约定，不附整篇文档，也不要求每次操作先读规则。
- `arclet_get_rules` 默认返回短概览和设备时间；`topic` 可选 `tasks/dates/repeat/mutations/consistency/limits`。只有 `topic:"all"` 或读取资源 `arclet://rules/v1` 才返回全文。
- 查询任务及清单/分组默认每页 20 条，最多 200 条。普通任务查询、单条读取和任务写入结果均为摘要。
- `fields` 只展开指定内容：`title/note/steps/attachments/repeatRule`；`["all"]` 返回完整任务。读取正文不必同时读取所有步骤和附件。
- 工具结果仅在 `content[0].text` 返回一份 JSON，不再用 `structuredContent` 重复同一数据。
- 清单删除/恢复返回影响数量及最多 20 个 ID；更多记录通过分页查询取得。

初始化说明与工具目录、默认规则、长备注任务摘要均有响应大小回归检查。预算以 UTF-8 字节衡量；实际 token 数取决于模型分词器和客户端如何组织上下文，不能把字节数直接当作 token 数。

2026-11-26 对实际 Release EXE 的前后对比（压缩排列的 JSON，以 UTF-8 字节计）：

| 内容 | 调整前 | 调整后 |
| --- | ---: | ---: |
| 初始化 `instructions` 文本 | 9,535 | 309 |
| 默认规则工具的完整 RPC 响应 | 19,610 | 641 |
| 创建含长备注任务的响应 | 21,111 | 528 |
| 查询 20 条含长备注任务的响应 | 418,840 | 8,152 |

任务样本使用同样的 20 条合成任务，每条备注 10,000 个 ASCII 字符。写入能力下的完整工具目录响应为 10,262 字节（调整前 11,051），保留全部 14 个工具的参数契约；这是额外的一次工具发现开销，客户端是否重复放入上下文由客户端决定。普通操作无需读取整篇规则。

## 构建与接入

在项目根目录执行：

```sh
pnpm agent:build
```

默认产物是 `src-tauri/target/release/arclet-agent.exe`。只需把此文件放到固定位置，供 MCP 客户端启动；运行时不需要源码、Node.js 或另外启动 HTTP 服务。首次构建需要项目的 Rust / Windows 构建环境。

先运行一次配套版本的桌面应用，创建或迁移数据库。服务默认打开 `%APPDATA%\cn.peoples.todo\peoples-todo.db`，不会创建新数据库、迁移、添加引导或清理软删除。数据库版本不匹配或路径不存在时启动失败，防止误连空库。

通用 MCP 客户端 JSON 配置示例（替换为实际可执行文件位置）：

```json
{
  "mcpServers": {
    "arclet": {
      "command": "C:/Zhexii/arclet-agent.exe",
      "args": ["--allow-write"]
    }
  }
}
```

省略 `--allow-write` 即为只读模式：只列出 4 个查询工具，直接调用写入工具也会被拒绝。授权来自启动该进程的本机用户；没有网络监听端口或远程认证 Token。

需要显式选择数据库时，把参数改为：

```json
{
  "command": "C:/Zhexii/arclet-agent.exe",
  "args": ["--database", "D:/ZhexiiData/peoples-todo.db", "--allow-write"]
}
```

`--database` 指向已有文件。标准 MCP `args` 直接传给进程，不应假设客户端会展开 `%APPDATA%`；默认库直接省略这个参数即可。示例路径仅为占位，不能直接照抄到另一台机器。

查看命令用法：

```powershell
& .\src-tauri\target\release\arclet-agent.exe --help
```

生产客户端应直接启动已构建 EXE，避免把构建日志混入协议。运行期 stdout 只输出每行一个 JSON-RPC 消息，错误诊断写到 stderr；输入每行最多 1 MiB。进程随 stdin EOF 正常结束。

## Agent 的推荐工作流

1. 建立 MCP 会话。需要解释相对日期或查询特定规则时，按需调用 `arclet_get_rules`；普通操作可直接调用相应工具。
2. 用 `arclet_list_lists` 或 `arclet_list_tasks` 定位用户所说的对象；同名或范围不明时不要猜。
3. 修改已有对象时使用查询结果中的 `id`、`updatedAt`。摘要已含版本，无需再为版本单独读详情；编辑步骤前用 `fields:["steps"]` 取完整步骤，使用父任务的版本。
4. 选择明确的操作，给每次独立写入分配新 `requestId`，并提交 `expectedUpdatedAt`。创建操作不需要旧版本。
5. 只在 `ok:true` 后报告成功，并说明实际副作用，例如产生了下一次任务、连带删除了哪些任务。
6. 超时/断线/`BUSY` 时原样重发同一请求；`CONFLICT` 时重读后重新判断。`replayed:true` 是原请求结果，必要时再查当前状态。

只读检查、规则发现和查询不要求 `requestId`。接口不会向外部服务发送任务内容；用户已配置的桌面同步仍可能在之后上传本地修改。

## 工具目录

精确字段、类型、必填项和长度限制由 `tools/list` 的 `inputSchema` 返回，并由同一份 schema 在运行时校验。所有对象禁止额外字段，防止误拼参数被静默忽略。

| 工具 | 输入要点 | `data` 结果 |
| --- | --- | --- |
| `arclet_get_rules` | 可选 `topic`，默认 `overview` | 指定规则、日期/偏移、权限 |
| `arclet_list_lists` | 可选 `entity/includeDeleted/offset/limit` | `lists` 或 `groups` 及分页信息 |
| `arclet_list_tasks` | 可选筛选/分页/`fields` | `tasks` 摘要及分页信息、`localDate` |
| `arclet_get_task` | `taskId`，可选 `fields` | 单条摘要及指定详情 |
| `arclet_create_task` | `title`，可选任务字段 | 新任务摘要 |
| `arclet_update_task` | `taskId`、非空 `patch` | 修改后的摘要 |
| `arclet_set_completed` | `taskId`、`completed` | `task`、`successor` 摘要或 `null` |
| `arclet_delete_task` | `taskId` | 删除后的摘要及版本 |
| `arclet_restore_task` | `taskId` | 恢复后的摘要及版本 |
| `arclet_create_list` | `name`，可选图标/颜色/分组 | 新清单 |
| `arclet_update_list` | `listId`、非空 `patch` | 修改后的清单 |
| `arclet_delete_list` | `listId` | `list`、影响数量及 ID 摘要 |
| `arclet_restore_list` | `listId` | `list`、影响数量及 ID 摘要 |
| `arclet_replace_steps` | `taskId`、完整 `steps` 数组 | 任务摘要及步骤计数 |

以上所有写入还要求 `requestId`；除两种创建外，还要求 `expectedUpdatedAt`。写入能力通过 MCP tool annotations 标注；这些标注帮助 agent 判断副作用，不替代本机用户授权。

### 查询参数

| 字段 | 值与默认行为 |
| --- | --- |
| `view` | `all`（默认）、`myday`、`important`、`planned`、`list` |
| `listId` | 真实清单 ID；`view=list` 时必填，其他视图也可按清单缩小范围 |
| `query` | 标题/备注/步骤子串，不区分大小写；不接受空白查询 |
| `status` | `open`（默认）、`completed`、`all`、`deleted` |
| `offset` | 默认 0，非负整数 |
| `limit` | 默认 20，1–200 的整数 |
| `fields` | 可选 `title/note/steps/attachments/repeatRule/all` 的数组 |

过滤条件取交集。`nextOffset:null` 表示无后续页。清单工具也使用 `offset/limit`，`entity` 默认为 `lists`，选择 `groups` 时单独分页读取分组；`includeDeleted` 只影响清单。

任务摘要包括 `id/listId/title/updatedAt/isImportant/dueDate/reminderAt/myDayDate/completedAt/deletedAt/listDeleted/repeatRuleInvalid`，并带 `hasNote/hasRepeat/stepCount/stepDone/attachmentCount`。标题超过 160 个 Unicode 字符时截断并标记 `titleTruncated:true`；用 `fields:["title"]` 取完整标题。摘要不会修改原始数据，搜索仍匹配完整标题、备注和步骤。

`fields:["note"]` 只加备注，`["steps"]` 加完整步骤，`["attachments"]` 加文件元数据，`["repeatRule"]` 加规则对象或 `null`，`["all"]` 返回所有原始任务字段和这些详情。未展开的字段不等于空值；不要用缺失字段清空数据。附件只含 `id/name/size/createdAt`。

清单删除/恢复中的 `affectedTaskCount` 是总数，`affectedTaskIds` 最多列出 20 个，`affectedTaskIdsTruncated` 明确是否省略。需要核对全部影响时按 `listId` 分页查询；删除时匹配任务 `deletedAt` 与清单 `deletedAt`，恢复时匹配任务 `updatedAt` 与清单 `updatedAt`。查询是当前状态，后续编辑可能改变这些时间戳。

### 任务与清单可写字段

任务创建和 `patch` 可用：`title`、`note`、`listId`、`isImportant`、`myDay`、`dueDate`、`reminderAt`、`repeatRule`。不接受手写 ID、排序值、创建/完成/删除时间、序列 ID 或任意数据库列。

清单创建和 `patch` 可用：`name`、`emoji`、`color`、`groupId`。颜色为 `red/orange/amber/olive/green/teal/blue/indigo/violet/magenta/slate`；默认 `slate`，默认图标为空。分组只能选现有 ID 或 `null`，分组增删不在 v1 范围。

长度上限：任务/步骤标题 1000 个 Unicode 字符，备注 100000，清单名 200，emoji 32；每条任务一次最多 200 个步骤。`requestId` 最多 128 字符，推荐 UUID。字符串空白和日期合法性还有语义校验。

## 调用示例

以下是 `tools/call` 的 JSON-RPC 消息，连接前由 MCP 客户端完成 `initialize` / `notifications/initialized`。示例日期和 ID 均为合成数据；实际调用按规则工具返回的时间处理。

创建一条加入今天、设截止日期但没有提醒的任务：

```json
{
  "jsonrpc": "2.0",
  "id": 2,
  "method": "tools/call",
  "params": {
    "name": "arclet_create_task",
    "arguments": {
      "requestId": "example-create-001",
      "title": "整理会议纪要",
      "note": "先整理结论，再补充待办",
      "myDay": true,
      "dueDate": "2026-11-27"
    }
  }
}
```

修改已有任务。`taskId` 和 `expectedUpdatedAt` 必须替换为读取结果；只清除截止日期并设为重要，保留现有提醒：

```json
{
  "jsonrpc": "2.0",
  "id": 3,
  "method": "tools/call",
  "params": {
    "name": "arclet_update_task",
    "arguments": {
      "requestId": "example-edit-002",
      "taskId": "returned-task-id",
      "expectedUpdatedAt": "2026-11-26T01:00:00.000Z",
      "patch": { "dueDate": null, "isImportant": true }
    }
  }
}
```

设置每两周的周一、周五重复，截止到指定日期（包含当天）：

```json
{
  "repeatRule": {
    "kind": "weekly",
    "interval": 2,
    "weekdays": [1, 5],
    "endDate": "2027-03-31"
  }
}
```

这段对象放到创建参数或修改 `patch` 中。只有完成当前实例才产生下一实例；不要预先批量生成未来任务。具体日期推进规则见 [完成与重复](agent-rules.md#完成与重复)。

### 返回值与错误

每个工具结果仅提供一份 `content[0].text`（JSON 字符串）。客户端用 `JSON.parse(result.content[0].text)` 读取结果；不依赖 `structuredContent`。解析后的成功结果：

```json
{
  "ok": true,
  "data": { "id": "returned-task-id", "updatedAt": "2026-11-26T01:00:00.000Z" },
  "replayed": false
}
```

这里的 `data` 只展示两个字段，实际默认结果为上述摘要。读取结果不含 `replayed`。失败时 MCP `isError` 为 `true`，解析后的结果为：

```json
{
  "ok": false,
  "error": {
    "code": "CONFLICT",
    "message": "记录已改变，请重新读取、核对意图后使用新 requestId 提交",
    "retryable": false,
    "details": { "currentUpdatedAt": "2026-11-26T01:01:00.000Z" }
  }
}
```

| 错误码 | 处理方式 |
| --- | --- |
| `INVALID_ARGUMENT` | 修正类型、未知字段、空白标题或非法日期 |
| `NOT_FOUND` | 重新查询 ID；对象可能已清理或步骤不属于该任务 |
| `DELETED` | 检查删除状态，按用户意图先恢复清单/任务 |
| `LAST_LIST` | 至少保留一个清单；删除默认清单时自动交接默认身份 |
| `CONFLICT` | 重读对象，核对新状态后用新 ID 提交 |
| `IDEMPOTENCY_CONFLICT` | 原请求 ID 已用于不同参数；新意图用新 ID |
| `READ_ONLY` | 当前进程无写入权限，需要有写权限的进程 |
| `BUSY` | 等待后原样重试同一请求，`retryable:true` |
| `STORAGE_ERROR` | 检查存储、版本和权限；修复后原样重试 |
| `UNKNOWN_TOOL` | 重新读取 `tools/list` |

无法解析的 JSON、无效 JSON-RPC、未知方法、非法协议参数分别使用标准错误 `-32700/-32600/-32601/-32602`；未初始化调用返回 `-32002`。通知不返回响应，也绝不会执行写入。

## 与桌面应用的关系

Agent 是按需启动的独立进程；即使它能在桌面窗口关闭后访问数据库，也不会启动提醒调度器、发系统通知或主动同步。Windows 桌面版关闭主窗口后会留在系统托盘，由应用主进程继续检查本机提醒；从托盘退出应用后调度停止。电脑睡眠、关机或断网期间无法发送。登录启动可在「设置 → 通用」开启。

消息通知可在「设置 → 消息通知」配置微信、QQ、Telegram、Discord、Slack 或电子邮件；微信和 QQ 使用官方扫码授权，其他渠道使用相应凭据。多个渠道可同时启用，分别启停和测试。消息只包含任务标题、清单名称和提醒时间，通过所选平台或 SMTP 服务直接发送。授权凭据以当前 Windows 用户的 DPAPI 加密后保存，不进入 SQLite、JSON 备份或同步文件。后台队列可在进程重启后继续发送；网络类错误采用退避重试，最多保留 24 小时。绑定完成或平台接受请求均不代表最终送达；需通过测试通知确认，并受平台权限、会话时效和发送额度限制。

桌面同时运行时，新的桌面构建约每 2 秒检查 SQLite `data_version`；外部提交后发送 `pt:data-updated`，界面沿用等待本地保存完成的刷新流程。界面失焦/重新打开后的刷新仍然可用。旧版桌面没有这个实时检测入口，需重新聚焦或重启后查看。

写入使用 `BEGIN IMMEDIATE`；版本检查、业务操作和幂等请求记录在同一事务。请求表 `agent_requests` 独立于同步/备份数据格式，不增加 `PRAGMA user_version`，不参加 JSON 备份、同步或启动清理。多设备仍遵守现有记录级 LWW；本机版本校验不提供跨设备的全局锁。

## 实现与验证

| 文件 | 职责 |
| --- | --- |
| `src-tauri/src/bin/arclet-agent.rs` | 控制台启动入口 |
| `src-tauri/src/agent/mod.rs` | MCP stdio、权限、数据库打开、外部提交检测 |
| `src-tauri/src/agent/schema.rs` | 工具描述、参数 schema、运行时校验 |
| `src-tauri/src/agent/rules.rs` | 简短初始化约定、规则主题提取 |
| `src-tauri/src/agent/output.rs` | 摘要、字段展开及写入结果缩减 |
| `src-tauri/src/agent/service.rs` | 查询、事务、版本检查、幂等、业务操作 |
| `src-tauri/src/agent/repeat.rs` | 与界面一致的重复日期推进 |
| `src-tauri/src/agent/tests.rs` | 内存及临时数据库回归、协议测试 |
| `tests/repeat-cases.json` | Rust 和 TypeScript 共用的重复日期用例 |

重复计算目前分别以 Rust 和 TypeScript 实现，公共用例覆盖周间隔、月末、闰年、结束日期；修改规则时应同时维护两侧并扩充用例。清单删除/恢复和任务写入复用现有持久化函数。

```sh
pnpm agent:test
pnpm agent:smoke          # 先构建 EXE；只使用临时合成数据库
pnpm test
pnpm build
cd src-tauri
cargo test --locked --lib
cargo check --locked --all-targets
```

测试只使用合成数据和临时数据库，不应连接真实个人任务库。构建产物与数据库均不属于公开源码。

`agent:smoke` 会启动实际 EXE，验证短初始化说明、单份结果、规则主题、摘要/完整读取，以及进程重启后的幂等、两个独立进程的版本冲突、只读权限、重复任务及数据库变化。可在命令后追加可执行文件路径以检查自定义构建目录。

使用 pi 实际执行任务、核对数据库和上下文用量的结果见 [Pi 验收记录](agent-acceptance.md)。
