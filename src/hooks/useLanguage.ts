import { useEffect, useSyncExternalStore } from 'react';
import { listen } from '@tauri-apps/api/event';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { getLanguage, setLanguage, subscribeLanguage, t } from '@/lib/i18n';
import { isDesktop, isNative } from '@/lib/platform';

export function useLanguage(capture = false) {
  const language = useSyncExternalStore(subscribeLanguage, getLanguage, getLanguage);
  useEffect(() => {
    document.documentElement.lang = language;
    const title = capture ? t('快速捕获') : t('褶隙');
    document.title = title;
    if (isDesktop()) {
      void getCurrentWindow().setTitle(title).catch(() => undefined);
    }
  }, [language, capture]);

  useEffect(() => {
    if (!isNative()) return;
    let disposed = false;
    let unlisten: (() => void) | undefined;
    void listen<string>('pt:language-changed', (event) => setLanguage(event.payload))
      .then((stop) => { if (disposed) stop(); else unlisten = stop; }).catch(() => undefined);
    return () => { disposed = true; unlisten?.(); };
  }, []);
  return language;
}
