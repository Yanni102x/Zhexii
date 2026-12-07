//! Explicitly invoked integration test. The launcher creates a disposable branch,
//! supplies credentials in the child environment, and deletes that branch afterward.
use super::*;
use crate::repository::{delete_list, put_task_edit, restore_list, set_task_deleted};

/// 建立包含合成清单、任务和步骤的内存数据库。
fn fixture() -> Connection {
    let conn = crate::db::test_connection();
    conn.execute_batch(
        "INSERT INTO lists (id, name, is_default, created_at, updated_at)
         VALUES ('live-list', 'Synthetic integration list', 1,
                 '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
         INSERT INTO tasks (id, list_id, title, created_at, updated_at)
         VALUES ('live-task', 'live-list', 'Synthetic integration task',
                 '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
         INSERT INTO steps (id, task_id, title, sort_order, created_at)
         VALUES ('live-step', 'live-task', 'Synthetic step', 1,
                 '2026-01-01T00:00:00Z');",
    )
    .unwrap();
    conn
}

/// 从同步文档读取指定合成任务。
fn task(conn: &Connection) -> Task {
    read_local(conn, "test")
        .unwrap()
        .tasks
        .into_iter()
        .find(|task| task.id == "live-task")
        .unwrap()
}

/// 调用同步协调器并返回同步报告。
fn sync(conn: &Connection, cfg: &SyncConfig, files: &Path) -> Result<SyncReport, String> {
    run_sync(conn, cfg, files)
}

#[test]
#[ignore = "real GitHub; run scripts/test-live-github.mjs explicitly"]
/// 显式集成测试：在隔离 GitHub 分支验证双向元数据同步、冲突合并、墓碑和旧路径迁移；使用启动器提供的配置。
/// 当前单清单夹具会在删除最后清单时报错，后续清单恢复与迁移断言无法执行。
fn github_live_round_trip() -> Result<(), String> {
    let raw = std::env::var("PEOPLES_TODO_LIVE_GITHUB_CONFIG")
        .map_err(|_| "Use the live GitHub launcher to supply an isolated test configuration")?;
    let cfg: SyncConfig =
        serde_json::from_str(&raw).map_err(|_| "Invalid live test configuration")?;
    if cfg.provider != "github"
        || !cfg.branch.starts_with("codex/sync-check-")
        || !cfg.path.starts_with("integration-tests/")
        || cfg.token.trim().is_empty()
    {
        return Err("Live tests require a disposable branch and an integration-tests file".into());
    }
    // Read-only preflight: never replace an existing file, even on a test branch.
    if read_remote(&cfg)?.is_some() {
        return Err("The isolated test document already exists".into());
    }
    let mut a = fixture();
    let b = fixture();
    let files = std::env::temp_dir().join(format!("peoples-todo-live-{}", new_id()));
    // GitHub transfers metadata only, so no attachment files or directories are needed.
    let mut initial = task(&a);
    initial.title = "合成任务 · GitHub 联调 ✅".into();
    initial.note = "Synthetic data only\n第二行：双向同步".into();
    initial.updated_at = crate::db::next_timestamp([initial.updated_at.as_str()]);
    upsert_task(&a, &initial).map_err(|e| e.to_string())?;
    a.execute(
        "INSERT INTO attachments (id, task_id, name, size, rel_path, created_at)
         VALUES ('live-attachment', 'live-task', 'synthetic.txt', 4, 'synthetic.txt', ?1)",
        params![initial.updated_at],
    )
    .map_err(|e| e.to_string())?;
    save_setting(&a, "theme", "paper")?;
    save_setting(&a, "sync.config", "synthetic-local-config-must-not-upload")?;
    let first = sync(&a, &cfg, &files)?;
    assert!(first.pushed);
    assert_eq!(first.files_up, 0);
    let pulled = sync(&b, &cfg, &files)?;
    assert!(pulled.pulled);
    assert_eq!(task(&b).title, initial.title);
    assert_eq!(task(&b).note, initial.note);
    let received = read_local(&b, "b")?;
    assert_eq!(received.steps.len(), 1);
    assert_eq!(received.attachments.len(), 1);
    assert_eq!(
        received.settings.get("theme").map(String::as_str),
        Some("paper")
    );
    assert!(received
        .settings
        .keys()
        .all(|key| !key.starts_with("sync.")));
    assert!(!files.exists());
    eprintln!("LIVE_CHECK initial upload, second-device download, Unicode, steps, settings and attachment metadata: passed");

    let stale_b = task(&b);
    let previous = task(&a);
    let mut changed_a = previous.clone();
    changed_a.title = "Remote updated title".into();
    put_task_edit(&a, &changed_a, Some(&previous)).map_err(|e| e.to_string())?;
    sync(&a, &cfg, &files)?;
    sync(&b, &cfg, &files)?;
    let mut star_edit = stale_b.clone();
    star_edit.is_important = true;
    put_task_edit(&b, &star_edit, Some(&stale_b)).map_err(|e| e.to_string())?;
    sync(&b, &cfg, &files)?;
    sync(&a, &cfg, &files)?;
    assert_eq!(task(&a).title, changed_a.title);
    assert!(task(&a).is_important);
    eprintln!("LIVE_CHECK reverse upload and stale local edit preserve remote fields: passed");

    let mut older = task(&a);
    older.title = "Older device edit".into();
    older.updated_at = crate::db::next_timestamp([older.updated_at.as_str()]);
    let mut newer = older.clone();
    newer.title = "Newer device edit".into();
    newer.updated_at = crate::db::next_timestamp([older.updated_at.as_str()]);
    upsert_task(&a, &older).map_err(|e| e.to_string())?;
    upsert_task(&b, &newer).map_err(|e| e.to_string())?;
    b.execute(
        "UPDATE steps SET title = 'Newer device step' WHERE id = 'live-step'",
        [],
    )
    .map_err(|e| e.to_string())?;
    sync(&a, &cfg, &files)?;
    sync(&b, &cfg, &files)?;
    sync(&a, &cfg, &files)?;
    assert_eq!(task(&a).title, newer.title);
    assert_eq!(read_local(&a, "a")?.steps[0].title, "Newer device step");
    eprintln!("LIVE_CHECK record conflict resolution and task/step consistency: passed");

    set_task_deleted(&a, "live-task", true).map_err(|e| e.to_string())?;
    sync(&a, &cfg, &files)?;
    sync(&b, &cfg, &files)?;
    assert!(task(&b).deleted_at.is_some());
    set_task_deleted(&a, "live-task", false).map_err(|e| e.to_string())?;
    sync(&a, &cfg, &files)?;
    sync(&b, &cfg, &files)?;
    assert!(task(&b).deleted_at.is_none());
    assert_eq!(read_local(&b, "b")?.steps.len(), 1);
    eprintln!("LIVE_CHECK task deletion and restoration with retained steps: passed");

    delete_list(&mut a, "live-list").map_err(|e| e.to_string())?;
    sync(&a, &cfg, &files)?;
    sync(&b, &cfg, &files)?;
    assert!(read_local(&b, "b")?.lists[0].deleted_at.is_some());
    restore_list(&mut a, "live-list").map_err(|e| e.to_string())?;
    sync(&a, &cfg, &files)?;
    sync(&b, &cfg, &files)?;
    assert!(read_local(&b, "b")?.lists[0].deleted_at.is_none());
    assert!(task(&b).deleted_at.is_none());
    assert!(!sync(&a, &cfg, &files)?.pushed);
    assert!(!sync(&b, &cfg, &files)?.pushed);
    eprintln!("LIVE_CHECK list restoration survives remote tombstones; repeated sync is idempotent: passed");

    // 单独验证旧路径迁移；仅在此次临时分支的合成文件中执行。
    let migration = SyncConfig {
        path: format!("{}.migration.json", cfg.path),
        ..cfg.clone()
    };
    let legacy = SyncConfig {
        legacy_path: true,
        ..migration.clone()
    };
    if read_remote(&migration)?.is_some() || read_remote(&legacy)?.is_some() {
        return Err("The isolated migration document already exists".into());
    }
    let legacy_body = serde_json::to_string_pretty(&read_local(&a, "migration")?)
        .map_err(|error| error.to_string())?;
    write_remote(&legacy, &legacy_body)?;
    let migrated_device = fixture();
    assert!(sync(&migrated_device, &migration, &files)?.pushed);
    assert!(read_remote(&migration)?.is_some());
    assert_eq!(read_remote(&legacy)?, Some(legacy_body));
    assert_eq!(task(&migrated_device).title, task(&a).title);
    assert!(!sync(&migrated_device, &migration, &files)?.pushed);
    eprintln!("LIVE_CHECK dedicated directory migration preserves the legacy document and is idempotent: passed");
    Ok(())
}

#[test]
#[ignore = "real WebDAV; run scripts/test-live-webdav.mjs explicitly"]
/// 显式集成测试：在隔离 WebDAV 路径验证双向文档与附件同步；使用启动器提供的配置。
fn webdav_live_round_trip() -> Result<(), String> {
    let raw = std::env::var("PEOPLES_TODO_LIVE_WEBDAV_CONFIG")
        .map_err(|_| "Use the live WebDAV launcher to supply an isolated test configuration")?;
    let cfg: SyncConfig =
        serde_json::from_str(&raw).map_err(|_| "Invalid live test configuration")?;
    if cfg.provider != "webdav"
        || !cfg.path.starts_with("integration-tests/")
        || cfg.password.is_empty()
    {
        return Err("Live WebDAV tests require an isolated integration-tests file".into());
    }
    if read_sync_source(&cfg)?.0.is_some() {
        return Err("The isolated test document already exists".into());
    }
    let a = fixture();
    let b = fixture();
    let root = std::env::temp_dir().join(format!("peoples-todo-webdav-live-{}", new_id()));
    let local_a = root.join("device-a");
    let local_b = root.join("device-b");
    std::fs::create_dir_all(&local_a).map_err(|error| error.to_string())?;
    std::fs::create_dir_all(&local_b).map_err(|error| error.to_string())?;
    let mut doc = read_local(&a, "a")?;
    doc.tasks[0].title = "WebDAV 合成联调任务 ✅".into();
    doc.tasks[0].updated_at = crate::db::next_timestamp([doc.tasks[0].updated_at.as_str()]);
    let bytes = "Synthetic attachment\n中文内容".as_bytes();
    doc.attachments.push(Attachment {
        id: "live-dav-file".into(),
        task_id: "live-task".into(),
        name: "synthetic.txt".into(),
        size: bytes.len() as i64,
        rel_path: "synthetic.txt".into(),
        created_at: doc.tasks[0].updated_at.clone(),
        deleted_at: None,
    });
    apply(&a, &doc)?;
    std::fs::write(local_a.join("synthetic.txt"), bytes).map_err(|error| error.to_string())?;
    let upload = run_sync(&a, &cfg, &local_a)?;
    assert!(upload.pushed);
    assert_eq!(upload.files_up, 1);
    eprintln!("LIVE_CHECK WebDAV dedicated and nested directories created; document and attachment uploaded: passed");
    let download = run_sync(&b, &cfg, &local_b)?;
    assert_eq!(download.files_down, 1);
    assert_eq!(
        std::fs::read(local_b.join("synthetic.txt")).map_err(|error| error.to_string())?,
        bytes
    );
    assert_eq!(task(&b).title, doc.tasks[0].title);
    assert_eq!(read_local(&b, "b")?.steps.len(), 1);
    eprintln!("LIVE_CHECK WebDAV second device downloaded matching task, steps and attachment bytes: passed");
    let previous = task(&b);
    let mut updated = previous.clone();
    updated.note = "Reverse WebDAV update".into();
    put_task_edit(&b, &updated, Some(&previous)).map_err(|error| error.to_string())?;
    assert!(run_sync(&b, &cfg, &local_b)?.pushed);
    run_sync(&a, &cfg, &local_a)?;
    assert_eq!(task(&a).note, updated.note);
    assert!(!run_sync(&a, &cfg, &local_a)?.pushed);
    eprintln!("LIVE_CHECK WebDAV reverse sync and repeated sync with existing collections: passed");
    Ok(())
}
