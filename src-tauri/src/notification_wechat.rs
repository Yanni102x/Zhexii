//! Text-only WeChat iLink integration. Wire format checked against Tencent's
//! @tencent-weixin/openclaw-weixin 2.4.10. Incoming chat bodies are neither used nor stored.
use super::{Account, DeliveryError, ProviderPoll, QrSession, Session};
use base64::{engine::general_purpose::STANDARD, Engine};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{io::Read, time::Duration};
use tauri::{AppHandle, Url};

const BASE: &str = "https://ilinkai.weixin.qq.com";
const PROTOCOL_VERSION: &str = "2.4.6";
const CLIENT_VERSION: &str = "132102";
const CONTEXT_TTL: i64 = 23 * 60 * 60 * 1000; // Expire conservatively; the server remains authoritative.
const ACTIVATE: &str = "请在手机微信的已绑定会话中发送一条消息以激活提醒，再检查连接";

/// 检查非空、字节长度受限且无控制字符的微信凭据字段。
fn clean(value: &str, max: usize) -> bool {
    !value.is_empty() && value.len() <= max && !value.chars().any(char::is_control)
}

/// 校验并规范化 iLink 基础地址，仅接受六个官方 HTTPS 服务根地址。
pub(super) fn validate_base(value: &str) -> Result<String, String> {
    let url = Url::parse(value).map_err(|_| "微信服务地址无效")?;
    // IDC handoffs are limited to the same service, never arbitrary *.weixin.qq.com.
    let host = url.host_str().unwrap_or("");
    if !clean(value, 512)
        || url.scheme() != "https"
        || !(host == "ilinkai.weixin.qq.com"
            || host == "ilinkhm.weixin.qq.com"
            || host == "ilinkmm.weixin.qq.com"
            || host == "ilinkhk.weixin.qq.com"
            || host == "ilinksg.weixin.qq.com"
            || host == "ilinkva.weixin.qq.com")
        || !url.username().is_empty()
        || url.password().is_some()
        || url.port().is_some()
        || !matches!(url.path(), "/" | "")
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err("微信服务地址不是受支持的官方 HTTPS 地址".into());
    }
    Ok(url.as_str().trim_end_matches('/').to_owned())
}

/// 校验微信账户渠道、官方服务地址及机器人、收件人、令牌字段，拒绝旧 lark 标记。
pub(super) fn valid_account(a: &Account) -> bool {
    a.channel == "wechat"
        && !a.lark
        && validate_base(&a.endpoint).is_ok()
        && clean(&a.app_id, 256)
        && clean(&a.recipient, 256)
        && clean(&a.app_secret, 4096)
}

/// 构建禁用重定向、支持长轮询读超时且总请求限时 40 秒的客户端。
fn agent() -> ureq::Agent {
    ureq::AgentBuilder::new()
        .redirects(0)
        .timeout_connect(Duration::from_secs(5))
        .timeout_read(Duration::from_secs(35))
        .timeout_write(Duration::from_secs(10))
        .timeout(Duration::from_secs(40))
        .user_agent("Zhexii/0.1.1")
        .build()
}

/// 构造 iLink 请求；认证模式添加协议头及随机 UIN，有令牌时再设置 Bearer。
fn request(method: &str, url: &str, token: Option<&str>, authenticated: bool) -> ureq::Request {
    let uin = uuid::Uuid::new_v4().as_u128() as u32;
    let mut request = agent()
        .request(method, url)
        .set("iLink-App-Id", "bot")
        .set("iLink-App-ClientVersion", CLIENT_VERSION);
    if authenticated {
        request = request
            .set("Content-Type", "application/json")
            .set("AuthorizationType", "ilink_bot_token")
            .set("X-WECHAT-UIN", &STANDARD.encode(uin.to_string()));
        if let Some(token) = token {
            request = request.set("Authorization", &format!("Bearer {token}"));
        }
    }
    request
}

/// 生成随请求发送的协议版本及客户端标识，不包含用户身份或凭据。
fn metadata() -> Value {
    json!({"channel_version":PROTOCOL_VERSION,"bot_agent":"Zhexii/0.1.1"})
}

/// 用固定安全提示及给定重试标记构造微信发送错误。
fn error(message: &str, retryable: bool) -> DeliveryError {
    DeliveryError {
        message: message.into(),
        retryable,
    }
}

