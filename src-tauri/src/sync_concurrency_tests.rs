use super::*;
use base64::Engine;
use std::io::{BufRead, BufReader, Write};
use std::net::TcpListener;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc,
};

/// 建立只含合成清单和任务的内存数据库。
fn fixture() -> Connection {
    let c = crate::db::test_connection();
    c.execute_batch(
        "INSERT INTO lists (id, name, is_default, created_at, updated_at)
        VALUES ('list', 'synthetic', 1, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
        INSERT INTO tasks (id, list_id, title, created_at, updated_at)
        VALUES ('task', 'list', 'original', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');",
    )
    .unwrap();
    c
}

struct RemoteState {
    doc: Option<SyncDoc>,
    template: SyncDoc,
    revision: usize,
    conflicts: usize,
    writes: usize,
    reads: usize,
    conditions: Vec<String>,
    etag: Option<String>,
    on_get: Option<Box<dyn FnOnce() + Send>>,
    on_put: Option<Box<dyn FnOnce() + Send>>,
}
struct Server {
    cfg: SyncConfig,
    state: Arc<Mutex<RemoteState>>,
    stop: Arc<AtomicBool>,
    worker: Option<std::thread::JoinHandle<()>>,
}
impl Server {
    /// 启动仅监听回环地址的合成远端服务，并用互斥状态记录读取、条件写、冲突与注入钩子。
    fn new(provider: &str, doc: Option<SyncDoc>) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let cfg = SyncConfig {
            provider: provider.into(),
            url: format!("http://{}", listener.local_addr().unwrap()),
            repo: "synthetic/todo".into(),
            branch: "main".into(),
            token: "synthetic-token".into(),
            bucket: "synthetic".into(),
            access_key: new_id(),
            secret_key: new_id(),
            ..SyncConfig::default()
        };
        let template = read_local(&fixture(), "remote").unwrap();
        let state = Arc::new(Mutex::new(RemoteState {
            doc,
            template,
            revision: 1,
            conflicts: 0,
            writes: 0,
            reads: 0,
            conditions: Vec::new(),
            etag: Some("strong".into()),
            on_get: None,
            on_put: None,
        }));
        let stop = Arc::new(AtomicBool::new(false));
        let thread_state = state.clone();
        let thread_stop = stop.clone();
        let provider = provider.to_string();
        let worker = std::thread::spawn(move || {
            while !thread_stop.load(Ordering::SeqCst) {
                let (mut stream, _) = match listener.accept() {
                    Ok(pair) => pair,
                    Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                        std::thread::sleep(Duration::from_millis(2));
                        continue;
                    }
                    Err(e) => panic!("{e}"),
                };
                stream.set_nonblocking(false).unwrap();
                stream
                    .set_read_timeout(Some(Duration::from_secs(5)))
                    .unwrap();
                stream
                    .set_write_timeout(Some(Duration::from_secs(5)))
                    .unwrap();
                let mut reader = BufReader::new(&mut stream);
                let mut line = String::new();
                reader.read_line(&mut line).unwrap();
                let parts: Vec<_> = line.split_whitespace().map(str::to_string).collect();
                let (method, path) = (&parts[0], &parts[1]);
                let mut headers = HashMap::new();
                loop {
                    line.clear();
                    if reader.read_line(&mut line).unwrap() == 0 || line == "\r\n" {
                        break;
                    }
                    if let Some((key, value)) = line.split_once(':') {
                        headers.insert(key.to_ascii_lowercase(), value.trim().to_string());
                    }
                }
                let size = headers
                    .get("content-length")
                    .and_then(|v| v.parse().ok())
                    .unwrap_or(0);
                let mut body = vec![0; size];
                reader.read_exact(&mut body).unwrap();
                drop(reader);
                let mut state = thread_state.lock().unwrap();
                let document_path = path
                    .split('?')
                    .next()
                    .unwrap()
                    .ends_with("/PeoplesTodo-Sync/peoples-todo-sync.json");
                let mut etag = None;
                let (status, response) = if method == "MKCOL" {
                    (201, String::new())
                } else if path == "/repos/synthetic/todo" {
                    (200, r#"{"default_branch":"main"}"#.into())
                } else if document_path && method == "GET" {
                    state.reads += 1;
                    if let Some(hook) = state.on_get.take() {
                        hook();
                    }
                    match &state.doc {
                        None => (404, String::new()),
                        Some(doc) => {
                            let text = serde_json::to_string(doc).unwrap();
                            etag = state.etag.as_ref().map(|kind| {
                                if kind == "strong" {
                                    format!("\"r{}\"", state.revision)
                                } else {
                                    kind.clone()
                                }
                            });
                            (
                                200,
                                if provider == "github" {
                                    serde_json::json!({"sha":format!("r{}", state.revision),
                                "content":base64::engine::general_purpose::STANDARD.encode(text)})
                                    .to_string()
                                } else {
                                    text
                                },
                            )
                        }
                    }
                } else if document_path && method == "PUT" {
                    if let Some(hook) = state.on_put.take() {
                        hook();
                    }
                    let (submitted, document) = if provider == "github" {
                        let json: serde_json::Value = serde_json::from_slice(&body).unwrap();
                        let bytes = base64::engine::general_purpose::STANDARD
                            .decode(json["content"].as_str().unwrap())
                            .unwrap();
                        (
                            json["sha"].as_str().unwrap_or("missing").to_string(),
                            serde_json::from_slice::<SyncDoc>(&bytes).unwrap(),
                        )
                    } else {
                        let condition = headers.get("if-match").cloned().unwrap_or_else(|| {
                            assert_eq!(headers.get("if-none-match").map(String::as_str), Some("*"));
                            "missing".into()
                        });
                        if provider == "s3" {
                            let auth = &headers["authorization"];
                            assert!(auth.contains(if condition == "missing" {
                                "SignedHeaders=host;if-none-match;"
                            } else {
                                "SignedHeaders=host;if-match;"
                            }));
                        }
                        (condition, serde_json::from_slice::<SyncDoc>(&body).unwrap())
                    };
                    state.conditions.push(submitted.clone());
                    if state.conflicts > 0 {
                        state.conflicts -= 1;
                        state.revision += 1;
                        let mut updated =
                            state.doc.clone().unwrap_or_else(|| state.template.clone());
                        if !updated.tasks.iter().any(|t| t.id == "remote-concurrent") {
                            let mut task = updated.tasks[0].clone();
                            task.id = "remote-concurrent".into();
                            task.title = "created on another device".into();
                            updated.tasks.push(task);
                        }
                        state.doc = Some(updated);
                    }
                    let expected = if state.doc.is_none() {
                        "missing".into()
                    } else if provider == "github" {
                        format!("r{}", state.revision)
                    } else {
                        format!("\"r{}\"", state.revision)
                    };
                    if submitted != expected {
                        (if provider == "github" { 409 } else { 412 }, String::new())
                    } else {
                        state.doc = Some(document);
                        state.revision += 1;
                        state.writes += 1;
                        (200, String::new())
                    }
                } else {
                    (404, String::new())
                };
                drop(state);
                let etag = etag
                    .map(|value| format!("ETag: {value}\r\n"))
                    .unwrap_or_default();
                write!(stream, "HTTP/1.1 {status} Test\r\n{etag}Content-Length: {}\r\nConnection: close\r\n\r\n{response}", response.len()).unwrap();
            }
        });
        Self {
            cfg,
            state,
            stop,
            worker: Some(worker),
        }
    }
}
impl Drop for Server {
    /// 停止合成远端线程并等待其退出。
    fn drop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
        self.worker.take().unwrap().join().unwrap();
    }
}

