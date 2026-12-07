use super::*;
use std::path::PathBuf;

/// 生成带随机标识的临时数据库路径，避免并发快照测试复用同一文件。
fn database_path() -> PathBuf {
    std::env::temp_dir().join(format!("peoples-todo-snapshot-{}.db", crate::db::new_id()))
}

/// 在导出读取清单后让另一连接提交任务，验证导出仍使用同一个事务快照并清理测试文件。
#[test]
fn export_uses_one_snapshot_while_another_connection_commits() {
    let path = database_path();
    let reader = crate::db::open(&path).unwrap();
    reader
        .execute(
            "INSERT INTO lists (id, name, is_default, created_at, updated_at)
             VALUES ('snapshot-list', 'snapshot list', 0, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')",
            [],
        )
        .unwrap();
    let writer = crate::db::open(&path).unwrap();

    // 在读取快照已建立后通过独立连接提交，模拟导出期间发生的并发修改。
    let exported = export_snapshot_with_hook(&reader, || {
        writer
            .execute(
                "INSERT INTO tasks (id, list_id, title, created_at, updated_at)
                 VALUES ('snapshot-task', 'snapshot-list', 'concurrent task',
                         '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')",
                [],
            )
            .unwrap();
    })
    .unwrap();
    let snapshot: Snapshot = serde_json::from_str(&exported).unwrap();

    assert!(snapshot.lists.iter().any(|list| list.id == "snapshot-list"));
    assert!(!snapshot.tasks.iter().any(|task| task.id == "snapshot-task"));

    drop(writer);
    drop(reader);
    let _ = std::fs::remove_file(&path);
    let _ = std::fs::remove_file(path.with_extension("db-wal"));
    let _ = std::fs::remove_file(path.with_extension("db-shm"));
}
