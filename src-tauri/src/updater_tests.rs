//! 纯内存单元测试：不联网、不创建用户缓存、不启动安装器，不依赖应用当前版本。

use super::*;
use serde_json::json;
use std::io::Cursor;

/// 为纯函数构造未取消且期限充足的操作控制器。
fn control() -> Control {
    Control::new(Arc::new(AtomicBool::new(false)), Duration::from_secs(30))
}

/// 测试中的当前版本仅作为比较基准，不与 Cargo 或 Tauri 版本绑定。
fn current() -> StableVersion {
    StableVersion::parse("1.0.0").unwrap()
}

/// 固定哈希用于验证大小写规范化，不需要真实下载资产。
fn hash_text() -> String {
    "ab".repeat(32)
}

/// 构造固定 GitHub 稳定发布，同时包含 API digest 及必须存在的两份签名资产。
fn github_release() -> Value {
    json!({
        "tag_name": "v1.2.3",
        "draft": false,
        "prerelease": false,
        "body": " 第一项 \n\n第二项\r\n",
        "assets": [{
            "name": "Zhexii_1.2.3_x64-setup.exe",
            "browser_download_url": "https://github.com/Yanni102x/Zhexii/releases/download/v1.2.3/Zhexii_1.2.3_x64-setup.exe",
            "size": 1024,
            "digest": format!("sha256:{}", hash_text())
        }, {
            "name": "Zhexii-1.2.3-windows-x64-update.json",
            "browser_download_url": "https://github.com/Yanni102x/Zhexii/releases/download/v1.2.3/Zhexii-1.2.3-windows-x64-update.json"
        }, {
            "name": "Zhexii-1.2.3-windows-x64-update.json.sig",
            "browser_download_url": "https://github.com/Yanni102x/Zhexii/releases/download/v1.2.3/Zhexii-1.2.3-windows-x64-update.json.sig",
            "size": 64
        }]
    })
}

/// 同发布清单只能补充完整性检查，不能替代独立签名资产。
fn github_sums() -> Value {
    json!({
        "name": "SHA256SUMS.txt",
        "browser_download_url": "https://github.com/Yanni102x/Zhexii/releases/download/v1.2.3/SHA256SUMS.txt"
    })
}

/// 构造 Gitee assets.links，强制具备相同版本的元数据及分离签名。
fn gitee_release() -> Value {
    json!({
        "tag_name": "1.2.3",
        "body": null,
        "assets": {"links": [
            {"name": "Zhexii-1.2.3-windows-x64-setup.exe", "url": "https://gitee.com/attachments/download/100/setup.exe"},
            {"name": "Zhexii-1.2.3-windows-x64-update.json", "url": "https://files.gitee.com/attachments/100/update.json"},
            {"name": "Zhexii-1.2.3-windows-x64-update.json.sig", "url": "https://files.gitee.com/attachments/100/update.json.sig"}
        ]}
    })
}

/// 写入 little-endian 字段，构造可审核的最小 PE 样本。
fn put16(bytes: &mut [u8], offset: usize, value: u16) {
    bytes[offset..offset + 2].copy_from_slice(&value.to_le_bytes());
}

/// 写入 little-endian 字段，不依赖外部测试文件。
fn put32(bytes: &mut [u8], offset: usize, value: u32) {
    bytes[offset..offset + 4].copy_from_slice(&value.to_le_bytes());
}

/// 构造含一个可执行节的 PE；overlay 模拟 NSIS 附带的安装数据。
fn pe_fixture(x86_stub: bool) -> Vec<u8> {
    let mut bytes = vec![0; 1056];
    let pe = 128;
    let optional = pe + 24;
    let optional_size = if x86_stub { 224 } else { 240 };
    let section = optional + optional_size;
    bytes[..2].copy_from_slice(b"MZ");
    put32(&mut bytes, 60, pe as u32);
    bytes[pe..pe + 4].copy_from_slice(b"PE\0\0");
    put16(&mut bytes, pe + 4, if x86_stub { 0x014c } else { 0x8664 });
    put16(&mut bytes, pe + 6, 1);
    put16(&mut bytes, pe + 20, optional_size as u16);
    put16(&mut bytes, pe + 22, 0x0002);
    put16(&mut bytes, optional, if x86_stub { 0x010b } else { 0x020b });
    put32(&mut bytes, optional + 16, 0x1000);
    put32(&mut bytes, optional + 56, 0x2000);
    put32(&mut bytes, optional + 60, 512);
    put32(&mut bytes, optional + if x86_stub { 92 } else { 108 }, 16);
    put32(&mut bytes, section + 8, 512);
    put32(&mut bytes, section + 12, 0x1000);
    put32(&mut bytes, section + 16, 512);
    put32(&mut bytes, section + 20, 512);
    put32(&mut bytes, section + 36, 0x6000_0020);
    bytes[1024..].fill(0x4e);
    bytes
}

#[test]
/// 开发审阅标记在两个来源均具有否决权，即使安装包和合法形状签名资产齐全也不进入验签下载。
fn review_marker_disqualifies_signed_asset_selection() {
    let mut github = github_release();
    github["assets"]
        .as_array_mut()
        .unwrap()
        .push(json!({"name":"UPDATE-REVIEW-ONLY.txt"}));
    assert!(release_candidate(UpdateSource::Github, &github, current())
        .err()
        .unwrap()
        .contains("审阅"));
    let mut gitee = gitee_release();
    gitee["assets"]["links"]
        .as_array_mut()
        .unwrap()
        .push(json!({"name":"UPDATE-REVIEW-ONLY.txt"}));
    assert!(release_candidate(UpdateSource::Gitee, &gitee, current())
        .err()
        .unwrap()
        .contains("审阅"));
}

