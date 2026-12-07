//! 远端文档快照、版本条件写入，以及文件夹 / WebDAV / HTTP 传输。
//! GitHub Contents 和 S3 SigV4 分别封装在独立模块中。

use super::github::{github_snapshot, github_write};
use super::s3::{
    aws_encode_path, s3_request_for, s3_signed_headers_for, s3_signed_headers_with, s3_url_for,
    sha256_hex,
};
use super::{SyncConfig, SyncDoc};
use crate::db::new_id;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::time::Duration;

const HTTP_TIMEOUT: Duration = Duration::from_secs(25);

/// 根据同步文档所在子目录生成对应附件远端键。
pub(super) fn file_key(cfg: &SyncConfig, rel: &str) -> String {
    let name = cfg.file_name();
    match name.rsplit_once('/') {
        Some((prefix, _)) => format!("{prefix}/files/{rel}"),
        None => format!("files/{rel}"),
    }
}

/// 将本地文件夹基路径与同步文档相对路径组合。
pub(super) fn remote_path(cfg: &SyncConfig) -> String {
    let base = cfg.folder_path.trim();
    let file = cfg.file_name();
    if base.is_empty() {
        file
    } else {
        format!("{}/{}", base.trim_end_matches(['/', '\\']), file)
    }
}

#[derive(Default)]
pub(super) struct RemoteSnapshot {
    pub(super) body: Option<String>,
    pub(super) revision: Option<String>,
}

#[derive(Debug, PartialEq)]
pub(super) enum WriteOutcome {
    Written,
    Conflict,
}

/// The version always describes the destination; legacy data is read-only during migration.
/// 优先读取新路径；仅新文档缺失时读取旧路径迁移，并清除旧文档版本以禁止据此条件覆盖新目标。
pub(super) fn read_sync_snapshot(
    cfg: &SyncConfig,
) -> Result<(RemoteSnapshot, Option<SyncConfig>), String> {
    cfg.validate_path()?;
    let current = read_remote_snapshot(cfg)?;
    if current.body.is_some() {
        return Ok((current, None));
    }
    let legacy = SyncConfig {
        legacy_path: true,
        ..cfg.clone()
    };
    if legacy.file_name() == cfg.file_name() {
        return Ok((current, None));
    }
    let previous = read_remote_snapshot(&legacy)?;
    if previous.body.is_none() {
        return Ok((current, None));
    }
    Ok((
        RemoteSnapshot {
            body: previous.body,
            revision: None,
        },
        Some(legacy),
    ))
}

/// 以纯正文和迁移来源形式返回同步快照，供连接测试使用。
pub(super) fn read_sync_source(
    cfg: &SyncConfig,
) -> Result<(Option<String>, Option<SyncConfig>), String> {
    let (snapshot, legacy) = read_sync_snapshot(cfg)?;
    Ok((snapshot.body, legacy))
}

#[cfg(test)]
/// 读取当前远端正文，供测试使用。
pub(super) fn read_remote(cfg: &SyncConfig) -> Result<Option<String>, String> {
    Ok(read_remote_snapshot(cfg)?.body)
}

/// 按提供方读取远端文档并取得可用于条件写的版本标识。
pub(super) fn read_remote_snapshot(cfg: &SyncConfig) -> Result<RemoteSnapshot, String> {
    match cfg.provider.as_str() {
        "folder" => match std::fs::read_to_string(remote_path(cfg)) {
            Ok(body) => Ok(RemoteSnapshot {
                revision: Some(sha256_hex(body.as_bytes())),
                body: Some(body),
            }),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(RemoteSnapshot::default()),
            Err(e) => Err(format!("读取同步文件失败：{e}")),
        },
        "webdav" => http_get_snapshot(
            &webdav_url(cfg, &cfg.file_name()),
            Some(&basic_auth(&cfg.username, &cfg.password)),
            &[],
        ),
        "github" => github_snapshot(cfg),
        "s3" => {
            let headers = s3_signed_headers_for(cfg, "GET", b"", &cfg.file_name())?;
            let pairs = headers
                .iter()
                .map(|(k, v)| (k.as_str(), v.as_str()))
                .collect::<Vec<_>>();
            http_get_snapshot(&s3_url_for(cfg, &cfg.file_name()).0, None, &pairs)
        }
        other => Err(format!("未知的同步方式：{other}")),
    }
}

