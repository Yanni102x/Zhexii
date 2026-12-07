//! 附件发布前检查、旧目录迁移与有限批次下载。

use super::transport::{file_key, remote_file_exists, remote_file_read, remote_file_write};
use super::{SyncConfig, SyncDoc};
use crate::db::attachment_file_path;
use std::path::Path;

/// 单次同步最多下载几个附件；上传必须全部成功后才能发布文档。
pub(super) const MAX_FILE_OPS: usize = 8;

/// 判断当前提供方是否实现附件文件传输。
fn supports_files(cfg: &SyncConfig) -> bool {
    matches!(cfg.provider.as_str(), "folder" | "webdav" | "s3")
}

/// 收集未软删除任务的 ID，供附件传输排除已删除任务。
fn alive_task_ids(doc: &SyncDoc) -> std::collections::HashSet<&str> {
    doc.tasks
        .iter()
        .filter(|t| t.deleted_at.is_none())
        .map(|t| t.id.as_str())
        .collect()
}

/// 将旧路径中的有效附件补齐到本机或新远端；本机或目标端已有副本时跳过，仍缺少的旧路径来源时报错，以便调用方发布新文档前完成迁移。
pub(super) fn migrate_remote_files(
    cfg: &SyncConfig,
    legacy: &SyncConfig,
    doc: &SyncDoc,
    files_dir: &Path,
) -> Result<usize, String> {
    if !supports_files(cfg) {
        return Ok(0);
    }
    let alive = alive_task_ids(doc);
    let mut downloaded = 0;
    for item in doc
        .attachments
        .iter()
        .filter(|item| item.deleted_at.is_none() && alive.contains(item.task_id.as_str()))
    {
        let local = attachment_file_path(files_dir, &item.rel_path)?;
        if local.is_file() || remote_file_exists(cfg, &file_key(cfg, &item.rel_path))? {
            continue;
        }
        let bytes =
            remote_file_read(legacy, &file_key(legacy, &item.rel_path))?.ok_or_else(|| {
                format!(
                    "无法迁移附件「{}」：旧路径和本机均缺少文件，尚未发布新同步文件",
                    item.name
                )
            })?;
        std::fs::create_dir_all(files_dir).map_err(|error| error.to_string())?;
        std::fs::write(&local, bytes).map_err(|error| format!("保存迁移附件失败：{error}"))?;
        downloaded += 1;
    }
    Ok(downloaded)
}

/// 确认每个有效附件已在远端，缺少的全部上传；任何失败都必须阻止发布文档。
/// 上传缺失的有效附件；任一校验、读取或上传失败都会返回错误以阻止文档发布。
pub(super) fn push_files(
    cfg: &SyncConfig,
    doc: &SyncDoc,
    files_dir: &Path,
) -> Result<usize, String> {
    // GitHub remains a metadata-only provider by design.
    if !supports_files(cfg) {
        return Ok(0);
    }
    let alive = alive_task_ids(doc);
    let mut done = 0;
    for item in doc.attachments.iter().filter(|a| a.deleted_at.is_none()) {
        if !alive.contains(item.task_id.as_str()) {
            continue;
        }
        let local = attachment_file_path(files_dir, &item.rel_path)
            .map_err(|e| format!("附件「{}」（{}）路径无效：{e}", item.name, item.rel_path))?;
        let key = file_key(cfg, &item.rel_path);
        if remote_file_exists(cfg, &key)
            .map_err(|e| format!("检查附件「{}」（{}）失败：{e}", item.name, item.rel_path))?
        {
            continue;
        }
        let bytes = std::fs::read(&local)
            .map_err(|e| format!("读取附件「{}」（{}）失败：{e}", item.name, item.rel_path))?;
        remote_file_write(cfg, &key, &bytes)
            .map_err(|e| format!("上传附件「{}」（{}）失败：{e}", item.name, item.rel_path))?;
        done += 1;
    }
    Ok(done)
}

/// 按批次上限下载本地缺失的有效附件；单个文件失败会跳过并继续。
pub(super) fn pull_files(cfg: &SyncConfig, doc: &SyncDoc, files_dir: &Path) -> usize {
    if !supports_files(cfg) {
        return 0;
    }
    let alive = alive_task_ids(doc);
    let mut done = 0;
    for item in doc.attachments.iter().filter(|a| a.deleted_at.is_none()) {
        if done >= MAX_FILE_OPS {
            break;
        }
        if !alive.contains(item.task_id.as_str()) {
            continue;
        }
        let Ok(local) = attachment_file_path(files_dir, &item.rel_path) else {
            continue;
        };
        if local.exists() {
            continue;
        }
        let key = file_key(cfg, &item.rel_path);
        if let Ok(Some(bytes)) = remote_file_read(cfg, &key) {
            if let Some(parent) = local.parent() {
                let _ = std::fs::create_dir_all(parent);
            }
            if std::fs::write(&local, bytes).is_ok() {
                done += 1;
            }
        }
    }
    done
}
