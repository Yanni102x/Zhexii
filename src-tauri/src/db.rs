use rusqlite::{params, Connection};
use std::collections::HashSet;
use std::path::{Path, PathBuf};

/// 数据库文件位置，供前端展示与「打开数据目录」使用。
pub struct DbPath(pub PathBuf);

/// 附件目录（数据目录下的 `files/`）。
pub struct FilesDir(pub PathBuf);

/// 迁移脚本按顺序执行，`PRAGMA user_version` 记录已到达的版本号。
const MIGRATIONS: &[&str] = &[
    include_str!("../migrations/001_init.sql"),
    include_str!("../migrations/002_reminder.sql"),
    include_str!("../migrations/003_attachments.sql"),
    include_str!("../migrations/004_attachment_tombstone.sql"),
];

/// 软删除数据保留天数
const TRASH_RETENTION_DAYS: i64 = 30;

pub fn files_dir(db_path: &Path) -> PathBuf {
    db_path
        .parent()
        .unwrap_or_else(|| Path::new("."))
        .join("files")
}

pub fn open(path: &Path) -> rusqlite::Result<Connection> {
    let conn = Connection::open(path)?;
    conn.pragma_update(None, "journal_mode", "WAL")?;
    conn.pragma_update(None, "synchronous", "NORMAL")?;
    conn.pragma_update(None, "foreign_keys", "ON")?;
    conn.pragma_update(None, "temp_store", "MEMORY")?;
    conn.busy_timeout(std::time::Duration::from_secs(5))?;

    migrate(&conn)?;
    seed(&conn)?;
    prune(&conn)?;
    sweep_files(&conn, &files_dir(path));
    Ok(conn)
}

fn migrate(conn: &Connection) -> rusqlite::Result<()> {
    let mut version: i64 = conn.query_row("PRAGMA user_version", [], |r| r.get(0))?;
    for (idx, script) in MIGRATIONS.iter().enumerate() {
        let target = idx as i64 + 1;
        if version < target {
            conn.execute_batch(script)?;
            version = target;
            conn.pragma_update(None, "user_version", version)?;
        }
    }
    Ok(())
}

const ONBOARDING_MARKER: &str = "onboarding.v1.initialized";
const ONBOARDING_TASKS: &[(&str, &str, &str)] = &[
    (
        "onboarding-v1-complete",
        "试试完成任务与拆分步骤",
        "点击这条任务打开详情，依次勾选下面的演示步骤；也可以添加自己的步骤。最后点击任务左侧的圆圈完成任务；需要恢复时，在已完成任务中再次点击圆圈。这些引导任务可随时删除。",
    ),
    (
        "onboarding-v1-my-day",
        "用「我的一天」安排今天",
        "每天从清单中挑几件事，在任务详情中选择「添加到我的一天」。我的一天每天重置，未完成的任务仍保留在原清单中，不会被删除；第二天需要时再加入。这三条引导已加入今天，其余两条可在「任务」清单查看。",
    ),
    (
        "onboarding-v1-plan",
        "按需使用重要、日期提醒和重复",
        "点击任务旁的星标可标为重要；打开详情，按需设置截止日期、提醒和重复。截止日期用来规划，想收到通知时再设置提醒；例行事项可选择每天或每周重复。这些引导没有设置截止日期、提醒或重复，不会打扰你。",
    ),
    #[cfg(desktop)]
    (
        "onboarding-v1-capture",
        "按 Ctrl+Alt+N 快速捕获想法",
        "应用运行时按 Ctrl+Alt+N 打开快速捕获窗口，输入一条任务后按 Enter 保存。打开「设置 → 快捷键」，可以集中查看或修改快速捕获与应用内快捷键；若组合键冲突，请在这里换一个。",
    ),
    #[cfg(mobile)]
    (
        "onboarding-v1-capture",
        "轻点右下角的 +，记下一个想法",
        "点击右下角的加号，写下任务标题，也可以选择清单、日期和重要标记。点「添加任务」即可保存；之后轻点任务标题，随时补充步骤和备注。安卓返回键会先关闭当前面板。",
    ),
    #[cfg(desktop)]
    (
        "onboarding-v1-appearance-backup",
        "试试宣纸主题，并导出一份备份",
        "打开「设置 → 外观」，在主题中选择「宣纸」，也可以继续跟随系统。进入「设置 → 数据」，点击「导出备份」并自行选择保存位置；需要恢复时使用「导入备份」。导入会替换当前数据，操作前请先导出当前备份。",
    ),
    #[cfg(mobile)]
    (
        "onboarding-v1-appearance-backup",
        "选一个喜欢的主题，让待办随身同步",
        "点击右上角打开设置，可选择浅色、深色、宣纸或跟随系统，也能按需配置 WebDAV、GitHub 或 S3，与电脑上的任务同步。当前版本的提醒和自动同步需要应用保持运行；系统挂起或关闭应用后，不保证提醒送达。",
    ),
];

