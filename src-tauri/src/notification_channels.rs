//! Additional outbound notification channels. Included as a child of notification_binding.
//!
//! All configuration is local-only: `account` validates without contacting a provider.
//! SMTP dependency: lettre 0.11, default-features=false,
//! features=["builder", "smtp-transport", "rustls-tls"].
use super::{agent, api_json, Account, DeliveryError, Url};
use lettre::{
    message::Mailbox,
    transport::smtp::{authentication::Credentials, Error as SmtpError},
    Message, SmtpTransport, Transport,
};
use serde_json::{json, Value};
use std::{collections::BTreeMap, time::Duration};

const HTTP_TIMEOUT: Duration = Duration::from_secs(20);

/// 判断是否为本模块负责的 Telegram、Discord、Slack 或邮件渠道。
pub(super) fn supported(channel: &str) -> bool {
    matches!(channel, "telegram" | "discord" | "slack" | "email")
}

/// 返回渠道允许的表单字段集合，未知渠道没有可用字段。
fn keys(channel: &str) -> &'static [&'static str] {
    match channel {
        "telegram" => &["bot_token", "chat_id", "message_thread_id"],
        "discord" => &["mode", "bot_token", "channel_id", "webhook_url"],
        "slack" => &["bot_token", "channel_id"],
        "email" => &[
            "smtp_host",
            "smtp_port",
            "smtp_security",
            "username",
            "password",
            "from",
            "to",
        ],
        _ => &[],
    }
}

/// 从表单移出主凭据字段，缺失时返回空串以交由后续校验处理。
fn take(values: &mut BTreeMap<String, String>, key: &str) -> String {
    values.remove(key).unwrap_or_default()
}

/// UI keys are deliberately explicit; unknown keys fail instead of silently using
/// a misspelled secret/recipient. Primary credentials occupy existing Account fields.
/// 仅在本地校验白名单字段并构造账户；保留密码空格，将主要凭据移入固定字段。
pub(super) fn account(
    channel: String,
    mut values: BTreeMap<String, String>,
) -> Result<Account, String> {
    if !supported(&channel)
        || values.len() > 16
        || values.keys().any(|k| !keys(&channel).contains(&k.as_str()))
    {
        return Err("通知渠道或配置字段无效".into());
    }
    for (key, value) in &mut values {
        if !clean(value, 16_384, true) {
            return Err("通知配置包含无效字符或字段过长".into());
        }
        if key != "password" {
            *value = value.trim().to_owned();
        }
    }
    let mut a = Account {
        enabled: true,
        channel,
        app_id: String::new(),
        app_secret: String::new(),
        recipient: String::new(),
        lark: false,
        endpoint: String::new(),
        options: BTreeMap::new(),
    };
    match a.channel.as_str() {
        "telegram" | "slack" => {
            a.app_secret = take(&mut values, "bot_token");
            a.recipient = take(
                &mut values,
                if a.channel == "telegram" {
                    "chat_id"
                } else {
                    "channel_id"
                },
            );
        }
        "discord" if values.get("mode").map(String::as_str).unwrap_or("bot") == "webhook" => {
            a.endpoint = take(&mut values, "webhook_url");
        }
        "discord" => {
            a.app_secret = take(&mut values, "bot_token");
            a.recipient = take(&mut values, "channel_id");
        }
        "email" => {
            a.endpoint = take(&mut values, "smtp_host");
            a.app_id = take(&mut values, "username");
            a.app_secret = take(&mut values, "password");
            a.recipient = take(&mut values, "to");
        }
        _ => return Err("通知渠道无效".into()),
    }
    // Empty optional fields have the same meaning as omitted fields.
    values.retain(|_, v| !v.is_empty());
    a.options = values;
    validate(&a).map_err(str::to_owned)?;
    Ok(a)
}

/// 读取渠道选项，未配置时借用调用者给出的默认值。
fn option<'a>(a: &'a Account, key: &str, default: &'a str) -> &'a str {
    a.options.get(key).map(String::as_str).unwrap_or(default)
}

/// 按是否允许空串、字节长度上限及无控制字符要求检查字段。
fn clean(s: &str, max: usize, empty: bool) -> bool {
    (empty || !s.is_empty()) && s.len() <= max && !s.chars().any(char::is_control)
}

/// 检查非空且长度受限的 ASCII 数字串。
fn digits(s: &str, max: usize) -> bool {
    !s.is_empty() && s.len() <= max && s.bytes().all(|b| b.is_ascii_digit())
}

/// 检查不超过 18 位且可解析为非零 u64 的正整数字段。
fn positive(s: &str) -> bool {
    digits(s, 18) && s.parse::<u64>().is_ok_and(|n| n > 0)
}

/// 检查长度受限的 ASCII 名称，仅允许字母、数字、点、下划线和连字符。
fn atom(s: &str, max: usize) -> bool {
    !s.is_empty()
        && s.len() <= max
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
}

