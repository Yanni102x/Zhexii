//! Durable direct-provider reminder delivery. Credentials use Windows DPAPI.
use crate::Db;
use rusqlite::{params, Connection, OptionalExtension};
use std::{collections::BTreeSet, sync::Once, time::Duration};
use tauri::{AppHandle, Manager};
use windows_sys::Win32::{
    Foundation::LocalFree,
    Security::Cryptography::{
        CryptProtectData, CryptUnprotectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
    },
};
const RETRY_WINDOW_HOURS: i64 = 24;
/// 使用当前 Windows 用户作用域的 DPAPI 加密字节，不弹交互框；复制结果后释放系统缓冲区。
pub(super) fn protect(bytes: &[u8]) -> Result<Vec<u8>, String> {
    let input = CRYPT_INTEGER_BLOB {
        cbData: u32::try_from(bytes.len()).map_err(|_| "通知凭据过大".to_owned())?,
        pbData: bytes.as_ptr() as *mut u8,
    };
    let mut output = CRYPT_INTEGER_BLOB::default();
    // DPAPI CurrentUser scope ties the encrypted bytes to this Windows account.
    let ok = unsafe {
        CryptProtectData(
            &input,
            std::ptr::null(),
            std::ptr::null(),
            std::ptr::null(),
            std::ptr::null(),
            CRYPTPROTECT_UI_FORBIDDEN,
            &mut output,
        )
    };
    if ok == 0 || output.pbData.is_null() {
        return Err("Windows 无法加密通知凭据".into());
    }
    let encrypted =
        unsafe { std::slice::from_raw_parts(output.pbData, output.cbData as usize) }.to_vec();
    unsafe { LocalFree(output.pbData as _) };
    Ok(encrypted)
}

/// 以当前 Windows 用户解密 DPAPI 密文并释放系统缓冲区，失败返回重新配置提示。
pub(super) fn unprotect(bytes: &[u8]) -> Result<Vec<u8>, String> {
    let input = CRYPT_INTEGER_BLOB {
        cbData: u32::try_from(bytes.len()).map_err(|_| "通知凭据文件无效".to_owned())?,
        pbData: bytes.as_ptr() as *mut u8,
    };
    let mut output = CRYPT_INTEGER_BLOB::default();
    let ok = unsafe {
        CryptUnprotectData(
            &input,
            std::ptr::null_mut(),
            std::ptr::null(),
            std::ptr::null(),
            std::ptr::null(),
            CRYPTPROTECT_UI_FORBIDDEN,
            &mut output,
        )
    };
    if ok == 0 || output.pbData.is_null() {
        return Err("通知凭据无法解密；请重新配置".into());
    }
    let plain =
        unsafe { std::slice::from_raw_parts(output.pbData, output.cbData as usize) }.to_vec();
    unsafe { LocalFree(output.pbData as _) };
    Ok(plain)
}

/// Compatibility wrapper for callers that predate channel snapshots.
#[allow(dead_code)]
/// 兼容旧调用者，以空渠道幂等入队，等待后续按旧账户归属迁移。
pub fn enqueue_reminder(conn: &Connection, id: &str, reminder_at: &str) -> rusqlite::Result<()> {
    enqueue_channel(conn, id, reminder_at, "")
}

/// Capture enabled channels when the reminder fires, never when a retry is sent.
/// The caller's transaction commits these rows together with reminder_fired_at.
/// 按提醒触发时的非空渠道快照逐一幂等入队；由调用者事务与触发标记一起提交。
pub fn enqueue_reminder_for_channels(
    conn: &Connection,
    id: &str,
    reminder_at: &str,
    channels: &[String],
) -> rusqlite::Result<()> {
    for channel in channels.iter().filter(|channel| !channel.is_empty()) {
        enqueue_channel(conn, id, reminder_at, channel)?;
    }
    Ok(())
}

/// 按任务、提醒时间及渠道唯一键忽略重复入队，只保存身份和投递元数据。
fn enqueue_channel(
    conn: &Connection,
    id: &str,
    reminder_at: &str,
    channel: &str,
) -> rusqlite::Result<()> {
    // Only task identity and delivery metadata are persisted, never notes or credentials.
    conn.execute(
        "INSERT OR IGNORE INTO reminder_deliveries (task_id, reminder_at, channel)
         VALUES (?1, ?2, ?3)",
        params![id, reminder_at, channel],
    )?;
    Ok(())
}