/// 默认清单与首次引导一起提交；清空任务或清单后也不重新发送引导。
fn seed(conn: &Connection) -> rusqlite::Result<()> {
    let tx = rusqlite::Transaction::new_unchecked(conn, rusqlite::TransactionBehavior::Immediate)?;
    // 首次启动缺少偏好时跟随系统；已选主题绝不在升级时被覆盖。
    tx.execute(
        "INSERT OR IGNORE INTO settings (key, value) VALUES ('theme', 'system')",
        [],
    )?;
    let existing: i64 = tx.query_row("SELECT COUNT(*) FROM lists", [], |r| r.get(0))?;
    if existing == 0 {
        let first_run: bool = tx.query_row(
            "SELECT NOT EXISTS (SELECT 1 FROM tasks)
                AND NOT EXISTS (SELECT 1 FROM settings WHERE key = ?1)",
            params![ONBOARDING_MARKER],
            |r| r.get(0),
        )?;
        let list_id = new_id();
        tx.execute(
            "INSERT INTO lists (id, name, emoji, color, group_id, is_default, sort_order,
                                created_at, updated_at, deleted_at)
             VALUES (?1, '任务', '📋', 'red', NULL, 1, 1.0,
                     strftime('%Y-%m-%dT%H:%M:%SZ','now'),
                     strftime('%Y-%m-%dT%H:%M:%SZ','now'), NULL)",
            params![list_id],
        )?;
        if first_run {
            // 我的一天使用本地日历日期，与前端保持一致；时间戳仍保存 UTC。
            let today = chrono::Local::now().format("%Y-%m-%d").to_string();
            for (index, (id, title, note)) in ONBOARDING_TASKS.iter().enumerate() {
                let my_day_date = (index < 3).then_some(today.as_str());
                tx.execute(
                    "INSERT INTO tasks (id, list_id, title, note, my_day_date, my_day_order,
                                        sort_order, created_at, updated_at)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7,
                             strftime('%Y-%m-%dT%H:%M:%SZ','now'),
                             strftime('%Y-%m-%dT%H:%M:%SZ','now'))",
                    params![
                        id,
                        list_id,
                        title,
                        note,
                        my_day_date,
                        if index < 3 { (index + 1) as f64 } else { 0.0 },
                        (index + 1) as f64,
                    ],
                )?;
            }
            for (index, title) in [
                "点击任务标题，查看详情和备注",
                "勾选这个步骤，试试逐步完成",
                "点击任务左侧圆圈，完成整条任务",
            ]
            .iter()
            .enumerate()
            {
                tx.execute(
                    "INSERT INTO steps (id, task_id, title, sort_order, created_at)
                     VALUES (?1, ?2, ?3, ?4, strftime('%Y-%m-%dT%H:%M:%SZ','now'))",
                    params![
                        format!("onboarding-v1-complete-step-{}", index + 1),
                        ONBOARDING_TASKS[0].0,
                        title,
                        (index + 1) as f64,
                    ],
                )?;
            }
        }
    }
    // 旧库也记为已初始化，防止之后清空清单再启动时意外补发教程。
    tx.execute(
        "INSERT OR IGNORE INTO settings (key, value) VALUES (?1, '1')",
        params![ONBOARDING_MARKER],
    )?;
    tx.commit()
}

/// 清掉过期软删数据（任务、清单各自的 30 天窗口）。
fn prune(conn: &Connection) -> rusqlite::Result<()> {
    let cutoff = format!("-{} days", TRASH_RETENTION_DAYS);
    conn.execute(
        "DELETE FROM tasks WHERE deleted_at IS NOT NULL
           AND deleted_at < strftime('%Y-%m-%dT%H:%M:%SZ','now',?1)",
        params![cutoff],
    )?;
    conn.execute(
        "DELETE FROM lists WHERE deleted_at IS NOT NULL
           AND deleted_at < strftime('%Y-%m-%dT%H:%M:%SZ','now',?1)",
        params![cutoff],
    )?;
    Ok(())
}

