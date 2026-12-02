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
  { key: 'off', get label() { return t("关闭"); }, get hint() { return t("只在本机使用"); } },
  { key: 'folder', get label() { return t("文件夹"); }, get hint() { return t("指向坚果云 / OneDrive / 群晖的本地同步目录，零配置"); } },
  { key: 'webdav', label: 'WebDAV', get hint() { return t("坚果云、Nextcloud、群晖等"); } },
  { key: 'github', label: 'GitHub', get hint() { return t("私有仓库当同步盘，需要一个 repo 权限的 token"); } },
  { key: 's3', label: 'S3', hint: 'AWS S3 / Cloudflare R2 / MinIO（path-style）' },
];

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

export function summarize(config: SyncConfig): string {
  switch (config.provider) {
    case 'folder':
      return config.folderPath || t("未填写文件夹");
    case 'webdav':
      return config.url || t("未填写地址");
    case 'github':
      return config.repo ? `${config.repo}@${config.branch || 'main'}` : t("未填写仓库");
    case 's3':
      return config.bucket ? `${config.bucket}/${syncFilePath(config)}` : t("未填写 bucket");
    default:
      return t("未启用");
  }
}

export async function runSyncNow(): Promise<SyncReport> {
  return invoke<SyncReport>('sync_now_db');
}

export async function testSyncConnection(): Promise<string> {
  return invoke<string>('sync_test_db');
}
