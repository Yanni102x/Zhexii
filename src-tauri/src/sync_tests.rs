use super::*;
use crate::db::test_connection;
use std::io::{BufRead, BufReader, Write};
use std::net::TcpListener;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

#[test]
/// 逐个比较共享同步样例，验证 Rust 合并结果与原生协议预期一致。
fn pwa_merge_matches_shared_native_protocol_fixtures() {
    let cases: serde_json::Value =
        serde_json::from_str(include_str!("../../tests/fixtures/sync-parity.json")).unwrap();
    for case in cases.as_array().unwrap() {
        let local: SyncDoc = serde_json::from_value(case["local"].clone()).unwrap();
        let remote: SyncDoc = serde_json::from_value(case["remote"].clone()).unwrap();
        let expected: SyncDoc = serde_json::from_value(case["expected"].clone()).unwrap();
        let result = serde_json::to_value(merge(&local, &remote)).unwrap();
        assert_eq!(
            result,
            serde_json::to_value(expected).unwrap(),
            "{}",
            case["name"]
        );
    }
}

/// 建立用于同步协议测试的合成清单、任务和步骤。
fn fixture() -> Connection {
    let c = test_connection();
    c.execute_batch(
        "INSERT INTO lists (id, name, is_default, created_at, updated_at)
         VALUES ('list', 'original', 1, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
         INSERT INTO tasks (id, list_id, title, created_at, updated_at)
         VALUES ('task', 'list', 'original', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
         INSERT INTO steps (id, task_id, title, created_at)
         VALUES ('step', 'task', 'original', '2026-01-01T00:00:00Z');",
    )
    .unwrap();
    c
}

#[test]
/// 验证旧设备重命名不撤销默认清单交接，且合并出无有效清单时拒绝落库。
fn stale_device_list_rename_keeps_default_handoff_and_empty_merge_is_refused() {
    let c = fixture();
    let original = read_local(&c, "local").unwrap();
    let mut local = original.clone();
    let mut replacement = local.lists[0].clone();
    replacement.id = "replacement".into();
    replacement.is_default = false;
    replacement.sort_order = 2.0;
    local.lists.push(replacement.clone());
    let mut remote = local.clone();
    local.lists[0].is_default = false;
    local.lists[0].deleted_at = Some("2026-01-02T00:00:00Z".into());
    local.lists[0].updated_at = "2026-01-02T00:00:00Z".into();
    local.lists[1].is_default = true;
    local.lists[1].updated_at = "2026-01-02T00:00:00Z".into();
    remote.lists[1].name = "renamed on stale device".into();
    remote.lists[1].updated_at = "2026-01-03T00:00:00Z".into();
    for merged in [merge(&local, &remote), merge(&remote, &local)] {
        validate_doc(&merged).unwrap();
        let active: Vec<_> = merged
            .lists
            .iter()
            .filter(|list| list.deleted_at.is_none())
            .collect();
        assert_eq!(active.len(), 1);
        assert_eq!(active[0].id, "replacement");
        assert!(active[0].is_default);
        assert_eq!(active[0].name, "renamed on stale device");
    }
    remote.lists[1].deleted_at = Some(remote.lists[1].updated_at.clone());
    let empty = merge(&local, &remote);
    assert!(validate_doc(&empty).is_err());
    assert!(apply(&c, &empty).is_err());
    assert!(read_local(&c, "local").unwrap().lists[0]
        .deleted_at
        .is_none());
}

/// 构造绑定到合成任务的附件记录。
fn attachment(rel: &str) -> Attachment {
    Attachment {
        id: "attachment".into(),
        task_id: "task".into(),
        name: "document".into(),
        size: 1,
        rel_path: rel.into(),
        created_at: "2026-01-01T00:00:00Z".into(),
        deleted_at: None,
    }
}

/// 创建含指定附件元数据的测试库、远端文件夹配置和本地附件目录。
fn file_fixture(count: usize) -> (Connection, SyncConfig, PathBuf) {
    let c = fixture();
    let root = std::env::var_os("PEOPLES_TODO_TEST_TMP")
        .map(PathBuf::from)
        .unwrap_or_else(|| std::env::temp_dir().join("peoples-todo-tests"))
        .join(format!("sync-files-{}", new_id()));
    let files_dir = root.join("local");
    let remote_dir = root.join("remote");
    std::fs::create_dir_all(&files_dir).unwrap();
    std::fs::create_dir_all(&remote_dir).unwrap();
    let cfg = SyncConfig {
        provider: "folder".into(),
        folder_path: remote_dir.to_str().unwrap().into(),
        ..SyncConfig::default()
    };
    let mut doc = read_local(&c, "local").unwrap();
    for i in 0..count {
        let rel = format!("attachment-{i}.bin");
        let mut item = attachment(&rel);
        item.id = format!("attachment-{i}");
        item.size = rel.len() as i64;
        doc.attachments.push(item);
    }
    apply(&c, &doc).unwrap();
    (c, cfg, files_dir)
}

/// 将文档中的附件相对路径写入测试本地目录作为合成文件。
fn write_local_files(doc: &SyncDoc, files_dir: &Path) {
    for item in &doc.attachments {
        std::fs::write(files_dir.join(&item.rel_path), item.rel_path.as_bytes()).unwrap();
    }
}

/// 向远端写入不含附件元数据的文档，并返回原始 JSON 以检查失败时不变。
fn seed_remote_without_attachments(c: &Connection, cfg: &SyncConfig) -> String {
    let mut remote = read_local(c, "remote").unwrap();
    remote.attachments.clear();
    let body = serde_json::to_string_pretty(&remote).unwrap();
    write_remote(cfg, &body).unwrap();
    body
}

/// 只监听回环地址的内存 WebDAV 桩，记录 JSON 提交并注入 HEAD/PUT 失败。
struct WebDavStub {
    url: String,
    stop: Arc<AtomicBool>,
    worker: std::thread::JoinHandle<(String, Vec<String>)>,
}

impl WebDavStub {
    /// 启动回环 WebDAV 桩，在指定 HTTP 方法上注入传输失败并收集请求记录。
    fn failing_at(mut document: String, failing_method: &'static str) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        listener.set_nonblocking(true).unwrap();
        let stop = Arc::new(AtomicBool::new(false));
        let worker_stop = Arc::clone(&stop);
        let worker = std::thread::spawn(move || {
            let mut requests = Vec::new();
            while !worker_stop.load(Ordering::SeqCst) {
                let (mut stream, _) = match listener.accept() {
                    Ok(connection) => connection,
                    Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                        std::thread::sleep(Duration::from_millis(5));
                        continue;
                    }
                    Err(e) => panic!("stub accept failed: {e}"),
                };
                // Windows may inherit the listener's nonblocking mode.
                // The accepted stream uses bounded blocking reads below.
                stream.set_nonblocking(false).unwrap();
                stream
                    .set_read_timeout(Some(Duration::from_secs(2)))
                    .unwrap();
                stream
                    .set_write_timeout(Some(Duration::from_secs(2)))
                    .unwrap();
                let mut reader = BufReader::new(&mut stream);
                let mut line = String::new();
                reader.read_line(&mut line).unwrap();
                let mut parts = line.split_whitespace();
                let method = parts.next().unwrap().to_string();
                let path = parts.next().unwrap().to_string();
                let mut length = 0;
                loop {
                    line.clear();
                    assert!(reader.read_line(&mut line).unwrap() > 0);
                    if line == "\r\n" {
                        break;
                    }
                    if let Some((key, value)) = line.split_once(':') {
                        if key.eq_ignore_ascii_case("content-length") {
                            length = value.trim().parse::<usize>().unwrap();
                        }
                    }
                }
                let mut body = vec![0; length];
                reader.read_exact(&mut body).unwrap();
                drop(reader);
                requests.push(format!("{method} {path}"));
                let (status, response) = if method == "MKCOL" {
                    ("201 Created", String::new())
                } else if path == format!("/{SYNC_DIRECTORY}/{DEFAULT_FILE}") {
                    match method.as_str() {
                        "GET" => ("200 OK", document.clone()),
                        "PUT" => {
                            document = String::from_utf8(body).unwrap();
                            ("200 OK", String::new())
                        }
                        _ => panic!("unexpected document method: {method}"),
                    }
                } else if method == failing_method {
                    (
                        "500 Internal Server Error",
                        "injected transfer failure".into(),
                    )
                } else {
                    ("404 Not Found", String::new())
                };
                write!(
                    stream,
                    "HTTP/1.1 {status}\r\nETag: \"{}\"\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{response}",
                    sha256_hex(response.as_bytes()),
                    response.len()
                )
                .unwrap();
            }
            (document, requests)
        });
        Self { url, stop, worker }
    }

    /// 停止 WebDAV 桩并返回最终文档和已接收请求。
    fn finish(self) -> (String, Vec<String>) {
        self.stop.store(true, Ordering::SeqCst);
        self.worker.join().unwrap()
    }
}

#[test]
/// 构造包含孤儿附件的非法文档，验证同步整体失败并回滚清单、任务和步骤变更。
fn failed_sync_apply_rolls_back_all_changes_including_deleted_steps() {
    let c = fixture();
    let before = read_local(&c, "local").unwrap();
    let mut invalid = before.clone();
    invalid.lists[0].name = "partially changed".into();
    invalid.tasks[0].title = "partially changed".into();
    invalid.steps.clear();
    let mut orphan = attachment("valid.txt");
    orphan.task_id = "missing-task".into();
    invalid.attachments.push(orphan);
    assert!(apply(&c, &invalid).is_err());
    let after = read_local(&c, "local").unwrap();
    assert_eq!(payload_key(&before), payload_key(&after));
    assert!(c.is_autocommit());
    apply(&c, &before).unwrap();
}

#[test]
/// 验证不安全附件路径与不支持的文档格式/版本在写库前被拒绝。
fn sync_rejects_unsafe_attachment_paths_and_wrong_document_versions_before_writes() {
    let c = fixture();
    let before = read_local(&c, "local").unwrap();
    for rel in [
        "../outside.txt",
        "..\\outside.txt",
        "C:\\outside.txt",
        "/outside",
        "a/b",
        "x:stream",
        "",
        ".",
        "..",
    ] {
        let mut invalid = before.clone();
        invalid.lists[0].name = "must not be written".into();
        invalid.attachments.push(attachment(rel));
        assert!(apply(&c, &invalid).is_err(), "accepted {rel:?}");
        assert_eq!(
            payload_key(&before),
            payload_key(&read_local(&c, "local").unwrap())
        );
    }
    let mut wrong_format = before.clone();
    wrong_format.format = "peoples-todo/snapshot".into();
    assert!(apply(&c, &wrong_format).is_err());
    let mut wrong_version = before.clone();
    wrong_version.version += 1;
    assert!(apply(&c, &wrong_version).is_err());
    let mut valid = before;
    valid.attachments.push(attachment("valid.txt"));
    apply(&c, &valid).unwrap();
}

#[test]
/// 验证混合精度时间戳按实际时间比较，任务步骤一起取胜且附件删除时间参与合并。
fn mixed_timestamp_precision_uses_real_time_and_keeps_task_steps_together() {
    let c = fixture();
    let local = read_local(&c, "local").unwrap();
    let mut remote = local.clone();
    remote.tasks[0].updated_at = "2026-01-01T00:00:00.900Z".into();
    remote.tasks[0].title = "newer".into();
    remote.steps[0].title = "newer step".into();
    let merged = merge(&local, &remote);
    assert_eq!(merged.tasks[0].title, "newer");
    assert_eq!(merged.steps[0].title, "newer step");
    assert_eq!(
        doc_stamp(&merged.lists, &merged.groups, &merged.tasks),
        "2026-01-01T00:00:00.900Z"
    );
    assert_eq!(
        compare_timestamps("2026-01-01T00:00:00Z", "2026-01-01T00:00:00.000Z"),
        std::cmp::Ordering::Equal
    );
    let mut attachment_local = local.clone();
    attachment_local.attachments.push(attachment("valid.txt"));
    let mut attachment_remote = attachment_local.clone();
    attachment_remote.attachments[0].deleted_at = Some("2026-01-01T00:00:00.900Z".into());
    assert!(merge(&attachment_local, &attachment_remote).attachments[0]
        .deleted_at
        .is_some());
}

#[test]
/// 验证上传数量超过下载批次上限时仍全部先上传，再发布含完整附件清单的文档。
fn sync_uploads_more_than_eight_attachments_before_publishing() {
    let count = MAX_FILE_OPS + 3;
    let (c, cfg, files_dir) = file_fixture(count);
    write_local_files(&read_local(&c, "local").unwrap(), &files_dir);

    let report = run_sync(&c, &cfg, &files_dir).unwrap();

    assert!(report.pushed);
    assert_eq!(report.files_up, count);
    let published: SyncDoc =
        serde_json::from_str(&std::fs::read_to_string(remote_path(&cfg)).unwrap()).unwrap();
    assert_eq!(published.attachments.len(), count);
    for item in &published.attachments {
        assert_eq!(
            std::fs::read(folder_path(&cfg, &file_key(&cfg, &item.rel_path))).unwrap(),
            item.rel_path.as_bytes()
        );
    }
}

#[test]
/// 验证第九个附件缺失时阻止文档发布并保留原远端 JSON。
fn missing_ninth_attachment_blocks_publication_and_preserves_remote_json() {
    let (c, cfg, files_dir) = file_fixture(MAX_FILE_OPS + 1);
    let mut local = read_local(&c, "local").unwrap();
    let missing = local.attachments.pop().unwrap();
    write_local_files(&local, &files_dir);
    let before = seed_remote_without_attachments(&c, &cfg);

    let error = run_sync(&c, &cfg, &files_dir).unwrap_err();

    assert!(error.contains("读取附件"), "{error}");
    assert!(error.contains(&missing.rel_path), "{error}");
    assert_eq!(std::fs::read_to_string(remote_path(&cfg)).unwrap(), before);
    assert!(get_setting(&c, "sync.lastAt").is_none());
    for item in &local.attachments {
        assert!(folder_path(&cfg, &file_key(&cfg, &item.rel_path)).is_file());
    }
}

#[test]
/// 验证首次同步缺少本地附件时不创建远端文档。
fn missing_attachment_blocks_first_document_publication() {
    let (c, cfg, files_dir) = file_fixture(1);

    let error = run_sync(&c, &cfg, &files_dir).unwrap_err();

    assert!(error.contains("读取附件"), "{error}");
    assert!(!Path::new(&remote_path(&cfg)).exists());
}

#[test]
/// 验证远端已有大量附件时发布不受下载批次限制，而本机仅拉取一批。
fn existing_remote_attachments_allow_publication_beyond_download_batch() {
    let count = MAX_FILE_OPS + 3;
    let (c, cfg, files_dir) = file_fixture(count);
    let remote = read_local(&c, "remote").unwrap();
    let remote_files = folder_path(&cfg, &file_key(&cfg, ""));
    std::fs::create_dir_all(&remote_files).unwrap();
    write_local_files(&remote, &remote_files);
    std::fs::write(remote_path(&cfg), serde_json::to_string(&remote).unwrap()).unwrap();
    c.execute(
        "UPDATE tasks SET title = 'new title', updated_at = '2026-01-02T00:00:00Z'",
        [],
    )
    .unwrap();

    let report = run_sync(&c, &cfg, &files_dir).unwrap();

    assert!(report.pushed);
    assert_eq!(report.files_down, MAX_FILE_OPS);
    assert_eq!(report.files_up, 0);
    assert_eq!(std::fs::read_dir(&files_dir).unwrap().count(), MAX_FILE_OPS);
    let published: SyncDoc =
        serde_json::from_str(&std::fs::read_to_string(remote_path(&cfg)).unwrap()).unwrap();
    assert_eq!(published.tasks[0].title, "new title");
    assert_eq!(published.attachments.len(), count);
}

#[test]
/// 验证远端附件目标若是目录而非文件时阻止发布并保留文档。
fn non_file_remote_attachment_blocks_publication() {
    let (c, cfg, files_dir) = file_fixture(1);
    let local = read_local(&c, "local").unwrap();
    write_local_files(&local, &files_dir);
    let before = seed_remote_without_attachments(&c, &cfg);
    let item = &local.attachments[0];
    std::fs::create_dir_all(folder_path(&cfg, &file_key(&cfg, &item.rel_path))).unwrap();

    let error = run_sync(&c, &cfg, &files_dir).unwrap_err();

    assert!(error.contains("检查附件"), "{error}");
    assert!(error.contains("不是文件"), "{error}");
    assert_eq!(std::fs::read_to_string(remote_path(&cfg)).unwrap(), before);
}

#[test]
/// 验证 WebDAV 附件 HEAD 或 PUT 失败时不会 PUT 同步文档，且远端 JSON 不变。
fn webdav_transfer_errors_block_document_put_and_preserve_remote_json() {
    for failing_method in ["HEAD", "PUT"] {
        let (c, mut cfg, files_dir) = file_fixture(1);
        write_local_files(&read_local(&c, "local").unwrap(), &files_dir);
        let before = seed_remote_without_attachments(&c, &cfg);
        let stub = WebDavStub::failing_at(before.clone(), failing_method);
        cfg.provider = "webdav".into();
        cfg.url = stub.url.clone();

        let result = run_sync(&c, &cfg, &files_dir);
        let (after, requests) = stub.finish();

        let error = result.unwrap_err();
        let stage = if failing_method == "HEAD" {
            "检查附件"
        } else {
            "上传附件"
        };
        assert!(error.contains(stage), "{error}");
        assert!(error.contains("attachment-0.bin"), "{error}");
        assert!(error.contains("HTTP 500"), "{error}");
        assert!(requests.contains(&format!(
            "{failing_method} /{SYNC_DIRECTORY}/files/attachment-0.bin"
        )));
        assert!(!requests.contains(&format!("PUT /{SYNC_DIRECTORY}/{DEFAULT_FILE}")));
        assert_eq!(after, before);
        assert!(get_setting(&c, "sync.lastAt").is_none());
    }
}

#[test]
/// 验证 GitHub 提供方仅同步附件元数据，不传附件文件。
fn github_keeps_metadata_only_attachment_contract() {
    let c = fixture();
    let mut doc = read_local(&c, "local").unwrap();
    doc.attachments.push(attachment("file.bin"));
    let cfg = SyncConfig {
        provider: "github".into(),
        ..SyncConfig::default()
    };
    let unused = std::env::temp_dir().join("peoples-todo-unused");
    let files_dir = unused.as_path();

    assert_eq!(push_files(&cfg, &doc, files_dir).unwrap(), 0);
    doc.attachments[0].deleted_at = Some("2026-01-02T00:00:00Z".into());
    assert_eq!(push_files(&cfg, &doc, files_dir).unwrap(), 0);
    doc.attachments[0].deleted_at = None;
    doc.tasks[0].deleted_at = Some("2026-01-02T00:00:00Z".into());
    assert_eq!(push_files(&cfg, &doc, files_dir).unwrap(), 0);
}

/// 模拟 GitHub 文档缺失场景并返回读取结果与请求路径，以检查仓库和分支探测顺序。
fn github_missing_document(branch_exists: bool) -> (Result<Option<String>, String>, Vec<String>) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    listener.set_nonblocking(true).unwrap();
    let stop = Arc::new(AtomicBool::new(false));
    let worker_stop = stop.clone();
    let worker = std::thread::spawn(move || {
        let mut requests = Vec::new();
        while !worker_stop.load(Ordering::SeqCst) {
            let (mut stream, _) = match listener.accept() {
                Ok(connection) => connection,
                Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                    std::thread::sleep(Duration::from_millis(5));
                    continue;
                }
                Err(error) => panic!("stub accept failed: {error}"),
            };
            stream.set_nonblocking(false).unwrap();
            stream
                .set_read_timeout(Some(Duration::from_secs(2)))
                .unwrap();
            stream
                .set_write_timeout(Some(Duration::from_secs(2)))
                .unwrap();
            let mut reader = BufReader::new(&mut stream);
            let mut line = String::new();
            reader.read_line(&mut line).unwrap();
            let path = line.split_whitespace().nth(1).unwrap().to_string();
            requests.push(path.clone());
            loop {
                line.clear();
                if reader.read_line(&mut line).unwrap() == 0 || line == "\r\n" {
                    break;
                }
            }
            drop(reader);
            let (status, body) = match path.as_str() {
                "/repos/synthetic/todo/contents/PeoplesTodo-Sync/peoples-todo-sync.json?ref=feature%2Fa%26b" => {
                    ("404 Not Found", "{}")
                }
                "/repos/synthetic/todo" => ("200 OK", "{\"default_branch\":\"main\"}"),
                "/repos/synthetic/todo/branches/feature%2Fa%26b" if branch_exists => {
                    ("200 OK", "{\"name\":\"feature/a&b\"}")
                }
                "/repos/synthetic/todo/branches/feature%2Fa%26b" => ("404 Not Found", "{}"),
                _ => ("500 Internal Server Error", "unexpected request"),
            };
            write!(
                stream,
                "HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            )
            .unwrap();
        }
        requests
    });
    let cfg = SyncConfig {
        provider: "github".into(),
        url,
        repo: "synthetic/todo".into(),
        branch: "feature/a&b".into(),
        token: "synthetic-token".into(),
        ..SyncConfig::default()
    };
    let result = github_read(&cfg);
    stop.store(true, Ordering::SeqCst);
    (result, worker.join().unwrap())
}