#[test]
/// 每段上限和零值都合法，版本排序按数字进行。
fn semver_accepts_stable_components_and_orders_numerically() {
    for version in ["0.0.0", "1.2.3", "999999999.999999999.999999999"] {
        assert!(StableVersion::parse(version).is_ok(), "{version}");
    }
    assert!(StableVersion::parse("1.10.0").unwrap() > StableVersion::parse("1.9.99").unwrap());
    assert!(
        StableVersion::parse("2.0.0").unwrap() > StableVersion::parse("1.999999999.0").unwrap()
    );
}

#[test]
/// 非稳定 SemVer、空白、非 ASCII 数字、前导零和超长分量一律拒绝。
fn semver_rejects_noncanonical_or_unstable_versions() {
    for version in [
        "",
        "1",
        "1.2",
        "1.2.3.4",
        "01.2.3",
        "1.02.3",
        "1.2.03",
        "1000000000.0.0",
        "v1.2.3",
        "1.2.3-rc.1",
        "1.2.3+meta",
        " 1.2.3",
        "1.2.3\n",
        "１.2.3",
        "+1.2.3",
        "1..3",
        "1.2.-3",
    ] {
        assert!(StableVersion::parse(version).is_err(), "{version}");
    }
}

#[test]
/// 前端已有的 origin/mirror 与显式提供方名都映射到固定枚举。
fn source_has_no_arbitrary_url_or_path_variant() {
    for (value, expected) in [
        ("origin", UpdateSource::Github),
        ("github", UpdateSource::Github),
        ("mirror", UpdateSource::Gitee),
        ("gitee", UpdateSource::Gitee),
    ] {
        assert_eq!(
            serde_json::from_value::<UpdateSource>(json!(value)).unwrap(),
            expected
        );
    }
    for value in [
        "https://github.com",
        "file:///setup.exe",
        "other",
        "GitHub",
        "",
    ] {
        assert!(serde_json::from_value::<UpdateSource>(json!(value)).is_err());
    }
    assert!(serde_json::from_value::<UpdateSource>(json!({"url": "https://gitee.com"})).is_err());
}

#[test]
/// 允许列表为精确主机，不把用户名或带相似后缀的域名当作可信来源。
fn github_urls_require_https_and_exact_hosts() {
    for host in [
        "api.github.com",
        "github.com",
        "objects.githubusercontent.com",
        "release-assets.githubusercontent.com",
    ] {
        assert!(validate_url(
            UpdateSource::Github,
            &format!("https://{host}/asset?temporary=private")
        )
        .is_ok());
    }
    for url in [
        "http://github.com/setup.exe",
        "https://github.com:444/setup.exe",
        "https://github.com.evil.example/setup.exe",
        "https://evilgithub.com/setup.exe",
        "https://raw.githubusercontent.com/setup.exe",
        "https://127.0.0.1/setup.exe",
        "https://[::1]/setup.exe",
        concat!("https://user:secret", "@", "github.com/setup.exe"),
        concat!("https://", "@", "github.com/setup.exe"),
        concat!("https://github.com", "@", "evil.example/setup.exe"),
        "https://github.com/setup.exe#fragment",
        concat!("https://github.com\\", "@", "evil.example/setup.exe"),
        "https://github.com/has space",
        "https://github.com/\nsetup.exe",
        "file:///setup.exe",
        "//github.com/setup.exe",
        "https://gitee.com/setup.exe",
    ] {
        assert!(validate_url(UpdateSource::Github, url).is_err(), "{url}");
    }
}

#[test]
/// Gitee 仅放行明确同站附件域，不能跨站转到 GitHub、对象存储或通用子域。
fn gitee_urls_are_limited_to_trusted_same_site_attachments() {
    for url in [
        "https://gitee.com/attachments/download/1/setup.exe",
        "https://files.gitee.com/attachments/1/setup.exe",
    ] {
        assert!(validate_url(UpdateSource::Gitee, url).is_ok());
    }
    for url in [
        "https://gitee.com.evil.example/file",
        "https://random.gitee.com/file",
        "https://files.giteeusercontent.com/file",
        "https://github.com/file",
        "https://bucket.oss-cn-beijing.aliyuncs.com/file",
        "http://files.gitee.com/file",
    ] {
        assert!(validate_url(UpdateSource::Gitee, url).is_err());
    }
}

#[test]
/// 相对跳转和允许的 CDN 可用，每跳都保持来源和五次跳转上限。
fn redirects_validate_each_target_and_enforce_hop_limit() {
    let url = validate_url(UpdateSource::Github, "https://github.com/releases/a").unwrap();
    let next = redirect_url(UpdateSource::Github, &url, "../b", 0).unwrap();
    assert_eq!(next.as_str(), "https://github.com/b");
    assert!(redirect_url(
        UpdateSource::Github,
        &url,
        "https://release-assets.githubusercontent.com/blob?sig=private",
        4
    )
    .is_ok());
    assert!(redirect_url(UpdateSource::Github, &url, "/asset", MAX_REDIRECTS).is_err());
    for target in [
        "http://github.com/file",
        "//evil.example/file",
        "https://gitee.com/file",
        concat!("https://", "@", "github.com/file"),
        concat!("//user", "@", "github.com/file"),
        "\\\\evil.example/file",
        " /file",
        "/file#fragment",
        "",
    ] {
        assert!(
            redirect_url(UpdateSource::Github, &url, target, 0).is_err(),
            "{target}"
        );
    }
    let gitee = validate_url(UpdateSource::Gitee, "https://gitee.com/attachments/a").unwrap();
    assert!(redirect_url(
        UpdateSource::Gitee,
        &gitee,
        "https://files.gitee.com/attachments/b",
        0
    )
    .is_ok());
    assert!(redirect_url(
        UpdateSource::Gitee,
        &gitee,
        "https://objects.githubusercontent.com/blob",
        0
    )
    .is_err());
}

