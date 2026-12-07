//! Each channel owns an independent native connection worker. No incoming
//! messages, gateway payloads, tokens or session IDs are logged or persisted.
//! QQ protocol: tencent-connect/qqbot-agent-sdk (websocket.py / dto.py).
use super::{agent, api_json, qq_token, Account, DeliveryError};
use serde::Serialize;
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    net::{TcpStream, ToSocketAddrs},
    sync::{Arc, Condvar, Mutex, Once, OnceLock},
    time::{Duration, Instant},
};
use tungstenite::{client_tls_with_config, protocol::WebSocketConfig, Message};

#[derive(Clone, Serialize)]
pub(super) struct ConnectionStatus {
    pub(super) state: &'static str,
    pub(super) error: Option<String>,
}

impl Default for ConnectionStatus {
    /// 构造尚未配置连接的 idle 状态，不附带错误信息。
    fn default() -> Self {
        Self {
            state: "idle",
            error: None,
        }
    }
}

#[derive(Default)]
struct Control {
    generation: u64,
    account: Option<Account>,
    status: ConnectionStatus,
}

impl Control {
    /// 配置变化或强制重试时推进身份代次并重置状态，返回是否需要唤醒工作线程。
    fn configure(&mut self, account: Option<Account>, force: bool) -> bool {
        if !force && self.account == account {
            return false;
        }
        self.generation = self.generation.wrapping_add(1);
        self.status = ConnectionStatus {
            state: if account.is_some() {
                "connecting"
            } else {
                "idle"
            },
            error: None,
        };
        self.account = account;
        true
    }

    /// 仅接收当前代次的连接结果，丢弃暂停、替换或重试前的迟到发布。
    fn publish(&mut self, generation: u64, state: &'static str, error: Option<String>) {
        if self.generation == generation {
            self.status = ConnectionStatus { state, error };
        }
    }
}

#[derive(Default)]
struct ChannelControl {
    state: Mutex<Control>,
    signal: Condvar,
    started: Once,
}

/// 返回全局渠道控制器表的锁，各渠道内部状态和唤醒信号相互独立。
fn controls() -> &'static Mutex<BTreeMap<String, Arc<ChannelControl>>> {
    static CONTROLS: OnceLock<Mutex<BTreeMap<String, Arc<ChannelControl>>>> = OnceLock::new();
    CONTROLS.get_or_init(|| Mutex::new(BTreeMap::new()))
}

/// 获取或惰性创建渠道控制器；只在克隆引用期间持全局表锁。
fn control_for(channel: &str) -> Arc<ChannelControl> {
    controls()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .entry(channel.to_owned())
        .or_default()
        .clone()
}

/// 返回仅初始化一次的应用句柄容器，供后续渠道线程启动使用。
fn worker_app() -> &'static OnceLock<tauri::AppHandle> {
    static APP: OnceLock<tauri::AppHandle> = OnceLock::new();
    &APP
}

/// 短暂持渠道状态锁，克隆可公开的状态快照，不返回账户凭据。
pub(super) fn snapshot_for(channel: &str) -> ConnectionStatus {
    let control = control_for(channel);
    let status = control
        .state
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .status
        .clone();
    status
}

#[allow(dead_code)]
/// 兼容旧入口：返回按渠道排序遇到的首个已配置账户状态，无配置时返回 idle。
pub(super) fn snapshot() -> ConnectionStatus {
    let channels = controls()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .values()
        .cloned()
        .collect::<Vec<_>>();
    channels
        .into_iter()
        .find_map(|channel| {
            let state = channel.state.lock().unwrap_or_else(|e| e.into_inner());
            state.account.as_ref().map(|_| state.status.clone())
        })
        .unwrap_or_default()
}

/// 仅接受匹配渠道且启用的账户，更新代次后唤醒该渠道，并确保线程已启动。
pub(super) fn configure_for(channel: &str, account: Option<Account>, force: bool) {
    let control = control_for(channel);
    let account = account.filter(|a| a.enabled && a.channel == channel);
    {
        let mut state = control.state.lock().unwrap_or_else(|e| e.into_inner());
        if state.configure(account, force) {
            control.signal.notify_all();
        }
    }
    ensure_worker(control);
}

