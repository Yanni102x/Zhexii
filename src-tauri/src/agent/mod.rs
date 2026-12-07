//! Local MCP server. It opens an existing application database without seeding,
//! migrating, pruning, starting a GUI, syncing, or scheduling reminders.
mod output;
mod rules;
mod schema;
mod service;
#[cfg(test)]
mod tests;

use rusqlite::{Connection, OpenFlags};
use serde::Serialize;
use serde_json::{json, Value};
use service::Service;
use std::{
    io::{self, BufRead, Write},
    path::PathBuf,
    time::Duration,
};
use tauri::{Emitter, Manager};

const RULES: &str = include_str!("../../../docs/agent-rules.md");
const RULES_URI: &str = "arclet://rules/v1";
const PROTOCOL: &str = "2025-06-18";
const MAX_MESSAGE: usize = 1024 * 1024;
type Result<T> = std::result::Result<T, AgentError>;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct AgentError {
    code: &'static str,
    message: String,
    retryable: bool,
    details: Value,
}

impl AgentError {
    /// 按错误码和消息构造不可重试、无附加详情的 Agent 错误。
    fn new(code: &'static str, message: &str) -> Self {
        Self {
            code,
            message: message.into(),
            retryable: false,
            details: Value::Null,
        }
    }
    /// 把参数校验失败统一映射为 INVALID_ARGUMENT。
    fn invalid(message: &str) -> Self {
        Self::new("INVALID_ARGUMENT", message)
    }
}

impl From<rusqlite::Error> for AgentError {
    /// 将 SQLite 错误转为稳定的 Agent 错误；忙锁标记为可重试，其余存储错误不泄露底层细节。
    fn from(error: rusqlite::Error) -> Self {
        if let rusqlite::Error::SqliteFailure(code, _) = &error {
            if matches!(
                code.code,
                rusqlite::ErrorCode::DatabaseBusy | rusqlite::ErrorCode::DatabaseLocked
            ) {
                let mut error = Self::new("BUSY", "数据库正忙；稍后使用同一 requestId 和参数重试");
                error.retryable = true;
                return error;
            }
        }
        Self::new(
            "STORAGE_ERROR",
            "数据库操作失败；检查数据库版本、磁盘空间和文件权限",
        )
    }
}

/// 以只读或显式读写标志打开已有数据库，校验外键和 schema 版本；不会创建、迁移或初始化数据库。
fn open(path: &std::path::Path, allow_write: bool) -> std::result::Result<Connection, String> {
    // No SQLITE_OPEN_CREATE: a typo must never silently create a separate database.
    let flags = if allow_write {
        OpenFlags::SQLITE_OPEN_READ_WRITE
    } else {
        OpenFlags::SQLITE_OPEN_READ_ONLY
    };
    let connection = Connection::open_with_flags(path, flags).map_err(|_| {
        "无法打开已有应用数据库；先启动桌面应用，或用 --database 指定正确的文件".to_owned()
    })?;
    connection
        .busy_timeout(Duration::from_secs(5))
        .map_err(|error| error.to_string())?;
    connection
        .pragma_update(None, "foreign_keys", "ON")
        .map_err(|error| error.to_string())?;
    let version = crate::db::schema_version(&connection).map_err(|error| error.to_string())?;
    if version != crate::db::current_schema_version() {
        return Err("数据库版本与此 agent 不匹配；请使用配套版本并先启动桌面应用完成迁移".into());
    }
    Ok(connection)
}

/// Start the stdio server. --database is mandatory outside Windows.
/// 解析 stdio 服务参数并打开现有数据库；写能力仅由 --allow-write 显式开启，其他运行参数保持本地无界面模式。
pub fn run(args: impl Iterator<Item = String>) -> std::result::Result<(), String> {
    let mut args = args;
    let mut database = None;
    let mut allow_write = false;
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--database" if database.is_none() => {
                database = Some(PathBuf::from(args.next().ok_or("--database 缺少路径")?));
            }
            "--allow-write" if !allow_write => allow_write = true,
            "--help" | "-h" => {
                println!("arclet-agent [--database <existing-db>] [--allow-write]\n\nMCP stdio server; read-only by default.\nWindows default: %APPDATA%\\cn.peoples.todo\\peoples-todo.db\nRun the desktop application once before connecting.\nRules: arclet_get_rules or arclet://rules/v1.\nNo network listener, GUI, sync or reminder scheduler is started.");
                return Ok(());
            }
            _ => return Err(format!("未知或重复参数：{arg}；使用 --help 查看用法")),
        }
    }
    let path = database
        .or_else(|| {
            if cfg!(windows) {
                std::env::var_os("APPDATA").map(|path| {
                    PathBuf::from(path)
                        .join("cn.peoples.todo")
                        .join("peoples-todo.db")
                })
            } else {
                None
            }
        })
        .ok_or("请用 --database 指定已有的应用数据库")?;
    let connection = open(&path, allow_write)?;
    let mut service = Service {
        connection,
        allow_write,
    };
    serve(&mut service, io::stdin().lock(), io::stdout().lock()).map_err(|error| error.to_string())
}

/// 构造带 JSON-RPC 错误对象的响应。
fn rpc_error(id: Value, code: i64, message: &str) -> Value {
    json!({"jsonrpc":"2.0","id":id,"error":{"code":code,"message":message}})
}

