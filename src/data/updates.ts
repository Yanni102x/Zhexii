import { t } from '@/lib/i18n';
import { APP_VERSION } from './version';

export const UPDATE_CONFIG_KEY = 'updates.config';
export const UPDATE_HISTORY_KEY = 'updates.history';

export const UPDATE_SOURCES = [
  { key: 'origin', get label() { return t("源库"); }, provider: 'GitHub', get hint() { return t("从原始发布仓库获取更新"); } },
  { key: 'mirror', get label() { return t("国内镜像库"); }, provider: 'Gitee', get hint() { return t("从国内镜像仓库获取更新"); } },
] as const;

export const UPDATE_INTERVALS = [
  { hours: 0, get label() { return t("每次启动时"); } },
  { hours: 1, get label() { return t("每小时"); } },
  { hours: 6, get label() { return t("每 6 小时"); } },
  { hours: 24, get label() { return t("每天"); } },
  { hours: 168, get label() { return t("每周"); } },
] as const;

export type UpdateSource = typeof UPDATE_SOURCES[number]['key'];
export type UpdateScenario = 'available' | 'latest' | 'error';
export interface UpdateConfig {
  autoCheck: boolean;
  intervalHours: number;
  source: UpdateSource;
  scenario: UpdateScenario;
}

export const DEFAULT_UPDATE_CONFIG: UpdateConfig = {
  autoCheck: true,
  intervalHours: 24,
  source: 'origin',
  scenario: 'available',
};

export interface UpdateRelease {
  version: string;
  notes: string[];
}

export interface UpdateHistory {
  key: string;
  attemptedAt: string;
  checkedAt: string | null;
  release: UpdateRelease | null;
  error: string | null;
}

function parseObject(raw: string | undefined): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(raw || '{}');
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

export function parseUpdateConfig(raw: string | undefined): UpdateConfig {
  const value = parseObject(raw);
  return {
    autoCheck: typeof value.autoCheck === 'boolean' ? value.autoCheck : DEFAULT_UPDATE_CONFIG.autoCheck,
    intervalHours: UPDATE_INTERVALS.some((item) => item.hours === value.intervalHours)
      ? value.intervalHours as number : DEFAULT_UPDATE_CONFIG.intervalHours,
    source: value.source === 'mirror' ? 'mirror' : 'origin',
    scenario: value.scenario === 'latest' || value.scenario === 'error' ? value.scenario : 'available',
  };
}

/** 不同源、场景、应用版本的结果互不冒用。 */
export function updateKey(config: UpdateConfig): string {
  return `${APP_VERSION}:${config.source}:${config.scenario}`;
}

export function parseUpdateHistory(raw: string | undefined, config: UpdateConfig): UpdateHistory | null {
  const value = parseObject(raw);
  if (value.key !== updateKey(config) || typeof value.attemptedAt !== 'string'
    || !Number.isFinite(Date.parse(value.attemptedAt))) return null;
  const checkedAt = typeof value.checkedAt === 'string' && Number.isFinite(Date.parse(value.checkedAt))
    ? value.checkedAt : null;
  const release = value.release as Partial<UpdateRelease> | null | undefined;
  const validRelease = release && typeof release.version === 'string'
    && /^\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(release.version)
    && Array.isArray(release.notes) && release.notes.every((note) => typeof note === 'string');
  const error = typeof value.error === 'string' && value.error ? value.error : null;
  if (!error && (!validRelease || !checkedAt)) return null;
  return {
    key: value.key as string,
    attemptedAt: value.attemptedAt,
    checkedAt,
    release: validRelease ? release as UpdateRelease : null,
    error,
  };
}

export function isUpdateCheckDue(config: UpdateConfig, history: UpdateHistory | null, now: number, checkedThisSession: boolean): boolean {
  if (!config.autoCheck) return false;
  if (config.intervalHours === 0) return !checkedThisSession;
  if (!history || history.key !== updateKey(config)) return true;
  const elapsed = now - Date.parse(history.attemptedAt);
  // 失败也遵守检查间隔；设备时间回拨后重新建立时间基准。
  return !Number.isFinite(elapsed) || elapsed < 0 || elapsed >= config.intervalHours * 3_600_000;
}

export function nextUpdateCheckAt(config: UpdateConfig, history: UpdateHistory | null): string | null {
  if (!config.autoCheck || config.intervalHours === 0 || !history) return null;
  return new Date(Date.parse(history.attemptedAt) + config.intervalHours * 3_600_000).toISOString();
}

/** 将来接入发布仓库时替换此接口的实现；调度与设置无需变动。 */
export type UpdateProvider = (config: UpdateConfig, signal: AbortSignal) => Promise<UpdateRelease>;