/// 接受合法 IP 地址或满足各标签长度及连字符边界要求的 ASCII 主机名。
fn host(s: &str) -> bool {
    !s.is_empty() && s.len() <= 253 && s.parse::<std::net::IpAddr>().is_ok()
        || (!s.is_empty()
            && s.len() <= 253
            && !s.starts_with(['-', '.'])
            && !s.ends_with('.')
            && s.split('.').all(|part| {
                !part.is_empty()
                    && part.len() <= 63
                    && !part.starts_with('-')
                    && !part.ends_with('-')
                    && part.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
            }))
}

/// 解析有主机且不含用户信息、片段的 HTTPS 地址，非法时返回 None。
fn https(value: &str) -> Option<Url> {
    let url = Url::parse(value).ok()?;
    (url.scheme() == "https"
        && url.host_str().is_some()
        && url.username().is_empty()
        && url.password().is_none()
        && url.fragment().is_none())
    .then_some(url)
}

/// 仅接受 discord.com 官方标准 webhook 路径，拒绝端口、查询及路径注入。
fn discord_webhook_url(value: &str) -> bool {
    let Some(url) = https(value) else {
        return false;
    };
    let p: Vec<_> = url.path().split('/').collect();
    url.port().is_none()
        && url.host_str() == Some("discord.com")
        && url.query_pairs().next().is_none()
        && p.len() == 5
        && p[1] == "api"
        && p[2] == "webhooks"
        && digits(p[3], 24)
        && !p[4].is_empty()
        && p[4].len() <= 256
        && p[4]
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"_-".contains(&b))
}

/// 校验主凭据、选项白名单及各渠道格式；邮件必须使用 TLS 或 STARTTLS。
/// 失败返回固定提示，避免把凭据值带入错误信息。
fn validate(a: &Account) -> Result<(), &'static str> {
    let bad = "通知配置不完整或格式无效，请检查本渠道的必填字段";
    if !supported(&a.channel)
        || !clean(&a.app_id, 512, true)
        || !clean(&a.app_secret, 16_384, true)
        || !clean(&a.recipient, 4096, true)
        || !clean(&a.endpoint, 4096, true)
        || a.options.len() > 16
        || a.options
            .iter()
            .any(|(k, v)| !keys(&a.channel).contains(&k.as_str()) || !clean(v, 16_384, false))
    {
        return Err(bad);
    }
    let secret = !a.app_secret.is_empty();
    let valid = match a.channel.as_str() {
        "telegram" => {
            let token: Vec<_> = a.app_secret.split(':').collect();
            let chat = &a.recipient;
            token.len() == 2
                && digits(token[0], 20)
                && token[1].len() >= 16
                && token[1].len() <= 256
                && token[1]
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"_-".contains(&b))
                && (chat.parse::<i64>().is_ok_and(|n| n != 0)
                    || chat.strip_prefix('@').is_some_and(|s| atom(s, 64)))
                && a.options
                    .get("message_thread_id")
                    .is_none_or(|s| positive(s))
        }
        "discord" => match option(a, "mode", "bot") {
            "bot" => {
                secret
                    && !a.app_secret.contains(char::is_whitespace)
                    && digits(&a.recipient, 24)
                    && a.endpoint.is_empty()
            }
            "webhook" => {
                discord_webhook_url(&a.endpoint)
                    && a.app_secret.is_empty()
                    && a.recipient.is_empty()
            }
            _ => false,
        },
        "slack" => {
            secret
                && !a.app_secret.contains(char::is_whitespace)
                && a.recipient.len() <= 64
                && a.recipient.starts_with(['C', 'G', 'D'])
                && a.recipient.bytes().all(|b| b.is_ascii_alphanumeric())
        }
        "email" => {
            host(&a.endpoint)
                && !a.app_id.is_empty()
                && secret
                && port(option(a, "smtp_port", "465")).is_some()
                && matches!(option(a, "smtp_security", "tls"), "tls" | "starttls")
                && a.recipient.parse::<Mailbox>().is_ok()
                && option(a, "from", "").parse::<Mailbox>().is_ok()
        }
        _ => false,
    };
    if valid {
        Ok(())
    } else {
        Err(bad)
    }
}

/// 将 SMTP 端口解析为非零 u16，越界或格式错误返回 None。
fn port(s: &str) -> Option<u16> {
    s.parse::<u16>().ok().filter(|n| *n > 0)
}

/// 将完整渠道账户校验结果转换为布尔值，供配置加载使用。
pub(super) fn valid_account(a: &Account) -> bool {
    validate(a).is_ok()
}

/// 使用调用者提供的安全提示和重试标记构造发送错误。
fn failure(message: impl Into<String>, retryable: bool) -> DeliveryError {
    DeliveryError {
        message: message.into(),
        retryable,
    }
}

/// 返回渠道的公开显示名，用于固定错误提示。
fn label(a: &Account) -> &'static str {
    match a.channel.as_str() {
        "telegram" => "Telegram",
        "discord" => "Discord",
        "slack" => "Slack",
        "email" => "SMTP",
        _ => "通知",
    }
}