/// 将强 ETag 转换为 If-Match；无版本时使用仅允许首次创建的 If-None-Match，拒绝弱或格式异常 ETag。
pub(super) fn condition(revision: Option<&str>) -> Result<(&'static str, &str), String> {
    match revision {
        None => Ok(("If-None-Match", "*")),
        Some(value)
            if value.starts_with('"') && value.ends_with('"') && !value.contains(['\r', '\n']) =>
        {
            Ok(("If-Match", value))
        }
        _ => Err("同步服务未提供可用 ETag，已停止写入以避免覆盖其他设备".into()),
    }
}

/// 按提供方条件发布同步文档；文件夹实现用文件锁核对读取版本并以临时文件替换，远端服务则传递版本条件。
pub(super) fn write_remote_snapshot(
    cfg: &SyncConfig,
    body: &str,
    revision: Option<&str>,
) -> Result<WriteOutcome, String> {
    match cfg.provider.as_str() {
        "folder" => {
            let path = PathBuf::from(remote_path(cfg));
            if let Some(parent) = path.parent() {
                std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
            }
            // OS locks are released on exit. Unique temp files also avoid collisions with old clients.
            let lock = std::fs::OpenOptions::new()
                .read(true)
                .write(true)
                .create(true)
                .truncate(false)
                .open(path.with_extension("json.lock"))
                .map_err(|e| e.to_string())?;
            lock.lock().map_err(|e| e.to_string())?;
            if read_remote_snapshot(cfg)?.revision.as_deref() != revision {
                return Ok(WriteOutcome::Conflict);
            }
            let tmp = path.with_extension(format!("{}.tmp", new_id()));
            std::fs::write(&tmp, body).map_err(|e| format!("写入失败：{e}"))?;
            if let Err(error) = std::fs::rename(&tmp, &path) {
                let _ = std::fs::remove_file(&tmp);
                return Err(format!("重命名失败：{error}"));
            }
            Ok(WriteOutcome::Written)
        }
        "webdav" => http_put_document(
            &webdav_url(cfg, &cfg.file_name()),
            Some(&basic_auth(&cfg.username, &cfg.password)),
            &[condition(revision)?],
            body,
        ),
        "github" => github_write(cfg, body, revision),
        "s3" => {
            let headers = s3_signed_headers_with(
                cfg,
                "PUT",
                body.as_bytes(),
                &cfg.file_name(),
                &[condition(revision)?],
            )?;
            let pairs = headers
                .iter()
                .map(|(k, v)| (k.as_str(), v.as_str()))
                .collect::<Vec<_>>();
            http_put_document(&s3_url_for(cfg, &cfg.file_name()).0, None, &pairs, body)
        }
        other => Err(format!("未知的同步方式：{other}")),
    }
}

#[cfg(test)]
/// 读取当前版本后写入远端文档，遇条件冲突时返回错误，仅供测试调用。
pub(super) fn write_remote(cfg: &SyncConfig, body: &str) -> Result<(), String> {
    let previous = read_remote_snapshot(cfg)?;
    match write_remote_snapshot(cfg, body, previous.revision.as_deref())? {
        WriteOutcome::Written => Ok(()),
        WriteOutcome::Conflict => Err("远端数据已变化".into()),
    }
}

/// 将用户名密码编码为 HTTP Basic Authorization 值。
pub(super) fn basic_auth(user: &str, pass: &str) -> String {
    use base64::Engine;
    let raw = format!("{user}:{pass}");
    format!(
        "Basic {}",
        base64::engine::general_purpose::STANDARD.encode(raw)
    )
}

/// 拼接 WebDAV 基地址和按路径段编码的远端键。
pub(super) fn webdav_url(cfg: &SyncConfig, key: &str) -> String {
    format!(
        "{}/{}",
        cfg.url.trim().trim_end_matches('/'),
        aws_encode_path(key)
    )
}

