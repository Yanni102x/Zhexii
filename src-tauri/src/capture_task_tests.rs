use super::*;
use rusqlite::params;

/// 创建含两个活动清单的内存库，为捕获目标与跨清单排序测试提供数据。
fn connection() -> Connection {
    let conn = crate::db::test_connection();
    for id in ["inbox", "other"] {
        conn.execute(
            "INSERT INTO lists (id, name, sort_order, created_at, updated_at)
             VALUES (?1, ?1, 1, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')",
            [id],
        )
        .unwrap();
    }
    conn
}

/// 返回测试库中全部任务数量，包含已完成或已软删除的记录。
fn count(conn: &Connection) -> i64 {
    conn.query_row("SELECT COUNT(*) FROM tasks", [], |row| row.get(0))
        .unwrap()
}

/// 比较任务的完整 JSON 表示，验证幂等回读没有改变任何字段。
fn assert_same(actual: &Task, expected: &Task) {
    assert_eq!(
        serde_json::to_value(actual).unwrap(),
        serde_json::to_value(expected).unwrap()
    );
}

/// 验证单行捕获去除标题空白、填全默认字段，并持久化 UTC 毫秒时间。
#[test]
fn capture_create_single_line_has_complete_defaults_and_utc_milliseconds() {
    let mut conn = connection();
    let before = chrono::Utc::now().timestamp_millis();
    let task = create_captured_task(&mut conn, "task", "inbox", "  买牛奶  ", false).unwrap();
    let after = chrono::Utc::now().timestamp_millis();
    assert_eq!(task.id, "task");
    assert_eq!(task.list_id, "inbox");
    assert_eq!(task.title, "买牛奶");
    assert_eq!(task.note, "");
    assert!(!task.is_important);
    assert!(task.due_date.is_none());
    assert!(task.reminder_at.is_none());
    assert!(task.repeat_rule.is_none());
    assert!(task.my_day_date.is_none());
    assert_eq!(task.my_day_order, 0.0);
    assert!(task.completed_at.is_none());
    assert!(task.series_id.is_none());
    assert_eq!(task.sort_order, 1.0);
    assert!(task.flag_source.is_none());
    assert!(task.deleted_at.is_none());
    assert_eq!(task.created_at, task.updated_at);
    let at = chrono::DateTime::parse_from_rfc3339(&task.created_at).unwrap();
    assert!((before..=after).contains(&at.timestamp_millis()));
    assert_eq!(
        task.created_at,
        at.to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
    );
    assert!(conn.is_autocommit());
    assert_same(&captured_task(&conn, "task").unwrap().unwrap(), &task);
}

/// 验证多行捕获以首行为标题，裁去备注边缘空白并保留内部换行和缩进。
#[test]
fn capture_create_multiline_trims_edges_and_preserves_note_lines() {
    let mut conn = connection();
    let task = create_captured_task(
        &mut conn,
        "task",
        "inbox",
        "  标题  \r\n  第一段\r\n\r\n  第二段  \r\n ",
        false,
    )
    .unwrap();
    assert_eq!(task.title, "标题");
    assert_eq!(task.note, "第一段\r\n\r\n  第二段");
}

/// 验证加入我的一天使用本地日历日期，并分配当天首个排序位置。
#[test]
fn capture_create_my_day_uses_local_date() {
    let mut conn = connection();
    let before = chrono::Local::now().format("%Y-%m-%d").to_string();
    let task = create_captured_task(&mut conn, "task", "inbox", "今天做", true).unwrap();
    let after = chrono::Local::now().format("%Y-%m-%d").to_string();
    assert!([Some(before), Some(after)].contains(&task.my_day_date));
    assert_eq!(task.my_day_order, 1.0);
}

/// 验证清单排序仅基于目标清单，最大值包含保留的已完成和软删除任务。
#[test]
fn capture_create_sort_order_uses_target_list_max_including_retained_tasks() {
    let mut conn = connection();
    create_captured_task(&mut conn, "first", "inbox", "first", false).unwrap();
    create_captured_task(&mut conn, "other-list", "other", "other", false).unwrap();
    conn.execute(
        "UPDATE tasks SET sort_order = CASE id WHEN 'first' THEN 7.5 ELSE 100 END,
                          completed_at = '2026-01-01T00:00:00.000Z',
                          deleted_at = '2026-01-01T00:00:00.000Z'",
        [],
    )
    .unwrap();
    let task = create_captured_task(&mut conn, "task", "inbox", "new", false).unwrap();
    let next = create_captured_task(&mut conn, "next", "inbox", "next", false).unwrap();
    assert_eq!(task.sort_order, 8.5);
    assert_eq!(next.sort_order, 9.5);
}

/// 验证我的一天排序跨清单共享但按日期区分，未加入时不分配当天排序。
#[test]
fn capture_create_my_day_order_is_global_and_ignores_other_dates() {
    let mut conn = connection();
    create_captured_task(&mut conn, "today", "other", "today", true).unwrap();
    create_captured_task(&mut conn, "past", "inbox", "past", false).unwrap();
    create_captured_task(&mut conn, "undated", "inbox", "undated", false).unwrap();
    conn.execute(
        "UPDATE tasks SET my_day_order = CASE id WHEN 'today' THEN 12.5 ELSE 100 END,
                          my_day_date = CASE id
                              WHEN 'today' THEN ?1 WHEN 'past' THEN '2000-01-01' ELSE NULL END",
        [chrono::Local::now().format("%Y-%m-%d").to_string()],
    )
    .unwrap();
    let task = create_captured_task(&mut conn, "task", "inbox", "new", true).unwrap();
    assert_eq!(task.sort_order, 3.0);
    assert_eq!(task.my_day_order, 13.5);
    let unassigned = create_captured_task(&mut conn, "no-day", "inbox", "later", false).unwrap();
    assert!(unassigned.my_day_date.is_none());
    assert_eq!(unassigned.my_day_order, 0.0);
}

/// 验证空、缺失或已删除目标清单均拒绝捕获，且不留下任务或未结束事务。
#[test]
fn capture_create_invalid_or_deleted_list_never_writes() {
    let mut conn = connection();
    conn.execute(
        "UPDATE lists SET deleted_at = '2026-01-01T00:00:00.000Z' WHERE id = 'other'",
        [],
    )
    .unwrap();
    for list_id in ["", "missing", "other"] {
        assert!(create_captured_task(&mut conn, "task", list_id, "valid", true).is_err());
        assert_eq!(count(&conn), 0);
        assert!(conn.is_autocommit());
    }
}

/// 验证空任务 ID 或空首行标题会在写入前被拒绝，即使备注非空也不创建任务。
#[test]
fn capture_create_empty_id_or_first_line_never_writes() {
    let mut conn = connection();
    for (id, text) in [
        ("", "title"),
        (" \t\r\n", "title"),
        ("task", ""),
        ("task", "  \t"),
        ("task", "\nnonempty note"),
        ("task", " \r\nnonempty note"),
    ] {
        assert!(create_captured_task(&mut conn, id, "inbox", text, false).is_err());
        assert_eq!(count(&conn), 0);
        assert!(conn.is_autocommit());
    }
}

/// 验证相同 ID 和规范化载荷的重复捕获返回原任务，不发生额外写入。
#[test]
fn capture_create_same_id_and_normalized_payload_is_idempotent() {
    let mut conn = connection();
    for my_day in [false, true] {
        let id = if my_day { "day" } else { "plain" };
        let original =
            create_captured_task(&mut conn, id, "inbox", " title \n note ", my_day).unwrap();
        let writes = conn.total_changes();
        for _ in 0..2 {
            let retry =
                create_captured_task(&mut conn, id, "inbox", "title\nnote", my_day).unwrap();
            assert_same(&retry, &original);
            assert_eq!(conn.total_changes(), writes);
        }
    }
    assert_eq!(count(&conn), 2);
}

/// 验证同 ID 的清单、标题、备注或我的一天标记冲突会报错且保留原记录。
#[test]
fn capture_create_conflicting_payload_does_not_overwrite() {
    let mut conn = connection();
    let original = create_captured_task(&mut conn, "task", "inbox", "title\nnote", false).unwrap();
    let writes = conn.total_changes();
    for (list_id, text, my_day) in [
        ("other", "title\nnote", false),
        ("inbox", "changed\nnote", false),
        ("inbox", "title\nchanged", false),
        ("inbox", "title\nnote", true),
    ] {
        assert!(create_captured_task(&mut conn, "task", list_id, text, my_day).is_err());
        assert_same(&captured_task(&conn, "task").unwrap().unwrap(), &original);
        assert_eq!(count(&conn), 1);
        assert_eq!(conn.total_changes(), writes);
        assert!(conn.is_autocommit());
    }
    create_captured_task(&mut conn, "day", "inbox", "day", true).unwrap();
    assert!(create_captured_task(&mut conn, "day", "inbox", "day", false).is_err());
}

/// 验证幂等重试保留已有任务的完成、删除、排序及历史我的一天日期等元数据。
#[test]
fn capture_create_retry_preserves_existing_metadata_and_previous_my_day_date() {
    let mut conn = connection();
    create_captured_task(&mut conn, "task", "inbox", "title", true).unwrap();
    conn.execute(
        "UPDATE tasks SET is_important = 1, my_day_date = '2000-01-01', my_day_order = 42.5,
                          sort_order = 8.5, completed_at = '2026-01-01T00:00:00.000Z',
                          deleted_at = '2026-01-02T00:00:00.000Z',
                          updated_at = '2026-01-02T00:00:00.001Z' WHERE id = 'task'",
        [],
    )
    .unwrap();
    let original = captured_task(&conn, "task").unwrap().unwrap();
    let writes = conn.total_changes();
    let retry = create_captured_task(&mut conn, "task", "inbox", "title", true).unwrap();
    assert_same(&retry, &original);
    assert_eq!(conn.total_changes(), writes);
}

/// 验证捕获已提交，后续事务回滚不影响它，复制到独立内存连接后可回读完整任务。
#[test]
fn capture_create_commits_full_task_visible_to_another_memory_connection() {
    let mut conn = connection();
    let mut observer = Connection::open_in_memory().unwrap();
    {
        let backup = rusqlite::backup::Backup::new(&conn, &mut observer).unwrap();
        backup
            .run_to_completion(5, std::time::Duration::ZERO, None)
            .unwrap();
    }
    let task = create_captured_task(&mut conn, "task", "inbox", "title\nnote", true).unwrap();
    assert!(conn.is_autocommit());
    // 已提交的数据可独立复制、回读；回滚后续事务不会撤销此次捕获。
    conn.execute_batch("BEGIN; UPDATE tasks SET title = 'uncommitted'; ROLLBACK;")
        .unwrap();
    {
        let backup = rusqlite::backup::Backup::new(&conn, &mut observer).unwrap();
        backup
            .run_to_completion(5, std::time::Duration::ZERO, None)
            .unwrap();
    }
    drop(conn);
    assert_same(&captured_task(&observer, "task").unwrap().unwrap(), &task);
    assert_eq!(count(&observer), 1);
}

/// 验证捕获保持外键有效，拒绝不存在的目标清单，硬删除清单会级联删除任务。
#[test]
fn capture_create_preserves_foreign_keys_and_list_cascade() {
    let mut conn = connection();
    create_captured_task(&mut conn, "task", "inbox", "title", false).unwrap();
    assert_eq!(
        conn.query_row("PRAGMA foreign_keys", [], |row| row.get::<_, i64>(0))
            .unwrap(),
        1
    );
    assert_eq!(
        conn.query_row("SELECT COUNT(*) FROM pragma_foreign_key_check", [], |row| {
            row.get::<_, i64>(0)
        })
        .unwrap(),
        0
    );
    assert!(conn
        .execute(
            "UPDATE tasks SET list_id = ?1 WHERE id = ?2",
            params!["missing", "task"]
        )
        .is_err());
    assert_eq!(
        captured_task(&conn, "task").unwrap().unwrap().list_id,
        "inbox"
    );
    conn.execute("DELETE FROM lists WHERE id = 'inbox'", [])
        .unwrap();
    assert_eq!(count(&conn), 0);
}

/// 注入捕获写入失败，验证事务回滚，并在移除故障后从正确排序位置重试成功。
#[test]
fn capture_create_write_failure_rolls_back_and_retry_can_succeed() {
    let mut conn = connection();
    conn.execute_batch(
        "CREATE TRIGGER capture_fail AFTER INSERT ON tasks
         BEGIN SELECT RAISE(ABORT, 'test write failure'); END;",
    )
    .unwrap();
    assert!(create_captured_task(&mut conn, "task", "inbox", "title", true).is_err());
    assert_eq!(count(&conn), 0);
    assert!(conn.is_autocommit());
    conn.execute_batch("DROP TRIGGER capture_fail;").unwrap();
    let task = create_captured_task(&mut conn, "task", "inbox", "title", true).unwrap();
    assert_eq!(task.sort_order, 1.0);
    assert_eq!(task.my_day_order, 1.0);
}

/// 用写后删除触发器制造回读缺失，验证捕获报错并结束回滚事务。
#[test]
fn capture_create_missing_readback_rolls_back() {
    let mut conn = connection();
    conn.execute_batch(
        "CREATE TRIGGER capture_discard AFTER INSERT ON tasks
         BEGIN DELETE FROM tasks WHERE id = NEW.id; END;",
    )
    .unwrap();
    assert!(create_captured_task(&mut conn, "task", "inbox", "title", false).is_err());
    assert_eq!(count(&conn), 0);
    assert!(conn.is_autocommit());
}
