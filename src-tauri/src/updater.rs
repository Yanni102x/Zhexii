//! Windows 交互式更新：发布信息和下载地址只来自固定公开仓库。
//! URL 只在当前请求内存中使用；IPC 和安装状态都不保存临时下载 URL。

use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::fs::{File, OpenOptions};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::{ipc::Channel, Manager, Url};
use uuid::Uuid;

#[path = "updater_signature.rs"]
mod updater_signature;
use updater_signature::{
    reverify_update, verify_update_metadata, VerifiedUpdate, MAX_UPDATE_METADATA,
    UPDATE_SIGNATURE_SIZE,
};

const MAX_JSON: u64 = 1024 * 1024;
const MAX_SUMS: u64 = 64 * 1024;
const MAX_EXE: u64 = 256 * 1024 * 1024;
const MAX_REDIRECTS: usize = 5;
const META_TIMEOUT: Duration = Duration::from_secs(30);
const CHECK_TIMEOUT: Duration = Duration::from_secs(90);
const DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(15 * 60);
const CANCELLED: &str = "更新下载已取消";
const UNSUPPORTED: &str = "此平台不支持安装更新；目前仅支持 Windows x64 安装包";

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
pub enum UpdateSource {
    #[serde(rename = "origin", alias = "github")]
    Github,
    #[serde(rename = "mirror", alias = "gitee")]
    Gitee,
}

impl UpdateSource {
    /// 固定仓库 API；源参数只能选择枚举，不能指定 URL、路径或凭据。
    fn repository_api(self) -> &'static str {
        match self {
            Self::Github => "https://api.github.com/repos/Yanni102x/Zhexii",
            Self::Gitee => "https://gitee.com/api/v5/repos/yanni102x/zhexii",
        }
    }

    /// 返回仓库公开标识，用于确认 latest 的 404 确实来自可达仓库。
    fn repository_name(self) -> &'static str {
        match self {
            Self::Github => "Yanni102x/Zhexii",
            Self::Gitee => "yanni102x/zhexii",
        }
    }

    /// 返回固定提供方和仓库名，仅用于不含凭据的更新检查提示。
    fn repository_label(self) -> String {
        let provider = match self {
            Self::Github => "GitHub",
            Self::Gitee => "Gitee",
        };
        format!("{provider} {}", self.repository_name())
    }

    /// 发布页由已校验标签构造，不把 API 中的临时 URL 或查询令牌交给前端。
    fn release_url(self, tag: &str) -> String {
        match self {
            Self::Github => format!("https://github.com/Yanni102x/Zhexii/releases/tag/{tag}"),
            Self::Gitee => format!("https://gitee.com/yanni102x/zhexii/releases/tag/{tag}"),
        }
    }
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Release {
    pub version: String,
    pub notes: Vec<String>,
    pub release_url: String,
    pub asset_name: String,
    pub size: Option<u64>,
    pub sha256: String,
}

