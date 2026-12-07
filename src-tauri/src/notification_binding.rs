//! Official QQBot and WeChat iLink notification binding.
//! QQ decryption keys and account secrets stay native.
//! QQ and WeChat task IDs are public QR parameters, not sending credentials.
use crate::{notifications, Db};
use base64::{engine::general_purpose::STANDARD, Engine};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, VecDeque},
    io::Read,
    path::Path,
    sync::{Arc, Mutex, OnceLock},
    time::Duration,
};
use tauri::{AppHandle, Manager, State, Url};

pub(super) const RETIRED_NOTIFICATION_CHANNELS: [&str; 8] = [
    "dingtalk",
    "wecom",
    "wecom_app",
    "matrix",
    "imessage",
    "whatsapp",
    "feishu",
    "feishu_bot",
];
const QQ_CREATE: &str = "https://q.qq.com/lite/create_bind_task";
const QQ_POLL: &str = "https://q.qq.com/lite/poll_bind_result";
#[path = "notification_channels.rs"]
mod channels;
#[path = "notification_connection.rs"]
mod connection;
#[path = "notification_wechat.rs"]
mod wechat;

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
pub(super) struct Account {
    pub enabled: bool,
    pub channel: String,
    app_id: String,
    app_secret: String,
    recipient: String,
    // Preserve serialized identity for existing WeChat session fingerprints.
    #[serde(default)]
    lark: bool,
    #[serde(default)]
    endpoint: String,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    options: BTreeMap<String, String>,
}

#[derive(Serialize, Deserialize)]
struct AccountStore {
    version: u32,
    accounts: Vec<Account>,
}