/// 校验 HTTP 和微信业务码，不回显平台正文；登录失效不可重试，429/5xx 可重试。
fn parse_response(status: u16, value: Value) -> Result<Value, DeliveryError> {
    let code = value["errcode"]
        .as_i64()
        .filter(|n| *n != 0)
        .or_else(|| value["ret"].as_i64().filter(|n| *n != 0));
    if code == Some(-14) {
        return Err(error("微信登录已失效，请重新扫码绑定", false));
    }
    if !(200..300).contains(&status) || code.is_some() {
        return Err(error(
            &format!(
                "微信接口拒绝请求（代码 {}，HTTP {status}），请检查微信会话、账号状态或稍后重试",
                code.unwrap_or(-1)
            ),
            status == 429 || status >= 500,
        ));
    }
    if !value.as_object().is_some_and(|object| !object.is_empty()) {
        return Err(error("微信服务返回了无效响应", false));
    }
    Ok(value)
}

/// 限量读取最多 1 MiB JSON 响应并统一分类；网络及读取失败可重试，超限永久失败。
fn response(result: Result<ureq::Response, ureq::Error>) -> Result<Value, DeliveryError> {
    let response = match result {
        Ok(r) => r,
        Err(ureq::Error::Status(_, r)) => r,
        Err(_) => return Err(error("微信网络连接失败，请检查网络后重试", true)),
    };
    let status = response.status();
    let mut bytes = Vec::new();
    response
        .into_reader()
        .take(1_048_577)
        .read_to_end(&mut bytes)
        .map_err(|_| error("无法读取通知响应", true))?;
    if bytes.len() > 1_048_576 {
        return Err(error("通知响应过大", false));
    }
    let value = serde_json::from_slice(&bytes)
        .map_err(|_| error("微信服务返回了无效响应", status == 429 || status >= 500))?;
    parse_response(status, value)
}

/// 复核官方基础地址，附加协议元数据和账户令牌后 POST 指定机器人接口。
fn post(a: &Account, method: &str, mut body: Value) -> Result<Value, DeliveryError> {
    let base = validate_base(&a.endpoint).map_err(|s| error(&s, false))?;
    body["base_info"] = metadata();
    response(
        request(
            "POST",
            &format!("{base}/ilink/bot/{method}"),
            Some(&a.app_secret),
            true,
        )
        .send_string(&body.to_string()),
    )
}

/// 创建五分钟有效的微信二维码任务，校验官方二维码并分离私有会话与公开参数。
pub(super) fn begin(id: String) -> Result<(Session, QrSession), String> {
    let v = response(
        request(
            "POST",
            &format!("{BASE}/ilink/bot/get_bot_qrcode?bot_type=3"),
            None,
            true,
        )
        .send_string("{\"local_token_list\":[]}"),
    )
    .map_err(|e| e.message)?;
    let device_code = super::field(&v, "qrcode")?;
    let qr = super::validate_qr("wechat", &super::field(&v, "qrcode_img_content")?)?;
    let expires_at = chrono::Utc::now().timestamp_millis() + 300_000;
    Ok((
        Session {
            id: id.clone(),
            channel: "wechat".into(),
            device_code,
            aes_key: vec![],
            expires_at,
            interval_ms: 2000,
            next_poll_at: 0,
            polling: false,
            api_base: BASE.into(),
            verify_code: String::new(),
            needs_verify: false,
        },
        QrSession {
            id,
            channel: "wechat".into(),
            verification_url: qr.into(),
            expires_at,
            interval_ms: 2000,
        },
    ))
}

/// 在受信服务查询二维码状态，可携带本轮数字验证码；暂时网络错误折算为等待。
pub(super) fn poll(s: &Session) -> Result<Value, String> {
    let base = validate_base(&s.api_base)?;
    let mut url = Url::parse(&format!("{base}/ilink/bot/get_qrcode_status")).unwrap();
    url.query_pairs_mut().append_pair("qrcode", &s.device_code);
    if !s.verify_code.is_empty() {
        url.query_pairs_mut()
            .append_pair("verify_code", &s.verify_code);
    }
    match response(request("GET", url.as_str(), None, false).call()) {
        Ok(v) => Ok(v),
        Err(e) if e.retryable => Ok(json!({"ret":0,"status":"wait"})),
        Err(e) => Err(e.message),
    }
}