/// 删任务靠外键清记录，但磁盘上的副本不会自己消失；启动时按记录扫一遍。
fn sweep_files(conn: &Connection, dir: &Path) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    let mut keep: HashSet<String> = HashSet::new();
    if let Ok(mut stmt) = conn.prepare("SELECT rel_path FROM attachments") {
        if let Ok(rows) = stmt.query_map([], |r| r.get::<_, String>(0)) {
            for row in rows.flatten() {
                keep.insert(row);
            }
        }
    }
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        if !keep.contains(&name) {
            let _ = std::fs::remove_file(entry.path());
        }
    }
}

/// 附件元数据只允许 files/ 下的单个文件名，不允许远端路径逃出数据目录。
pub(crate) fn attachment_file_path(dir: &Path, rel: &str) -> Result<PathBuf, String> {
    if rel.is_empty() || matches!(rel, "." | "..") || rel.contains(['/', '\\', ':', '\0']) {
        return Err("附件文件名不合法".into());
    }
    Ok(dir.join(rel))
}

/// 旧数据可能精确到秒，新数据精确到毫秒；不能直接按字符串比较 ISO 时间。
pub(crate) fn compare_timestamps(a: &str, b: &str) -> std::cmp::Ordering {
    match (
        chrono::DateTime::parse_from_rfc3339(a),
        chrono::DateTime::parse_from_rfc3339(b),
    ) {
        (Ok(a), Ok(b)) => a.cmp(&b),
        _ => a.cmp(b),
    }
}

