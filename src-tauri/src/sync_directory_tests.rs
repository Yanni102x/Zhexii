use super::*;
use std::collections::HashSet;
use std::io::{BufRead, BufReader, Write};
use std::net::TcpListener;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

/// 建立合成清单和任务的内存数据库。
fn fixture() -> Connection {
    let c = crate::db::test_connection();
    c.execute_batch(
        "INSERT INTO lists (id, name, is_default, created_at, updated_at)
         VALUES ('list', 'synthetic list', 1, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
         INSERT INTO tasks (id, list_id, title, created_at, updated_at)
         VALUES ('task', 'list', 'synthetic task', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');",
    ).unwrap();
    c
}

/// 读取基础同步文档并附加指定数量的合成附件元数据。
fn document(c: &Connection, files: usize) -> SyncDoc {
    let mut doc = read_local(c, "synthetic").unwrap();
    for index in 0..files {
        doc.attachments.push(Attachment {
            id: format!("file-{index}"),
            task_id: "task".into(),
            name: format!("file-{index}.txt"),
            size: 4,
            rel_path: format!("file-{index}.txt"),
            created_at: "2026-01-01T00:00:00Z".into(),
            deleted_at: None,
        });
    }
    doc
}

/// 在测试临时根目录下生成独立同步目录。
fn temp_root() -> PathBuf {
    std::env::var_os("PEOPLES_TODO_TEST_TMP")
        .map(PathBuf::from)
        .unwrap_or_else(|| std::env::temp_dir().join("peoples-todo-tests"))
        .join(format!("sync-directory-{}", new_id()))
}

#[derive(Default)]
struct DavState {
    dirs: HashSet<String>,
    files: HashMap<String, Vec<u8>>,
    requests: Vec<(String, String)>,
    denied: Option<String>,
}

struct DavServer {
    url: String,
    state: Arc<Mutex<DavState>>,
    stop: Arc<AtomicBool>,
    worker: Option<std::thread::JoinHandle<()>>,
}

impl DavServer {
    /// 启动内存 WebDAV 桩服务，记录请求并模拟目录、附件和条件写行为。
    fn new() -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}/dav", listener.local_addr().unwrap());
        listener.set_nonblocking(true).unwrap();
        let state = Arc::new(Mutex::new(DavState::default()));
        state.lock().unwrap().dirs.insert("/dav/".into());
        let stop = Arc::new(AtomicBool::new(false));
        let worker_state = state.clone();
        let worker_stop = stop.clone();
        let worker = std::thread::spawn(move || {
            while !worker_stop.load(Ordering::SeqCst) {
                let (mut stream, _) = match listener.accept() {
                    Ok(connection) => connection,
                    Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                        std::thread::sleep(Duration::from_millis(2));
                        continue;
                    }
                    Err(error) => panic!("test server accept failed: {error}"),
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
                let mut parts = line.split_whitespace();
                let method = parts.next().unwrap().to_string();
                let path = parts.next().unwrap().to_string();
                let mut length = 0;
                let mut authorized = false;
                let mut if_match = None;
                let mut if_none_match = false;
                loop {
                    line.clear();
                    if reader.read_line(&mut line).unwrap() == 0 || line == "\r\n" {
                        break;
                    }
                    if let Some((key, value)) = line.split_once(':') {
                        if key.eq_ignore_ascii_case("content-length") {
                            length = value.trim().parse::<usize>().unwrap();
                        }
                        if key.eq_ignore_ascii_case("authorization") {
                            authorized = value.trim() == basic_auth("synthetic", "password");
                        }
                        if key.eq_ignore_ascii_case("if-match") {
                            if_match = Some(value.trim().to_string());
                        }
                        if key.eq_ignore_ascii_case("if-none-match") {
                            if_none_match = value.trim() == "*";
                        }
                    }
                }
                let mut body = vec![0; length];
                reader.read_exact(&mut body).unwrap();
                drop(reader);
                let (status, response) = {
                    let mut state = worker_state.lock().unwrap();
                    state.requests.push((method.clone(), path.clone()));
                    let parent = path
                        .trim_end_matches('/')
                        .rsplit_once('/')
                        .map(|(dir, _)| format!("{dir}/"))
                        .unwrap();
                    if !authorized {
                        (401, Vec::new())
                    } else if method == "MKCOL" {
                        if state.denied.as_ref() == Some(&path) {
                            (403, Vec::new())
                        } else if state.dirs.contains(&path)
                            || state.files.contains_key(path.trim_end_matches('/'))
                        {
                            (405, Vec::new())
                        } else if !state.dirs.contains(&parent) {
                            (409, Vec::new())
                        } else {
                            state.dirs.insert(path);
                            (201, Vec::new())
                        }
                    } else if method == "PROPFIND" {
                        let resource = if state.dirs.contains(&path) {
                            "<d:collection/>"
                        } else {
                            ""
                        };
                        (207, format!("<d:multistatus xmlns:d=\"DAV:\"><d:response><d:propstat><d:prop><d:resourcetype>{resource}</d:resourcetype></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>").into_bytes())
                    } else if method == "PUT" {
                        let current = state
                            .files
                            .get(&path)
                            .map(|bytes| format!("\"{}\"", sha256_hex(bytes)));
                        if (if_none_match && current.is_some())
                            || if_match
                                .as_ref()
                                .is_some_and(|value| current.as_ref() != Some(value))
                        {
                            (412, Vec::new())
                        } else if !state.dirs.contains(&parent) {
                            (409, Vec::new())
                        } else {
                            state.files.insert(path, body);
                            (201, Vec::new())
                        }
                    } else if method == "GET" || method == "HEAD" {
                        match state.files.get(&path) {
                            Some(bytes) => (
                                200,
                                if method == "HEAD" {
                                    Vec::new()
                                } else {
                                    bytes.clone()
                                },
                            ),
                            None => (404, Vec::new()),
                        }
                    } else {
                        (405, Vec::new())
                    }
                };
                write!(
                    stream,
                    "HTTP/1.1 {status} Test\r\nETag: \"{}\"\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    sha256_hex(&response),
                    response.len()
                )
                .unwrap();
                stream.write_all(&response).unwrap();
            }
        });
        Self {
            url,
            state,
            stop,
            worker: Some(worker),
        }
    }

    /// 生成连接到该 WebDAV 桩的合成配置。
    fn config(&self) -> SyncConfig {
        SyncConfig {
            provider: "webdav".into(),
            url: self.url.clone(),
            username: "synthetic".into(),
            password: "password".into(),
            ..SyncConfig::default()
        }
    }

    /// 在旧根路径写入合成文档与附件，用于迁移场景。
    fn seed_legacy(&self, doc: &SyncDoc) {
        let mut state = self.state.lock().unwrap();
        state.files.insert(
            format!("/dav/{DEFAULT_FILE}"),
            serde_json::to_vec(doc).unwrap(),
        );
        state.dirs.insert("/dav/files/".into());
        for item in &doc.attachments {
            state
                .files
                .insert(format!("/dav/files/{}", item.rel_path), b"test".to_vec());
        }
    }
}

