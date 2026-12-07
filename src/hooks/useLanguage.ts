import { useEffect, useSyncExternalStore } from 'react';
import { listen } from '@tauri-apps/api/event';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { getLanguage, setLanguage, subscribeLanguage, t } from '@/lib/i18n';
import { isDesktop, isNative } from '@/lib/platform';

/** 订阅语言状态并更新页面标题和语言标记，在原生端接收跨窗口语言变更。 */
export function useLanguage(capture = false) {
  const language = useSyncExternalStore(subscribeLanguage, getLanguage, getLanguage);
  useEffect(/* 按当前语言及捕获窗口模式更新文档标题，并在桌面端同步原生窗口标题。 */ () => {
    document.documentElement.lang = language;
    const title = capture ? t('快速捕获') : t('褶隙');
    document.title = title;
    if (isDesktop()) {
      void getCurrentWindow().setTitle(title).catch(/* 忽略原生窗口标题设置失败，保留文档标题。 */ () => undefined);
    }
  }, [language, capture]);

  useEffect(/* 仅在原生端订阅语言变更，并处理异步订阅与卸载之间的竞态。 */ () => {
    if (!isNative()) return;
    let disposed = false;
    let unlisten: (() => void) | undefined;
    void listen<string>('pt:language-changed', /* 将原生语言变更事件载荷应用到本地语言状态。 */ (event) => setLanguage(event.payload))
      .then(/* 保存取消订阅函数；若组件已经卸载则立即停止监听。 */ (stop) => { if (disposed) stop(); else unlisten = stop; }).catch(/* 忽略原生语言事件订阅失败。 */ () => undefined);
    return /* 标记订阅已结束并取消已建立的语言监听。 */ () => { disposed = true; unlisten?.(); };
  }, []);
  return language;
}