/// 在测试数据库中更新合成任务备注和版本时间。
fn local_change(c: &Connection) {
    c.execute("UPDATE tasks SET note = 'local change', updated_at = '2026-01-02T00:00:00Z' WHERE id = 'task'", []).unwrap();
}

#[test]
/// 验证云端条件写冲突后重新读取远端版本、重新合并，并保留双方并发改动。
fn all_cloud_providers_retry_conflicts_against_the_version_that_was_read() {
    for provider in ["github", "webdav", "s3"] {
        for exists in [true, false] {
            let c = fixture();
            let initial = read_local(&c, "remote").unwrap();
            local_change(&c);
            let server = Server::new(provider, exists.then_some(initial));
            server.state.lock().unwrap().conflicts = 1;
            assert!(
                run_sync(&c, &server.cfg, Path::new("unused-synthetic-files"))
                    .unwrap()
                    .pushed
            );
            let remote = server.state.lock().unwrap();
            assert_eq!(remote.writes, 1);
            assert_eq!(remote.conditions.len(), 2);
            assert_eq!(remote.reads, 2);
            assert_eq!(
                remote.conditions[0],
                if !exists {
                    "missing"
                } else if provider == "github" {
                    "r1"
                } else {
                    "\"r1\""
                }
            );
            assert_eq!(
                remote.conditions[1],
                if provider == "github" { "r2" } else { "\"r2\"" }
            );
            let doc = remote.doc.as_ref().unwrap();
            assert_eq!(
                doc.tasks.iter().find(|t| t.id == "task").unwrap().note,
                "local change"
            );
            assert!(doc.tasks.iter().any(|t| t.id == "remote-concurrent"));
            assert!(read_local(&c, "local")
                .unwrap()
                .tasks
                .iter()
                .any(|t| t.id == "remote-concurrent"));
        }
    }
}