#[test]
/// 错误文本不能泄露临时 URL 和查询令牌。
fn url_errors_do_not_include_sensitive_remote_values() {
    let secret = "private-signature-value";
    let error = validate_url(
        UpdateSource::Github,
        &format!("https://untrusted.example/file?sig={secret}"),
    )
    .unwrap_err();
    assert!(!error.contains(secret));
    assert!(!error.contains("untrusted.example"));
}

#[test]
/// 404 后确认仓库时必须匹配公开 API 对象身份，HTML 或其他仓库不能充数。
fn repository_confirmation_requires_the_fixed_repository() {
    assert!(expected_repository(
        UpdateSource::Github,
        &json!({"full_name": "Yanni102x/Zhexii"})
    ));
    assert!(expected_repository(
        UpdateSource::Gitee,
        &json!({"full_name": "yanni102x/zhexii"})
    ));
    for value in [
        json!({"full_name": "attacker/Zhexii"}),
        json!({"message": "Not Found"}),
        json!([]),
        json!("<html>login</html>"),
    ] {
        assert!(!expected_repository(UpdateSource::Github, &value));
        assert!(!expected_repository(UpdateSource::Gitee, &value));
    }
}

#[test]
/// 仓库本身返回404时保留来源、状态和可操作说明，不能把服务可达等同于仓库公开可用。
fn repository_not_found_explains_public_access_without_leaking_body() {
    for source in [UpdateSource::Github, UpdateSource::Gitee] {
        let response = ureq::Response::new(
            404,
            "Not Found",
            "private-response-body https://example.invalid/?token=secret",
        )
        .unwrap();
        let error = confirm_public_repository(source, response, &control()).unwrap_err();
        assert!(error.contains(&source.repository_label()));
        assert!(error.contains("HTTP 404"));
        assert!(error.contains("公开状态"));
        assert!(!error.contains("private-response-body"));
        assert!(!error.contains("secret"));
        assert!(!error.contains("example.invalid"));
    }
}

#[test]
/// 访问拒绝、限流和服务异常各自保留HTTP状态，不误导用户只有本机断网一种原因。
fn repository_access_and_service_failures_keep_their_status() {
    for (status, message) in [
        (401, "匿名访问"),
        (403, "匿名访问"),
        (429, "频繁"),
        (503, "暂时无法检查"),
    ] {
        let response = ureq::Response::new(status, "Failure", "hidden-body").unwrap();
        let error =
            confirm_public_repository(UpdateSource::Github, response, &control()).unwrap_err();
        assert!(error.contains(&format!("HTTP {status}")), "{error}");
        assert!(error.contains(message), "{error}");
        assert!(!error.contains("hidden-body"));
    }
}

#[test]
/// 只有200且匹配固定仓库身份的响应才能确认无发布，错误对象和畸形正文仍失败关闭。
fn repository_confirmation_preserves_json_and_identity_validation() {
    for source in [UpdateSource::Github, UpdateSource::Gitee] {
        let body = json!({"full_name": source.repository_name()}).to_string();
        let response = ureq::Response::new(200, "OK", &body).unwrap();
        assert!(confirm_public_repository(source, response, &control()).is_ok());
        for (body, message) in [
            ("{\"full_name\":\"attacker/Zhexii\"}", "身份不符"),
            ("{\"message\":\"Not Found\"}", "身份不符"),
            ("[]", "身份不符"),
            ("<html>private-login-body</html>", "无效 JSON"),
        ] {
            let response = ureq::Response::new(200, "OK", body).unwrap();
            let error = confirm_public_repository(source, response, &control()).unwrap_err();
            assert!(error.contains(&source.repository_label()));
            assert!(error.contains(message), "{error}");
            assert!(!error.contains("private-login-body"));
        }
    }
}

#[test]
/// 仓库确认仍遵守取消边界，不把取消后的404改写为其他故障或成功。
fn repository_confirmation_observes_operation_cancellation() {
    let cancelled = Control::new(Arc::new(AtomicBool::new(true)), Duration::from_secs(30));
    let response = ureq::Response::new(404, "Not Found", "").unwrap();
    assert_eq!(
        confirm_public_repository(UpdateSource::Github, response, &cancelled).unwrap_err(),
        CANCELLED
    );
}

#[test]
/// 稳定发布读取精确资产名、说明与 API digest，公开页不含下载签名。
fn github_selects_the_exact_asset_and_digest() {
    let release = release_candidate(UpdateSource::Github, &github_release(), current())
        .unwrap()
        .unwrap();
    assert_eq!(release.version, "1.2.3");
    assert_eq!(release.tag, "v1.2.3");
    assert_eq!(release.notes, vec!["第一项", "第二项"]);
    assert_eq!(release.installer.name, "Zhexii_1.2.3_x64-setup.exe");
    assert_eq!(release.installer.size, Some(1024));
    assert_eq!(release.digest, Some([0xab; 32]));
    assert_eq!(
        release.metadata.name,
        "Zhexii-1.2.3-windows-x64-update.json"
    );
    assert_eq!(release.signature.size, Some(64));
    assert_eq!(
        UpdateSource::Github.release_url(&release.tag),
        "https://github.com/Yanni102x/Zhexii/releases/tag/v1.2.3"
    );
}