export const simulateUpdateCheck: UpdateProvider = async (config, signal) => {
  await new Promise<void>((resolve, reject) => {
    const abort = () => { clearTimeout(timer); reject(new DOMException('检查已取消', 'AbortError')); };
    const timer = setTimeout(() => { signal.removeEventListener('abort', abort); resolve(); }, 900);
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });
  });
  if (config.scenario === 'error') {
    throw new Error('模拟连接失败，请重试或切换更新源。');
  }
  if (config.scenario === 'latest') return { version: APP_VERSION, notes: [] };
  const [major, minor, patch] = APP_VERSION.split('.');
  return {
    version: `${major}.${minor}.${Number.parseInt(patch, 10) + 1}`,
    notes: [
      '任务可添加备注、步骤、截止日期、提醒和重复规则；重复任务完成后自动生成下一次任务。',
      '通过我的一天、计划、重要、清单与搜索视图安排任务，支持清单分组、自定义图标和配色。',
      '桌面版提供全局快速捕获和键盘操作；手机端提供适配小屏的导航、任务编辑与弹层交互。',
      '界面支持简体中文和 English，以及浅色、深色、宣纸和跟随系统主题。',
      'Windows 与 Android 原生版使用本机数据库；网页版支持独立本机存储、安装和离线使用。',
      '支持文件夹、WebDAV、GitHub 和 S3 同步；支持的同步方式可传输附件文件。',
      '网页版提供本机密码保护与加密备份；网页备份不包含附件、同步地址、密码或 Token。',
      '安卓版通过 Android 系统调度已保存的提醒，并提供通知和准时提醒权限入口。',
      '修复安卓版设置二级页面按系统返回键会直接退出设置的问题；现在先返回设置分类列表。',
      '设置集中管理语言、外观、提醒、数据备份、同步和版本信息。',
      '提供 MIT 开源源码，以及可选的本地 Agent MCP stdio 接口。',
      '当前版本检查和下载仍为演示，不会访问发布仓库或安装更新；实际版本不会改变。',
    ],
  };
};

interface UpdateControllerOptions {
  readSettings: () => Record<string, string>;
  saveSetting: (key: string, value: string) => Promise<void>;
  provider?: UpdateProvider;
  now?: () => number;
  onAvailable?: (release: UpdateRelease) => void;
}

/** 同一应用会话共享请求，关闭设置不会中止检查，切换源会取消旧请求。 */
export class UpdateController {
  private state = { checking: false, saving: false, error: null as string | null };
  private listeners = new Set<() => void>();
  private request: Promise<UpdateHistory | null> | null = null;
  private abort: AbortController | null = null;
  private sessionAttempts = new Set<string>();
  private notifiedVersions = new Set<string>();
  private now: () => number;
  private provider: UpdateProvider;
  private options: UpdateControllerOptions;

  constructor(options: UpdateControllerOptions) {
    this.options = options;
    this.now = options.now ?? Date.now;
    this.provider = options.provider ?? simulateUpdateCheck;
  }

  getSnapshot = () => this.state;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  private setState(patch: Partial<typeof this.state>) {
    this.state = { ...this.state, ...patch };
    for (const listener of this.listeners) listener();
  }

  private config() { return parseUpdateConfig(this.options.readSettings()[UPDATE_CONFIG_KEY]); }

  async saveConfig(patch: Partial<UpdateConfig>): Promise<void> {
    if (this.state.saving) return;
    const next = parseUpdateConfig(JSON.stringify({ ...this.config(), ...patch }));
    this.setState({ saving: true, error: null });
    this.abort?.abort();
    try {
      await this.request;
      await this.options.saveSetting(UPDATE_CONFIG_KEY, JSON.stringify(next));
    } catch {
      this.setState({ error: '更新设置保存失败，请重试。' });
    } finally {
      this.setState({ saving: false });
    }
  }

  tick(): Promise<UpdateHistory | null> {
    const config = this.config();
    const history = parseUpdateHistory(this.options.readSettings()[UPDATE_HISTORY_KEY], config);
    return isUpdateCheckDue(config, history, this.now(), this.sessionAttempts.has(updateKey(config)))
      ? this.check('auto') : Promise.resolve(null);
  }

  check(reason: 'manual' | 'auto' = 'manual'): Promise<UpdateHistory | null> {
    if (this.request) return this.request;
    if (this.state.saving) return Promise.resolve(null);
    const config = this.config();
    const key = updateKey(config);
    const previous = parseUpdateHistory(this.options.readSettings()[UPDATE_HISTORY_KEY], config);
    const abort = new AbortController();
    this.abort = abort;
    this.sessionAttempts.add(key);
    this.setState({ checking: true, error: null });
    this.request = (async () => {
      let release: UpdateRelease | null = null;
      let error: string | null = null;
      try {
        release = await this.provider(config, abort.signal);
      } catch (cause) {
        if (abort.signal.aborted) { this.sessionAttempts.delete(key); return null; }
        error = cause instanceof Error ? cause.message : '检查失败，请稍后重试。';
      }
      if (abort.signal.aborted || updateKey(this.config()) !== key) {
        this.sessionAttempts.delete(key);
        return null;
      }
      const at = new Date(this.now()).toISOString();
      const history: UpdateHistory = {
        key, attemptedAt: at, checkedAt: error ? previous?.checkedAt ?? null : at,
        release, error,
      };
      try {
        await this.options.saveSetting(UPDATE_HISTORY_KEY, JSON.stringify(history));
      } catch {
        this.setState({ error: '检查记录保存失败，请重试。' });
        return null;
      }
      if (!abort.signal.aborted && reason === 'auto' && this.config().autoCheck && release
        && release.version !== APP_VERSION && !this.notifiedVersions.has(release.version)) {
        this.notifiedVersions.add(release.version);
        this.options.onAvailable?.(release);
      }
      return history;
    })().finally(() => {
      this.request = null;
      this.abort = null;
      this.setState({ checking: false });
    });
    return this.request;
  }
}