/// A legacy single-account delivery belongs to one account, not every new channel.
/// With no enabled account, retire pending legacy rows so a future binding cannot
/// unexpectedly deliver historical reminders. Already accepted rows stay accepted.
/// 将无渠道历史仅归属首个启用渠道；无目标则取消未完成行，防止后绑定发送历史提醒。
/// 用保存点合并冲突并保留已接受状态，数据库失败回滚本次迁移。
pub(super) fn assign_legacy_deliveries(
    conn: &Connection,
    channels: &[String],
) -> rusqlite::Result<()> {
    let Some(channel) = channels.iter().find(|channel| !channel.is_empty()) else {
        conn.execute(
            "UPDATE reminder_deliveries SET status = 'cancelled', last_error = NULL
             WHERE channel = '' AND status IN ('pending', 'failed')",
            [],
        )?;
        return Ok(());
    };
    conn.execute_batch("SAVEPOINT notification_legacy_channels")?;
    // 将多步迁移错误收拢到保存点处理，保留接受记录后再删除发生冲突的旧行。
    let result = (|| {
        // Never lose evidence of an accepted send if a compatibility caller also
        // inserted the same reminder with an explicit channel before assignment.
        conn.execute(
            "UPDATE reminder_deliveries AS target
             SET status = 'accepted', last_error = NULL,
                 attempts = MAX(target.attempts,
                     (SELECT legacy.attempts FROM reminder_deliveries legacy
                      WHERE legacy.channel = '' AND legacy.task_id = target.task_id
                        AND legacy.reminder_at = target.reminder_at)),
                 accepted_at = COALESCE(target.accepted_at,
                     (SELECT legacy.accepted_at FROM reminder_deliveries legacy
                      WHERE legacy.channel = '' AND legacy.task_id = target.task_id
                        AND legacy.reminder_at = target.reminder_at))
             WHERE target.channel = ?1 AND target.status != 'accepted'
               AND EXISTS (SELECT 1 FROM reminder_deliveries legacy
                   WHERE legacy.channel = '' AND legacy.task_id = target.task_id
                     AND legacy.reminder_at = target.reminder_at
                     AND legacy.status = 'accepted')",
            [channel],
        )?;
        conn.execute(
            "UPDATE OR IGNORE reminder_deliveries SET channel = ?1 WHERE channel = ''",
            [channel],
        )?;
        // A channel-specific row already owns this reminder if UPDATE was ignored.
        conn.execute("DELETE FROM reminder_deliveries WHERE channel = ''", [])?;
        Ok(())
    })();
    match result {
        Ok(()) => conn.execute_batch("RELEASE notification_legacy_channels"),
        Err(error) => {
            let _ = conn.execute_batch(
                "ROLLBACK TO notification_legacy_channels; RELEASE notification_legacy_channels",
            );
            Err(error)
        }
    }
}

/// Pausing, clearing or replacing one account cannot touch another channel.
/// 仅取消指定渠道的 pending/failed 投递并清除错误，不改其他渠道及已接受记录。
pub(super) fn cancel_channel_deliveries(conn: &Connection, channel: &str) -> rusqlite::Result<()> {
    conn.execute(
        "UPDATE reminder_deliveries SET status = 'cancelled', last_error = NULL
         WHERE channel = ?1 AND status IN ('pending', 'failed')",
        [channel],
    )?;
    Ok(())
}

#[derive(Debug)]
struct PendingDelivery {
    id: i64,
    channel: String,
    title: String,
    list_name: String,
    reminder_at: String,
    attempts: i64,
}

#[cfg(test)]
/// 测试用旧队列入口：查找空渠道中已到重试时间的下一条提醒。
fn next_pending(conn: &Connection) -> rusqlite::Result<Option<PendingDelivery>> {
    next_pending_for_channel(conn, "")
}