/// MKCOL 对已存在的目录通常返回 405；用 Depth: 0 确认该地址确实是 collection。
/// 通过有大小上限的 Depth 0 PROPFIND 响应确认 405 对应路径确实是 WebDAV collection。
fn webdav_is_collection(cfg: &SyncConfig, url: &str) -> Result<bool, String> {
    use quick_xml::events::Event;
    let response = ureq::request("PROPFIND", url)
        .timeout(HTTP_TIMEOUT)
        .set("Authorization", &basic_auth(&cfg.username, &cfg.password))
        .set("Depth", "0")
        .set("Content-Type", "application/xml; charset=utf-8")
        .send_string("<?xml version=\"1.0\"?><d:propfind xmlns:d=\"DAV:\"><d:prop><d:resourcetype/></d:prop></d:propfind>")
        .map_err(|error| format!("无法核验 WebDAV 目录：{error}"))?;
    let mut xml = String::new();
    response
        .into_reader()
        .take(1024 * 1024)
        .read_to_string(&mut xml)
        .map_err(|error| format!("读取 WebDAV 目录信息失败：{error}"))?;
    let mut reader = quick_xml::Reader::from_str(&xml);
    let (mut in_propstat, mut in_type, mut in_status) = (false, false, false);
    let (mut collection, mut ok) = (false, false);
    loop {
        match reader.read_event() {
            Ok(Event::Start(tag)) => match tag.local_name().as_ref() {
                "propstat" => {
                    in_propstat = true;
                    collection = false;
                    ok = false;
                }
                "resourcetype" if in_propstat => in_type = true,
                "collection" if in_type => collection = true,
                "status" if in_propstat => in_status = true,
                _ => {}
            },
            Ok(Event::Empty(tag)) if in_type && tag.local_name().as_ref() == "collection" => {
                collection = true
            }
            Ok(Event::Text(text)) if in_status => {
                ok |= text.as_ref().split_whitespace().nth(1) == Some("200")
            }
            Ok(Event::End(tag)) => match tag.local_name().as_ref() {
                "propstat" => {
                    if collection && ok {
                        return Ok(true);
                    }
                    in_propstat = false;
                }
                "resourcetype" => in_type = false,
                "status" => in_status = false,
                _ => {}
            },
            Ok(Event::Eof) => return Ok(false),
            Err(_) => return Err("WebDAV 目录信息不是有效 XML".into()),
            _ => {}
        }
    }
}

/// 在 WebDAV 文档或有效附件写入前逐层创建所需目录；已有路径返回 405 时先确认它是 collection。
pub(super) fn prepare_webdav_directories(cfg: &SyncConfig, doc: &SyncDoc) -> Result<(), String> {
    if cfg.provider != "webdav" {
        return Ok(());
    }
    let mut paths = std::collections::BTreeSet::new();
    if cfg.base_is_sync_directory() {
        paths.insert(String::new());
    }
    let mut keys = vec![cfg.file_name()];
    if doc.attachments.iter().any(|item| {
        item.deleted_at.is_none()
            && doc
                .tasks
                .iter()
                .any(|task| task.id == item.task_id && task.deleted_at.is_none())
    }) {
        keys.push(file_key(cfg, "attachment"));
    }
    for key in keys {
        let mut path = String::new();
        let parts: Vec<_> = key.split('/').collect();
        for part in &parts[..parts.len() - 1] {
            path.push_str(part);
            path.push('/');
            paths.insert(path.clone());
        }
    }
    for path in paths {
        let url = webdav_url(cfg, &path);
        match ureq::request("MKCOL", &url)
            .timeout(HTTP_TIMEOUT)
            .set("Authorization", &basic_auth(&cfg.username, &cfg.password))
            .call()
        {
            Ok(_) => {}
            Err(ureq::Error::Status(405, _)) => {
                if !webdav_is_collection(cfg, &url)? {
                    return Err(format!(
                        "WebDAV 路径「{path}」已被文件占用，无法创建同步目录"
                    ));
                }
            }
            Err(ureq::Error::Status(code, _)) => {
                return Err(format!("创建 WebDAV 目录「{path}」失败：HTTP {code}"))
            }
            Err(error) => return Err(format!("创建 WebDAV 目录失败：{error}")),
        }
    }
    Ok(())
}

