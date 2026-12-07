use super::*;
use crate::db::{compare_timestamps, test_connection};
use crate::models::Snapshot;
use crate::sync::{merge, read_local};

/// 创建含默认清单和单条任务的内存库，为命令持久化行为提供固定数据。
fn fixture() -> Connection {
    let c = test_connection();
    c.execute_batch(
        "INSERT INTO lists (id, name, is_default, created_at, updated_at)
         VALUES ('list', '任务', 1, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
         INSERT INTO tasks (id, list_id, title, created_at, updated_at)
         VALUES ('task', 'list', 'task', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');",
    )
    .unwrap();
    c
}

/// 构造归属于固定测试任务的未完成步骤。
fn step() -> Step {
    Step {
        id: "step".into(),
        task_id: "task".into(),
        title: "step".into(),
        completed_at: None,
        sort_order: 1.0,
        created_at: "2026-01-01T00:00:00Z".into(),
    }
}

/// 为清单删除测试添加候补清单，满足至少保留一个活动清单的约束。
fn add_deletion_fallback(c: &Connection) {
    c.execute_batch(
        "INSERT INTO lists (id, name, is_default, sort_order, created_at, updated_at)
         VALUES ('list-fallback', 'synthetic fallback', 0, 99,
                 '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');",
    )
    .unwrap();
}

/// 导出备份并去除导出时间，用于比较操作前后业务数据是否完全相同。
fn snapshot_data(c: &Connection) -> serde_json::Value {
    let mut value: serde_json::Value = serde_json::from_str(&export_snapshot(c).unwrap()).unwrap();
    value.as_object_mut().unwrap().remove("exportedAt");
    value
}

/// 验证任务删除、恢复及清单连带删除的递增时间戳能在合并时胜过陈旧远端记录。
#[test]
fn delete_restore_and_list_delete_win_against_stale_remote() {
    let mut c = fixture();
    add_deletion_fallback(&c);
    let stale = read_local(&c, "other").unwrap();
    set_task_deleted(&c, "task", true).unwrap();
    let deleted = read_local(&c, "local").unwrap();
    assert!(compare_timestamps(&deleted.tasks[0].updated_at, &stale.tasks[0].updated_at).is_gt());
    assert!(merge(&stale, &deleted).tasks[0].deleted_at.is_some());
    set_task_deleted(&c, "task", false).unwrap();
    let restored = read_local(&c, "local").unwrap();
    assert!(
        compare_timestamps(&restored.tasks[0].updated_at, &deleted.tasks[0].updated_at).is_gt()
    );
    assert!(merge(&deleted, &restored).tasks[0].deleted_at.is_none());
    delete_list(&mut c, "list").unwrap();
    let deleted_list = read_local(&c, "local").unwrap();
    let merged = merge(&restored, &deleted_list);
    assert!(merged.lists[0].deleted_at.is_some());
    assert!(merged.tasks[0].deleted_at.is_some());
    assert_eq!(
        deleted_list.lists[0].updated_at,
        deleted_list.tasks[0].updated_at
    );
}

/// 验证恢复清单推进时钟并保留步骤和附件，但不恢复此前单独删除的任务；重复恢复无写入。
#[test]
fn list_restore_advances_clock_preserves_children_and_keeps_earlier_deletions() {
    let mut c = fixture();
    add_deletion_fallback(&c);
    replace_steps(&mut c, "task", &[step()]).unwrap();
    c.execute_batch(
        "INSERT INTO tasks (id, list_id, title, created_at, updated_at, deleted_at)
         VALUES ('earlier', 'list', 'deleted earlier', '2026-01-01T00:00:00Z',
                 '2026-01-02T00:00:00Z', '2026-01-02T00:00:00Z');
         INSERT INTO attachments (id, task_id, name, rel_path, created_at)
         VALUES ('file', 'task', 'synthetic file', 'synthetic.txt', '2026-01-01T00:00:00Z');
         UPDATE tasks SET updated_at = '2099-01-01T00:00:00Z' WHERE id = 'task';",
    )
    .unwrap();
    delete_list(&mut c, "list").unwrap();
    let deleted = read_local(&c, "remote").unwrap();
    restore_list(&mut c, "list").unwrap();
    let restored = read_local(&c, "local").unwrap();
    assert!(
        compare_timestamps(&restored.lists[0].updated_at, &deleted.lists[0].updated_at).is_gt()
    );
    let merged = merge(&deleted, &restored);
    assert!(merged.lists[0].deleted_at.is_none());
    let task = merged.tasks.iter().find(|task| task.id == "task").unwrap();
    assert!(task.deleted_at.is_none());
    assert_eq!(task.updated_at, restored.lists[0].updated_at);
    assert!(merged
        .tasks
        .iter()
        .find(|task| task.id == "earlier")
        .unwrap()
        .deleted_at
        .is_some());
    assert_eq!(merged.steps.len(), 1);
    assert_eq!(merged.attachments.len(), 1);
    restore_list(&mut c, "list").unwrap();
    assert_eq!(
        read_local(&c, "local").unwrap().lists[0].updated_at,
        restored.lists[0].updated_at
    );
}

/// 注入子任务恢复失败，验证清单恢复及其时间戳与任务状态一并回滚。
#[test]
fn list_restore_rolls_back_list_when_restoring_a_task_fails() {
    let mut c = fixture();
    add_deletion_fallback(&c);
    delete_list(&mut c, "list").unwrap();
    let before = read_local(&c, "local").unwrap();
    c.execute_batch(
        "CREATE TRIGGER reject_restore BEFORE UPDATE OF deleted_at ON tasks
         WHEN NEW.deleted_at IS NULL BEGIN SELECT RAISE(ABORT, 'synthetic failure'); END;",
    )
    .unwrap();
    assert!(restore_list(&mut c, "list").is_err());
    let after = read_local(&c, "local").unwrap();
    assert_eq!(after.lists[0].deleted_at, before.lists[0].deleted_at);
    assert_eq!(after.lists[0].updated_at, before.lists[0].updated_at);
    assert_eq!(after.tasks[0].deleted_at, before.tasks[0].deleted_at);
}

/// 验证删除默认清单时以新时钟提升候补清单，合并与恢复后仍仅有一个活动默认清单。
#[test]
fn default_list_deletion_promotes_with_a_newer_clock_and_restore_keeps_one_default() {
    let mut c = fixture();
    add_deletion_fallback(&c);
    c.execute(
        "UPDATE lists SET updated_at = '2099-01-01T00:00:00Z' WHERE id = 'list-fallback'",
        [],
    )
    .unwrap();
    let stale = read_local(&c, "stale").unwrap();
    delete_list(&mut c, "list").unwrap();
    let deleted = read_local(&c, "local").unwrap();
    let replacement = deleted
        .lists
        .iter()
        .find(|list| list.id == "list-fallback")
        .unwrap();
    assert!(replacement.is_default);
    assert!(compare_timestamps(&replacement.updated_at, "2099-01-01T00:00:00Z").is_gt());
    let merged = merge(&stale, &deleted);
    assert!(merged
        .lists
        .iter()
        .find(|list| list.id == "list")
        .unwrap()
        .deleted_at
        .is_some());
    assert_eq!(
        merged
            .lists
            .iter()
            .filter(|list| list.deleted_at.is_none() && list.is_default)
            .count(),
        1
    );
    restore_list(&mut c, "list").unwrap();
    let restored = read_local(&c, "local").unwrap();
    assert_eq!(
        restored
            .lists
            .iter()
            .filter(|list| list.deleted_at.is_none() && list.is_default)
            .count(),
        1
    );
    assert!(
        restored
            .lists
            .iter()
            .find(|list| list.id == "list-fallback")
            .unwrap()
            .is_default
    );
    assert!(restored.tasks[0].deleted_at.is_none());
}

/// 验证拒绝删除最后一个清单，且任务、清单及默认标记保持不变。
#[test]
fn last_list_deletion_is_refused_without_touching_tasks_or_default() {
    let mut c = fixture();
    let before = snapshot_data(&c);
    assert!(delete_list(&mut c, "list")
        .unwrap_err()
        .to_string()
        .contains("至少保留一个清单"));
    assert_eq!(snapshot_data(&c), before);
}

/// 注入任务软删除失败，验证默认清单提升与整批清单删除全部回滚。
#[test]
fn failed_default_list_deletion_rolls_back_promotion_and_tasks() {
    let mut c = fixture();
    add_deletion_fallback(&c);
    let before = snapshot_data(&c);
    c.execute_batch(
        "CREATE TRIGGER reject_delete BEFORE UPDATE OF deleted_at ON tasks
         WHEN NEW.deleted_at IS NOT NULL BEGIN SELECT RAISE(ABORT, 'synthetic failure'); END;",
    )
    .unwrap();
    assert!(delete_list(&mut c, "list").is_err());
    assert_eq!(snapshot_data(&c), before);
}

/// 验证陈旧界面只合并用户修改的任务字段，保留已同步内容并推进时钟，也允许显式清空日期。
#[test]
fn stale_local_task_edits_preserve_synced_fields_and_advance_the_clock() {
    let c = fixture();
    let previous = read_local(&c, "local").unwrap().tasks.remove(0);
    let mut remote = previous.clone();
    remote.title = "remote title".into();
    remote.note = "remote note".into();
    remote.due_date = Some("2027-01-01".into());
    remote.updated_at = "2099-01-01T00:00:00Z".into();
    upsert_task(&c, &remote).unwrap();
    let mut edit = previous.clone();
    edit.is_important = true;
    put_task_edit(&c, &edit, Some(&previous)).unwrap();
    let saved = read_local(&c, "local").unwrap().tasks.remove(0);
    assert!(saved.is_important);
    assert_eq!(saved.title, remote.title);
    assert_eq!(saved.note, remote.note);
    assert_eq!(saved.due_date, remote.due_date);
    assert!(compare_timestamps(&saved.updated_at, &remote.updated_at).is_gt());
    let mut cleared = saved.clone();
    cleared.due_date = None;
    put_task_edit(&c, &cleared, Some(&saved)).unwrap();
    assert!(read_local(&c, "local").unwrap().tasks[0].due_date.is_none());
}

/// 验证基于旧版本的本地编辑不能复活已经软删除的任务。
#[test]
fn stale_local_task_edit_does_not_resurrect_a_deleted_task() {
    let c = fixture();
    let previous = read_local(&c, "local").unwrap().tasks.remove(0);
    set_task_deleted(&c, "task", true).unwrap();
    let mut edit = previous.clone();
    edit.is_important = true;
    assert!(put_task_edit(&c, &edit, Some(&previous)).is_err());
    assert!(read_local(&c, "local").unwrap().tasks[0]
        .deleted_at
        .is_some());
}

/// 验证步骤替换推进父任务时钟并正确参与合并，重复步骤 ID 失败时不改变时钟。
#[test]
fn replacing_steps_advances_parent_clock_and_survives_merge() {
    let mut c = fixture();
    let stale = read_local(&c, "other").unwrap();
    replace_steps(&mut c, "task", &[step()]).unwrap();
    let edited = read_local(&c, "local").unwrap();
    assert!(compare_timestamps(&edited.tasks[0].updated_at, &stale.tasks[0].updated_at).is_gt());
    assert_eq!(merge(&stale, &edited).steps.len(), 1);
    replace_steps(&mut c, "task", &[]).unwrap();
    let removed = read_local(&c, "local").unwrap();
    assert!(merge(&edited, &removed).steps.is_empty());
    let mut invalid = step();
    invalid.id = "duplicate".into();
    assert!(replace_steps(&mut c, "task", &[invalid.clone(), invalid]).is_err());
    assert_eq!(
        read_local(&c, "local").unwrap().tasks[0].updated_at,
        removed.tasks[0].updated_at
    );
}

/// 验证备份排除已删除任务及其步骤，并可将剩余活动步骤完整导入另一数据库。
#[test]
fn exported_snapshot_with_deleted_task_steps_round_trips() {
    let mut c = fixture();
    replace_steps(&mut c, "task", &[step()]).unwrap();
    c.execute_batch(
        "INSERT INTO tasks (id, list_id, title, created_at, updated_at, deleted_at)
         VALUES ('deleted', 'list', 'deleted', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', '2026-01-02T00:00:00Z');
         INSERT INTO steps (id, task_id, title, created_at)
         VALUES ('deleted-step', 'deleted', 'deleted', '2026-01-01T00:00:00Z');",
    ).unwrap();
    let exported = export_snapshot(&c).unwrap();
    let snapshot: Snapshot = serde_json::from_str(&exported).unwrap();
    assert_eq!(snapshot.tasks.len(), 1);
    assert_eq!(snapshot.steps.len(), 1);
    let mut target = fixture();
    import_snapshot(&mut target, &exported).unwrap();
    assert_eq!(read_local(&target, "target").unwrap().steps[0].id, "step");
}

/// 验证错误格式、未来版本、缺少默认清单或外键损坏的备份导入失败且保留原数据。
#[test]
fn invalid_snapshot_is_rejected_without_replacing_existing_data() {
    let mut c = fixture();
    let snapshot: Snapshot = serde_json::from_str(&export_snapshot(&c).unwrap()).unwrap();
    let mut wrong_format = snapshot.clone();
    wrong_format.format = "peoples-todo/sync".into();
    let mut future_version = snapshot.clone();
    future_version.version += 1;
    let mut no_lists = snapshot.clone();
    no_lists.lists.clear();
    let mut no_default = snapshot.clone();
    no_default.lists[0].is_default = false;
    let mut broken_fk = snapshot;
    broken_fk.tasks[0].list_id = "missing".into();
    for invalid in [
        wrong_format,
        future_version,
        no_lists,
        no_default,
        broken_fk,
    ] {
        assert!(import_snapshot(&mut c, &serde_json::to_string(&invalid).unwrap()).is_err());
        assert_eq!(read_local(&c, "local").unwrap().tasks[0].id, "task");
        assert!(c.is_autocommit());
    }
}

/// 验证附件删除墓碑晚于创建时间并在合并中生效，越界相对路径在修改墓碑前被拒绝。
#[test]
fn attachment_delete_is_newer_than_creation_and_blocks_path_escape() {
    let c = fixture();
    c.execute_batch(
        "INSERT INTO attachments(id, task_id, name, rel_path, created_at)
         VALUES ('file', 'task', 'file', 'file.txt', '2099-01-01T00:00:00.000Z');",
    )
    .unwrap();
    let before = read_local(&c, "remote").unwrap();
    let root = std::env::var_os("PEOPLES_TODO_TEST_TMP")
        .map(PathBuf::from)
        .unwrap_or_else(|| std::env::temp_dir().join("peoples-todo-tests"));
    let files = FilesDir(root.join("nonexistent-files"));
    delete_attachment(&c, &files, "file").unwrap();
    let after = read_local(&c, "local").unwrap();
    assert!(compare_timestamps(
        after.attachments[0].deleted_at.as_deref().unwrap(),
        &before.attachments[0].created_at
    )
    .is_gt());
    assert!(merge(&before, &after).attachments[0].deleted_at.is_some());
    c.execute(
        "UPDATE attachments SET deleted_at = NULL, rel_path = '../outside.txt'",
        [],
    )
    .unwrap();
    assert!(delete_attachment(&c, &files, "file").is_err());
    assert!(read_local(&c, "local").unwrap().attachments[0]
        .deleted_at
        .is_none());
}

/// 验证删除分组会保存墓碑、解除清单归属并推进其时钟，陈旧远端不能将分组复活。
#[test]
fn group_delete_records_tombstone_and_advances_ungrouped_list() {
    let mut c = fixture();
    c.execute_batch("INSERT INTO list_groups (id, name, created_at, updated_at) VALUES ('group', 'group', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z'); UPDATE lists SET group_id = 'group';").unwrap();
    let stale = read_local(&c, "remote").unwrap();
    delete_group(&mut c, "group").unwrap();
    let deleted = read_local(&c, "local").unwrap();
    assert!(deleted.groups.is_empty());
    assert!(deleted.group_tombstones.contains_key("group"));
    assert!(deleted.lists[0].group_id.is_none());
    assert!(compare_timestamps(&deleted.lists[0].updated_at, &stale.lists[0].updated_at).is_gt());
    assert!(merge(&stale, &deleted).groups.is_empty());
}

/// 验证任务普通字段更新保留提醒已触发标记，只有提醒时间变化才重新武装。
#[test]
fn reminder_rearms_only_when_reminder_time_changes() {
    let c = fixture();
    let mut task = read_local(&c, "local").unwrap().tasks.remove(0);
    task.reminder_at = Some("2026-11-24T12:00".into());
    upsert_task(&c, &task).unwrap();
    c.execute("UPDATE tasks SET reminder_fired_at = 'fired'", [])
        .unwrap();
    task.title = "renamed".into();
    upsert_task(&c, &task).unwrap();
    assert_eq!(
        c.query_row("SELECT reminder_fired_at FROM tasks", [], |r| r
            .get::<_, String>(0))
            .unwrap(),
        "fired"
    );
    task.reminder_at = Some("2026-11-24T12:05".into());
    upsert_task(&c, &task).unwrap();
    assert!(c
        .query_row("SELECT reminder_fired_at FROM tasks", [], |r| r
            .get::<_, Option<String>>(0))
        .unwrap()
        .is_none());
}

/// 验证清单编辑保留未修改的远端字段及默认标记，并拒绝重复创建或编辑已删除清单。
#[test]
fn list_edits_preserve_unmodified_fields_and_reject_deleted_or_duplicate_lists() {
    let c = fixture();
    let before = c
        .query_row(
            &format!("SELECT {LIST_COLS} FROM lists WHERE id = 'list'"),
            [],
            row_to_list,
        )
        .unwrap();
    let mut remote = before.clone();
    remote.name = "remote name".into();
    remote.color = "blue".into();
    upsert_list(&c, &remote).unwrap();
    let mut edit = before.clone();
    edit.emoji = "tree".into();
    edit.is_default = false;
    put_list_edit(&c, &edit, Some(&before)).unwrap();
    let current = c
        .query_row(
            &format!("SELECT {LIST_COLS} FROM lists WHERE id = 'list'"),
            [],
            row_to_list,
        )
        .unwrap();
    assert_eq!(current.name, "remote name");
    assert_eq!(current.color, "blue");
    assert_eq!(current.emoji, "tree");
    assert!(current.is_default);
    assert!(compare_timestamps(&current.updated_at, &before.updated_at).is_gt());
    assert!(put_list_edit(&c, &edit, None).is_err());
    c.execute("UPDATE lists SET deleted_at = '2026-01-02T00:00:00Z'", [])
        .unwrap();
    assert!(put_list_edit(&c, &edit, Some(&before)).is_err());
    assert!(put_list_edit(&c, &edit, None).is_err());
    assert!(c
        .query_row("SELECT deleted_at IS NOT NULL FROM lists", [], |r| r
            .get::<_, bool>(0))
        .unwrap());
}

/// 在立即事务中切换固定测试任务的完成状态，成功时提交，业务失败时由事务析构回滚。
fn complete_test(
    c: &mut Connection,
    done: bool,
) -> Result<crate::completion::CompletionResult, String> {
    let tx = c
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .unwrap();
    let result = crate::completion::set_completed(&tx, "task", done, "2026-11-26")?;
    tx.commit().unwrap();
    Ok(result)
}

/// 注入后继任务或步骤写入失败，验证原任务及后继全部回滚，解除故障后可重试。
#[test]
fn completion_failure_rolls_back_original_successor_and_steps_then_retry_succeeds() {
    for table in ["tasks", "steps"] {
        let mut c = fixture();
        c.execute(
            "UPDATE tasks SET due_date = '2026-11-26', repeat_rule = ?1",
            [r#"{"kind":"daily","interval":1}"#],
        )
        .unwrap();
        replace_steps(&mut c, "task", &[step()]).unwrap();
        let before = export_snapshot(&c).unwrap();
        c.execute_batch(&format!("CREATE TRIGGER fail_completion BEFORE INSERT ON {table} WHEN NEW.id <> '{}' BEGIN SELECT RAISE(ABORT, 'injected'); END;", if table == "tasks" { "task" } else { "step" })).unwrap();
        assert!(complete_test(&mut c, true).is_err());
        let after: serde_json::Value = serde_json::from_str(&export_snapshot(&c).unwrap()).unwrap();
        let original: serde_json::Value = serde_json::from_str(&before).unwrap();
        for key in ["tasks", "steps", "lists"] {
            assert_eq!(after[key], original[key]);
        }
        c.execute_batch("DROP TRIGGER fail_completion").unwrap();
        let result = complete_test(&mut c, true).unwrap();
        assert!(result.task.completed_at.is_some());
        assert_eq!(
            result.successor.as_ref().unwrap().due_date.as_deref(),
            Some("2026-11-27")
        );
        assert_eq!(result.steps.len(), 1);
        assert!(result.steps[0].completed_at.is_none());
    }
}

/// 验证完成操作使用最新任务内容，重复完成及撤销后再完成均不重复生成后继。
#[test]
fn completion_uses_latest_task_and_deduplicates_retries_and_undo() {
    let mut c = fixture();
    c.execute("UPDATE tasks SET title = 'remote title', note = 'remote note', due_date = '2026-11-26', repeat_rule = ?1", [r#"{"kind":"daily","interval":1}"#]).unwrap();
    replace_steps(&mut c, "task", &[step()]).unwrap();
    let result = complete_test(&mut c, true).unwrap();
    let next = result.successor.unwrap();
    assert_eq!(next.title, "remote title");
    assert_eq!(next.note, "remote note");
    assert!(complete_test(&mut c, true).unwrap().successor.is_none());
    complete_test(&mut c, false).unwrap();
    assert!(complete_test(&mut c, true).unwrap().successor.is_none());
    assert_eq!(
        c.query_row("SELECT COUNT(*) FROM tasks", [], |r| r.get::<_, i64>(0))
            .unwrap(),
        2
    );
}

/// 验证即使重复导入同一备份，每次恢复仍更新同步世代以使此前请求失效。
#[test]
fn restoring_a_backup_invalidates_pending_sync_even_when_settings_are_identical() {
    let mut c = fixture();
    let snapshot = export_snapshot(&c).unwrap();
    import_snapshot(&mut c, &snapshot).unwrap();
    let first: String = c
        .query_row(
            "SELECT value FROM settings WHERE key = 'sync.generation'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    import_snapshot(&mut c, &snapshot).unwrap();
    let second: String = c
        .query_row(
            "SELECT value FROM settings WHERE key = 'sync.generation'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_ne!(first, second);
}