#[test]
/// 两种允许的名字都必须版本一致，且不容许路径、不同平台、额外后缀或多份候选。
fn asset_names_are_exact_and_unambiguous() {
    let mut release = github_release();
    let name = "Zhexii-1.2.3-windows-x64-setup.exe";
    release["assets"][0]["name"] = json!(name);
    release["assets"][0]["browser_download_url"] = json!(format!(
        "https://github.com/Yanni102x/Zhexii/releases/download/v1.2.3/{name}"
    ));
    assert!(release_candidate(UpdateSource::Github, &release, current())
        .unwrap()
        .is_some());
    for name in [
        "zhexii_1.2.3_x64-setup.exe",
        "Zhexii_1.2.4_x64-setup.exe",
        "Zhexii_1.2.3_x86-setup.exe",
        "Zhexii_1.2.3_arm64-setup.exe",
        "../Zhexii_1.2.3_x64-setup.exe",
        "Zhexii_1.2.3_x64-setup.exe.zip",
        "Zhexii_1.2.3_x64-setup.exe ",
    ] {
        let mut release = github_release();
        release["assets"][0]["name"] = json!(name);
        assert!(
            release_candidate(UpdateSource::Github, &release, current()).is_err(),
            "{name}"
        );
    }
    let mut release = github_release();
    let duplicate = release["assets"][0].clone();
    release["assets"].as_array_mut().unwrap().push(duplicate);
    assert!(release_candidate(UpdateSource::Github, &release, current()).is_err());
}

#[test]
/// GitHub 资产不能引用另一个仓库、另一标签或白名单之外的站点。
fn github_assets_must_belong_to_the_current_fixed_release() {
    for url in [
        "https://github.com/other/repo/releases/download/v1.2.3/Zhexii_1.2.3_x64-setup.exe",
        "https://github.com/Yanni102x/Zhexii/releases/download/v1.2.2/Zhexii_1.2.3_x64-setup.exe",
        "https://objects.githubusercontent.com/random",
        "https://evil.example/setup.exe",
    ] {
        let mut release = github_release();
        release["assets"][0]["browser_download_url"] = json!(url);
        assert!(release_candidate(UpdateSource::Github, &release, current()).is_err());
    }
}

#[test]
/// 草稿、预发布、不稳定标签以及当前或更低版本都返回无更新。
fn release_filter_never_downgrades_or_accepts_prereleases() {
    for flag in ["draft", "prerelease"] {
        let mut release = github_release();
        release[flag] = json!(true);
        assert!(release_candidate(UpdateSource::Github, &release, current())
            .unwrap()
            .is_none());
    }
    for tag in [
        "v1.2.3-rc.1",
        "1.2.3+build",
        "01.2.3",
        "v1.2",
        "vv1.2.3",
        "v1.0.0",
        "0.9.9",
    ] {
        let mut release = github_release();
        release["tag_name"] = json!(tag);
        assert!(
            release_candidate(UpdateSource::Github, &release, current())
                .unwrap()
                .is_none(),
            "{tag}"
        );
    }
    let mut release = github_release();
    release["draft"] = json!("false");
    assert!(release_candidate(UpdateSource::Github, &release, current()).is_err());
}

#[test]
/// GitHub 即使有 digest 或清单，也不能缺少或重复签名资产。
fn github_digest_and_manifest_never_replace_signature_assets() {
    for missing_index in [1, 2] {
        let mut release = github_release();
        release["assets"]
            .as_array_mut()
            .unwrap()
            .remove(missing_index);
        release["assets"]
            .as_array_mut()
            .unwrap()
            .push(github_sums());
        assert!(release_candidate(UpdateSource::Github, &release, current()).is_err());
    }
    let mut release = github_release();
    release["assets"][0]["digest"] = Value::Null;
    assert!(release_candidate(UpdateSource::Github, &release, current())
        .unwrap()
        .is_some());
    for index in [1, 2] {
        let mut release = github_release();
        let duplicate = release["assets"][index].clone();
        release["assets"].as_array_mut().unwrap().push(duplicate);
        assert!(release_candidate(UpdateSource::Github, &release, current()).is_err());
    }
}

#[test]
/// 畸形或非 SHA-256 digest 不能绕过哈希检查。
fn github_rejects_malformed_or_unsupported_digests() {
    for digest in [
        json!(""),
        json!("sha256:abc"),
        json!(format!("sha512:{}", "a".repeat(128))),
        json!(false),
        json!("https://evil.example/hash"),
    ] {
        let mut release = github_release();
        release["assets"][0]["digest"] = digest;
        assert!(release_candidate(UpdateSource::Github, &release, current()).is_err());
    }
}

#[test]
/// Gitee 两种 API 形状均要求签名；API digest 无法替代任何一个 sidecar。
fn gitee_supports_both_asset_shapes_and_requires_signature() {
    let release = gitee_release();
    let candidate = release_candidate(UpdateSource::Gitee, &release, current())
        .unwrap()
        .unwrap();
    assert!(candidate.digest.is_none());
    assert_eq!(candidate.installer.size, None);
    assert_eq!(
        candidate.signature.name,
        "Zhexii-1.2.3-windows-x64-update.json.sig"
    );
    let mut array_release = release.clone();
    array_release["assets"] = release["assets"]["links"].clone();
    assert!(
        release_candidate(UpdateSource::Gitee, &array_release, current())
            .unwrap()
            .is_some()
    );
    array_release["assets"].as_array_mut().unwrap().truncate(1);
    array_release["assets"][0]["digest"] = json!(format!("sha256:{}", hash_text()));
    assert!(release_candidate(UpdateSource::Gitee, &array_release, current()).is_err());
}

