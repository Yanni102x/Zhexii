//! 多端同步：把整个数据集（含软删除墓碑）合并成一个 JSON 文档，
//! 通过文件夹 / WebDAV / GitHub / S3 存取。冲突策略是**记录级 LWW**
//! （按 `updated_at`，相同则本地优先），任务与它的步骤作为同一个聚合根。

use crate::commands::{upsert_group, upsert_list, upsert_task};
use crate::db::{attachment_file_path, compare_timestamps, new_id};
use crate::models::{Attachment, Group, List, Step, Task};
use crate::Db;
use rusqlite::{params, Connection, Transaction, TransactionBehavior};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashMap};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Duration;
use tauri::{Emitter, Manager};

const DEFAULT_FILE: &str = "peoples-todo-sync.json";
const SYNC_DIRECTORY: &str = "PeoplesTodo-Sync";
const FORMAT: &str = "peoples-todo/sync";
const HTTP_TIMEOUT: Duration = Duration::from_secs(25);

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

    fn enabled(&self) -> bool {
        !matches!(self.provider.as_str(), "" | "off")
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncDoc {
    pub format: String,
    pub version: i64,
    pub device_id: String,
    pub updated_at: String,
    pub lists: Vec<List>,
    pub groups: Vec<Group>,
    pub tasks: Vec<Task>,
    pub steps: Vec<Step>,
    #[serde(default)]
    pub attachments: Vec<Attachment>,
    pub settings: BTreeMap<String, String>,
    #[serde(default)]
    pub settings_updated_at: String,
    #[serde(default)]
    pub group_tombstones: BTreeMap<String, String>,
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

// =============================================================================
//  配置读写（存在 settings 表里）
// =============================================================================

fn get_setting(conn: &Connection, key: &str) -> Option<String> {
    conn.query_row(
        "SELECT value FROM settings WHERE key = ?1",
        params![key],
        |r| r.get(0),
    )
    .ok()
}

fn put_setting(conn: &Connection, key: &str, value: &str) -> rusqlite::Result<()> {
    conn.execute(
        "INSERT INTO settings (key, value) VALUES (?1, ?2)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        params![key, value],
    )?;
    Ok(())
}

pub fn load_config(conn: &Connection) -> SyncConfig {
    match get_setting(conn, "sync.config") {
        Some(raw) => serde_json::from_str(&raw).unwrap_or_default(),
        None => SyncConfig::default(),
    }
}

fn device_id(conn: &Connection) -> String {
    if let Some(id) = get_setting(conn, "sync.deviceId") {
        return id;
    }
    let id = new_id();
    let _ = put_setting(conn, "sync.deviceId", &id);
    id
}

// =============================================================================
//  文档：本地读取 / 合并 / 落库
// =============================================================================

fn now_iso() -> String {
    chrono::Utc::now().format("%Y-%m-%dT%H:%M:%SZ").to_string()
}

pub fn read_local(conn: &Connection, device: &str) -> Result<SyncDoc, String> {
    let err = |e: rusqlite::Error| e.to_string();

    let mut stmt = conn
        .prepare(
            "SELECT id, name, emoji, color, group_id, is_default, sort_order,
                    created_at, updated_at, deleted_at
             FROM lists",
        )
        .map_err(err)?;
    let lists = stmt
        .query_map([], |row| {
            Ok(List {
                id: row.get(0)?,
                name: row.get(1)?,
                emoji: row.get(2)?,
                color: row.get(3)?,
                group_id: row.get(4)?,
                is_default: row.get(5)?,
                sort_order: row.get(6)?,
                created_at: row.get(7)?,
                updated_at: row.get(8)?,
                deleted_at: row.get(9)?,
            })
        })
        .map_err(err)?
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(err)?;

    let mut stmt = conn
        .prepare("SELECT id, name, sort_order, collapsed, created_at, updated_at FROM list_groups")
        .map_err(err)?;
    let groups = stmt
        .query_map([], |row| {
            Ok(Group {
                id: row.get(0)?,
                name: row.get(1)?,
                sort_order: row.get(2)?,
                collapsed: row.get(3)?,
                created_at: row.get(4)?,
                updated_at: row.get(5)?,
            })
        })
        .map_err(err)?
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(err)?;

    let mut stmt = conn
        .prepare(
            "SELECT id, list_id, title, note, is_important, due_date, reminder_at, repeat_rule,
                    my_day_date, my_day_order, completed_at, series_id, sort_order, flag_source,
                    created_at, updated_at, deleted_at
             FROM tasks",
        )
        .map_err(err)?;
    let tasks = stmt
        .query_map([], |row| {
            Ok(Task {
                id: row.get(0)?,
                list_id: row.get(1)?,
                title: row.get(2)?,
                note: row.get(3)?,
                is_important: row.get(4)?,
                due_date: row.get(5)?,
                reminder_at: row.get(6)?,
                repeat_rule: row.get(7)?,
                my_day_date: row.get(8)?,
                my_day_order: row.get(9)?,
                completed_at: row.get(10)?,
                series_id: row.get(11)?,
                sort_order: row.get(12)?,
                flag_source: row.get(13)?,
                created_at: row.get(14)?,
                updated_at: row.get(15)?,
                deleted_at: row.get(16)?,
            })
        })
        .map_err(err)?
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(err)?;

    let mut stmt = conn
        .prepare("SELECT id, task_id, title, completed_at, sort_order, created_at FROM steps")
        .map_err(err)?;
    let steps = stmt
        .query_map([], |row| {
            Ok(Step {
                id: row.get(0)?,
                task_id: row.get(1)?,
                title: row.get(2)?,
                completed_at: row.get(3)?,
                sort_order: row.get(4)?,
                created_at: row.get(5)?,
            })
        })
        .map_err(err)?
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(err)?;

    let mut stmt = conn
        .prepare(
            "SELECT id, task_id, name, size, rel_path, created_at, deleted_at FROM attachments",
        )
        .map_err(err)?;
    let attachments = stmt
        .query_map([], |row| {
            Ok(Attachment {
                id: row.get(0)?,
                task_id: row.get(1)?,
                name: row.get(2)?,
                size: row.get(3)?,
                rel_path: row.get(4)?,
                created_at: row.get(5)?,
                deleted_at: row.get(6)?,
            })
        })
        .map_err(err)?
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(err)?;

    let mut stmt = conn
        .prepare("SELECT key, value FROM settings")
        .map_err(err)?;
    let settings = stmt
        .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
        .map_err(err)?
        // 同步凭据及设备本地的更新设置 / 检查记录不上传。
        .filter(|pair| {
            !pair
                .as_ref()
                .map(|(k, _)| is_local_setting(k))
                .unwrap_or(false)
        })
        .collect::<rusqlite::Result<BTreeMap<_, _>>>()
        .map_err(err)?;

    let mut updated_at = doc_stamp(&lists, &groups, &tasks);
    let settings_updated_at =
        get_setting(conn, "sync.settingsUpdatedAt").unwrap_or_else(|| updated_at.clone());
    let group_tombstones = {
        let mut stmt = conn
            .prepare("SELECT key, value FROM settings WHERE key LIKE 'sync.groupDeleted.%'")
            .map_err(err)?;
        let pairs = stmt
            .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
            .map_err(err)?;
        pairs
            .map(|pair| pair.map(|(key, value)| (key[18..].to_string(), value)))
            .collect::<rusqlite::Result<BTreeMap<_, _>>>()
            .map_err(err)?
    };
    for stamp in std::iter::once(&settings_updated_at).chain(group_tombstones.values()) {
        if compare_timestamps(stamp, &updated_at).is_gt() {
            updated_at = stamp.clone();
        }
    }
    Ok(SyncDoc {
        format: FORMAT.into(),
        version: 1,
        device_id: device.to_string(),
        updated_at,
        lists,
        groups,
        tasks,
        steps,
        attachments,
        settings,
        settings_updated_at,
        group_tombstones,
    })
}

fn pick<'a, T>(local: &'a T, local_at: &str, remote: &'a T, remote_at: &str) -> &'a T {
    if compare_timestamps(remote_at, local_at).is_gt() {
        remote
    } else {
        local
    }
}

fn merge_map<T: Clone>(
    local: &[T],
    remote: &[T],
    id_of: impl Fn(&T) -> String,
    at_of: impl Fn(&T) -> String,
) -> Vec<T> {
    let mut out: Vec<T> = Vec::new();
    let mut local_map: HashMap<String, &T> = HashMap::new();
    for item in local {
        local_map.insert(id_of(item), item);
    }
    let mut seen: HashMap<String, usize> = HashMap::new();

    for item in remote {
        let id = id_of(item);
        match local_map.get(&id) {
            Some(local_item) => {
                let winner = pick(*local_item, &at_of(local_item), item, &at_of(item));
                seen.insert(id, out.len());
                out.push(winner.clone());
            }
            None => {
                seen.insert(id, out.len());
                out.push(item.clone());
            }
        }
    }
    for item in local {
        let id = id_of(item);
        if !seen.contains_key(&id) {
            out.push(item.clone());
        }
    }
    out
}

pub fn merge(local: &SyncDoc, remote: &SyncDoc) -> SyncDoc {
    let mut group_tombstones = local.group_tombstones.clone();
    for (id, at) in &remote.group_tombstones {
        let current = group_tombstones.entry(id.clone()).or_default();
        if compare_timestamps(at, current).is_gt() {
            *current = at.clone();
        }
    }
    let mut lists = merge_map(
        &local.lists,
        &remote.lists,
        |l| l.id.clone(),
        |l| l.updated_at.clone(),
    );
    let mut groups = merge_map(
        &local.groups,
        &remote.groups,
        |g| g.id.clone(),
        |g| g.updated_at.clone(),
    );
    groups.retain(|group| !group_tombstones.contains_key(&group.id));
    for list in &mut lists {
        if let Some(at) = list
            .group_id
            .as_ref()
            .and_then(|id| group_tombstones.get(id))
        {
            list.group_id = None;
            if compare_timestamps(at, &list.updated_at).is_gt() {
                list.updated_at = at.clone();
            }
        }
    }
    let tasks = merge_map(
        &local.tasks,
        &remote.tasks,
        |t| t.id.clone(),
        |t| t.updated_at.clone(),
    );

    // 步骤跟着任务走：任务由哪一侧胜出，就用那一侧的步骤集合
    let local_steps = group_steps(&local.steps);
    let remote_steps = group_steps(&remote.steps);
    let local_by_id: HashMap<&str, &Task> =
        local.tasks.iter().map(|t| (t.id.as_str(), t)).collect();
    let remote_by_id: HashMap<&str, &Task> =
        remote.tasks.iter().map(|t| (t.id.as_str(), t)).collect();

    let mut steps: Vec<Step> = Vec::new();
    for task in &tasks {
        let use_remote = match (
            local_by_id.get(task.id.as_str()),
            remote_by_id.get(task.id.as_str()),
        ) {
            (Some(l), Some(r)) => compare_timestamps(&r.updated_at, &l.updated_at).is_gt(),
            (None, Some(_)) => true,
            _ => false,
        };
        let source = if use_remote {
            &remote_steps
        } else {
            &local_steps
        };
        if let Some(set) = source.get(task.id.as_str()) {
            steps.extend(set.iter().cloned());
        }
    }

    // 附件不可变，只有「被移除」会变：用 deleted_at（没删就是 created_at）做 LWW
    let attachments = merge_map(
        &local.attachments,
        &remote.attachments,
        |a| a.id.clone(),
        |a| a.deleted_at.clone().unwrap_or_else(|| a.created_at.clone()),
    );

    let winner = if compare_timestamps(settings_stamp(remote), settings_stamp(local)).is_gt() {
        remote
    } else {
        local
    };
    let settings = winner.settings.clone();
    let settings_updated_at = settings_stamp(winner).to_string();

    SyncDoc {
        format: FORMAT.into(),
        version: 1,
        device_id: local.device_id.clone(),
        updated_at: if compare_timestamps(&remote.updated_at, &local.updated_at).is_gt() {
            remote.updated_at.clone()
        } else {
            local.updated_at.clone()
        },
        lists,
        groups,
        tasks,
        steps,
        attachments,
        settings,
        settings_updated_at,
        group_tombstones,
    }
}

fn settings_stamp(doc: &SyncDoc) -> &str {
    if doc.settings_updated_at.is_empty() {
        &doc.updated_at
    } else {
        &doc.settings_updated_at
    }
}

fn is_local_setting(key: &str) -> bool {
    key.starts_with("sync.") || key.starts_with("updates.")
}

/// Only shared user preference changes advance this clock; applying remote settings preserves it.
pub(crate) fn save_setting(conn: &Connection, key: &str, value: &str) -> Result<(), String> {
    if get_setting(conn, key).as_deref() == Some(value) {
        return Ok(());
    }
    let tx = conn.unchecked_transaction().map_err(|e| e.to_string())?;
    if !is_local_setting(key) {
        let previous = read_local(&tx, "")?;
        let at =
            crate::db::next_timestamp([previous.updated_at.as_str(), settings_stamp(&previous)]);
        put_setting(&tx, "sync.settingsUpdatedAt", &at).map_err(|e| e.to_string())?;
    }
    put_setting(&tx, key, value).map_err(|e| e.to_string())?;
    if key == "sync.config" {
        put_setting(&tx, "sync.generation", &new_id()).map_err(|e| e.to_string())?;
    }
    tx.commit().map_err(|e| e.to_string())
}

fn group_steps(steps: &[Step]) -> HashMap<&str, Vec<Step>> {
    let mut map: HashMap<&str, Vec<Step>> = HashMap::new();
    for step in steps {
        map.entry(step.task_id.as_str())
            .or_default()
            .push(step.clone());
    }
    for list in map.values_mut() {
        list.sort_by(|a, b| {
            a.sort_order
                .partial_cmp(&b.sort_order)
                .unwrap_or(std::cmp::Ordering::Equal)
        });
    }
    map
}

/// 把合并结果整体写回本地库（事务内），步骤按任务重建。
#[cfg(test)]
fn apply(conn: &Connection, doc: &SyncDoc) -> Result<(), String> {
    let err = |e: rusqlite::Error| e.to_string();
    validate_doc(doc)?;
    let tx = Transaction::new_unchecked(conn, TransactionBehavior::Immediate).map_err(err)?;
    apply_in_transaction(&tx, doc)?;
    tx.commit().map_err(err)
}

fn apply_in_transaction(conn: &Connection, doc: &SyncDoc) -> Result<(), String> {
    let err = |e: rusqlite::Error| e.to_string();
    validate_doc(doc)?;
    for group in &doc.groups {
        if !doc.group_tombstones.contains_key(&group.id) {
            upsert_group(conn, group).map_err(err)?;
        }
    }
    for list in &doc.lists {
        let mut list = list.clone();
        if list
            .group_id
            .as_ref()
            .is_some_and(|id| doc.group_tombstones.contains_key(id))
        {
            list.group_id = None;
        }
        upsert_list(conn, &list).map_err(err)?;
    }
    for (id, at) in &doc.group_tombstones {
        conn.execute(
            "UPDATE lists SET group_id = NULL WHERE group_id = ?1",
            params![id],
        )
        .map_err(err)?;
        conn.execute("DELETE FROM list_groups WHERE id = ?1", params![id])
            .map_err(err)?;
        put_setting(conn, &format!("sync.groupDeleted.{id}"), at).map_err(err)?;
    }
    for task in &doc.tasks {
        upsert_task(conn, task).map_err(err)?;
    }
    conn.execute("DELETE FROM steps", []).map_err(err)?;
    {
        let mut stmt = conn
            .prepare(
                "INSERT INTO steps (id, task_id, title, completed_at, sort_order, created_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            )
            .map_err(err)?;
        for step in &doc.steps {
            stmt.execute(params![
                step.id,
                step.task_id,
                step.title,
                step.completed_at,
                step.sort_order,
                step.created_at
            ])
            .map_err(err)?;
        }
    }
    {
        let mut stmt = conn
            .prepare(
                "INSERT INTO attachments (id, task_id, name, size, rel_path, created_at, deleted_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
                 ON CONFLICT(id) DO UPDATE SET
                     task_id    = excluded.task_id,
                     name       = excluded.name,
                     size       = excluded.size,
                     rel_path   = excluded.rel_path,
                     deleted_at = excluded.deleted_at",
            )
            .map_err(err)?;
        for item in &doc.attachments {
            stmt.execute(params![
                item.id,
                item.task_id,
                item.name,
                item.size,
                item.rel_path,
                item.created_at,
                item.deleted_at
            ])
            .map_err(err)?;
        }
    }

    for (key, value) in &doc.settings {
        // 同步配置及更新检查按设备保存，不能被远端设备覆盖。
        if is_local_setting(key) {
            continue;
        }
        put_setting(conn, key, value).map_err(err)?;
    }
    put_setting(conn, "sync.settingsUpdatedAt", settings_stamp(doc)).map_err(err)?;
    Ok(())
}

fn validate_doc(doc: &SyncDoc) -> Result<(), String> {
    if doc.format != FORMAT || doc.version != 1 {
        return Err("远端文件不是支持的褶隙同步版本".into());
    }
    for item in &doc.attachments {
        attachment_file_path(Path::new("."), &item.rel_path)?;
    }
    Ok(())
}

// =============================================================================
//  传输层
// =============================================================================

fn remote_path(cfg: &SyncConfig) -> String {
    let base = cfg.folder_path.trim();
    let file = cfg.file_name();
    if base.is_empty() {
        file
    } else {
        format!("{}/{}", base.trim_end_matches(['/', '\\']), file)
    }
}

#[derive(Default)]
struct RemoteSnapshot {
    body: Option<String>,
    revision: Option<String>,
}

#[derive(Debug, PartialEq)]
enum WriteOutcome {
    Written,
    Conflict,
}

/// The version always describes the destination; legacy data is read-only during migration.
fn read_sync_snapshot(cfg: &SyncConfig) -> Result<(RemoteSnapshot, Option<SyncConfig>), String> {
    cfg.validate_path()?;
    let current = read_remote_snapshot(cfg)?;
    if current.body.is_some() {
        return Ok((current, None));
    }
    let legacy = SyncConfig {
        legacy_path: true,
        ..cfg.clone()
    };
    if legacy.file_name() == cfg.file_name() {
        return Ok((current, None));
    }
    let previous = read_remote_snapshot(&legacy)?;
    if previous.body.is_none() {
        return Ok((current, None));
    }
    Ok((
        RemoteSnapshot {
            body: previous.body,
            revision: None,
        },
        Some(legacy),
    ))
}

fn read_sync_source(cfg: &SyncConfig) -> Result<(Option<String>, Option<SyncConfig>), String> {
    let (snapshot, legacy) = read_sync_snapshot(cfg)?;
    Ok((snapshot.body, legacy))
}

#[cfg(test)]
fn read_remote(cfg: &SyncConfig) -> Result<Option<String>, String> {
    Ok(read_remote_snapshot(cfg)?.body)
}

fn read_remote_snapshot(cfg: &SyncConfig) -> Result<RemoteSnapshot, String> {
    match cfg.provider.as_str() {
        "folder" => match std::fs::read_to_string(remote_path(cfg)) {
            Ok(body) => Ok(RemoteSnapshot {
                revision: Some(sha256_hex(body.as_bytes())),
                body: Some(body),
            }),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(RemoteSnapshot::default()),
            Err(e) => Err(format!("读取同步文件失败：{e}")),
        },
        "webdav" => http_get_snapshot(
            &webdav_url(cfg, &cfg.file_name()),
            Some(&basic_auth(&cfg.username, &cfg.password)),
            &[],
        ),
        "github" => github_snapshot(cfg),
        "s3" => {
            let headers = s3_signed_headers_for(cfg, "GET", b"", &cfg.file_name())?;
            let pairs = headers
                .iter()
                .map(|(k, v)| (k.as_str(), v.as_str()))
                .collect::<Vec<_>>();
            http_get_snapshot(&s3_url_for(cfg, &cfg.file_name()).0, None, &pairs)
        }
        other => Err(format!("未知的同步方式：{other}")),
    }
}

fn condition(revision: Option<&str>) -> Result<(&'static str, &str), String> {
    match revision {
        None => Ok(("If-None-Match", "*")),
        Some(value)
            if value.starts_with('"') && value.ends_with('"') && !value.contains(['\r', '\n']) =>
        {
            Ok(("If-Match", value))
        }
        _ => Err("同步服务未提供可用 ETag，已停止写入以避免覆盖其他设备".into()),
    }
}

fn write_remote_snapshot(
    cfg: &SyncConfig,
    body: &str,
    revision: Option<&str>,
) -> Result<WriteOutcome, String> {
    match cfg.provider.as_str() {
        "folder" => {
            let path = PathBuf::from(remote_path(cfg));
            if let Some(parent) = path.parent() {
                std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
            }
            // OS locks are released on exit. Unique temp files also avoid collisions with old clients.
            let lock = std::fs::OpenOptions::new()
                .read(true)
                .write(true)
                .create(true)
                .truncate(false)
                .open(path.with_extension("json.lock"))
                .map_err(|e| e.to_string())?;
            lock.lock().map_err(|e| e.to_string())?;
            if read_remote_snapshot(cfg)?.revision.as_deref() != revision {
                return Ok(WriteOutcome::Conflict);
            }
            let tmp = path.with_extension(format!("{}.tmp", new_id()));
            std::fs::write(&tmp, body).map_err(|e| format!("写入失败：{e}"))?;
            if let Err(error) = std::fs::rename(&tmp, &path) {
                let _ = std::fs::remove_file(&tmp);
                return Err(format!("重命名失败：{error}"));
            }
            Ok(WriteOutcome::Written)
        }
        "webdav" => http_put_document(
            &webdav_url(cfg, &cfg.file_name()),
            Some(&basic_auth(&cfg.username, &cfg.password)),
            &[condition(revision)?],
            body,
        ),
        "github" => github_write(cfg, body, revision),
        "s3" => {
            let headers = s3_signed_headers_with(
                cfg,
                "PUT",
                body.as_bytes(),
                &cfg.file_name(),
                &[condition(revision)?],
            )?;
            let pairs = headers
                .iter()
                .map(|(k, v)| (k.as_str(), v.as_str()))
                .collect::<Vec<_>>();
            http_put_document(&s3_url_for(cfg, &cfg.file_name()).0, None, &pairs, body)
        }
        other => Err(format!("未知的同步方式：{other}")),
    }
}

#[cfg(test)]
fn write_remote(cfg: &SyncConfig, body: &str) -> Result<(), String> {
    let previous = read_remote_snapshot(cfg)?;
    match write_remote_snapshot(cfg, body, previous.revision.as_deref())? {
        WriteOutcome::Written => Ok(()),
        WriteOutcome::Conflict => Err("远端数据已变化".into()),
    }
}

fn basic_auth(user: &str, pass: &str) -> String {
    use base64::Engine;
    let raw = format!("{user}:{pass}");
    format!(
        "Basic {}",
        base64::engine::general_purpose::STANDARD.encode(raw)
    )
}

fn webdav_url(cfg: &SyncConfig, key: &str) -> String {
    format!(
        "{}/{}",
        cfg.url.trim().trim_end_matches('/'),
        aws_encode_path(key)
    )
}

/// MKCOL 对已存在的目录通常返回 405；用 Depth: 0 确认该地址确实是 collection。
fn webdav_is_collection(cfg: &SyncConfig, url: &str) -> Result<bool, String> {
    use quick_xml::events::Event;
    let response = ureq::request("PROPFIND", url)
        .timeout(HTTP_TIMEOUT)
        .set("Authorization", &basic_auth(&cfg.username, &cfg.password))
        .set("Depth", "0")
        .set("Content-Type", "application/xml; charset=utf-8")
        .send_string("<?xml version=\"1.0\"?><d:propfind xmlns:d=\"DAV:\"><d:prop><d:resourcetype/></d:prop></d:propfind>")
        .map_err(|error| format!("无法核验 WebDAV 目录：{error}"))?;
    let mut xml = String::new();
    response
        .into_reader()
        .take(1024 * 1024)
        .read_to_string(&mut xml)
        .map_err(|error| format!("读取 WebDAV 目录信息失败：{error}"))?;
    let mut reader = quick_xml::Reader::from_str(&xml);
    let (mut in_propstat, mut in_type, mut in_status) = (false, false, false);
    let (mut collection, mut ok) = (false, false);
    loop {
        match reader.read_event() {
            Ok(Event::Start(tag)) => match tag.local_name().as_ref() {
                "propstat" => {
                    in_propstat = true;
                    collection = false;
                    ok = false;
                }
                "resourcetype" if in_propstat => in_type = true,
                "collection" if in_type => collection = true,
                "status" if in_propstat => in_status = true,
                _ => {}
            },
            Ok(Event::Empty(tag)) if in_type && tag.local_name().as_ref() == "collection" => {
                collection = true
            }
            Ok(Event::Text(text)) if in_status => {
                ok |= text.as_ref().split_whitespace().nth(1) == Some("200")
            }
            Ok(Event::End(tag)) => match tag.local_name().as_ref() {
                "propstat" => {
                    if collection && ok {
                        return Ok(true);
                    }
                    in_propstat = false;
                }
                "resourcetype" => in_type = false,
                "status" => in_status = false,
                _ => {}
            },
            Ok(Event::Eof) => return Ok(false),
            Err(_) => return Err("WebDAV 目录信息不是有效 XML".into()),
            _ => {}
        }
    }
}

fn prepare_webdav_directories(cfg: &SyncConfig, doc: &SyncDoc) -> Result<(), String> {
    if cfg.provider != "webdav" {
        return Ok(());
    }
    let mut paths = std::collections::BTreeSet::new();
    if cfg.base_is_sync_directory() {
        paths.insert(String::new());
    }
    let mut keys = vec![cfg.file_name()];
    if doc.attachments.iter().any(|item| {
        item.deleted_at.is_none()
            && doc
                .tasks
                .iter()
                .any(|task| task.id == item.task_id && task.deleted_at.is_none())
    }) {
        keys.push(file_key(cfg, "attachment"));
    }
    for key in keys {
        let mut path = String::new();
        let parts: Vec<_> = key.split('/').collect();
        for part in &parts[..parts.len() - 1] {
            path.push_str(part);
            path.push('/');
            paths.insert(path.clone());
        }
    }
    for path in paths {
        let url = webdav_url(cfg, &path);
        match ureq::request("MKCOL", &url)
            .timeout(HTTP_TIMEOUT)
            .set("Authorization", &basic_auth(&cfg.username, &cfg.password))
            .call()
        {
            Ok(_) => {}
            Err(ureq::Error::Status(405, _)) => {
                if !webdav_is_collection(cfg, &url)? {
                    return Err(format!(
                        "WebDAV 路径「{path}」已被文件占用，无法创建同步目录"
                    ));
                }
            }
            Err(ureq::Error::Status(code, _)) => {
                return Err(format!("创建 WebDAV 目录「{path}」失败：HTTP {code}"))
            }
            Err(error) => return Err(format!("创建 WebDAV 目录失败：{error}")),
        }
    }
    Ok(())
}

fn http_get_snapshot(
    url: &str,
    auth: Option<&str>,
    headers: &[(&str, &str)],
) -> Result<RemoteSnapshot, String> {
    let mut req = ureq::get(url).timeout(HTTP_TIMEOUT);
    if let Some(value) = auth {
        req = req.set("Authorization", value);
    }
    for (key, value) in headers {
        req = req.set(key, value);
    }
    match req.call() {
        Ok(response) => {
            let revision = response.header("ETag").map(str::to_string);
            Ok(RemoteSnapshot {
                revision,
                body: Some(response.into_string().map_err(|e| e.to_string())?),
            })
        }
        Err(ureq::Error::Status(404, _)) => Ok(RemoteSnapshot::default()),
        Err(error) => Err(format!("读取同步文件失败：{error}")),
    }
}

fn http_put_document(
    url: &str,
    auth: Option<&str>,
    headers: &[(&str, &str)],
    body: &str,
) -> Result<WriteOutcome, String> {
    let mut req = ureq::put(url)
        .timeout(HTTP_TIMEOUT)
        .set("Content-Type", "application/json");
    if let Some(value) = auth {
        req = req.set("Authorization", value);
    }
    for (key, value) in headers {
        req = req.set(key, value);
    }
    match req.send_bytes(body.as_bytes()) {
        Ok(_) => Ok(WriteOutcome::Written),
        Err(ureq::Error::Status(409 | 412 | 422, _)) => Ok(WriteOutcome::Conflict),
        Err(error) => Err(format!("上传同步文件失败：{error}")),
    }
}

fn http_get(
    url: &str,
    auth: Option<&str>,
    headers: &[(&str, &str)],
) -> Result<Option<String>, String> {
    Ok(
        http_get_bytes(url, auth, headers)?
            .map(|bytes| String::from_utf8_lossy(&bytes).to_string()),
    )
}

fn http_get_bytes(
    url: &str,
    auth: Option<&str>,
    headers: &[(&str, &str)],
) -> Result<Option<Vec<u8>>, String> {
    let mut req = ureq::get(url).timeout(HTTP_TIMEOUT);
    if let Some(value) = auth {
        req = req.set("Authorization", value);
    }
    for (key, value) in headers {
        req = req.set(key, value);
    }
    match req.call() {
        Ok(resp) => {
            let mut buf = Vec::new();
            resp.into_reader()
                .read_to_end(&mut buf)
                .map_err(|e| e.to_string())?;
            Ok(Some(buf))
        }
        Err(ureq::Error::Status(404, _)) => Ok(None),
        Err(ureq::Error::Status(code, resp)) => Err(format!(
            "HTTP {code}：{}",
            resp.into_string()
                .unwrap_or_default()
                .chars()
                .take(200)
                .collect::<String>()
        )),
        Err(e) => Err(format!("请求失败：{e}")),
    }
}

fn http_put_bytes(
    url: &str,
    auth: Option<&str>,
    headers: &[(&str, &str)],
    body: &[u8],
    content_type: &str,
) -> Result<(), String> {
    let mut req = ureq::put(url)
        .timeout(HTTP_TIMEOUT)
        .set("Content-Type", content_type);
    if let Some(value) = auth {
        req = req.set("Authorization", value);
    }
    for (key, value) in headers {
        req = req.set(key, value);
    }
    match req.send_bytes(body) {
        Ok(_) => Ok(()),
        Err(ureq::Error::Status(201, _)) | Err(ureq::Error::Status(204, _)) => Ok(()),
        Err(ureq::Error::Status(code, resp)) => Err(format!(
            "HTTP {code}：{}",
            resp.into_string()
                .unwrap_or_default()
                .chars()
                .take(200)
                .collect::<String>()
        )),
        Err(e) => Err(format!("上传失败：{e}")),
    }
}

// =============================================================================
//  附件文件传输（GitHub Contents API 不支持附件，存在有效附件时拒绝发布）
// =============================================================================

/// 单次同步最多下载几个附件；上传必须全部成功后才能发布文档。
const MAX_FILE_OPS: usize = 8;

fn supports_files(cfg: &SyncConfig) -> bool {
    matches!(cfg.provider.as_str(), "folder" | "webdav" | "s3")
}

fn file_key(cfg: &SyncConfig, rel: &str) -> String {
    let name = cfg.file_name();
    match name.rsplit_once('/') {
        Some((prefix, _)) => format!("{prefix}/files/{rel}"),
        None => format!("files/{rel}"),
    }
}

fn http_head(url: &str, auth: Option<&str>, headers: &[(&str, &str)]) -> Result<bool, String> {
    let mut req = ureq::head(url).timeout(HTTP_TIMEOUT);
    if let Some(value) = auth {
        req = req.set("Authorization", value);
    }
    for (key, value) in headers {
        req = req.set(key, value);
    }
    match req.call() {
        Ok(_) => Ok(true),
        Err(ureq::Error::Status(404, _)) => Ok(false),
        Err(ureq::Error::Status(code, _)) => Err(format!("HTTP {code}")),
        Err(e) => Err(format!("请求失败：{e}")),
    }
}

fn remote_file_exists(cfg: &SyncConfig, key: &str) -> Result<bool, String> {
    match cfg.provider.as_str() {
        "folder" => match std::fs::metadata(folder_path(cfg, key)) {
            Ok(metadata) if metadata.is_file() => Ok(true),
            Ok(_) => Err("远端附件路径不是文件".into()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
            Err(e) => Err(format!("检查远端文件失败：{e}")),
        },
        "webdav" => http_head(
            &webdav_url(cfg, key),
            Some(&basic_auth(&cfg.username, &cfg.password)),
            &[],
        ),
        "s3" => {
            let headers = s3_signed_headers_for(cfg, "HEAD", b"", key)?;
            let pairs: Vec<(&str, &str)> = headers
                .iter()
                .map(|(k, v)| (k.as_str(), v.as_str()))
                .collect();
            let (url, _) = s3_url_for(cfg, key);
            http_head(&url, None, &pairs)
        }
        _ => Ok(false),
    }
}

fn remote_file_write(cfg: &SyncConfig, key: &str, bytes: &[u8]) -> Result<(), String> {
    match cfg.provider.as_str() {
        "folder" => {
            let path = folder_path(cfg, key);
            if let Some(parent) = path.parent() {
                std::fs::create_dir_all(parent).map_err(|e| format!("建目录失败：{e}"))?;
            }
            std::fs::write(&path, bytes).map_err(|e| format!("写入失败：{e}"))
        }
        "webdav" => http_put_bytes(
            &webdav_url(cfg, key),
            Some(&basic_auth(&cfg.username, &cfg.password)),
            &[],
            bytes,
            "application/octet-stream",
        ),
        "s3" => s3_request_for(cfg, "PUT", bytes, key, "application/octet-stream").map(|_| ()),
        other => Err(format!("{other} 不支持附件同步")),
    }
}

fn remote_file_read(cfg: &SyncConfig, key: &str) -> Result<Option<Vec<u8>>, String> {
    match cfg.provider.as_str() {
        "folder" => Ok(std::fs::read(folder_path(cfg, key)).ok()),
        "webdav" => http_get_bytes(
            &webdav_url(cfg, key),
            Some(&basic_auth(&cfg.username, &cfg.password)),
            &[],
        ),
        "s3" => s3_request_for(cfg, "GET", b"", key, "application/octet-stream"),
        other => Err(format!("{other} 不支持附件同步")),
    }
}

fn folder_path(cfg: &SyncConfig, key: &str) -> PathBuf {
    let base = cfg.folder_path.trim();
    if base.is_empty() {
        PathBuf::from(key.replace('/', std::path::MAIN_SEPARATOR_STR))
    } else {
        Path::new(base).join(key.replace('/', std::path::MAIN_SEPARATOR_STR))
    }
}

fn alive_task_ids(doc: &SyncDoc) -> std::collections::HashSet<&str> {
    doc.tasks
        .iter()
        .filter(|t| t.deleted_at.is_none())
        .map(|t| t.id.as_str())
        .collect()
}

/// 迁移必须补齐全部有效附件后才能发布新文档，不受日常下载批次数量限制。
fn migrate_remote_files(
    cfg: &SyncConfig,
    legacy: &SyncConfig,
    doc: &SyncDoc,
    files_dir: &Path,
) -> Result<usize, String> {
    if !supports_files(cfg) {
        return Ok(0);
    }
    let alive = alive_task_ids(doc);
    let mut downloaded = 0;
    for item in doc
        .attachments
        .iter()
        .filter(|item| item.deleted_at.is_none() && alive.contains(item.task_id.as_str()))
    {
        let local = attachment_file_path(files_dir, &item.rel_path)?;
        if local.is_file() || remote_file_exists(cfg, &file_key(cfg, &item.rel_path))? {
            continue;
        }
        let bytes =
            remote_file_read(legacy, &file_key(legacy, &item.rel_path))?.ok_or_else(|| {
                format!(
                    "无法迁移附件「{}」：旧路径和本机均缺少文件，尚未发布新同步文件",
                    item.name
                )
            })?;
        std::fs::create_dir_all(files_dir).map_err(|error| error.to_string())?;
        std::fs::write(&local, bytes).map_err(|error| format!("保存迁移附件失败：{error}"))?;
        downloaded += 1;
    }
    Ok(downloaded)
}

/// 确认每个有效附件已在远端，缺少的全部上传；任何失败都必须阻止发布文档。
fn push_files(cfg: &SyncConfig, doc: &SyncDoc, files_dir: &Path) -> Result<usize, String> {
    // GitHub remains a metadata-only provider by design.
    if !supports_files(cfg) {
        return Ok(0);
    }
    let alive = alive_task_ids(doc);
    let mut done = 0;
    for item in doc.attachments.iter().filter(|a| a.deleted_at.is_none()) {
        if !alive.contains(item.task_id.as_str()) {
            continue;
        }
        let local = attachment_file_path(files_dir, &item.rel_path)
            .map_err(|e| format!("附件「{}」（{}）路径无效：{e}", item.name, item.rel_path))?;
        let key = file_key(cfg, &item.rel_path);
        if remote_file_exists(cfg, &key)
            .map_err(|e| format!("检查附件「{}」（{}）失败：{e}", item.name, item.rel_path))?
        {
            continue;
        }
        let bytes = std::fs::read(&local)
            .map_err(|e| format!("读取附件「{}」（{}）失败：{e}", item.name, item.rel_path))?;
        remote_file_write(cfg, &key, &bytes)
            .map_err(|e| format!("上传附件「{}」（{}）失败：{e}", item.name, item.rel_path))?;
        done += 1;
    }
    Ok(done)
}

/// 远端有、本地没有 → 下载
fn pull_files(cfg: &SyncConfig, doc: &SyncDoc, files_dir: &Path) -> usize {
    if !supports_files(cfg) {
        return 0;
    }
    let alive = alive_task_ids(doc);
    let mut done = 0;
    for item in doc.attachments.iter().filter(|a| a.deleted_at.is_none()) {
        if done >= MAX_FILE_OPS {
            break;
        }
        if !alive.contains(item.task_id.as_str()) {
            continue;
        }
        let Ok(local) = attachment_file_path(files_dir, &item.rel_path) else {
            continue;
        };
        if local.exists() {
            continue;
        }
        let key = file_key(cfg, &item.rel_path);
        if let Ok(Some(bytes)) = remote_file_read(cfg, &key) {
            if let Some(parent) = local.parent() {
                let _ = std::fs::create_dir_all(parent);
            }
            if std::fs::write(&local, bytes).is_ok() {
                done += 1;
            }
        }
    }
    done
}

// =============================================================================
//  GitHub Contents API
// =============================================================================

fn github_api_base(cfg: &SyncConfig) -> String {
    let raw = cfg.url.trim();
    if raw.is_empty() {
        "https://api.github.com".to_string()
    } else {
        raw.trim_end_matches('/').to_string()
    }
}

fn github_endpoint(cfg: &SyncConfig) -> String {
    format!(
        "{}/repos/{}/contents/{}",
        github_api_base(cfg),
        cfg.repo.trim_matches('/'),
        aws_encode_path(&cfg.file_name())
    )
}

fn github_repo_default_branch(cfg: &SyncConfig) -> Result<Option<String>, String> {
    let url = format!(
        "{}/repos/{}",
        github_api_base(cfg),
        cfg.repo.trim_matches('/')
    );
    let auth = format!("Bearer {}", cfg.token.trim());
    let auth = if cfg.token.trim().is_empty() {
        None
    } else {
        Some(auth.as_str())
    };
    match http_get(
        &url,
        auth,
        &[
            ("User-Agent", "peoples-todo"),
            ("Accept", "application/vnd.github+json"),
        ],
    ) {
        Ok(Some(text)) => Ok(serde_json::from_str::<serde_json::Value>(&text)
            .ok()
            .and_then(|v| {
                v.get("default_branch")
                    .and_then(|b| b.as_str())
                    .map(|b| b.to_string())
            })),
        Ok(None) => Ok(None),
        Err(e) => Err(e),
    }
}

fn github_snapshot(cfg: &SyncConfig) -> Result<RemoteSnapshot, String> {
    if cfg.repo.trim().is_empty() {
        return Err("GitHub 同步需要仓库（owner/repo）".into());
    }
    use base64::Engine;
    let url = format!(
        "{}?ref={}",
        github_endpoint(cfg),
        aws_encode(cfg.branch.trim())
    );
    // 公共仓库只读可以不带 token（匿名 60 次/小时）
    let auth = format!("Bearer {}", cfg.token.trim());
    let auth = if cfg.token.trim().is_empty() {
        None
    } else {
        Some(auth.as_str())
    };
    let body = match http_get(
        &url,
        auth,
        &[
            ("User-Agent", "peoples-todo"),
            ("Accept", "application/vnd.github+json"),
        ],
    ) {
        Ok(Some(text)) => text,
        Ok(None) => {
            // 404 有两种完全不同的原因，分开报，不然用户会以为「远端是空的」
            match github_repo_default_branch(cfg)? {
                None => {
                    return Err(format!(
                        "仓库 {} 不存在，或它是私有仓库但没填 token",
                        cfg.repo.trim()
                    ))
                }
                Some(default_branch) => {
                    // Contents 404 只代表文件或分支缺失；非默认分支也可以首次同步。
                    if default_branch != cfg.branch.trim() {
                        let branch_url = format!(
                            "{}/repos/{}/branches/{}",
                            github_api_base(cfg),
                            cfg.repo.trim_matches('/'),
                            aws_encode(cfg.branch.trim()),
                        );
                        if http_get(
                            &branch_url,
                            auth,
                            &[
                                ("User-Agent", "peoples-todo"),
                                ("Accept", "application/vnd.github+json"),
                            ],
                        )?
                        .is_none()
                        {
                            return Err(format!(
                                "分支「{}」不存在，这个仓库的默认分支是「{default_branch}」",
                                cfg.branch.trim()
                            ));
                        }
                    }
                    return Ok(RemoteSnapshot::default());
                }
            }
        }
        Err(e) => return Err(e),
    };
    let json: serde_json::Value = serde_json::from_str(&body).map_err(|e| e.to_string())?;
    let content = json
        .get("content")
        .and_then(|c| c.as_str())
        .ok_or("GitHub 返回里没有 content")?;
    let cleaned: String = content.chars().filter(|c| !c.is_whitespace()).collect();
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(cleaned)
        .map_err(|e| e.to_string())?;
    let revision = json["sha"]
        .as_str()
        .filter(|sha| !sha.is_empty())
        .ok_or("GitHub 返回里没有文件 SHA")?
        .to_string();
    Ok(RemoteSnapshot {
        body: Some(String::from_utf8(bytes).map_err(|e| e.to_string())?),
        revision: Some(revision),
    })
}

#[cfg(test)]
fn github_read(cfg: &SyncConfig) -> Result<Option<String>, String> {
    Ok(github_snapshot(cfg)?.body)
}

fn github_write(
    cfg: &SyncConfig,
    body: &str,
    revision: Option<&str>,
) -> Result<WriteOutcome, String> {
    if cfg.token.trim().is_empty() {
        return Err("GitHub 写入需要 token（公共仓库只读不需要）".into());
    }
    use base64::Engine;
    let auth = format!("Bearer {}", cfg.token.trim());
    let headers = [
        ("User-Agent", "peoples-todo"),
        ("Accept", "application/vnd.github+json"),
    ];
    let mut payload = serde_json::json!({
        "message": "sync: peoples-todo",
        "content": base64::engine::general_purpose::STANDARD.encode(body),
        "branch": cfg.branch.trim(),
    });
    if let Some(sha) = revision {
        payload["sha"] = serde_json::Value::String(sha.into());
    }
    http_put_document(
        &github_endpoint(cfg),
        Some(&auth),
        &headers,
        &payload.to_string(),
    )
}

// =============================================================================
//  S3（SigV4 手写签名，兼容 MinIO / R2 等 path-style 服务）
// =============================================================================

fn sha256_hex(data: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(data);
    hex(&hasher.finalize())
}

fn hex(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        out.push_str(&format!("{byte:02x}"));
    }
    out
}

fn hmac(key: &[u8], data: &[u8]) -> Vec<u8> {
    use hmac::{Hmac, Mac};
    let mut mac = <Hmac<Sha256> as Mac>::new_from_slice(key).expect("hmac key");
    mac.update(data);
    mac.finalize().into_bytes().to_vec()
}

fn aws_encode(input: &str) -> String {
    let mut out = String::new();
    for byte in input.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(byte as char)
            }
            _ => out.push_str(&format!("%{byte:02X}")),
        }
    }
    out
}

