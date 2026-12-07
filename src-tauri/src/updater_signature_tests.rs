//! 签名 v1 的离线负例及 Node → ring 互通；全部测试公钥只在测试入口显式注入。

use super::*;
use ring::signature::{Ed25519KeyPair, KeyPair};
use serde_json::{json, Value};

/// 测试版本基准独立于应用当前版本。
fn current() -> StableVersion {
    StableVersion::parse("1.0.0").unwrap()
}

/// 公开固定测试种子仅在测试进程构造密钥，不写入生产信任配置或任何产物。
fn key(seed: u8) -> Ed25519KeyPair {
    Ed25519KeyPair::from_seed_unchecked(&[seed; 32]).unwrap()
}

/// 构造严格 v1 元数据对象；安装包身份使用冻结的连字符名称。
fn metadata() -> Value {
    json!({"schema":1,"product":"cn.peoples.todo","version":"1.2.3",
        "platform":"windows","arch":"x86_64","installer":"Zhexii-1.2.3-windows-x64-setup.exe",
        "size":1056,"sha256":"ab".repeat(32)})
}

/// 使用独立测试钥对原始消息签署，再通过只在测试构建出现的入口验证。
fn verify_signed(raw: &[u8]) -> Result<VerifiedUpdate, String> {
    let pair = key(7);
    let public: [u8; 32] = pair.public_key().as_ref().try_into().unwrap();
    verify_for_test(
        raw,
        pair.sign(raw).as_ref(),
        &[public],
        "1.2.3",
        "Zhexii-1.2.3-windows-x64-setup.exe",
        current(),
    )
}

#[test]
/// Node 原生 crypto 生成的共享向量按 Base64 解码后直接交给 ring，原样覆盖尾换行。
fn node_fixture_verifies_original_bytes_with_ring() {
    let fixture: Value = serde_json::from_str(include_str!(
        "../../tests/fixtures/update-signature-v1.json"
    ))
    .unwrap();
    let public = decode_public_key(fixture["publicKey"].as_str().unwrap()).unwrap();
    let raw = STANDARD
        .decode(fixture["metadata"].as_str().unwrap())
        .unwrap();
    let signature = STANDARD
        .decode(fixture["signature"].as_str().unwrap())
        .unwrap();
    let fields: Value = serde_json::from_slice(&raw).unwrap();
    let version = fields["version"].as_str().unwrap();
    let installer = fields["installer"].as_str().unwrap();
    let update = verify_for_test(
        &raw,
        &signature,
        &[public],
        version,
        installer,
        StableVersion::parse("0.0.0").unwrap(),
    )
    .unwrap();
    assert_eq!(update.evidence.metadata, raw);
    assert_eq!(update.evidence.signature.as_slice(), signature);
    let mut tampered = raw.clone();
    tampered.push(b' ');
    assert!(verify_for_test(
        &tampered,
        &signature,
        &[public],
        version,
        installer,
        current()
    )
    .is_err());
}

#[test]
/// 正确消息支持两个钥的轮换窗口，未知钥、错签及原始空白变化均拒绝。
fn signatures_bind_original_bytes_and_explicit_rotation_keys() {
    let raw = serde_json::to_vec(&metadata()).unwrap();
    let first = key(7);
    let second = key(8);
    let public: [u8; 32] = first.public_key().as_ref().try_into().unwrap();
    let other: [u8; 32] = second.public_key().as_ref().try_into().unwrap();
    let signature = first.sign(&raw);
    for keys in [vec![public], vec![other, public]] {
        assert!(verify_for_test(
            &raw,
            signature.as_ref(),
            &keys,
            "1.2.3",
            "Zhexii-1.2.3-windows-x64-setup.exe",
            current()
        )
        .is_ok());
    }
    for keys in [vec![], vec![other], vec![public, other, public]] {
        assert!(verify_for_test(
            &raw,
            signature.as_ref(),
            &keys,
            "1.2.3",
            "Zhexii-1.2.3-windows-x64-setup.exe",
            current()
        )
        .is_err());
    }
    let mut changed_signature = signature.as_ref().to_vec();
    changed_signature[0] ^= 1;
    assert!(verify_for_test(
        &raw,
        &changed_signature,
        &[public],
        "1.2.3",
        "Zhexii-1.2.3-windows-x64-setup.exe",
        current()
    )
    .is_err());
    let mut changed = raw.clone();
    changed.push(b'\n');
    assert!(verify_for_test(
        &changed,
        signature.as_ref(),
        &[public],
        "1.2.3",
        "Zhexii-1.2.3-windows-x64-setup.exe",
        current()
    )
    .is_err());
    assert!(verify_signed(&changed).is_ok());
}

