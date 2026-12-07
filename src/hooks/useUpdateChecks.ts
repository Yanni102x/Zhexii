import { t } from '@/lib/i18n';
import { useEffect, useSyncExternalStore } from 'react';
import { getState, saveSetting, showToast } from '@/data/store';
import { subscribe } from '@/data/state/appState';
import { UpdateController } from '@/data/updates';

export const updateController = new UpdateController({
  /** 读取更新调度器所需的最新内存设置。 */
  readSettings: () => getState().settings,
  saveSetting,
  /** 发现更高的真实发布版本后显示带查看入口的更新提示。 */
  onAvailable: (release) => showToast(
    t("发现新版本 v{0}", [release.version]),
    { label: t("查看更新"), /** 派发打开更新设置的窗口事件。 */ run: () => window.dispatchEvent(new Event('pt:open-updates')) },
    'default', 9000,
  ),
});

/** 立即跟踪配置导入与外部刷新，设置页关闭期间也取消过期下载。 */
subscribe(/* 每次设置状态发布时校验活动操作所属配置。 */ () => updateController.syncConfig());

/** 通过外部状态订阅向组件提供更新控制器的当前状态。 */
export function useUpdateStatus() {
  return useSyncExternalStore(updateController.subscribe, updateController.getSnapshot, updateController.getSnapshot);
}

/** 仅主界面启动调度；恢复前台会补查，关闭应用后不运行。 */
export function useUpdateChecks(enabled: boolean, config: string | undefined) {
  useEffect(/* 启用时安排启动与周期检查，并注册前台恢复监听；清理时停止本订阅的调度。 */ () => {
    updateController.syncConfig();
    if (!enabled || !updateController.getSnapshot().supported) return;
    /** 请求更新控制器执行一次受其内部规则约束的检查。 */
    const check = () => { void updateController.tick(); };
    /** 页面恢复可见时触发更新检查。 */
    const resume = () => { if (document.visibilityState === 'visible') check(); };
    const startup = window.setTimeout(check, 3000);
    const timer = window.setInterval(check, 60_000);
    window.addEventListener('focus', check);
    document.addEventListener('visibilitychange', resume);
    return /* 取消启动和周期检查计时器，并移除前台恢复监听。 */ () => {
      clearTimeout(startup);
      clearInterval(timer);
      window.removeEventListener('focus', check);
      document.removeEventListener('visibilitychange', resume);
    };
  }, [enabled, config]);
}