/// 本地修改必须严格晚于已有记录，包含同一毫秒内的删除/撤销。
pub(crate) fn next_timestamp<'a>(previous: impl IntoIterator<Item = &'a str>) -> String {
    let mut next = chrono::Utc::now();
    for stamp in previous {
        if let Ok(at) = chrono::DateTime::parse_from_rfc3339(stamp) {
            if let Some(after) = at
                .with_timezone(&chrono::Utc)
                .checked_add_signed(chrono::Duration::milliseconds(1))
            {
                next = next.max(after);
            }
        }
    }
    next.to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

#[cfg(test)]
pub(crate) fn test_connection() -> Connection {
    let conn = Connection::open_in_memory().unwrap();
    conn.pragma_update(None, "foreign_keys", "ON").unwrap();
    migrate(&conn).unwrap();
    conn
}

pub fn new_id() -> String {
    uuid::Uuid::new_v4().to_string()
}

pub fn schema_version(conn: &Connection) -> rusqlite::Result<i64> {
    conn.query_row("PRAGMA user_version", [], |r| r.get(0))
}

#[cfg(desktop)]
pub(crate) fn current_schema_version() -> i64 {
    MIGRATIONS.len() as i64
}

#[cfg(test)]
mod tests {
    use super::*;

    fn count(conn: &Connection, sql: &str) -> i64 {
        conn.query_row(sql, [], |row| row.get(0)).unwrap()
    }

    fn assert_foreign_keys_valid(conn: &Connection) {
        assert_eq!(count(conn, "PRAGMA foreign_keys"), 1);
        assert_eq!(
            count(conn, "SELECT COUNT(*) FROM pragma_foreign_key_check"),
            0
        );
    }

    #[test]
    fn first_run_seeds_five_tasks_steps_and_three_in_local_my_day() {
        let conn = test_connection();
        let before = chrono::Local::now().format("%Y-%m-%d").to_string();
        seed(&conn).unwrap();
        let after = chrono::Local::now().format("%Y-%m-%d").to_string();

        assert_eq!(count(&conn, "SELECT COUNT(*) FROM lists"), 1);
        let list_id: String = conn
            .query_row(
                "SELECT id FROM lists WHERE is_default = 1 AND deleted_at IS NULL",
                [],
                |row| row.get(0),
            )
            .unwrap();
        let tasks = conn
            .prepare(
                "SELECT id, list_id, title, note, my_day_date, my_day_order, sort_order
                   FROM tasks ORDER BY sort_order",
            )
            .unwrap()
            .query_map([], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, String>(3)?,
                    row.get::<_, Option<String>>(4)?,
                    row.get::<_, f64>(5)?,
                    row.get::<_, f64>(6)?,
                ))
            })
            .unwrap()
            .collect::<rusqlite::Result<Vec<_>>>()
            .unwrap();
        assert_eq!(tasks.len(), 5);
        let seeded_day = tasks[0].4.as_deref().unwrap();
        assert!(seeded_day == before || seeded_day == after);
        for (index, task) in tasks.iter().enumerate() {
            let (id, title, note) = ONBOARDING_TASKS[index];
            assert_eq!(task.0, id);
            assert_eq!(task.1, list_id);
            assert_eq!(task.2, title);
            assert_eq!(task.3, note);
            assert!(!task.3.trim().is_empty());
            assert_eq!(task.6, (index + 1) as f64);
            if index < 3 {
                assert_eq!(task.4.as_deref(), Some(seeded_day));
                assert_eq!(task.5, (index + 1) as f64);
            } else {
                assert_eq!(task.4, None);
                assert_eq!(task.5, 0.0);
            }
        }
        assert_eq!(
            count(
                &conn,
                "SELECT COUNT(*) FROM tasks
                  WHERE due_date IS NULL AND reminder_at IS NULL AND repeat_rule IS NULL
                    AND reminder_fired_at IS NULL AND completed_at IS NULL AND deleted_at IS NULL",
            ),
            5
        );
        let steps = conn
            .prepare("SELECT task_id, title, sort_order FROM steps ORDER BY sort_order")
            .unwrap()
            .query_map([], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, f64>(2)?,
                ))
            })
            .unwrap()
            .collect::<rusqlite::Result<Vec<_>>>()
            .unwrap();
        assert_eq!(steps.len(), 3);
        for (index, (task_id, title, order)) in steps.iter().enumerate() {
            assert_eq!(task_id, ONBOARDING_TASKS[0].0);
            assert!(!title.trim().is_empty());
            assert_eq!(*order, (index + 1) as f64);
        }
        assert_eq!(
            count(
                &conn,
                "SELECT COUNT(*) FROM steps WHERE completed_at IS NULL"
            ),
            3
        );
        assert_foreign_keys_valid(&conn);
    }

    #[test]
    fn seeding_twice_preserves_existing_tutorial_content_and_order() {
        let conn = test_connection();
        seed(&conn).unwrap();
        conn.execute(
            "UPDATE tasks SET title = '已编辑的教程', my_day_date = '2000-01-01',
                              my_day_order = 9, updated_at = '2000-01-01T00:00:00Z'
              WHERE id = ?1",
            params![ONBOARDING_TASKS[0].0],
        )
        .unwrap();
        seed(&conn).unwrap();
        assert_eq!(count(&conn, "SELECT COUNT(*) FROM lists"), 1);
        assert_eq!(count(&conn, "SELECT COUNT(*) FROM tasks"), 5);
        assert_eq!(count(&conn, "SELECT COUNT(*) FROM steps"), 3);
        assert_eq!(
            count(
                &conn,
                "SELECT COUNT(*) FROM tasks WHERE title = '已编辑的教程'
                  AND my_day_date = '2000-01-01' AND my_day_order = 9
                  AND updated_at = '2000-01-01T00:00:00Z'",
            ),
            1
        );
        assert_eq!(
            count(&conn, "SELECT COUNT(*) FROM settings WHERE key = 'onboarding.v1.initialized' AND value = '1'"),
            1
        );
        assert_foreign_keys_valid(&conn);
    }

    #[test]
    fn deleted_tutorials_are_not_restored_on_seed_or_after_pruning() {
        let conn = test_connection();
        seed(&conn).unwrap();
        conn.execute("UPDATE tasks SET deleted_at = '2000-01-01T00:00:00Z'", [])
            .unwrap();
        seed(&conn).unwrap();
        assert_eq!(count(&conn, "SELECT COUNT(*) FROM tasks"), 5);
        assert_eq!(
            count(&conn, "SELECT COUNT(*) FROM tasks WHERE deleted_at IS NULL"),
            0
        );
        prune(&conn).unwrap();
        seed(&conn).unwrap();
        assert_eq!(count(&conn, "SELECT COUNT(*) FROM tasks"), 0);
        assert_eq!(count(&conn, "SELECT COUNT(*) FROM steps"), 0);
        assert_foreign_keys_valid(&conn);
    }

    #[test]
    fn clearing_tasks_or_lists_does_not_recreate_tutorials() {
        for clear in [
            "DELETE FROM tasks",
            "DELETE FROM lists",
            "DELETE FROM steps; DELETE FROM tasks; DELETE FROM lists; DELETE FROM list_groups;",
        ] {
            let conn = test_connection();
            seed(&conn).unwrap();
            conn.execute_batch(clear).unwrap();
            seed(&conn).unwrap();
            seed(&conn).unwrap();
            assert_eq!(count(&conn, "SELECT COUNT(*) FROM lists"), 1, "{clear}");
            assert_eq!(count(&conn, "SELECT COUNT(*) FROM tasks"), 0, "{clear}");
            assert_eq!(count(&conn, "SELECT COUNT(*) FROM steps"), 0, "{clear}");
            assert_foreign_keys_valid(&conn);
        }
    }

    #[test]
    fn existing_empty_list_skips_onboarding_and_keeps_theme_even_after_clear() {
        for deleted_at in [None, Some("2000-01-01T00:00:00Z")] {
            let conn = test_connection();
            conn.execute(
                "INSERT INTO lists (id, name, is_default, created_at, updated_at, deleted_at)
                 VALUES ('existing-list', '已有清单', 1,
                         '2000-01-01T00:00:00Z', '2000-01-01T00:00:00Z', ?1)",
                params![deleted_at],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO settings (key, value) VALUES ('theme', 'paper')",
                [],
            )
            .unwrap();
            seed(&conn).unwrap();
            assert_eq!(
                count(
                    &conn,
                    "SELECT COUNT(*) FROM lists WHERE id = 'existing-list'"
                ),
                1
            );
            assert_eq!(count(&conn, "SELECT COUNT(*) FROM tasks"), 0);
            assert_eq!(count(&conn, "SELECT COUNT(*) FROM steps"), 0);
            conn.execute("DELETE FROM lists", []).unwrap();
            seed(&conn).unwrap();
            assert_eq!(count(&conn, "SELECT COUNT(*) FROM lists"), 1);
            assert_eq!(count(&conn, "SELECT COUNT(*) FROM tasks"), 0);
            assert_eq!(
                count(
                    &conn,
                    "SELECT COUNT(*) FROM settings WHERE key = 'theme' AND value = 'paper'"
                ),
                1
            );
            assert_foreign_keys_valid(&conn);
        }
    }

    #[test]
    fn seed_rolls_back_everything_if_tasks_steps_or_marker_fail() {
        for table in ["tasks", "steps", "settings"] {
            let conn = test_connection();
            let condition = if table == "settings" {
                "WHEN NEW.key = 'onboarding.v1.initialized'"
            } else {
                ""
            };
            conn.execute_batch(&format!(
                "CREATE TEMP TRIGGER reject_seed BEFORE INSERT ON {table} {condition}
                 BEGIN SELECT RAISE(ABORT, 'seed rejected for test'); END;"
            ))
            .unwrap();
            assert!(seed(&conn).is_err(), "{table}");
            for table in ["lists", "tasks", "steps", "settings"] {
                assert_eq!(
                    count(&conn, &format!("SELECT COUNT(*) FROM {table}")),
                    0,
                    "{table}"
                );
            }
            assert!(conn.is_autocommit());
            conn.execute_batch("DROP TRIGGER reject_seed").unwrap();
            seed(&conn).unwrap();
            assert_eq!(count(&conn, "SELECT COUNT(*) FROM tasks"), 5);
            assert_eq!(count(&conn, "SELECT COUNT(*) FROM steps"), 3);
            assert_foreign_keys_valid(&conn);
        }
    }

    #[test]
    fn first_run_follows_system_and_reopening_preserves_user_theme() {
        let conn = test_connection();
        seed(&conn).unwrap();
        let theme = || {
            conn.query_row(
                "SELECT value FROM settings WHERE key = 'theme'",
                [],
                |row| row.get::<_, String>(0),
            )
            .unwrap()
        };
        assert_eq!(theme(), "system");
        conn.execute(
            "UPDATE settings SET value = 'paper' WHERE key = 'theme'",
            [],
        )
        .unwrap();
        seed(&conn).unwrap();
        assert_eq!(theme(), "paper");
        let lists: i64 = conn
            .query_row("SELECT COUNT(*) FROM lists", [], |row| row.get(0))
            .unwrap();
        assert_eq!(lists, 1);
    }
}
