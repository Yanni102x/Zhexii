import { useSyncExternalStore } from 'react';
import { isNative } from '@/lib/platform';

interface InstallPrompt extends Event {
  prompt(): Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>;
}
interface PwaStatus {
  offlineReady: boolean;
  updateReady: boolean;
  installed: boolean;
  canInstall: boolean;
  online: boolean;
  checking: boolean;
  error: string;
  checked: boolean;
}
const initial: PwaStatus = { offlineReady: false, updateReady: false, installed: false,
  canInstall: false, online: true, checking: false, error: '', checked: false };
let status = initial;
const listeners = new Set<() => void>();
let registration: ServiceWorkerRegistration | undefined;
let installPrompt: InstallPrompt | undefined;
let started = false;
let applying = false;
let lastCheck = 0;
/** 合并发布 PWA 状态补丁，并同步通知所有状态订阅者。 */
function publish(patch: Partial<PwaStatus>) {
  status = { ...status, ...patch };
  for (const listener of listeners) listener();
}
/** 登记 PWA 状态监听，并返回移除函数。 */
function subscribe(listener: () => void) { listeners.add(listener); return /* 从 PWA 状态监听集合中移除当前订阅者。 */ () => { listeners.delete(listener); }; }
/** 订阅 PWA 状态，客户端读取当前值，服务端读取初始值。 */
export function usePwaStatus() { return useSyncExternalStore(subscribe, /* 向客户端订阅提供最新 PWA 状态快照。 */ () => status, /* 向服务端渲染提供固定的初始 PWA 状态。 */ () => initial); }

/** 仅在生产网页模式启动一次安装、联网及服务工作线程监听，页面可见时才做按小时限频的恢复检查。 */
export function startPwa() {
  if (started || isNative() || import.meta.env.MODE !== 'web' || !import.meta.env.PROD) return;
  started = true;
  const standalone = window.matchMedia('(display-mode: standalone)');
  /** 结合独立显示模式和 Safari 标记发布是否以已安装应用方式运行。 */
  const installed = () => publish({ installed: standalone.matches || !!(navigator as Navigator & { standalone?: boolean }).standalone });
  installed();
  standalone.addEventListener('change', installed);
  window.addEventListener('beforeinstallprompt', /* 暂存浏览器安装提示并阻止默认弹出，以供界面主动调用。 */ event => {
    event.preventDefault(); installPrompt = event as InstallPrompt; publish({ canInstall: true });
  });
  window.addEventListener('appinstalled', /* 安装完成后清除安装提示并发布已安装状态。 */ () => { installPrompt = undefined; publish({ installed: true, canInstall: false }); });
  /** 根据浏览器网络标记发布在线状态。 */
  const connectivity = () => publish({ online: navigator.onLine });
  connectivity();
  window.addEventListener('online', /* 网络恢复时更新在线状态并请求检查网页更新。 */ () => { connectivity(); void checkPwaUpdate(); });
  window.addEventListener('offline', connectivity);
  if (!('serviceWorker' in navigator) || !window.isSecureContext) {
    publish({ error: '离线功能需要 HTTPS 或 localhost，请使用正式部署的网址。' });
    return;
  }
  navigator.serviceWorker.addEventListener('controllerchange', /* 服务工作线程接管时标记离线就绪；仅在用户已请求激活更新时重新载入。 */ () => {
    publish({ offlineReady: true, updateReady: false, error: '' });
    if (applying) window.location.reload();
  });
  void registerPwa();
  /** 仅当页面可见且距上次检查超过一小时才请求更新，隐藏页面不主动检查。 */
  const resume = () => {
    if (document.visibilityState === 'visible' && Date.now() - lastCheck > 60 * 60_000) void checkPwaUpdate();
  };
  document.addEventListener('visibilitychange', resume);
  window.setInterval(resume, 60 * 60_000);
}

/** 在安全上下文注册服务工作线程，监视安装进度并发起更新检查；失败时发布可重试错误。 */
async function registerPwa() {
  if (!('serviceWorker' in navigator) || !window.isSecureContext) return;
  publish({ checking: true, error: '' });
  try {
    const reg = await navigator.serviceWorker.register(`${import.meta.env.BASE_URL}sw.js`, { scope: import.meta.env.BASE_URL, updateViaCache: 'none' });
    registration = reg;
    publish({ offlineReady: !!navigator.serviceWorker.controller, updateReady: !!reg.waiting, checking: !!reg.installing });
    /** 为当前正在安装的工作线程注册状态监听并标记检查进行中。 */
    const watch = () => {
      const worker = reg.installing;
      if (!worker) return;
      publish({ checking: true });
      worker.addEventListener('statechange', /* 根据工作线程安装、激活或废弃状态更新就绪标记与下载错误。 */ () => {
        if (worker.state === 'installed') publish({ updateReady: !!reg.waiting && !!reg.active, checking: false, error: '' });
        if (worker.state === 'activated') publish({ offlineReady: true, checking: false });
        if (worker.state === 'redundant') publish({ checking: false, error: '离线资源下载失败，请联网后重试。' });
      });
    };
    watch();
    reg.addEventListener('updatefound', watch);
    void navigator.serviceWorker.ready.then(/* 服务工作线程就绪后发布离线资源可用状态。 */ () => publish({ offlineReady: true }));
    void checkPwaUpdate();
  } catch { publish({ checking: false, error: '离线资源下载失败，请联网后重试。' }); }
}

/** 防止重复检查并拒绝离线请求；无注册时先注册，否则强制检查并发布等待安装或更新状态。 */
export async function checkPwaUpdate() {
  if (status.checking) return;
  if (!navigator.onLine) { publish({ error: '当前处于离线状态，联网后可检查更新。' }); return; }
  if (!registration) { await registerPwa(); return; }
  publish({ checking: true, error: '', checked: false });
  lastCheck = Date.now();
  try {
    await registration.update();
    publish({ updateReady: !!registration.waiting, checking: !!registration.installing, checked: true });
  } catch { publish({ checking: false, error: '更新检查失败，请联网后重试。' }); }
}

/** 向等待中的工作线程发送激活消息，并在十秒后释放激活标记以免拒绝激活时一直保留。 */
export function applyPwaUpdate() {
  if (!registration?.waiting) return;
  applying = true;
  registration.waiting.postMessage({ type: 'ACTIVATE_UPDATE' });
  // A rejected activation must not leave the controls permanently stuck.
  window.setTimeout(/* 到达激活兜底时限后清除请求激活标记。 */ () => { applying = false; }, 10_000);
}

/** 消费已缓存的安装提示并等待浏览器提示与用户选择，避免重复展示同一提示。 */
export async function installPwa() {
  if (!installPrompt) return;
  const prompt = installPrompt;
  installPrompt = undefined;
  publish({ canInstall: false });
  await prompt.prompt();
  await prompt.userChoice;
}