/// Leaf binding modules can still configure a supplied account directly.
/// Clearing requires configure_for: None alone has no channel identity.
#[allow(dead_code)]
/// 按给定账户的渠道更新配置；None 无渠道身份，不执行清除操作。
pub(super) fn configure(account: Option<Account>, force: bool) {
    if let Some(account) = account {
        let channel = account.channel.clone();
        configure_for(&channel, Some(account), force);
    }
}

/// 同时核对完整账户身份和 connected 状态，避免旧配置借用新连接发送。
pub(super) fn ready_for(account: &Account) -> bool {
    let control = control_for(&account.channel);
    let state = control.state.lock().unwrap_or_else(|e| e.into_inner());
    state.account.as_ref() == Some(account) && state.status.state == "connected"
}

/// 检查工作线程捕获的身份代次是否仍有效，供网络操作间隙快速取消。
fn current(control: &ChannelControl, generation: u64) -> bool {
    control
        .state
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .generation
        == generation
}

/// 持渠道状态锁发布结果，内部按代次拒绝过期线程的状态与错误。
fn publish(control: &ChannelControl, generation: u64, state: &'static str, error: Option<String>) {
    control
        .state
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .publish(generation, state, error);
}

// Only this channel's pause, unbind, replacement or manual retry wakes its worker.
/// 释放状态锁等待该渠道代次改变或超时；无超时用于暂停或永久失败后的显式重试。
fn wait(control: &ChannelControl, generation: u64, timeout: Option<Duration>) {
    let state = control.state.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(timeout) = timeout {
        drop(
            control
                .signal
                .wait_timeout_while(state, timeout, |s| s.generation == generation)
                .unwrap_or_else(|e| e.into_inner()),
        );
    } else {
        drop(
            control
                .signal
                .wait_while(state, |s| s.generation == generation)
                .unwrap_or_else(|e| e.into_inner()),
        );
    }
}

/// 应用句柄就绪后以 Once 保证每个渠道仅启动一个常驻连接线程。
fn ensure_worker(control: Arc<ChannelControl>) {
    let Some(app) = worker_app().get().cloned() else {
        return;
    };
    // 每个控制器只创建一次线程；线程独立运行，网络请求不占用状态锁。
    control.started.call_once(|| {
        let control = control.clone();
        std::thread::spawn(move || worker(control, app));
    });
}

/// 保存应用句柄、配置启用账户，并补启动应用初始化前已创建的渠道控制器。
pub(super) fn start(accounts: Vec<Account>, app: tauri::AppHandle) {
    let _ = worker_app().set(app);
    for account in accounts {
        configure(Some(account), false);
    }
    // Includes accounts configured before application startup completed.
    let channels = controls()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .values()
        .cloned()
        .collect::<Vec<_>>();
    for control in channels {
        ensure_worker(control);
    }
}

/// 按渠道身份代次运行连接循环，在状态锁外联网；可重试错误按 2/5/15/30/60 秒退避。
/// 永久错误等待显式配置变化；REST 渠道仅标记 unchecked，不发送探测消息。
fn worker(control: Arc<ChannelControl>, app: tauri::AppHandle) {
    loop {
        let (generation, account) = {
            let state = control.state.lock().unwrap_or_else(|e| e.into_inner());
            (state.generation, state.account.clone())
        };
        let Some(account) = account else {
            wait(&control, generation, None);
            continue;
        };
        let mut attempt = 0_usize;
        let mut resume = None;
        while current(&control, generation) {
            publish(&control, generation, "connecting", None);
            let result = match account.channel.as_str() {
                "qq" => run_qq(&control, &account, generation, &mut resume),
                "wechat" => run_wechat(&control, &app, &account, generation),
                _ => {
                    // Webhooks and other REST providers do not need a connection.
                    // Never send a probe message merely to display their status.
                    publish(&control, generation, "unchecked", None);
                    wait(&control, generation, None);
                    Ok(())
                }
            };
            match result {
                Ok(()) => attempt = 0,
                Err(error) => {
                    publish(&control, generation, "error", Some(error.message));
                    let delay = error.retryable.then(|| {
                        let seconds = [2, 5, 15, 30, 60][attempt.min(4)];
                        attempt = attempt.saturating_add(1);
                        Duration::from_secs(seconds)
                    });
                    // Permanent platform/credential rejections need an explicit check.
                    wait(&control, generation, delay);
                }
            }
        }
    }
}

