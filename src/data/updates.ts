import { t } from '@/lib/i18n';
import { APP_VERSION } from './version';
import {
  nativeUpdateCancelDownload, nativeUpdateCheck, nativeUpdateDownload, nativeUpdateInstall,
  nativeUpdatesSupported, prepareNativeUpdateInstall, UPDATE_UNSUPPORTED,
} from './nativeUpdates';

export const UPDATE_CONFIG_KEY = 'updates.config';
export const UPDATE_HISTORY_KEY = 'updates.history';

export const UPDATE_SOURCES = [
  { key: 'origin', /** 返回当前语言下更新源的显示名称。 */ get label() { return t('源库'); }, provider: 'GitHub', /** 返回当前语言下原始发布源的说明。 */ get hint() { return t('从原始发布仓库获取更新'); } },
  { key: 'mirror', /** 返回当前语言下镜像源的显示名称。 */ get label() { return t('国内镜像库'); }, provider: 'Gitee', /** 返回当前语言下国内镜像源的说明。 */ get hint() { return t('从国内镜像仓库获取更新'); } },
] as const;

export const UPDATE_INTERVALS = [
  { hours: 0, /** 返回每次启动检查策略的本地化标签。 */ get label() { return t('每次启动时'); } },
  { hours: 1, /** 返回每小时检查策略的本地化标签。 */ get label() { return t('每小时'); } },
  { hours: 6, /** 返回每六小时检查策略的本地化标签。 */ get label() { return t('每 6 小时'); } },
  { hours: 24, /** 返回每日检查策略的本地化标签。 */ get label() { return t('每天'); } },
  { hours: 168, /** 返回每周检查策略的本地化标签。 */ get label() { return t('每周'); } },
] as const;

export type UpdateSource = typeof UPDATE_SOURCES[number]['key'];
export interface UpdateConfig {
  autoCheck: boolean;
  intervalHours: number;
  source: UpdateSource;
}

export const DEFAULT_UPDATE_CONFIG: UpdateConfig = { autoCheck: true, intervalHours: 24, source: 'origin' };

export interface UpdateRelease {
  version: string;
  notes: string[];
  releaseUrl: string;
  assetName: string;
  size: number | null;
  sha256: string;
}

export interface UpdateHistory {
  key: string;
  attemptedAt: string;
  checkedAt: string | null;
  release: UpdateRelease | null;
  error: string | null;
}

export interface UpdateDownloadProgress { downloaded: number; total: number | null }
export interface UpdateDownloadReceipt { token: string; version: string }
export type UpdateProvider = (config: UpdateConfig, signal: AbortSignal) => Promise<UpdateRelease | null>;
export type UpdateDownloader = (
  config: UpdateConfig, release: UpdateRelease, onProgress: (progress: UpdateDownloadProgress) => void, signal: AbortSignal,
) => Promise<UpdateDownloadReceipt>;

export interface UpdateDownloadState extends UpdateDownloadProgress {
  phase: 'idle' | 'downloading' | 'cancelling' | 'cancelled' | 'ready' | 'error' | 'installing' | 'opened';
  source: UpdateSource | null;
  version: string | null;
  error: string | null;
}

export interface UpdateStatus {
  supported: boolean;
  checking: boolean;
  saving: boolean;
  error: string | null;
  download: UpdateDownloadState;
}

/** 安全解析 JSON 对象；空值、非对象和语法错误均返回空对象。 */
function parseObject(raw: string | undefined): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(raw || '{}');
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
  } catch { return {}; }
}

/** 仅接受无前导零的三段稳定版本号，每段最多九位。 */
export function isStableUpdateVersion(value: unknown): value is string {
  return typeof value === 'string' && /^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})$/.test(value);
}

/** 按数字逐段比较稳定版本；任一输入不合法时返回 null。 */
export function compareUpdateVersions(left: string, right: string): number | null {
  if (!isStableUpdateVersion(left) || !isStableUpdateVersion(right)) return null;
  const a = left.split('.').map(Number);
  const b = right.split('.').map(Number);
  for (let index = 0; index < 3; index++) if (a[index] !== b[index]) return a[index] > b[index] ? 1 : -1;
  return 0;
}

/** 只有严格高于当前应用的稳定发布版本才允许提示、下载和安装。 */
export function isUpdateAvailable(release: UpdateRelease | null | undefined): boolean {
  return !!release && compareUpdateVersions(release.version, APP_VERSION) === 1;
}

