//! 多端同步：把整个数据集（含软删除墓碑）合并成一个 JSON 文档，
//! 通过文件夹 / WebDAV / GitHub / S3 存取。冲突策略是**记录级 LWW**
//! （按 `updated_at`，相同则本地优先），任务与它的步骤作为同一个聚合根。
//!
//! 本模块保留配置、同步协调和 Tauri 调度。协议合并、本地持久化、
//! 附件迁移及远端传输分别由 `protocol`、`store`、`attachments` 和
//! `transport` 负责；GitHub / S3 实现位于各自子模块。

mod attachments;
mod github;
mod protocol;
mod s3;
mod store;
mod transport;

pub use protocol::{merge, SyncDoc};
pub(crate) use store::save_setting;
pub use store::{load_config, read_local};

use attachments::{migrate_remote_files, pull_files, push_files};
use protocol::{count_changes, payload_key, validate_doc};
use store::{apply_in_transaction, device_id, get_setting, put_setting};
use transport::{
    condition, prepare_webdav_directories, read_sync_snapshot, read_sync_source,
    write_remote_snapshot, WriteOutcome,
};

// Existing test modules exercise private helpers through `super::*`.
#[cfg(test)]
use crate::db::{compare_timestamps, new_id};
#[cfg(test)]
use crate::models::{Attachment, Group, Task};
#[cfg(test)]
use crate::repository::upsert_task;
#[cfg(test)]
use attachments::MAX_FILE_OPS;
#[cfg(test)]
use github::{github_endpoint, github_read};
#[cfg(test)]
use rusqlite::params;
#[cfg(test)]
use s3::{s3_url_for, sha256_hex};
#[cfg(test)]
use std::collections::HashMap;
#[cfg(test)]
use std::io::Read;
#[cfg(test)]
use std::path::PathBuf;
#[cfg(test)]
use store::{apply, doc_stamp};
#[cfg(test)]
use transport::{
    basic_auth, file_key, folder_path, read_remote, read_remote_snapshot, remote_file_read,
    remote_file_write, remote_path, webdav_url, write_remote,
};

use crate::Db;
use rusqlite::{Connection, Transaction, TransactionBehavior};
use serde::{Deserialize, Serialize};
use std::path::Path;
use std::sync::Mutex;
use std::time::Duration;
use tauri::{Emitter, Manager};

const DEFAULT_FILE: &str = "peoples-todo-sync.json";
const SYNC_DIRECTORY: &str = "PeoplesTodo-Sync";

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SyncConfig {
    /// folder | webdav | github | s3 | off
    pub provider: String,
    /// 远程文件名（可带子路径）
    pub path: String,
    /// 本地文件夹
    pub folder_path: String,
    /// WebDAV 目录 URL 或 S3 endpoint
    pub url: String,
    pub username: String,
    pub password: String,
    pub token: String,
    /// GitHub owner/repo
    pub repo: String,
    pub branch: String,
    pub bucket: String,
    pub region: String,
    pub access_key: String,
    pub secret_key: String,
    /// 仅用于读取升级前的路径，不接受前端或远端配置。
    #[serde(skip)]
    legacy_path: bool,
}

impl SyncConfig {
    /// 生成专用同步目录下的文档名；兼容显式指定的专用基目录和升级前路径。
    fn file_name(&self) -> String {
        let p = self.path.trim();
        let p = if p.is_empty() { DEFAULT_FILE } else { p };
        if self.legacy_path {
            return p.to_string();
        }
        let prefix = format!("{SYNC_DIRECTORY}/");
        if self.base_is_sync_directory() {
            p.strip_prefix(&prefix).unwrap_or(p).to_string()
        } else if p.starts_with(&prefix) {
            p.to_string()
        } else {
            format!("{prefix}{p}")
        }
    }

    /// 判断文件夹或 WebDAV 基路径是否已指向专用同步目录。
    fn base_is_sync_directory(&self) -> bool {
        let base = match self.provider.as_str() {
            "folder" => self.folder_path.trim(),
            "webdav" => self.url.trim(),
            _ => return false,
        };
        base.trim_end_matches(['/', '\\'])
            .rsplit(['/', '\\'])
            .next()
            == Some(SYNC_DIRECTORY)
    }

