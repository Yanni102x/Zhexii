use crate::db::{new_id, DbPath, FilesDir};
use crate::models::{Attachment, Bootstrap, Group, List, Snapshot, Step, Task};
use crate::Db;
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use std::collections::BTreeMap;
use std::path::PathBuf;
use tauri::State;

/// 取到全局连接；中毒的锁（某次 panic）直接恢复，避免整个应用卡死。
fn conn<'a>(db: &'a State<'_, Db>) -> std::sync::MutexGuard<'a, Connection> {
    db.0.lock().unwrap_or_else(|e| e.into_inner())
}

fn err<E: std::fmt::Display>(e: E) -> String {
    e.to_string()
}

pub(crate) const TASK_COLS: &str = "id, list_id, title, note, is_important, due_date, reminder_at, repeat_rule,
     my_day_date, my_day_order, completed_at, series_id, sort_order, flag_source, created_at, updated_at, deleted_at";

pub(crate) const LIST_COLS: &str = "id, name, emoji, color, group_id, is_default, sort_order,
     created_at, updated_at, deleted_at";

pub(crate) const GROUP_COLS: &str = "id, name, sort_order, collapsed, created_at, updated_at";

pub(crate) const STEP_COLS: &str = "id, task_id, title, completed_at, sort_order, created_at";

pub(crate) fn row_to_task(row: &rusqlite::Row<'_>) -> rusqlite::Result<Task> {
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
}

pub(crate) fn row_to_list(row: &rusqlite::Row<'_>) -> rusqlite::Result<List> {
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
}

pub(crate) fn row_to_group(row: &rusqlite::Row<'_>) -> rusqlite::Result<Group> {
    Ok(Group {
        id: row.get(0)?,
        name: row.get(1)?,
        sort_order: row.get(2)?,
        collapsed: row.get(3)?,
        created_at: row.get(4)?,
        updated_at: row.get(5)?,
    })
}

pub(crate) fn row_to_step(row: &rusqlite::Row<'_>) -> rusqlite::Result<Step> {
    Ok(Step {
        id: row.get(0)?,
        task_id: row.get(1)?,
        title: row.get(2)?,
        completed_at: row.get(3)?,
        sort_order: row.get(4)?,
        created_at: row.get(5)?,
    })
}

const ATTACHMENT_COLS: &str = "id, task_id, name, size, rel_path, created_at, deleted_at";

fn row_to_attachment(row: &rusqlite::Row<'_>) -> rusqlite::Result<Attachment> {
    Ok(Attachment {
        id: row.get(0)?,
        task_id: row.get(1)?,
        name: row.get(2)?,
        size: row.get(3)?,
        rel_path: row.get(4)?,
        created_at: row.get(5)?,
        deleted_at: row.get(6)?,
    })
}

pub(crate) fn upsert_task(tx: &Connection, t: &Task) -> rusqlite::Result<()> {
    tx.execute(
        "INSERT INTO tasks (id, list_id, title, note, is_important, due_date, reminder_at,
                            repeat_rule, my_day_date, my_day_order, completed_at, series_id, sort_order,
                            flag_source, created_at, updated_at, deleted_at)
         VALUES (:id, :list_id, :title, :note, :is_important, :due_date, :reminder_at,
                 :repeat_rule, :my_day_date, :my_day_order, :completed_at, :series_id, :sort_order,
                 :flag_source, :created_at, :updated_at, :deleted_at)
         ON CONFLICT(id) DO UPDATE SET
             list_id      = excluded.list_id,
             title        = excluded.title,
             note         = excluded.note,
             is_important = excluded.is_important,
             due_date     = excluded.due_date,
             reminder_at  = excluded.reminder_at,
             repeat_rule  = excluded.repeat_rule,
             my_day_date  = excluded.my_day_date,
             my_day_order = excluded.my_day_order,
             completed_at = excluded.completed_at,
             series_id    = excluded.series_id,
             sort_order   = excluded.sort_order,
             flag_source  = excluded.flag_source,
             updated_at   = excluded.updated_at,
             deleted_at   = excluded.deleted_at,
             -- 提醒时间一旦变化，就重新武装提醒（清空已触发标记）
             reminder_fired_at = CASE
                 WHEN tasks.reminder_at IS NOT excluded.reminder_at THEN NULL
                 ELSE tasks.reminder_fired_at
             END",
        rusqlite::named_params! {
            ":id": t.id,
            ":list_id": t.list_id,
            ":title": t.title,
            ":note": t.note,
            ":is_important": t.is_important,
            ":due_date": t.due_date,
            ":reminder_at": t.reminder_at,
            ":repeat_rule": t.repeat_rule,
            ":my_day_date": t.my_day_date,
            ":my_day_order": t.my_day_order,
            ":completed_at": t.completed_at,
            ":series_id": t.series_id,
            ":sort_order": t.sort_order,
            ":flag_source": t.flag_source,
            ":created_at": t.created_at,
            ":updated_at": t.updated_at,
            ":deleted_at": t.deleted_at,
        },
    )?;
    Ok(())
}