/** 校验字节数是 JavaScript 可精确表示的非负整数。 */
function isByteCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/** 校验发布元数据并只复制允许持久化的字段，丢弃外部附加的凭证或路径。 */
export function parseUpdateRelease(value: unknown): UpdateRelease | null {
  if (!value || typeof value !== 'object') return null;
  const release = value as Partial<UpdateRelease>;
  if (!isStableUpdateVersion(release.version) || !Array.isArray(release.notes)
    || !release.notes.every(/* 发布说明必须是纯文本字符串。 */ note => typeof note === 'string')
    || typeof release.releaseUrl !== 'string' || typeof release.assetName !== 'string' || !release.assetName.trim()
    || (release.size !== null && !isByteCount(release.size))
    || typeof release.sha256 !== 'string' || !/^[a-f\d]{64}$/i.test(release.sha256)) return null;
  try {
    const url = new URL(release.releaseUrl);
    if (url.protocol !== 'https:' || url.username || url.password) return null;
  } catch { return null; }
  return {
    version: release.version, notes: [...release.notes], releaseUrl: release.releaseUrl,
    assetName: release.assetName, size: release.size, sha256: release.sha256,
  };
}

/** 从存储文本读取设置，忽略旧演示场景并应用受支持的开关、间隔及来源。 */
export function parseUpdateConfig(raw: string | undefined): UpdateConfig {
  const value = parseObject(raw);
  return {
    autoCheck: typeof value.autoCheck === 'boolean' ? value.autoCheck : DEFAULT_UPDATE_CONFIG.autoCheck,
    intervalHours: UPDATE_INTERVALS.some(/* 只接受预设的检查间隔。 */ item => item.hours === value.intervalHours)
      ? value.intervalHours as number : DEFAULT_UPDATE_CONFIG.intervalHours,
    source: value.source === 'mirror' ? 'mirror' : 'origin',
  };
}

/** 使用真实更新专用历史键，隔离旧演示记录、其他来源及应用版本。 */
export function updateKey(config: UpdateConfig): string {
  return `${APP_VERSION}:${config.source}:real-v1`;
}

/** 解析真实检查历史；无可用更高版本的 null 结果与检查失败分别保留。 */
export function parseUpdateHistory(raw: string | undefined, config: UpdateConfig): UpdateHistory | null {
  const value = parseObject(raw);
  if (value.key !== updateKey(config) || typeof value.attemptedAt !== 'string'
    || !Number.isFinite(Date.parse(value.attemptedAt))) return null;
  const checkedAt = typeof value.checkedAt === 'string' && Number.isFinite(Date.parse(value.checkedAt)) ? value.checkedAt : null;
  const error = typeof value.error === 'string' && value.error ? value.error : null;
  const release = parseUpdateRelease(value.release);
  if (!error && (!checkedAt || (value.release !== null && !release))) return null;
  return { key: value.key as string, attemptedAt: value.attemptedAt, checkedAt, release: error ? null : release, error };
}

/** 按自动检查开关、启动策略、历史尝试时间和配置键判断是否到期。 */
export function isUpdateCheckDue(config: UpdateConfig, history: UpdateHistory | null, now: number, checkedThisSession: boolean): boolean {
  if (!config.autoCheck) return false;
  if (config.intervalHours === 0) return !checkedThisSession;
  if (!history || history.key !== updateKey(config)) return true;
  const elapsed = now - Date.parse(history.attemptedAt);
  return !Number.isFinite(elapsed) || elapsed < 0 || elapsed >= config.intervalHours * 3_600_000;
}

/** 根据最近尝试时间计算下次检查时刻；关闭、启动即检或无历史时返回 null。 */
export function nextUpdateCheckAt(config: UpdateConfig, history: UpdateHistory | null): string | null {
  if (!config.autoCheck || config.intervalHours === 0 || !history || history.key !== updateKey(config)) return null;
  return new Date(Date.parse(history.attemptedAt) + config.intervalHours * 3_600_000).toISOString();
}

export interface UpdateControllerOptions {
  readSettings: () => Record<string, string>;
  saveSetting: (key: string, value: string) => Promise<void>;
  provider?: UpdateProvider;
  downloader?: UpdateDownloader;
  cancelDownload?: () => Promise<void>;
  installer?: (token: string) => Promise<void>;
  beforeInstall?: () => Promise<void>;
  supported?: () => boolean;
  now?: () => number;
  onAvailable?: (release: UpdateRelease) => void;
}

