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
/** 解析本机 JSON 并仅提取白名单字符串连接字段；解析失败返回默认值，提供方和端点有效性留待连接时校验。 */
export function parseWebSync(raw?: string): SyncConfig {
  try { return safeWebConfig(JSON.parse(raw || '{}')); } catch { return { ...EMPTY_SYNC }; }
}
/** 读取本机连接参数，并仅在连接身份仍匹配时附加内存中的凭据。 */
export function webSyncConfig(): SyncConfig {
  const config = parseWebSync(getState().settings['pwa.sync']);
  return credentials && connectionIdentity(credentials) === connectionIdentity(config) ? { ...config,
    token: credentials.token, username: credentials.username, password: credentials.password,
    accessKey: credentials.accessKey, secretKey: credentials.secretKey } : config;
}
/** 替换内存凭据并中止旧连接的同步，停用同步时清除凭据。 */
export function setWebCredentials(config: SyncConfig) {
  cancelWebSync(); credentials = config.provider === 'off' ? null : { ...config }; lastAttempt = 0;
}
/** 中止当前网页同步、清除内存凭据，并通知界面凭据已清除。 */
export function forgetWebCredentials() {
  cancelWebSync(); credentials = null;
  if (typeof window !== 'undefined') window.dispatchEvent(new Event('pt:credentials-cleared'));
}
/** 递增同步代次并请求取消在途网络操作，供后续检查拒绝过期结果；已发出的远端写入无法由此撤回。 */
export function cancelWebSync() { generation++; abort?.abort(); }
/** 报告是否存在尚未结束的网页同步任务。 */
export function syncInProgress(): boolean { return !!active; }

/** Network awaits never hold an IDB transaction. Merge against the latest local state each time. */
/** 网络等待不持有 IndexedDB 事务；每轮在 run 快照中合并并按修订号提交，远端条件写冲突时总共最多尝试三轮。 */
export async function synchronizeBrowser(config: SyncConfig, db: BrowserDatabase, transport: Pick<WebSyncTransport, 'read' | 'write'>,
  current: () => boolean = /* 默认未提供并发失效检查时视为当前有效 */ () => true, signal?: AbortSignal): Promise<SyncReport> {
  /** 在每次远端等待前后确认设置代次和取消信号仍有效。 */
  const ensureCurrent = () => { if (!current() || signal?.aborted) throw new Error('同步设置或本地状态已变化，请重新同步'); };
  ensureCurrent();
  const initial = await db.run(/* 在 run 快照中初始化同步元数据并取得设备数据集及连接身份 */ memory => ({ dataset: metadata(memory).deviceId,
    connection: connectionIdentity(parseWebSync(memory.settings['pwa.sync'])) }));
  /** 校验同步仍属同一设备数据集和连接，阻止旧下载覆盖导入或新配置。 */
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
    const merged = await db.run(/* 在 run 的内存快照中合并两端文档，回调不等待网络，之后由 run 条件提交 */ memory => {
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

/** 执行网页同步单例：先通知字段提交并排空保存队列，校验配置后同步、记录结果，结束时在就绪状态请求刷新后端快照。 */
export function runBrowserSync(): Promise<SyncReport> {
  if (active) return active;
  const config = webSyncConfig();
  const identity = connectionIdentity(config);
  const revision = generation;
  const controller = new AbortController();
  abort = controller;
  lastAttempt = Date.now();
  /** 比较请求代次、保存状态和连接身份，供同步流程检查本次任务是否仍有效。 */
  const current = () => revision === generation && !getState().saveError
    && getState().status === 'ready' && identity === connectionIdentity(parseWebSync(getState().settings['pwa.sync']));
  active = (/* 先提交编辑字段并等待排队保存，再执行本次同步 */ async () => {
    window.dispatchEvent(new Event('pt:flush-fields'));
    await waitForWrites();
    if (!current()) throw new Error('请先解决未保存的更改，再同步');
    validateWebConfig(config);
    const report = await synchronizeBrowser(config, browserDatabase, new WebSyncTransport(config), current, controller.signal);
    await browserDatabase.run(/* 成功后将最近同步时间和结果写入本机设置 */ memory => { memory.settings['pwa.lastSync'] = report.at; memory.settings['pwa.lastSyncResult'] = '同步完成'; });
    return report;
  })().finally(/* 无论成功失败均释放单例状态，并在就绪时刷新后端快照 */ async () => {
    active = null; abort = null;
    if (getState().status === 'ready') await refreshFromBackend();
  });
  return active;
}
/** 只读远端并验证同步文档，不合并或修改任一端的数据。 */
export async function testBrowserSync(): Promise<string> {
  const transport = new WebSyncTransport(webSyncConfig());
  const result = await transport.read();
  return result.document ? '连接成功，已读取并验证同步文件；尚未修改本地或远端数据。' : '连接成功，目标同步文件尚未创建。';
}
/** 自动同步定时入口：仅在已就绪、无保存冲突、在线可见且达到间隔时启动。 */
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