// =============================================================================
//  读取
// =============================================================================

#[tauri::command]
pub fn bootstrap(db: State<'_, Db>, path: State<'_, DbPath>) -> Result<Bootstrap, String> {
    let mut guard = conn(&db);
    // Agent 可能使用另一个连接提交。所有表来自同一读取快照；离开函数时结束只读事务。
    let c = guard.transaction().map_err(err)?;

    let mut stmt = c
        .prepare(&format!(
            "SELECT {LIST_COLS} FROM lists WHERE deleted_at IS NULL ORDER BY sort_order ASC"
        ))
        .map_err(err)?;
    let lists = stmt
        .query_map([], row_to_list)
        .map_err(err)?
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(err)?;

    let mut stmt = c
        .prepare(&format!(
            "SELECT {GROUP_COLS} FROM list_groups ORDER BY sort_order ASC"
        ))
        .map_err(err)?;
    let groups = stmt
        .query_map([], row_to_group)
        .map_err(err)?
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(err)?;

    // 已完成任务只回传最近 45 天，避免长期使用后内存膨胀。
    let mut stmt = c
        .prepare(&format!(
            // 已完成任务也全量返回：To Do 不丢历史，砍窗口会让人以为数据没了
            "SELECT {TASK_COLS} FROM tasks
             WHERE deleted_at IS NULL
             ORDER BY sort_order ASC"
        ))
        .map_err(err)?;
    let tasks = stmt
        .query_map([], row_to_task)
        .map_err(err)?
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(err)?;

    let mut stmt = c
        .prepare(&format!(
            "SELECT {STEP_COLS} FROM steps s
             WHERE EXISTS (SELECT 1 FROM tasks t WHERE t.id = s.task_id AND t.deleted_at IS NULL)
             ORDER BY s.sort_order ASC"
        ))
        .map_err(err)?;
    let steps = stmt
        .query_map([], row_to_step)
        .map_err(err)?
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(err)?;

    let mut stmt = c
        .prepare(&format!(
            "SELECT {ATTACHMENT_COLS} FROM attachments a
             WHERE a.deleted_at IS NULL
               AND EXISTS (SELECT 1 FROM tasks t WHERE t.id = a.task_id AND t.deleted_at IS NULL)
             ORDER BY a.created_at ASC"
        ))
        .map_err(err)?;
    let attachments = stmt
        .query_map([], row_to_attachment)
        .map_err(err)?
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(err)?;

    let mut stmt = c.prepare("SELECT key, value FROM settings").map_err(err)?;
    let settings = stmt
        .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
        .map_err(err)?
        .collect::<rusqlite::Result<BTreeMap<String, String>>>()
        .map_err(err)?;

    Ok(Bootstrap {
        schema_version: crate::db::schema_version(&c).map_err(err)?,
        db_path: path.0.to_string_lossy().to_string(),
        lists,
        groups,
        tasks,
        steps,
        attachments,
        settings,
    })
}