#[derive(Clone, Copy, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DownloadProgress {
    pub downloaded: u64,
    pub total: Option<u64>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadReceipt {
    pub token: String,
    pub version: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
struct StableVersion([u32; 3]);

impl StableVersion {
    /// 仅接受无前导零、每段最多九位的三段数字版本，不接受预发布和构建后缀。
    fn parse(value: &str) -> Result<Self, String> {
        let parts: Vec<_> = value.split('.').collect();
        if parts.len() != 3 {
            return Err("版本号必须是稳定的三段数字 SemVer".into());
        }
        let mut numbers = [0; 3];
        for (index, part) in parts.into_iter().enumerate() {
            if part.is_empty()
                || part.len() > 9
                || !part.bytes().all(|b| b.is_ascii_digit())
                || (part.len() > 1 && part.starts_with('0'))
            {
                return Err("版本号必须是无前导零且每段最多九位的三段数字".into());
            }
            numbers[index] = part.parse().map_err(|_| "版本号超出范围")?;
        }
        Ok(Self(numbers))
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum OperationKind {
    Check,
    Download,
    Install,
}

struct ActiveOperation {
    id: Uuid,
    kind: OperationKind,
    cancel: Arc<AtomicBool>,
}

/// 仅保存本进程创建的缓存文件；失败、取消、令牌失效时只清理这一文件。
struct CachedFile {
    path: PathBuf,
}

impl Drop for CachedFile {
    /// 不扫描缓存目录，也不删除其他任务、旧进程或用户放入的文件。
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.path);
    }
}

struct VerifiedInstaller {
    cache: CachedFile,
    update: VerifiedUpdate,
}

struct ReadyInstaller<T = VerifiedInstaller> {
    token: String,
    installer: T,
}

/// 在纯内存槽中消费令牌；泛型使令牌生命周期可脱离文件系统单独验证。
fn consume_install_token<T>(
    ready: &mut Option<ReadyInstaller<T>>,
    token: &str,
) -> Result<T, String> {
    if !valid_token(token) || !ready.as_ref().is_some_and(|ready| ready.token == token) {
        return Err("安装令牌无效或已失效，请重新下载更新".into());
    }
    ready
        .take()
        .map(|ready| ready.installer)
        .ok_or_else(|| "安装令牌已失效".into())
}

/// 调用方持有状态锁时完成最后一次身份、操作类型和取消确认。
fn ensure_publishable(active: Option<&ActiveOperation>, id: Uuid) -> Result<(), String> {
    let active = active.ok_or("更新操作已失效")?;
    if active.id != id || active.kind != OperationKind::Download {
        return Err("更新操作已失效".into());
    }
    if active.cancel.load(Ordering::SeqCst) {
        return Err(CANCELLED.into());
    }
    Ok(())
}

#[derive(Default)]
struct UpdaterInner {
    active: Option<ActiveOperation>,
    ready: Option<ReadyInstaller>,
}

/// 操作互斥锁只保护内存状态；网络、哈希计算和进程等待均在锁外执行。
#[derive(Clone, Default)]
pub struct UpdaterState {
    inner: Arc<Mutex<UpdaterInner>>,
}

struct OperationGuard {
    state: UpdaterState,
    id: Uuid,
    cancel: Arc<AtomicBool>,
}

impl Drop for OperationGuard {
    /// 正常返回、错误和 panic 都释放本操作；不会误释放后续操作的锁。
    fn drop(&mut self) {
        let mut inner = self.state.inner.lock().unwrap_or_else(|e| e.into_inner());
        if inner
            .active
            .as_ref()
            .is_some_and(|active| active.id == self.id)
        {
            inner.active = None;
        }
    }
}

impl UpdaterState {
    /// 在进入线程池前占用操作槽，使排队中的下载也可取消，且拒绝并发更新操作。
    fn begin(&self, kind: OperationKind) -> Result<OperationGuard, String> {
        let mut inner = self
            .inner
            .lock()
            .map_err(|_| "更新状态不可用，请重启应用")?;
        if inner.active.is_some() {
            return Err("已有更新操作正在进行，请稍后重试".into());
        }
        let previous = if kind == OperationKind::Download {
            inner.ready.take()
        } else {
            None
        };
        let operation = self.reserve(&mut inner, kind);
        drop(inner);
        drop(previous);
        Ok(operation)
    }

    /// 调用方已持有状态锁；建立操作身份和独立的取消原子量。
    fn reserve(&self, inner: &mut UpdaterInner, kind: OperationKind) -> OperationGuard {
        let id = Uuid::new_v4();
        let cancel = Arc::new(AtomicBool::new(false));
        inner.active = Some(ActiveOperation {
            id,
            kind,
            cancel: cancel.clone(),
        });
        OperationGuard {
            state: self.clone(),
            id,
            cancel,
        }
    }

    /// 与令牌发布共用状态锁；取消当前下载并撤销已就绪令牌，不影响正在运行的安装器。
    fn cancel_download(&self) -> Result<(), String> {
        let mut inner = self
            .inner
            .lock()
            .map_err(|_| "更新状态不可用，请重启应用")?;
        if let Some(active) = inner
            .active
            .as_ref()
            .filter(|a| a.kind == OperationKind::Download)
        {
            active.cancel.store(true, Ordering::SeqCst);
        }
        let previous = inner.ready.take();
        drop(inner);
        drop(previous);
        Ok(())
    }

    /// 文件验证且操作仍有效后发布不可猜令牌，旧令牌不能随新下载继续使用。
    fn publish(
        &self,
        operation: &OperationGuard,
        installer: VerifiedInstaller,
    ) -> Result<DownloadReceipt, String> {
        let mut inner = self
            .inner
            .lock()
            .map_err(|_| "更新状态不可用，请重启应用")?;
        ensure_publishable(inner.active.as_ref(), operation.id)?;
        let token = Uuid::new_v4().to_string();
        let receipt = DownloadReceipt {
            token: token.clone(),
            version: installer.update.version.clone(),
        };
        let previous = inner.ready.replace(ReadyInstaller { token, installer });
        inner.active = None;
        drop(inner);
        drop(previous);
        Ok(receipt)
    }

    /// 令牌严格匹配内存记录并只消费一次；非法令牌不能撤销有效下载。
    fn take_for_install(&self, token: &str) -> Result<(OperationGuard, VerifiedInstaller), String> {
        if !valid_token(token) {
            return Err("安装令牌无效或已失效，请重新下载更新".into());
        }
        let mut inner = self
            .inner
            .lock()
            .map_err(|_| "更新状态不可用，请重启应用")?;
        if inner.active.is_some() {
            return Err("已有更新操作正在进行，请稍后重试".into());
        }
        let installer = consume_install_token(&mut inner.ready, token)?;
        let operation = self.reserve(&mut inner, OperationKind::Install);
        Ok((operation, installer))
    }
}

/// 只允许规范的小写 UUID v4，路径、URL、其他 UUID 格式和旧令牌均不被接受。
fn valid_token(value: &str) -> bool {
    value.len() == 36
        && Uuid::parse_str(value)
            .is_ok_and(|id| id.get_version_num() == 4 && id.to_string() == value)
}

struct Control {
    cancel: Arc<AtomicBool>,
    deadline: Instant,
}

impl Control {
    /// 每个操作独立计算总期限，重定向和分块读取不能重置这个期限。
    fn new(cancel: Arc<AtomicBool>, timeout: Duration) -> Self {
        Self {
            cancel,
            deadline: Instant::now() + timeout,
        }
    }

    /// 在网络跳转、文件读写和进度回调边界检查取消和总超时。
    fn check(&self) -> Result<(), String> {
        if self.cancel.load(Ordering::SeqCst) {
            return Err(CANCELLED.into());
        }
        if Instant::now() >= self.deadline {
            return Err("更新操作超时，请重试或切换更新源".into());
        }
        Ok(())
    }

    /// 为当前 HTTP 请求保留剩余预算，避免每一跳各自消耗完整总超时。
    fn request_timeout(&self, maximum: Duration) -> Result<Duration, String> {
        self.check()?;
        Ok(self
            .deadline
            .saturating_duration_since(Instant::now())
            .min(maximum))
    }
}

/// 限制 HTTPS、显式可信主机、443 端口及无用户信息；不接受任意子域或 IP。
fn validate_url(source: UpdateSource, value: &str) -> Result<Url, String> {
    if value.len() > 8192
        || value.contains('\\')
        || value.chars().any(|c| c.is_control() || c.is_whitespace())
        || value.split_once("://").is_none_or(|(_, rest)| {
            rest.split(['/', '?', '#'])
                .next()
                .is_none_or(|authority| authority.contains('@'))
        })
    {
        return Err("更新地址不符合安全限制".into());
    }
    let url = Url::parse(value).map_err(|_| "更新地址无效")?;
    let allowed = match source {
        UpdateSource::Github => matches!(
            url.host_str(),
            Some(
                "api.github.com"
                    | "github.com"
                    | "objects.githubusercontent.com"
                    | "release-assets.githubusercontent.com"
            )
        ),
        // 不放行 *.gitee.com、通用对象存储或第三方镜像；新附件域需经过代码审查。
        UpdateSource::Gitee => matches!(url.host_str(), Some("gitee.com" | "files.gitee.com")),
    };
    if url.scheme() != "https"
        || !allowed
        || !url.username().is_empty()
        || url.password().is_some()
        || url.port().is_some_and(|port| port != 443)
        || url.fragment().is_some()
    {
        return Err("更新地址不属于受信任的 HTTPS 发布源".into());
    }
    Ok(url)
}

/// 手工解析相对跳转，并在发送下一次请求前重新执行同一来源的白名单检查。
fn redirect_url(
    source: UpdateSource,
    current: &Url,
    location: &str,
    completed_hops: usize,
) -> Result<Url, String> {
    if completed_hops >= MAX_REDIRECTS {
        return Err("更新源重定向次数过多".into());
    }
    if location.is_empty()
        || location.len() > 8192
        || location.contains('\\')
        || location
            .chars()
            .any(|c| c.is_control() || c.is_whitespace())
    {
        return Err("更新源返回了不安全的重定向".into());
    }
    let next = current
        .join(location)
        .map_err(|_| "更新源返回了无效重定向")?;
    // 原始 Location 也需校验，以拒绝 URL 解析器可能规范化掉的空用户信息。
    if location.contains("://") || location.starts_with("//") {
        let absolute = if location.starts_with("//") {
            format!("https:{location}")
        } else {
            location.to_owned()
        };
        validate_url(source, &absolute)?;
    }
    validate_url(source, next.as_str())
}

/// 禁止自动重定向和环境代理；仅访问公开 API，不读取或发送用户凭据。
fn http_agent() -> ureq::Agent {
    ureq::AgentBuilder::new()
        .redirects(0)
        .try_proxy_from_env(false)
        .timeout_connect(Duration::from_secs(10))
        .timeout_read(Duration::from_secs(15))
        .timeout_write(Duration::from_secs(15))
        .user_agent("Zhexii-Updater")
        .build()
}

/// 最多五次跳转；所有底层错误都转换为固定消息，不泄露签名 URL、查询令牌或正文。
fn request(
    agent: &ureq::Agent,
    source: UpdateSource,
    address: &str,
    accept: &str,
    timeout: Duration,
    control: &Control,
) -> Result<ureq::Response, String> {
    let mut url = validate_url(source, address)?;
    for hop in 0..=MAX_REDIRECTS {
        let response = match agent
            .get(url.as_str())
            .set("Accept", accept)
            .set("Accept-Encoding", "identity")
            .timeout(control.request_timeout(timeout)?)
            .call()
        {
            Ok(response) | Err(ureq::Error::Status(_, response)) => response,
            Err(_) => return Err("无法连接公开更新源，请检查网络或切换更新源".into()),
        };
        control.check()?;
        if matches!(response.status(), 301 | 302 | 303 | 307 | 308) {
            let location = response
                .header("Location")
                .ok_or("更新源重定向缺少目标地址")?;
            url = redirect_url(source, &url, location, hop)?;
            continue;
        }
        return Ok(response);
    }
    Err("更新源重定向次数过多".into())
}

/// 声明长度可以缺省，但不能畸形、超限或与后续实际长度不符。
fn declared_size(value: Option<&str>, maximum: u64) -> Result<Option<u64>, String> {
    let Some(value) = value else { return Ok(None) };
    if value.is_empty() || !value.bytes().all(|b| b.is_ascii_digit()) {
        return Err("更新响应长度无效".into());
    }
    let size: u64 = value.parse().map_err(|_| "更新响应长度无效")?;
    if size > maximum {
        return Err("更新响应超过允许的大小".into());
    }
    Ok(Some(size))
}

/// 要求服务器遵守 identity 编码，避免解压长度、进度和原始文件长度之间的歧义。
fn response_size(response: &ureq::Response, maximum: u64) -> Result<Option<u64>, String> {
    if response
        .header("Content-Encoding")
        .is_some_and(|encoding| !encoding.eq_ignore_ascii_case("identity"))
    {
        return Err("更新源返回了不受支持的内容编码".into());
    }
    if response.all("Content-Length").len() > 1 {
        return Err("更新源返回了重复的响应长度".into());
    }
    declared_size(response.header("Content-Length"), maximum)
}

/// 有界读取元数据；未知长度和分块响应同样受大小、取消和总期限约束。
fn read_limited<R: Read>(
    mut reader: R,
    maximum: u64,
    control: &Control,
) -> Result<Vec<u8>, String> {
    let mut bytes = Vec::new();
    let mut buffer = [0; 8192];
    loop {
        control.check()?;
        let count = reader.read(&mut buffer).map_err(|_| "无法读取更新响应")?;
        control.check()?;
        if count == 0 {
            return Ok(bytes);
        }
        if bytes.len() as u64 + count as u64 > maximum {
            return Err("更新响应超过允许的大小".into());
        }
        bytes.extend_from_slice(&buffer[..count]);
    }
}

/// 在解析 JSON 或校验清单前验证状态、编码、声明长度和实际读取长度。
fn response_bytes(
    response: ureq::Response,
    maximum: u64,
    control: &Control,
) -> Result<Vec<u8>, String> {
    if response.status() != 200 {
        return Err(format!(
            "公开更新源返回 HTTP {}，请重试或切换更新源",
            response.status()
        ));
    }
    let length = response_size(&response, maximum)?;
    let bytes = read_limited(response.into_reader(), maximum, control)?;
    if length.is_some_and(|length| length != bytes.len() as u64) {
        return Err("更新响应长度与声明不符".into());
    }
    Ok(bytes)
}

/// JSON 上限独立于资产下载上限，解析错误不包含服务器正文或 URL。
fn response_json(response: ureq::Response, control: &Control) -> Result<Value, String> {
    let bytes = response_bytes(response, MAX_JSON, control)?;
    serde_json::from_slice(&bytes).map_err(|_| "公开更新源返回了无效 JSON".into())
}

/// 必须确认返回的是指定公开仓库，不能把登录页、错误对象或其他仓库当作可达。
fn expected_repository(source: UpdateSource, value: &Value) -> bool {
    value.is_object()
        && value
            .get("full_name")
            .and_then(Value::as_str)
            .is_some_and(|name| name.eq_ignore_ascii_case(source.repository_name()))
}

/// latest 返回 404 后区分仓库缺失、访问受限和响应异常；不把不可确认的仓库报告成“无更新”。
fn confirm_public_repository(
    source: UpdateSource,
    response: ureq::Response,
    control: &Control,
) -> Result<(), String> {
    control.check()?;
    let repository = source.repository_label();
    match response.status() {
        200 => {}
        404 => return Err(format!(
            "更新仓库 {repository} 返回 HTTP 404，可能尚未公开、已迁移或地址有误。请发布者确认地址和公开状态，或切换更新来源。"
        )),
        401 | 403 => return Err(format!(
            "更新仓库 {repository} 拒绝或限制匿名访问（HTTP {}），请稍后重试或切换更新来源；发布者需确认仓库允许公开访问。",
            response.status()
        )),
        429 => return Err(format!(
            "更新仓库 {repository} 请求过于频繁（HTTP 429），请稍后重试或切换更新来源。"
        )),
        status => return Err(format!(
            "更新仓库 {repository} 返回 HTTP {status}，暂时无法检查更新，请稍后重试或切换更新来源。"
        )),
    }
    let document = response_json(response, control)
        .map_err(|error| format!("更新仓库 {repository} 的响应无法验证：{error}"))?;
    if !expected_repository(source, &document) {
        return Err(format!(
            "更新仓库 {repository} 返回的仓库身份不符，请发布者核对公开仓库地址。"
        ));
    }
    Ok(())
}

/// latest 404 只有在仓库 API 可达且身份正确时才代表“尚无发布”。
fn latest_document(
    agent: &ureq::Agent,
    source: UpdateSource,
    control: &Control,
) -> Result<Option<Value>, String> {
    let address = format!("{}/releases/latest", source.repository_api());
    let response = request(
        agent,
        source,
        &address,
        "application/json",
        META_TIMEOUT,
        control,
    )?;
    if response.status() != 404 {
        return response_json(response, control).map(Some);
    }
    drop(response);
    let repository = request(
        agent,
        source,
        source.repository_api(),
        "application/json",
        META_TIMEOUT,
        control,
    )?;
    confirm_public_repository(source, repository, control)?;
    Ok(None)
}

#[derive(Clone)]
struct RemoteAsset {
    name: String,
    url: String,
    size: Option<u64>,
}

struct ReleaseCandidate {
    version: String,
    tag: String,
    notes: Vec<String>,
    installer: RemoteAsset,
    digest: Option<[u8; 32]>,
    metadata: RemoteAsset,
    signature: RemoteAsset,
}

struct ResolvedRelease {
    release: Release,
    url: String,
    update: VerifiedUpdate,
}

/// 严格解析十六进制 SHA-256，既不接受裸 URL，也不接受截断或多余字符。
fn parse_sha256(value: &str) -> Result<[u8; 32], String> {
    if value.len() != 64 || !value.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err("发布 SHA-256 校验值无效".into());
    }
    let mut result = [0; 32];
    for (index, byte) in result.iter_mut().enumerate() {
        *byte = u8::from_str_radix(&value[index * 2..index * 2 + 2], 16)
            .map_err(|_| "发布 SHA-256 校验值无效")?;
    }
    Ok(result)
}