    /// 拒绝绝对路径、空段、控制字符和点路径，限制同步文件名为专用目录内相对路径。
    fn validate_path(&self) -> Result<(), String> {
        let path = self.path.trim();
        if !path.is_empty()
            && (path.contains(['\\', ':'])
                || path.chars().any(char::is_control)
                || path
                    .split('/')
                    .any(|part| part.is_empty() || matches!(part, "." | "..")))
        {
            return Err(
                "同步文件名必须是专用目录内的相对路径，不能包含空路径、.. 或绝对路径".into(),
            );
        }
        Ok(())
    }

    /// 仅判断提供方字符串非空且不为 off，不校验配置完整性或提供方是否受支持。
    fn enabled(&self) -> bool {
        !matches!(self.provider.as_str(), "" | "off")
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncReport {
    pub at: String,
    pub provider: String,
    pub pulled: bool,
    pub pushed: bool,
    /// 从远端学到 / 被远端覆盖的条数
    pub remote_changes: usize,
    /// 本地待推送的条数
    pub local_changes: usize,
    pub files_up: usize,
    pub files_down: usize,
}

/// 生成 UTC 秒精度的同步时间戳。
fn now_iso() -> String {
    chrono::Utc::now().format("%Y-%m-%dT%H:%M:%SZ").to_string()
}

// =============================================================================
//  对外命令
// =============================================================================

/// Access to the application database is confined to short transactions, never network I/O.
pub(crate) trait SyncDatabase {
    /// 执行一次数据库访问闭包；契约要求闭包只在短数据库访问期间运行，不承担网络 I/O。
    fn with_conn<T>(&self, job: impl FnOnce(&Connection) -> Result<T, String>)
        -> Result<T, String>;
    /// 报告该数据库适配器是否需要核对当前同步配置。
    fn check_config(&self) -> bool {
        false
    }
}
impl SyncDatabase for Connection {
    /// 执行一次数据库访问闭包；契约要求闭包只在短数据库访问期间运行，不承担网络 I/O。
    fn with_conn<T>(
        &self,
        job: impl FnOnce(&Connection) -> Result<T, String>,
    ) -> Result<T, String> {
        job(self)
    }
}
impl SyncDatabase for Mutex<Connection> {
    /// 执行一次数据库访问闭包；契约要求闭包只在短数据库访问期间运行，不承担网络 I/O。
    fn with_conn<T>(
        &self,
        job: impl FnOnce(&Connection) -> Result<T, String>,
    ) -> Result<T, String> {
        job(&self.lock().unwrap_or_else(|e| e.into_inner()))
    }
    /// 报告该数据库适配器是否需要核对当前同步配置。
    fn check_config(&self) -> bool {
        true
    }
}

#[derive(Default)]
pub(crate) struct SyncLock(pub Mutex<()>);
struct SyncIdentity {
    device: String,
    config: Option<String>,
    generation: Option<String>,
}
impl SyncIdentity {
    /// 确认设备 ID、同步配置和数据代次仍与本轮快照一致；任一改变即中止旧同步。
    fn verify(&self, c: &Connection) -> Result<(), String> {
        if get_setting(c, "sync.deviceId").as_deref() != Some(&self.device)
            || get_setting(c, "sync.config") != self.config
            || get_setting(c, "sync.generation") != self.generation
        {
            return Err("同步设置或本地数据已变化，已停止旧同步，请重新同步".into());
        }
        Ok(())
    }
}

/// 协调远端读取、校验、事务内合并和本地应用、附件传输及条件发布；每次网络操作都在数据库锁外，代次复核后才写状态，远端冲突最多重试四轮。
pub(crate) fn run_sync(
    db: &impl SyncDatabase,
    cfg: &SyncConfig,
    files_dir: &Path,
) -> Result<SyncReport, String> {
    if !cfg.enabled() {
        return Err("未配置同步方式".into());
    }
    // 在短立即事务内捕获本轮身份；其后的远端读取不持有数据库锁。
    let identity = db.with_conn(|c| {
        let tx = Transaction::new_unchecked(c, TransactionBehavior::Immediate)
            .map_err(|e| e.to_string())?;
        if db.check_config()
            && serde_json::to_value(load_config(&tx)).ok() != serde_json::to_value(cfg).ok()
        {
            return Err("同步设置或本地数据已变化，已停止旧同步，请重新同步".into());
        }
        let identity = SyncIdentity {
            device: device_id(&tx),
            config: get_setting(&tx, "sync.config"),
            generation: get_setting(&tx, "sync.generation"),
        };
        tx.commit().map_err(|e| e.to_string())?;
        Ok(identity)
    })?;
    let mut files_down = 0;
    let mut files_up = 0;
    for _ in 0..4 {
        let (remote, legacy) = read_sync_snapshot(cfg)?;
        if legacy.is_none()
            && remote.body.is_some()
            && matches!(cfg.provider.as_str(), "webdav" | "s3")
        {
            let revision = remote
                .revision
                .as_deref()
                .ok_or("同步服务未提供可用 ETag，已停止写入以避免覆盖其他设备")?;
            condition(Some(revision))?;
        }
        let remote_doc: Option<SyncDoc> = remote
            .body
            .as_deref()
            .map(|text| {
                let doc = serde_json::from_str::<SyncDoc>(text)
                    .map_err(|e| format!("远端文件解析失败：{e}"))?;
                validate_doc(&doc)?;
                Ok::<_, String>(doc)
            })
            .transpose()?;
        // Read the latest local state after the download and merge within the same write transaction.
        // 下载完成后重新读取本地快照，并在一个短立即事务中合并和应用。
        let (merged, remote_changes, local_changes) = db.with_conn(|c| {
            let tx = Transaction::new_unchecked(c, TransactionBehavior::Immediate)
                .map_err(|e| e.to_string())?;
            identity.verify(&tx)?;
            let local = read_local(&tx, &identity.device)?;
            let merged = remote_doc
                .as_ref()
                .map(|remote| merge(&local, remote))
                .unwrap_or_else(|| local.clone());
            let remote_changes = remote_doc
                .as_ref()
                .map(|remote| count_changes(&local, remote))
                .unwrap_or(0);
            let local_changes = remote_doc
                .as_ref()
                .map(|remote| count_changes(remote, &local))
                .unwrap_or(merged.tasks.len() + merged.lists.len());
            apply_in_transaction(&tx, &merged)?;
            tx.commit().map_err(|e| e.to_string())?;
            Ok((merged, remote_changes, local_changes))
        })?;
        prepare_webdav_directories(cfg, &merged)?;
        if let Some(source) = &legacy {
            files_down += migrate_remote_files(cfg, source, &merged, files_dir)?;
        }
        files_down += pull_files(cfg, &merged, files_dir);
        files_up += push_files(cfg, &merged, files_dir)?;
        // 发布结束后再确认配置代次，避免把旧同步结果登记为当前配置的成功状态。
        db.with_conn(|c| identity.verify(c))?;
        let needs_push = legacy.is_some()
            || remote_doc
                .as_ref()
                .is_none_or(|remote| payload_key(remote) != payload_key(&merged));
        if needs_push {
            let body = serde_json::to_string_pretty(&merged).map_err(|e| e.to_string())?;
            if write_remote_snapshot(cfg, &body, remote.revision.as_deref())?
                == WriteOutcome::Conflict
            {
                continue;
            }
        }
        let at = now_iso();
        // 成功状态仅在身份仍匹配时写入并提交。
        db.with_conn(|c| {
            let tx = Transaction::new_unchecked(c, TransactionBehavior::Immediate)
                .map_err(|e| e.to_string())?;
            identity.verify(&tx)?;
            put_setting(&tx, "sync.lastAt", &at).map_err(|e| e.to_string())?;
            put_setting(&tx, "sync.lastError", "").map_err(|e| e.to_string())?;
            put_setting(
                &tx,
                "sync.lastResult",
                &format!(
                    "ok | 远端变化 {remote_changes} 条 | {}{}{}",
                    if needs_push {
                        "已推送"
                    } else {
                        "已是最新"
                    },
                    if files_up > 0 {
                        format!(" | 附件↑{files_up}")
                    } else {
                        String::new()
                    },
                    if files_down > 0 {
                        format!(" | 附件↓{files_down}")
                    } else {
                        String::new()
                    }
                ),
            )
            .map_err(|e| e.to_string())?;
            tx.commit().map_err(|e| e.to_string())
        })?;
        return Ok(SyncReport {
            at,
            provider: cfg.provider.clone(),
            pulled: remote_doc.is_some(),
            pushed: needs_push,
            remote_changes,
            local_changes,
            files_up,
            files_down,
        });
    }
    Err("远端数据持续变化，请稍后同步".into())
}

/// 用进程内 try_lock 阻止并发同步，读取配置代次后执行同步；只在代次未变时写错误状态并发送 UI 通知。
fn sync_application(app: &tauri::AppHandle) -> Result<SyncReport, String> {
    let gate = app.state::<SyncLock>();
    let _run = gate
        .0
        .try_lock()
        .map_err(|_| "同步正在进行，请稍后重试".to_string())?;
    let db = app.state::<Db>();
    let files = app.state::<crate::db::FilesDir>();
    let (cfg, generation) =
        // 配置快照只在一次数据库访问期间读取，随后释放锁再进行网络操作。
        db.0.with_conn(|c| Ok((load_config(c), get_setting(c, "sync.generation"))))?;
    let outcome = run_sync(&db.0, &cfg, &files.0);
    if let Err(error) = &outcome {
        let _ = db.0.with_conn(|c| {
            if get_setting(c, "sync.generation") == generation {
                put_setting(c, "sync.lastError", error).map_err(|e| e.to_string())?;
            }
            Ok(())
        });
    }
    let _ = app.emit("pt:sync-updated", ());
    outcome
}

#[tauri::command]
/// 在阻塞线程池执行一次用户发起的同步。
pub async fn sync_now_db(app: tauri::AppHandle) -> Result<SyncReport, String> {
    tauri::async_runtime::spawn_blocking(move || sync_application(&app))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
/// 读取当前同步配置并测试远端文档可读性；不创建目录或执行同步写入。
pub async fn sync_test_db(app: tauri::AppHandle) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let cfg = app.state::<Db>().0.with_conn(|c| Ok(load_config(c)))?;
        if !cfg.enabled() {
            return Err("未配置同步方式".into());
        }
        match read_sync_source(&cfg)?.0 {
            Some(text) => Ok(format!("连接正常，远端文件 {} 字节", text.len())),
            None => Ok("连接正常，远端还没有同步文件（首次同步会创建）".into()),
        }
    })
    .await
    .map_err(|e| e.to_string())?
}