/// 先维护队列，再取指定渠道首条到期、任务仍有效且已触发的 pending 提醒。
/// 无可发送项返回 None，标题与清单名即时联查，不另存入投递表。
fn next_pending_for_channel(
    conn: &Connection,
    channel: &str,
) -> rusqlite::Result<Option<PendingDelivery>> {
    maintain_queue(conn)?;
    conn.query_row(
        "SELECT d.id, d.channel, t.title, l.name, d.reminder_at, d.attempts
         FROM reminder_deliveries d
         JOIN tasks t ON t.id = d.task_id
         JOIN lists l ON l.id = t.list_id
         WHERE d.status = 'pending' AND d.channel = ?1
           AND d.next_attempt_at <= strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
           AND t.reminder_at = d.reminder_at
           AND t.reminder_fired_at IS NOT NULL
           AND t.completed_at IS NULL
           AND t.deleted_at IS NULL
           AND l.deleted_at IS NULL
         ORDER BY d.id LIMIT 1",
        [channel],
        |row| {
            Ok(PendingDelivery {
                id: row.get(0)?,
                channel: row.get(1)?,
                title: row.get(2)?,
                list_name: row.get(3)?,
                reminder_at: row.get(4)?,
                attempts: row.get(5)?,
            })
        },
    )
    .optional()
}

/// 取消退役渠道及失效任务投递，将超过 24 小时的待发送项置失败，并清理 30 天终态历史。
pub(super) fn maintain_queue(conn: &Connection) -> rusqlite::Result<()> {
    // Older versions may have queued reminders for channels removed from the app.
    // Cancel only their unfinished records; accepted history stays intact.
    for channel in crate::notification_binding::RETIRED_NOTIFICATION_CHANNELS {
        cancel_channel_deliveries(conn, channel)?;
    }
    conn.execute(
        "UPDATE reminder_deliveries AS d
         SET status = 'cancelled', last_error = NULL
         WHERE d.status IN ('pending', 'failed') AND NOT EXISTS (
             SELECT 1 FROM tasks t
             JOIN lists l ON l.id = t.list_id
             WHERE t.id = d.task_id
               AND t.reminder_at = d.reminder_at
               AND t.reminder_fired_at IS NOT NULL
               AND t.completed_at IS NULL
               AND t.deleted_at IS NULL
               AND l.deleted_at IS NULL
         )",
        [],
    )?;
    conn.execute(
        "UPDATE reminder_deliveries
         SET status = 'failed', last_error = '提醒已超过 24 小时发送窗口'
         WHERE status = 'pending'
           AND created_at < strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-24 hours')",
        [],
    )?;
    conn.execute(
        "DELETE FROM reminder_deliveries
         WHERE status IN ('accepted', 'failed', 'cancelled')
           AND created_at < strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-30 days')",
        [],
    )?;
    Ok(())
}

/// 仅启动一次队列调度器，每 15 秒维护账户快照，并为每个渠道保留独立发送线程。
/// 快照遵循绑定门→数据库锁顺序；网络发送在这两把锁外运行，渠道间不互相阻塞。
pub fn spawn_delivery_worker(app: AppHandle) {
    static START: Once = Once::new();
    // Once 限定调度器数量；内部常驻线程维护已启动渠道集合，换凭据也不重复建线程。
    START.call_once(|| {
        std::thread::spawn(move || {
            let mut workers = BTreeSet::new();
            loop {
                // Binding gate -> database is the same lock order as configuration writes.
                // 在绑定门内取得一致账户快照并维护旧队列，避免配置变化时分配错目标。
                let accounts = crate::notification_binding::with_active_configs(&app, |accounts| {
                    if let Some(db) = app.try_state::<Db>() {
                        let conn = db.0.lock().unwrap_or_else(|error| error.into_inner());
                        let channels = accounts
                            .iter()
                            .map(|a| a.channel.clone())
                            .collect::<Vec<_>>();
                        let _ = assign_legacy_deliveries(&conn, &channels);
                        let _ = maintain_queue(&conn);
                    }
                    accounts
                })
                // 无启用账户时取消旧无渠道投递，避免未来绑定收到账户缺席期间的历史提醒。
                .unwrap_or_else(|| {
                    if let Some(db) = app.try_state::<Db>() {
                        let conn = db.0.lock().unwrap_or_else(|error| error.into_inner());
                        let _ = assign_legacy_deliveries(&conn, &[]);
                        let _ = maintain_queue(&conn);
                    }
                    Vec::new()
                });
                for account in accounts {
                    if workers.insert(account.channel.clone()) {
                        let app = app.clone();
                        let channel = account.channel;
                        // Network calls run outside both shared locks and on separate
                        // channel threads, so one provider cannot block another.
                        // 独立渠道循环不会因换号重复创建；每次发送重新获取当前账户快照。
                        std::thread::spawn(move || loop {
                            deliver_one_for_channel(&app, &channel);
                            std::thread::sleep(Duration::from_secs(15));
                        });
                    }
                }
                std::thread::sleep(Duration::from_secs(15));
            }
        });
    });
}