/// 对外统一返回小写的 64 位 SHA-256 字符串。
fn sha256_hex(value: &[u8; 32]) -> String {
    value.iter().map(|byte| format!("{byte:02x}")).collect()
}

/// 校验清单必须具名匹配同一发布资产；拒绝缺项、重复项及仅包含裸哈希的清单。
fn checksum_for(bytes: &[u8], asset_name: &str) -> Result<[u8; 32], String> {
    if bytes.len() as u64 > MAX_SUMS {
        return Err("发布校验清单超过 64 KiB".into());
    }
    let text = std::str::from_utf8(bytes).map_err(|_| "发布校验清单不是有效 UTF-8")?;
    let mut found = None;
    for line in text.trim_start_matches('\u{feff}').lines() {
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        if line.len() < 67 || !line.as_bytes()[..64].iter().all(u8::is_ascii_hexdigit) {
            return Err("发布校验清单格式无效".into());
        }
        let hash = parse_sha256(&line[..64])?;
        let remainder = &line[64..];
        let name = remainder
            .strip_prefix("  ")
            .or_else(|| remainder.strip_prefix(" *"))
            .ok_or("发布校验清单格式无效")?;
        let name = name.strip_prefix("./").unwrap_or(name);
        if name == asset_name && found.replace(hash).is_some() {
            return Err("发布校验清单包含重复的安装包记录".into());
        }
    }
    found.ok_or_else(|| "同一发布的校验清单缺少该安装包的 SHA-256，已拒绝下载".into())
}