/// 将扫码响应转为等待、校验、过期、机房切换或完整绑定结果，拒绝未知状态和非法地址。
pub(super) fn parse_poll(v: &Value) -> Result<ProviderPoll, String> {
    match v["status"].as_str() {
        Some("wait" | "scaned") => Ok(ProviderPoll::Pending),
        Some("need_verifycode") => Ok(ProviderPoll::VerifyCode),
        Some("expired") => Ok(ProviderPoll::Expired),
        Some("verify_code_blocked") => Err("微信数字校验次数过多，请稍后重新扫码".into()),
        Some("binded_redirect") => Err(
            "微信提示此账号已绑定，请检查现有绑定；如已解除本机绑定，请在微信中断开旧连接后重试"
                .into(),
        ),
        Some("scaned_but_redirect") => {
            let host = super::field(v, "redirect_host")?;
            Ok(ProviderPoll::SwitchWechat(validate_base(&format!(
                "https://{host}"
            ))?))
        }
        Some("confirmed") => {
            let account = Account {
                enabled: true,
                channel: "wechat".into(),
                app_id: super::field(v, "ilink_bot_id")?,
                app_secret: super::field(v, "bot_token")?,
                recipient: super::field(v, "ilink_user_id")?,
                lark: false,
                endpoint: validate_base(&super::field(v, "baseurl")?)?,
                options: Default::default(),
            };
            if !valid_account(&account) {
                return Err("微信授权结果不完整，请重新扫码".into());
            }
            Ok(ProviderPoll::Bound(account))
        }
        _ => Err("微信授权状态无效，请重新扫码".into()),
    }
}

#[derive(Default, Serialize, Deserialize, PartialEq)]
pub(super) struct Context {
    account_key: String,
    cursor: String,
    token: String,
    received_at: i64,
}

/// 对忽略开关后的完整账户序列化结果做 SHA-256，防止上下文跨身份复用。
fn account_key(a: &Account) -> String {
    let mut a = a.clone();
    a.enabled = true;
    format!(
        "{:x}",
        Sha256::digest(serde_json::to_vec(&a).unwrap_or_default())
    )
}

/// 定位与通知凭据同目录的微信会话密文文件。
fn path(app: &AppHandle) -> Result<std::path::PathBuf, String> {
    Ok(super::config_path(app)?.with_file_name("wechat-notification-session.dat"))
}

/// 删除微信会话密文，文件已不存在视为成功，其他文件错误返回固定提示。
pub(super) fn clear(app: &AppHandle) -> Result<(), String> {
    match std::fs::remove_file(path(app)?) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(_) => Err("无法移除微信会话凭据".into()),
    }
}

/// 读取并解密会话，仅保留身份匹配、游标和令牌长度合法的上下文；失败返回未激活状态。
pub(super) fn load(app: &AppHandle, a: &Account) -> Context {
    let key = account_key(a);
    let saved = path(app)
        .ok()
        .and_then(|p| std::fs::read(p).ok())
        .and_then(|b| super::notifications::unprotect(&b).ok())
        .and_then(|b| serde_json::from_slice::<Context>(&b).ok())
        .filter(|s| {
            s.account_key == key
                && s.cursor.len() <= 65536
                && (s.token.is_empty() || clean(&s.token, 16384))
        });
    saved.unwrap_or(Context {
        account_key: key,
        ..Context::default()
    })
}

impl Context {
    /// 检查令牌非空且距接收时间在 23 小时内；未来时间或达到截止时均无效。
    pub(super) fn active(&self, now: i64) -> bool {
        !self.token.is_empty() && (0..CONTEXT_TTL).contains(&(now - self.received_at))
    }
    /// 更新有界游标，仅从绑定用户的未删除私聊提取激活令牌及时间，并排除显式指向其他机器人的消息。
    /// 忽略群聊及消息正文，不将聊天内容保存到上下文。
    fn apply(&mut self, a: &Account, v: &Value, now: i64) {
        if let Some(cursor) = v["get_updates_buf"].as_str().filter(|s| s.len() <= 65536) {
            self.cursor = cursor.into();
        }
        if let Some(messages) = v["msgs"].as_array() {
            for message in messages {
                if message["from_user_id"].as_str() != Some(&a.recipient)
                    || message["message_type"].as_i64() != Some(1)
                    || message["group_id"].as_str().is_some_and(|s| !s.is_empty())
                    || message["to_user_id"]
                        .as_str()
                        .is_some_and(|s| !s.is_empty() && s != a.app_id)
                    || message["delete_time_ms"].as_i64().is_some_and(|n| n > 0)
                {
                    continue;
                }
                if let Some(token) = message["context_token"]
                    .as_str()
                    .filter(|s| clean(s, 16384))
                {
                    self.token = token.into();
                    self.received_at = now;
                }
            }
        }
    }
}

