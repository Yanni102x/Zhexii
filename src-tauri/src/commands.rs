use crate::db::{new_id, DbPath, FilesDir};
use crate::models::{Attachment, Bootstrap, Group, List, Step, Task};
use crate::repository::*;
use crate::snapshot::{export_snapshot, import_snapshot};
use crate::Db;
use rusqlite::{params, Connection, TransactionBehavior};
use std::collections::BTreeMap;
use std::path::PathBuf;
use tauri::State;

/// 取到全局连接；中毒的锁（某次 panic）直接恢复，避免整个应用卡死。
fn conn<'a>(db: &'a State<'_, Db>) -> std::sync::MutexGuard<'a, Connection> {
    db.0.lock().unwrap_or_else(|e| e.into_inner())
}

/// 将可显示错误转换为前端命令返回的错误字符串。
fn err<E: std::fmt::Display>(e: E) -> String {
    e.to_string()
}

// =============================================================================
//  读取
// =============================================================================

/// 持有数据库锁并在同一只读事务中读取启动数据，返回活动记录、设置和数据库位置。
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

    // 已完成任务也全量返回：To Do 保留历史任务。
    let mut stmt = c
        .prepare(&format!(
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
#[tauri::command]
pub fn task_put(db: State<'_, Db>, task: Task, previous: Option<Task>) -> Result<(), String> {
    let mut c = conn(&db);
    let tx = c.transaction().map_err(err)?;
    put_task_edit(&tx, &task, previous.as_ref()).map_err(err)?;
    tx.commit().map_err(err)
}

/// 在同一事务中保存多条任务编辑，按各自旧版本合并字段；任一保存失败时全部回滚。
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

/// 撤销任务软删除并推进更新时间，已恢复或不存在的任务不再修改。
#[tauri::command]
pub fn task_restore(db: State<'_, Db>, id: String) -> Result<(), String> {
    set_task_deleted(&conn(&db), &id, false).map_err(err)
}

// =============================================================================
//  清单 / 分组
// =============================================================================

/// 持有数据库锁并开启立即事务，合并清单编辑或创建新清单，验证失败时回滚。
#[tauri::command]
pub fn list_put(db: State<'_, Db>, list: List, previous: Option<List>) -> Result<(), String> {
    let mut guard = conn(&db);
    let tx = guard
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(err)?;
    put_list_edit(&tx, &list, previous.as_ref())?;
    tx.commit().map_err(err)
}

/// 在立即事务内切换最新任务的完成状态，并一并提交可能生成的重复任务和步骤。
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

/// 持有数据库锁，事务性删除清单及其活动任务，并按需选择替代默认清单。
#[tauri::command]
pub fn list_delete(db: State<'_, Db>, id: String) -> Result<(), String> {
    delete_list(&mut conn(&db), &id).map_err(err)
}

/// 持有数据库锁，事务性恢复清单及随该清单一起删除的任务。
#[tauri::command]
pub fn list_restore(db: State<'_, Db>, id: String) -> Result<(), String> {
    restore_list(&mut conn(&db), &id).map_err(err)
}

/// 持有数据库锁，插入或更新清单分组的持久化记录。
#[tauri::command]
pub fn group_put(db: State<'_, Db>, group: Group) -> Result<(), String> {
    upsert_group(&conn(&db), &group).map_err(err)
}

/// 持有数据库锁，删除分组并保存供同步传播的删除墓碑。
#[tauri::command]
pub fn group_delete(db: State<'_, Db>, id: String) -> Result<(), String> {
    delete_group(&mut conn(&db), &id)
}

/// 根据本地数据时间推进删除时钟，在事务内解绑所属清单、删除分组并保存墓碑。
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

/// 在事务中替换任务步骤并更新父任务，归属校验或写入失败时回滚。
fn replace_steps(c: &mut Connection, task_id: &str, steps: &[Step]) -> Result<(), String> {
    let tx = c.transaction().map_err(err)?;
    crate::completion::replace_steps(&tx, task_id, steps).map_err(err)?;
    tx.commit().map_err(err)
}

// =============================================================================
//  设置 / 备份 / 杂项
// =============================================================================

/// 持有数据库锁，将单项设置交给同步模块的设置保存入口写入。
#[tauri::command]
pub fn settings_put(db: State<'_, Db>, key: String, value: String) -> Result<(), String> {
    crate::sync::save_setting(&conn(&db), &key, &value)
}

/// 持有数据库锁，从一致读取快照生成 JSON 备份文本。
#[tauri::command]
pub fn snapshot_export(db: State<'_, Db>, path: State<'_, DbPath>) -> Result<String, String> {
    let _ = path;
    export_snapshot(&conn(&db))
}

/// 持有数据库锁，校验备份并在事务中替换现有数据，同时使旧同步请求失效。
#[tauri::command]
pub fn snapshot_import(db: State<'_, Db>, payload: String) -> Result<(), String> {
    import_snapshot(&mut conn(&db), &payload)
}

/// 使用当前平台的文件管理器打开数据库所在目录，启动命令失败时返回错误。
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

// =============================================================================
//  附件
// =============================================================================

/// 单个附件上限（对齐 To Do 免费版的 25 MB）
const MAX_ATTACHMENT_BYTES: u64 = 25 * 1024 * 1024;

/// 按附件 ID 读取文件名并应用文件名校验，确认对应路径存在。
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

/// 校验源文件类型及 25 MB 上限，复制到附件目录后写入并回读附件元数据。
/// 文件复制与数据库写入分步执行，数据库失败时此处不会立即清除已复制的文件。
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

/// 持有数据库锁，为附件写入删除墓碑并尽力移除本地副本。
#[tauri::command]
pub fn attachment_delete(
    db: State<'_, Db>,
    files: State<'_, FilesDir>,
    id: String,
) -> Result<(), String> {
    delete_attachment(&conn(&db), &files, &id)
}

/// 验证附件路径后写入晚于创建时间的删除墓碑，再尽力删除文件；重复删除直接成功。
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

/// 验证附件路径及文件存在性，使用当前平台的默认打开命令启动附件。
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

/// 在 Windows 文件管理器中定位附件；其他平台只校验附件路径后返回。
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