/// 加载微信上下文并启动长轮询激活，按代次发布连接状态；正常失效退出时通知停止。
fn run_wechat(
    control: &ChannelControl,
    app: &tauri::AppHandle,
    account: &Account,
    generation: u64,
) -> Result<(), DeliveryError> {
    if !current(control, generation) {
        return Ok(());
    }
    let mut state = super::wechat::load(app, account);
    super::wechat::notify_start(account)?;
    publish(control, generation, "activation", None);
    while current(control, generation) {
        // 代次检查回调让长轮询返回后丢弃旧结果，防止解绑或换号后保存旧上下文。
        super::wechat::update(app, account, &mut state, || current(control, generation))?;
        let state = if state.active(chrono::Utc::now().timestamp_millis()) {
            "connected"
        } else {
            "activation"
        };
        publish(control, generation, state, None);
        // Protect against a provider that returns empty polls immediately.
        wait(control, generation, Some(Duration::from_secs(1)));
    }
    let _ = super::wechat::notify_stop(account);
    Ok(())
}

/// 将本模块固定连接错误提示封装为可重试错误。
fn failure(message: &str) -> DeliveryError {
    DeliveryError {
        message: message.into(),
        retryable: true,
    }
}

/// 只允许 qq.com 或其子域的安全 WebSocket 网关，拒绝用户信息、非 443 端口和片段。
fn validate_gateway(value: &str) -> Result<tauri::Url, DeliveryError> {
    let url = tauri::Url::parse(value).map_err(|_| failure("QQ 网关地址无效"))?;
    let host = url.host_str().unwrap_or("");
    if url.scheme() != "wss"
        || !(host == "qq.com" || host.ends_with(".qq.com"))
        || !url.username().is_empty()
        || url.password().is_some()
        || url.port().is_some_and(|port| port != 443)
        || url.fragment().is_some()
    {
        return Err(DeliveryError {
            message: "QQ 网关不是受支持的官方安全地址".into(),
            retryable: false,
        });
    }
    Ok(url)
}

/// 在状态锁外取得 QQ 令牌和官方网关，最多尝试四个地址并建立有界 TLS WebSocket。
/// 各阶段复核代次，将恢复信息交给网关驱动以便重连。
fn run_qq(
    control: &ChannelControl,
    account: &Account,
    generation: u64,
    resume: &mut Option<Resume>,
) -> Result<(), DeliveryError> {
    if !current(control, generation) {
        return Ok(());
    }
    let (token, lifetime) = qq_token(account)?;
    if !current(control, generation) {
        return Ok(());
    }
    let gateway = api_json(
        agent()
            .get("https://api.sgroup.qq.com/gateway")
            .set("Authorization", &format!("QQBot {token}"))
            .call(),
        "QQ",
    )?;
    let url = validate_gateway(gateway["url"].as_str().unwrap_or(""))?;
    if !current(control, generation) {
        return Ok(());
    }
    let addresses = (url.host_str().unwrap(), 443)
        .to_socket_addrs()
        .map_err(|_| failure("QQ 网关域名解析失败，请检查网络"))?;
    let mut tcp = None;
    for address in addresses.take(4) {
        if !current(control, generation) {
            return Ok(());
        }
        if let Ok(stream) = TcpStream::connect_timeout(&address, Duration::from_secs(5)) {
            tcp = Some(stream);
            break;
        }
    }
    let tcp = tcp.ok_or_else(|| failure("无法连接 QQ 网关，请检查网络"))?;
    tcp.set_read_timeout(Some(Duration::from_secs(10)))
        .map_err(|_| failure("无法设置 QQ 连接超时"))?;
    tcp.set_write_timeout(Some(Duration::from_secs(5)))
        .map_err(|_| failure("无法设置 QQ 连接超时"))?;
    let config = WebSocketConfig::default()
        .max_message_size(Some(65536))
        .max_frame_size(Some(65536));
    let (mut socket, _) = client_tls_with_config(url.as_str(), tcp, Some(config), None)
        .map_err(|_| failure("QQ 安全连接握手失败，请检查网络"))?;
    match socket.get_mut() {
        tungstenite::stream::MaybeTlsStream::NativeTls(stream) => stream.get_ref(),
        tungstenite::stream::MaybeTlsStream::Plain(stream) => stream,
        _ => return Err(failure("QQ 安全连接不可用")),
    }
    .set_read_timeout(Some(Duration::from_secs(1)))
    .map_err(|_| failure("无法设置 QQ 连接超时"))?;
    // 驱动期间持续检查代次，仅在协议确认上线时发布当前代次的 connected。
    drive_gateway(
        &mut socket,
        &token,
        lifetime,
        resume,
        || current(control, generation),
        || publish(control, generation, "connected", None),
    )
}