#[test]
/// Gitee 安装包与两个签名链接均受同站限制，缺少 sidecar 时必须拒绝。
fn gitee_rejects_external_installer_or_signature_links() {
    for index in [0, 1, 2] {
        let mut release = gitee_release();
        release["assets"]["links"][index]["url"] = json!("https://evil.example/file");
        assert!(release_candidate(UpdateSource::Gitee, &release, current()).is_err());
    }
    let mut release = gitee_release();
    release["assets"]["links"]
        .as_array_mut()
        .unwrap()
        .truncate(1);
    assert!(release_candidate(UpdateSource::Gitee, &release, current()).is_err());
}

#[test]
/// 两个来源的签名资产必须唯一，长度受限且链接严格属于允许来源。
fn signature_sidecars_are_required_unique_bounded_and_source_checked() {
    for source in [UpdateSource::Github, UpdateSource::Gitee] {
        for index in [1, 2] {
            let original = if source == UpdateSource::Github {
                github_release()
            } else {
                gitee_release()
            };
            let mut missing = original.clone();
            let assets = if source == UpdateSource::Github {
                &mut missing["assets"]
            } else {
                &mut missing["assets"]["links"]
            };
            assets.as_array_mut().unwrap().remove(index);
            assert!(release_candidate(source, &missing, current()).is_err());
            let mut duplicated = original.clone();
            let assets = if source == UpdateSource::Github {
                &mut duplicated["assets"]
            } else {
                &mut duplicated["assets"]["links"]
            };
            let duplicate = assets[index].clone();
            assets.as_array_mut().unwrap().push(duplicate);
            assert!(release_candidate(source, &duplicated, current()).is_err());
            for size in [
                json!(0),
                json!(if index == 1 {
                    MAX_UPDATE_METADATA + 1
                } else {
                    65
                }),
                json!("64"),
            ] {
                let mut changed = original.clone();
                let assets = if source == UpdateSource::Github {
                    &mut changed["assets"]
                } else {
                    &mut changed["assets"]["links"]
                };
                assets[index]["size"] = size;
                assert!(release_candidate(source, &changed, current()).is_err());
            }
        }
    }
    for index in [1, 2] {
        let mut release = github_release();
        release["assets"][index]["browser_download_url"] =
            json!("https://github.com/other/repo/releases/download/v1.2.3/sidecar");
        assert!(release_candidate(UpdateSource::Github, &release, current()).is_err());
    }
    let mut release = github_release();
    release["assets"][2]["size"] = json!(63);
    assert!(release_candidate(UpdateSource::Github, &release, current()).is_err());
}

#[test]
/// API 的 size 或 digest 与签名不符时拒绝；缺省值仍保留签名授权的完整大小及哈希。
fn optional_api_size_and_digest_must_match_signed_claims() {
    let mut candidate = release_candidate(UpdateSource::Github, &github_release(), current())
        .unwrap()
        .unwrap();
    let update = VerifiedUpdate {
        evidence: updater_signature::SignedUpdateEvidence {
            metadata: vec![],
            signature: [0; 64],
        },
        version: candidate.version.clone(),
        installer_name: candidate.installer.name.clone(),
        sha256: [0xab; 32],
        size: 1024,
    };
    assert!(match_signed_asset(&candidate, &update).is_ok());
    candidate.installer.size = Some(1025);
    assert!(match_signed_asset(&candidate, &update).is_err());
    candidate.installer.size = None;
    candidate.digest = Some([0xcd; 32]);
    assert!(match_signed_asset(&candidate, &update).is_err());
    candidate.digest = None;
    assert!(match_signed_asset(&candidate, &update).is_ok());
    assert_eq!(download_total(Some(update.size), None).unwrap(), Some(1024));
    assert!(download_total(Some(update.size), Some(1025)).is_err());
    let mut mirror = gitee_release();
    mirror["assets"]["links"][0]["digest"] = json!(format!("sha256:{}", "cd".repeat(32)));
    let mirror = release_candidate(UpdateSource::Gitee, &mirror, current())
        .unwrap()
        .unwrap();
    assert!(match_signed_asset(&mirror, &update).is_err());
}

#[test]
/// 空长度、负数、字符串和超过 256 MiB 的资产声明都应拒绝。
fn asset_size_is_optional_but_bounded_when_present() {
    let mut release = github_release();
    release["assets"][0]["size"] = Value::Null;
    assert_eq!(
        release_candidate(UpdateSource::Github, &release, current())
            .unwrap()
            .unwrap()
            .installer
            .size,
        None
    );
    for size in [
        json!(0),
        json!(-1),
        json!(MAX_EXE + 1),
        json!("1024"),
        json!(1.5),
    ] {
        release["assets"][0]["size"] = size;
        assert!(release_candidate(UpdateSource::Github, &release, current()).is_err());
    }
}