/// Exactly one worker owns each channel, including across credential replacements.
/// 单个渠道唯一工作线程取一条提醒，锁外发送后条件写回结果；无有效快照返回 false。
/// 发送前复核完整账户，迟到结果只可更新仍 pending 的原记录，不能覆盖取消状态。
fn deliver_one_for_channel(app: &AppHandle, channel: &str) -> bool {
    let Some(db) = app.try_state::<Db>() else {
        return false;
    };
    // 在绑定门内按渠道取账户，再取数据库锁读取提醒，二者构成同一次一致快照。
    let snapshot = crate::notification_binding::with_active_configs(app, |configs| {
        let config = configs
            .into_iter()
            .find(|config| config.channel == channel)?;
        let connection = db.0.lock().unwrap_or_else(|error| error.into_inner());
        next_pending_for_channel(&connection, channel)
            .ok()
            .flatten()
            .map(|delivery| (config, delivery))
    })
    .flatten();
    let Some((config, delivery)) = snapshot else {
        return false;
    };
    let time = delivery.reminder_at.replace('T', " ");
    let content = if delivery.list_name.is_empty() {
        format!("任务：{}\n提醒时间：{}", delivery.title, time)
    } else {
        format!(
            "任务：{}\n清单：{}\n提醒时间：{}",
            delivery.title, delivery.list_name, time
        )
    };
    // Compare the complete account, including provider options, immediately before
    // sending. The binding layer also authorizes sends against its channel gate.
    let current = crate::notification_binding::with_active_configs(app, |configs| {
        configs.iter().any(|candidate| candidate == &config)
    })
    .unwrap_or(false);
    if !current {
        return false;
    }
    let result = crate::notification_binding::send_message(app, &config, "褶隙任务提醒", &content);
    // A pause/unbind/replacement cancels only this channel's rows. Its late network
    // result must never overwrite cancellation or update a replacement delivery.
    let connection = db.0.lock().unwrap_or_else(|error| error.into_inner());
    let _ = record_delivery_result(&connection, &delivery, result);
    true
}

/// 仅按 ID、渠道及 pending 状态记账，成功置 accepted，永久失败或超窗置 failed。
/// 临时失败增加尝试次数并指数退避，最长 30 分钟；取消后的迟到结果不改记录。
fn record_delivery_result(
    conn: &Connection,
    delivery: &PendingDelivery,
    result: Result<(), crate::notification_binding::DeliveryError>,
) -> rusqlite::Result<()> {
    match result {
        Ok(()) => {
            conn.execute(
                "UPDATE reminder_deliveries
                 SET status = 'accepted', attempts = attempts + 1,
                     accepted_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now'), last_error = NULL
                 WHERE id = ?1 AND channel = ?2 AND status = 'pending'",
                params![delivery.id, delivery.channel],
            )?;
        }
        Err(error) => {
            let attempts = delivery.attempts.saturating_add(1);
            let expired = retry_window_expired(conn, delivery.id)?;
            let terminal = !error.retryable || expired;
            let backoff = (30_i64.saturating_mul(1_i64 << attempts.min(6))).min(1800);
            conn.execute(
                "UPDATE reminder_deliveries
                 SET status = CASE WHEN ?3 THEN 'failed' ELSE 'pending' END,
                     attempts = ?4, last_error = ?5,
                     next_attempt_at = CASE WHEN ?3 THEN next_attempt_at
                         ELSE strftime('%Y-%m-%dT%H:%M:%SZ', 'now', ?6) END
                 WHERE id = ?1 AND channel = ?2 AND status = 'pending'",
                params![
                    delivery.id,
                    delivery.channel,
                    terminal,
                    attempts,
                    error.message,
                    format!("+{backoff} seconds")
                ],
            )?;
        }
    }
    Ok(())
}