// =============================================================================
//  任务
// =============================================================================

/// 本地编辑只覆盖相对旧界面发生变化的字段，避免同步后的新内容被整条旧记录覆盖。
pub(crate) fn put_task_edit(
    c: &Connection,
    task: &Task,
    previous: Option<&Task>,
) -> rusqlite::Result<()> {
    let Some(previous) = previous else {
        return upsert_task(c, task);
    };
    let mut current = c.query_row(
        &format!("SELECT {TASK_COLS} FROM tasks WHERE id = ?1 AND deleted_at IS NULL"),
        params![task.id],
        row_to_task,
    )?;
    if previous.id != task.id {
        return Err(rusqlite::Error::InvalidParameterName(
            "任务 ID 不一致".into(),
        ));
    }
    macro_rules! changed {
        ($($field:ident),+ $(,)?) => { $(
            if task.$field != previous.$field {
                current.$field = task.$field.clone();
            }
        )+ };
    }
    changed!(
        list_id,
        title,
        note,
        is_important,
        due_date,
        reminder_at,
        repeat_rule,
        my_day_date,
        my_day_order,
        completed_at,
        series_id,
        sort_order,
        flag_source
    );
    current.updated_at =
        crate::db::next_timestamp([current.updated_at.as_str(), task.updated_at.as_str()]);
    upsert_task(c, &current)
}

#[tauri::command]
pub fn task_put(db: State<'_, Db>, task: Task, previous: Option<Task>) -> Result<(), String> {
    let mut c = conn(&db);
    let tx = c.transaction().map_err(err)?;
    put_task_edit(&tx, &task, previous.as_ref()).map_err(err)?;
    tx.commit().map_err(err)
}

#[tauri::command]
pub fn tasks_put(
    db: State<'_, Db>,
    tasks: Vec<Task>,
    previous: Option<Vec<Task>>,
) -> Result<(), String> {
    let mut c = conn(&db);
    let tx = c.transaction().map_err(err)?;
    let previous = previous.unwrap_or_default();
    for t in &tasks {
        put_task_edit(&tx, t, previous.iter().find(|old| old.id == t.id)).map_err(err)?;
    }
    tx.commit().map_err(err)
}

/// 软删除，30 天内可用于撤销。
#[tauri::command]
pub fn task_delete(db: State<'_, Db>, id: String) -> Result<(), String> {
    set_task_deleted(&conn(&db), &id, true).map_err(err)
}

#[tauri::command]
pub fn task_restore(db: State<'_, Db>, id: String) -> Result<(), String> {
    set_task_deleted(&conn(&db), &id, false).map_err(err)
}