/// 驱动网关鉴权、心跳及恢复；仅执行协议效果，丢弃非协议事件正文。
/// active 失效或令牌需刷新时正常退出，关闭码决定重试及是否清除恢复信息。
fn drive_gateway<S: std::io::Read + std::io::Write>(
    socket: &mut tungstenite::WebSocket<S>,
    token: &str,
    lifetime: Duration,
    resume: &mut Option<Resume>,
    active: impl Fn() -> bool,
    mut on_ready: impl FnMut(),
) -> Result<(), DeliveryError> {
    let started = Instant::now();
    let mut protocol = Protocol::new(resume.clone());
    while active() {
        let elapsed = started.elapsed();
        if elapsed >= lifetime {
            return Ok(());
        } // Refresh token and reconnect before expiry.
        if let Some(payload) = protocol.tick(elapsed)? {
            socket
                .send(Message::Text(payload.to_string().into()))
                .map_err(|_| failure("QQ 心跳发送失败，正在重新连接"))?;
        }
        let message = socket.read();
        if !active() {
            return Ok(());
        }
        match message {
            Ok(Message::Text(text)) => {
                let value: Value =
                    serde_json::from_str(&text).map_err(|_| failure("QQ 网关返回了无效响应"))?;
                let result = protocol.receive(&value, started.elapsed(), token);
                *resume = protocol.resume.clone();
                let effects = result?;
                for effect in effects {
                    if !active() {
                        return Ok(());
                    }
                    match effect {
                        Effect::Send(payload) => socket
                            .send(Message::Text(payload.to_string().into()))
                            .map_err(|_| failure("QQ 连接数据发送失败，正在重新连接"))?,
                        Effect::Ready => on_ready(),
                    }
                }
                // All non-protocol events are discarded, including message bodies.
            }
            Ok(Message::Close(frame)) => {
                let code = frame.map(|f| u16::from(f.code)).unwrap_or(1006);
                if matches!(code, 4006 | 4007) {
                    *resume = None;
                }
                return Err(DeliveryError {
                    message: format!(
                        "QQ 网关连接已关闭（代码 {code}），请检查机器人状态或重试连接"
                    ),
                    retryable: !matches!(code, 4001 | 4002 | 4010..=4014 | 4914 | 4915),
                });
            }
            Ok(Message::Ping(_)) => {
                socket
                    .flush()
                    .map_err(|_| failure("QQ 连接已中断，正在重新连接"))?;
            }
            Ok(_) => {}
            Err(tungstenite::Error::Io(e))
                if matches!(
                    e.kind(),
                    std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut
                ) => {}
            Err(_) => return Err(failure("QQ 连接已中断，正在重新连接")),
        }
    }
    // Drop the old socket on pause, unbind, replacement or explicit retry.
    Ok(())
}

