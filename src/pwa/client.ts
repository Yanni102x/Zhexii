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
function publish(patch: Partial<PwaStatus>) {
  status = { ...status, ...patch };
  for (const listener of listeners) listener();
}
function subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; }
export function usePwaStatus() { return useSyncExternalStore(subscribe, () => status, () => initial); }

export function startPwa() {
  if (started || isNative() || import.meta.env.MODE !== 'web' || !import.meta.env.PROD) return;
  started = true;
  const standalone = window.matchMedia('(display-mode: standalone)');
  const installed = () => publish({ installed: standalone.matches || !!(navigator as Navigator & { standalone?: boolean }).standalone });
  installed();
  standalone.addEventListener('change', installed);
  window.addEventListener('beforeinstallprompt', event => {
    event.preventDefault(); installPrompt = event as InstallPrompt; publish({ canInstall: true });
  });
  window.addEventListener('appinstalled', () => { installPrompt = undefined; publish({ installed: true, canInstall: false }); });
  const connectivity = () => publish({ online: navigator.onLine });
  connectivity();
  window.addEventListener('online', () => { connectivity(); void checkPwaUpdate(); });
  window.addEventListener('offline', connectivity);
  if (!('serviceWorker' in navigator) || !window.isSecureContext) {
    publish({ error: '离线功能需要 HTTPS 或 localhost，请使用正式部署的网址。' });
    return;
  }
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    publish({ offlineReady: true, updateReady: false, error: '' });
    if (applying) window.location.reload();
  });
  void registerPwa();
  const resume = () => {
    if (document.visibilityState === 'visible' && Date.now() - lastCheck > 60 * 60_000) void checkPwaUpdate();
  };
  document.addEventListener('visibilitychange', resume);
  window.setInterval(resume, 60 * 60_000);
}

async function registerPwa() {
  if (!('serviceWorker' in navigator) || !window.isSecureContext) return;
  publish({ checking: true, error: '' });
  try {
    const reg = await navigator.serviceWorker.register(`${import.meta.env.BASE_URL}sw.js`, { scope: import.meta.env.BASE_URL, updateViaCache: 'none' });
    registration = reg;
    publish({ offlineReady: !!navigator.serviceWorker.controller, updateReady: !!reg.waiting, checking: !!reg.installing });
    const watch = () => {
      const worker = reg.installing;
      if (!worker) return;
      publish({ checking: true });
      worker.addEventListener('statechange', () => {
        if (worker.state === 'installed') publish({ updateReady: !!reg.waiting && !!reg.active, checking: false, error: '' });
        if (worker.state === 'activated') publish({ offlineReady: true, checking: false });
        if (worker.state === 'redundant') publish({ checking: false, error: '离线资源下载失败，请联网后重试。' });
      });
    };
    watch();
    reg.addEventListener('updatefound', watch);
    void navigator.serviceWorker.ready.then(() => publish({ offlineReady: true }));
    void checkPwaUpdate();
  } catch { publish({ checking: false, error: '离线资源下载失败，请联网后重试。' }); }
}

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

export function applyPwaUpdate() {
  if (!registration?.waiting) return;
  applying = true;
  registration.waiting.postMessage({ type: 'ACTIVATE_UPDATE' });
  // A rejected activation must not leave the controls permanently stuck.
  window.setTimeout(() => { applying = false; }, 10_000);
}

export async function installPwa() {
  if (!installPrompt) return;
  const prompt = installPrompt;
  installPrompt = undefined;
  publish({ canInstall: false });
  await prompt.prompt();
  await prompt.userChoice;
}
