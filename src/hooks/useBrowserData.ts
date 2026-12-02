import { useEffect } from 'react';
import { isNative } from '@/lib/platform';
import { getState, hasPendingWrites, refreshFromBackend, showToast } from '@/data/store';
import { systemMessage } from '@/lib/i18n';
import { LockedError } from '@/data/browserDatabase';
import { forgetWebCredentials, tickBrowserSync } from '@/data/browserSync';
import { hasBrowserDrafts } from '@/pwa/drafts';
import { browserDatabase } from '@/data/browserDatabase';

/** Transactions protect durable data; these events also bring other open views up to date. */
export function useBrowserData(enabled: boolean) {
  useEffect(() => {
    if (!enabled || isNative()) return;
    void browserDatabase.run(memory => { memory.settings['pwa.startedAt'] ||= new Date().toISOString(); }).catch(() => {});
    const channel = typeof BroadcastChannel === 'undefined' ? null : new BroadcastChannel(`arclet:${import.meta.env.BASE_URL}`);
    const refresh = () => { void refreshFromBackend().catch(error => {
      if (error instanceof LockedError) window.dispatchEvent(new Event('pt:vault-locked'));
      else showToast(systemMessage(error), undefined, 'danger');
    }); };
    const saved = () => channel?.postMessage('saved');
    const replaced = () => channel?.postMessage('replaced');
    const sync = () => { void tickBrowserSync().catch(error => showToast(systemMessage(error), undefined, 'danger', 9000)); };
    const visible = () => { if (document.visibilityState === 'visible') { refresh(); sync(); } };
    const unload = (event: BeforeUnloadEvent) => {
      window.dispatchEvent(new Event('pt:flush-fields'));
      if (getState().saveError || hasPendingWrites() || hasBrowserDrafts()) { event.preventDefault(); event.returnValue = ''; }
    };
    if (channel) channel.onmessage = event => {
      if (event.data === 'replaced') forgetWebCredentials();
      refresh();
    };
    window.addEventListener('pt:browser-saved', saved);
    window.addEventListener('pt:data-replaced', replaced);
    window.addEventListener('focus', refresh);
    window.addEventListener('beforeunload', unload);
    document.addEventListener('visibilitychange', visible);
    window.addEventListener('online', sync);
    const timer = window.setInterval(sync, 30_000);
    sync();
    return () => {
      channel?.close();
      window.removeEventListener('pt:browser-saved', saved);
      window.removeEventListener('pt:data-replaced', replaced);
      window.removeEventListener('focus', refresh);
      window.removeEventListener('beforeunload', unload);
      document.removeEventListener('visibilitychange', visible);
      window.removeEventListener('online', sync);
      clearInterval(timer);
    };
  }, [enabled]);
}
