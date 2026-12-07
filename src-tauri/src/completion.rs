//! The caller owns an immediate transaction, including the original task and its successor.
use crate::{
    db,
    models::{Step, Task},
    repeat,
    repository::{row_to_step, row_to_task, upsert_task, STEP_COLS, TASK_COLS},
};
use rusqlite::{params, Connection};
use serde::Serialize;
use std::{collections::HashSet, fmt};

#[derive(Debug)]
pub(crate) enum MutationError {
    Invalid(String),
    Storage(rusqlite::Error),
}

impl fmt::Display for MutationError {
    /// 输出业务校验消息或底层数据库错误，供命令层向调用者报告失败原因。
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Invalid(message) => f.write_str(message),
            Self::Storage(error) => error.fmt(f),
        }
    }
}

impl From<rusqlite::Error> for MutationError {
    /// 将 SQLite 错误包装为存储失败，保留其原始错误信息。
    fn from(error: rusqlite::Error) -> Self {
        Self::Storage(error)
    }
}

impl From<String> for MutationError {
    /// 将已有中文业务错误消息包装为参数或状态校验失败。
    fn from(message: String) -> Self {
        Self::Invalid(message)
    }
}

/// 读取任务及其所属清单均未删除的最新记录，将缺失任务转为可读的业务错误。
fn active_task(c: &Connection, id: &str) -> Result<Task, MutationError> {
    c.query_row(&format!("SELECT {TASK_COLS} FROM tasks WHERE id = ?1 AND deleted_at IS NULL
        AND EXISTS (SELECT 1 FROM lists WHERE lists.id = tasks.list_id AND lists.deleted_at IS NULL)"), [id], row_to_task)
        .map_err(|error| match error {
            rusqlite::Error::QueryReturnedNoRows => MutationError::Invalid("任务已被删除或不存在，请刷新后重试".into()),
            error => MutationError::Storage(error),
        })
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CompletionResult {
    pub task: Task,
    pub successor: Option<Task>,
    pub steps: Vec<Step>,
}

/// 在调用方的立即事务内加载活动任务并切换完成状态，将业务与存储错误转换为字符串。
pub(crate) fn set_completed(
    c: &Connection,
    id: &str,
    completed: bool,
    today: &str,
) -> Result<CompletionResult, String> {
    let task = active_task(c, id).map_err(|error| error.to_string())?;
    complete_task(c, task, completed, today).map_err(|error| error.to_string())
}

/// 在调用方事务内切换任务完成状态；完成重复任务时按规则创建尚不存在的后继与未完成步骤。
/// 状态未变时不写入；调用方必须在同一事务中完成任务加载和授权，并负责失败回滚。
/// The caller loads and authorizes the task in the same transaction before calling.
pub(crate) fn complete_task(
    c: &Connection,
    mut task: Task,
    completed: bool,
    today: &str,
) -> Result<CompletionResult, MutationError> {
    let err = MutationError::Storage;
    let id = task.id.clone();
    let mut successor = None;
    let mut steps = Vec::new();
    if task.completed_at.is_some() != completed {
        task.updated_at = db::next_timestamp([task.updated_at.as_str()]);
        task.completed_at = completed.then(|| task.updated_at.clone());
        if let Some(raw) = task.repeat_rule.as_ref().filter(|_| completed) {
            let rule = serde_json::from_str(raw)
                .map_err(|_| "已有重复规则损坏，请先修复或清除".to_string())?;
            let from = task.due_date.as_deref().unwrap_or(today);
            if let Some(next) = repeat::next_occurrence(&rule, from)? {
                let series = task.series_id.as_deref().unwrap_or(&task.id);
                let exists: bool = c.query_row("SELECT EXISTS(SELECT 1 FROM tasks WHERE id <> ?1 AND COALESCE(series_id, id) = ?2
                    AND deleted_at IS NULL AND due_date >= ?3)", params![id, series, next], |r| r.get(0)).map_err(err)?;
                if !exists {
                    let mut occurrence = task.clone();
                    occurrence.id = db::new_id();
                    occurrence.series_id = Some(series.into());
                    occurrence.completed_at = None;
                    occurrence.due_date = Some(next.clone());
                    occurrence.reminder_at =
                        repeat::shift_reminder(&task.reminder_at, from, &next)?;
                    occurrence.my_day_date = (next == today).then(|| today.into());
                    occurrence.my_day_order = if next == today {
                        c.query_row("SELECT COALESCE(MAX(my_day_order), 0) + 1 FROM tasks WHERE my_day_date = ?1 AND deleted_at IS NULL", [today], |r| r.get(0)).map_err(err)?
                    } else {
                        0.0
                    };
                    occurrence.created_at = task.updated_at.clone();
                    upsert_task(c, &occurrence).map_err(err)?;
                    let mut stmt = c.prepare(&format!("SELECT {STEP_COLS} FROM steps WHERE task_id = ?1 ORDER BY sort_order, id")).map_err(err)?;
                    let originals = stmt
                        .query_map([&id], row_to_step)
                        .map_err(err)?
                        .collect::<rusqlite::Result<Vec<_>>>()
                        .map_err(err)?;
                    for (index, mut step) in originals.into_iter().enumerate() {
                        step.id = db::new_id();
                        step.task_id = occurrence.id.clone();
                        step.completed_at = None;
                        step.sort_order = (index + 1) as f64;
                        c.execute("INSERT INTO steps (id, task_id, title, completed_at, sort_order, created_at) VALUES (?1, ?2, ?3, NULL, ?4, ?5)",
                            params![step.id, step.task_id, step.title, step.sort_order, step.created_at]).map_err(err)?;
                        steps.push(step);
                    }
                    successor = Some(occurrence);
                }
            }
        }
        upsert_task(c, &task).map_err(err)?;
    }
    Ok(CompletionResult {
        task,
        successor,
        steps,
    })
}

/// 在调用方事务内整体替换步骤，校验归属和 ID 唯一性，并推进父任务更新时间。
/// 只有新增步骤 ID 才重开已完成父任务；标题校验、ID 与步骤时间策略由调用方负责。
/// Replace already validated steps within the caller's transaction. New IDs reopen
/// a completed parent; edits, reordering and removal alone preserve completion.
/// Callers retain their own title validation, IDs and step timestamp policies.
pub(crate) fn replace_steps(
    c: &Connection,
    task_id: &str,
    steps: &[Step],
) -> Result<Task, MutationError> {
    let mut task = active_task(c, task_id)?;
    let old_ids = c
        .prepare("SELECT id FROM steps WHERE task_id = ?1")?
        .query_map([task_id], |row| row.get::<_, String>(0))?
        .collect::<rusqlite::Result<HashSet<_>>>()?;
    let mut seen = HashSet::new();
    let mut added = false;
    for step in steps {
        if step.task_id != task_id {
            return Err(MutationError::Invalid("步骤不属于此任务".into()));
        }
        if !seen.insert(&step.id) {
            return Err(MutationError::Invalid("步骤 id 重复".into()));
        }
        added |= !old_ids.contains(&step.id);
    }
    c.execute("DELETE FROM steps WHERE task_id = ?1", [task_id])?;
    {
        let mut insert = c.prepare("INSERT INTO steps (id, task_id, title, completed_at, sort_order, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)")?;
        for step in steps {
            insert.execute(params![
                step.id,
                task_id,
                step.title,
                step.completed_at,
                step.sort_order,
                step.created_at
            ])?;
        }
    }
    task.updated_at = db::next_timestamp([task.updated_at.as_str()]);
    if added {
        task.completed_at = None;
    }
    upsert_task(c, &task)?;
    Ok(task)
}

#[cfg(test)]
#[path = "completion_tests.rs"]
mod tests;
