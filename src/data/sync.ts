import { t } from '@/lib/i18n';
import { invoke } from '@tauri-apps/api/core';

export type SyncProvider = 'off' | 'folder' | 'webdav' | 'github' | 's3';
export const SYNC_DIRECTORY = 'PeoplesTodo-Sync';
export const DEFAULT_SYNC_FILE = 'peoples-todo-sync.json';

export interface SyncConfig {
  provider: SyncProvider;
  /** 专用目录内的文件名，可带子路径 */
  path: string;
  folderPath: string;
  url: string;
  username: string;
  password: string;
  token: string;
  repo: string;
  branch: string;
  bucket: string;
  region: string;
  accessKey: string;
  secretKey: string;
}

export const EMPTY_SYNC: SyncConfig = {
  provider: 'off',
  path: '',
  folderPath: '',
  url: '',
  username: '',
  password: '',
  token: '',
  repo: '',
  branch: 'main',
  bucket: '',
  region: 'us-east-1',
  accessKey: '',
  secretKey: '',
};

export interface SyncReport {
  at: string;
  provider: string;
  pulled: boolean;
  pushed: boolean;
  remoteChanges: number;
  localChanges: number;
  filesUp: number;
  filesDown: number;
}

export const PROVIDERS: Array<{ key: SyncProvider; label: string; hint: string }> = [
  { key: 'off', /** 返回关闭同步选项的本地化名称。 */ get label() { return t("关闭"); }, /** 说明关闭同步时数据仅保存在本机。 */ get hint() { return t("只在本机使用"); } },
  { key: 'folder', /** 返回本地文件夹同步选项的本地化名称。 */ get label() { return t("文件夹"); }, /** 说明文件夹同步适用的本地同步目录。 */ get hint() { return t("指向坚果云 / OneDrive / 群晖的本地同步目录，零配置"); } },
  { key: 'webdav', label: 'WebDAV', /** 列出常见的 WebDAV 服务示例。 */ get hint() { return t("坚果云、Nextcloud、群晖等"); } },
  { key: 'github', label: 'GitHub', /** 返回使用私有仓库和 repo 权限 Token 的同步提示。 */ get hint() { return t("私有仓库当同步盘，需要一个 repo 权限的 token"); } },
  { key: 's3', label: 'S3', hint: 'AWS S3 / Cloudflare R2 / MinIO（path-style）' },
];

/** 解析已保存的同步配置；缺失或无效 JSON 时返回独立的默认配置副本。 */
export function parseSyncConfig(raw: string | undefined): SyncConfig {
  if (!raw) return { ...EMPTY_SYNC };
  try {
    const parsed = JSON.parse(raw) as Partial<SyncConfig>;
    return { ...EMPTY_SYNC, ...parsed };
  } catch {
    return { ...EMPTY_SYNC };
  }
}

/** 与后端使用相同的目录约定；已选专用目录时不再重复嵌套。 */
export function syncFilePath(config: SyncConfig): string {
  const path = config.path.trim() || DEFAULT_SYNC_FILE;
  const prefix = `${SYNC_DIRECTORY}/`;
  const base = config.provider === 'folder' ? config.folderPath : config.provider === 'webdav' ? config.url : '';
  if (base.trim().replace(/[\\/]+$/, '').split(/[\\/]/).at(-1) === SYNC_DIRECTORY) {
    return path.startsWith(prefix) ? path.slice(prefix.length) : path;
  }
  return path.startsWith(prefix) ? path : `${prefix}${path}`;
}

/** 请求原生后端执行一次完整同步；传输、短事务合并和条件写入由后端协调。 */
export async function runSyncNow(): Promise<SyncReport> {
  return invoke<SyncReport>('sync_now_db');
}

/** 使用已保存的原生同步配置检查远端读取；不执行同步合并或上传。 */
export async function testSyncConnection(): Promise<string> {
  return invoke<string>('sync_test_db');
}