fn s3_endpoint(cfg: &SyncConfig) -> String {
    if !cfg.url.trim().is_empty() {
        return cfg.url.trim().trim_end_matches('/').to_string();
    }
    let region = if cfg.region.trim().is_empty() {
        "us-east-1"
    } else {
        cfg.region.trim()
    };
    format!("https://s3.{region}.amazonaws.com")
}

fn s3_url_for(cfg: &SyncConfig, name: &str) -> (String, String) {
    let endpoint = s3_endpoint(cfg);
    let host = endpoint
        .split("://")
        .nth(1)
        .unwrap_or(&endpoint)
        .split('/')
        .next()
        .unwrap_or("")
        .to_string();
    let path = format!("/{}/{}", cfg.bucket.trim(), name.trim_start_matches('/'));
    (format!("{endpoint}{}", aws_encode_path(&path)), host)
}

fn aws_encode_path(path: &str) -> String {
    path.split('/')
        .map(aws_encode)
        .collect::<Vec<_>>()
        .join("/")
}

fn s3_signed_headers_for(
    cfg: &SyncConfig,
    method: &str,
    body: &[u8],
    name: &str,
) -> Result<Vec<(String, String)>, String> {
    s3_signed_headers_with(cfg, method, body, name, &[])
}

fn s3_signed_headers_with(
    cfg: &SyncConfig,
    method: &str,
    body: &[u8],
    name: &str,
    extra: &[(&str, &str)],
) -> Result<Vec<(String, String)>, String> {
    if cfg.bucket.trim().is_empty()
        || cfg.access_key.trim().is_empty()
        || cfg.secret_key.trim().is_empty()
    {
        return Err("S3 同步需要 bucket / accessKey / secretKey".into());
    }
    let region = if cfg.region.trim().is_empty() {
        "us-east-1"
    } else {
        cfg.region.trim()
    };
    let (url, host) = s3_url_for(cfg, name);
    let parsed = url
        .split("://")
        .nth(1)
        .ok_or("S3 endpoint 需要带协议，例如 https://s3.us-east-1.amazonaws.com")?;
    let canonical_uri = format!(
        "/{}",
        parsed.split('/').skip(1).collect::<Vec<_>>().join("/")
    );

    let now = chrono::Utc::now();
    let amz_date = now.format("%Y%m%dT%H%M%SZ").to_string();
    let date_stamp = now.format("%Y%m%d").to_string();
    let payload_hash = sha256_hex(body);

    let mut values = BTreeMap::from([
        ("host".to_string(), host),
        ("x-amz-content-sha256".to_string(), payload_hash.clone()),
        ("x-amz-date".to_string(), amz_date.clone()),
    ]);
    for (key, value) in extra {
        values.insert(key.to_ascii_lowercase(), value.trim().to_string());
    }
    let canonical_headers = values
        .iter()
        .map(|(k, v)| format!("{k}:{v}\n"))
        .collect::<String>();
    let signed_headers = values.keys().cloned().collect::<Vec<_>>().join(";");
    let canonical_request = format!(
        "{method}\n{canonical_uri}\n\n{canonical_headers}\n{signed_headers}\n{payload_hash}"
    );

    let scope = format!("{date_stamp}/{region}/s3/aws4_request");
    let string_to_sign = format!(
        "AWS4-HMAC-SHA256\n{amz_date}\n{scope}\n{}",
        sha256_hex(canonical_request.as_bytes())
    );

    let k_date = hmac(
        format!("AWS4{}", cfg.secret_key.trim()).as_bytes(),
        date_stamp.as_bytes(),
    );
    let k_region = hmac(&k_date, region.as_bytes());
    let k_service = hmac(&k_region, b"s3");
    let k_signing = hmac(&k_service, b"aws4_request");
    let signature = hex(&hmac(&k_signing, string_to_sign.as_bytes()));

    let authorization = format!(
        "AWS4-HMAC-SHA256 Credential={}/{scope}, SignedHeaders={signed_headers}, Signature={signature}",
        cfg.access_key.trim()
    );

    values.remove("host");
    values.insert("Authorization".into(), authorization);
    Ok(values.into_iter().collect())
}