#[test]
/// 元数据上限与 64 字节签名是独立硬限制，不因消息能被合法签署而放宽。
fn metadata_and_signature_have_exact_bounds() {
    for bytes in [vec![], vec![b' '; MAX_UPDATE_METADATA as usize + 1]] {
        assert!(verify_signed(&bytes).is_err());
    }
    let mut raw = serde_json::to_vec(&metadata()).unwrap();
    raw.resize(MAX_UPDATE_METADATA as usize, b' ');
    assert!(verify_signed(&raw).is_ok());
    let pair = key(7);
    let public: [u8; 32] = pair.public_key().as_ref().try_into().unwrap();
    for length in [0, 63, 65] {
        assert!(verify_for_test(
            &raw,
            &vec![0; length],
            &[public],
            "1.2.3",
            "Zhexii-1.2.3-windows-x64-setup.exe",
            current()
        )
        .is_err());
    }
}

#[test]
/// 即使签名合法，也拒绝 BOM、无效 UTF-8、未知或重复字段以及尾随 JSON。
fn authenticated_malformed_json_is_rejected_strictly() {
    let valid = serde_json::to_string(&metadata()).unwrap();
    for raw in [
        format!("\u{feff}{valid}").into_bytes(),
        format!("{valid}{{}}").into_bytes(),
        format!("{valid}x").into_bytes(),
        valid.replacen('{', "{\"unknown\":1,", 1).into_bytes(),
        valid.replacen('{', "{\"schema\":1,", 1).into_bytes(),
        valid
            .replacen('{', "{\"version\":\"1.2.3\",", 1)
            .into_bytes(),
        vec![0xff, 0xfe],
    ] {
        assert!(verify_signed(&raw).is_err());
    }
}

#[test]
/// 所有语义字段都必须绑定合法产品、版本、平台、精确安装包、整数大小及小写哈希。
fn authenticated_wrong_identities_and_types_are_rejected() {
    for (field, values) in [
        ("schema", vec![json!(0), json!(2), json!("1")]),
        ("product", vec![json!("other.product"), Value::Null]),
        ("platform", vec![json!("linux"), json!("Windows")]),
        ("arch", vec![json!("x64"), json!("aarch64")]),
        (
            "version",
            vec![
                json!("1.2.4"),
                json!("1.0.0"),
                json!("0.9.9"),
                json!("01.2.3"),
                json!("1.2.3-rc.1"),
            ],
        ),
        (
            "installer",
            vec![
                json!("../Zhexii-1.2.3-windows-x64-setup.exe"),
                json!("Zhexii-1.2.4-windows-x64-setup.exe"),
                json!("Zhexii-1.2.3-windows-arm64-setup.exe"),
            ],
        ),
        (
            "size",
            vec![
                json!(0),
                json!(-1),
                json!(MAX_EXE + 1),
                json!("1056"),
                json!(1.5),
                Value::Null,
            ],
        ),
        (
            "sha256",
            vec![
                json!("AB".repeat(32)),
                json!("ag".repeat(32)),
                json!("a".repeat(63)),
                Value::Null,
            ],
        ),
    ] {
        for value in values {
            let mut fields = metadata();
            fields[field] = value;
            assert!(
                verify_signed(&serde_json::to_vec(&fields).unwrap()).is_err(),
                "{field}"
            );
        }
    }
    for field in [
        "schema",
        "product",
        "version",
        "platform",
        "arch",
        "installer",
        "size",
        "sha256",
    ] {
        let mut fields = metadata();
        fields.as_object_mut().unwrap().remove(field);
        assert!(
            verify_signed(&serde_json::to_vec(&fields).unwrap()).is_err(),
            "{field}"
        );
    }
}

#[test]
/// 元数据与预期 release、下载请求及当前版本严格绑定，不能把历史签名套到更高标签。
fn expected_version_name_and_current_version_are_all_bound() {
    let raw = serde_json::to_vec(&metadata()).unwrap();
    let pair = key(7);
    let public: [u8; 32] = pair.public_key().as_ref().try_into().unwrap();
    for (version, name, installed) in [
        ("1.2.4", "Zhexii-1.2.3-windows-x64-setup.exe", "1.0.0"),
        ("1.2.3", "Zhexii_1.2.3_x64-setup.exe", "1.0.0"),
        ("1.2.3", "Zhexii-1.2.3-windows-x64-setup.exe", "1.2.3"),
        ("1.2.3", "Zhexii-1.2.3-windows-x64-setup.exe", "2.0.0"),
    ] {
        assert!(verify_for_test(
            &raw,
            pair.sign(&raw).as_ref(),
            &[public],
            version,
            name,
            StableVersion::parse(installed).unwrap()
        )
        .is_err());
    }
}