#[derive(Clone)]
struct Resume {
    id: String,
    seq: Option<i64>,
}
struct Protocol {
    hello: bool,
    ready: bool,
    interval: Duration,
    next_heartbeat: Duration,
    awaiting_ack: bool,
    ack_deadline: Duration,
    resume: Option<Resume>,
    seq: Option<i64>,
}
enum Effect {
    Send(Value),
    Ready,
}

impl Protocol {
    /// 从可选恢复信息初始化协议状态，等待 HELLO 后选择鉴权或恢复会话。
    fn new(resume: Option<Resume>) -> Self {
        Self {
            seq: resume.as_ref().and_then(|r| r.seq),
            resume,
            hello: false,
            ready: false,
            interval: Duration::from_secs(30),
            next_heartbeat: Duration::from_secs(30),
            awaiting_ack: false,
            ack_deadline: Duration::ZERO,
        }
    }

    /// 按连接内经过时长检查上线与 ACK 截止时间，到期生成携带序列号的心跳。
    fn tick(&mut self, now: Duration) -> Result<Option<Value>, DeliveryError> {
        if !self.ready && now >= Duration::from_secs(30) {
            return Err(failure("QQ 上线确认超时，正在重新连接；请保持程序运行"));
        }
        if self.awaiting_ack && now >= self.ack_deadline {
            return Err(failure("QQ 心跳响应超时，正在重新连接"));
        }
        if self.hello && now >= self.next_heartbeat && !self.awaiting_ack {
            self.next_heartbeat = now + self.interval;
            self.awaiting_ack = true;
            self.ack_deadline = now + self.interval;
            return Ok(Some(json!({"op":1,"d":self.seq})));
        }
        Ok(None)
    }