#[test]
/// 验证首次 GitHub 同步接受已存在的非默认分支并编码分支名。
fn github_first_sync_accepts_an_existing_nondefault_branch_and_encodes_its_name() {
    let (result, requests) = github_missing_document(true);
    assert_eq!(result.unwrap(), None);
    assert_eq!(requests.len(), 3);
    assert_eq!(
        requests[2],
        "/repos/synthetic/todo/branches/feature%2Fa%26b"
    );
}

#[test]
/// 验证目标 GitHub 分支不存在时在任何写操作前返回错误。
fn github_missing_branch_still_reports_an_error_before_writing() {
    let (result, requests) = github_missing_document(false);
    assert!(result.unwrap_err().contains("分支「feature/a&b」不存在"));
    assert_eq!(requests.len(), 3);
}

#[test]
/// 验证共享设置使用独立更新时间，任务更新时间较新也不会覆盖较新的设置。
fn settings_only_edits_survive_sync_and_task_edits_do_not_override_them() {
    let c = fixture();
    save_setting(&c, "theme", "light").unwrap();
    let stale = read_local(&c, "remote").unwrap();
    save_setting(&c, "theme", "dark").unwrap();
    let local = read_local(&c, "local").unwrap();
    assert!(compare_timestamps(&local.settings_updated_at, &stale.settings_updated_at).is_gt());
    let mut remote = stale.clone();
    remote.tasks[0].updated_at = "2099-01-01T00:00:00Z".into();
    remote.updated_at = remote.tasks[0].updated_at.clone();
    let merged = merge(&local, &remote);
    assert_eq!(merged.settings.get("theme").unwrap(), "dark");
    apply(&c, &merged).unwrap();
    assert_eq!(
        read_local(&c, "local").unwrap().settings_updated_at,
        local.settings_updated_at
    );
    let old_clock = get_setting(&c, "sync.settingsUpdatedAt").unwrap();
    save_setting(&c, "sync.config", "secret").unwrap();
    assert_eq!(
        get_setting(&c, "sync.settingsUpdatedAt").unwrap(),
        old_clock
    );
    assert!(!read_local(&c, "local")
        .unwrap()
        .settings
        .contains_key("sync.config"));
}