/// 可选布尔字段允许缺省，但拒绝用字符串伪装 draft/prerelease 标记。
fn release_flag(value: &Value, field: &str) -> Result<bool, String> {
    match value.get(field) {
        None | Some(Value::Null) => Ok(false),
        Some(Value::Bool(flag)) => Ok(*flag),
        _ => Err("发布的稳定性标记无效".into()),
    }
}

/// 仅从该次 release 的资产列表提取文件，且每个下载地址都先经过来源校验。
fn remote_asset(
    source: UpdateSource,
    value: &Value,
    maximum: u64,
    tag: &str,
) -> Result<RemoteAsset, String> {
    let name = value
        .get("name")
        .and_then(Value::as_str)
        .ok_or("发布资产缺少文件名")?;
    let address = value
        .get("browser_download_url")
        .and_then(Value::as_str)
        .or_else(|| {
            (source == UpdateSource::Gitee)
                .then(|| value.get("url").and_then(Value::as_str))
                .flatten()
        })
        .ok_or("发布资产缺少下载地址")?;
    let url = validate_url(source, address)?;
    if source == UpdateSource::Github {
        let expected_path = format!("/Yanni102x/Zhexii/releases/download/{tag}/{name}");
        if url.host_str() != Some("github.com") || url.path() != expected_path {
            return Err("GitHub 资产不属于指定仓库的当前发布".into());
        }
    }
    let size = match value.get("size") {
        None | Some(Value::Null) => None,
        Some(size) => Some(
            size.as_u64()
                .filter(|size| *size > 0 && *size <= maximum)
                .ok_or("发布资产大小无效或超出限制")?,
        ),
    };
    Ok(RemoteAsset {
        name: name.to_owned(),
        url: url.to_string(),
        size,
    })
}

