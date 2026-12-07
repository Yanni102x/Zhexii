//! GitHub Contents API：分支检查、文档解码与基于 SHA 的条件写入。

use super::s3::{aws_encode, aws_encode_path};
use super::transport::{http_get, http_put_document, RemoteSnapshot, WriteOutcome};
use super::SyncConfig;

/// 使用配置的 GitHub API 地址，未配置时采用官方 API 地址。
fn github_api_base(cfg: &SyncConfig) -> String {
    let raw = cfg.url.trim();
    if raw.is_empty() {
        "https://api.github.com".to_string()
    } else {
        raw.trim_end_matches('/').to_string()
    }
}

/// 组合仓库 Contents API 地址并编码同步文档路径。
pub(super) fn github_endpoint(cfg: &SyncConfig) -> String {
    format!(
        "{}/repos/{}/contents/{}",
        github_api_base(cfg),
        cfg.repo.trim_matches('/'),
        aws_encode_path(&cfg.file_name())
    )
}

/// 查询仓库默认分支；公开查询可匿名，配置 token 时附带授权头。
fn github_repo_default_branch(cfg: &SyncConfig) -> Result<Option<String>, String> {
    let url = format!(
        "{}/repos/{}",
        github_api_base(cfg),
        cfg.repo.trim_matches('/')
    );
    let auth = format!("Bearer {}", cfg.token.trim());
    let auth = if cfg.token.trim().is_empty() {
        None
    } else {
        Some(auth.as_str())
    };
    match http_get(
        &url,
        auth,
        &[
            ("User-Agent", "peoples-todo"),
            ("Accept", "application/vnd.github+json"),
        ],
    ) {
        Ok(Some(text)) => Ok(serde_json::from_str::<serde_json::Value>(&text)
            .ok()
            .and_then(|v| {
                v.get("default_branch")
                    .and_then(|b| b.as_str())
                    .map(|b| b.to_string())
            })),
        Ok(None) => Ok(None),
        Err(e) => Err(e),
    }
}

/// 读取 GitHub Contents 文档并解码 Base64 与 SHA；区分仓库不存在、文件不存在和非默认分支缺失。
pub(super) fn github_snapshot(cfg: &SyncConfig) -> Result<RemoteSnapshot, String> {
    if cfg.repo.trim().is_empty() {
        return Err("GitHub 同步需要仓库（owner/repo）".into());
    }
    use base64::Engine;
    let url = format!(
        "{}?ref={}",
        github_endpoint(cfg),
        aws_encode(cfg.branch.trim())
    );
    // 公共仓库只读可以不带 token（匿名 60 次/小时）
    let auth = format!("Bearer {}", cfg.token.trim());
    let auth = if cfg.token.trim().is_empty() {
        None
    } else {
        Some(auth.as_str())
    };
    let body = match http_get(
        &url,
        auth,
        &[
            ("User-Agent", "peoples-todo"),
            ("Accept", "application/vnd.github+json"),
        ],
    ) {
        Ok(Some(text)) => text,
        Ok(None) => {
            // 404 有两种完全不同的原因，分开报，不然用户会以为「远端是空的」
            match github_repo_default_branch(cfg)? {
                None => {
                    return Err(format!(
                        "仓库 {} 不存在，或它是私有仓库但没填 token",
                        cfg.repo.trim()
                    ))
                }
                Some(default_branch) => {
                    // Contents 404 只代表文件或分支缺失；非默认分支也可以首次同步。
                    if default_branch != cfg.branch.trim() {
                        let branch_url = format!(
                            "{}/repos/{}/branches/{}",
                            github_api_base(cfg),
                            cfg.repo.trim_matches('/'),
                            aws_encode(cfg.branch.trim()),
                        );
                        if http_get(
                            &branch_url,
                            auth,
                            &[
                                ("User-Agent", "peoples-todo"),
                                ("Accept", "application/vnd.github+json"),
                            ],
                        )?
                        .is_none()
                        {
                            return Err(format!(
                                "分支「{}」不存在，这个仓库的默认分支是「{default_branch}」",
                                cfg.branch.trim()
                            ));
                        }
                    }
                    return Ok(RemoteSnapshot::default());
                }
            }
        }
        Err(e) => return Err(e),
    };
    let json: serde_json::Value = serde_json::from_str(&body).map_err(|e| e.to_string())?;
    let content = json
        .get("content")
        .and_then(|c| c.as_str())
        .ok_or("GitHub 返回里没有 content")?;
    let cleaned: String = content.chars().filter(|c| !c.is_whitespace()).collect();
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(cleaned)
        .map_err(|e| e.to_string())?;
    let revision = json["sha"]
        .as_str()
        .filter(|sha| !sha.is_empty())
        .ok_or("GitHub 返回里没有文件 SHA")?
        .to_string();
    Ok(RemoteSnapshot {
        body: Some(String::from_utf8(bytes).map_err(|e| e.to_string())?),
        revision: Some(revision),
    })
}

#[cfg(test)]
/// 返回 GitHub 同步文档正文，供测试辅助调用。
pub(super) fn github_read(cfg: &SyncConfig) -> Result<Option<String>, String> {
    Ok(github_snapshot(cfg)?.body)
}

/// 使用 Contents API 写入文档；要求 token，并在更新时携带读取到的 SHA 进行条件写。
pub(super) fn github_write(
    cfg: &SyncConfig,
    body: &str,
    revision: Option<&str>,
) -> Result<WriteOutcome, String> {
    if cfg.token.trim().is_empty() {
        return Err("GitHub 写入需要 token（公共仓库只读不需要）".into());
    }
    use base64::Engine;
    let auth = format!("Bearer {}", cfg.token.trim());
    let headers = [
        ("User-Agent", "peoples-todo"),
        ("Accept", "application/vnd.github+json"),
    ];
    let mut payload = serde_json::json!({
        "message": "sync: peoples-todo",
        "content": base64::engine::general_purpose::STANDARD.encode(body),
        "branch": cfg.branch.trim(),
    });
    if let Some(sha) = revision {
        payload["sha"] = serde_json::Value::String(sha.into());
    }
    http_put_document(
        &github_endpoint(cfg),
        Some(&auth),
        &headers,
        &payload.to_string(),
    )
}
