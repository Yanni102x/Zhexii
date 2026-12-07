/** Only these UI preferences belong in portable backups and shared sync documents. */
const sharedKeys = new Set(['theme', 'accent', 'language', 'sound', 'keys', 'ui.sort', 'ui.completedOpen', 'capture.shortcut', 'capture.enabled']);

export const MAX_BACKUP_BYTES = 45 * 1024 * 1024;
/** 同时限制字符数与 UTF-8 字节数，防止网页端处理超大备份。 */
export function checkBackupSize(text: string): void {
  if (text.length > MAX_BACKUP_BYTES || new TextEncoder().encode(text).length > MAX_BACKUP_BYTES) throw new Error('备份文件过大，无法在网页中处理');
}

/** 仅从设置对象挑出允许跨设备共享且值为字符串的偏好。 */
export function sharedPreferences(settings: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(settings).filter(/* 仅保留允许共享且为字符串值的设置 */ ([key, value]) => sharedKeys.has(key) && typeof value === 'string'));
}

/** Remove imported native credentials and remote-controlled endpoints. PWA connection setup is local. */
/** 验证便携备份格式与版本、设置类型，并剔除非共享设置和本机凭据字段。 */
export function portableSnapshot(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('不是支持的褶隙备份文件');
  const source = value as Record<string, unknown>;
  if (source.format !== 'peoples-todo/snapshot' || !Number.isInteger(source.version) || Number(source.version) < 1 || Number(source.version) > 4) {
    throw new Error('不是支持的褶隙备份文件');
  }
  if (source.settings != null && (typeof source.settings !== 'object' || Array.isArray(source.settings)
    || Object.values(source.settings).some(/* 拒绝包含非字符串值的备份设置 */ value => typeof value !== 'string'))) throw new Error('备份设置格式无效');
  return {
    format: source.format, version: source.version, exportedAt: source.exportedAt,
    lists: source.lists, groups: source.groups, tasks: source.tasks, steps: source.steps,
    settings: sharedPreferences((source.settings || {}) as Record<string, string>),
  };
}

/** 保留可共享偏好及本机 PWA 同步元数据；远端连接配置仅接受白名单字符串字段。 */
export function cleanLocalSettings(settings: Record<string, string>): Record<string, string> {
  const clean = sharedPreferences(settings);
  // PWA metadata is device-local and never exported or accepted from a remote document.
  for (const [key, value] of Object.entries(settings)) {
    if (['pwa.sync', 'pwa.syncAuto', 'pwa.syncInterval', 'pwa.lastSync', 'pwa.lastSyncResult',
      'pwa.backupConfirmedAt', 'pwa.backupDismissedAt', 'pwa.startedAt'].includes(key)) {
      if (key === 'pwa.sync') {
        try {
          const config = JSON.parse(value);
          clean[key] = JSON.stringify(Object.fromEntries(Object.entries(config).filter(/* 仅保留允许本机保存的非凭据连接参数 */ ([field, item]) =>
            ['provider', 'path', 'url', 'repo', 'branch', 'bucket', 'region'].includes(field) && typeof item === 'string')));
        } catch { /* Ignore malformed local connection data. */ }
      } else clean[key] = value;
    }
  }
  return clean;
}
