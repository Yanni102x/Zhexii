import { systemMessage, t } from '@/lib/i18n';
import { useEffect } from 'react';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import { isNative } from '@/data/backend';
import { refreshFromBackend, showToast } from '@/data/store';

/** 同步落库后立即刷新主窗口；成功不打扰，失败显示原因。 */
export function useSyncEvents(enabled: boolean) {
  useEffect(/* 仅在原生端启用同步与数据更新监听，并在监听就绪后补读最新数据。 */ () => {
    if (!enabled || !isNative()) return;
    let disposed = false;
    const unlisteners: UnlistenFn[] = [];
    /** 组件存活时刷新后端数据，并在刷新失败后显示本地化错误。 */
    const refresh = () => {
      if (disposed) return;
      void refreshFromBackend().catch(/* 仅在尚未卸载时显示同步数据刷新错误。 */ (error) => {
        if (!disposed) showToast(t("刷新同步数据失败：{0}", [systemMessage(error)]), undefined, 'danger');
      });
    };
    /** 管理异步订阅的取消函数，并在订阅就绪后执行可选补读。 */
    const subscribe = (subscription: Promise<UnlistenFn>, ready?: () => void) => {
      void subscription.then(/* 若已卸载则立即取消新订阅，否则登记取消函数并执行就绪回调。 */ (unlisten) => {
        if (disposed) unlisten();
        else {
          unlisteners.push(unlisten);
          ready?.();
        }
      }).catch(/* 忽略事件订阅失败，避免产生未处理的 Promise 拒绝。 */ () => undefined);
    };
    subscribe(listen<{ message: string }>('pt:sync-error', /* 将原生同步失败事件中的原因显示为长时错误提示。 */ (event) => {
      showToast(t("同步失败：{0}", [systemMessage(event.payload.message)]), undefined, 'danger', 9000);
    }));
    // 订阅完成后再读一次，补齐初次加载到监听就绪之间发生的同步。
    subscribe(listen('pt:sync-updated', refresh), refresh);
    subscribe(listen('pt:data-updated', refresh), refresh);
    return /* 标记已卸载并依次取消所有已建立的事件订阅。 */ () => {
      disposed = true;
      for (const unlisten of unlisteners) unlisten();
    };
  }, [enabled]);
}