/// 执行带可选授权和请求头的 HTTP GET，返回正文及 ETag；404 表示目标缺失。
fn http_get_snapshot(
    url: &str,
    auth: Option<&str>,
    headers: &[(&str, &str)],
) -> Result<RemoteSnapshot, String> {
    let mut req = ureq::get(url).timeout(HTTP_TIMEOUT);
    if let Some(value) = auth {
        req = req.set("Authorization", value);
    }
    for (key, value) in headers {
        req = req.set(key, value);
    }
    match req.call() {
        Ok(response) => {
            let revision = response.header("ETag").map(str::to_string);
            Ok(RemoteSnapshot {
                revision,
                body: Some(response.into_string().map_err(|e| e.to_string())?),
            })
        }
        Err(ureq::Error::Status(404, _)) => Ok(RemoteSnapshot::default()),
        Err(error) => Err(format!("读取同步文件失败：{error}")),
    }
}

/// 以 JSON PUT 文档并映射条件冲突状态为 Conflict。
pub(super) fn http_put_document(
    url: &str,
    auth: Option<&str>,
    headers: &[(&str, &str)],
    body: &str,
) -> Result<WriteOutcome, String> {
    let mut req = ureq::put(url)
        .timeout(HTTP_TIMEOUT)
        .set("Content-Type", "application/json");
    if let Some(value) = auth {
        req = req.set("Authorization", value);
    }
    for (key, value) in headers {
        req = req.set(key, value);
    }
    match req.send_bytes(body.as_bytes()) {
        Ok(_) => Ok(WriteOutcome::Written),
        Err(ureq::Error::Status(409 | 412 | 422, _)) => Ok(WriteOutcome::Conflict),
        Err(error) => Err(format!("上传同步文件失败：{error}")),
    }
}

/// 读取 HTTP 字节响应并按有损 UTF-8 转换成字符串。
pub(super) fn http_get(
    url: &str,
    auth: Option<&str>,
    headers: &[(&str, &str)],
) -> Result<Option<String>, String> {
    Ok(
        http_get_bytes(url, auth, headers)?
            .map(|bytes| String::from_utf8_lossy(&bytes).to_string()),
    )
}

/// 执行有超时的 HTTP GET；404 返回 None，其他 HTTP 错误只带最多 200 字符响应正文。
pub(super) fn http_get_bytes(
    url: &str,
    auth: Option<&str>,
    headers: &[(&str, &str)],
) -> Result<Option<Vec<u8>>, String> {
    let mut req = ureq::get(url).timeout(HTTP_TIMEOUT);
    if let Some(value) = auth {
        req = req.set("Authorization", value);
    }
    for (key, value) in headers {
        req = req.set(key, value);
    }
    match req.call() {
        Ok(resp) => {
            let mut buf = Vec::new();
            resp.into_reader()
                .read_to_end(&mut buf)
                .map_err(|e| e.to_string())?;
            Ok(Some(buf))
        }
        Err(ureq::Error::Status(404, _)) => Ok(None),
        Err(ureq::Error::Status(code, resp)) => Err(format!(
            "HTTP {code}：{}",
            resp.into_string()
                .unwrap_or_default()
                .chars()
                .take(200)
                .collect::<String>()
        )),
        Err(e) => Err(format!("请求失败：{e}")),
    }
}

/// 以指定内容类型上传二进制数据并处理成功状态和有限错误正文。
pub(super) fn http_put_bytes(
    url: &str,
    auth: Option<&str>,
    headers: &[(&str, &str)],
    body: &[u8],
    content_type: &str,
) -> Result<(), String> {
    let mut req = ureq::put(url)
        .timeout(HTTP_TIMEOUT)
        .set("Content-Type", content_type);
    if let Some(value) = auth {
        req = req.set("Authorization", value);
    }
    for (key, value) in headers {
        req = req.set(key, value);
    }
    match req.send_bytes(body) {
        Ok(_) => Ok(()),
        Err(ureq::Error::Status(201, _)) | Err(ureq::Error::Status(204, _)) => Ok(()),
        Err(ureq::Error::Status(code, resp)) => Err(format!(
            "HTTP {code}：{}",
            resp.into_string()
                .unwrap_or_default()
                .chars()
                .take(200)
                .collect::<String>()
        )),
        Err(e) => Err(format!("上传失败：{e}")),
    }
}

