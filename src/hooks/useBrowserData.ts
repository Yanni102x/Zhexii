import { useEffect } from 'react';
import { isNative } from '@/lib/platform';
import { getState, hasPendingWrites, refreshFromBackend, showToast } from '@/data/store';
import { systemMessage } from '@/lib/i18n';
import { LockedError } from '@/data/browserDatabase';
import { forgetWebCredentials, tickBrowserSync } from '@/data/browserSync';
import { hasBrowserDrafts } from '@/pwa/drafts';
import { browserDatabase } from '@/data/browserDatabase';

/** Transactions protect durable data; these events also bring other open views up to date. */
/** 在浏览器端协调跨标签页刷新、前台与联网同步，并在离开页面前提交字段及检查未保存数据。 */
export function useBrowserData(enabled: boolean) {
  useEffect(/* 仅为已启用的浏览器数据注册广播、生命周期事件和定时同步，并在停用时清理。 */ () => {
    if (!enabled || isNative()) return;
    void browserDatabase.run(/* 仅在尚未记录时写入本次浏览器数据的启动时间。 */ memory => { memory.settings['pwa.startedAt'] ||= new Date().toISOString(); }).catch(/* 忽略启动时间记录失败，继续注册浏览器数据监听。 */ () => {});
    const channel = typeof BroadcastChannel === 'undefined' ? null : new BroadcastChannel(`arclet:${import.meta.env.BASE_URL}`);
    /** 重新读取后端数据，并将锁定状态转为锁定事件、其他失败转为错误提示。 */
    const refresh = () => { void refreshFromBackend().catch(/* 区分保管库锁定错误与普通刷新错误并通知界面。 */ error => {
      if (error instanceof LockedError) window.dispatchEvent(new Event('pt:vault-locked'));
      else showToast(systemMessage(error), undefined, 'danger');
    }); };
    /** 向其他标签页广播数据已保存。 */
    const saved = () => channel?.postMessage('saved');
    /** 向其他标签页广播数据已替换。 */
    const replaced = () => channel?.postMessage('replaced');
    /** 触发浏览器同步检查并用长时错误提示报告失败。 */
    const sync = () => { void tickBrowserSync().catch(/* 将浏览器同步检查的异常转为本地化错误提示。 */ error => showToast(systemMessage(error), undefined, 'danger', 9000)); };
    /** 页面恢复可见时同时刷新数据并检查同步。 */
    const visible = () => { if (document.visibilityState === 'visible') { refresh(); sync(); } };
    /** 离开页面前同步通知字段提交；存在保存错误、待写入数据或草稿时请求浏览器确认。 */
    const unload = (event: BeforeUnloadEvent) => {
      window.dispatchEvent(new Event('pt:flush-fields'));
      if (getState().saveError || hasPendingWrites() || hasBrowserDrafts()) { event.preventDefault(); event.returnValue = ''; }
    };
    if (channel) channel.onmessage = /* 收到跨页广播后刷新数据；数据替换广播还会遗忘缓存的网页凭据。 */ event => {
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
    return /* 关闭广播通道、移除生命周期监听并停止定时同步。 */ () => {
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
