//! 同步配置、设备设置时钟与本地文档持久化。
//! 事务边界由协调入口决定，SQL 和合并策略互相独立。

use super::now_iso;
use super::protocol::{settings_stamp, validate_doc, FORMAT};
use super::{SyncConfig, SyncDoc};
use crate::db::{compare_timestamps, new_id};
use crate::models::{Attachment, Group, List, Step, Task};
use crate::repository::{upsert_group, upsert_list, upsert_task};
use rusqlite::{params, Connection};
#[cfg(test)]
use rusqlite::{Transaction, TransactionBehavior};
use std::collections::BTreeMap;

/// 按键读取本地设置；读取失败或键不存在均返回 None。
pub(super) fn get_setting(conn: &Connection, key: &str) -> Option<String> {
    conn.query_row(
        "SELECT value FROM settings WHERE key = ?1",
        params![key],
        |r| r.get(0),
    )
    .ok()
}

/// 插入或覆盖本地设置值。
pub(super) fn put_setting(conn: &Connection, key: &str, value: &str) -> rusqlite::Result<()> {
    conn.execute(
        "INSERT INTO settings (key, value) VALUES (?1, ?2)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        params![key, value],
    )?;
    Ok(())
}

/// 反序列化当前同步配置；缺失或格式错误时回退默认配置。
pub fn load_config(conn: &Connection) -> SyncConfig {
    match get_setting(conn, "sync.config") {
        Some(raw) => serde_json::from_str(&raw).unwrap_or_default(),
        None => SyncConfig::default(),
    }
}

/// 返回持久设备 ID；不存在时生成并尝试保存新 ID。
pub(super) fn device_id(conn: &Connection) -> String {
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

/// 读取完整本地同步文档并剔除设备本地设置；合并设置、分组墓碑和记录时间戳形成文档时钟。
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

/// 判断设置是否属于不跨设备同步的同步配置或更新状态。
fn is_local_setting(key: &str) -> bool {
    key.starts_with("sync.") || key.starts_with("updates.")
}

/// Only shared user preference changes advance this clock; applying remote settings preserves it.
/// 仅共享设置发生变化时推进设置时钟；同步配置变化会更新 generation，全部写入在一个短事务中完成。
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

/// 把合并结果整体写回本地库（事务内），步骤按任务重建。
#[cfg(test)]
/// 在立即事务内验证并整体应用同步文档；任何应用错误都会使该事务无法提交。
pub(super) fn apply(conn: &Connection, doc: &SyncDoc) -> Result<(), String> {
    let err = |e: rusqlite::Error| e.to_string();
    validate_doc(doc)?;
    let tx = Transaction::new_unchecked(conn, TransactionBehavior::Immediate).map_err(err)?;
    apply_in_transaction(&tx, doc)?;
    tx.commit().map_err(err)
}

/// 在调用方事务中验证并写入合并文档，依次处理分组、清单墓碑、任务、步骤、附件和共享设置；本地设置不会被远端覆盖。
pub(super) fn apply_in_transaction(conn: &Connection, doc: &SyncDoc) -> Result<(), String> {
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

/// 从清单、分组和任务更新时间中取最大值；没有记录时生成当前 UTC 时间。
pub(super) fn doc_stamp(lists: &[List], groups: &[Group], tasks: &[Task]) -> String {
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