/// 校验 JSON-RPC 请求与初始化状态，分派工具和规则资源；通知消息不执行工具，工具结果在写入响应前裁剪。
fn dispatch(service: &mut Service, request: &Value, initialized: &mut bool) -> Option<Value> {
    let id = request.get("id").cloned();
    let method = request["method"].as_str();
    if request["jsonrpc"] != "2.0"
        || method.is_none()
        || !request.is_object()
        || id
            .as_ref()
            .is_some_and(|id| !id.is_string() && !id.is_i64() && !id.is_u64())
    {
        return Some(rpc_error(Value::Null, -32600, "Invalid Request"));
    }
    // Notifications never execute tools, even if they contain a tools/call method.
    let id = id?;
    let method = method.unwrap();
    let empty = json!({});
    let params = request.get("params").unwrap_or(&empty);
    if !params.is_object() {
        return Some(rpc_error(id, -32602, "params must be an object"));
    }
    if method != "initialize" && method != "ping" && !*initialized {
        return Some(rpc_error(id, -32002, "Call initialize first"));
    }
    let result = match method {
        "initialize" => {
            if !params["protocolVersion"].is_string()
                || !params["capabilities"].is_object()
                || !params["clientInfo"].is_object()
            {
                return Some(rpc_error(
                    id,
                    -32602,
                    "protocolVersion, capabilities and clientInfo are required",
                ));
            }
            *initialized = true;
            let requested = params["protocolVersion"].as_str().unwrap();
            let protocol =
                if ["2024-11-05", "2025-03-26", PROTOCOL, "2025-11-25"].contains(&requested) {
                    requested
                } else {
                    PROTOCOL
                };
            json!({"protocolVersion":protocol,"serverInfo":{"name":"arclet","version":env!("CARGO_PKG_VERSION")},
                "capabilities":{"tools":{},"resources":{}},
                "instructions":rules::INSTRUCTIONS})
        }
        "ping" => json!({}),
        "tools/list" => json!({"tools":schema::catalog(service.allow_write)}),
        "tools/call" => {
            let Some(name) = params["name"].as_str() else {
                return Some(rpc_error(id, -32602, "name is required"));
            };
            let args = params
                .get("arguments")
                .cloned()
                .unwrap_or_else(|| json!({}));
            let mut result = match service.call(name, args) {
                Ok(data) => data,
                Err(error) => json!({"ok":false,"error":error}),
            };
            output::compact_write(name, &mut result);
            // Standard text content works with old and new MCP clients without a second payload copy.
            json!({"content":[{"type":"text","text":result.to_string()}],"isError":result["ok"] == false})
        }
        "resources/list" => {
            json!({"resources":[{"uri":RULES_URI,"name":"Zhexii program rules","mimeType":"text/markdown","description":"任务、时间、重复、删除、并发与重试规则"}]})
        }
        "resources/read" if params["uri"] == RULES_URI => {
            json!({"contents":[{"uri":RULES_URI,"mimeType":"text/markdown","text":RULES}]})
        }
        "resources/read" => return Some(rpc_error(id, -32002, "Unknown resource URI")),
        _ => return Some(rpc_error(id, -32601, "Method not found")),
    };
    Some(json!({"jsonrpc":"2.0","id":id,"result":result}))
}

/// 逐行读取有 1 MiB 上限的 JSON-RPC 消息并写回响应；超限行会被丢弃，不影响后续请求。
fn serve(service: &mut Service, mut input: impl BufRead, mut output: impl Write) -> io::Result<()> {
    let mut initialized = false;
    loop {
        // Bound memory even if a peer sends an unterminated or oversized line.
        let mut bytes = Vec::new();
        let mut oversized = false;
        let mut received = false;
        loop {
            let buffer = input.fill_buf()?;
            if buffer.is_empty() {
                break;
            }
            received = true;
            let newline = buffer.iter().position(|byte| *byte == b'\n');
            let count = newline.map_or(buffer.len(), |index| index + 1);
            if bytes.len() + count <= MAX_MESSAGE && !oversized {
                bytes.extend_from_slice(&buffer[..count]);
            } else {
                oversized = true;
                bytes.clear();
            }
            input.consume(count);
            if newline.is_some() {
                break;
            }
        }
        if !received {
            return Ok(());
        }
        let response = if oversized {
            Some(rpc_error(Value::Null, -32600, "Message exceeds 1 MiB"))
        } else {
            match serde_json::from_slice::<Value>(&bytes) {
                Ok(request) => dispatch(service, &request, &mut initialized),
                Err(_) => Some(rpc_error(Value::Null, -32700, "Parse error")),
            }
        };
        if let Some(response) = response {
            serde_json::to_writer(&mut output, &response)?;
            output.write_all(b"\n")?;
            output.flush()?;
        }
    }
}

/// PRAGMA data_version only changes for commits on *other* connections.
/// Keep the UI fresh without watching paths, reading private settings or polling full snapshots.
/// 后台比较 SQLite data_version 并在外部连接提交后通知 UI；持锁范围仅包围一次 PRAGMA 查询。
pub(crate) fn watch_external_changes(app: tauri::AppHandle) {
    // 后台轮询复用数据库互斥锁，但只在读取 data_version 的查询期间持锁。
    let read_version = |app: &tauri::AppHandle| {
        let db = app.state::<crate::Db>();
        let conn = db.0.lock().unwrap_or_else(|error| error.into_inner());
        conn.query_row("PRAGMA data_version", [], |row| row.get::<_, i64>(0))
            .ok()
    };
    let mut previous = read_version(&app);
    // 此工作线程只轮询数据库版本；取得数据库锁后立即完成单次查询。
    std::thread::spawn(move || loop {
        std::thread::sleep(Duration::from_secs(2));
        if let Some(version) = read_version(&app) {
            if previous != Some(version) {
                let _ = app.emit("pt:data-updated", ());
            }
            previous = Some(version);
        }
    });
}
