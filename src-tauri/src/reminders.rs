//! 提醒调度：每 20 秒扫一次到点的 `reminder_at`，命中后写回 `reminder_fired_at`
//! 再尝试发系统通知与前端事件；已标记的提醒不重复发送，发送失败时不重试。

use crate::Db;
use rusqlite::{params, Connection};
use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_notification::NotificationExt;

struct DueReminder {
    id: String,
    title: String,
    list: String,
    reminder_at: String,
}

/// 启动后台提醒线程，每隔二十秒扫描并尝试发送一次到点提醒。
pub fn spawn(app: AppHandle) {
    std::thread::spawn(move || loop {
        std::thread::sleep(std::time::Duration::from_secs(20));
        poll_once(&app);
    });
}

/// 收集并提交到点提醒后尝试发送系统通知和前端事件，不持数据库锁执行发送。
/// Windows 在绑定门控下读取渠道并准备投递，渠道不可用时仍尝试本地提醒。
fn poll_once(app: &AppHandle) {
    // Capture enabled channels and commit the due reminders under the binding gate.
    // Configuration writes use this same gate -> database lock order.
    #[cfg(windows)]
    let ready = crate::notification_binding::with_active_configs(app, |accounts| {
        let channels = accounts.into_iter().map(|a| a.channel).collect::<Vec<_>>();
        prepare_due(app, &channels)
    })
    .unwrap_or_else(|| prepare_due(app, &[]));
    #[cfg(not(windows))]
    let ready = prepare_due(app, &[]);
    let Some((due, english)) = ready else {
        return;
    };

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

/// 持有数据库锁，在事务中标记提醒已触发并按平台加入渠道队列，提交后返回提醒及语言。
/// 无到点提醒、数据库状态缺失或事务操作失败时不返回发送批次；提交后的语言查询失败则使用中文。
fn prepare_due(app: &AppHandle, channels: &[String]) -> Option<(Vec<DueReminder>, bool)> {
    let db = app.try_state::<Db>()?;
    let guard = db.0.lock().unwrap_or_else(|error| error.into_inner());
    let tx = guard.unchecked_transaction().ok()?;
    let due = collect(&tx).ok()?;
    if due.is_empty() {
        return None;
    }
    mark_fired(&tx, &due).ok()?;
    #[cfg(windows)]
    for reminder in &due {
        crate::notifications::enqueue_reminder_for_channels(
            &tx,
            &reminder.id,
            &reminder.reminder_at,
            channels,
        )
        .ok()?;
    }
    #[cfg(not(windows))]
    let _ = channels;
    tx.commit().ok()?;
    let english = guard
        .query_row(
            "SELECT value FROM settings WHERE key = 'language'",
            [],
            |row| row.get::<_, String>(0),
        )
        .is_ok_and(|value| value == "en-US");
    Some((due, english))
}

/// 查询未删除且未完成任务中最近三十分钟到点而未触发的提醒，按时间最多取十二条。
fn collect(conn: &Connection) -> rusqlite::Result<Vec<DueReminder>> {
    let mut stmt = conn.prepare(
        "SELECT t.id, t.title, COALESCE(l.name, ''), t.reminder_at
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
            reminder_at: row.get(3)?,
        })
    })?;
    rows.collect()
}

/// 为本批提醒写入 UTC 触发时间，后续扫描据此跳过；事务提交由调用方负责。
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

#[cfg(test)]
mod tests {
    use super::*;

    /// 验证删除清单中的任务不触发提醒，恢复清单后可触发且标记后不再重复收集。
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