#[test]
/// GNU sha256sum 的文本、二进制和 ./ 文件名形式都能精确匹配。
fn checksum_manifest_matches_the_installer_name_and_normalizes_hash() {
    let name = "Zhexii_1.2.3_x64-setup.exe";
    for separator in ["  ", " *"] {
        for prefix in ["", "./"] {
            let text = format!(
                "\u{feff}# release\r\n{}  other.zip\r\n{}{separator}{prefix}{name}\r\n",
                "11".repeat(32),
                hash_text().to_uppercase()
            );
            assert_eq!(checksum_for(text.as_bytes(), name).unwrap(), [0xab; 32]);
        }
    }
    assert_eq!(
        sha256_hex(&parse_sha256(&hash_text().to_uppercase()).unwrap()),
        hash_text()
    );
}

#[test]
/// 清单不能只有裸哈希，不能重复目标、截断哈希、匹配其他版本或超过大小限制。
fn checksum_manifest_rejects_missing_duplicate_or_malformed_hashes() {
    let name = "Zhexii_1.2.3_x64-setup.exe";
    let line = format!("{}  {name}\n", hash_text());
    for text in [
        "".to_owned(),
        hash_text(),
        format!("{}  other.exe\n", hash_text()),
        format!("{line}{line}"),
        format!("xyz  {name}"),
        format!("{} {name}", hash_text()),
        format!("{}  {name} ", hash_text()),
        format!("{}  ../{name}", hash_text()),
        format!("{}  Zhexii_1.2.4_x64-setup.exe", hash_text()),
        format!("{}  {name}", "gg".repeat(32)),
        format!("{}  {name}", "a".repeat(63)),
    ] {
        assert!(checksum_for(text.as_bytes(), name).is_err(), "{text:?}");
    }
    assert!(checksum_for(&[0xff, 0xfe], name).is_err());
    assert!(checksum_for(&vec![b'x'; MAX_SUMS as usize + 1], name).is_err());
    // 其他平台附件可有 Unicode 名称，不应影响本安装包条目。
    let unicode = format!("{}  说明.txt\n{line}", "11".repeat(32));
    assert!(checksum_for(unicode.as_bytes(), name).is_ok());
}

#[test]
/// 元数据和未知长度流均受实际字节上限、声明大小与超时约束。
fn metadata_reads_and_declared_sizes_are_bounded() {
    assert_eq!(
        read_limited(Cursor::new(b"abcd"), 4, &control()).unwrap(),
        b"abcd"
    );
    assert!(read_limited(Cursor::new(b"abcde"), 4, &control()).is_err());
    assert_eq!(declared_size(None, MAX_JSON).unwrap(), None);
    assert_eq!(
        declared_size(Some("1048576"), MAX_JSON).unwrap(),
        Some(MAX_JSON)
    );
    for length in [
        "",
        "-1",
        "+1",
        " 1",
        "1, 1",
        "1048577",
        "999999999999999999999999",
    ] {
        assert!(declared_size(Some(length), MAX_JSON).is_err());
    }
    let expired = Control::new(Arc::new(AtomicBool::new(false)), Duration::ZERO);
    assert!(read_limited(Cursor::new(b"a"), MAX_JSON, &expired).is_err());
    assert!(expired.request_timeout(META_TIMEOUT).is_err());
}

#[test]
/// PE 校验接受 x64 程序及 x86 NSIS 启动 stub，允许文件末尾附带安装数据。
fn pe_accepts_x64_and_x86_nsis_stub() {
    for x86_stub in [false, true] {
        let bytes = pe_fixture(x86_stub);
        assert!(validate_pe(&mut Cursor::new(&bytes), bytes.len() as u64).is_ok());
    }
}

#[test]
/// 非 PE、截断、非 x86/x64、架构头不匹配、DLL 和非可执行入口都拒绝。
fn pe_rejects_corrupt_headers_and_unsupported_architectures() {
    assert!(validate_pe(&mut Cursor::new(b"not an executable"), 17).is_err());
    let valid = pe_fixture(false);
    for length in [0, 63, 128, 151, 511, 1023] {
        assert!(validate_pe(&mut Cursor::new(&valid[..length]), length as u64).is_err());
    }
    for (offset, replacement) in [
        (128 + 4, 0xaa64),
        (128 + 4, 0x01c4),
        (128 + 4, 0x014c),
        (128 + 24, 0x010b),
        (128 + 22, 0x2002),
        (128 + 22, 0),
        (128 + 6, 0),
        (128 + 6, 97),
        (128 + 20, 1),
    ] {
        let mut bytes = valid.clone();
        put16(&mut bytes, offset, replacement);
        assert!(validate_pe(&mut Cursor::new(&bytes), bytes.len() as u64).is_err());
    }
    let mut bytes = valid.clone();
    bytes[0] = b'X';
    assert!(validate_pe(&mut Cursor::new(&bytes), bytes.len() as u64).is_err());
    let mut bytes = valid.clone();
    put32(&mut bytes, 60, u32::MAX);
    assert!(validate_pe(&mut Cursor::new(&bytes), bytes.len() as u64).is_err());
    let mut bytes = valid;
    bytes[128 + 1] = b'X';
    assert!(validate_pe(&mut Cursor::new(&bytes), bytes.len() as u64).is_err());
}

#[test]
/// 节表、入口、文件范围和可执行标志不能指向文件或映像之外。
fn pe_rejects_invalid_section_ranges_or_entrypoint() {
    let optional = 128 + 24;
    let section = optional + 240;
    for (offset, value) in [
        (optional + 16, 0),
        (optional + 16, 0x3000),
        (optional + 56, 0x1000),
        (optional + 60, 1),
        (optional + 60, 4096),
        (optional + 108, 17),
        (section + 16, 4096),
        (section + 20, 1),
        (section + 12, 0x4000),
        (section + 36, 0x4000_0020),
    ] {
        let mut bytes = pe_fixture(false);
        put32(&mut bytes, offset, value);
        assert!(
            validate_pe(&mut Cursor::new(&bytes), bytes.len() as u64).is_err(),
            "offset {offset}, value {value}"
        );
    }
}

