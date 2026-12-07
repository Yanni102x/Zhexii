use crate::models::{Attachment, Group, List, Step, Task};
use rusqlite::{params, Connection, OptionalExtension};

/// 将数据库等可显示错误转换为调用方使用的字符串。
fn err<E: std::fmt::Display>(e: E) -> String {
    e.to_string()
}

pub(crate) const TASK_COLS: &str = "id, list_id, title, note, is_important, due_date, reminder_at, repeat_rule,
     my_day_date, my_day_order, completed_at, series_id, sort_order, flag_source, created_at, updated_at, deleted_at";

pub(crate) const LIST_COLS: &str = "id, name, emoji, color, group_id, is_default, sort_order,
     created_at, updated_at, deleted_at";

pub(crate) const GROUP_COLS: &str = "id, name, sort_order, collapsed, created_at, updated_at";

pub(crate) const STEP_COLS: &str = "id, task_id, title, completed_at, sort_order, created_at";

/// 按 TASK_COLS 的列顺序解码任务，字段缺失或类型不匹配时返回数据库错误。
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

/// 按 LIST_COLS 的列顺序解码清单及其软删除状态。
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

/// 按 GROUP_COLS 的列顺序解码分组及折叠状态。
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

/// 按 STEP_COLS 的列顺序解码步骤及其完成状态。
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

pub(crate) const ATTACHMENT_COLS: &str =
    "id, task_id, name, size, rel_path, created_at, deleted_at";

/// 按 ATTACHMENT_COLS 的列顺序解码附件元数据与删除墓碑。
pub(crate) fn row_to_attachment(row: &rusqlite::Row<'_>) -> rusqlite::Result<Attachment> {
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

/// 插入或更新任务；更新时保留创建时间，仅在提醒时间变化时清除已触发标记。
/// 此函数不自行开启事务，由调用方决定多条写入的提交边界。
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

/// 无旧版本时直接写入任务；提供旧版本时，只将界面实际修改的字段合入当前未删除记录。
/// 合并时推进更新时间，拒绝 ID 不一致或目标已删除的编辑；事务由调用方维护。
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

/// 切换任务的软删除状态并生成严格递增的更新时间；重复请求同一状态不再写入。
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

/// 插入或更新清单的可变字段与删除状态，已有记录保留原创建时间。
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

/// 将相对旧界面的清单字段变更合入当前记录并推进时间，不允许编辑默认标记。
/// 拒绝已删除、已消失或重复创建的清单；调用方负责事务隔离。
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

/// 在事务中软删除清单及其活动任务，失败时回滚默认清单变更和删除操作。
pub(crate) fn delete_list(c: &mut Connection, id: &str) -> rusqlite::Result<()> {
    let tx = c.transaction()?;
    delete_list_in(&tx, id)?;
    tx.commit()
}

/// 在调用方事务内删除清单并按需提升替代默认清单，至少保留一个未删除清单。
/// 清单与其活动任务共用递增时间戳，已不存在或已删除的清单直接返回成功。
pub(crate) fn delete_list_in(tx: &Connection, id: &str) -> rusqlite::Result<()> {
    let current: Option<bool> = tx
        .query_row(
            "SELECT is_default FROM lists WHERE id = ?1 AND deleted_at IS NULL",
            [id],
            |row| row.get(0),
        )
        .optional()?;
    let Some(was_default) = current else {
        return Ok(());
    };
    let replacement: Option<(String, String, bool)> = tx
        .query_row(
            "SELECT id, updated_at, is_default FROM lists
         WHERE id != ?1 AND deleted_at IS NULL
         ORDER BY is_default DESC, sort_order, id LIMIT 1",
            [id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .optional()?;
    let Some((replacement_id, replacement_at, replacement_default)) = replacement else {
        return Err(rusqlite::Error::SqliteFailure(
            rusqlite::ffi::Error::new(rusqlite::ffi::SQLITE_CONSTRAINT),
            Some("至少保留一个清单，请先新建其他清单".into()),
        ));
    };
    let mut stamps = {
        let mut stmt = tx.prepare(
            "SELECT updated_at FROM lists WHERE id = ?1
             UNION ALL SELECT updated_at FROM tasks WHERE list_id = ?1",
        )?;
        let rows = stmt
            .query_map(params![id], |r| r.get::<_, String>(0))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        rows
    };
    stamps.push(replacement_at);
    let at = crate::db::next_timestamp(stamps.iter().map(String::as_str));
    if was_default && !replacement_default {
        tx.execute(
            "UPDATE lists SET is_default = 1, updated_at = ?2 WHERE id = ?1",
            params![replacement_id, at],
        )?;
    }
    tx.execute(
        "UPDATE lists SET deleted_at = ?2, updated_at = ?2, is_default = 0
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

/// 在事务中恢复清单及此次删除连带删除的任务，任一步失败均回滚。
pub(crate) fn restore_list(c: &mut Connection, id: &str) -> rusqlite::Result<()> {
    let tx = c.transaction()?;
    restore_list_in(&tx, id)?;
    tx.commit()
}

/// 在调用方事务内恢复清单并推进时间，只恢复删除时间与清单一致的任务。
/// 已有活动默认清单时不抢占默认标记，清单未删除时不做更改。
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
            "UPDATE lists SET deleted_at = NULL, updated_at = ?2,
             is_default = CASE WHEN EXISTS (
               SELECT 1 FROM lists WHERE id != ?1 AND deleted_at IS NULL AND is_default = 1
             ) THEN 0 ELSE 1 END WHERE id = ?1",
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

/// 插入或更新分组名称、排序、折叠状态及更新时间，保留已有创建时间。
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