/** 创建不带任何安装凭证的空下载状态。 */
function emptyDownload(): UpdateDownloadState {
  return { phase: 'idle', source: null, version: null, downloaded: 0, total: null, error: null };
}

/** 将原生字符串错误和普通异常统一为可显示的文本。 */
function errorText(cause: unknown, fallback: string): string {
  return cause instanceof Error && cause.message ? cause.message : typeof cause === 'string' && cause ? cause : fallback;
}

/** 会话共享真实检查、下载及安装状态；组件卸载不取消操作，凭证始终只留在内存。 */
export class UpdateController {
  private state: UpdateStatus;
  private listeners = new Set<() => void>();
  private request: Promise<UpdateHistory | null> | null = null;
  private abort: AbortController | null = null;
  private downloadRequest: Promise<void> | null = null;
  private downloadAbort: AbortController | null = null;
  private cancelRequest: Promise<void> | null = null;
  private installRequest: Promise<void> | null = null;
  private installerStarted = false;
  private receipt: (UpdateDownloadReceipt & { source: UpdateSource; configId: string; sha256: string }) | null = null;
  private sessionAttempts = new Set<string>();
  private notifiedVersions = new Set<string>();
  private configId: string;
  private options: UpdateControllerOptions;
  private now: () => number;

  /** 注入可测试的依赖，生产环境默认使用 Windows 原生 IPC 和真实保存保护。 */
  constructor(options: UpdateControllerOptions) {
    this.options = options;
    this.now = options.now ?? Date.now;
    this.configId = this.identity();
    this.state = { supported: (options.supported ?? nativeUpdatesSupported)(), checking: false, saving: false, error: null, download: emptyDownload() };
  }