// Contains credentials. Intentionally no Debug implementation and never logged.
struct Request {
    method: &'static str,
    url: Url,
    authorization: Option<String>,
    body: Option<Value>,
}

impl Request {
    /// 解析请求地址并保存方法及可选 JSON 正文；地址非法返回永久错误。
    fn new(method: &'static str, url: &str, body: Option<Value>) -> Result<Self, DeliveryError> {
        Ok(Self {
            method,
            url: Url::parse(url).map_err(|_| failure("通知请求地址无效", false))?,
            authorization: None,
            body,
        })
    }
    /// 为请求设置 Bearer 认证头，并返回可继续构造的请求。
    fn bearer(mut self, token: &str) -> Self {
        self.authorization = Some(format!("Bearer {token}"));
        self
    }
    /// 执行请求并交由共享读取器限制响应大小、分类错误及脱敏。
    fn execute(self, name: &str) -> Result<Value, DeliveryError> {
        api_json(self.perform(), name)
    }
    // Preserve ureq 2's native error type for the shared bounded api_json reader.
    #[allow(clippy::result_large_err)]
    /// 带 20 秒请求超时发送可选 JSON 正文，保留 ureq 原生错误供共享读取器处理。
    fn perform(self) -> Result<ureq::Response, ureq::Error> {
        let mut request = agent()
            .request(self.method, self.url.as_str())
            .timeout(HTTP_TIMEOUT);
        if let Some(authorization) = self.authorization {
            request = request.set("Authorization", &authorization);
        }
        if let Some(body) = self.body {
            request
                .set("Content-Type", "application/json")
                .send_string(&body.to_string())
        } else {
            request.call()
        }
    }
}

/// 将各值编码为独立路径段追加到基础地址，非法基础地址返回永久错误。
fn path_url(base: &str, segments: &[&str]) -> Result<Url, DeliveryError> {
    let mut url = Url::parse(base).map_err(|_| failure("通知请求地址无效", false))?;
    url.path_segments_mut()
        .map_err(|_| failure("通知请求地址无效", false))?
        .pop_if_empty()
        .extend(segments);
    Ok(url)
}

/// 按主凭据构造渠道 HTTP 请求，不执行网络访问；禁用提及、富文本或链接展开。
/// Telegram 可带话题 ID，Discord webhook 请求等待平台确认。
fn delivery_request(a: &Account, text: &str) -> Result<Request, DeliveryError> {
    let request = match a.channel.as_str() {
        "telegram" => {
            let url = path_url("https://api.telegram.org", &[&format!("bot{}",a.app_secret),"sendMessage"])?;
            let mut body = json!({"chat_id":a.recipient,"text":text,"link_preview_options":{"is_disabled":true}});
            if let Some(thread) = a.options.get("message_thread_id") {
                body["message_thread_id"] = json!(thread.parse::<u64>().map_err(|_|failure("Telegram 话题 ID 无效",false))?);
            }
            Request::new("POST", url.as_str(), Some(body))?
        }
        "discord" => {
            let body = json!({"content":text,"allowed_mentions":{"parse":[],"replied_user":false},"tts":false});
            if option(a,"mode","bot") == "webhook" {
                let mut r = Request::new("POST", &a.endpoint, Some(body))?;
                r.url.query_pairs_mut().append_pair("wait","true");
                r
            } else {
                let url = path_url("https://discord.com/api/v10", &["channels",&a.recipient,"messages"])?;
                let mut r = Request::new("POST", url.as_str(), Some(body))?;
                r.authorization = Some(format!("Bot {}", a.app_secret));
                r
            }
        }
        "slack" => Request::new("POST", "https://slack.com/api/chat.postMessage", Some(json!({
            "channel":a.recipient,"text":text,"mrkdwn":false,"parse":"none","link_names":false,"unfurl_links":false,"unfurl_media":false
        })))?.bearer(&a.app_secret),
        _ => return Err(failure("通知渠道不支持 HTTP 发送",false)),
    };
    Ok(request)
}

/// 检查各平台业务成功标志与消息标识，缺确认即失败；仅指定临时错误可重试。
fn accepted(a: &Account, value: &Value) -> Result<(), DeliveryError> {
    let success = match a.channel.as_str() {
        "telegram" => {
            if value["ok"].as_bool() != Some(true) {
                return Err(failure(
                    "Telegram 拒绝发送，请检查机器人、会话权限或发送额度",
                    matches!(value["error_code"].as_i64(), Some(429 | 500..=599)),
                ));
            }
            value["result"]["message_id"].as_u64().is_some()
        }
        "discord" => value["id"].as_str().is_some_and(|s| digits(s, 24)),
        "slack" => {
            if value["ok"].as_bool() != Some(true) {
                return Err(failure(
                    "Slack 拒绝发送，请检查机器人权限、会话成员关系或发送额度",
                    matches!(
                        value["error"].as_str(),
                        Some(
                            "ratelimited"
                                | "internal_error"
                                | "fatal_error"
                                | "service_unavailable"
                        )
                    ),
                ));
            }
            value["ts"].as_str().is_some_and(|s| !s.is_empty())
        }
        _ => false,
    };
    if success {
        Ok(())
    } else {
        Err(failure(
            format!("{} 未确认接受通知，已停止处理", label(a)),
            false,
        ))
    }
}

