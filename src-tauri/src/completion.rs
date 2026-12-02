//! The caller owns an immediate transaction, including the original task and its successor.
use crate::{
    commands::{row_to_step, row_to_task, upsert_task, STEP_COLS, TASK_COLS},
    db,
    models::{Step, Task},
    repeat,
};
use rusqlite::{params, Connection};
use serde::Serialize;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CompletionResult {
    pub task: Task,
    pub successor: Option<Task>,
    pub steps: Vec<Step>,
}

pub(crate) fn set_completed(
    c: &Connection,
    id: &str,
    completed: bool,
    today: &str,
) -> Result<CompletionResult, String> {
    let err = |error: rusqlite::Error| error.to_string();
    let mut task = c.query_row(&format!("SELECT {TASK_COLS} FROM tasks WHERE id = ?1 AND deleted_at IS NULL
        AND EXISTS (SELECT 1 FROM lists WHERE lists.id = tasks.list_id AND lists.deleted_at IS NULL)"), [id], row_to_task)
        .map_err(|_| "任务已被删除或不存在，请刷新后重试".to_string())?;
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
                        c.query_row("SELECT COALESCE(MAX(my_day_order), 0) + 1 FROM tasks WHERE my_day_date = ?1", [today], |r| r.get(0)).map_err(err)?
                    } else {
                        0.0
                    };
                    occurrence.created_at = task.updated_at.clone();
                    upsert_task(c, &occurrence).map_err(err)?;
                    let mut stmt = c.prepare(&format!("SELECT {STEP_COLS} FROM steps WHERE task_id = ?1 ORDER BY sort_order, id")).map_err(err)?;
                    let originals = stmt
                        .query_map([id], row_to_step)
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
