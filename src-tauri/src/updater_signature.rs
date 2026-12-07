//! 更新签名 v1：只信任编译时嵌入的公开公钥，并对收到的原始元数据字节验签。

use super::{parse_sha256, StableVersion, MAX_EXE};
use base64::{engine::general_purpose::STANDARD, Engine as _};
use serde::Deserialize;

pub(super) const MAX_UPDATE_METADATA: u64 = 16 * 1024;
pub(super) const UPDATE_SIGNATURE_SIZE: u64 = 64;
const EMBEDDED_TRUST: &str = include_str!("../../config/update-trust.json");

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct SignedUpdateEvidence {
    pub(super) metadata: Vec<u8>,
    pub(super) signature: [u8; 64],
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct VerifiedUpdate {
    pub(super) evidence: SignedUpdateEvidence,
    pub(super) version: String,
    pub(super) installer_name: String,
    pub(super) sha256: [u8; 32],
    pub(super) size: u64,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct TrustConfig {
    schema: u32,
    keys: Vec<TrustKey>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct TrustKey {
    id: String,
    public_key: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct UpdateMetadata {
    schema: u32,
    product: String,
    version: String,
    platform: String,
    arch: String,
    installer: String,
    size: u64,
    sha256: String,
}

/// 严格解析标准 Base64 原始公钥，拒绝空白、非规范填充及非 32 字节公钥。
fn decode_public_key(value: &str) -> Result<[u8; 32], String> {
    let bytes = STANDARD.decode(value).map_err(|_| "更新信任公钥编码无效")?;
    if STANDARD.encode(&bytes) != value {
        return Err("更新信任公钥必须使用规范的标准 Base64".into());
    }
    bytes
        .try_into()
        .map_err(|_| "更新信任公钥必须恰好为 32 字节".into())
}

/// 直接反序列化具名结构，拒绝未知或重复字段、BOM、多余 JSON 及重复公钥身份。
fn parse_trust_config(raw: &str) -> Result<Vec<[u8; 32]>, String> {
    let config: TrustConfig = serde_json::from_str(raw).map_err(|_| "内置更新信任配置格式无效")?;
    if config.schema != 1 || config.keys.len() > 2 {
        return Err("内置更新信任配置版本或公钥数量无效".into());
    }
    let mut ids = Vec::new();
    let mut keys = Vec::new();
    for entry in config.keys {
        if entry.id.is_empty()
            || entry.id.len() > 64
            || !entry.id.as_bytes()[0].is_ascii_alphanumeric()
            || !entry
                .id
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || b"._-".contains(&byte))
            || ids.contains(&entry.id)
        {
            return Err("内置更新信任公钥标识无效或重复".into());
        }
        let key = decode_public_key(&entry.public_key)?;
        if keys.contains(&key) {
            return Err("内置更新信任配置包含重复公钥".into());
        }
        ids.push(entry.id);
        keys.push(key);
    }
    if keys.is_empty() {
        return Err("尚未配置可信更新公钥，已拒绝更新".into());
    }
    Ok(keys)
}

/// 仅对原始字节执行 Ed25519 验证，再严格解析并绑定版本、产品、平台和安装包身份。
fn verify_with_keys(
    metadata: &[u8],
    signature: &[u8],
    keys: &[[u8; 32]],
    expected_version: &str,
    expected_installer: &str,
    current: StableVersion,
) -> Result<VerifiedUpdate, String> {
    if metadata.is_empty() || metadata.len() as u64 > MAX_UPDATE_METADATA {
        return Err("更新签名元数据必须为 1 字节至 16 KiB".into());
    }
    let signature: [u8; 64] = signature
        .try_into()
        .map_err(|_| "更新签名必须恰好为 64 字节")?;
    if keys.is_empty() || keys.len() > 2 {
        return Err("缺少有效的可信更新公钥，已拒绝更新".into());
    }
    // 对最多两个内置信任根逐一验签；消息包括原始空白和尾换行，绝不重序列化。
    let authenticated = keys.iter().any(|key| {
        ring::signature::UnparsedPublicKey::new(&ring::signature::ED25519, key)
            .verify(metadata, &signature)
            .is_ok()
    });
    if !authenticated {
        return Err("更新签名验证失败，已拒绝更新".into());
    }
    let text = std::str::from_utf8(metadata).map_err(|_| "更新签名元数据不是有效 UTF-8")?;
    if text.starts_with('\u{feff}') {
        return Err("更新签名元数据不能包含 BOM".into());
    }
    let value: UpdateMetadata = serde_json::from_str(text).map_err(|_| "更新签名元数据格式无效")?;
    if value.schema != 1
        || value.product != "cn.peoples.todo"
        || value.platform != "windows"
        || value.arch != "x86_64"
    {
        return Err("更新签名产品、平台、架构或协议版本不符".into());
    }
    if StableVersion::parse(&value.version)? <= current || value.version != expected_version {
        return Err("更新签名版本不符或未高于当前版本".into());
    }
    let allowed = [
        format!("Zhexii_{}_x64-setup.exe", value.version),
        format!("Zhexii-{}-windows-x64-setup.exe", value.version),
    ];
    if value.installer != expected_installer || !allowed.contains(&value.installer) {
        return Err("更新签名安装包身份与发布资产不符".into());
    }
    if !(1..=MAX_EXE).contains(&value.size) {
        return Err("更新签名安装包大小无效或超过 256 MiB".into());
    }
    if value.sha256.len() != 64
        || !value
            .sha256
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
    {
        return Err("更新签名 SHA-256 必须为 64 位小写十六进制".into());
    }
    Ok(VerifiedUpdate {
        evidence: SignedUpdateEvidence {
            metadata: metadata.to_vec(),
            signature,
        },
        version: value.version,
        installer_name: value.installer,
        sha256: parse_sha256(&value.sha256)?,
        size: value.size,
    })
}

/// 生产入口固定使用编译进应用的公开信任配置，不接受前端、环境或资产提供的公钥。
pub(super) fn verify_update_metadata(
    metadata: &[u8],
    signature: &[u8],
    expected_version: &str,
    expected_installer: &str,
    current: StableVersion,
) -> Result<VerifiedUpdate, String> {
    let keys = parse_trust_config(EMBEDDED_TRUST)?;
    verify_with_keys(
        metadata,
        signature,
        &keys,
        expected_version,
        expected_installer,
        current,
    )
}

/// 使用已选定的信任根重验原始证据，并逐项比较令牌持有的全部身份字段。
fn reverify_with_keys(
    update: &VerifiedUpdate,
    keys: &[[u8; 32]],
    current: StableVersion,
) -> Result<(), String> {
    let verified = verify_with_keys(
        &update.evidence.metadata,
        &update.evidence.signature,
        keys,
        &update.version,
        &update.installer_name,
        current,
    )?;
    if verified != *update {
        return Err("待安装更新的签名身份已变化，请重新下载".into());
    }
    Ok(())
}

/// 安装前固定重读内嵌信任配置，不接受令牌、前端或环境改变生产信任根。
pub(super) fn reverify_update(
    update: &VerifiedUpdate,
    current: StableVersion,
) -> Result<(), String> {
    let keys = parse_trust_config(EMBEDDED_TRUST)?;
    reverify_with_keys(update, &keys, current)
}

/// 测试专用注入入口：隔离测试公钥不能被生产 IPC 或生产验签包装调用。
#[cfg(test)]
pub(super) fn verify_for_test(
    metadata: &[u8],
    signature: &[u8],
    keys: &[[u8; 32]],
    expected_version: &str,
    expected_installer: &str,
    current: StableVersion,
) -> Result<VerifiedUpdate, String> {
    verify_with_keys(
        metadata,
        signature,
        keys,
        expected_version,
        expected_installer,
        current,
    )
}

#[cfg(test)]
#[path = "updater_signature_tests.rs"]
mod tests;
