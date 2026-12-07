//! S3 path-style URL、SigV4 签名与对象请求；兼容 MinIO / R2。
//! 编码和 SHA-256 同时供其他传输实现复用。

use super::transport::{http_get_bytes, http_put_bytes};
use super::SyncConfig;
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;

/// 计算数据的 SHA-256 小写十六进制摘要。
pub(super) fn sha256_hex(data: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(data);
    hex(&hasher.finalize())
}

/// 将字节序列编码为小写十六进制字符串。
fn hex(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        out.push_str(&format!("{byte:02x}"));
    }
    out
}

/// 使用 HMAC-SHA256 计算签名中间值。
fn hmac(key: &[u8], data: &[u8]) -> Vec<u8> {
    use hmac::{Hmac, Mac};
    let mut mac = <Hmac<Sha256> as Mac>::new_from_slice(key).expect("hmac key");
    mac.update(data);
    mac.finalize().into_bytes().to_vec()
}

/// 按 AWS URI 规则逐字节百分号编码字符串。
pub(super) fn aws_encode(input: &str) -> String {
    let mut out = String::new();
    for byte in input.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(byte as char)
            }
            _ => out.push_str(&format!("%{byte:02X}")),
        }
    }
    out
}

/// 优先采用自定义 S3 endpoint，否则根据区域构造 AWS endpoint。
fn s3_endpoint(cfg: &SyncConfig) -> String {
    if !cfg.url.trim().is_empty() {
        return cfg.url.trim().trim_end_matches('/').to_string();
    }
    let region = if cfg.region.trim().is_empty() {
        "us-east-1"
    } else {
        cfg.region.trim()
    };
    format!("https://s3.{region}.amazonaws.com")
}

/// 生成 path-style S3 对象 URL，并返回签名所需 host。
pub(super) fn s3_url_for(cfg: &SyncConfig, name: &str) -> (String, String) {
    let endpoint = s3_endpoint(cfg);
    let host = endpoint
        .split("://")
        .nth(1)
        .unwrap_or(&endpoint)
        .split('/')
        .next()
        .unwrap_or("")
        .to_string();
    let path = format!("/{}/{}", cfg.bucket.trim(), name.trim_start_matches('/'));
    (format!("{endpoint}{}", aws_encode_path(&path)), host)
}

/// 按路径段分别执行 AWS 编码，保留斜杠分隔。
pub(super) fn aws_encode_path(path: &str) -> String {
    path.split('/')
        .map(aws_encode)
        .collect::<Vec<_>>()
        .join("/")
}

/// 为不带额外头的 S3 请求生成 SigV4 签名头。
pub(super) fn s3_signed_headers_for(
    cfg: &SyncConfig,
    method: &str,
    body: &[u8],
    name: &str,
) -> Result<Vec<(String, String)>, String> {
    s3_signed_headers_with(cfg, method, body, name, &[])
}

/// 校验签名配置并构造 SigV4 canonical request、派生密钥和授权头；密钥仅用于签名，不写入请求正文。
pub(super) fn s3_signed_headers_with(
    cfg: &SyncConfig,
    method: &str,
    body: &[u8],
    name: &str,
    extra: &[(&str, &str)],
) -> Result<Vec<(String, String)>, String> {
    if cfg.bucket.trim().is_empty()
        || cfg.access_key.trim().is_empty()
        || cfg.secret_key.trim().is_empty()
    {
        return Err("S3 同步需要 bucket / accessKey / secretKey".into());
    }
    let region = if cfg.region.trim().is_empty() {
        "us-east-1"
    } else {
        cfg.region.trim()
    };
    let (url, host) = s3_url_for(cfg, name);
    let parsed = url
        .split("://")
        .nth(1)
        .ok_or("S3 endpoint 需要带协议，例如 https://s3.us-east-1.amazonaws.com")?;
    let canonical_uri = format!(
        "/{}",
        parsed.split('/').skip(1).collect::<Vec<_>>().join("/")
    );

    let now = chrono::Utc::now();
    let amz_date = now.format("%Y%m%dT%H%M%SZ").to_string();
    let date_stamp = now.format("%Y%m%d").to_string();
    let payload_hash = sha256_hex(body);

    let mut values = BTreeMap::from([
        ("host".to_string(), host),
        ("x-amz-content-sha256".to_string(), payload_hash.clone()),
        ("x-amz-date".to_string(), amz_date.clone()),
    ]);
    for (key, value) in extra {
        values.insert(key.to_ascii_lowercase(), value.trim().to_string());
    }
    let canonical_headers = values
        .iter()
        .map(|(k, v)| format!("{k}:{v}\n"))
        .collect::<String>();
    let signed_headers = values.keys().cloned().collect::<Vec<_>>().join(";");
    let canonical_request = format!(
        "{method}\n{canonical_uri}\n\n{canonical_headers}\n{signed_headers}\n{payload_hash}"
    );

    let scope = format!("{date_stamp}/{region}/s3/aws4_request");
    let string_to_sign = format!(
        "AWS4-HMAC-SHA256\n{amz_date}\n{scope}\n{}",
        sha256_hex(canonical_request.as_bytes())
    );

    let k_date = hmac(
        format!("AWS4{}", cfg.secret_key.trim()).as_bytes(),
        date_stamp.as_bytes(),
    );
    let k_region = hmac(&k_date, region.as_bytes());
    let k_service = hmac(&k_region, b"s3");
    let k_signing = hmac(&k_service, b"aws4_request");
    let signature = hex(&hmac(&k_signing, string_to_sign.as_bytes()));

    let authorization = format!(
        "AWS4-HMAC-SHA256 Credential={}/{scope}, SignedHeaders={signed_headers}, Signature={signature}",
        cfg.access_key.trim()
    );

    values.remove("host");
    values.insert("Authorization".into(), authorization);
    Ok(values.into_iter().collect())
}

/// 对 S3 对象执行带 SigV4 签名的 GET 或 PUT 请求。
pub(super) fn s3_request_for(
    cfg: &SyncConfig,
    method: &str,
    body: &[u8],
    name: &str,
    content_type: &str,
) -> Result<Option<Vec<u8>>, String> {
    if cfg.bucket.trim().is_empty() || cfg.access_key.trim().is_empty() {
        return Err("S3 同步需要 bucket / accessKey / secretKey".into());
    }
    let (url, _host) = s3_url_for(cfg, name);
    let headers = s3_signed_headers_for(cfg, method, body, name)?;
    let header_pairs: Vec<(&str, &str)> = headers
        .iter()
        .map(|(k, v)| (k.as_str(), v.as_str()))
        .collect();

    if method == "GET" {
        return http_get_bytes(&url, None, &header_pairs);
    }
    http_put_bytes(&url, None, &header_pairs, body, content_type).map(|_| None)
}