/// 过滤草稿、预发布和非递增版本，再精确选择安装包及必须唯一的两份签名资产。
fn release_candidate(
    source: UpdateSource,
    value: &Value,
    current: StableVersion,
) -> Result<Option<ReleaseCandidate>, String> {
    if !value.is_object() {
        return Err("发布信息不是 JSON 对象".into());
    }
    if release_flag(value, "draft")? || release_flag(value, "prerelease")? {
        return Ok(None);
    }
    let tag = value
        .get("tag_name")
        .and_then(Value::as_str)
        .ok_or("发布信息缺少标签")?;
    let version = tag.strip_prefix('v').unwrap_or(tag);
    let Ok(parsed) = StableVersion::parse(version) else {
        return Ok(None);
    };
    if parsed <= current {
        return Ok(None);
    }
    let assets = match source {
        UpdateSource::Github => value.get("assets").and_then(Value::as_array),
        UpdateSource::Gitee => value.get("assets").and_then(|assets| {
            assets
                .as_array()
                .or_else(|| assets.get("links").and_then(Value::as_array))
        }),
    }
    .ok_or("发布信息缺少资产列表")?;
    if assets.len() > 256 {
        return Err("发布资产数量超出限制".into());
    }
    if assets.iter().any(
        /* 显式开发审阅标记具有否决权，不能混入签名后升级为发布资格。 */
        |asset| asset.get("name").and_then(Value::as_str) == Some("UPDATE-REVIEW-ONLY.txt"),
    ) {
        return Err("开发审阅包不具备更新资格，已拒绝更新".into());
    }
    let allowed = [
        format!("Zhexii_{version}_x64-setup.exe"),
        format!("Zhexii-{version}-windows-x64-setup.exe"),
    ];
    let installers: Vec<_> = assets
        .iter()
        .filter(|asset| {
            asset
                .get("name")
                .and_then(Value::as_str)
                .is_some_and(|name| allowed.iter().any(|allowed| name == allowed))
        })
        .collect();
    if installers.len() != 1 {
        return Err("发布必须包含唯一且名称受支持的 Windows x64 安装包".into());
    }
    let installer = remote_asset(source, installers[0], MAX_EXE, tag)?;
    let digest = match installers[0].get("digest") {
        None | Some(Value::Null) => None,
        Some(Value::String(value)) => Some(parse_sha256(
            value
                .strip_prefix("sha256:")
                .ok_or("资产缺少受支持的 SHA-256 digest")?,
        )?),
        _ => return Err("资产 digest 格式无效".into()),
    };
    // 两个来源均必须有唯一签名资产；API digest 只用于与签名声明交叉检查。
    let metadata_name = format!("Zhexii-{version}-windows-x64-update.json");
    let signature_name = format!("{metadata_name}.sig");
    let metadata = signature_asset(source, assets, &metadata_name, MAX_UPDATE_METADATA, tag)?;
    let signature = signature_asset(source, assets, &signature_name, UPDATE_SIGNATURE_SIZE, tag)?;
    if signature
        .size
        .is_some_and(|size| size != UPDATE_SIGNATURE_SIZE)
    {
        return Err("更新签名资产必须恰好为 64 字节".into());
    }
    let notes = match value.get("body") {
        None | Some(Value::Null) => Vec::new(),
        Some(Value::String(body)) => body
            .lines()
            .map(str::trim)
            .filter(|line| !line.is_empty())
            .map(str::to_owned)
            .collect(),
        _ => return Err("发布说明格式无效".into()),
    };
    Ok(Some(ReleaseCandidate {
        version: version.to_owned(),
        tag: tag.to_owned(),
        notes,
        installer,
        digest,
        metadata,
        signature,
    }))
}

/// 从同一发布精确选择唯一 sidecar，并复用固定来源、大小及 GitHub 路径校验。
fn signature_asset(
    source: UpdateSource,
    assets: &[Value],
    name: &str,
    maximum: u64,
    tag: &str,
) -> Result<RemoteAsset, String> {
    let matches: Vec<_> = assets
        .iter()
        // 只选择冻结名称，不接受近似、路径前缀或其他版本的签名资产。
        .filter(|asset| asset.get("name").and_then(Value::as_str) == Some(name))
        .collect();
    if matches.len() != 1 {
        return Err("同一发布必须包含唯一的更新元数据及分离签名，已拒绝更新".into());
    }
    remote_asset(source, matches[0], maximum, tag)
}

/// 有界下载签名资产，声明与实际长度必须一致，且保留原始字节供验签。
fn signature_bytes(
    agent: &ureq::Agent,
    source: UpdateSource,
    asset: &RemoteAsset,
    maximum: u64,
    control: &Control,
) -> Result<Vec<u8>, String> {
    let response = request(
        agent,
        source,
        &asset.url,
        "application/octet-stream",
        META_TIMEOUT,
        control,
    )?;
    let bytes = response_bytes(response, maximum, control)?;
    if asset.size.is_some_and(|size| size != bytes.len() as u64) {
        return Err("更新签名资产大小与发布声明不符".into());
    }
    Ok(bytes)
}