  /** 返回稳定的不可变状态快照供外部订阅读取。 */
  getSnapshot = () => this.state;
  /** 注册状态监听器并返回解除订阅函数，解除订阅不会影响在途操作。 */
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return /* 只移除此订阅，不清除共享下载。 */ () => { this.listeners.delete(listener); };
  };

  /** 发布新的状态对象并同步通知全部订阅者。 */
  private setState(patch: Partial<UpdateStatus>) {
    this.state = { ...this.state, ...patch };
    for (const listener of this.listeners) listener();
  }

  /** 合并下载状态且保留当前已收到的真实字节数。 */
  private setDownload(patch: Partial<UpdateDownloadState>) {
    this.setState({ download: { ...this.state.download, ...patch } });
  }

  /** 从最新内存设置读取规范化的配置。 */
  private config() { return parseUpdateConfig(this.options.readSettings()[UPDATE_CONFIG_KEY]); }
  /** 用全部有效设置识别操作所属配置，旧演示字段不参与。 */
  private identity() { return JSON.stringify(this.config()); }
  /** 确认操作未取消且仍属于当前配置。 */
  private active(configId: string, signal?: AbortSignal): boolean {
    return !signal?.aborted && configId === this.configId && configId === this.identity();
  }
  /** 读取当前来源和应用版本对应的真实历史。 */
  private history() { return parseUpdateHistory(this.options.readSettings()[UPDATE_HISTORY_KEY], this.config()); }

  /** 配置被导入或刷新时也立即取消旧操作，不让迟到的进度、结果或凭证冒用。 */
  syncConfig(): void {
    const identity = this.identity();
    if (identity === this.configId) return;
    this.configId = identity;
    this.abort?.abort();
    this.setState({ error: null });
    if (this.installerStarted) { this.receipt = null; return; }
    if (this.downloadRequest || this.receipt || this.cancelRequest) void this.cancelDownload();
    else this.setState({ download: emptyDownload() });
  }

  /** 保存设置时防止重入，取消旧检查和下载并等其结束，再持久化规范化配置。 */
  async saveConfig(patch: Partial<UpdateConfig>): Promise<void> {
    if (this.state.saving || this.installRequest) return;
    this.syncConfig();
    const next = parseUpdateConfig(JSON.stringify({ ...this.config(), ...patch }));
    if (JSON.stringify(next) === this.identity()) return;
    this.setState({ saving: true, error: null });
    this.abort?.abort();
    try {
      await this.cancelDownload();
      await this.request;
      await this.options.saveSetting(UPDATE_CONFIG_KEY, JSON.stringify(next));
      this.syncConfig();
    } catch { this.setState({ error: '更新设置保存失败，请重试。' }); }
    finally { this.setState({ saving: false }); }
  }

  /** 自动入口遵守原有间隔与会话策略；不支持的平台不请求、不持久化虚假结果。 */
  tick(): Promise<UpdateHistory | null> {
    this.syncConfig();
    if (!this.state.supported) return Promise.resolve(null);
    const config = this.config();
    return isUpdateCheckDue(config, this.history(), this.now(), this.sessionAttempts.has(updateKey(config)))
      ? this.check('auto') : Promise.resolve(null);
  }

  /** 共享并发检查，持久化真实结果，并且只对更高的稳定版本发送一次自动提示。 */
  check(reason: 'manual' | 'auto' = 'manual'): Promise<UpdateHistory | null> {
    this.syncConfig();
    if (this.request) return this.request;
    if (!this.state.supported) { this.setState({ error: UPDATE_UNSUPPORTED }); return Promise.resolve(null); }
    if (this.state.saving || this.downloadRequest || this.cancelRequest || this.installRequest) return Promise.resolve(null);
    const config = this.config();
    const configId = this.identity();
    const key = updateKey(config);
    const previous = this.history();
    const abort = new AbortController();
    this.abort = abort;
    this.sessionAttempts.add(key);
    this.setState({ checking: true, error: null });
    this.request = (/* 获取并校验发布结果，保存历史且拒绝已取消的迟到响应。 */ async () => {
      let release: UpdateRelease | null = null;
      let error: string | null = null;
      try {
        const value = await (this.options.provider ?? nativeUpdateCheck)(config, abort.signal);
        release = parseUpdateRelease(value);
        if (value !== null && !release) throw new Error('发布信息无效，请稍后重试。');
      } catch (cause) {
        if (abort.signal.aborted) { this.sessionAttempts.delete(key); return null; }
        error = errorText(cause, '检查失败，请稍后重试。');
      }
      if (!this.active(configId, abort.signal)) { this.sessionAttempts.delete(key); return null; }
      const at = new Date(this.now()).toISOString();
      const history: UpdateHistory = {
        key, attemptedAt: at, checkedAt: error ? previous?.checkedAt ?? null : at, release: error ? null : release, error,
      };
      try { await this.options.saveSetting(UPDATE_HISTORY_KEY, JSON.stringify(history)); }
      catch { this.setState({ error: '检查记录保存失败，请重试。' }); return null; }
      if (!this.active(configId, abort.signal)) return null;
      if (this.receipt && !this.matchingReceipt()) await this.cancelDownload();
      if (this.active(configId, abort.signal) && reason === 'auto' && this.config().autoCheck && isUpdateAvailable(release)
        && !this.notifiedVersions.has(release!.version)) {
        this.notifiedVersions.add(release!.version);
        this.options.onAvailable?.(release!);
      }
      return this.active(configId, abort.signal) ? history : null;
    })().finally(/* 释放检查锁并结束检查中的展示。 */ () => {
      this.request = null;
      this.abort = null;
      this.setState({ checking: false });
    });
    return this.request;
  }

  /** 只为当前来源已检查到的更高版本下载；重复点击共享请求，完成后等待再次点击安装。 */
  download(): Promise<void> {
    this.syncConfig();
    if (this.downloadRequest) return this.downloadRequest;
    if (!this.state.supported || this.state.saving || this.state.checking || this.cancelRequest || this.installRequest
      || this.matchingReceipt() || this.state.download.phase === 'opened') return Promise.resolve();
    const config = this.config();
    const release = this.history()?.release;
    if (!isUpdateAvailable(release)) return Promise.resolve();
    const configId = this.identity();
    const abort = new AbortController();
    this.downloadAbort = abort;
    this.receipt = null;
    this.setState({ error: null, download: { ...emptyDownload(), phase: 'downloading', source: config.source, version: release!.version } });
    this.downloadRequest = (/* 接收真实下载进度，只在请求仍有效时接纳校验完成凭证。 */ async () => {
      try {
        const receipt = await (this.options.downloader ?? nativeUpdateDownload)(config, release!, /* 校验并转发当前下载的真实字节数。 */ progress => {
          if (!this.active(configId, abort.signal) || this.state.download.phase !== 'downloading'
            || !isByteCount(progress?.downloaded) || progress.downloaded < this.state.download.downloaded) return;
          const total = isByteCount(progress.total) && progress.total > 0 && progress.total >= progress.downloaded ? progress.total : null;
          this.setDownload({ downloaded: progress.downloaded, total });
        }, abort.signal);
        if (!this.active(configId, abort.signal)) return;
        if (!receipt || typeof receipt.token !== 'string' || !receipt.token.trim() || receipt.version !== release!.version) {
          throw new Error('下载凭证无效，请重新下载。');
        }
        this.receipt = { token: receipt.token, version: receipt.version, source: config.source, configId, sha256: release!.sha256 };
        this.setDownload({ phase: 'ready', error: null });
      } catch (cause) {
        if (abort.signal.aborted || !this.active(configId)) return;
        this.setDownload({ phase: 'error', error: errorText(cause, '下载更新失败，请重试。') });
      }
    })().finally(/* 下载结算前保持互斥，避免取消之后重试与旧下载重叠。 */ () => {
      this.downloadRequest = null;
      this.downloadAbort = null;
    });
    return this.downloadRequest;
  }

  /** 取消并清除内存凭证，等待取消命令及旧下载都结束后才允许新下载。 */
  cancelDownload(): Promise<void> {
    if (this.cancelRequest) return this.cancelRequest;
    if (this.installerStarted || (!this.downloadRequest && !this.receipt)) return Promise.resolve();
    const configId = this.configId;
    const source = this.state.download.source;
    const pending = this.downloadRequest;
    this.downloadAbort?.abort();
    this.receipt = null;
    this.setDownload({ phase: 'cancelling', error: null });
    this.cancelRequest = (/* 即使取消命令失败，也等待旧下载结算，且绝不接纳其凭证。 */ async () => {
      let error: string | null = null;
      try { await (this.options.cancelDownload ?? nativeUpdateCancelDownload)(); }
      catch (cause) { error = errorText(cause, '取消下载失败，请重试。'); }
      await pending;
      if (configId !== this.identity() || source !== this.config().source) this.setState({ download: emptyDownload() });
      else this.setDownload({ phase: error ? 'error' : 'cancelled', error });
    })().finally(/* 取消及下载全部结算后释放取消锁。 */ () => { this.cancelRequest = null; });
    return this.cancelRequest;
  }

  /** 凭证必须同时匹配当前来源、完整配置、发布版本及校验摘要。 */
  private matchingReceipt(): boolean {
    const release = this.history()?.release;
    return !!this.receipt && this.active(this.receipt.configId) && this.receipt.source === this.config().source
      && isUpdateAvailable(release) && this.receipt.version === release!.version && this.receipt.sha256 === release!.sha256;
  }

  /** 显式点击后先保护保存再打开安装器；保存失败可重试，原生安装失败需重新下载。 */
  install(): Promise<void> {
    this.syncConfig();
    if (this.installRequest) return this.installRequest;
    if (!this.state.supported || this.state.saving || this.state.checking || this.downloadRequest || this.cancelRequest) return Promise.resolve();
    if (!this.matchingReceipt()) {
      this.setState({ error: '请重新下载当前来源的更新后再安装。' });
      return Promise.resolve();
    }
    const receipt = this.receipt!;
    this.setState({ error: null });
    this.setDownload({ phase: 'installing', error: null });
    this.installRequest = (/* 等待保存并再次复核配置，成功只表示安装器已打开。 */ async () => {
      try {
        await (this.options.beforeInstall ?? prepareNativeUpdateInstall)();
        if (this.receipt !== receipt || !this.matchingReceipt()) return;
        this.installerStarted = true;
        await (this.options.installer ?? nativeUpdateInstall)(receipt.token);
        if (this.receipt === receipt && this.matchingReceipt()) {
          this.receipt = null;
          this.setDownload({ phase: 'opened', error: null });
        }
      } catch (cause) {
        if (this.receipt === receipt && this.matchingReceipt()) {
          if (this.installerStarted) {
            this.receipt = null;
            this.setDownload({ phase: 'error', error: `${errorText(cause, '打开安装器失败。')} 请重新下载后再安装。` });
          } else {
            this.setDownload({ phase: 'ready', error: errorText(cause, '保存尚未完成，请重试。') });
          }
        }
      } finally {
        this.installerStarted = false;
        if (this.state.download.phase === 'installing') this.setState({ download: emptyDownload() });
      }
    })().finally(/* 安装请求结算后释放互斥锁，重复点击不会重复打开安装器。 */ () => { this.installRequest = null; });
    return this.installRequest;
  }
}