/// 自动同步的节奏：默认开、5 分钟一次，可在设置里改（1/5/15/30/60 分钟）或关掉只手动同步
pub const DEFAULT_INTERVAL_MIN: u64 = 5;
const TICK: Duration = Duration::from_secs(10);

/// 从设置读取自动同步开关与间隔，并将非法间隔回退到默认值。
fn auto_prefs(conn: &Connection) -> (bool, Duration) {
    let enabled = get_setting(conn, "sync.auto")
        .map(|v| v != "off")
        .unwrap_or(true);
    let minutes = get_setting(conn, "sync.intervalMin")
        .and_then(|v| v.parse::<u64>().ok())
        .filter(|v| (1..=1440).contains(v))
        .unwrap_or(DEFAULT_INTERVAL_MIN);
    (enabled, Duration::from_secs(minutes * 60))
}

/// 后台自动同步：每 10 秒看一眼「该不该跑了」，所以改间隔能立刻生效。
/// 启动后台计时线程；短暂读取配置后释放数据库锁，再按动态间隔触发同步。
pub fn spawn(app: tauri::AppHandle) {
    std::thread::spawn(move || {
        let mut last_run: Option<std::time::Instant> = None;
        loop {
            std::thread::sleep(TICK);

            let Some(db) = app.try_state::<Db>() else {
                continue;
            };
            let (enabled, interval) = {
                let conn = match db.0.lock() {
                    Ok(c) => c,
                    Err(poisoned) => poisoned.into_inner(),
                };
                let cfg = load_config(&conn);
                if !cfg.enabled() {
                    continue;
                }
                auto_prefs(&conn)
            };
            drop(db);

            if !enabled {
                // 关掉自动同步时，下次打开别等一整个间隔
                last_run = None;
                continue;
            }
            let due = match last_run {
                None => true,
                Some(at) => at.elapsed() >= interval,
            };
            if !due {
                continue;
            }

            sync_tick(&app);
            last_run = Some(std::time::Instant::now());
        }
    });
}

#[cfg(test)]
#[path = "sync_tests.rs"]
mod tests;

#[cfg(test)]
#[path = "sync_directory_tests.rs"]
mod directory_tests;

#[cfg(test)]
#[path = "sync_live_tests.rs"]
mod live_tests;

#[cfg(test)]
#[path = "sync_concurrency_tests.rs"]
mod concurrency_tests;

/// 执行一次自动同步并发送截断到 200 字符的错误通知；并发运行提示不重复发错误事件。
fn sync_tick(app: &tauri::AppHandle) {
    if let Err(message) = sync_application(app) {
        if message != "同步正在进行，请稍后重试" {
            let _ = app.emit(
                "pt:sync-error",
                serde_json::json!({ "message": message.chars().take(200).collect::<String>() }),
            );
        }
    }
}