/// API 的可选大小和 digest 只能与签名一致，不能替换签名提供的授权数据。
fn match_signed_asset(candidate: &ReleaseCandidate, update: &VerifiedUpdate) -> Result<(), String> {
    if candidate
        .installer
        .size
        .is_some_and(|size| size != update.size)
        || candidate
            .digest
            .is_some_and(|digest| digest != update.sha256)
    {
        return Err("发布资产大小或 digest 与独立签名不符".into());
    }
    Ok(())
}

/// 两个来源均下载原始 sidecar 并独立验签；清单或 API digest 不能作为回退信任根。
fn resolve_release(
    agent: &ureq::Agent,
    source: UpdateSource,
    current: StableVersion,
    control: &Control,
) -> Result<Option<ResolvedRelease>, String> {
    let Some(document) = latest_document(agent, source, control)? else {
        return Ok(None);
    };
    let Some(candidate) = release_candidate(source, &document, current)? else {
        return Ok(None);
    };
    let metadata = signature_bytes(
        agent,
        source,
        &candidate.metadata,
        MAX_UPDATE_METADATA,
        control,
    )?;
    let signature = signature_bytes(
        agent,
        source,
        &candidate.signature,
        UPDATE_SIGNATURE_SIZE,
        control,
    )?;
    let update = verify_update_metadata(
        &metadata,
        &signature,
        &candidate.version,
        &candidate.installer.name,
        current,
    )?;
    match_signed_asset(&candidate, &update)?;
    control.check()?;
    Ok(Some(ResolvedRelease {
        release: Release {
            version: candidate.version,
            notes: candidate.notes,
            release_url: source.release_url(&candidate.tag),
            asset_name: candidate.installer.name,
            size: Some(update.size),
            sha256: sha256_hex(&update.sha256),
        },
        url: candidate.installer.url,
        update,
    }))
}

/// 将签名授权大小与 HTTP 大小合并成进度总量，任何不一致都必须拒绝。
fn download_total(asset_size: Option<u64>, http_size: Option<u64>) -> Result<Option<u64>, String> {
    if asset_size
        .into_iter()
        .chain(http_size)
        .any(|size| size == 0 || size > MAX_EXE)
    {
        return Err("安装包大小无效或超过 256 MiB".into());
    }
    if let (Some(asset), Some(http)) = (asset_size, http_size) {
        if asset != http {
            return Err("安装包响应长度与发布声明不符".into());
        }
    }
    Ok(asset_size.or(http_size))
}

/// 流式下载和哈希，未知长度也强制上限；进度回调失败或触发取消会阻止发布令牌。
fn copy_installer<R: Read, W: Write>(
    mut reader: R,
    writer: &mut W,
    total: Option<u64>,
    control: &Control,
    mut progress: impl FnMut(DownloadProgress) -> Result<(), String>,
) -> Result<(u64, [u8; 32]), String> {
    download_total(total, None)?;
    control.check()?;
    progress(DownloadProgress {
        downloaded: 0,
        total,
    })?;
    control.check()?;
    let mut hash = Sha256::new();
    let mut downloaded = 0;
    let mut buffer = [0; 64 * 1024];
    let mut last_progress = Instant::now();
    loop {
        control.check()?;
        let count = reader
            .read(&mut buffer)
            .map_err(|_| "安装包读取失败，请重新下载")?;
        control.check()?;
        if count == 0 {
            break;
        }
        let next = downloaded + count as u64;
        if next > MAX_EXE || total.is_some_and(|total| next > total) {
            return Err("安装包实际大小超过限制或发布声明".into());
        }
        writer
            .write_all(&buffer[..count])
            .map_err(|_| "无法写入更新缓存")?;
        hash.update(&buffer[..count]);
        downloaded = next;
        if last_progress.elapsed() >= Duration::from_millis(100) {
            progress(DownloadProgress { downloaded, total })?;
            control.check()?;
            last_progress = Instant::now();
        }
    }
    if downloaded == 0 || total.is_some_and(|total| downloaded != total) {
        return Err("安装包不完整，实际大小与声明不符".into());
    }
    progress(DownloadProgress { downloaded, total })?;
    control.check()?;
    Ok((downloaded, hash.finalize().into()))
}

/// 只读小端字段；调用点保证切片长度已由完整读取验证。
fn le_u16(bytes: &[u8], offset: usize) -> u16 {
    u16::from_le_bytes([bytes[offset], bytes[offset + 1]])
}

/// 只读小端字段；避免对不可信可执行文件使用结构体强制转换。
fn le_u32(bytes: &[u8], offset: usize) -> u32 {
    u32::from_le_bytes([
        bytes[offset],
        bytes[offset + 1],
        bytes[offset + 2],
        bytes[offset + 3],
    ])
}