#[derive(Deserialize)]
#[serde(untagged)]
enum StoredAccounts {
    Multiple(AccountStore),
    Legacy(Account),
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PublicConfig {
    enabled: bool,
    channel: Option<String>,
    configured: bool,
    pending_count: i64,
    failed_count: i64,
    last_error: Option<String>,
    connection: connection::ConnectionStatus,
    channels: Vec<PublicChannelConfig>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PublicChannelConfig {
    enabled: bool,
    channel: String,
    configured: bool,
    pending_count: i64,
    failed_count: i64,
    last_error: Option<String>,
    connection: connection::ConnectionStatus,
}

#[derive(Serialize)]
pub struct TestResult {
    channel: String,
    success: bool,
    error: Option<String>,
}

#[derive(Clone)]
struct Session {
    id: String,
    channel: String,
    device_code: String,
    aes_key: Vec<u8>,
    expires_at: i64,
    interval_ms: u64,
    next_poll_at: i64,
    polling: bool,
    api_base: String,
    verify_code: String,
    needs_verify: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct QrSession {
    id: String,
    channel: String,
    verification_url: String,
    expires_at: i64,
    interval_ms: u64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PollStatus {
    status: String,
    interval_ms: u64,
}

#[derive(Debug)]
pub(super) struct DeliveryError {
    pub message: String,
    pub retryable: bool,
}

#[derive(Default)]
struct Sessions {
    active: Option<Session>,
    retired: VecDeque<String>,
}

impl Sessions {
    /// 取消匹配的活动会话，并保留最多 128 个退役 ID，阻止迟到请求复活。
    fn cancel(&mut self, id: &str) {
        if self.active.as_ref().is_some_and(|s| s.id == id) {
            self.active = None;
        }
        if !self.retired.iter().any(|old| old == id) {
            self.retired.push_back(id.to_owned());
        }
        while self.retired.len() > 128 {
            self.retired.pop_front();
        }
    }

    /// 预留扫码意图并退役旧会话；已取消或重复的 ID 返回错误。
    fn reserve(&mut self, id: String, channel: String) -> Result<(), String> {
        if self.retired.contains(&id) || self.active.as_ref().is_some_and(|s| s.id == id) {
            return Err("扫码已取消".into());
        }
        if let Some(previous) = self.active.take() {
            self.cancel(&previous.id);
        }
        self.active = Some(Session {
            id,
            channel,
            device_code: String::new(),
            aes_key: vec![],
            expires_at: 0,
            interval_ms: 5000,
            next_poll_at: i64::MAX,
            polling: false,
            api_base: String::new(),
            verify_code: String::new(),
            needs_verify: false,
        });
        Ok(())
    }
}

/// 返回全局扫码会话锁，同时作为账户变更与目标快照的同步门。
fn sessions() -> &'static Mutex<Sessions> {
    static SESSION: OnceLock<Mutex<Sessions>> = OnceLock::new();
    SESSION.get_or_init(|| Mutex::new(Sessions::default()))
}

// Snapshot destinations under the same gate as account changes and queue capture.
/// 持会话锁读取启用账户并调用回调；无账户返回 None，回调不得重入会话锁。
pub(super) fn with_active_configs<T>(
    app: &AppHandle,
    read: impl FnOnce(Vec<Account>) -> T,
) -> Option<T> {
    let _guard = sessions().lock().unwrap_or_else(|e| e.into_inner());
    let accounts = active_configs(app);
    (!accounts.is_empty()).then(|| read(accounts))
}

/// 获取渠道独立的互斥门，使发送与该渠道配置变更串行。
fn channel_gate(channel: &str) -> Arc<Mutex<()>> {
    static GATES: OnceLock<Mutex<BTreeMap<String, Arc<Mutex<()>>>>> = OnceLock::new();
    GATES
        .get_or_init(|| Mutex::new(BTreeMap::new()))
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .entry(channel.to_owned())
        .or_insert_with(|| Arc::new(Mutex::new(())))
        .clone()
}

// Account mutations hold sessions first, then this channel, then Db. Waiting for
// an in-flight send must never retain Db. The callback must not acquire either
// outer lock; send_message only takes the channel gate and never takes Db.
/// 依次持渠道锁、数据库锁执行变更；回调不得再取外层会话锁或渠道锁。
/// 调用者若需会话锁须先持有它，避免等待在途发送时占住数据库。
fn with_channel_db<T, R>(channel: &str, db: &Mutex<T>, change: impl FnOnce(&mut T) -> R) -> R {
    let gate = channel_gate(channel);
    let _channel = gate.lock().unwrap_or_else(|e| e.into_inner());
    let mut conn = db.lock().unwrap_or_else(|e| e.into_inner());
    change(&mut conn)
}

/// 定位应用数据目录中的通知密文文件，目录解析失败返回中文错误。
fn config_path(app: &AppHandle) -> Result<std::path::PathBuf, String> {
    Ok(app
        .path()
        .app_data_dir()
        .map_err(|_| "无法读取通知凭据目录")?
        .join("notification-binding.dat"))
}

// Db-only leaf: called by public_config while Db may already be held. Never
// acquire the binding/channel gates here or turn legacy cleanup into a save.
/// 移除旧 pushplus 凭据后取消未完成的无渠道队列；文件不存在则跳过。
/// 此数据库叶子操作不得获取会话锁、渠道锁或触发配置保存。
fn retire_legacy(app: &AppHandle, conn: &rusqlite::Connection) -> Result<(), String> {
    let old = app
        .path()
        .app_data_dir()
        .map_err(|_| "无法读取通知凭据目录")?
        .join("pushplus.dat");
    match std::fs::remove_file(old) {
        Ok(()) => {
            conn.execute(
                "UPDATE reminder_deliveries SET status='cancelled' WHERE channel='' AND status IN ('pending','failed')",
                [],
            )
            .map_err(|_| "无法清除旧通知队列")?;
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(_) => return Err("无法移除旧通知凭据".into()),
    }
    Ok(())
}

/// 读取并筛选启用账户；凭据读取或解码失败时返回空列表。
pub(super) fn active_configs(app: &AppHandle) -> Vec<Account> {
    read_accounts(app)
        .unwrap_or_default()
        .into_iter()
        .filter(|a| a.enabled)
        .collect()
}

/// 兼容单账户与版本 2 存储，校验数量、渠道唯一性及有效性并过滤已移除渠道。
fn decode_accounts(plain: &[u8]) -> Result<Vec<Account>, String> {
    let stored: StoredAccounts =
        serde_json::from_slice(plain).map_err(|_| "通知凭据无效，请重新配置")?;
    let accounts = match stored {
        StoredAccounts::Legacy(account) => vec![account],
        StoredAccounts::Multiple(store) if store.version == 2 => store.accounts,
        _ => return Err("通知凭据版本不受支持".into()),
    };
    let mut names = std::collections::BTreeSet::new();
    if accounts.len() > 16
        || accounts
            .iter()
            .any(|a| !retired_notification_channel(&a.channel) && !valid_account(a))
        || accounts.iter().any(|a| !names.insert(a.channel.clone()))
    {
        return Err("通知凭据无效，请重新配置".into());
    }
    Ok(accounts
        .into_iter()
        .filter(|a| !retired_notification_channel(&a.channel))
        .collect())
}

/// 判断渠道是否属于已退役、禁止继续配置和发送的集合。
fn retired_notification_channel(channel: &str) -> bool {
    RETIRED_NOTIFICATION_CHANNELS.contains(&channel)
}

/// 读取 DPAPI 密文并解密账户；文件缺失视为空配置，其余失败向上传递。
fn read_accounts(app: &AppHandle) -> Result<Vec<Account>, String> {
    let bytes = match std::fs::read(config_path(app)?) {
        Ok(bytes) => bytes,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(vec![]),
        Err(_) => return Err("无法读取通知凭据".into()),
    };
    decode_accounts(&notifications::unprotect(&bytes)?)
}

/// 将旧队列分配给当前启用渠道，转换数据库错误为迁移提示。
fn assign_legacy_queue(conn: &rusqlite::Connection, accounts: &[Account]) -> Result<(), String> {
    let channels = accounts
        .iter()
        .filter(|a| a.enabled)
        .map(|a| a.channel.clone())
        .collect::<Vec<_>>();
    notifications::assign_legacy_deliveries(conn, &channels)
        .map_err(|_| "无法迁移旧通知队列".into())
}

/// 取消指定渠道未完成的提醒，并将数据库失败转换为队列整理提示。
fn cancel_channel_queue(conn: &rusqlite::Connection, channel: &str) -> Result<(), String> {
    notifications::cancel_channel_deliveries(conn, channel)
        .map_err(|_| "无法整理渠道通知队列".into())
}

/// 校验最多 16 个账户后，以版本 2 格式加密写入配置文件。
fn write_accounts(path: &Path, accounts: &[Account]) -> Result<(), String> {
    if accounts.len() > 16 || accounts.iter().any(|a| !valid_account(a)) {
        return Err("通知配置无效".into());
    }
    write_private(
        path,
        &AccountStore {
            version: 2,
            accounts: accounts.to_vec(),
        },
    )
}

// Caller holds the binding gate. Acquire this channel before Db so replacement
// waits for old sends without blocking unrelated database work.
/// 调用者持会话锁；按渠道锁→数据库锁保存账户并刷新连接配置。
/// 先按旧账户迁移历史队列，身份变化时取消旧投递并清除微信上下文。
fn save_account(app: &AppHandle, db: &Db, account: Account) -> Result<(), String> {
    let channel = account.channel.clone();
    // 回调同时持有渠道锁与数据库锁，先处理旧目标的队列，再替换凭据。
    with_channel_db(&channel, &db.0, |conn| {
        let mut accounts = read_accounts(app)?;
        // Bind legacy rows to the OLD enabled destinations before adding/replacing any
        // channel, even if the background worker has not run since the upgrade.
        assign_legacy_queue(conn, &accounts)?;
        if let Some(index) = accounts.iter().position(|a| a.channel == account.channel) {
            if accounts[index] != account {
                cancel_channel_queue(conn, &account.channel)?;
                if account.channel == "wechat" {
                    wechat::clear(app)?;
                }
            }
            accounts[index] = account.clone();
        } else {
            accounts.push(account.clone());
        }
        write_accounts(&config_path(app)?, &accounts)?;
        connection::configure(Some(account), true);
        Ok(())
    })
}

/// 按渠道检查账户字段；QQ 必须具备长度受限且无控制字符的应用凭据及收件人。
fn valid_account(a: &Account) -> bool {
    if channels::supported(&a.channel) {
        return channels::valid_account(a);
    }
    if a.channel == "wechat" {
        return wechat::valid_account(a);
    }
    a.channel == "qq"
        && !a.app_id.is_empty()
        && !a.app_secret.is_empty()
        && !a.recipient.is_empty()
        && a.app_id.len() <= 256
        && a.app_secret.len() <= 4096
        && a.recipient.len() <= 256
        && [&a.app_id, &a.app_secret, &a.recipient]
            .iter()
            .all(|s| !s.chars().any(char::is_control))
}

#[cfg(test)]
/// 测试用单账户写入入口：拒绝不完整授权，再交给密文原子替换流程。
fn write_config(path: &Path, account: &Account) -> Result<(), String> {
    if !valid_account(account) {
        return Err("授权结果不完整，请重新扫码".into());
    }
    write_private(path, account)
}

/// 序列化并以当前 Windows 用户加密，落盘同步后原子替换目标；失败清理密文临时文件。
fn write_private(path: &Path, value: &impl Serialize) -> Result<(), String> {
    let bytes = serde_json::to_vec(value).map_err(|_| "无法编码通知凭据")?;
    let encrypted = notifications::protect(&bytes)?;
    let parent = path.parent().ok_or("通知凭据路径无效")?;
    std::fs::create_dir_all(parent).map_err(|_| "无法创建通知凭据目录")?;
    let temp = path.with_extension(format!("{}.tmp", uuid::Uuid::new_v4()));
    // 将写入、同步和原子替换的错误收拢，确保任一步失败都能清理临时密文。
    let result = (|| {
        use std::io::Write;
        let mut file = std::fs::OpenOptions::new()
            .create_new(true)
            .write(true)
            .open(&temp)
            .map_err(|_| "无法保存通知凭据")?;
        file.write_all(&encrypted)
            .and_then(|_| file.sync_all())
            .map_err(|_| "无法保存通知凭据")?;
        drop(file);
        use std::os::windows::ffi::OsStrExt;
        use windows_sys::Win32::Storage::FileSystem::{
            MoveFileExW, MOVEFILE_REPLACE_EXISTING, MOVEFILE_WRITE_THROUGH,
        };
        let from: Vec<u16> = temp.as_os_str().encode_wide().chain(Some(0)).collect();
        let to: Vec<u16> = path.as_os_str().encode_wide().chain(Some(0)).collect();
        if unsafe {
            MoveFileExW(
                from.as_ptr(),
                to.as_ptr(),
                MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH,
            )
        } == 0
        {
            return Err("无法保存通知凭据".to_owned());
        }
        Ok(())
    })();
    if result.is_err() {
        let _ = std::fs::remove_file(&temp);
    }
    result
}

// Db-only leaf, including legacy retirement and connection snapshots. Account
// mutations may call this under their channel gate; it must never reacquire it.
/// 在调用者持有的数据库连接上整理队列，汇总各渠道计数与连接状态，不返回凭据。
/// 此叶子操作不会重取会话锁或渠道锁，避免配置变更中的锁重入。
fn public_config(app: &AppHandle, conn: &rusqlite::Connection) -> Result<PublicConfig, String> {
    retire_legacy(app, conn)?;
    notifications::maintain_queue(conn).map_err(|_| "无法整理通知队列")?;
    let accounts = read_accounts(app)?;
    assign_legacy_queue(conn, &accounts)?;
    // 对同一公开快照复用计数查询，None 汇总所有渠道，Some 只统计指定渠道。
    let count = |status: &str, channel: Option<&str>| {
        conn.query_row(
            "SELECT COUNT(*) FROM reminder_deliveries WHERE status=?1 AND (?2 IS NULL OR channel=?2)",
            rusqlite::params![status, channel], |r| r.get::<_, i64>(0),
        ).map_err(|_| "无法读取通知队列".to_owned())
    };
    // 仅展示未完成投递的最新错误；查询无结果或失败时不阻断配置展示。
    let last_error = |channel: Option<&str>| {
        conn.query_row(
        "SELECT last_error FROM reminder_deliveries WHERE status IN ('pending','failed') AND last_error IS NOT NULL AND (?1 IS NULL OR channel=?1) ORDER BY id DESC LIMIT 1",
        [channel], |r| r.get::<_, String>(0)).ok()
    };
    let mut public_channels = Vec::with_capacity(accounts.len());
    for account in &accounts {
        public_channels.push(PublicChannelConfig {
            enabled: account.enabled,
            channel: account.channel.clone(),
            configured: true,
            pending_count: count("pending", Some(&account.channel))?,
            failed_count: count("failed", Some(&account.channel))?,
            last_error: last_error(Some(&account.channel)),
            connection: connection::snapshot_for(&account.channel),
        });
    }
    let selected = accounts.iter().find(|a| a.enabled).or(accounts.first());
    Ok(PublicConfig {
        enabled: accounts.iter().any(|a| a.enabled),
        channel: selected.map(|a| a.channel.clone()),
        configured: !accounts.is_empty(),
        pending_count: count("pending", None)?,
        failed_count: count("failed", None)?,
        last_error: last_error(None),
        connection: selected
            .map(|a| connection::snapshot_for(&a.channel))
            .unwrap_or_default(),
        channels: public_channels,
    })
}

#[tauri::command]
/// 持数据库锁读取整理后的通知公开配置，将存储错误返回前端。
pub fn notifications_get(app: AppHandle, db: State<'_, Db>) -> Result<PublicConfig, String> {
    public_config(&app, &db.0.lock().unwrap_or_else(|e| e.into_inner()))
}

#[tauri::command]
/// 本地校验表单后持会话锁保存渠道账户，再返回更新后的公开配置。
pub fn notifications_channel_save(
    app: AppHandle,
    db: State<'_, Db>,
    channel: String,
    values: BTreeMap<String, String>,
) -> Result<PublicConfig, String> {
    if retired_notification_channel(&channel) {
        return Err("此通知渠道已移除".into());
    }
    let account = channels::account(channel, values)?;
    let _guard = sessions().lock().unwrap_or_else(|e| e.into_inner());
    save_account(&app, &db, account)?;
    public_config(&app, &db.0.lock().unwrap_or_else(|e| e.into_inner()))
}

#[tauri::command]
/// 按会话锁→渠道锁→数据库锁切换渠道开关，暂停时取消其队列并刷新连接。
pub fn notifications_set_enabled(
    app: AppHandle,
    db: State<'_, Db>,
    enabled: bool,
    channel: Option<String>,
) -> Result<PublicConfig, String> {
    let _guard = sessions().lock().unwrap_or_else(|e| e.into_inner());
    let mut accounts = read_accounts(&app)?;
    let channel = channel
        .or_else(|| accounts.first().map(|a| a.channel.clone()))
        .ok_or("请先绑定通知渠道")?;
    // 在渠道发送完成后持数据库锁同步开关、队列和连接配置。
    with_channel_db(&channel, &db.0, |conn| {
        assign_legacy_queue(conn, &accounts)?;
        let account = accounts
            .iter_mut()
            .find(|a| a.channel == channel)
            .ok_or("此通知渠道尚未配置")?;
        account.enabled = enabled;
        let updated = account.clone();
        if !enabled {
            cancel_channel_queue(conn, &channel)?;
        }
        write_accounts(&config_path(&app)?, &accounts)?;
        connection::configure_for(&channel, enabled.then_some(updated), false);
        public_config(&app, conn)
    })
}

#[tauri::command]
/// 按会话锁→渠道锁→数据库锁解绑指定或首个渠道，清理扫码、微信上下文及未完成队列。
pub fn notifications_clear(
    app: AppHandle,
    db: State<'_, Db>,
    channel: Option<String>,
) -> Result<PublicConfig, String> {
    let mut guard = sessions().lock().unwrap_or_else(|e| e.into_inner());
    let mut accounts = read_accounts(&app)?;
    let channel = channel
        .or_else(|| accounts.first().map(|a| a.channel.clone()))
        .ok_or("请先绑定通知渠道")?;
    // 会话锁已在外层持有；回调等待本渠道在途发送结束后再清理绑定及队列。
    with_channel_db(&channel, &db.0, |conn| {
        if let Some(session) = guard
            .active
            .as_ref()
            .filter(|s| s.channel == channel)
            .cloned()
        {
            guard.cancel(&session.id);
        }
        if channel == "wechat" {
            wechat::clear(&app)?;
        }
        assign_legacy_queue(conn, &accounts)?;
        accounts.retain(|a| a.channel != channel);
        cancel_channel_queue(conn, &channel)?;
        write_accounts(&config_path(&app)?, &accounts)?;
        connection::configure_for(&channel, None, false);
        public_config(&app, conn)
    })
}

/// 构建禁用环境代理与重定向、连接及读写均有超时的官方接口客户端。
fn agent() -> ureq::Agent {
    ureq::AgentBuilder::new()
        .try_proxy_from_env(false)
        .redirects(0)
        .timeout_connect(Duration::from_secs(5))
        .timeout_read(Duration::from_secs(10))
        .timeout_write(Duration::from_secs(10))
        .user_agent("Zhexii/0.1.1")
        .build()
}

/// 读取授权 JSON（含 HTTP 错误正文），限制为 64 KiB，隐藏网络及解析底层细节。
fn read_json(response: Result<ureq::Response, ureq::Error>) -> Result<Value, String> {
    let response = match response {
        Ok(r) => r,
        Err(ureq::Error::Status(_, r)) => r,
        Err(_) => return Err("无法连接官方授权服务，请检查网络后重试".into()),
    };
    let status = response.status();
    let mut bytes = Vec::new();
    response
        .into_reader()
        .take(65537)
        .read_to_end(&mut bytes)
        .map_err(|_| "无法读取授权响应")?;
    if bytes.len() > 65536 {
        return Err("授权响应过大，已停止处理".into());
    }
    let value: Value = match serde_json::from_slice(&bytes) {
        Ok(value) => value,
        Err(_) => return Err(format!("授权服务返回 HTTP {status}，请稍后重试")),
    };
    Ok(value)
}

/// 提取非空、最多 4096 字节且无控制字符的授权字符串字段，缺失或非法则报错。
fn field(v: &Value, key: &str) -> Result<String, String> {
    let s = v[key]
        .as_str()
        .filter(|s| !s.is_empty() && s.len() <= 4096 && !s.chars().any(char::is_control));
    s.map(str::to_owned)
        .ok_or_else(|| "授权响应缺少必要字段，请重新扫码".into())
}

/// 仅接受对应 QQ 或微信官方 HTTPS 二维码地址，拒绝用户信息和自定义端口。
fn validate_qr(channel: &str, value: &str) -> Result<Url, String> {
    let url = Url::parse(value).map_err(|_| "授权二维码地址无效")?;
    let official = match channel {
        "qq" => url.host_str() == Some("q.qq.com"),
        "wechat" => {
            url.host_str() == Some("liteapp.weixin.qq.com") && url.path().starts_with("/q/")
        }
        _ => false,
    };
    if !official
        || url.scheme() != "https"
        || !url.username().is_empty()
        || url.password().is_some()
        || url.port().is_some()
    {
        return Err("授权二维码地址不是受支持的官方地址".into());
    }
    Ok(url)
}

/// 请求创建 QQ 或微信扫码任务，分开返回原生私密会话与可公开的二维码参数。
fn session_begin(id: String, channel: String) -> Result<(Session, QrSession), String> {
    if channel == "wechat" {
        return wechat::begin(id);
    }
    let now = chrono::Utc::now().timestamp_millis();
    let (device_code, aes_key, mut qr, ttl, interval) = match channel.as_str() {
        "qq" => {
            let key = random_key()?;
            let v = read_json(
                agent()
                    .post(QQ_CREATE)
                    .set("Accept", "application/json")
                    .set("Content-Type", "application/json")
                    .send_string(&json!({"key": STANDARD.encode(&key)}).to_string()),
            )?;
            if v["retcode"].as_i64() != Some(0) {
                return Err("QQ 暂时无法创建扫码任务，请稍后重试".into());
            }
            let code = field(&v["data"], "task_id")?;
            let mut qr = Url::parse("https://q.qq.com/qqbot/openclaw/connect.html").unwrap();
            qr.query_pairs_mut()
                .append_pair("task_id", &code)
                .append_pair("_wv", "2")
                .append_pair("source", "zhexii");
            (code, key, qr, 300, 2000)
        }
        _ => return Err("此渠道尚未提供可用的扫码接入".into()),
    };
    qr.set_fragment(None);
    let expires_at = now + ttl * 1000;
    let public = QrSession {
        id: id.clone(),
        channel: channel.clone(),
        verification_url: qr.into(),
        expires_at,
        interval_ms: interval,
    };
    Ok((
        Session {
            id,
            channel,
            device_code,
            aes_key,
            expires_at,
            interval_ms: interval,
            next_poll_at: now + interval as i64,
            polling: false,
            api_base: String::new(),
            verify_code: String::new(),
            needs_verify: false,
        },
        public,
    ))
}

#[tauri::command(async)]
/// 先预留合法扫码 ID，再在会话锁外请求二维码；回锁复核 ID，丢弃取消或被替换的结果。
pub fn notifications_binding_start(id: String, channel: String) -> Result<QrSession, String> {
    if uuid::Uuid::parse_str(&id).is_err() {
        return Err("扫码会话无效".into());
    }
    if !matches!(channel.as_str(), "qq" | "wechat") {
        return Err("此渠道尚未提供可用的扫码接入".into());
    }
    // Register intent before network I/O, so cancel/replacement can invalidate it.
    sessions()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .reserve(id.clone(), channel.clone())?;
    let created = session_begin(id.clone(), channel);
    let mut guard = sessions().lock().unwrap_or_else(|e| e.into_inner());
    if guard.active.as_ref().map(|s| &s.id) != Some(&id) {
        return Err("扫码已取消".into());
    }
    match created {
        Ok((session, public)) => {
            guard.active = Some(session);
            Ok(public)
        }
        Err(error) => {
            guard.cancel(&id);
            Err(error)
        }
    }
}

#[tauri::command]
/// 持会话锁退役扫码 ID，允许取消先于网络创建完成到达。
pub fn notifications_binding_cancel(id: String) {
    let mut guard = sessions().lock().unwrap_or_else(|e| e.into_inner());
    guard.cancel(&id);
}

#[tauri::command]
/// 为未过期、等待校验且未轮询的微信会话接收 4–16 位数字，并允许立即再轮询。
pub fn notifications_binding_verify(id: String, code: String) -> Result<(), String> {
    let mut guard = sessions().lock().unwrap_or_else(|e| e.into_inner());
    let session = guard
        .active
        .as_mut()
        .filter(|s| {
            s.id == id
                && s.channel == "wechat"
                && s.needs_verify
                && !s.polling
                && chrono::Utc::now().timestamp_millis() < s.expires_at
        })
        .ok_or("扫码会话无效")?;
    if !(4..=16).contains(&code.len()) || !code.bytes().all(|b| b.is_ascii_digit()) {
        return Err("请输入手机微信显示的 4–16 位数字".into());
    }
    session.verify_code = code;
    session.needs_verify = false;
    session.next_poll_at = 0;
    Ok(())
}

enum ProviderPoll {
    Pending,
    Expired,
    SwitchWechat(String),
    VerifyCode,
    Bound(Account),
}

/// 解析渠道授权状态；QQ 绑定成功时认证解密应用密钥，缺字段或未知状态即报错。
fn parse_poll(session: &Session, v: &Value) -> Result<ProviderPoll, String> {
    if session.channel == "wechat" {
        return wechat::parse_poll(v);
    }
    if v["retcode"].as_i64() != Some(0) {
        return Err("QQ 授权查询失败，请稍后重试".into());
    }
    let d = &v["data"];
    match d["status"].as_i64() {
        Some(0 | 1) => Ok(ProviderPoll::Pending),
        Some(3) => Ok(ProviderPoll::Expired),
        Some(2) => {
            let app_id = if let Some(n) = d["bot_appid"].as_u64() {
                n.to_string()
            } else {
                field(d, "bot_appid")?
            };
            let encrypted = STANDARD
                .decode(field(d, "bot_encrypt_secret")?)
                .map_err(|_| "QQ 授权密文无效")?;
            let secret = decrypt_qq(&session.aes_key, &encrypted)?;
            Ok(ProviderPoll::Bound(Account {
                enabled: true,
                channel: "qq".into(),
                app_id,
                app_secret: secret,
                recipient: field(d, "user_openid")?,
                lark: false,
                endpoint: String::new(),
                options: BTreeMap::new(),
            }))
        }
        _ => Err("QQ 授权状态无效，请重新扫码".into()),
    }
}

#[tauri::command(async)]
/// 持会话锁预留单次轮询，在锁外请求平台，回锁复核 ID 与过期时间再推进状态。
/// 绑定完成按旧身份清理队列后保存账户；失败退役会话，验证码仅使用一轮。
pub fn notifications_binding_poll(
    app: AppHandle,
    db: State<'_, Db>,
    id: String,
) -> Result<PollStatus, String> {
    let mut session = {
        let mut guard = sessions().lock().unwrap_or_else(|e| e.into_inner());
        let Some(s) = guard.active.as_mut().filter(|s| s.id == id) else {
            return Ok(PollStatus {
                status: "cancelled".into(),
                interval_ms: 5000,
            });
        };
        let now = chrono::Utc::now().timestamp_millis();
        if now >= s.expires_at {
            guard.cancel(&id);
            return Ok(PollStatus {
                status: "expired".into(),
                interval_ms: 5000,
            });
        }
        if s.polling || now < s.next_poll_at {
            return Ok(PollStatus {
                status: "waiting".into(),
                interval_ms: s.interval_ms,
            });
        }
        s.polling = true; // Reserve until the response completes, including slow requests.
        s.clone()
    };
    let response = if session.channel == "wechat" {
        wechat::poll(&session)
    } else {
        read_json(
            agent()
                .post(QQ_POLL)
                .set("Accept", "application/json")
                .set("Content-Type", "application/json")
                .send_string(&json!({"task_id": session.device_code}).to_string()),
        )
    };
    let mut guard = sessions().lock().unwrap_or_else(|e| e.into_inner());
    if !guard.active.as_ref().is_some_and(|s| s.id == id) {
        return Ok(PollStatus {
            status: "cancelled".into(),
            interval_ms: 5000,
        });
    }
    if chrono::Utc::now().timestamp_millis() >= session.expires_at {
        guard.cancel(&id);
        return Ok(PollStatus {
            status: "expired".into(),
            interval_ms: 5000,
        });
    }
    let result = response.and_then(|v| parse_poll(&session, &v));
    let status = match result {
        Ok(ProviderPoll::Pending) => "waiting",
        Ok(ProviderPoll::SwitchWechat(base)) => {
            session.api_base = base;
            "waiting"
        }
        Ok(ProviderPoll::VerifyCode) => {
            session.needs_verify = true;
            session.verify_code.clear();
            "verify_code"
        }
        Ok(ProviderPoll::Expired) => {
            guard.cancel(&id);
            return Ok(PollStatus {
                status: "expired".into(),
                interval_ms: session.interval_ms,
            });
        }
        Ok(ProviderPoll::Bound(account)) => {
            // Never route reminders queued for another account to a new recipient.
            let saved = save_account(&app, &db, account);
            guard.cancel(&id);
            saved?;
            return Ok(PollStatus {
                status: "bound".into(),
                interval_ms: session.interval_ms,
            });
        }
        Err(error) => {
            guard.cancel(&id);
            return Err(error);
        }
    };
    session.next_poll_at = chrono::Utc::now().timestamp_millis() + session.interval_ms as i64;
    session.polling = false;
    session.verify_code.clear();
    let interval_ms = session.interval_ms;
    guard.active = Some(session);
    Ok(PollStatus {
        status: status.into(),
        interval_ms,
    })
}

#[tauri::command(async)]
/// 并行测试启用的指定或全部渠道，逐渠道收集发送错误及线程异常。
pub fn notifications_test(
    app: AppHandle,
    channel: Option<String>,
) -> Result<Vec<TestResult>, String> {
    let accounts: Vec<Account> = read_accounts(&app)?
        .into_iter()
        .filter(|a| a.enabled && channel.as_ref().is_none_or(|c| c == &a.channel))
        .collect();
    if accounts.is_empty() {
        return Err("请先启用要测试的通知渠道".into());
    }
    // A provider failure or slow request must not prevent the others being tested.
    Ok(std::thread::scope(|scope| {
        let jobs: Vec<_> = accounts
            .into_iter()
            .map(|account| {
                let app = app.clone();
                let channel = account.channel.clone();
                // 每个渠道独立发送，慢请求不会阻塞其他渠道测试；线程在作用域退出前汇合。
                let job = scope.spawn(move || {
                    send_message(
                        &app,
                        &account,
                        "褶隙通知测试",
                        "这是一条测试提醒，请确认是否收到。",
                    )
                });
                (channel, job)
            })
            .collect();
        // 逐个汇合已并行启动的线程，将发送失败和线程异常分别转换为公开测试结果。
        jobs.into_iter()
            .map(|(channel, job)| {
                let error = match job.join() {
                    Ok(Ok(())) => None,
                    Ok(Err(e)) => Some(e.message),
                    Err(_) => Some("渠道测试异常，请稍后重试".into()),
                };
                TestResult {
                    channel,
                    success: error.is_none(),
                    error,
                }
            })
            .collect()
    }))
}

/// 读取启用账户并初始化各渠道的原生连接工作线程。
pub fn spawn_connection_worker(app: AppHandle) {
    connection::start(active_configs(&app), app);
}

#[tauri::command]
/// 持会话锁强制刷新指定或全部渠道连接代次，并返回当前公开配置。
pub fn notifications_check(
    app: AppHandle,
    db: State<'_, Db>,
    channel: Option<String>,
) -> Result<PublicConfig, String> {
    let _guard = sessions().lock().unwrap_or_else(|e| e.into_inner());
    for account in read_accounts(&app)?
        .into_iter()
        .filter(|a| channel.as_ref().is_none_or(|c| c == &a.channel))
    {
        connection::configure_for(
            &account.channel.clone(),
            account.enabled.then_some(account),
            true,
        );
    }
    public_config(&app, &db.0.lock().unwrap_or_else(|e| e.into_inner()))
}

/// 持渠道锁复核完整启用账户后发送，防止旧快照把提醒投向替换后的收件人。
/// 网络期间不持数据库锁；QQ 需已上线，返回脱敏错误及是否可重试。
pub(super) fn send_message(
    app: &AppHandle,
    a: &Account,
    title: &str,
    content: &str,
) -> Result<(), DeliveryError> {
    let gate = channel_gate(&a.channel);
    let _channel = gate.lock().unwrap_or_else(|e| e.into_inner());
    if !read_accounts(app)
        .map_err(|message| DeliveryError {
            message,
            retryable: false,
        })?
        .iter()
        .any(|current| current.enabled && current == a)
    {
        return Err(DeliveryError {
            message: "通知渠道已暂停或配置已更改".into(),
            retryable: false,
        });
    }
    if channels::supported(&a.channel) {
        return channels::send(a, title, content);
    }
    let fail = |message: String, retryable| DeliveryError { message, retryable };
    let text = format!("{title}\n{content}");
    if a.channel == "wechat" {
        return wechat::send(app, a, &text);
    }
    if !connection::ready_for(a) {
        return Err(fail("QQ 尚未上线，请在通知设置中检查连接状态".into(), true));
    }
    let (bearer, _) = qq_token(a)?;
    let url = qq_message_url(&a.recipient);
    let result = api_json(
        agent()
            .post(url.as_str())
            .set("Content-Type", "application/json")
            .set("Authorization", &format!("QQBot {bearer}"))
            .send_string(&json!({"content": text, "msg_type": 0}).to_string()),
        "QQ",
    )?;
    if result.get("code").is_some() && result["code"].as_i64() != Some(0)
        || result["id"].as_str().is_none()
    {
        return Err(fail(
            format!(
                "QQ 拒绝发送（代码 {}），请检查机器人权限和主动消息额度",
                result["code"].as_i64().unwrap_or(-1)
            ),
            false,
        ));
    }
    Ok(())
}

/// 将 QQ 收件人编码为单个路径段，构造个人消息地址，避免路径或查询注入。
fn qq_message_url(recipient: &str) -> Url {
    let mut url = Url::parse("https://api.sgroup.qq.com/v2/users/").unwrap();
    url.path_segments_mut()
        .unwrap()
        .pop_if_empty()
        .push(recipient)
        .push("messages");
    url
}

/// 获取并校验 QQ 访问令牌，返回预留刷新余量后的有效时长；失败保留重试分类。
fn qq_token(a: &Account) -> Result<(String, Duration), DeliveryError> {
    let token = api_json(
        agent()
            .post("https://bots.qq.com/app/getAppAccessToken")
            .set("Content-Type", "application/json")
            .send_string(&json!({"appId": a.app_id, "clientSecret": a.app_secret}).to_string()),
        "QQ",
    )?;
    let value = access_token(&token, "access_token", "QQ")?;
    let seconds = token["expires_in"]
        .as_u64()
        .or_else(|| token["expires_in"].as_str().and_then(|s| s.parse().ok()))
        .unwrap_or(300)
        .clamp(60, 86400);
    Ok((
        value,
        Duration::from_secs(seconds.saturating_sub(60).max(30)),
    ))
}

/// 从响应提取长度受限且无控制字符的令牌；非法时返回不含原值的永久错误。
fn access_token(value: &Value, key: &str, name: &str) -> Result<String, DeliveryError> {
    value[key]
        .as_str()
        .filter(|s| !s.is_empty() && s.len() <= 16384 && !s.chars().any(char::is_control))
        .map(str::to_owned)
        .ok_or_else(|| DeliveryError {
            message: format!("{name} 未返回有效访问凭据，请检查应用状态"),
            retryable: false,
        })
}

// Never echo raw platform messages: providers may include request data in them.
/// 仅展示平台名、状态码和安全请求编号，避免原始错误泄露凭据；429 或 5xx 可重试。
fn provider_error(
    name: &str,
    code: Option<i64>,
    status: u16,
    log_id: Option<&str>,
) -> DeliveryError {
    let retryable = status == 429 || status >= 500;
    let mut message = if let Some(code) = code {
        format!("{name} 接口拒绝请求（代码 {code}，HTTP {status}），请检查应用状态、权限或稍后重试")
    } else {
        format!("{name} HTTP {status}")
    };
    if let Some(id) = log_id.filter(|id| {
        !id.is_empty()
            && id.len() <= 128
            && id
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    }) {
        message.push_str(&format!("；请求编号：{id}"));
    }
    DeliveryError { message, retryable }
}

/// 限量读取 64 KiB JSON 并校验 HTTP 与业务码；网络错误可重试，平台错误统一脱敏。
fn api_json(
    response: Result<ureq::Response, ureq::Error>,
    name: &str,
) -> Result<Value, DeliveryError> {
    let response = match response {
        Ok(r) => r,
        Err(ureq::Error::Status(_, response)) => response,
        Err(_) => {
            return Err(DeliveryError {
                message: format!("{name} 网络连接失败"),
                retryable: true,
            })
        }
    };
    let status = response.status();
    let log_id = response.header("x-tt-logid").map(str::to_owned);
    let mut bytes = Vec::new();
    response
        .into_reader()
        .take(65537)
        .read_to_end(&mut bytes)
        .map_err(|_| DeliveryError {
            message: "无法读取通知响应".into(),
            retryable: true,
        })?;
    if bytes.len() > 65536 {
        return Err(DeliveryError {
            message: "通知响应过大".into(),
            retryable: false,
        });
    }
    let value: Value = serde_json::from_slice(&bytes).map_err(|_| {
        if status >= 400 {
            provider_error(name, None, status, log_id.as_deref())
        } else {
            DeliveryError {
                message: "通知服务返回了无效响应".into(),
                retryable: false,
            }
        }
    })?;
    let code = value["code"].as_i64().filter(|code| *code != 0);
    if !(200..300).contains(&status) || code.is_some() {
        return Err(provider_error(name, code, status, log_id.as_deref()));
    }
    Ok(value)
}

/// 使用 Windows 系统安全随机源生成 32 字节扫码 AES 密钥，随机源失败即终止。
fn random_key() -> Result<Vec<u8>, String> {
    use windows_sys::Win32::Security::Cryptography::{
        BCryptGenRandom, BCRYPT_USE_SYSTEM_PREFERRED_RNG,
    };
    let mut key = vec![0; 32];
    if unsafe {
        BCryptGenRandom(
            std::ptr::null_mut(),
            key.as_mut_ptr(),
            32,
            BCRYPT_USE_SYSTEM_PREFERRED_RNG,
        )
    } < 0
    {
        return Err("无法创建安全扫码会话".into());
    }
    Ok(key)
}

/// 按 nonce（12 字节）| 密文 | tag（16 字节）执行 AES-256-GCM 认证解密。
/// 无论成功与否均释放 CNG 句柄；密文认证或 UTF-8 解码失败只返回固定提示。
fn decrypt_qq(key: &[u8], data: &[u8]) -> Result<String, String> {
    use windows_sys::Win32::Security::Cryptography::*;
    if key.len() != 32 || data.len() <= 28 {
        return Err("QQ 授权密文无效".into());
    }
    let mut algorithm = std::ptr::null_mut();
    let mut handle = std::ptr::null_mut();
    let mut nonce = data[..12].to_vec();
    let mut tag = data[data.len() - 16..].to_vec();
    let cipher = &data[12..data.len() - 16];
    let mut output = vec![0; cipher.len()];
    // 在局部闭包中统一传播 CNG 失败，随后统一释放算法与密钥句柄。
    let result = unsafe {
        (|| {
            if BCryptOpenAlgorithmProvider(
                &mut algorithm,
                BCRYPT_AES_ALGORITHM,
                std::ptr::null(),
                0,
            ) < 0
            {
                return Err(());
            }
            let mode: Vec<u16> = "ChainingModeGCM".encode_utf16().chain(Some(0)).collect();
            if BCryptSetProperty(
                algorithm,
                BCRYPT_CHAINING_MODE,
                mode.as_ptr() as *const u8,
                (mode.len() * 2) as u32,
                0,
            ) < 0
            {
                return Err(());
            }
            if BCryptGenerateSymmetricKey(
                algorithm,
                &mut handle,
                std::ptr::null_mut(),
                0,
                key.as_ptr(),
                key.len() as u32,
                0,
            ) < 0
            {
                return Err(());
            }
            let mut info = BCRYPT_AUTHENTICATED_CIPHER_MODE_INFO {
                cbSize: std::mem::size_of::<BCRYPT_AUTHENTICATED_CIPHER_MODE_INFO>() as u32,
                dwInfoVersion: BCRYPT_AUTHENTICATED_CIPHER_MODE_INFO_VERSION,
                pbNonce: nonce.as_mut_ptr(),
                cbNonce: nonce.len() as u32,
                pbTag: tag.as_mut_ptr(),
                cbTag: tag.len() as u32,
                ..Default::default()
            };
            let mut written = 0;
            if BCryptDecrypt(
                handle,
                cipher.as_ptr(),
                cipher.len() as u32,
                &mut info as *mut _ as *const _,
                std::ptr::null_mut(),
                0,
                output.as_mut_ptr(),
                output.len() as u32,
                &mut written,
                0,
            ) < 0
            {
                return Err(());
            }
            output.truncate(written as usize);
            Ok(())
        })()
    };
    unsafe {
        if !handle.is_null() {
            BCryptDestroyKey(handle);
        }
        if !algorithm.is_null() {
            BCryptCloseAlgorithmProvider(algorithm, 0);
        }
    }
    result.map_err(|_| "QQ 授权凭据校验失败，请重新扫码")?;
    String::from_utf8(output).map_err(|_| "QQ 授权凭据无效".into())
}

#[cfg(test)]
mod tests {
    #[test]
    /// 验证旧 QQ 配置缺少 endpoint 时仍可反序列化并通过账户校验。
    fn legacy_qq_bindings_deserialize_without_endpoint_and_remain_valid() {
        let a: Account = serde_json::from_value(json!({"enabled":true,"channel":"qq",
            "app_id":"synthetic-app","app_secret":"synthetic-secret","recipient":"synthetic-user"}))
        .unwrap();
        assert!(valid_account(&a));
        assert!(a.endpoint.is_empty());
    }
    use super::*;

    #[test]
    /// 模拟发送占住渠道锁，验证等待保存时数据库和其他渠道仍可使用。
    fn channel_mutation_waiting_for_send_keeps_db_and_other_channels_available() {
        use std::sync::mpsc::{channel, RecvTimeoutError};

        let channel_name = format!("lock-regression-{}", uuid::Uuid::new_v4());
        let other_channel = format!("{channel_name}-other");
        let gate = channel_gate(&channel_name);
        // Model a send paused in network I/O, holding only its channel gate.
        let sending = gate.lock().unwrap();
        let db = Mutex::new(0);
        let (started_tx, started_rx) = channel();
        let (saved_tx, saved_rx) = channel();
        let (probe_tx, probe_rx) = channel();
        std::thread::scope(|scope| {
            // 模拟配置保存线程等待渠道门，开始与完成信号用于确定锁竞争阶段。
            let save = scope.spawn(|| {
                started_tx.send(()).unwrap();
                with_channel_db(&channel_name, &db, |state| *state += 1);
                saved_tx.send(()).unwrap();
            });
            let started = started_rx.recv_timeout(Duration::from_secs(2));
            // Give the mutation a bounded opportunity to enter the lock boundary.
            // With the old Db -> channel order it retains Db during this wait.
            let waiting = saved_rx.recv_timeout(Duration::from_millis(100));
            // 独立探测线程检查数据库及其他渠道是否仍可推进，避免主测试线程被锁阻塞。
            let probe = scope.spawn(|| {
                // Ordinary Db work and another channel must both complete while
                // the first channel's send is still paused.
                *db.lock().unwrap() += 1;
                with_channel_db(&other_channel, &db, |state| *state += 1);
                probe_tx.send(()).unwrap();
            });
            let available = probe_rx.recv_timeout(Duration::from_secs(2));
            // Release the simulated send before assertions/joins, including on
            // regression failure, so the old order reports a failure, not a hang.
            drop(sending);
            save.join().unwrap();
            probe.join().unwrap();
            assert!(started.is_ok(), "mutation thread did not start");
            assert_eq!(waiting, Err(RecvTimeoutError::Timeout));
            assert!(
                available.is_ok(),
                "waiting mutation retained Db or another channel"
            );
            assert_eq!(saved_rx.recv_timeout(Duration::from_secs(2)), Ok(()));
        });
        assert_eq!(*db.lock().unwrap(), 3);
    }

    #[test]
    /// 验证变更回调执行期间同时持有渠道锁及数据库锁，返回后均释放。
    fn channel_mutation_holds_channel_and_db_until_callback_returns() {
        use std::sync::TryLockError;

        let channel = format!("lock-scope-{}", uuid::Uuid::new_v4());
        let gate = channel_gate(&channel);
        let db = Mutex::new(0);
        let result = with_channel_db(&channel, &db, |state| {
            assert!(matches!(gate.try_lock(), Err(TryLockError::WouldBlock)));
            assert!(matches!(db.try_lock(), Err(TryLockError::WouldBlock)));
            *state = 42;
            *state
        });
        assert_eq!(result, 42);
        assert!(gate.try_lock().is_ok());
        assert_eq!(*db.try_lock().unwrap(), 42);
    }

    #[test]
    /// 验证变更回调报错也释放两把锁，后续重试可以继续修改状态。
    fn channel_mutation_error_releases_locks_for_retry() {
        let channel = format!("lock-error-{}", uuid::Uuid::new_v4());
        let gate = channel_gate(&channel);
        let db = Mutex::new(0);
        let failed: Result<(), &str> = with_channel_db(&channel, &db, |state| {
            *state += 1;
            Err("synthetic save failure")
        });
        assert_eq!(failed, Err("synthetic save failure"));
        assert!(gate.try_lock().is_ok());
        assert!(db.try_lock().is_ok());
        let retried = with_channel_db(&channel, &db, |state| {
            *state += 1;
            *state
        });
        assert_eq!(retried, 2);
    }

    #[test]
    /// 验证旧微信账户重编码字节保持一致，避免已有会话的身份指纹变化。
    fn legacy_accounts_keep_the_exact_serialized_identity_used_by_wechat_sessions() {
        let legacy = br#"{"enabled":true,"channel":"wechat","app_id":"synthetic-bot","app_secret":"synthetic-token","recipient":"synthetic-user","lark":false,"endpoint":"https://ilinkai.weixin.qq.com"}"#;
        let accounts = decode_accounts(legacy).unwrap();
        assert_eq!(accounts.len(), 1);
        assert!(accounts[0].options.is_empty());
        assert_eq!(serde_json::to_vec(&accounts[0]).unwrap(), legacy);
    }
    #[test]
    /// 验证版本 2 保留多账户及开关，同时拒绝重复渠道、未知版本和无效账户。
    fn version_two_keeps_multiple_accounts_and_rejects_duplicates_and_unknown_versions() {
        let qq = json!({"enabled":true,"channel":"qq","app_id":"synthetic-app","app_secret":"synthetic-secret","recipient":"synthetic-user"});
        let mut wechat = qq.clone();
        wechat["channel"] = "wechat".into();
        wechat["endpoint"] = "https://ilinkai.weixin.qq.com".into();
        wechat["enabled"] = false.into();
        let decoded = decode_accounts(
            &serde_json::to_vec(&json!({"version":2,"accounts":[qq,wechat]})).unwrap(),
        )
        .unwrap();
        assert_eq!(decoded.len(), 2);
        assert!(decoded[0].enabled && !decoded[1].enabled);
        assert_eq!(decoded[0].channel, "qq");
        assert_eq!(decoded[1].channel, "wechat");
        for invalid in [
            json!({"version":2,"accounts":[qq,qq]}),
            json!({"version":3,"accounts":[qq]}),
            json!({"version":2,"accounts":[{"enabled":true,"channel":"unknown"}]}),
        ] {
            assert!(decode_accounts(&serde_json::to_vec(&invalid).unwrap()).is_err());
        }
        assert!(decode_accounts(br#"{"version":2,"accounts":[]}"#)
            .unwrap()
            .is_empty());
    }
    #[test]
    /// 验证退役配置被过滤且不阻碍保留账户，未知渠道仍被拒绝。
    fn removed_saved_channels_do_not_block_retained_accounts_or_send_after_upgrade() {
        let qq = json!({"enabled":true,"channel":"qq","app_id":"synthetic-app","app_secret":"synthetic-secret","recipient":"synthetic-user"});
        let mut accounts = vec![qq.clone()];
        for channel in RETIRED_NOTIFICATION_CHANNELS {
            let mut retired = qq.clone();
            retired["channel"] = channel.into();
            accounts.push(retired);
            assert!(!channels::supported(channel));
        }
        let decoded = decode_accounts(
            &serde_json::to_vec(&json!({"version":2,"accounts":accounts})).unwrap(),
        )
        .unwrap();
        assert_eq!(decoded.len(), 1);
        assert_eq!(decoded[0].channel, "qq");
        for channel in RETIRED_NOTIFICATION_CHANNELS {
            let mut retired = qq.clone();
            retired["channel"] = channel.into();
            assert!(decode_accounts(&serde_json::to_vec(&retired).unwrap())
                .unwrap()
                .is_empty());
            let account: Account = serde_json::from_value(retired).unwrap();
            assert!(!valid_account(&account));
        }
        let mut unsupported = qq;
        unsupported["channel"] = "synthetic-unknown".into();
        assert!(decode_accounts(
            &serde_json::to_vec(&json!({"version":2,"accounts":[unsupported]})).unwrap()
        )
        .is_err());
    }

    #[test]
    /// 验证 QQ 个人消息路径匹配官方接口且无重复分隔符。
    fn qq_personal_message_route_matches_official_sdk_without_empty_segments() {
        let url = qq_message_url("synthetic-openid");
        assert_eq!(
            url.as_str(),
            "https://api.sgroup.qq.com/v2/users/synthetic-openid/messages"
        );
        assert!(!url.path().contains("//"));
    }
    #[test]
    /// 验证收件人中的路径、查询和片段字符被编码为同一路径段。
    fn qq_personal_message_route_keeps_recipient_in_one_encoded_segment() {
        let url = qq_message_url("synthetic/openid?ignored=1#part");
        assert_eq!(
            url.path(),
            "/v2/users/synthetic%2Fopenid%3Fignored=1%23part/messages"
        );
        assert_eq!(url.query(), None);
        assert_eq!(url.fragment(), None);
    }
    #[allow(clippy::result_large_err)]
    /// 构造带安全请求编号的合成 HTTP 响应，供错误分类测试使用。
    fn api_response(status: u16, body: &str) -> Result<ureq::Response, ureq::Error> {
        Ok(format!("HTTP/1.1 {status} Test\r\nx-tt-logid: synthetic-request-123\r\nContent-Type: application/json\r\n\r\n{body}").parse().unwrap())
    }
    #[test]
    /// 验证 HTTP 与业务错误的重试分类、请求编号过滤和令牌控制字符校验。
    fn notification_api_classifies_business_and_http_errors_without_leaking_bodies() {
        for code in [10003, 10014, 11244] {
            let error = api_json(
                api_response(
                    200,
                    &json!({"code":code,"msg":"private-request-value"}).to_string(),
                ),
                "QQ",
            )
            .unwrap_err();
            assert!(!error.retryable);
            assert!(error.message.contains(&code.to_string()));
            assert!(error.message.contains("synthetic-request-123"));
            assert!(!error.message.contains("private-request-value"));
        }
        assert!(
            !provider_error("QQ", Some(11244), 200, Some("not a safe id\nsecret"))
                .message
                .contains("secret")
        );
        for status in [429, 500, 502, 503] {
            assert!(
                api_json(api_response(status, "upstream unavailable"), "QQ")
                    .unwrap_err()
                    .retryable
            );
        }
        let response =
            ureq::Response::new(403, "Forbidden", r#"{"code":11244,"message":"secret"}"#).unwrap();
        let error = api_json(Err(ureq::Error::Status(403, response)), "QQ").unwrap_err();
        assert!(!error.retryable);
        assert!(error.message.contains("11244") && error.message.contains("403"));
        assert!(!error.message.contains("secret"));
        assert!(api_json(
            api_response(200, r#"{"code":0,"access_token":"synthetic"}"#),
            "QQ"
        )
        .is_ok());
        assert!(
            access_token(&json!({"access_token":"bad\nheader"}), "access_token", "QQ").is_err()
        );
    }

    #[test]
    #[ignore = "official QR creation only; no account authorization or message delivery"]
    /// 默认忽略的联网冒烟测试：仅创建并查询官方 QQ 二维码，验证公开响应无密钥。
    fn official_qr_creation_smoke() {
        let channel = "qq";
        let (private, public) =
            session_begin(uuid::Uuid::new_v4().to_string(), channel.into()).unwrap();
        assert_eq!(public.channel, channel);
        assert!(validate_qr(channel, &public.verification_url).is_ok());
        assert!(public.expires_at > chrono::Utc::now().timestamp_millis());
        assert!(!private.device_code.is_empty());
        let serialized = serde_json::to_value(&public).unwrap();
        assert!(serialized.get("deviceCode").is_none());
        assert!(serialized.get("aesKey").is_none());
        std::thread::sleep(Duration::from_millis(private.interval_ms));
        let response = agent()
            .post(QQ_POLL)
            .set("Accept", "application/json")
            .set("Content-Type", "application/json")
            .send_string(&json!({"task_id": private.device_code}).to_string());
        assert!(matches!(
            parse_poll(&private, &read_json(response).unwrap()).unwrap(),
            ProviderPoll::Pending
        ));
    }
    /// 构造不超时、可立即轮询的合成扫码会话，供纯本地解析测试使用。
    fn session(channel: &str) -> Session {
        Session {
            id: "synthetic".into(),
            channel: channel.into(),
            device_code: "synthetic-code".into(),
            aes_key: vec![0; 32],
            expires_at: i64::MAX,
            interval_ms: 5000,
            next_poll_at: 0,
            polling: false,
            api_base: String::new(),
            verify_code: String::new(),
            needs_verify: false,
        }
    }

    #[test]
    /// 验证 QQ 等待、过期状态可解析，缺字段及未知状态不能被当成授权成功。
    fn authorization_never_accepts_missing_fields_or_unknown_states() {
        let s = session("qq");
        for status in [0, 1] {
            assert!(matches!(
                parse_poll(&s, &json!({"retcode":0,"data":{"status":status}})).unwrap(),
                ProviderPoll::Pending
            ));
        }
        for value in [
            json!({}),
            json!({"retcode":1}),
            json!({"retcode":0,"data":{"status":7}}),
            json!({"retcode":0,"data":{"status":2,"bot_appid":12345}}),
        ] {
            assert!(parse_poll(&s, &value).is_err());
        }
        assert!(matches!(
            parse_poll(&s, &json!({"retcode":0,"data":{"status":3}})).unwrap(),
            ProviderPoll::Expired
        ));
    }
    #[test]
    /// 验证二维码仅接受渠道对应的官方 HTTPS 地址，退役渠道不能发起扫码。
    fn only_official_https_qr_targets_are_accepted() {
        assert!(validate_qr(
            "qq",
            "https://q.qq.com/qqbot/openclaw/connect.html?task_id=synthetic"
        )
        .is_ok());
        for url in [
            "http://q.qq.com/",
            "https://q.qq.com.evil.example/",
            "https://q.qq.com:444/",
            "https://liteapp.weixin.qq.com/q/synthetic",
        ] {
            assert!(validate_qr("qq", url).is_err());
        }
        assert!(validate_qr("qq", &["https://user", "q.qq.com/"].join("@")).is_err());
        for channel in RETIRED_NOTIFICATION_CHANNELS {
            assert!(validate_qr(channel, "https://q.qq.com/").is_err());
            assert!(
                notifications_binding_start(uuid::Uuid::new_v4().to_string(), channel.into())
                    .is_err()
            );
        }
    }
    #[test]
    /// 验证 QQ 授权解密后，公开配置序列化仍不含应用密钥和收件人。
    fn bound_credentials_stay_out_of_public_responses() {
        let fixture = STANDARD
            .decode("AAAAAAAAAAAAAAAAvd4uSSUFHwdkY7Sil5LtaF8TZqlFw16jUofbxgt/0oiGmOivButv")
            .unwrap();
        let result = parse_poll(&session("qq"), &json!({"retcode":0,"data":{
            "status":2,"bot_appid":12345,"bot_encrypt_secret":STANDARD.encode(fixture),"user_openid":"synthetic-user"
        }})).unwrap();
        let ProviderPoll::Bound(a) = result else {
            panic!("expected bound")
        };
        assert!(valid_account(&a));
        let public = PublicConfig {
            enabled: true,
            channel: Some(a.channel),
            configured: true,
            pending_count: 0,
            failed_count: 0,
            last_error: None,
            connection: connection::ConnectionStatus::default(),
            channels: vec![],
        };
        let text = serde_json::to_string(&public).unwrap();
        assert!(
            !text.contains("synthetic-qq-app-secret")
                && !text.contains("app_secret")
                && !text.contains("synthetic-user")
        );
    }
    #[test]
    /// 验证短密钥、短密文及无效认证被拒绝，系统生成密钥长度正确且非全零。
    fn qq_ciphertext_authentication_rejects_tampering_and_short_inputs() {
        assert!(decrypt_qq(&[0; 32], &[0; 40]).is_err());
        assert!(decrypt_qq(&[0; 31], &[0; 40]).is_err());
        assert!(decrypt_qq(&[0; 32], &[0; 28]).is_err());
        let key = random_key().unwrap();
        assert_eq!(key.len(), 32);
        assert_ne!(key, vec![0; 32]);
    }
    #[test]
    /// 以合成官方 GCM 布局验证解密、nonce/密文/tag 篡改拒绝及绑定字段完整性。
    fn qq_official_gcm_format_decrypts_and_authenticates_every_byte() {
        // Node crypto.createCipheriv('aes-256-gcm', Buffer.alloc(32), Buffer.alloc(12)),
        // nonce | ciphertext | tag. All data is synthetic.
        let fixture = STANDARD
            .decode("AAAAAAAAAAAAAAAAvd4uSSUFHwdkY7Sil5LtaF8TZqlFw16jUofbxgt/0oiGmOivButv")
            .unwrap();
        assert_eq!(
            decrypt_qq(&[0; 32], &fixture).unwrap(),
            "synthetic-qq-app-secret"
        );
        for position in [0, 12, fixture.len() - 1] {
            let mut damaged = fixture.clone();
            damaged[position] ^= 1;
            assert!(decrypt_qq(&[0; 32], &damaged).is_err());
        }
        let ProviderPoll::Bound(account) = parse_poll(&session("qq"), &json!({
            "retcode":0, "data":{"status":2, "bot_appid":12345, "bot_encrypt_secret":STANDARD.encode(&fixture), "user_openid":"synthetic-user"}
        })).unwrap() else { panic!("expected QQ binding") };
        assert_eq!(account.app_id, "12345");
        assert_eq!(account.app_secret, "synthetic-qq-app-secret");
        assert_eq!(account.recipient, "synthetic-user");
        assert!(valid_account(&account));
        assert!(parse_poll(&session("qq"), &json!({"retcode":0,"data":{"status":2,"bot_appid":12345,"bot_encrypt_secret":STANDARD.encode(fixture)}})).is_err());
    }
    #[test]
    /// 验证提前取消、重复预留及替换后的旧 ID 不能复活，退役列表有界。
    fn cancellation_before_start_or_after_replacement_cannot_resurrect_old_session() {
        let mut manager = Sessions::default();
        manager.cancel("cancel-before-start");
        assert!(manager
            .reserve("cancel-before-start".into(), "wechat".into())
            .is_err());
        manager.reserve("old".into(), "wechat".into()).unwrap();
        manager.reserve("new".into(), "qq".into()).unwrap();
        manager.cancel("old");
        assert_eq!(manager.active.as_ref().unwrap().id, "new");
        assert!(manager.reserve("old".into(), "wechat".into()).is_err());
        assert!(manager.reserve("new".into(), "qq".into()).is_err());
        manager.cancel("new");
        assert!(manager.active.is_none());
        for n in 0..200 {
            manager.cancel(&format!("synthetic-{n}"));
        }
        assert_eq!(manager.retired.len(), 128);
    }
    #[test]
    /// 验证账户文件经 DPAPI 加密、替换及多账户升级，无明文或残留临时文件。
    fn account_file_is_dpapi_encrypted_and_replaced_without_plaintext_temps() {
        let dir =
            std::env::temp_dir().join(format!("zhexii-notification-test-{}", uuid::Uuid::new_v4()));
        let path = dir.join("notification-binding.dat");
        let mut account = Account {
            enabled: true,
            channel: "qq".into(),
            app_id: "synthetic-app".into(),
            app_secret: "synthetic-secret".into(),
            recipient: "synthetic-user".into(),
            lark: false,
            endpoint: String::new(),
            options: BTreeMap::new(),
        };
        write_config(&path, &account).unwrap();
        let bytes = std::fs::read(&path).unwrap();
        assert!(!String::from_utf8_lossy(&bytes).contains("synthetic-secret"));
        let saved: Account =
            serde_json::from_slice(&notifications::unprotect(&bytes).unwrap()).unwrap();
        assert_eq!(saved.app_secret, account.app_secret);
        account.app_secret = "synthetic-rebound-secret".into();
        write_config(&path, &account).unwrap();
        let saved: Account = serde_json::from_slice(
            &notifications::unprotect(&std::fs::read(&path).unwrap()).unwrap(),
        )
        .unwrap();
        assert_eq!(saved.app_secret, account.app_secret);
        let mut wechat = account.clone();
        wechat.channel = "wechat".into();
        wechat.endpoint = "https://ilinkai.weixin.qq.com".into();
        write_accounts(&path, &[account.clone(), wechat]).unwrap();
        let encrypted = std::fs::read(&path).unwrap();
        assert!(!String::from_utf8_lossy(&encrypted).contains("synthetic"));
        let upgraded = decode_accounts(&notifications::unprotect(&encrypted).unwrap()).unwrap();
        assert_eq!(upgraded.len(), 2);
        assert_eq!(upgraded[0].channel, "qq");
        assert_eq!(upgraded[1].channel, "wechat");
        assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 1);
        account.recipient.clear();
        assert!(write_config(&path, &account).is_err());
        std::fs::remove_dir_all(&dir).unwrap();
    }
    #[test]
    /// 验证 HTTP 失败脱敏及重试分类、授权错误 JSON 兼容与响应体大小上限。
    fn provider_http_failures_are_bounded_sanitized_and_classified_for_retry() {
        for status in [400, 401, 403, 429, 500, 503] {
            let response =
                ureq::Response::new(status, "synthetic", "sensitive provider detail").unwrap();
            let error = api_json(Err(ureq::Error::Status(status, response)), "QQ").unwrap_err();
            assert_eq!(error.retryable, status == 429 || status >= 500);
            assert!(!error.message.contains("sensitive"));
        }
        let response =
            ureq::Response::new(400, "Bad Request", r#"{"error":"authorization_pending"}"#)
                .unwrap();
        assert_eq!(
            read_json(Err(ureq::Error::Status(400, response))).unwrap()["error"],
            "authorization_pending"
        );
        assert!(api_json(
            Ok(ureq::Response::new(200, "OK", "not json").unwrap()),
            "QQ"
        )
        .is_err());
        assert!(api_json(
            Ok(ureq::Response::new(200, "OK", &"x".repeat(65537)).unwrap()),
            "QQ"
        )
        .is_err());
        assert_eq!(
            api_json(
                Ok(ureq::Response::new(200, "OK", r#"{"code":0}"#).unwrap()),
                "QQ"
            )
            .unwrap()["code"],
            0
        );
    }
}
