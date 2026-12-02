import { browserDatabase, type BrowserDatabase } from './browserDatabase';
import { EMPTY_SYNC, type SyncConfig, type SyncReport } from './sync';
import { applyDocument, documentPayload, localDocument, mergeDocuments, metadata } from './syncProtocol';
import { connectionIdentity, safeWebConfig, SyncConflictError, validateWebConfig, WebSyncTransport } from './webSyncTransport';
import { getState, hasPendingWrites, refreshFromBackend, waitForWrites } from './store';

let credentials: SyncConfig | null = null;
let generation = 0;
let active: Promise<SyncReport> | null = null;
let abort: AbortController | null = null;
let lastAttempt = 0;
export function parseWebSync(raw?: string): SyncConfig {
  try { return safeWebConfig(JSON.parse(raw || '{}')); } catch { return { ...EMPTY_SYNC }; }
}
export function webSyncConfig(): SyncConfig {
  const config = parseWebSync(getState().settings['pwa.sync']);
  return credentials && connectionIdentity(credentials) === connectionIdentity(config) ? { ...config,
    token: credentials.token, username: credentials.username, password: credentials.password,
    accessKey: credentials.accessKey, secretKey: credentials.secretKey } : config;
}
export function setWebCredentials(config: SyncConfig) {
  cancelWebSync(); credentials = config.provider === 'off' ? null : { ...config }; lastAttempt = 0;
}
export function forgetWebCredentials() {
  cancelWebSync(); credentials = null;
  if (typeof window !== 'undefined') window.dispatchEvent(new Event('pt:credentials-cleared'));
}
export function cancelWebSync() { generation++; abort?.abort(); }
export function syncInProgress(): boolean { return !!active; }

/** Network awaits never hold an IDB transaction. Merge against the latest local state each time. */
export async function synchronizeBrowser(config: SyncConfig, db: BrowserDatabase, transport: Pick<WebSyncTransport, 'read' | 'write'>,
  current: () => boolean = () => true, signal?: AbortSignal): Promise<SyncReport> {
  const ensureCurrent = () => { if (!current() || signal?.aborted) throw new Error('同步设置或本地状态已变化，请重新同步'); };
  ensureCurrent();
  const initial = await db.run(memory => ({ dataset: metadata(memory).deviceId,
    connection: connectionIdentity(parseWebSync(memory.settings['pwa.sync'])) }));
  const ensureDataset = (memory: Awaited<ReturnType<BrowserDatabase['read']>>) => {
    ensureCurrent();
    // Imports reset this local ID. A delayed download in another tab must not undo a restore.
    if (memory.syncState?.deviceId !== initial.dataset) throw new Error('本地数据已被替换，已停止旧同步，请重新同步');
    if (connectionIdentity(parseWebSync(memory.settings['pwa.sync'])) !== initial.connection) throw new Error('同步设置或本地状态已变化，请重新同步');
  };
  let changed = 0;
  for (let attempt = 0; attempt < 3; attempt++) {
    ensureCurrent();
    const remote = await transport.read(signal);
    ensureCurrent();
    const writable = remote.document && !remote.legacy && config.provider !== 'github';
    if (writable && (!remote.revision || remote.revision.startsWith('W/'))) {
      throw new Error('同步服务未提供可用 ETag；请配置跨域暴露 ETag 和条件写入，避免覆盖其他设备');
    }
    const merged = await db.run(memory => {
      ensureDataset(memory);
      const local = localDocument(memory);
      const next = remote.document ? mergeDocuments(local, remote.document) : local;
      if (documentPayload(local) !== documentPayload(next)) changed++;
      applyDocument(memory, next);
      return next;
    });
    ensureCurrent();
    ensureDataset(await db.read());
    const push = remote.legacy || !remote.document || documentPayload(remote.document) !== documentPayload(merged);
    try { if (push) await transport.write(merged, remote, signal); }
    catch (error) { if (error instanceof SyncConflictError && attempt < 2) continue; throw error; }
    ensureCurrent();
    ensureDataset(await db.read());
    return { at: new Date().toISOString(), provider: config.provider, pulled: !!remote.document, pushed: push,
      remoteChanges: changed, localChanges: push ? 1 : 0, filesUp: 0, filesDown: 0 };
  }
  throw new Error('远端数据持续变化，请稍后同步');
}

export function runBrowserSync(): Promise<SyncReport> {
  if (active) return active;
  const config = webSyncConfig();
  const identity = connectionIdentity(config);
  const revision = generation;
  const controller = new AbortController();
  abort = controller;
  lastAttempt = Date.now();
  const current = () => revision === generation && !getState().saveError
    && getState().status === 'ready' && identity === connectionIdentity(parseWebSync(getState().settings['pwa.sync']));
  active = (async () => {
    window.dispatchEvent(new Event('pt:flush-fields'));
    await waitForWrites();
    if (!current()) throw new Error('请先解决未保存的更改，再同步');
    validateWebConfig(config);
    const report = await synchronizeBrowser(config, browserDatabase, new WebSyncTransport(config), current, controller.signal);
    await browserDatabase.run(memory => { memory.settings['pwa.lastSync'] = report.at; memory.settings['pwa.lastSyncResult'] = '同步完成'; });
    return report;
  })().finally(async () => {
    active = null; abort = null;
    if (getState().status === 'ready') await refreshFromBackend();
  });
  return active;
}
export async function testBrowserSync(): Promise<string> {
  const transport = new WebSyncTransport(webSyncConfig());
  const result = await transport.read();
  return result.document ? '连接成功，已读取并验证同步文件；尚未修改本地或远端数据。' : '连接成功，目标同步文件尚未创建。';
}
export async function tickBrowserSync(): Promise<void> {
  const state = getState();
  if (state.status !== 'ready' || state.saveError || hasPendingWrites() || !navigator.onLine
    || document.visibilityState !== 'visible' || state.settings['pwa.syncAuto'] !== 'on' || !credentials || active) return;
  const minutes = Math.max(1, Math.min(60, Number(state.settings['pwa.syncInterval']) || 5));
  if (Date.now() - lastAttempt < minutes * 60_000) return;
  await runBrowserSync();
}
if (typeof window !== 'undefined') {
  window.addEventListener('pt:data-replaced', forgetWebCredentials);
  window.addEventListener('pt:vault-locked', forgetWebCredentials);
  window.addEventListener('pagehide', forgetWebCredentials);
}