#[test]
/// 未知长度下载仍发送初始和结束进度，并计算整个文件 SHA-256。
fn streaming_download_hashes_and_reports_nullable_total() {
    let bytes = pe_fixture(true);
    let mut written = Vec::new();
    let mut progress = Vec::new();
    let (length, hash) = copy_installer(
        Cursor::new(&bytes),
        &mut written,
        None,
        &control(),
        |value| {
            progress.push(value);
            Ok(())
        },
    )
    .unwrap();
    assert_eq!(written, bytes);
    assert_eq!(length, bytes.len() as u64);
    let expected: [u8; 32] = Sha256::digest(&bytes).into();
    assert_eq!(hash, expected);
    assert_eq!(
        progress.first().unwrap(),
        &DownloadProgress {
            downloaded: 0,
            total: None
        }
    );
    assert_eq!(
        progress.last().unwrap(),
        &DownloadProgress {
            downloaded: length,
            total: None
        }
    );
}

#[test]
/// 声明冲突、过量和截断都会失败，回调错误同样不能产出成功结果。
fn streaming_download_rejects_size_mismatch_and_closed_channel() {
    assert_eq!(download_total(Some(10), None).unwrap(), Some(10));
    assert_eq!(download_total(None, Some(10)).unwrap(), Some(10));
    assert!(download_total(Some(10), Some(11)).is_err());
    assert!(download_total(None, Some(MAX_EXE + 1)).is_err());
    assert!(download_total(Some(0), None).is_err());
    for (bytes, total) in [
        (b"abc".as_slice(), Some(2)),
        (b"ab".as_slice(), Some(3)),
        (b"".as_slice(), None),
    ] {
        assert!(copy_installer(
            Cursor::new(bytes),
            &mut Vec::new(),
            total,
            &control(),
            |_| Ok(())
        )
        .is_err());
    }
    let error = copy_installer(
        Cursor::new(b"abc"),
        &mut Vec::new(),
        None,
        &control(),
        |_| Err("closed".into()),
    )
    .unwrap_err();
    assert_eq!(error, "closed");
}

#[test]
/// 进度回调触发取消后马上停止，不继续写入数据或返回安装令牌。
fn cancellation_is_checked_before_io_and_after_callbacks() {
    let cancel = Arc::new(AtomicBool::new(false));
    let control = Control::new(cancel.clone(), Duration::from_secs(30));
    let mut output = Vec::new();
    let error = copy_installer(Cursor::new(b"content"), &mut output, None, &control, |_| {
        cancel.store(true, Ordering::SeqCst);
        Ok(())
    })
    .unwrap_err();
    assert_eq!(error, CANCELLED);
    assert!(output.is_empty());
    assert!(read_limited(Cursor::new(b"content"), MAX_JSON, &control).is_err());
}

#[test]
/// 末次进度中的取消也会失败，避免完成回调与令牌发布之间出现取消竞态。
fn cancellation_at_final_progress_prevents_success() {
    let cancel = Arc::new(AtomicBool::new(false));
    let control = Control::new(cancel.clone(), Duration::from_secs(30));
    let result = copy_installer(
        Cursor::new(b"content"),
        &mut Vec::new(),
        None,
        &control,
        |progress| {
            if progress.downloaded > 0 {
                cancel.store(true, Ordering::SeqCst);
            }
            Ok(())
        },
    );
    assert_eq!(result.unwrap_err(), CANCELLED);
}

#[test]
/// 互斥槽覆盖检查、下载和安装，取消只影响当前下载且直到退出都保持占用。
fn updater_serializes_operations_and_cancellation_is_scoped() {
    let state = UpdaterState::default();
    let download = state.begin(OperationKind::Download).unwrap();
    assert!(state.begin(OperationKind::Check).is_err());
    assert!(state.begin(OperationKind::Download).is_err());
    assert!(state.begin(OperationKind::Install).is_err());
    state.cancel_download().unwrap();
    assert!(download.cancel.load(Ordering::SeqCst));
    assert!(state.begin(OperationKind::Download).is_err());
    drop(download);
    let check = state.begin(OperationKind::Check).unwrap();
    state.cancel_download().unwrap();
    assert!(!check.cancel.load(Ordering::SeqCst));
    drop(check);
    let install = state.begin(OperationKind::Install).unwrap();
    state.cancel_download().unwrap();
    assert!(!install.cancel.load(Ordering::SeqCst));
    drop(install);
    assert!(state.begin(OperationKind::Download).is_ok());
}

#[test]
/// 下载末次确认前的取消与 publish 共用锁，能够观察到相同的原子取消状态。
fn operation_and_control_share_the_same_cancellation_flag() {
    let state = UpdaterState::default();
    let operation = state.begin(OperationKind::Download).unwrap();
    let control = Control::new(operation.cancel.clone(), Duration::from_secs(30));
    assert!(control.check().is_ok());
    assert!(ensure_publishable(state.inner.lock().unwrap().active.as_ref(), operation.id).is_ok());
    state.cancel_download().unwrap();
    assert_eq!(control.check().unwrap_err(), CANCELLED);
    assert_eq!(
        ensure_publishable(state.inner.lock().unwrap().active.as_ref(), operation.id).unwrap_err(),
        CANCELLED
    );
    assert!(state.inner.lock().unwrap().ready.is_none());
}