/// 在锁外长轮询并更新上下文；仅在变化时持绑定门复核完整账户和代次后加密保存。
/// 代次失效请求不落盘，保存失败转为不可重试错误以提示重新激活。
pub(super) fn update(
    app: &AppHandle,
    a: &Account,
    state: &mut Context,
    current: impl Fn() -> bool,
) -> Result<(), DeliveryError> {
    let value = post(a, "getupdates", json!({"get_updates_buf":state.cursor}))?;
    if !current() {
        return Ok(());
    }
    let before = serde_json::to_vec(&state).unwrap_or_default();
    state.apply(a, &value, chrono::Utc::now().timestamp_millis());
    if before != serde_json::to_vec(&state).unwrap_or_default() {
        // The binding gate also prevents a late poll from recreating credentials after unbind.
        // 回调在绑定门内再次核对身份及代次，阻止解绑后的迟到轮询重建凭据。
        let saved = super::with_active_configs(app, |accounts| {
            if accounts.iter().any(|saved| saved == a) && current() {
                super::write_private(&path(app)?, state)
            } else {
                Ok(())
            }
        })
        .unwrap_or(Ok(()));
        saved.map_err(|_| error("无法保存微信会话凭据，请检查本机存储后重新激活", false))?;
    }
    Ok(())
}

/// 告知微信开始接收通知更新，服务端拒绝或网络失败沿用统一错误分类。
pub(super) fn notify_start(a: &Account) -> Result<(), DeliveryError> {
    post(a, "msg/notifystart", json!({}))?;
    Ok(())
}

/// 告知微信停止接收通知更新，返回服务端或网络错误供调用者处理。
pub(super) fn notify_stop(a: &Account) -> Result<(), DeliveryError> {
    post(a, "msg/notifystop", json!({}))?;
    Ok(())
}

/// 构造发往绑定用户的纯文本消息，携带上下文令牌并为本次构造生成随机 client_id。
fn message(a: &Account, context: &str, text: &str) -> Value {
    json!({"msg":{"from_user_id":"","to_user_id":a.recipient,"client_id":format!("zhexii-{}",uuid::Uuid::new_v4()),
        "message_type":2,"message_state":2,"context_token":context,
        "item_list":[{"type":1,"text_item":{"text":text}}]}})
}