/// 合并标题正文并拒绝空值、NUL 及超长内容；聊天渠道按 UTF-16 单元计长。
fn text_for(a: &Account, title: &str, content: &str) -> Result<String, DeliveryError> {
    if title.is_empty() && content.is_empty()
        || title.contains('\0')
        || content.contains('\0')
        || title.len() > 4096
        || content.len() > 262_144
    {
        return Err(failure("通知正文为空、过长或包含无效字符", false));
    }
    let text = if title.is_empty() {
        content.to_owned()
    } else if content.is_empty() {
        title.to_owned()
    } else {
        format!("{title}\n{content}")
    };
    let max = match a.channel.as_str() {
        "discord" => 2000,
        "telegram" => 4096,
        "slack" => 4000,
        _ => 262_144,
    };
    let length = match a.channel.as_str() {
        "telegram" | "discord" | "slack" => text.encode_utf16().count(),
        _ => text.len(),
    };
    if length > max {
        return Err(failure(
            format!("{} 通知正文超过单条消息长度限制", label(a)),
            false,
        ));
    }
    Ok(text)
}

/// 先校验账户、开关及正文，再发送 SMTP 或 HTTP，并验证平台确已接受。
pub(super) fn send(a: &Account, title: &str, content: &str) -> Result<(), DeliveryError> {
    validate(a).map_err(|message| failure(message, false))?;
    if !a.enabled {
        return Err(failure("通知渠道已暂停", false));
    }
    let text = text_for(a, title, content)?;
    match a.channel.as_str() {
        "email" => send_email(a, title, content),
        _ => {
            let result = delivery_request(a, &text)?.execute(label(a))?;
            accepted(a, &result)
        }
    }
}

/// 构造纯文本自动通知邮件，校验收发地址并拒绝主题控制字符，防止头部注入。
fn email_message(a: &Account, title: &str, content: &str) -> Result<Message, DeliveryError> {
    if title.chars().any(char::is_control) {
        return Err(failure("邮件主题包含无效控制字符", false));
    }
    Message::builder()
        .from(
            option(a, "from", "")
                .parse::<Mailbox>()
                .map_err(|_| failure("邮件发件地址无效", false))?,
        )
        .to(a
            .recipient
            .parse::<Mailbox>()
            .map_err(|_| failure("邮件收件地址无效", false))?)
        .subject(title)
        .header(lettre::message::header::ContentType::TEXT_PLAIN)
        .raw_header(lettre::message::header::HeaderValue::new(
            lettre::message::header::HeaderName::new_from_ascii_str("Auto-Submitted"),
            "auto-generated".to_owned(),
        ))
        .body(content.to_owned())
        .map_err(|_| failure("无法构造通知邮件", false))
}

/// 隐藏 SMTP 原始回复，仅将超时或临时拒绝标记为可重试。
fn smtp_error(error: &SmtpError) -> DeliveryError {
    failure(
        "SMTP 发送失败，请检查服务器、TLS、凭据及发件权限",
        error.is_timeout() || error.is_transient(),
    )
}