#[test]
/// 启动授权重新验签，并比较缓存中的版本、名称、大小、哈希及全部原始证据。
fn saved_evidence_and_every_cached_identity_are_reverified() {
    let raw = serde_json::to_vec(&metadata()).unwrap();
    let update = verify_signed(&raw).unwrap();
    let pair = key(7);
    let public: [u8; 32] = pair.public_key().as_ref().try_into().unwrap();
    assert!(reverify_with_keys(&update, &[public], current()).is_ok());
    for index in 0..6 {
        let mut changed = update.clone();
        match index {
            0 => changed.version = "1.2.4".into(),
            1 => changed.installer_name = "Zhexii_1.2.3_x64-setup.exe".into(),
            2 => changed.size += 1,
            3 => changed.sha256[0] ^= 1,
            4 => changed.evidence.metadata.push(b'\n'),
            _ => changed.evidence.signature[0] ^= 1,
        }
        assert!(
            reverify_with_keys(&changed, &[public], current()).is_err(),
            "{index}"
        );
    }
    assert!(
        reverify_with_keys(&update, &[public], StableVersion::parse("1.2.3").unwrap()).is_err()
    );
}

#[test]
/// 公开配置严格限制 schema、公钥数量和唯一身份，Base64 必须规范且恰好 32 字节。
fn trust_configuration_rejects_ambiguous_or_invalid_roots() {
    let public = STANDARD.encode(key(7).public_key().as_ref());
    let other = STANDARD.encode(key(8).public_key().as_ref());
    let first = json!({"id":"first", "publicKey":public});
    let second = json!({"id":"second", "publicKey":other});
    assert_eq!(
        parse_trust_config(&json!({"schema":1,"keys":[first.clone(),second.clone()]}).to_string())
            .unwrap()
            .len(),
        2
    );
    for value in [
        json!({"schema":1,"keys":[]}),
        json!({"schema":2,"keys":[first.clone()]}),
        json!({"schema":1,"keys":[first.clone()],"extra":false}),
        json!({"schema":1,"keys":[first.clone(),first.clone()]}),
        json!({"schema":1,"keys":[first.clone(),{"id":"different", "publicKey":public}]}),
        json!({"schema":1,"keys":[first.clone(),second.clone(),first.clone()]}),
        json!({"schema":1,"keys":[{"id":"", "publicKey":public}]}),
        json!({"schema":1,"keys":[{"id":"first", "publicKey":public,"extra":1}]}),
    ] {
        assert!(parse_trust_config(&value.to_string()).is_err());
    }
    for id in [
        "inner space",
        "中文",
        "../root",
        "-leading",
        "a/b",
        &"a".repeat(65),
    ] {
        assert!(
            parse_trust_config(
                &json!({"schema":1,"keys":[{"id":id,"publicKey":public}]}).to_string()
            )
            .is_err(),
            "{id}"
        );
    }
    let valid = json!({"schema":1,"keys":[first]}).to_string();
    assert!(parse_trust_config(&format!("\u{feff}{valid}")).is_err());
    assert!(parse_trust_config(&valid.replacen('{', "{\"schema\":1,", 1)).is_err());
    assert!(
        parse_trust_config(&valid.replacen("\"id\":", "\"id\":\"duplicate\",\"id\":", 1)).is_err()
    );
    for encoded in [
        STANDARD.encode([0; 31]),
        STANDARD.encode([0; 33]),
        format!("{public}\n"),
        public.trim_end_matches('=').to_owned(),
        public.replace('+', "-") + "!",
    ] {
        assert!(decode_public_key(&encoded).is_err());
    }
}

#[test]
/// 生产配置为空时，测试签名只有显式测试入口可通过，生产包装不能隐式使用测试钥。
fn production_empty_trust_fails_closed_without_test_fallback() {
    let config: TrustConfig = serde_json::from_str(EMBEDDED_TRUST).unwrap();
    // 配置将来合法加入生产公钥后，本断言仍验证空配置必须拒绝。
    assert!(parse_trust_config("{\"schema\":1,\"keys\":[]}").is_err());
    if config.keys.is_empty() {
        let raw = serde_json::to_vec(&metadata()).unwrap();
        let pair = key(7);
        assert!(verify_signed(&raw).is_ok());
        assert!(verify_update_metadata(
            &raw,
            pair.sign(&raw).as_ref(),
            "1.2.3",
            "Zhexii-1.2.3-windows-x64-setup.exe",
            current()
        )
        .is_err());
    }
}