/// 校验微信账户并加载同身份有效上下文后发送；未激活或已过期返回可重试提示。
pub(super) fn send(app: &AppHandle, a: &Account, text: &str) -> Result<(), DeliveryError> {
    if !valid_account(a) {
        return Err(error("微信授权结果不完整，请重新扫码", false));
    }
    let state = load(app, a);
    if !state.active(chrono::Utc::now().timestamp_millis()) {
        return Err(error(ACTIVATE, true));
    }
    post(a, "sendmessage", message(a, &state.token, text))?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    /// 构造使用官方基础地址和虚构机器人凭据的微信测试账户。
    fn account() -> Account {
        Account {
            enabled: true,
            channel: "wechat".into(),
            app_id: "synthetic-bot".into(),
            app_secret: "synthetic-token".into(),
            recipient: "synthetic-user".into(),
            lark: false,
            endpoint: BASE.into(),
            options: Default::default(),
        }
    }
    #[test]
    /// 验证账户和机房切换仅接受官方 HTTPS 根地址，拒绝伪装域名与附加 URL 成分。
    fn credentials_and_redirects_are_restricted_to_service_hosts() {
        assert!(valid_account(&account()));
        for value in [
            "http://ilinkai.weixin.qq.com",
            "https://ilinkai.weixin.qq.com.evil.example",
            "https://localhost",
            "https://weixin.qq.com",
            "https://ilinkai.weixin.qq.com/path",
            "https://ilinkai.weixin.qq.com/?q=1",
            "https://ilinkai.weixin.qq.com/#frag",
        ] {
            assert!(validate_base(value).is_err());
        }
        assert!(validate_base("https://ilinkhm.weixin.qq.com/").is_ok());
        assert!(validate_base(&["https://user", "ilinkai.weixin.qq.com"].join("@")).is_err());
    }
    #[test]
    /// 验证扫码各合法状态，绑定须返回完整凭据，未知状态和非官方切换地址被拒绝。
    fn qr_requires_all_credentials_and_known_states() {
        for status in ["wait", "scaned"] {
            assert!(matches!(
                parse_poll(&json!({"status":status})).unwrap(),
                ProviderPoll::Pending
            ));
        }
        assert!(matches!(
            parse_poll(&json!({"status":"need_verifycode"})).unwrap(),
            ProviderPoll::VerifyCode
        ));
        assert!(matches!(
            parse_poll(&json!({"status":"expired"})).unwrap(),
            ProviderPoll::Expired
        ));
        for value in [
            json!({}),
            json!({"status":"confirmed"}),
            json!({"status":"binded_redirect"}),
            json!({"status":"scaned_but_redirect","redirect_host":"evil.example"}),
        ] {
            assert!(parse_poll(&value).is_err());
        }
        let v = json!({"status":"confirmed","bot_token":"synthetic-token","ilink_bot_id":"synthetic-bot",
            "ilink_user_id":"synthetic-user","baseurl":BASE});
        let ProviderPoll::Bound(a) = parse_poll(&v).unwrap() else {
            panic!("expected bound")
        };
        assert!(valid_account(&a));
    }
    #[test]
    /// 验证仅绑定用户的有效私聊可激活、上下文有时限且不存正文，指纹忽略开关但区分身份。
    fn activation_uses_only_the_bound_person_and_stores_no_chat_content() {
        let a = account();
        let mut state = Context::default();
        for patch in [
            json!({"from_user_id":"other"}),
            json!({"group_id":"group"}),
            json!({"message_type":2}),
            json!({"to_user_id":"other-bot"}),
            json!({"delete_time_ms":1}),
        ] {
            let mut m = json!({"from_user_id":a.recipient,"message_type":1,"context_token":"synthetic-context"});
            for (k, v) in patch.as_object().unwrap() {
                m[k] = v.clone();
            }
            state.apply(&a, &json!({"msgs":[m]}), 1000);
            assert!(!state.active(1000));
        }
        state.apply(&a,&json!({"msgs":[{"from_user_id":a.recipient,"message_type":1,"context_token":"synthetic-context",
            "item_list":[{"text_item":{"text":"private-chat-body"}}]}],"get_updates_buf":"cursor"}),1000);
        assert!(state.active(1000));
        assert!(!state.active(999));
        assert!(!state.active(1000 + CONTEXT_TTL));
        let encoded = serde_json::to_string(&state).unwrap();
        assert!(!encoded.contains("private-chat-body"));
        assert_eq!(state.cursor, "cursor");
        let value = message(&a, &state.token, "literal <text>");
        assert_eq!(value["msg"]["to_user_id"], a.recipient);
        assert_eq!(
            value["msg"]["item_list"][0]["text_item"]["text"],
            "literal <text>"
        );
        let mut b = a.clone();
        b.recipient = "different".into();
        assert_ne!(account_key(&a), account_key(&b));
        b = a.clone();
        b.enabled = false;
        assert_eq!(account_key(&a), account_key(&b));
    }
    #[test]
    /// 验证空响应被拒绝、登录失效不可重试且不泄露原始消息，服务端故障可重试。
    fn provider_errors_are_redacted_and_expiry_is_not_retried() {
        assert!(parse_response(200, json!({"ret":0})).is_ok());
        assert!(parse_response(200, json!({})).is_err());
        let e = parse_response(
            200,
            json!({"ret":-1,"errcode":-14,"errmsg":"private-token"}),
        )
        .unwrap_err();
        assert!(!e.retryable);
        assert!(e.message.contains("重新扫码"));
        assert!(!e.message.contains("private-token"));
        assert!(
            parse_response(503, json!({"ret":-1}))
                .unwrap_err()
                .retryable
        );
    }
    #[test]
    #[ignore = "creates an official QR session only; no login or message is sent"]
    /// 默认忽略的联网冒烟测试：仅创建并查询官方微信二维码，验证公开响应不含发送凭据。
    fn official_wechat_qr_smoke() {
        let (s, public) = begin(uuid::Uuid::new_v4().to_string()).unwrap();
        assert!(super::super::validate_qr("wechat", &public.verification_url).is_ok());
        assert!(matches!(
            parse_poll(&poll(&s).unwrap()).unwrap(),
            ProviderPoll::Pending
        ));
        // The opaque QR task identifier is also part of the public verification URL.
        let public = serde_json::to_value(&public).unwrap();
        assert!(public.get("botToken").is_none());
        assert!(public.get("appSecret").is_none());
    }
}