#[test]
/// 不创建文件也能验证无下载、伪造和路径型令牌全部被拒绝。
fn installation_rejects_unknown_tokens_urls_and_paths() {
    let state = UpdaterState::default();
    for token in [
        "".to_owned(),
        "../setup.exe".to_owned(),
        "C:\\cache\\setup.exe".to_owned(),
        "https://github.com/setup.exe".to_owned(),
        Uuid::new_v4().to_string(),
        "00000000-0000-0000-0000-000000000000".to_owned(),
    ] {
        assert!(state.take_for_install(&token).is_err());
    }
    assert!(state.inner.lock().unwrap().active.is_none());
    let token = Uuid::new_v4().to_string();
    assert!(valid_token(&token));
    assert!(!valid_token(&token.to_uppercase()));
    assert!(!valid_token(&format!(" {token}")));
}

#[test]
/// 令牌只能消费一次，伪造值不会撤销原本可用的内存槽。
fn install_tokens_are_single_use_without_revoking_valid_tokens_on_forgery() {
    let token = Uuid::new_v4().to_string();
    let mut ready = Some(ReadyInstaller {
        token: token.clone(),
        installer: "verified",
    });
    assert!(consume_install_token(&mut ready, &Uuid::new_v4().to_string()).is_err());
    assert!(ready.is_some());
    assert_eq!(
        consume_install_token(&mut ready, &token).unwrap(),
        "verified"
    );
    assert!(ready.is_none());
    assert!(consume_install_token(&mut ready, &token).is_err());
}

#[test]
/// 取消或开始新下载都会撤销旧凭证；空缓存路径不创建或访问任何真实安装文件。
fn cancellation_and_new_download_revoke_ready_installers() {
    let state = UpdaterState::default();
    let ready = /* 只构造内存下载记录；空路径的析构清理必然失败且不影响用户文件。 */ || ReadyInstaller {
        token: Uuid::new_v4().to_string(),
        installer: VerifiedInstaller {
            cache: CachedFile { path: PathBuf::new() },
            update: VerifiedUpdate {
                evidence: updater_signature::SignedUpdateEvidence { metadata: vec![], signature: [0; 64] },
                version: "1.2.3".into(),
                installer_name: "Zhexii-1.2.3-windows-x64-setup.exe".into(),
                sha256: [0; 32],
                size: 1,
            },
        },
    };
    state.inner.lock().unwrap().ready = Some(ready());
    state.cancel_download().unwrap();
    assert!(state.inner.lock().unwrap().ready.is_none());
    state.inner.lock().unwrap().ready = Some(ready());
    let operation = state.begin(OperationKind::Download).unwrap();
    assert!(state.inner.lock().unwrap().ready.is_none());
    drop(operation);
}

#[test]
/// 安装前复核整个文件；同大小修改、截断、哈希正确但无 PE 都应失败。
fn install_revalidation_detects_tampering_and_corruption() {
    let bytes = pe_fixture(true);
    let size = bytes.len() as u64;
    let hash: [u8; 32] = Sha256::digest(&bytes).into();
    assert!(verify_cached_file(&mut Cursor::new(&bytes), size, &hash, &control()).is_ok());
    let mut changed = bytes.clone();
    changed[1024] ^= 1;
    assert!(verify_cached_file(&mut Cursor::new(&changed), size, &hash, &control()).is_err());
    assert!(verify_cached_file(&mut Cursor::new(&bytes[..1000]), size, &hash, &control()).is_err());
    let junk = vec![b'x'; bytes.len()];
    let junk_hash: [u8; 32] = Sha256::digest(&junk).into();
    assert!(verify_cached_file(&mut Cursor::new(junk), size, &junk_hash, &control()).is_err());
}

#[test]
/// IPC 对象严格使用 camelCase，且不包含缓存路径或下载 URL。
fn public_ipc_shapes_omit_private_download_state() {
    let release = Release {
        version: "1.2.3".into(),
        notes: vec!["说明".into()],
        release_url: UpdateSource::Github.release_url("v1.2.3"),
        asset_name: "Zhexii_1.2.3_x64-setup.exe".into(),
        size: None,
        sha256: hash_text(),
    };
    let value = serde_json::to_value(release).unwrap();
    assert_eq!(value.as_object().unwrap().len(), 6);
    assert_eq!(
        value["releaseUrl"],
        json!("https://github.com/Yanni102x/Zhexii/releases/tag/v1.2.3")
    );
    assert!(value["size"].is_null());
    assert!(value.get("url").is_none());
    assert!(value.get("path").is_none());
    assert!(value.get("asset_name").is_none());
    assert_eq!(
        serde_json::to_value(DownloadProgress {
            downloaded: 1,
            total: None
        })
        .unwrap(),
        json!({"downloaded": 1, "total": null})
    );
    assert_eq!(
        serde_json::to_value(DownloadReceipt {
            token: "token".into(),
            version: "1.2.3".into()
        })
        .unwrap(),
        json!({"token": "token", "version": "1.2.3"})
    );
}

#[test]
/// 身份检查不由前端参数控制，其他平台直接报告不支持。
fn main_window_and_platform_guards_are_explicit() {
    assert!(require_main("main").is_ok());
    for label in ["capture", "", "MAIN", "main/../capture"] {
        assert!(require_main(label).is_err());
    }
    #[cfg(not(windows))]
    assert_eq!(require_windows().unwrap_err(), UNSUPPORTED);
    #[cfg(windows)]
    assert!(require_windows().is_ok());
}