pub(crate) fn set_task_deleted(c: &Connection, id: &str, deleted: bool) -> rusqlite::Result<()> {
    let mut stmt = c.prepare("SELECT updated_at FROM tasks WHERE id = ?1")?;
    let stamps = stmt
        .query_map(params![id], |r| r.get::<_, String>(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let at = crate::db::next_timestamp(stamps.iter().map(String::as_str));
    c.execute(
        "UPDATE tasks SET deleted_at = ?2, updated_at = ?3
         WHERE id = ?1 AND ((?2 IS NOT NULL AND deleted_at IS NULL)
                         OR (?2 IS NULL AND deleted_at IS NOT NULL))",
        params![id, if deleted { Some(&at) } else { None }, at],
    )?;
    Ok(())
}

// =============================================================================
//  清单 / 分组
// =============================================================================

pub(crate) fn upsert_list(c: &Connection, list: &List) -> rusqlite::Result<()> {
    c.execute(
        "INSERT INTO lists (id, name, emoji, color, group_id, is_default, sort_order,
                            created_at, updated_at, deleted_at)
         VALUES (:id, :name, :emoji, :color, :group_id, :is_default, :sort_order,
                 :created_at, :updated_at, :deleted_at)
         ON CONFLICT(id) DO UPDATE SET
             name       = excluded.name,
             emoji      = excluded.emoji,
             color      = excluded.color,
             group_id   = excluded.group_id,
             is_default = excluded.is_default,
             sort_order = excluded.sort_order,
             updated_at = excluded.updated_at,
             deleted_at = excluded.deleted_at",
        rusqlite::named_params! {
            ":id": list.id,
            ":name": list.name,
            ":emoji": list.emoji,
            ":color": list.color,
            ":group_id": list.group_id,
            ":is_default": list.is_default,
            ":sort_order": list.sort_order,
            ":created_at": list.created_at,
            ":updated_at": list.updated_at,
            ":deleted_at": list.deleted_at,
        },
    )?;
    Ok(())
}

pub(crate) fn put_list_edit(
    c: &Connection,
    list: &List,
    previous: Option<&List>,
) -> Result<(), String> {
    let current = c
        .query_row(
            &format!("SELECT {LIST_COLS} FROM lists WHERE id = ?1"),
            [&list.id],
            row_to_list,
        )
        .optional()
        .map_err(err)?;
    if current.as_ref().is_some_and(|row| row.deleted_at.is_some())
        || previous.is_some_and(|old| old.id != list.id || current.is_none())
    {
        return Err("任务清单已被删除，请刷新后重试".into());
    }
    let next = match (current, previous) {
        (Some(mut current), Some(old)) => {
            macro_rules! changed { ($($field:ident),+) => { $(
                if list.$field != old.$field { current.$field = list.$field.clone(); }
            )+ }; }
            changed!(name, emoji, color, group_id, sort_order);
            current.updated_at =
                crate::db::next_timestamp([current.updated_at.as_str(), list.updated_at.as_str()]);
            current
        }
        (Some(_), None) => return Err("清单已存在，请刷新后重试".into()),
        _ => list.clone(),
    };
    upsert_list(c, &next).map_err(err)
}

#[tauri::command]
pub fn list_put(db: State<'_, Db>, list: List, previous: Option<List>) -> Result<(), String> {
    let mut guard = conn(&db);
    let tx = guard
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(err)?;
    put_list_edit(&tx, &list, previous.as_ref())?;
    tx.commit().map_err(err)
}

#[tauri::command]
pub fn task_set_completed(
    db: State<'_, Db>,
    id: String,
    completed: bool,
    today: String,
) -> Result<crate::completion::CompletionResult, String> {
    let mut guard = conn(&db);
    let tx = guard
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(err)?;
    let result = crate::completion::set_completed(&tx, &id, completed, &today)?;
    tx.commit().map_err(err)?;
    Ok(result)
}

#[tauri::command]
pub fn list_delete(db: State<'_, Db>, id: String) -> Result<(), String> {
    delete_list(&mut conn(&db), &id).map_err(err)
}

pub(crate) fn delete_list(c: &mut Connection, id: &str) -> rusqlite::Result<()> {
    let tx = c.transaction()?;
    delete_list_in(&tx, id)?;
    tx.commit()
}

pub(crate) fn delete_list_in(tx: &Connection, id: &str) -> rusqlite::Result<()> {
    let stamps = {
        let mut stmt = tx.prepare(
            "SELECT updated_at FROM lists WHERE id = ?1
             UNION ALL SELECT updated_at FROM tasks WHERE list_id = ?1",
        )?;
        let rows = stmt
            .query_map(params![id], |r| r.get::<_, String>(0))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        rows
    };
    let at = crate::db::next_timestamp(stamps.iter().map(String::as_str));
    tx.execute(
        "UPDATE lists SET deleted_at = ?2, updated_at = ?2
         WHERE id = ?1 AND deleted_at IS NULL",
        params![id, at],
    )?;
    tx.execute(
        "UPDATE tasks SET deleted_at = ?2, updated_at = ?2
         WHERE list_id = ?1 AND deleted_at IS NULL",
        params![id, at],
    )?;
    Ok(())
}

#[tauri::command]
pub fn list_restore(db: State<'_, Db>, id: String) -> Result<(), String> {
    restore_list(&mut conn(&db), &id).map_err(err)
}

pub(crate) fn restore_list(c: &mut Connection, id: &str) -> rusqlite::Result<()> {
    let tx = c.transaction()?;
    restore_list_in(&tx, id)?;
    tx.commit()
}

pub(crate) fn restore_list_in(tx: &Connection, id: &str) -> rusqlite::Result<()> {
    let deleted_at: Option<String> = tx.query_row(
        "SELECT deleted_at FROM lists WHERE id = ?1",
        params![id],
        |row| row.get(0),
    )?;
    if let Some(deleted_at) = deleted_at {
        let stamps = {
            let mut stmt = tx.prepare(
                "SELECT updated_at FROM lists WHERE id = ?1
                 UNION ALL SELECT updated_at FROM tasks WHERE list_id = ?1",
            )?;
            let rows = stmt
                .query_map(params![id], |row| row.get::<_, String>(0))?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            rows
        };
        let at = crate::db::next_timestamp(stamps.iter().map(String::as_str));
        tx.execute(
            "UPDATE lists SET deleted_at = NULL, updated_at = ?2 WHERE id = ?1",
            params![id, at],
        )?;
        // 只恢复此次清单删除带走的任务，保留此前单独删除的任务和其墓碑。
        tx.execute(
            "UPDATE tasks SET deleted_at = NULL, updated_at = ?3
             WHERE list_id = ?1 AND deleted_at = ?2",
            params![id, deleted_at, at],
        )?;
    }
    Ok(())
}

pub(crate) fn upsert_group(c: &Connection, group: &Group) -> rusqlite::Result<()> {
    c.execute(
        "INSERT INTO list_groups (id, name, sort_order, collapsed, created_at, updated_at)
         VALUES (:id, :name, :sort_order, :collapsed, :created_at, :updated_at)
         ON CONFLICT(id) DO UPDATE SET
             name       = excluded.name,
             sort_order = excluded.sort_order,
             collapsed  = excluded.collapsed,
             updated_at = excluded.updated_at",
        rusqlite::named_params! {
            ":id": group.id,
            ":name": group.name,
            ":sort_order": group.sort_order,
            ":collapsed": group.collapsed,
            ":created_at": group.created_at,
            ":updated_at": group.updated_at,
        },
    )?;
    Ok(())
}

#[tauri::command]
pub fn group_put(db: State<'_, Db>, group: Group) -> Result<(), String> {
    upsert_group(&conn(&db), &group).map_err(err)
}

#[tauri::command]
pub fn group_delete(db: State<'_, Db>, id: String) -> Result<(), String> {
    delete_group(&mut conn(&db), &id)
}

fn delete_group(c: &mut Connection, id: &str) -> Result<(), String> {
    let local = crate::sync::read_local(c, "")?;
    let at = crate::db::next_timestamp([local.updated_at.as_str()]);
    let tx = c.transaction().map_err(err)?;
    tx.execute(
        "UPDATE lists SET group_id = NULL, updated_at = ?2 WHERE group_id = ?1",
        params![id, at],
    )
    .map_err(err)?;
    tx.execute("DELETE FROM list_groups WHERE id = ?1", params![id])
        .map_err(err)?;
    tx.execute("INSERT INTO settings (key, value) VALUES (?1, ?2) ON CONFLICT(key) DO UPDATE SET value = excluded.value", params![format!("sync.groupDeleted.{id}"), at]).map_err(err)?;
    tx.commit().map_err(err)
}

// =============================================================================
//  步骤
// =============================================================================

/// 步骤整体替换：它们永远在单个任务的上下文里编辑，整表覆盖最简单也最不容易错。
#[tauri::command]
pub fn steps_replace(db: State<'_, Db>, task_id: String, steps: Vec<Step>) -> Result<(), String> {
    replace_steps(&mut conn(&db), &task_id, &steps)
}

fn replace_steps(c: &mut Connection, task_id: &str, steps: &[Step]) -> Result<(), String> {
    let tx = c.transaction().map_err(err)?;
    let previous: String = tx
        .query_row(
            "SELECT updated_at FROM tasks WHERE id = ?1",
            params![task_id],
            |r| r.get(0),
        )
        .map_err(err)?;
    let at = crate::db::next_timestamp([previous.as_str()]);
    tx.execute("DELETE FROM steps WHERE task_id = ?1", params![task_id])
        .map_err(err)?;
    {
        let mut stmt = tx
            .prepare(
                "INSERT INTO steps (id, task_id, title, completed_at, sort_order, created_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            )
            .map_err(err)?;
        for s in steps {
            stmt.execute(params![
                s.id,
                task_id,
                s.title,
                s.completed_at,
                s.sort_order,
                s.created_at
            ])
            .map_err(err)?;
        }
    }
    tx.execute(
        "UPDATE tasks SET updated_at = ?2 WHERE id = ?1",
        params![task_id, at],
    )
    .map_err(err)?;
    tx.commit().map_err(err)
}

// =============================================================================
//  设置 / 备份 / 杂项
// =============================================================================

#[tauri::command]
pub fn settings_put(db: State<'_, Db>, key: String, value: String) -> Result<(), String> {
    crate::sync::save_setting(&conn(&db), &key, &value)
}

#[tauri::command]
pub fn snapshot_export(db: State<'_, Db>, path: State<'_, DbPath>) -> Result<String, String> {
    let _ = path;
    export_snapshot(&conn(&db))
}

fn export_snapshot(c: &Connection) -> Result<String, String> {
    let snap = Snapshot {
        format: "peoples-todo/snapshot".into(),
        version: crate::db::schema_version(c).map_err(err)?,
        exported_at: c
            .query_row("SELECT strftime('%Y-%m-%dT%H:%M:%SZ','now')", [], |r| {
                r.get(0)
            })
            .map_err(err)?,
        lists: {
            let mut s = c
                .prepare(&format!(
                    "SELECT {LIST_COLS} FROM lists WHERE deleted_at IS NULL"
                ))
                .map_err(err)?;
            let v = s
                .query_map([], row_to_list)
                .map_err(err)?
                .collect::<rusqlite::Result<Vec<_>>>()
                .map_err(err)?;
            v
        },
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

/// 导入备份：整体替换现有数据（含回收站）。
#[tauri::command]
pub fn snapshot_import(db: State<'_, Db>, payload: String) -> Result<(), String> {
    import_snapshot(&mut conn(&db), &payload)
}

fn import_snapshot(c: &mut Connection, payload: &str) -> Result<(), String> {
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

#[tauri::command]
pub fn open_data_dir(path: State<'_, DbPath>) -> Result<(), String> {
    let dir = path
        .0
        .parent()
        .map(|p| p.to_path_buf())
        .unwrap_or_else(|| path.0.clone());
    #[cfg(target_os = "windows")]
    {
        std::process::Command::new("explorer")
            .arg(dir)
            .spawn()
            .map_err(err)?;
    }
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .arg(dir)
            .spawn()
            .map_err(err)?;
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        std::process::Command::new("xdg-open")
            .arg(dir)
            .spawn()
            .map_err(err)?;
    }
    Ok(())
}

#[tauri::command]
pub fn new_uuid() -> String {
    new_id()
}

// =============================================================================
//  附件
// =============================================================================

/// 单个附件上限（对齐 To Do 免费版的 25 MB）
const MAX_ATTACHMENT_BYTES: u64 = 25 * 1024 * 1024;

fn attachment_path(conn: &Connection, files: &FilesDir, id: &str) -> Result<PathBuf, String> {
    let rel: String = conn
        .query_row(
            "SELECT rel_path FROM attachments WHERE id = ?1",
            params![id],
            |r| r.get(0),
        )
        .map_err(|_| "附件不存在".to_string())?;
    let path = crate::db::attachment_file_path(&files.0, &rel)?;
    if !path.exists() {
        return Err("附件文件已丢失".into());
    }
    Ok(path)
}

#[tauri::command]
pub fn attachment_add(
    db: State<'_, Db>,
    files: State<'_, FilesDir>,
    task_id: String,
    src: String,
) -> Result<Attachment, String> {
    let src_path = PathBuf::from(&src);
    let meta = std::fs::metadata(&src_path).map_err(|e| format!("读不到源文件：{e}"))?;
    if !meta.is_file() {
        return Err("只能添加文件，不能添加文件夹".into());
    }
    if meta.len() > MAX_ATTACHMENT_BYTES {
        return Err("文件超过 25 MB，暂不支持".into());
    }

    let name = src_path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("附件")
        .to_string();
    let ext = src_path
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| format!(".{e}"))
        .unwrap_or_default();

    let id = new_id();
    let rel_path = format!("{id}{ext}");
    std::fs::create_dir_all(&files.0).map_err(err)?;
    std::fs::copy(&src_path, files.0.join(&rel_path)).map_err(|e| format!("复制失败：{e}"))?;

    let c = conn(&db);
    c.execute(
        "INSERT INTO attachments (id, task_id, name, size, rel_path, created_at, deleted_at)
         VALUES (?1, ?2, ?3, ?4, ?5, strftime('%Y-%m-%dT%H:%M:%SZ','now'), NULL)",
        params![&id, &task_id, &name, meta.len() as i64, &rel_path],
    )
    .map_err(err)?;

    c.query_row(
        &format!("SELECT {ATTACHMENT_COLS} FROM attachments WHERE id = ?1"),
        params![&id],
        row_to_attachment,
    )
    .map_err(err)
}

#[tauri::command]
pub fn attachment_delete(
    db: State<'_, Db>,
    files: State<'_, FilesDir>,
    id: String,
) -> Result<(), String> {
    delete_attachment(&conn(&db), &files, &id)
}

fn delete_attachment(c: &Connection, files: &FilesDir, id: &str) -> Result<(), String> {
    use rusqlite::OptionalExtension;
    let item: Option<(String, String)> = c
        .query_row(
            "SELECT rel_path, created_at FROM attachments WHERE id = ?1 AND deleted_at IS NULL",
            params![id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()
        .map_err(err)?;
    let Some((rel, created_at)) = item else {
        return Ok(());
    };
    let path = crate::db::attachment_file_path(&files.0, &rel)?;
    let at = crate::db::next_timestamp([created_at.as_str()]);
    // 墓碑必须严格晚于创建时间，同一秒内移除也不能被另一端复活。
    c.execute(
        "UPDATE attachments SET deleted_at = ?2 WHERE id = ?1 AND deleted_at IS NULL",
        params![id, at],
    )
    .map_err(err)?;
    let _ = std::fs::remove_file(path);
    Ok(())
}

#[tauri::command]
pub fn attachment_open(
    db: State<'_, Db>,
    files: State<'_, FilesDir>,
    id: String,
) -> Result<(), String> {
    let path = attachment_path(&conn(&db), &files, &id)?;
    #[cfg(target_os = "windows")]
    {
        std::process::Command::new("explorer")
            .arg(&path)
            .spawn()
            .map_err(err)?;
    }
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .arg(&path)
            .spawn()
            .map_err(err)?;
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        std::process::Command::new("xdg-open")
            .arg(&path)
            .spawn()
            .map_err(err)?;
    }
    Ok(())
}

#[cfg(test)]
#[path = "commands_tests.rs"]
mod tests;

/// 在资源管理器里定位文件
#[tauri::command]
pub fn attachment_reveal(
    db: State<'_, Db>,
    files: State<'_, FilesDir>,
    id: String,
) -> Result<(), String> {
    let path = attachment_path(&conn(&db), &files, &id)?;
    #[cfg(target_os = "windows")]
    {
        let arg = format!("/select,{}", path.to_string_lossy());
        std::process::Command::new("explorer")
            .arg(arg)
            .spawn()
            .map_err(err)?;
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = path;
    }
    Ok(())
}