/// 验证 DOS/PE、x86/x64 安装 stub、节表及入口范围；目标 x64 由严格资产名和发布哈希约束。
/// NSIS 的 x64 payload 常由 x86/PE32 stub 承载，因此不能要求安装器自身必须为 AMD64。
/// 这里不解析安装器 payload，也不等价于 Authenticode 签名验证。
fn validate_pe<R: Read + Seek>(reader: &mut R, length: u64) -> Result<(), String> {
    let invalid = || "安装包已损坏或不是受支持的 Windows x86/x64 PE 安装程序".to_owned();
    if !(64..=MAX_EXE).contains(&length) {
        return Err(invalid());
    }
    reader.seek(SeekFrom::Start(0)).map_err(|_| invalid())?;
    let mut dos = [0; 64];
    reader.read_exact(&mut dos).map_err(|_| invalid())?;
    if &dos[..2] != b"MZ" {
        return Err(invalid());
    }
    let pe_offset = le_u32(&dos, 60) as u64;
    if pe_offset < 64 || pe_offset + 24 > length {
        return Err(invalid());
    }
    reader
        .seek(SeekFrom::Start(pe_offset))
        .map_err(|_| invalid())?;
    let mut coff = [0; 24];
    reader.read_exact(&mut coff).map_err(|_| invalid())?;
    let (magic, minimum_optional, directories_offset) = match le_u16(&coff, 4) {
        0x8664 => (0x020b, 112, 108),
        0x014c => (0x010b, 96, 92),
        _ => return Err(invalid()),
    };
    let sections = le_u16(&coff, 6) as u64;
    let optional_size = le_u16(&coff, 20) as u64;
    let flags = le_u16(&coff, 22);
    let table_end = pe_offset + 24 + optional_size + sections * 40;
    if &coff[..4] != b"PE\0\0"
        || !(1..=96).contains(&sections)
        || !(minimum_optional..=4096).contains(&optional_size)
        || flags & 0x0002 == 0
        || flags & 0x2000 != 0
        || table_end > length
    {
        return Err(invalid());
    }
    let mut optional = vec![0; optional_size as usize];
    reader.read_exact(&mut optional).map_err(|_| invalid())?;
    let entry = le_u32(&optional, 16) as u64;
    let image_size = le_u32(&optional, 56) as u64;
    let headers_size = le_u32(&optional, 60) as u64;
    let directories = le_u32(&optional, directories_offset) as u64;
    if le_u16(&optional, 0) != magic
        || directories > 16
        || minimum_optional + directories * 8 > optional_size
        || headers_size < table_end
        || headers_size > length
        || entry == 0
        || entry >= image_size
    {
        return Err(invalid());
    }
    let mut executable_entry = false;
    for _ in 0..sections {
        let mut section = [0; 40];
        reader.read_exact(&mut section).map_err(|_| invalid())?;
        let virtual_size = le_u32(&section, 8) as u64;
        let virtual_start = le_u32(&section, 12) as u64;
        let raw_size = le_u32(&section, 16) as u64;
        let raw_start = le_u32(&section, 20) as u64;
        let virtual_end = virtual_start + virtual_size.max(raw_size);
        if (raw_size > 0 && (raw_start < headers_size || raw_start + raw_size > length))
            || virtual_end > image_size
        {
            return Err(invalid());
        }
        if le_u32(&section, 36) & 0x2000_0000 != 0 && (virtual_start..virtual_end).contains(&entry)
        {
            executable_entry = true;
        }
    }
    if !executable_entry {
        return Err(invalid());
    }
    Ok(())
}

/// 创建后端随机命名文件且不覆盖已有文件；缓存目录不接受前端输入。
fn create_cache_file(directory: &Path) -> Result<(CachedFile, File), String> {
    std::fs::create_dir_all(directory).map_err(|_| "无法创建更新缓存目录")?;
    let path = directory.join(format!("{}.exe", Uuid::new_v4()));
    let mut options = OpenOptions::new();
    options.read(true).write(true).create_new(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        options.share_mode(0);
    }
    let file = options
        .open(&path)
        .map_err(|_| "无法创建专用更新缓存文件")?;
    Ok((CachedFile { path }, file))
}

/// 下载前重新验证签名证据，流式哈希、签名长度和 PE 全部成功后才移交令牌状态。
fn download_verified(
    agent: &ureq::Agent,
    source: UpdateSource,
    resolved: ResolvedRelease,
    directory: &Path,
    current: StableVersion,
    control: &Control,
    progress: impl FnMut(DownloadProgress) -> Result<(), String>,
) -> Result<VerifiedInstaller, String> {
    reverify_update(&resolved.update, current)?;
    let response = request(
        agent,
        source,
        &resolved.url,
        "application/octet-stream",
        DOWNLOAD_TIMEOUT,
        control,
    )?;
    if response.status() != 200 {
        return Err(format!("安装包下载返回 HTTP {}", response.status()));
    }
    let total = download_total(
        Some(resolved.update.size),
        response_size(&response, MAX_EXE)?,
    )?;
    control.check()?;
    let (cache, mut file) = create_cache_file(directory)?;
    // 所有可能失败的文件操作集中在闭包内，先关闭 Windows 句柄，再让缓存守卫清理文件。
    let outcome: Result<u64, String> = (|| {
        let (size, hash) =
            copy_installer(response.into_reader(), &mut file, total, control, progress)?;
        if hash != resolved.update.sha256 {
            return Err("安装包 SHA-256 校验失败，已拒绝更新".into());
        }
        file.flush().map_err(|_| "无法刷新更新缓存")?;
        file.sync_all().map_err(|_| "无法保存更新缓存")?;
        validate_pe(&mut file, size)?;
        control.check()?;
        Ok(size)
    })();
    drop(file);
    outcome?;
    Ok(VerifiedInstaller {
        cache,
        update: resolved.update,
    })
}

/// 安装前在同一个只读句柄上重新验证完整文件，防止下载后被篡改或截断。
fn verify_cached_file<R: Read + Seek>(
    reader: &mut R,
    expected_size: u64,
    expected_sha256: &[u8; 32],
    control: &Control,
) -> Result<(), String> {
    reader
        .seek(SeekFrom::Start(0))
        .map_err(|_| "无法读取待安装更新")?;
    let mut size = 0;
    let mut hash = Sha256::new();
    let mut buffer = [0; 64 * 1024];
    loop {
        control.check()?;
        let count = reader.read(&mut buffer).map_err(|_| "无法读取待安装更新")?;
        if count == 0 {
            break;
        }
        size += count as u64;
        if size > MAX_EXE || size > expected_size {
            return Err("待安装更新大小已变化，请重新下载".into());
        }
        hash.update(&buffer[..count]);
    }
    let actual: [u8; 32] = hash.finalize().into();
    if size != expected_size || actual != *expected_sha256 {
        return Err("待安装更新校验失败，请重新下载".into());
    }
    validate_pe(reader, size)?;
    control.check()
}

/// Windows 禁止其他句柄写入或删除最终文件，并拒绝最终路径上的重解析点。
#[cfg(windows)]
fn open_install_file(path: &Path) -> Result<File, String> {
    use std::os::windows::fs::{MetadataExt, OpenOptionsExt};
    let file = OpenOptions::new()
        .read(true)
        .share_mode(0x0000_0001) // FILE_SHARE_READ：不共享写入和删除。
        .custom_flags(0x0020_0000) // FILE_FLAG_OPEN_REPARSE_POINT。
        .open(path)
        .map_err(|_| "无法锁定待安装更新，请重新下载或关闭占用程序")?;
    let metadata = file.metadata().map_err(|_| "无法检查待安装更新")?;
    if !metadata.is_file() || metadata.file_attributes() & 0x0000_0400 != 0 {
        return Err("待安装更新不是普通文件，已拒绝安装".into());
    }
    Ok(file)
}