/// 按投递创建时间判断是否超过 24 小时重试窗口，记录不存在或查询失败向上传递。
fn retry_window_expired(conn: &Connection, id: i64) -> rusqlite::Result<bool> {
    conn.query_row(
        "SELECT created_at < strftime('%Y-%m-%dT%H:%M:%SZ', 'now', ?2)
         FROM reminder_deliveries WHERE id = ?1",
        params![id, format!("-{} hours", RETRY_WINDOW_HOURS)],
        |row| row.get(0),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    /// 验证队列重复入队去重、联查提醒内容、24 小时窗口及任务改期后的失效清理。
    fn reminder_queue_is_minimal_and_deduplicated() {
        let conn = crate::db::test_connection();
        conn.execute_batch(
            "INSERT INTO lists (id, name, created_at, updated_at)
             VALUES ('list-1', 'Today', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
             INSERT INTO tasks (id, list_id, title, reminder_at, reminder_fired_at, created_at, updated_at)
             VALUES ('task-1', 'list-1', 'Buy tea', '2026-12-01T09:00',
                     '2026-12-01T09:00:01Z', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');",
        )
        .unwrap();
        enqueue_reminder(&conn, "task-1", "2026-12-01T09:00").unwrap();
        enqueue_reminder(&conn, "task-1", "2026-12-01T09:00").unwrap();
        let delivery = next_pending(&conn).unwrap().unwrap();
        assert_eq!(delivery.title, "Buy tea");
        assert_eq!(delivery.list_name, "Today");
        assert_eq!(delivery.reminder_at, "2026-12-01T09:00");
        assert_eq!(delivery.attempts, 0);
        assert!(!retry_window_expired(&conn, delivery.id).unwrap());
        conn.execute("UPDATE reminder_deliveries SET created_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-25 hours') WHERE id = ?1", [delivery.id]).unwrap();
        assert!(retry_window_expired(&conn, delivery.id).unwrap());
        conn.execute("UPDATE reminder_deliveries SET created_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now') WHERE id = ?1", [delivery.id]).unwrap();
        let count: i64 = conn
            .query_row("SELECT COUNT(*) FROM reminder_deliveries", [], |row| {
                row.get(0)
            })
            .unwrap();
        assert_eq!(count, 1);
        conn.execute(
            "UPDATE tasks SET reminder_at = '2026-12-02T10:00' WHERE id = 'task-1'",
            [],
        )
        .unwrap();
        assert!(next_pending(&conn).unwrap().is_none());
    }

    /// 创建仅含合成任务的测试数据库，并按给定渠道快照入队。
    fn queued_channels(channels: &[&str]) -> Connection {
        let conn = crate::db::test_connection();
        conn.execute_batch(
            "INSERT INTO lists (id, name, created_at, updated_at)
             VALUES ('multi-list', 'Today', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
             INSERT INTO tasks (id, list_id, title, reminder_at, reminder_fired_at, created_at, updated_at)
             VALUES ('multi-task', 'multi-list', 'Synthetic reminder', '2026-12-04T09:00',
                     '2026-12-04T09:00:01Z', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');",
        )
        .unwrap();
        enqueue_reminder_for_channels(
            &conn,
            "multi-task",
            "2026-12-04T09:00",
            &channels
                .iter()
                .map(|channel| (*channel).to_owned())
                .collect::<Vec<_>>(),
        )
        .unwrap();
        conn
    }

    #[test]
    /// 验证退役渠道只取消未完成投递，接受历史和其他渠道待发送状态均保留。
    fn removed_channels_cancel_only_their_unfinished_deliveries() {
        let retired = crate::notification_binding::RETIRED_NOTIFICATION_CHANNELS;
        let mut channels = retired.to_vec();
        channels.extend(["qq", "wechat", "telegram", "discord", "slack", "email"]);
        let conn = queued_channels(&channels);
        conn.execute("UPDATE reminder_deliveries SET status='accepted', accepted_at='2026-12-04T09:00:01Z' WHERE channel=?1", [retired[0]]).unwrap();
        conn.execute("UPDATE reminder_deliveries SET status='failed', last_error='synthetic old failure' WHERE channel=?1", [retired[1]]).unwrap();
        maintain_queue(&conn).unwrap();
        for channel in channels {
            let (status, error): (String, Option<String>) = conn
                .query_row(
                    "SELECT status, last_error FROM reminder_deliveries WHERE channel=?1",
                    [channel],
                    |row| Ok((row.get(0)?, row.get(1)?)),
                )
                .unwrap();
            let expected = if channel == retired[0] {
                "accepted"
            } else if retired.contains(&channel) {
                "cancelled"
            } else {
                "pending"
            };
            assert_eq!(status, expected, "{channel}");
            assert!(error.is_none());
        }
    }

    /// 构造指定重试标记的合成平台错误，供队列记账测试使用。
    fn fake_failure(retryable: bool) -> crate::notification_binding::DeliveryError {
        crate::notification_binding::DeliveryError {
            message: "synthetic provider failure".into(),
            retryable,
        }
    }

    #[test]
    /// 验证渠道独立去重、退避与重试，已接受记录不会因重复调度再次发送。
    fn channels_deduplicate_retry_independently_and_never_resend_success() {
        let conn = queued_channels(&["qq", "wechat", "qq", ""]);
        let qq = next_pending_for_channel(&conn, "qq").unwrap().unwrap();
        let wechat = next_pending_for_channel(&conn, "wechat").unwrap().unwrap();
        assert_ne!(qq.id, wechat.id);
        record_delivery_result(&conn, &qq, Err(fake_failure(true))).unwrap();
        record_delivery_result(&conn, &wechat, Ok(())).unwrap();
        assert!(next_pending_for_channel(&conn, "qq").unwrap().is_none());
        assert!(next_pending_for_channel(&conn, "wechat").unwrap().is_none());
        let state: (String, i64, bool) = conn
            .query_row(
                "SELECT status, attempts,
                    next_attempt_at > strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
             FROM reminder_deliveries WHERE channel = 'qq'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .unwrap();
        assert_eq!(state, ("pending".into(), 1, true));
        conn.execute(
            "UPDATE reminder_deliveries SET next_attempt_at = '2000-01-01T00:00:00Z'
             WHERE channel = 'qq'",
            [],
        )
        .unwrap();
        let retry = next_pending_for_channel(&conn, "qq").unwrap().unwrap();
        assert_eq!(retry.attempts, 1);
        record_delivery_result(&conn, &retry, Ok(())).unwrap();
        // Duplicate scheduling after a restart leaves accepted records untouched.
        enqueue_reminder_for_channels(
            &conn,
            "multi-task",
            "2026-12-04T09:00",
            &["qq".into(), "wechat".into()],
        )
        .unwrap();
        assert!(next_pending_for_channel(&conn, "qq").unwrap().is_none());
        assert!(next_pending_for_channel(&conn, "wechat").unwrap().is_none());
        assert_eq!(
            conn.query_row(
                "SELECT COUNT(*) FROM reminder_deliveries WHERE status = 'accepted'",
                [],
                |row| row.get::<_, i64>(0)
            )
            .unwrap(),
            2
        );
        assert_eq!(
            conn.query_row(
                "SELECT attempts FROM reminder_deliveries WHERE channel = 'wechat'",
                [],
                |row| row.get::<_, i64>(0)
            )
            .unwrap(),
            1
        );
    }

    #[test]
    /// 验证单渠道取消不波及其他渠道，迟到成功不覆盖取消，已接受项不被取消。
    fn disabling_one_channel_does_not_cancel_other_channels_or_accept_late_results() {
        let conn = queued_channels(&["qq", "wechat", "telegram"]);
        let qq = next_pending_for_channel(&conn, "qq").unwrap().unwrap();
        let wechat = next_pending_for_channel(&conn, "wechat").unwrap().unwrap();
        record_delivery_result(&conn, &qq, Err(fake_failure(false))).unwrap();
        cancel_channel_deliveries(&conn, "qq").unwrap();
        assert!(next_pending_for_channel(&conn, "qq").unwrap().is_none());
        assert!(next_pending_for_channel(&conn, "wechat").unwrap().is_some());
        assert!(next_pending_for_channel(&conn, "telegram")
            .unwrap()
            .is_some());
        // Replacing credentials or unbinding while a request is in flight wins.
        record_delivery_result(&conn, &qq, Ok(())).unwrap();
        record_delivery_result(&conn, &wechat, Ok(())).unwrap();
        cancel_channel_deliveries(&conn, "wechat").unwrap();
        let states = conn
            .prepare("SELECT channel, status, attempts FROM reminder_deliveries ORDER BY channel")
            .unwrap()
            .query_map([], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, i64>(2)?,
                ))
            })
            .unwrap()
            .collect::<rusqlite::Result<Vec<_>>>()
            .unwrap();
        assert_eq!(
            states,
            vec![
                ("qq".into(), "cancelled".into(), 1),
                ("telegram".into(), "pending".into(), 0),
                ("wechat".into(), "accepted".into(), 1),
            ]
        );
    }

    #[test]
    /// 验证旧无渠道提醒只分配一次给首个渠道，新加入渠道不能接收该历史提醒。
    fn legacy_queue_is_assigned_once_and_new_channels_do_not_receive_history() {
        let conn = queued_channels(&[]);
        enqueue_reminder(&conn, "multi-task", "2026-12-04T09:00").unwrap();
        assign_legacy_deliveries(&conn, &["qq".into(), "wechat".into()]).unwrap();
        assert!(next_pending_for_channel(&conn, "qq").unwrap().is_some());
        assert!(next_pending_for_channel(&conn, "wechat").unwrap().is_none());
        assign_legacy_deliveries(&conn, &["wechat".into(), "telegram".into()]).unwrap();
        assert!(next_pending_for_channel(&conn, "wechat").unwrap().is_none());
        assert!(next_pending_for_channel(&conn, "telegram")
            .unwrap()
            .is_none());
        assert_eq!(
            conn.query_row("SELECT COUNT(*) FROM reminder_deliveries", [], |row| row
                .get::<_, i64>(0))
                .unwrap(),
            1
        );
    }

    #[test]
    /// 验证无账户时取消的旧提醒，即使后续分配给新启用渠道也不恢复发送。
    fn legacy_rows_retired_without_an_account_are_not_revived_on_later_enable() {
        let conn = queued_channels(&[]);
        enqueue_reminder(&conn, "multi-task", "2026-12-04T09:00").unwrap();
        assign_legacy_deliveries(&conn, &[]).unwrap();
        assign_legacy_deliveries(&conn, &["wechat".into()]).unwrap();
        assert!(next_pending_for_channel(&conn, "wechat").unwrap().is_none());
        assert_eq!(
            conn.query_row(
                "SELECT status FROM reminder_deliveries WHERE channel = 'wechat'",
                [],
                |row| row.get::<_, String>(0)
            )
            .unwrap(),
            "cancelled"
        );
    }

    #[test]
    /// 验证旧队列与已有已接受渠道记录冲突时保留成功状态，迁移后不重复发送。
    fn legacy_assignment_preserves_accepted_state_and_existing_channel_rows() {
        let conn = queued_channels(&["qq"]);
        let qq = next_pending_for_channel(&conn, "qq").unwrap().unwrap();
        record_delivery_result(&conn, &qq, Ok(())).unwrap();
        enqueue_reminder(&conn, "multi-task", "2026-12-04T09:00").unwrap();
        assign_legacy_deliveries(&conn, &["qq".into()]).unwrap();
        assert!(next_pending_for_channel(&conn, "qq").unwrap().is_none());
        assert_eq!(
            conn.query_row(
                "SELECT COUNT(*) FROM reminder_deliveries WHERE status = 'accepted'",
                [],
                |row| row.get::<_, i64>(0)
            )
            .unwrap(),
            1
        );
    }

    #[test]
    /// 验证旧记录已接受时优先覆盖冲突的待发送行，并保留接受时间以防重复发送。
    fn accepted_legacy_delivery_wins_a_conflicting_pending_channel_row() {
        let conn = queued_channels(&["qq"]);
        enqueue_reminder(&conn, "multi-task", "2026-12-04T09:00").unwrap();
        let legacy = next_pending(&conn).unwrap().unwrap();
        record_delivery_result(&conn, &legacy, Ok(())).unwrap();
        assign_legacy_deliveries(&conn, &["qq".into()]).unwrap();
        assert!(next_pending_for_channel(&conn, "qq").unwrap().is_none());
        let accepted: (i64, bool) = conn
            .query_row(
                "SELECT COUNT(*), accepted_at IS NOT NULL FROM reminder_deliveries
             WHERE channel = 'qq' AND status = 'accepted'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .unwrap();
        assert_eq!(accepted, (1, true));
    }

    #[test]
    /// 验证 DPAPI 输出不同于合成明文，且当前 Windows 用户可以完整解密还原。
    fn notification_credentials_are_encrypted_for_the_windows_user() {
        let plain = b"synthetic-notification-secret";
        let encrypted = protect(plain).unwrap();
        assert_ne!(encrypted, plain);
        assert_eq!(unprotect(&encrypted).unwrap(), plain);
    }
}
