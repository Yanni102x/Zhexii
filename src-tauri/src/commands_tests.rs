use super::*;
use crate::db::{compare_timestamps, test_connection};
use crate::sync::{merge, read_local};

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

#[test]
fn delete_restore_and_list_delete_win_against_stale_remote() {
    let mut c = fixture();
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

#[test]
fn list_restore_advances_clock_preserves_children_and_keeps_earlier_deletions() {
    let mut c = fixture();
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

#[test]
fn list_restore_rolls_back_list_when_restoring_a_task_fails() {
    let mut c = fixture();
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