/// 重新验签与复核文件后启动交互安装器；保持限制句柄直到 spawn 返回，不退出应用。
#[cfg(windows)]
fn launch_installer(
    installer: VerifiedInstaller,
    operation: OperationGuard,
    current: StableVersion,
) -> Result<(), String> {
    reverify_update(&installer.update, current)?;
    let control = Control::new(operation.cancel.clone(), DOWNLOAD_TIMEOUT);
    let mut file = open_install_file(&installer.cache.path)?;
    verify_cached_file(
        &mut file,
        installer.update.size,
        &installer.update.sha256,
        &control,
    )?;
    control.check()?;
    let mut child = std::process::Command::new(&installer.cache.path)
        .spawn()
        .map_err(|_| "Windows 无法启动交互式安装器，请检查安装权限后重试")?;
    drop(file);
    // 在后台等待安装器自然退出；等待期间保留互斥槽，避免同时启动多个安装器。
    tauri::async_runtime::spawn_blocking(move || {
        let _ = child.wait();
        drop(installer);
        drop(operation);
    });
    Ok(())
}

/// 其他平台不访问文件或尝试启动安装器。
#[cfg(not(windows))]
fn launch_installer(
    _installer: VerifiedInstaller,
    _operation: OperationGuard,
    _current: StableVersion,
) -> Result<(), String> {
    Err(UNSUPPORTED.into())
}

/// 不支持的平台在执行网络和文件操作之前明确失败。
fn require_windows() -> Result<(), String> {
    if cfg!(windows) {
        Ok(())
    } else {
        Err(UNSUPPORTED.into())
    }
}

/// 捕获窗口等不能下载、取消下载或安装更新，窗口身份来自 Tauri 注入而非前端参数。
fn require_main(label: &str) -> Result<(), String> {
    if label == "main" {
        Ok(())
    } else {
        Err("只能从主窗口下载或安装更新".into())
    }
}

/// 在阻塞线程池检查固定公开源；返回 null 表示没有更高的稳定发布。
#[tauri::command(rename_all = "camelCase")]
pub async fn update_check(
    app: tauri::AppHandle,
    state: tauri::State<'_, UpdaterState>,
    source: UpdateSource,
) -> Result<Option<Release>, String> {
    require_windows()?;
    let current = StableVersion::parse(&app.package_info().version.to_string())?;
    let operation = state.begin(OperationKind::Check)?;
    tauri::async_runtime::spawn_blocking(move || {
        let control = Control::new(operation.cancel.clone(), CHECK_TIMEOUT);
        let result = resolve_release(&http_agent(), source, current, &control)
            .map(|release| release.map(|release| release.release));
        drop(operation);
        result
    })
    .await
    .map_err(|_| "检查更新后台任务失败，请重试")?
}

/// 下载前重新查询并验签发布；不接受前端 URL、路径或 SHA，且不能降级或复用旧发布。
#[tauri::command(rename_all = "camelCase")]
pub async fn update_download(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    state: tauri::State<'_, UpdaterState>,
    source: UpdateSource,
    version: String,
    on_progress: Channel<DownloadProgress>,
) -> Result<DownloadReceipt, String> {
    require_windows()?;
    require_main(window.label())?;
    let current = StableVersion::parse(&app.package_info().version.to_string())?;
    if StableVersion::parse(&version)? <= current {
        return Err("下载版本必须高于当前应用版本".into());
    }
    let state = state.inner().clone();
    let operation = state.begin(OperationKind::Download)?;
    tauri::async_runtime::spawn_blocking(move || {
        let control = Control::new(operation.cancel.clone(), DOWNLOAD_TIMEOUT);
        let agent = http_agent();
        let resolved = resolve_release(&agent, source, current, &control)?
            .ok_or("目前没有可下载的更高稳定版本")?;
        if resolved.release.version != version {
            return Err("发布版本已变化，请重新检查更新".into());
        }
        control.check()?;
        let directory = app
            .path()
            .app_cache_dir()
            .map_err(|_| "无法确定更新缓存目录")?
            .join("updates");
        let installer = download_verified(
            &agent,
            source,
            resolved,
            &directory,
            current,
            &control,
            |progress| {
                // 前端通道关闭即停止下载；不把 IPC 内部错误或临时 URL 放进错误消息。
                on_progress
                    .send(progress)
                    .map_err(|_| "更新进度通道已关闭，下载已停止".into())
            },
        )?;
        control.check()?;
        state.publish(&operation, installer)
    })
    .await
    .map_err(|_| "下载更新后台任务失败，请重新下载")?
}

/// 取消当前下载并撤销已完成下载的安装令牌，仅清理本进程缓存，不影响运行中的安装器。
#[tauri::command(rename_all = "camelCase")]
pub async fn update_cancel_download(
    window: tauri::WebviewWindow,
    state: tauri::State<'_, UpdaterState>,
) -> Result<(), String> {
    require_windows()?;
    require_main(window.label())?;
    state.cancel_download()
}

/// 仅消费后端令牌；前端应先 flush 并等待保存完成，再由用户点击调用此命令。
#[tauri::command(rename_all = "camelCase")]
pub async fn update_install(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    state: tauri::State<'_, UpdaterState>,
    token: String,
) -> Result<(), String> {
    require_windows()?;
    require_main(window.label())?;
    let current = StableVersion::parse(&app.package_info().version.to_string())?;
    let (operation, installer) = state.take_for_install(&token)?;
    tauri::async_runtime::spawn_blocking(move || launch_installer(installer, operation, current))
        .await
        .map_err(|_| "安装更新后台任务失败，请重新下载")?
}

#[cfg(test)]
#[path = "updater_tests.rs"]
mod tests;