/// 使用证书校验的 TLS 或 STARTTLS 发送邮件，设置认证、端口和 20 秒超时。
fn send_email(a: &Account, title: &str, content: &str) -> Result<(), DeliveryError> {
    let message = email_message(a, title, content)?;
    // Both constructors enforce TLS and certificate verification. There is no
    // dangerous/clear-text SMTP fallback or accept-invalid-certificates switch.
    let builder = if option(a, "smtp_security", "tls") == "starttls" {
        SmtpTransport::starttls_relay(&a.endpoint)
    } else {
        SmtpTransport::relay(&a.endpoint)
    }
    .map_err(|_| failure("SMTP TLS 配置无效", false))?;
    let transport = builder
        .port(port(option(a, "smtp_port", "465")).ok_or_else(|| failure("SMTP 端口无效", false))?)
        .credentials(Credentials::new(a.app_id.clone(), a.app_secret.clone()))
        .timeout(Some(HTTP_TIMEOUT))
        .build();
    transport
        .send(&message)
        .map(|_| ())
        .map_err(|e| smtp_error(&e))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};

    /// 将合成字段构造成有效账户，配置错误直接使测试失败，不访问网络。
    fn config(channel: &str, fields: &[(&str, &str)]) -> Account {
        account(
            channel.into(),
            fields
                .iter()
                .map(|(k, v)| ((*k).into(), (*v).into()))
                .collect(),
        )
        .unwrap_or_else(|e| panic!("synthetic config rejected: {e}"))
    }

    /// 为四个保留渠道生成仅含虚构凭据的有效测试账户。
    fn fixture(channel: &str) -> Account {
        match channel {
            "telegram" => config(
                channel,
                &[
                    ("bot_token", "123456:synthetic_token_123456789"),
                    ("chat_id", "-1001234567890"),
                    ("message_thread_id", "12"),
                ],
            ),
            "discord" => config(
                channel,
                &[
                    ("bot_token", "synthetic-bot-token"),
                    ("channel_id", "123456789012345678"),
                ],
            ),
            "slack" => config(
                channel,
                &[("bot_token", "xoxb-synthetic"), ("channel_id", "C12345678")],
            ),
            "email" => config(
                channel,
                &[
                    ("smtp_host", "smtp.example.test"),
                    ("username", concat!("sender", "@", "example.test")),
                    ("password", "synthetic password "),
                    ("from", concat!("sender", "@", "example.test")),
                    ("to", concat!("recipient", "@", "example.test")),
                ],
            ),
            _ => panic!("unknown synthetic fixture"),
        }
    }

    #[test]
    /// 验证四个渠道可在本地构造启用账户，QQ、微信和未知渠道由本模块拒绝。
    fn all_channels_construct_valid_accounts_without_network() {
        for name in ["telegram", "discord", "slack", "email"] {
            assert!(supported(name));
            let a = fixture(name);
            assert!(valid_account(&a));
            assert_eq!(a.channel, name);
            assert!(a.enabled);
        }
        assert!(!supported("qq"));
        assert!(!supported("wechat"));
        assert!(!supported("unknown"));
    }

    #[test]
    /// 验证表单凭据移入账户主字段、选项不重复保留，SMTP 密码空格不被裁剪。
    fn ui_fields_map_to_primary_credentials() {
        for name in ["telegram", "discord", "slack"] {
            let a = fixture(name);
            assert!(!a.app_secret.is_empty());
            assert!(!a.recipient.is_empty());
            assert!(!a.options.contains_key("bot_token"));
            assert!(!a.options.contains_key("chat_id"));
            assert!(!a.options.contains_key("channel_id"));
        }
        let a = fixture("telegram");
        assert_eq!(a.app_secret, "123456:synthetic_token_123456789");
        assert_eq!(a.recipient, "-1001234567890");
        assert_eq!(
            a.options.get("message_thread_id").map(String::as_str),
            Some("12")
        );
        let a = fixture("email");
        assert_eq!(a.app_id, concat!("sender", "@", "example.test"));
        assert_eq!(a.app_secret, "synthetic password ");
        assert_eq!(a.recipient, concat!("recipient", "@", "example.test"));
        assert_eq!(a.endpoint, "smtp.example.test");
        for key in ["smtp_host", "username", "password", "to"] {
            assert!(!a.options.contains_key(key));
        }
    }

    #[test]
    /// 验证已移除渠道在配置构造、账户校验和发送入口均被拒绝。
    fn removed_channels_are_rejected_before_delivery() {
        for name in [
            "dingtalk",
            "wecom",
            "wecom_app",
            "matrix",
            "imessage",
            "whatsapp",
        ] {
            assert!(!supported(name));
            assert!(account(name.into(), BTreeMap::new()).is_err());
            let mut a = fixture("slack");
            a.channel = name.into();
            assert!(!valid_account(&a));
            assert!(send(&a, "title", "content").is_err());
        }
    }

    #[test]
    /// 验证 HTTP 主凭据优先且不可由影子选项补齐，主字段缺失时发送前即失败。
    fn primary_http_credentials_are_authoritative_and_never_merged() {
        for name in ["telegram", "discord", "slack"] {
            let mut a = fixture(name);
            let token = a.app_secret.clone();
            let recipient = a.recipient.clone();
            a.options.insert("bot_token".into(), "shadow-token".into());
            a.options.insert(
                if name == "telegram" {
                    "chat_id"
                } else {
                    "channel_id"
                }
                .into(),
                "shadow-recipient".into(),
            );
            assert!(valid_account(&a));
            let request = delivery_request(&a, "synthetic").unwrap();
            let body = request.body.unwrap();
            match name {
                "telegram" => {
                    assert!(request.url.path().contains(&format!("bot{token}")));
                    assert_eq!(body["chat_id"], recipient);
                }
                "discord" => {
                    assert_eq!(request.authorization, Some(format!("Bot {token}")));
                    assert!(request
                        .url
                        .path()
                        .contains(&format!("/channels/{recipient}/")));
                }
                "slack" => {
                    assert_eq!(request.authorization, Some(format!("Bearer {token}")));
                    assert_eq!(body["channel"], recipient);
                }
                _ => unreachable!(),
            }
            a.app_secret.clear();
            assert!(!valid_account(&a));
            assert!(send(&a, "title", "content").is_err());
            a.app_secret = token;
            a.recipient.clear();
            assert!(!valid_account(&a));
            assert!(send(&a, "title", "content").is_err());
        }
    }

    #[test]
    /// 验证邮件主凭据和收件人不被影子选项替代，缺少任一主字段均拒绝发送。
    fn primary_smtp_credentials_are_authoritative_and_never_merged() {
        for missing in ["smtp_host", "username", "password", "to"] {
            let mut a = fixture("email");
            a.options.extend([
                ("smtp_host".into(), "shadow.example.test".into()),
                ("username".into(), "shadow-user".into()),
                ("password".into(), "shadow-secret".into()),
                ("to".into(), concat!("shadow", "@", "example.test").into()),
            ]);
            assert!(valid_account(&a));
            let message = email_message(&a, "synthetic", "body").unwrap();
            let bytes = String::from_utf8(message.formatted()).unwrap();
            assert!(bytes.contains(concat!("To: recipient", "@", "example.test\r\n")));
            assert!(!bytes.contains("shadow"));
            match missing {
                "smtp_host" => a.endpoint.clear(),
                "username" => a.app_id.clear(),
                "password" => a.app_secret.clear(),
                "to" => a.recipient.clear(),
                _ => unreachable!(),
            }
            assert!(!valid_account(&a));
            assert!(send(&a, "title", "content").is_err());
        }
    }

    #[test]
    /// 验证未知字段、缺失凭据和控制字符无法通过表单或存储账户校验。
    fn unknown_missing_and_control_character_fields_fail() {
        assert!(account(
            "slack".into(),
            BTreeMap::from([("unknown".into(), "SENSITIVE".into())])
        )
        .is_err());
        assert!(account("slack".into(), BTreeMap::new()).is_err());
        for name in ["slack", "telegram", "discord", "email"] {
            let mut a = fixture(name);
            a.app_secret = "secret\r\nAuthorization: bad".into();
            assert!(!valid_account(&a));
        }
        let mut a = fixture("slack");
        a.options.insert("unknown".into(), "token".into());
        assert!(!valid_account(&a));
    }

    #[test]
    /// 验证 Discord webhook 仅接受标准官方地址，拒绝主机伪装及各类 URL 注入。
    fn discord_webhooks_reject_injection_and_untrusted_hosts() {
        assert!(discord_webhook_url(
            "https://discord.com/api/webhooks/123456789/synthetic_token"
        ));
        for url in [
            "http://discord.com/api/webhooks/123/abc",
            "https://discord.com.evil.test/api/webhooks/123/abc",
            concat!("https://discord.com", "@evil.test/api/webhooks/123/abc"),
            concat!("https://user:password", "@discord.com/api/webhooks/123/abc"),
            "https://discord.com:8443/api/webhooks/123/abc",
            "https://discord.com/api/webhooks/123/abc?wait=true",
            "https://discord.com/api/webhooks/123/abc#secret",
            "https://discord.com/api/webhooks/123/abc%2Fdef",
            "https://discord.com/api/webhooks/not-a-number/abc",
            "https://discord.com/api/webhooks/123/",
            "https://discord.com/api/webhooks/123/abc/extra",
        ] {
            assert!(!discord_webhook_url(url), "{url}");
            assert!(account(
                "discord".into(),
                BTreeMap::from([
                    ("mode".into(), "webhook".into()),
                    ("webhook_url".into(), url.into()),
                ])
            )
            .is_err());
        }
    }

    #[test]
    /// 验证 Telegram 主凭据、可选话题和纯文本正文映射，且禁用链接预览。
    fn telegram_topic_and_plain_text_payload() {
        let r = delivery_request(&fixture("telegram"), "<tag>").unwrap();
        assert_eq!(r.method, "POST");
        assert_eq!(r.url.host_str(), Some("api.telegram.org"));
        assert!(r.url.path().ends_with("/sendMessage"));
        assert!(r.url.path().contains("bot123456:synthetic_token_123456789"));
        assert!(r.authorization.is_none());
        let b = r.body.unwrap();
        assert_eq!(b["chat_id"], "-1001234567890");
        assert_eq!(b["message_thread_id"], 12);
        assert_eq!(b["text"], "<tag>");
        assert_eq!(b["link_preview_options"]["is_disabled"], true);
        assert!(b.get("parse_mode").is_none());
        let mut a = fixture("telegram");
        a.options.clear();
        let b = delivery_request(&a, "plain text").unwrap().body.unwrap();
        assert!(b.get("message_thread_id").is_none());
    }

    #[test]
    /// 验证 Discord bot 与 webhook 的认证路径区别，二者都禁止提及及语音播报。
    fn discord_bot_and_webhook_disable_mentions() {
        for a in [
            fixture("discord"),
            config(
                "discord",
                &[
                    ("mode", "webhook"),
                    (
                        "webhook_url",
                        "https://discord.com/api/webhooks/123456789/synthetic_token",
                    ),
                ],
            ),
        ] {
            let r = delivery_request(&a, "@everyone").unwrap();
            assert_eq!(r.method, "POST");
            assert_eq!(r.url.host_str(), Some("discord.com"));
            let body = r.body.unwrap();
            assert_eq!(body["content"], "@everyone");
            assert_eq!(body["allowed_mentions"]["parse"], json!([]));
            assert_eq!(body["allowed_mentions"]["replied_user"], false);
            assert_eq!(body["tts"], false);
            if a.endpoint.is_empty() {
                assert_eq!(r.authorization.as_deref(), Some("Bot synthetic-bot-token"));
                assert_eq!(
                    r.url.path(),
                    "/api/v10/channels/123456789012345678/messages"
                );
                assert!(r.url.query().is_none());
            } else {
                assert!(r.authorization.is_none());
                assert_eq!(r.url.query(), Some("wait=true"));
            }
        }
    }

    #[test]
    /// 验证 Slack 使用 Bearer 凭据，关闭 Markdown、提及解析和链接媒体展开。
    fn slack_uses_bearer_and_literal_text() {
        let r = delivery_request(&fixture("slack"), "<@U123>").unwrap();
        assert_eq!(r.method, "POST");
        assert_eq!(r.url.as_str(), "https://slack.com/api/chat.postMessage");
        assert_eq!(r.authorization.as_deref(), Some("Bearer xoxb-synthetic"));
        let b = r.body.unwrap();
        assert_eq!(b["channel"], "C12345678");
        assert_eq!(b["text"], "<@U123>");
        assert_eq!(b["mrkdwn"], false);
        assert_eq!(b["parse"], "none");
        assert_eq!(b["link_names"], false);
        assert_eq!(b["unfurl_links"], false);
        assert_eq!(b["unfurl_media"], false);
    }

    #[test]
    /// 验证邮件主题、正文和自动提交头，拒绝主题头注入及无加密 SMTP 配置。
    fn smtp_message_is_built_with_subject_and_auto_submitted_header() {
        let message = email_message(&fixture("email"), "Reminder", "task body").unwrap();
        let bytes = String::from_utf8(message.formatted()).unwrap();
        assert!(bytes.contains("Subject: Reminder\r\n"));
        assert!(bytes.contains("Auto-Submitted: auto-generated\r\n"));
        assert!(bytes.ends_with("task body"));
        assert!(email_message(
            &fixture("email"),
            concat!("Subject\r\nBcc: evil", "@", "example.test"),
            "body"
        )
        .is_err());
        let mut a = fixture("email");
        a.options.insert("smtp_security".into(), "none".into());
        assert!(!valid_account(&a));
    }

    #[test]
    /// 验证 Telegram、Discord 和 Slack 各自有效的业务确认可判为成功。
    fn provider_business_success_is_verified_per_channel() {
        for (channel, value) in [
            ("telegram", json!({"ok":true,"result":{"message_id":123}})),
            ("discord", json!({"id":"123456789"})),
            ("slack", json!({"ok":true,"ts":"123.456"})),
        ] {
            assert!(accepted(&fixture(channel), &value).is_ok());
        }
    }

    #[test]
    /// 验证 HTTP 成功不能掩盖业务失败或缺消息标识，错误脱敏且重试分类准确。
    fn provider_http_200_business_failures_never_become_success() {
        for (channel, value, retryable) in [
            (
                "telegram",
                json!({"ok":false,"error_code":429,"description":"SENSITIVE"}),
                true,
            ),
            (
                "telegram",
                json!({"ok":false,"error_code":503,"description":"SENSITIVE"}),
                true,
            ),
            (
                "telegram",
                json!({"ok":false,"error_code":403,"description":"SENSITIVE"}),
                false,
            ),
            ("telegram", json!({"ok":true,"result":{}}), false),
            (
                "slack",
                json!({"ok":false,"error":"ratelimited","response_metadata":"SENSITIVE"}),
                true,
            ),
            (
                "slack",
                json!({"ok":false,"error":"internal_error","response_metadata":"SENSITIVE"}),
                true,
            ),
            (
                "slack",
                json!({"ok":false,"error":"invalid_auth","response_metadata":"SENSITIVE"}),
                false,
            ),
            ("slack", json!({"ok":true,"ts":""}), false),
            ("discord", json!({"message":"SENSITIVE"}), false),
            ("discord", json!({"id":"SENSITIVE"}), false),
        ] {
            let error = accepted(&fixture(channel), &value).unwrap_err();
            assert_eq!(error.retryable, retryable, "{channel}");
            assert!(!error.message.contains("SENSITIVE"));
        }
        for name in ["telegram", "discord", "slack"] {
            assert!(accepted(&fixture(name), &json!({})).is_err());
        }
    }

    #[test]
    /// 验证共用 HTTP 读取器保留状态分类与响应上限，且不回显敏感正文。
    fn response_status_and_body_limits_are_inherited_and_redacted() {
        for (status, retryable) in [(401, false), (429, true), (500, true), (302, false)] {
            let response =
                ureq::Response::new(status, "synthetic", "SENSITIVE token=https://secret.test")
                    .unwrap();
            let error = api_json(Err(ureq::Error::Status(status, response)), "Slack").unwrap_err();
            assert_eq!(error.retryable, retryable);
            assert!(!error.message.contains("SENSITIVE"));
            assert!(!error.message.contains("secret.test"));
        }
        let large = ureq::Response::new(200, "synthetic", &"x".repeat(65_537)).unwrap();
        assert!(api_json(Ok(large), "Slack").is_err());
    }

    #[test]
    /// 验证聊天渠道按 UTF-16 限长并保持原文，标题拼接后超限或全文为空均失败。
    fn retained_channels_enforce_utf16_limits_and_preserve_plain_text() {
        for (name, max) in [("telegram", 4096), ("discord", 2000), ("slack", 4000)] {
            let a = fixture(name);
            let text = "😀".repeat(max / 2);
            assert_eq!(text_for(&a, "", &text).unwrap(), text);
            assert!(text_for(&a, "x", &text).is_err());
            assert_eq!(text_for(&a, "title", "body").unwrap(), "title\nbody");
            assert_eq!(text_for(&a, "title", "").unwrap(), "title");
            assert!(text_for(&a, "", "").is_err());
        }
    }

    #[test]
    /// 验证暂停、无效凭据及非法正文在网络请求前即被拒绝。
    fn disabled_or_invalid_accounts_fail_before_network() {
        let mut a = fixture("slack");
        a.enabled = false;
        assert!(send(&a, "title", "content").is_err());
        a.enabled = true;
        a.app_secret.clear();
        assert!(send(&a, "title", "content").is_err());
        assert!(text_for(&fixture("discord"), "", &"中".repeat(2001)).is_err());
        assert!(text_for(&fixture("telegram"), "", &"a".repeat(4097)).is_err());
        assert!(text_for(&fixture("email"), "", "hello\0world").is_err());
    }

    #[test]
    /// 用本机合成 SMTP 拒绝响应验证 421/550 重试分类及回复脱敏。
    /// 服务端保持写半边打开并读取至客户端断开，避免 Windows 的 POLLHUP 掩盖状态码。
    fn smtp_rejection_is_classified_without_exposing_server_reply() {
        use std::net::TcpListener;
        for (code, retryable) in [(421, true), (550, false)] {
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            let port = listener.local_addr().unwrap().port();
            // 独立线程模拟 SMTP 服务端拒绝，写入后等待客户端结束以保留真实状态分类。
            let server = std::thread::spawn(move || {
                let (mut stream, _) = listener.accept().unwrap();
                stream
                    .set_read_timeout(Some(Duration::from_secs(2)))
                    .unwrap();
                stream
                    .write_all(format!("{code} SENSITIVE username token\r\n").as_bytes())
                    .unwrap();
                // 保持写半边打开，让客户端读完拒绝状态后自行断开；提前发送 FIN
                // 可能让 Windows 先报告 POLLHUP，从而掩盖已经写入的 SMTP 状态码。
                let _ = std::io::copy(&mut stream, &mut std::io::sink());
            });
            let transport = SmtpTransport::starttls_relay("127.0.0.1")
                .unwrap()
                .port(port)
                .timeout(Some(Duration::from_secs(2)))
                .build();
            let message = email_message(&fixture("email"), "synthetic", "body").unwrap();
            let result = transport.send(&message).unwrap_err();
            let error = smtp_error(&result);
            server.join().unwrap();
            assert_eq!(error.retryable, retryable, "SMTP {code}: {result:?}");
            assert!(!error.message.contains("SENSITIVE"));
        }
    }

    #[test]
    /// 仅通过本机合成 HTTP 服务验证真实请求执行、认证头、JSON 正文及业务确认。
    fn http_execute_uses_real_local_synthetic_server_only() {
        use std::net::TcpListener;
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        // 本机服务线程完整读取请求头和正文，再返回合成 Slack 成功响应供发送端校验。
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            stream
                .set_read_timeout(Some(Duration::from_secs(5)))
                .unwrap();
            let mut request = Vec::new();
            loop {
                let mut byte = [0u8; 1];
                stream.read_exact(&mut byte).unwrap();
                request.push(byte[0]);
                if request.ends_with(b"\r\n\r\n") {
                    break;
                }
                assert!(request.len() < 8192);
            }
            let headers = String::from_utf8(request).unwrap();
            let length: usize = headers
                .lines()
                .find_map(|line| {
                    line.split_once(':')
                        .filter(|(k, _)| k.eq_ignore_ascii_case("content-length"))
                        .map(|(_, v)| v.trim().parse().unwrap())
                })
                .unwrap();
            let mut body = vec![0u8; length];
            stream.read_exact(&mut body).unwrap();
            let response = r#"{"ok":true,"ts":"123.456"}"#;
            write!(stream,"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",response.len(),response).unwrap();
            (headers, serde_json::from_slice::<Value>(&body).unwrap())
        });
        let mut request = delivery_request(&fixture("slack"), "synthetic payload").unwrap();
        request.url = Url::parse(&format!("http://{address}/synthetic")).unwrap();
        let response = request.execute("Slack").unwrap();
        accepted(&fixture("slack"), &response).unwrap();
        let (headers, body) = server.join().unwrap();
        assert!(headers.starts_with("POST /synthetic HTTP/1.1\r\n"));
        assert!(headers.contains("Bearer xoxb-synthetic"));
        assert_eq!(body["text"], "synthetic payload");
    }
}