    /// 解析网关操作码并产生发送或上线效果，单调更新序列号与可恢复会话。
    /// 校验 HELLO 顺序及心跳参数，失效会话按服务端标记决定是否保留恢复信息。
    fn receive(
        &mut self,
        payload: &Value,
        now: Duration,
        token: &str,
    ) -> Result<Vec<Effect>, DeliveryError> {
        let mut effects = Vec::new();
        match payload["op"].as_u64() {
            Some(10) => {
                if self.hello {
                    return Err(failure("QQ 网关返回了无效响应"));
                }
                let ms = payload["d"]["heartbeat_interval"]
                    .as_u64()
                    .filter(|ms| (1000..=300000).contains(ms))
                    .ok_or_else(|| failure("QQ 网关心跳参数无效"))?;
                self.hello = true;
                self.interval = Duration::from_millis(ms * 4 / 5);
                self.next_heartbeat = now + self.interval;
                let auth = format!("QQBot {token}");
                let identify =
                    if let Some(resume) = self.resume.as_ref().filter(|r| r.seq.is_some()) {
                        json!({"op":6,"d":{"token":auth,"session_id":resume.id,"seq":resume.seq}})
                    } else {
                        json!({"op":2,"d":{"token":auth,"intents":1_u32 << 25,"shard":[0,1],
                        "properties":{"$os":"windows","$browser":"Zhexii","$device":"Zhexii"}}})
                    };
                effects.push(Effect::Send(identify));
            }
            Some(0) => {
                if !self.hello {
                    return Err(failure("QQ 网关返回了无效响应"));
                }
                if let Some(seq) = payload["s"].as_i64() {
                    self.seq = Some(self.seq.map_or(seq, |s| s.max(seq)));
                }
                match payload["t"].as_str() {
                    Some("READY") => {
                        let id = payload["d"]["session_id"]
                            .as_str()
                            .filter(|s| !s.is_empty() && s.len() <= 4096)
                            .ok_or_else(|| failure("QQ 上线确认缺少会话信息"))?;
                        self.resume = Some(Resume {
                            id: id.into(),
                            seq: self.seq,
                        });
                        self.ready = true;
                        effects.push(Effect::Ready);
                    }
                    Some("RESUMED") if self.resume.is_some() => {
                        self.ready = true;
                        effects.push(Effect::Ready);
                    }
                    _ => {}
                }
                if let Some(resume) = self.resume.as_mut() {
                    resume.seq = self.seq;
                }
            }
            Some(11) => {
                self.awaiting_ack = false;
            }
            Some(1) if self.hello => {
                // A server-requested heartbeat does not postpone the ACK deadline.
                if !self.awaiting_ack {
                    self.ack_deadline = now + self.interval;
                }
                self.awaiting_ack = true;
                effects.push(Effect::Send(json!({"op":1,"d":self.seq})));
            }
            Some(7) => return Err(failure("QQ 服务要求重新连接")),
            Some(9) => {
                if payload["d"].as_bool() != Some(true) {
                    self.resume = None;
                }
                return Err(failure("QQ 连接会话已失效，正在重新连接"));
            }
            _ => {}
        }
        Ok(effects)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    /// 给协议注入合成 HELLO，返回鉴权效果，避免测试依赖真实网关。
    fn hello(protocol: &mut Protocol) -> Vec<Effect> {
        protocol
            .receive(
                &json!({"op":10,"d":{"heartbeat_interval":10000}}),
                Duration::ZERO,
                "synthetic",
            )
            .unwrap()
    }
    #[test]
    /// 验证 HELLO 仅触发鉴权，READY 才上线，并检查心跳、ACK 与超时重连。
    fn hello_identifies_but_only_ready_means_online() {
        let mut p = Protocol::new(None);
        let effects = hello(&mut p);
        let Effect::Send(auth) = &effects[0] else {
            panic!("identify expected")
        };
        assert_eq!(auth["op"], 2);
        assert_eq!(auth["d"]["token"], "QQBot synthetic");
        assert!(!p.ready);
        assert!(p
            .receive(
                &json!({"op":0,"t":"READY","s":7,"d":{"session_id":"synthetic-session"}}),
                Duration::from_secs(1),
                "synthetic"
            )
            .unwrap()
            .iter()
            .any(|e| matches!(e, Effect::Ready)));
        assert!(p.ready);
        assert_eq!(
            p.tick(Duration::from_secs(8)).unwrap().unwrap(),
            json!({"op":1,"d":7})
        );
        p.receive(&json!({"op":11}), Duration::from_secs(9), "synthetic")
            .unwrap();
        assert!(p.tick(Duration::from_secs(16)).unwrap().is_some());
        assert!(p.tick(Duration::from_secs(24)).unwrap_err().retryable);
    }
    #[test]
    /// 验证缺少 HELLO、READY 或会话信息时会失败，不会永久等待上线。
    fn missing_hello_or_ready_times_out_instead_of_hanging() {
        let mut p = Protocol::new(None);
        assert!(p.tick(Duration::from_secs(30)).is_err());
        hello(&mut p);
        assert!(p.tick(Duration::from_secs(30)).is_err());
        assert!(p
            .receive(
                &json!({"op":0,"t":"READY","d":{}}),
                Duration::from_secs(1),
                "synthetic"
            )
            .is_err());
    }
    #[test]
    /// 验证服务器请求的心跳有独立 ACK 截止时间，确认后恢复定时心跳。
    fn server_heartbeat_has_its_own_ack_deadline() {
        let mut p = Protocol::new(None);
        hello(&mut p);
        p.receive(&json!({"op":1}), Duration::from_millis(7900), "synthetic")
            .unwrap();
        assert!(p.tick(Duration::from_secs(8)).unwrap().is_none());
        p.receive(&json!({"op":11}), Duration::from_millis(8100), "synthetic")
            .unwrap();
        assert!(p.tick(Duration::from_secs(9)).unwrap().is_some());
        assert!(p.tick(Duration::from_secs(17)).is_err());
    }
    #[test]
    /// 验证重连携带恢复序列号，普通重连保留会话，明确失效后重新鉴权。
    fn reconnect_resumes_sequence_and_invalid_session_reidentifies() {
        let mut p = Protocol::new(Some(Resume {
            id: "synthetic-session".into(),
            seq: Some(12),
        }));
        let Effect::Send(auth) = &hello(&mut p)[0] else {
            panic!("resume expected")
        };
        assert_eq!(auth["op"], 6);
        assert_eq!(auth["d"]["seq"], 12);
        p.receive(
            &json!({"op":0,"t":"RESUMED","s":13}),
            Duration::from_secs(1),
            "synthetic",
        )
        .unwrap();
        assert!(p.ready);
        assert_eq!(p.resume.as_ref().unwrap().seq, Some(13));
        assert!(p
            .receive(&json!({"op":7}), Duration::from_secs(2), "synthetic")
            .is_err());
        assert!(p.resume.is_some());
        assert!(p
            .receive(
                &json!({"op":9,"d":false}),
                Duration::from_secs(2),
                "synthetic"
            )
            .is_err());
        let mut next = Protocol::new(p.resume);
        let Effect::Send(auth) = &hello(&mut next)[0] else {
            panic!("identify expected")
        };
        assert_eq!(auth["op"], 2);
    }
    #[test]
    /// 验证官方安全网关可通过，明文、伪装域名、非标准端口及用户信息被拒绝。
    fn gateway_rejects_insecure_or_unofficial_destinations() {
        assert!(validate_gateway("wss://api.sgroup.qq.com/websocket/").is_ok());
        for url in [
            "ws://api.sgroup.qq.com/",
            "wss://qq.com.evil.example/",
            "wss://api.sgroup.qq.com:444/",
        ] {
            assert!(validate_gateway(url).is_err());
        }
        assert!(validate_gateway(&["wss://user", "api.sgroup.qq.com/"].join("@")).is_err());
    }
    #[test]
    /// 验证强制重试、换号及暂停推进代次，旧线程不能覆盖新状态或附加旧错误。
    fn replacement_pause_and_retry_discard_old_online_and_error_results() {
        let account = Account {
            enabled: true,
            channel: "qq".into(),
            app_id: "synthetic".into(),
            app_secret: "synthetic".into(),
            recipient: "synthetic".into(),
            lark: false,
            endpoint: String::new(),
            options: BTreeMap::new(),
        };
        let mut state = Control::default();
        assert!(state.configure(Some(account.clone()), false));
        let old = state.generation;
        state.publish(old, "connected", None);
        assert_eq!(state.status.state, "connected");
        assert!(!state.configure(Some(account.clone()), false));
        assert!(state.configure(Some(account.clone()), true));
        state.publish(old, "connected", None);
        assert_eq!(state.status.state, "connecting");
        let mut replacement = account;
        replacement.recipient = "different-synthetic-recipient".into();
        let retry = state.generation;
        assert!(state.configure(Some(replacement), false));
        state.publish(retry, "error", Some("old error".into()));
        assert!(state.status.error.is_none());
        let previous = state.generation;
        assert!(state.configure(None, false));
        state.publish(previous, "connected", None);
        assert_eq!(state.status.state, "idle");
    }
    #[test]
    /// 验证 QQ 暂停或替换仅改变自身代次，不影响微信的有效性及连接状态。
    fn pausing_or_replacing_qq_does_not_change_wechat_generation_or_status() {
        let qq = ChannelControl::default();
        let wechat = ChannelControl::default();
        let account = |channel: &str| Account {
            enabled: true,
            channel: channel.into(),
            app_id: "synthetic".into(),
            app_secret: "synthetic".into(),
            recipient: "synthetic".into(),
            lark: false,
            endpoint: String::new(),
            options: BTreeMap::new(),
        };
        let qq_generation = {
            let mut state = qq.state.lock().unwrap();
            state.configure(Some(account("qq")), false);
            state.generation
        };
        let wechat_generation = {
            let mut state = wechat.state.lock().unwrap();
            state.configure(Some(account("wechat")), false);
            state.generation
        };
        publish(&qq, qq_generation, "connected", None);
        publish(&wechat, wechat_generation, "connected", None);
        assert!(current(&qq, qq_generation));
        assert!(current(&wechat, wechat_generation));
        {
            let mut state = qq.state.lock().unwrap();
            state.configure(None, false);
        }
        assert!(!current(&qq, qq_generation));
        assert!(current(&wechat, wechat_generation));
        publish(&qq, qq_generation, "connected", None);
        assert_eq!(qq.state.lock().unwrap().status.state, "idle");
        assert_eq!(wechat.state.lock().unwrap().status.state, "connected");
        {
            let mut state = qq.state.lock().unwrap();
            state.configure(Some(account("qq")), true);
        }
        assert!(current(&wechat, wechat_generation));
        publish(&wechat, wechat_generation, "activation", None);
        assert_eq!(wechat.state.lock().unwrap().status.state, "activation");
        assert_eq!(qq.state.lock().unwrap().status.state, "connecting");
    }

    #[test]
    /// 验证一个渠道的代次与唤醒信号无法释放另一渠道的等待线程。
    fn channel_controls_have_independent_wait_signals() {
        let qq = Arc::new(ChannelControl::default());
        let wechat = ChannelControl::default();
        let generation = qq.state.lock().unwrap().generation;
        let (started_tx, started_rx) = std::sync::mpsc::channel();
        let (done_tx, done_rx) = std::sync::mpsc::channel();
        let waiting = qq.clone();
        // 等待线程只监听 QQ 控制器，用完成信号验证微信通知不会跨渠道唤醒。
        let thread = std::thread::spawn(move || {
            started_tx.send(()).unwrap();
            wait(&waiting, generation, None);
            done_tx.send(()).unwrap();
        });
        started_rx.recv_timeout(Duration::from_secs(2)).unwrap();
        // A different channel changing generation and notifying cannot release QQ.
        wechat.state.lock().unwrap().configure(None, true);
        wechat.signal.notify_all();
        assert!(done_rx.recv_timeout(Duration::from_millis(30)).is_err());
        qq.state.lock().unwrap().configure(None, true);
        qq.signal.notify_all();
        done_rx.recv_timeout(Duration::from_secs(2)).unwrap();
        thread.join().unwrap();
    }

    #[test]
    /// 用本机合成 WebSocket 走通鉴权、READY、心跳 ACK 及服务端重连请求。
    fn real_local_websocket_drives_ready_heartbeat_ack_and_reconnect() {
        use std::net::TcpListener;
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        // 本机网关线程核对鉴权及序列号心跳，再发送 ACK 和重连操作码。
        let server = std::thread::spawn(move || {
            let (tcp, _) = listener.accept().unwrap();
            tcp.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
            let mut ws = tungstenite::accept(tcp).unwrap();
            ws.send(Message::Text(
                json!({"op":10,"d":{"heartbeat_interval":1000}})
                    .to_string()
                    .into(),
            ))
            .unwrap();
            let auth: Value = serde_json::from_str(ws.read().unwrap().to_text().unwrap()).unwrap();
            assert_eq!(auth["op"], 2);
            assert_eq!(auth["d"]["token"], "QQBot synthetic");
            ws.send(Message::Text(
                json!({"op":0,"t":"READY","s":42,"d":{"session_id":"synthetic"}})
                    .to_string()
                    .into(),
            ))
            .unwrap();
            let heartbeat: Value =
                serde_json::from_str(ws.read().unwrap().to_text().unwrap()).unwrap();
            assert_eq!(heartbeat, json!({"op":1,"d":42}));
            ws.send(Message::Text(json!({"op":11}).to_string().into()))
                .unwrap();
            ws.send(Message::Text(json!({"op":7}).to_string().into()))
                .unwrap();
        });
        let tcp = TcpStream::connect(address).unwrap();
        tcp.set_read_timeout(Some(Duration::from_millis(100)))
            .unwrap();
        let (mut ws, _) = tungstenite::client(format!("ws://{address}/"), tcp).unwrap();
        let mut resume = None;
        let mut ready = 0;
        let error = drive_gateway(
            &mut ws,
            "synthetic",
            Duration::from_secs(10),
            &mut resume,
            || true,
            || ready += 1,
        )
        .unwrap_err();
        server.join().unwrap();
        assert_eq!(ready, 1);
        assert!(error.retryable);
        assert_eq!(resume.unwrap().seq, Some(42));
    }
}