fn s3_request_for(
    cfg: &SyncConfig,
    method: &str,
    body: &[u8],
    name: &str,
    content_type: &str,
) -> Result<Option<Vec<u8>>, String> {
    if cfg.bucket.trim().is_empty() || cfg.access_key.trim().is_empty() {
        return Err("S3 同步需要 bucket / accessKey / secretKey".into());
    }
    let (url, _host) = s3_url_for(cfg, name);
    let headers = s3_signed_headers_for(cfg, method, body, name)?;
    let header_pairs: Vec<(&str, &str)> = headers
        .iter()
        .map(|(k, v)| (k.as_str(), v.as_str()))
        .collect();

    if method == "GET" {
        return http_get_bytes(&url, None, &header_pairs);
    }
    http_put_bytes(&url, None, &header_pairs, body, content_type).map(|_| None)
}

// =============================================================================
//  对外命令
// =============================================================================

/// Access to the application database is confined to short transactions, never network I/O.
pub(crate) trait SyncDatabase {
    fn with_conn<T>(&self, job: impl FnOnce(&Connection) -> Result<T, String>)
        -> Result<T, String>;
    fn check_config(&self) -> bool {
        false
    }
}
impl SyncDatabase for Connection {
    fn with_conn<T>(
        &self,
        job: impl FnOnce(&Connection) -> Result<T, String>,
    ) -> Result<T, String> {
        job(self)
    }
}
impl SyncDatabase for Mutex<Connection> {
    fn with_conn<T>(
        &self,
        job: impl FnOnce(&Connection) -> Result<T, String>,
    ) -> Result<T, String> {
        job(&self.lock().unwrap_or_else(|e| e.into_inner()))
    }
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

pub(crate) fn run_sync(
    db: &impl SyncDatabase,
    cfg: &SyncConfig,
    files_dir: &Path,
) -> Result<SyncReport, String> {
    if !cfg.enabled() {
        return Err("未配置同步方式".into());
    }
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

fn doc_stamp(lists: &[List], groups: &[Group], tasks: &[Task]) -> String {
    let mut stamp = String::new();
    let values = lists
        .iter()
        .map(|l| l.updated_at.as_str())
        .chain(groups.iter().map(|g| g.updated_at.as_str()))
        .chain(tasks.iter().map(|t| t.updated_at.as_str()));
    for value in values {
        if compare_timestamps(value, &stamp).is_gt() {
            stamp = value.to_string();
        }
    }
    if stamp.is_empty() {
        now_iso()
    } else {
        stamp
    }
}

/// 内容的规范指纹：忽略 updated_at / device_id，只比真实数据
fn payload_key(doc: &SyncDoc) -> String {
    let mut lists = doc.lists.clone();
    lists.sort_by(|a, b| a.id.cmp(&b.id));
    let mut groups = doc.groups.clone();
    groups.sort_by(|a, b| a.id.cmp(&b.id));
    let mut tasks = doc.tasks.clone();
    tasks.sort_by(|a, b| a.id.cmp(&b.id));
    let mut steps = doc.steps.clone();
    steps.sort_by(|a, b| a.id.cmp(&b.id));
    let mut attachments = doc.attachments.clone();
    attachments.sort_by(|a, b| a.id.cmp(&b.id));
    serde_json::json!({
        "lists": lists,
        "groups": groups,
        "tasks": tasks,
        "steps": steps,
        "attachments": attachments,
        "settings": doc.settings,
        "settingsUpdatedAt": doc.settings_updated_at,
        "groupTombstones": doc.group_tombstones,
    })
    .to_string()
}

fn count_changes(base: &SyncDoc, other: &SyncDoc) -> usize {
    let mut count = 0;
    let base_tasks: HashMap<&str, &Task> = base.tasks.iter().map(|t| (t.id.as_str(), t)).collect();
    for task in &other.tasks {
        match base_tasks.get(task.id.as_str()) {
            Some(old) if old.updated_at == task.updated_at => {}
            _ => count += 1,
        }
    }
    let base_lists: HashMap<&str, &List> = base.lists.iter().map(|l| (l.id.as_str(), l)).collect();
    for list in &other.lists {
        match base_lists.get(list.id.as_str()) {
            Some(old) if old.updated_at == list.updated_at => {}
            _ => count += 1,
        }
    }
    count
}

fn sync_application(app: &tauri::AppHandle) -> Result<SyncReport, String> {
    let gate = app.state::<SyncLock>();
    let _run = gate
        .0
        .try_lock()
        .map_err(|_| "同步正在进行，请稍后重试".to_string())?;
    let db = app.state::<Db>();
    let files = app.state::<crate::db::FilesDir>();
    let (cfg, generation) =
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
pub async fn sync_now_db(app: tauri::AppHandle) -> Result<SyncReport, String> {
    tauri::async_runtime::spawn_blocking(move || sync_application(&app))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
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
