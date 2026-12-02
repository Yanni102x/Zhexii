/** Only these UI preferences belong in portable backups and shared sync documents. */
const sharedKeys = new Set(['theme', 'accent', 'language', 'sound', 'keys', 'ui.sort', 'ui.completedOpen', 'capture.shortcut', 'capture.enabled']);

export const MAX_BACKUP_BYTES = 45 * 1024 * 1024;
export function checkBackupSize(text: string): void {
  if (text.length > MAX_BACKUP_BYTES || new TextEncoder().encode(text).length > MAX_BACKUP_BYTES) throw new Error('备份文件过大，无法在网页中处理');
}

export function sharedPreferences(settings: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(settings).filter(([key, value]) => sharedKeys.has(key) && typeof value === 'string'));
}

/** Remove imported native credentials and remote-controlled endpoints. PWA connection setup is local. */
export function portableSnapshot(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('不是支持的褶隙备份文件');
  const source = value as Record<string, unknown>;
  if (source.format !== 'peoples-todo/snapshot' || !Number.isInteger(source.version) || Number(source.version) < 1 || Number(source.version) > 4) {
    throw new Error('不是支持的褶隙备份文件');
  }
  if (source.settings != null && (typeof source.settings !== 'object' || Array.isArray(source.settings)
    || Object.values(source.settings).some(value => typeof value !== 'string'))) throw new Error('备份设置格式无效');
  return {
    format: source.format, version: source.version, exportedAt: source.exportedAt,
    lists: source.lists, groups: source.groups, tasks: source.tasks, steps: source.steps,
    settings: sharedPreferences((source.settings || {}) as Record<string, string>),
  };
}

export function cleanLocalSettings(settings: Record<string, string>): Record<string, string> {
  const clean = sharedPreferences(settings);
  // PWA metadata is device-local and never exported or accepted from a remote document.
  for (const [key, value] of Object.entries(settings)) {
    if (['pwa.sync', 'pwa.syncAuto', 'pwa.syncInterval', 'pwa.lastSync', 'pwa.lastSyncResult',
      'pwa.backupConfirmedAt', 'pwa.backupDismissedAt', 'pwa.startedAt'].includes(key)) {
      if (key === 'pwa.sync') {
        try {
          const config = JSON.parse(value);
          clean[key] = JSON.stringify(Object.fromEntries(Object.entries(config).filter(([field, item]) =>
            ['provider', 'path', 'url', 'repo', 'branch', 'bucket', 'region'].includes(field) && typeof item === 'string')));
        } catch { /* Ignore malformed local connection data. */ }
      } else clean[key] = value;
    }
  }
  return clean;
}