#[test]
/// 验证 WebDAV/S3 缺少强 ETag 时不写远端，并验证持续冲突达到四轮上限后不记成功时间。
fn unversioned_webdav_and_s3_refuse_writes_and_conflicts_have_a_retry_limit() {
    for provider in ["webdav", "s3"] {
        for etag in [None, Some("W/\"weak\"".to_string())] {
            let c = fixture();
            let server = Server::new(provider, Some(read_local(&c, "remote").unwrap()));
            server.state.lock().unwrap().etag = etag;
            local_change(&c);
            let before = payload_key(&read_local(&c, "local").unwrap());
            assert!(
                run_sync(&c, &server.cfg, Path::new("unused-synthetic-files"))
                    .unwrap_err()
                    .contains("ETag")
            );
            assert_eq!(payload_key(&read_local(&c, "local").unwrap()), before);
            assert_eq!(server.state.lock().unwrap().conditions.len(), 0);
        }
    }
    let c = fixture();
    let server = Server::new("github", Some(read_local(&c, "remote").unwrap()));
    local_change(&c);
    server.state.lock().unwrap().conflicts = 10;
    assert!(
        run_sync(&c, &server.cfg, Path::new("unused-synthetic-files"))
            .unwrap_err()
            .contains("持续变化")
    );
    assert_eq!(server.state.lock().unwrap().conditions.len(), 4);
    assert!(get_setting(&c, "sync.lastAt").is_none());
}

#[test]
/// 在网络读写钩子中并发尝试获取数据库，验证网络期间已释放锁且交错本地编辑可在下一轮同步。
fn network_download_and_upload_release_the_database_and_preserve_interleaved_edits() {
    let c = fixture();
    let server = Server::new("webdav", Some(read_local(&c, "remote").unwrap()));
    save_setting(
        &c,
        "sync.config",
        &serde_json::to_string(&server.cfg).unwrap(),
    )
    .unwrap();
    let db = Arc::new(Mutex::new(c));
    let download_db = db.clone();
    let upload_db = db.clone();
    server.state.lock().unwrap().on_get = Some(Box::new(move || {
        let c = download_db
            .try_lock()
            .expect("network download must not hold the database mutex");
        local_change(&c);
    }));
    server.state.lock().unwrap().on_put = Some(Box::new(move || {
        let c = upload_db
            .try_lock()
            .expect("network upload must not hold the database mutex");
        c.execute("UPDATE tasks SET title = 'edited during upload', updated_at = '2026-01-03T00:00:00Z' WHERE id = 'task'", []).unwrap();
    }));
    run_sync(
        db.as_ref(),
        &server.cfg,
        Path::new("unused-synthetic-files"),
    )
    .unwrap();
    assert_eq!(
        read_local(&db.lock().unwrap(), "local").unwrap().tasks[0].title,
        "edited during upload"
    );
    assert_eq!(
        server.state.lock().unwrap().doc.as_ref().unwrap().tasks[0].note,
        "local change"
    );
    run_sync(
        db.as_ref(),
        &server.cfg,
        Path::new("unused-synthetic-files"),
    )
    .unwrap();
    assert_eq!(
        server.state.lock().unwrap().doc.as_ref().unwrap().tasks[0].title,
        "edited during upload"
    );
}

#[test]
/// 在下载期间改变同步配置或 generation，验证旧同步停止且不应用过期远端数据。
fn changing_configuration_or_restoring_data_cancels_an_in_flight_download() {
    for restore in [false, true] {
        let c = fixture();
        let mut remote = read_local(&c, "remote").unwrap();
        remote.tasks[0].title = "old download".into();
        remote.tasks[0].updated_at = "2099-01-01T00:00:00Z".into();
        let server = Server::new("webdav", Some(remote));
        save_setting(
            &c,
            "sync.config",
            &serde_json::to_string(&server.cfg).unwrap(),
        )
        .unwrap();
        let db = Arc::new(Mutex::new(c));
        let changing = db.clone();
        server.state.lock().unwrap().on_get = Some(Box::new(move || {
            let c = changing.try_lock().unwrap();
            if restore {
                put_setting(&c, "sync.generation", "new-dataset").unwrap();
            } else {
                save_setting(&c, "sync.config", r#"{"provider":"off"}"#).unwrap();
            }
        }));
        assert!(run_sync(
            db.as_ref(),
            &server.cfg,
            Path::new("unused-synthetic-files")
        )
        .unwrap_err()
        .contains("已停止旧同步"));
        assert_eq!(
            read_local(&db.lock().unwrap(), "local").unwrap().tasks[0].title,
            "original"
        );
        assert_eq!(server.state.lock().unwrap().writes, 0);
    }
}

#[test]
/// 验证文件夹同步以读到的内容摘要作条件版本，过期写入返回冲突并保留较新文件。
fn folder_writes_compare_the_read_revision_before_replacing_the_document() {
    let dir = std::env::temp_dir().join(format!("todo-cas-{}", new_id()));
    let cfg = SyncConfig {
        provider: "folder".into(),
        folder_path: dir.to_string_lossy().to_string(),
        ..SyncConfig::default()
    };
    assert_eq!(
        write_remote_snapshot(&cfg, "first", None).unwrap(),
        WriteOutcome::Written
    );
    let read = read_remote_snapshot(&cfg).unwrap();
    assert_eq!(
        write_remote_snapshot(&cfg, "second", read.revision.as_deref()).unwrap(),
        WriteOutcome::Written
    );
    assert_eq!(
        write_remote_snapshot(&cfg, "stale", read.revision.as_deref()).unwrap(),
        WriteOutcome::Conflict
    );
    assert_eq!(
        read_remote_snapshot(&cfg).unwrap().body.as_deref(),
        Some("second")
    );
    std::fs::remove_dir_all(dir).unwrap();
}
