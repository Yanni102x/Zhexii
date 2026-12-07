import { isWindowsDesktop } from '@/lib/platform';
import type {
  UpdateDownloadProgress, UpdateDownloadReceipt, UpdateDownloader, UpdateProvider,
} from './updates';

export const UPDATE_UNSUPPORTED = '此平台不支持下载安装更新，仅 Windows 原生版可用。';

/** 仅允许 Windows 原生容器使用安装包更新，浏览器与其他原生平台保持独立。 */
export function nativeUpdatesSupported(): boolean {
  return isWindowsDesktop();
}

/** 在加载原生接口前拒绝不支持的平台，避免浏览器误发 IPC。 */
function requireNativeUpdates() {
  if (!nativeUpdatesSupported()) throw new Error(UPDATE_UNSUPPORTED);
}

/** 将已取消的检查或下载终止为标准取消异常。 */
function requireActive(signal: AbortSignal) {
  if (signal.aborted) throw new DOMException('更新操作已取消', 'AbortError');
}

/** 按所选固定发布源请求真实发布信息；取消后的返回值不会交给控制器。 */
export const nativeUpdateCheck: UpdateProvider = async (config, signal) => {
  requireNativeUpdates();
  requireActive(signal);
  const { invoke } = await import('@tauri-apps/api/core');
  requireActive(signal);
  const release = await invoke<Awaited<ReturnType<UpdateProvider>>>('update_check', { source: config.source });
  requireActive(signal);
  return release;
};

/** 使用原生通道报告真实字节数；下载校验及文件位置均由后端管理。 */
export const nativeUpdateDownload: UpdateDownloader = async (config, release, onProgress, signal) => {
  requireNativeUpdates();
  requireActive(signal);
  const { invoke, Channel } = await import('@tauri-apps/api/core');
  requireActive(signal);
  const progress = new Channel<UpdateDownloadProgress>();
  progress.onmessage = /* 忽略取消之后迟到的原生进度消息。 */ (value) => {
    if (!signal.aborted) onProgress(value);
  };
  try {
    const receipt = await invoke<UpdateDownloadReceipt>('update_download', {
      source: config.source, version: release.version, onProgress: progress,
    });
    requireActive(signal);
    return receipt;
  } finally {
    progress.onmessage = /* 下载结束后不再转发通道消息。 */ () => undefined;
  }
};

/** 等待后端接收取消请求，控制器另行等待活动下载结束后才允许重试。 */
export async function nativeUpdateCancelDownload(): Promise<void> {
  requireNativeUpdates();
  const { invoke } = await import('@tauri-apps/api/core');
  await invoke('update_cancel_download');
}

/** 只提交本次下载的内存凭证，打开交互式安装器而不请求退出应用。 */
export async function nativeUpdateInstall(token: string): Promise<void> {
  requireNativeUpdates();
  const { invoke } = await import('@tauri-apps/api/core');
  await invoke('update_install', { token });
}

export interface UpdateSaveGuard {
  blurFields: () => void;
  flushFields: () => void;
  waitForWrites: () => Promise<void>;
  readSaveError: () => unknown;
  observeErrors?: (onError: () => void) => () => void;
}

/** 先失焦并提交字段，再等待写入；即使等待接口吞掉拒绝，观察到的保存错误也禁止安装。 */
export async function prepareUpdateInstall(guard: UpdateSaveGuard): Promise<void> {
  let failed = Boolean(guard.readSaveError());
  const stop = guard.observeErrors?.(/* 记住等待期间曾出现的错误，避免后续状态覆盖失败记录。 */ () => { failed = true; });
  try {
    guard.blurFields();
    guard.flushFields();
    await guard.waitForWrites();
    if (failed || guard.readSaveError()) throw new Error('部分更改未保存，请先保存成功后再打开安装器。');
  } finally {
    stop?.();
  }
}

/** 惰性读取保存接口，同时检查持久失败记录和等待期间的危险提示。 */
export async function prepareNativeUpdateInstall(): Promise<void> {
  const store = await import('./store');
  const { subscribe } = await import('./state/appState');
  /** 短暂提示被关闭或错误文案清空后，尚未恢复的失败记录仍阻止安装。 */
  const saveError = () => store.getState().saveError || store.getState().saveFailures.length > 0 || store.getState().toast?.tone === 'danger';
  await prepareUpdateInstall({
    /** 失焦触发字段自身的立即提交回调。 */
    blurFields: () => {
      if (typeof document !== 'undefined' && document.activeElement instanceof HTMLElement) document.activeElement.blur();
    },
    /** 提交所有已注册的防抖字段。 */
    flushFields: () => { window.dispatchEvent(new Event('pt:flush-fields')); },
    waitForWrites: store.waitForWrites,
    readSaveError: saveError,
    /** 在写入结算期间同步记录失败提示，解除监听后不影响其他应用状态。 */
    observeErrors: (onError) => subscribe(/* 任何保存错误都阻止本次安装尝试。 */ () => { if (saveError()) onError(); }),
  });
}
