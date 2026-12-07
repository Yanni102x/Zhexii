use crate::db::new_id;
use crate::models::Snapshot;
use crate::repository::{
    row_to_group, row_to_list, row_to_step, row_to_task, upsert_task, GROUP_COLS, LIST_COLS,
    STEP_COLS, TASK_COLS,
};
use rusqlite::{params, Connection};
use std::collections::BTreeMap;

/// 将查询或序列化错误转换为备份接口的错误字符串。
fn err<E: std::fmt::Display>(e: E) -> String {
    e.to_string()
}

/// 从给定连接依次读取活动清单、分组、未删除任务及其步骤和设置并序列化为备份，不包含附件。
/// 调用方负责一致性事务；读取清单后的钩子供测试插入并发提交。
fn export_snapshot_from(c: &Connection, after_lists: impl FnOnce()) -> Result<String, String> {
    let lists = {
        let mut s = c
            .prepare(&format!(
                "SELECT {LIST_COLS} FROM lists WHERE deleted_at IS NULL"
            ))
            .map_err(err)?;
        let rows = s
            .query_map([], row_to_list)
            .map_err(err)?
            .collect::<rusqlite::Result<Vec<_>>>()
            .map_err(err)?;
        rows
    };
    after_lists();
    let snap = Snapshot {
        format: "peoples-todo/snapshot".into(),
        version: crate::db::schema_version(c).map_err(err)?,
        exported_at: c
            .query_row("SELECT strftime('%Y-%m-%dT%H:%M:%SZ','now')", [], |r| {
                r.get(0)
            })
            .map_err(err)?,
        lists,
        groups: {
            let mut s = c
                .prepare(&format!("SELECT {GROUP_COLS} FROM list_groups"))
                .map_err(err)?;
            let v = s
                .query_map([], row_to_group)
                .map_err(err)?
                .collect::<rusqlite::Result<Vec<_>>>()
                .map_err(err)?;
            v
        },
        tasks: {
            let mut s = c
                .prepare(&format!(
                    "SELECT {TASK_COLS} FROM tasks WHERE deleted_at IS NULL"
                ))
                .map_err(err)?;
            let v = s
                .query_map([], row_to_task)
                .map_err(err)?
                .collect::<rusqlite::Result<Vec<_>>>()
                .map_err(err)?;
            v
        },
        steps: {
            let mut s = c
                .prepare(&format!(
                    "SELECT {STEP_COLS} FROM steps s WHERE EXISTS
                     (SELECT 1 FROM tasks t WHERE t.id = s.task_id AND t.deleted_at IS NULL)"
                ))
                .map_err(err)?;
            let v = s
                .query_map([], row_to_step)
                .map_err(err)?
                .collect::<rusqlite::Result<Vec<_>>>()
                .map_err(err)?;
            v
        },
        settings: {
            let mut s = c.prepare("SELECT key, value FROM settings").map_err(err)?;
            let v = s
                .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
                .map_err(err)?
                .collect::<rusqlite::Result<BTreeMap<String, String>>>()
                .map_err(err)?;
            v
        },
    };
    serde_json::to_string_pretty(&snap).map_err(err)
}

/// 校验备份格式、兼容版本与活动默认清单后，在事务中整体替换现有数据（含回收站）。
/// 写入失败时回滚原数据；成功恢复时更换同步世代，阻止旧请求写入恢复后的数据集。
pub(crate) fn import_snapshot(c: &mut Connection, payload: &str) -> Result<(), String> {
    let snap: Snapshot = serde_json::from_str(payload).map_err(err)?;
    if snap.format != "peoples-todo/snapshot" {
        return Err("不是褶隙的备份文件".into());
    }
    if !(1..=crate::db::schema_version(c).map_err(err)?).contains(&snap.version) {
        return Err("不支持此备份版本，请使用兼容版本的应用导入".into());
    }
    if !snap
        .lists
        .iter()
        .any(|l| l.deleted_at.is_none() && l.is_default)
    {
        return Err("备份必须包含未删除的默认清单".into());
    }
    let tx = c.transaction().map_err(err)?;
    tx.execute_batch(
        "DELETE FROM steps; DELETE FROM tasks; DELETE FROM lists; DELETE FROM list_groups;
         DELETE FROM settings;",
    )
    .map_err(err)?;

    for g in &snap.groups {
        tx.execute(
            "INSERT INTO list_groups (id, name, sort_order, collapsed, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![
                g.id,
                g.name,
                g.sort_order,
                g.collapsed,
                g.created_at,
                g.updated_at
            ],
        )
        .map_err(err)?;
    }
    for l in &snap.lists {
        tx.execute(
            "INSERT INTO lists (id, name, emoji, color, group_id, is_default, sort_order,
                                created_at, updated_at, deleted_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            params![
                l.id,
                l.name,
                l.emoji,
                l.color,
                l.group_id,
                l.is_default,
                l.sort_order,
                l.created_at,
                l.updated_at,
                l.deleted_at
            ],
        )
        .map_err(err)?;
    }
    for t in &snap.tasks {
        upsert_task(&tx, t).map_err(err)?;
    }
    for s in &snap.steps {
        tx.execute(
            "INSERT INTO steps (id, task_id, title, completed_at, sort_order, created_at)
             VALUES (?, ?, ?, ?, ?, ?)",
            params![
                s.id,
                s.task_id,
                s.title,
                s.completed_at,
                s.sort_order,
                s.created_at
            ],
        )
        .map_err(err)?;
    }
    for (k, v) in &snap.settings {
        tx.execute(
            "INSERT INTO settings (key, value) VALUES (?1, ?2)",
            params![k, v],
        )
        .map_err(err)?;
    }
    // A delayed download from before the restore must never enter the replacement dataset.
    tx.execute(
        "INSERT INTO settings (key, value) VALUES ('sync.generation', ?1)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        [new_id()],
    )
    .map_err(err)?;
    tx.commit().map_err(err)
}

/// 在只读事务中导出一致的 JSON 备份，避免各表混入并发提交前后的不同版本。
pub(crate) fn export_snapshot(c: &Connection) -> Result<String, String> {
    let tx = c.unchecked_transaction().map_err(err)?;
    export_snapshot_from(&tx, || {})
}

/// 在一致读取事务内导出备份，并在清单读取后执行测试钩子以模拟其他连接的并发写入。
#[cfg(test)]
fn export_snapshot_with_hook(c: &Connection, after_lists: impl FnOnce()) -> Result<String, String> {
    let tx = c.unchecked_transaction().map_err(err)?;
    export_snapshot_from(&tx, after_lists)
}

#[cfg(test)]
#[path = "snapshot_tests.rs"]
mod tests;