impl Drop for DavServer {
    /// 停止 WebDAV 桩线程并等待退出。
    fn drop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
        if let Some(worker) = self.worker.take() {
            worker.join().unwrap();
        }
    }
}

#[test]
/// 验证各提供方默认使用专用同步目录，并在基路径已是该目录时不重复嵌套。
fn all_providers_use_the_dedicated_directory_and_reuse_an_explicit_directory() {
    for provider in ["webdav", "folder", "github", "s3"] {
        let mut cfg = SyncConfig {
            provider: provider.into(),
            ..SyncConfig::default()
        };
        assert_eq!(cfg.file_name(), "PeoplesTodo-Sync/peoples-todo-sync.json");
        assert_eq!(file_key(&cfg, "a.txt"), "PeoplesTodo-Sync/files/a.txt");
        cfg.path = "nested/custom.json".into();
        assert_eq!(cfg.file_name(), "PeoplesTodo-Sync/nested/custom.json");
        assert_eq!(
            file_key(&cfg, "a.txt"),
            "PeoplesTodo-Sync/nested/files/a.txt"
        );
        cfg.path = "PeoplesTodo-Sync/custom.json".into();
        assert_eq!(cfg.file_name(), "PeoplesTodo-Sync/custom.json");
    }
    for (provider, base) in [
        ("webdav", "https://example.invalid/dav/PeoplesTodo-Sync/"),
        ("folder", r"D:\Sync\PeoplesTodo-Sync\"),
    ] {
        let mut cfg = SyncConfig {
            provider: provider.into(),
            url: base.into(),
            folder_path: base.into(),
            ..SyncConfig::default()
        };
        assert_eq!(cfg.file_name(), DEFAULT_FILE);
        cfg.path = "PeoplesTodo-Sync/custom.json".into();
        assert_eq!(cfg.file_name(), "custom.json");
    }
}

#[test]
/// 验证绝对路径、父目录和空路径段无法通过远端读取入口。
fn invalid_paths_cannot_escape_the_sync_directory() {
    for path in [
        "../elsewhere.json",
        "/root.json",
        "nested/../../outside",
        "a//b",
        "a/./b",
        "D:/file",
        "a\\..\\file",
        "a/",
    ] {
        let cfg = SyncConfig {
            path: path.into(),
            ..SyncConfig::default()
        };
        assert!(read_sync_source(&cfg).is_err(), "{path}");
    }
}

#[test]
/// 验证 GitHub、S3 和 WebDAV 路径保持目录边界并正确编码特殊字符。
fn github_and_s3_keys_and_webdav_urls_are_scoped_and_encoded() {
    let mut cfg = SyncConfig {
        provider: "github".into(),
        repo: "synthetic/todo".into(),
        path: "中文/space #.json".into(),
        ..SyncConfig::default()
    };
    assert!(
        github_endpoint(&cfg).ends_with("/PeoplesTodo-Sync/%E4%B8%AD%E6%96%87/space%20%23.json")
    );
    cfg.url = "https://example.invalid/dav/".into();
    assert!(webdav_url(&cfg, &cfg.file_name())
        .ends_with("/PeoplesTodo-Sync/%E4%B8%AD%E6%96%87/space%20%23.json"));
    cfg.url = "https://example.invalid".into();
    cfg.bucket = "synthetic".into();
    assert!(s3_url_for(&cfg, &cfg.file_name())
        .0
        .contains("/synthetic/PeoplesTodo-Sync/"));
}

#[test]
/// 验证 WebDAV 在文档与附件 PUT 前建好嵌套目录，并识别已存在 collection。
fn webdav_creates_nested_directories_before_put_and_handles_existing_collections() {
    let server = DavServer::new();
    let mut cfg = server.config();
    cfg.path = "nested/custom.json".into();
    let c = fixture();
    let doc = document(&c, 1);
    apply(&c, &doc).unwrap();
    let local = temp_root();
    std::fs::create_dir_all(&local).unwrap();
    std::fs::write(local.join("file-0.txt"), b"test").unwrap();
    assert!(run_sync(&c, &cfg, &local).unwrap().pushed);
    assert!(!run_sync(&c, &cfg, &local).unwrap().pushed);
    let state = server.state.lock().unwrap();
    assert!(state.dirs.contains("/dav/PeoplesTodo-Sync/nested/files/"));
    assert!(state
        .files
        .contains_key("/dav/PeoplesTodo-Sync/nested/custom.json"));
    assert!(state
        .requests
        .iter()
        .any(|(method, _)| method == "PROPFIND"));
    assert!(state
        .files
        .keys()
        .all(|key| key.starts_with("/dav/PeoplesTodo-Sync/")));
}

#[test]
/// 验证连接检查只读，不会创建 WebDAV 目录。
fn webdav_read_only_connection_check_does_not_create_directories() {
    let server = DavServer::new();
    assert!(read_sync_source(&server.config()).unwrap().0.is_none());
    let state = server.state.lock().unwrap();
    assert_eq!(state.dirs.len(), 1);
    assert!(state.requests.iter().all(|(method, _)| method == "GET"));
}

#[test]
/// 验证 WebDAV 基地址显式指向专用目录时仅创建该目录层级。
fn webdav_can_create_an_explicit_dedicated_base_without_nesting_it_again() {
    let server = DavServer::new();
    let mut cfg = server.config();
    cfg.url.push_str("/PeoplesTodo-Sync/");
    assert!(run_sync(&fixture(), &cfg, &temp_root()).unwrap().pushed);
    let state = server.state.lock().unwrap();
    assert!(state
        .files
        .contains_key("/dav/PeoplesTodo-Sync/peoples-todo-sync.json"));
    assert!(!state
        .dirs
        .iter()
        .any(|path| path.contains("PeoplesTodo-Sync/PeoplesTodo-Sync")));
}

#[cfg(windows)]
#[test]
/// 验证 Windows 盘符根路径生成的附件路径仍为绝对路径。
fn folder_drive_root_remains_absolute_for_attachments() {
    let cfg = SyncConfig {
        provider: "folder".into(),
        folder_path: r"D:\".into(),
        ..SyncConfig::default()
    };
    assert_eq!(
        folder_path(&cfg, &file_key(&cfg, "a.txt")),
        PathBuf::from(r"D:\PeoplesTodo-Sync\files\a.txt")
    );
}

#[test]
/// 验证旧 WebDAV 文档的全部附件在新文档发布前迁移，且旧文档保持不变。
fn webdav_migrates_all_legacy_attachments_before_publishing_and_leaves_old_data_untouched() {
    let server = DavServer::new();
    let cfg = server.config();
    let c = fixture();
    let doc = document(&c, MAX_FILE_OPS + 3);
    server.seed_legacy(&doc);
    let before = server.state.lock().unwrap().files[&format!("/dav/{DEFAULT_FILE}")].clone();
    let local = temp_root();
    let report = run_sync(&c, &cfg, &local).unwrap();
    assert_eq!(report.files_up, doc.attachments.len());
    assert_eq!(report.files_down, doc.attachments.len());
    assert!(report.pushed);
    {
        let mut state = server.state.lock().unwrap();
        assert_eq!(state.files[&format!("/dav/{DEFAULT_FILE}")], before);
        let published: SyncDoc =
            serde_json::from_slice(&state.files[&format!("/dav/{SYNC_DIRECTORY}/{DEFAULT_FILE}")])
                .unwrap();
        for item in &published.attachments {
            assert_eq!(
                state.files[&format!("/dav/{SYNC_DIRECTORY}/files/{}", item.rel_path)],
                b"test"
            );
        }
        let mut stale = doc.clone();
        stale.tasks[0].title = "obsolete legacy content".into();
        stale.tasks[0].updated_at = "2099-01-01T00:00:00Z".into();
        state.files.insert(
            format!("/dav/{DEFAULT_FILE}"),
            serde_json::to_vec(&stale).unwrap(),
        );
        state.requests.clear();
    }
    assert!(!run_sync(&c, &cfg, &local).unwrap().pushed);
    assert_eq!(
        read_local(&c, "test").unwrap().tasks[0].title,
        "synthetic task"
    );
    assert!(!server
        .state
        .lock()
        .unwrap()
        .requests
        .iter()
        .any(|(_, path)| path == &format!("/dav/{DEFAULT_FILE}")));
}

#[test]
/// 验证旧路径和本机都缺少附件时阻止发布新的同步文档。
fn webdav_missing_legacy_attachment_blocks_new_document_publication() {
    let server = DavServer::new();
    let c = fixture();
    let doc = document(&c, 1);
    server.seed_legacy(&doc);
    server
        .state
        .lock()
        .unwrap()
        .files
        .remove("/dav/files/file-0.txt");
    let result = run_sync(&c, &server.config(), &temp_root());
    assert!(result.unwrap_err().contains("无法迁移附件"));
    let state = server.state.lock().unwrap();
    assert!(!state
        .files
        .contains_key(&format!("/dav/{SYNC_DIRECTORY}/{DEFAULT_FILE}")));
    assert!(state.files.contains_key(&format!("/dav/{DEFAULT_FILE}")));
}

#[test]
/// 验证 WebDAV 目录权限失败或目标被文件占用时不发布文档。
fn webdav_directory_permission_failure_or_file_collision_never_publishes() {
    for collision in [false, true] {
        let server = DavServer::new();
        {
            let mut state = server.state.lock().unwrap();
            if collision {
                state
                    .files
                    .insert("/dav/PeoplesTodo-Sync".into(), b"unrelated file".to_vec());
            } else {
                state.denied = Some("/dav/PeoplesTodo-Sync/".into());
            }
        }
        let error = run_sync(&fixture(), &server.config(), &temp_root()).unwrap_err();
        assert!(
            error.contains(if collision {
                "已被文件占用"
            } else {
                "HTTP 403"
            }),
            "{error}"
        );
        assert!(!server
            .state
            .lock()
            .unwrap()
            .requests
            .iter()
            .any(|(method, _)| method == "PUT"));
    }
}

#[test]
/// 验证文件夹提供方迁移远端独有附件到新专用目录，保留根目录旧文档。
fn folder_sync_migrates_remote_only_files_without_writing_to_the_root() {
    let c = fixture();
    let doc = document(&c, MAX_FILE_OPS + 1);
    let root = temp_root();
    let cfg = SyncConfig {
        provider: "folder".into(),
        folder_path: root.to_string_lossy().into(),
        ..SyncConfig::default()
    };
    let legacy = SyncConfig {
        legacy_path: true,
        ..cfg.clone()
    };
    write_remote(&legacy, &serde_json::to_string(&doc).unwrap()).unwrap();
    for item in &doc.attachments {
        remote_file_write(&legacy, &file_key(&legacy, &item.rel_path), b"test").unwrap();
    }
    let before = std::fs::read(remote_path(&legacy)).unwrap();
    let report = run_sync(&c, &cfg, &root.join("local-device-files")).unwrap();
    assert!(report.pushed);
    assert_eq!(report.files_up, doc.attachments.len());
    assert_eq!(std::fs::read(remote_path(&legacy)).unwrap(), before);
    assert!(root
        .join("PeoplesTodo-Sync/peoples-todo-sync.json")
        .is_file());
    for item in &doc.attachments {
        assert_eq!(
            remote_file_read(&cfg, &file_key(&cfg, &item.rel_path))
                .unwrap()
                .unwrap(),
            b"test"
        );
    }
}
