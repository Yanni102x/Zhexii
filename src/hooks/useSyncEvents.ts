import { systemMessage, t } from '@/lib/i18n';
import { useEffect } from 'react';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import { isNative } from '@/data/backend';
import { refreshFromBackend, showToast } from '@/data/store';

/** 同步落库后立即刷新主窗口；成功不打扰，失败显示原因。 */
export function useSyncEvents(enabled: boolean) {
  useEffect(() => {
    if (!enabled || !isNative()) return;
    let disposed = false;
    const unlisteners: UnlistenFn[] = [];
    const refresh = () => {
      if (disposed) return;
      void refreshFromBackend().catch((error) => {
        if (!disposed) showToast(t("刷新同步数据失败：{0}", [systemMessage(error)]), undefined, 'danger');
      });
    };
    const subscribe = (subscription: Promise<UnlistenFn>, ready?: () => void) => {
      void subscription.then((unlisten) => {
        if (disposed) unlisten();
        else {
          unlisteners.push(unlisten);
          ready?.();
        }
      }).catch(() => undefined);
    };
    subscribe(listen<{ message: string }>('pt:sync-error', (event) => {
      showToast(t("同步失败：{0}", [systemMessage(event.payload.message)]), undefined, 'danger', 9000);
    }));
    // 订阅完成后再读一次，补齐初次加载到监听就绪之间发生的同步。
    subscribe(listen('pt:sync-updated', refresh), refresh);
    subscribe(listen('pt:data-updated', refresh), refresh);
    return () => {
      disposed = true;
      for (const unlisten of unlisteners) unlisten();
    };
  }, [enabled]);
}