#[test]
/// 验证更新配置和检查历史不上传、不被远端覆盖且不推进共享设置时钟。
fn update_preferences_and_check_history_stay_on_the_current_device() {
    let c = fixture();
    save_setting(&c, "theme", "light").unwrap();
    let old_clock = get_setting(&c, "sync.settingsUpdatedAt").unwrap();
    for key in ["updates.config", "updates.history"] {
        save_setting(&c, key, "local-value").unwrap();
    }
    assert_eq!(
        get_setting(&c, "sync.settingsUpdatedAt").unwrap(),
        old_clock
    );
    let mut remote = read_local(&c, "remote").unwrap();
    assert!(!remote.settings.contains_key("updates.config"));
    assert!(!remote.settings.contains_key("updates.history"));
    for key in ["updates.config", "updates.history"] {
        remote.settings.insert(key.into(), "remote-value".into());
    }
    apply(&c, &remote).unwrap();
    for key in ["updates.config", "updates.history"] {
        assert_eq!(get_setting(&c, key).as_deref(), Some("local-value"));
    }
}

#[test]
/// 验证分组删除墓碑抵御旧设备复活，并兼容缺失新字段的旧文档。
fn group_tombstones_survive_stale_devices_and_legacy_json() {
    let c = fixture();
    let mut stale = read_local(&c, "remote").unwrap();
    stale.groups.push(Group {
        id: "group".into(),
        name: "group".into(),
        sort_order: 1.0,
        collapsed: false,
        created_at: "2026-01-01T00:00:00Z".into(),
        updated_at: "2026-01-01T00:00:00Z".into(),
    });
    stale.lists[0].group_id = Some("group".into());
    apply(&c, &stale).unwrap();
    let mut local = stale.clone();
    local
        .group_tombstones
        .insert("group".into(), "2026-01-02T00:00:00Z".into());
    local.groups.clear();
    local.lists[0].group_id = None;
    for merged in [merge(&local, &stale), merge(&stale, &local)] {
        assert!(merged.groups.is_empty());
        assert!(merged.lists[0].group_id.is_none());
        apply(&c, &merged).unwrap();
        let reread = read_local(&c, "local").unwrap();
        assert!(reread.groups.is_empty());
        assert!(reread.group_tombstones.contains_key("group"));
    }
    let mut legacy = serde_json::to_value(stale).unwrap();
    legacy.as_object_mut().unwrap().remove("groupTombstones");
    legacy.as_object_mut().unwrap().remove("settingsUpdatedAt");
    let legacy: SyncDoc = serde_json::from_value(legacy).unwrap();
    assert!(legacy.group_tombstones.is_empty());
    assert!(legacy.settings_updated_at.is_empty());
}