/// 发送 HEAD 判断对象是否存在；404 返回 false，其它状态返回错误。
fn http_head(url: &str, auth: Option<&str>, headers: &[(&str, &str)]) -> Result<bool, String> {
    let mut req = ureq::head(url).timeout(HTTP_TIMEOUT);
    if let Some(value) = auth {
        req = req.set("Authorization", value);
    }
    for (key, value) in headers {
        req = req.set(key, value);
    }
    match req.call() {
        Ok(_) => Ok(true),
        Err(ureq::Error::Status(404, _)) => Ok(false),
        Err(ureq::Error::Status(code, _)) => Err(format!("HTTP {code}")),
        Err(e) => Err(format!("请求失败：{e}")),
    }
}

/// 按提供方检查附件对象是否存在；GitHub 等未支持附件的提供方返回 false。
pub(super) fn remote_file_exists(cfg: &SyncConfig, key: &str) -> Result<bool, String> {
    match cfg.provider.as_str() {
        "folder" => match std::fs::metadata(folder_path(cfg, key)) {
            Ok(metadata) if metadata.is_file() => Ok(true),
            Ok(_) => Err("远端附件路径不是文件".into()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
            Err(e) => Err(format!("检查远端文件失败：{e}")),
        },
        "webdav" => http_head(
            &webdav_url(cfg, key),
            Some(&basic_auth(&cfg.username, &cfg.password)),
            &[],
        ),
        "s3" => {
            let headers = s3_signed_headers_for(cfg, "HEAD", b"", key)?;
            let pairs: Vec<(&str, &str)> = headers
                .iter()
                .map(|(k, v)| (k.as_str(), v.as_str()))
                .collect();
            let (url, _) = s3_url_for(cfg, key);
            http_head(&url, None, &pairs)
        }
        _ => Ok(false),
    }
}

/// 按文件夹、WebDAV 或 S3 传输写入附件字节。
pub(super) fn remote_file_write(cfg: &SyncConfig, key: &str, bytes: &[u8]) -> Result<(), String> {
    match cfg.provider.as_str() {
        "folder" => {
            let path = folder_path(cfg, key);
            if let Some(parent) = path.parent() {
                std::fs::create_dir_all(parent).map_err(|e| format!("建目录失败：{e}"))?;
            }
            std::fs::write(&path, bytes).map_err(|e| format!("写入失败：{e}"))
        }
        "webdav" => http_put_bytes(
            &webdav_url(cfg, key),
            Some(&basic_auth(&cfg.username, &cfg.password)),
            &[],
            bytes,
            "application/octet-stream",
        ),
        "s3" => s3_request_for(cfg, "PUT", bytes, key, "application/octet-stream").map(|_| ()),
        other => Err(format!("{other} 不支持附件同步")),
    }
}

/// 按文件夹、WebDAV 或 S3 读取附件字节；文件夹读取失败统一视为 None，HTTP 404 也返回 None。
pub(super) fn remote_file_read(cfg: &SyncConfig, key: &str) -> Result<Option<Vec<u8>>, String> {
    match cfg.provider.as_str() {
        "folder" => Ok(std::fs::read(folder_path(cfg, key)).ok()),
        "webdav" => http_get_bytes(
            &webdav_url(cfg, key),
            Some(&basic_auth(&cfg.username, &cfg.password)),
            &[],
        ),
        "s3" => s3_request_for(cfg, "GET", b"", key, "application/octet-stream"),
        other => Err(format!("{other} 不支持附件同步")),
    }
}

/// 把同步键转换为本机平台分隔符下的文件夹路径。
pub(super) fn folder_path(cfg: &SyncConfig, key: &str) -> PathBuf {
    let base = cfg.folder_path.trim();
    if base.is_empty() {
        PathBuf::from(key.replace('/', std::path::MAIN_SEPARATOR_STR))
    } else {
        Path::new(base).join(key.replace('/', std::path::MAIN_SEPARATOR_STR))
    }
}
