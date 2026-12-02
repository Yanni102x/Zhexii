//! 提醒调度：每 20 秒扫一次到点的 `reminder_at`，命中后写回 `reminder_fired_at`
//! 再发系统通知 + 前端事件，保证同一提醒只响一次。

use crate::Db;
use rusqlite::{params, Connection};
use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_notification::NotificationExt;

struct DueReminder {
    id: String,
    title: String,
    list: String,
}

pub fn spawn(app: AppHandle) {
    std::thread::spawn(move || loop {
        std::thread::sleep(std::time::Duration::from_secs(20));
        poll_once(&app);
    });
}

fn poll_once(app: &AppHandle) {
    let Some(db) = app.try_state::<Db>() else {
        return;
    };
    let guard = match db.0.lock() {
        Ok(g) => g,
        Err(poisoned) => poisoned.into_inner(),
    };

    let due = match collect(&guard) {
        Ok(v) => v,
        Err(_) => return,
    };
    if due.is_empty() {
        return;
    }
    if mark_fired(&guard, &due).is_err() {
        return;
    }
    let english = guard
        .query_row(
            "SELECT value FROM settings WHERE key = 'language'",
            [],
            |row| row.get::<_, String>(0),
        )
        .is_ok_and(|value| value == "en-US");
    drop(guard);

    for reminder in due {
        let body = if reminder.list.is_empty() {
            reminder.title.clone()
        } else {
            format!("{} · {}", reminder.title, reminder.list)
        };
        let _ = app
            .notification()
            .builder()
            .title(if english { "Zhexii" } else { "褶隙" })
            .body(body)
            .show();

        let _ = app.emit(
            "pt:reminder",
            serde_json::json!({
                "taskId": reminder.id,
                "title": reminder.title,
                "list": reminder.list,
            }),
        );
    }
}

fn collect(conn: &Connection) -> rusqlite::Result<Vec<DueReminder>> {
    let mut stmt = conn.prepare(
        "SELECT t.id, t.title, COALESCE(l.name, '')
         FROM tasks t
         LEFT JOIN lists l ON l.id = t.list_id
         WHERE t.deleted_at IS NULL
           AND l.deleted_at IS NULL
           AND t.completed_at IS NULL
           AND t.reminder_at IS NOT NULL
           AND t.reminder_fired_at IS NULL
           AND t.reminder_at <= strftime('%Y-%m-%dT%H:%M', 'now', 'localtime')
           -- 超过 30 分钟的陈旧提醒不再补弹，避免开机弹一堆
           AND t.reminder_at >= strftime('%Y-%m-%dT%H:%M', 'now', 'localtime', '-30 minutes')
         ORDER BY t.reminder_at
         LIMIT 12",
    )?;
    let rows = stmt.query_map([], |row| {
        Ok(DueReminder {
            id: row.get(0)?,
            title: row.get(1)?,
            list: row.get(2)?,
        })
    })?;
    rows.collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reminders_skip_deleted_lists_and_fire_once_for_live_tasks() {
        let c = crate::db::test_connection();
        c.execute_batch(
            "INSERT INTO lists (id, name, created_at, updated_at)
             VALUES ('list', 'list', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
             INSERT INTO tasks (id, list_id, title, reminder_at, created_at, updated_at)
             VALUES ('task', 'list', 'task', strftime('%Y-%m-%dT%H:%M', 'now', 'localtime'),
                     '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
             UPDATE lists SET deleted_at = '2026-01-02T00:00:00Z';",
        )
        .unwrap();
        assert!(collect(&c).unwrap().is_empty());
        c.execute("UPDATE lists SET deleted_at = NULL", []).unwrap();
        let due = collect(&c).unwrap();
        assert_eq!(due.len(), 1);
        mark_fired(&c, &due).unwrap();
        assert!(collect(&c).unwrap().is_empty());
    }
}

fn mark_fired(conn: &Connection, due: &[DueReminder]) -> rusqlite::Result<()> {
    for reminder in due {
        conn.execute(
            "UPDATE tasks
             SET reminder_fired_at = strftime('%Y-%m-%dT%H:%M:%SZ','now')
             WHERE id = ?1",
            params![reminder.id],
        )?;
    }
    Ok(())
}
