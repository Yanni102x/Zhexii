import { t } from '@/lib/i18n';
import { useEffect, useSyncExternalStore } from 'react';
import { getState, saveSetting, showToast } from '@/data/store';
import { UpdateController } from '@/data/updates';

export const updateController = new UpdateController({
  readSettings: () => getState().settings,
  saveSetting,
  onAvailable: (release) => showToast(
    t("发现模拟新版本 v{0}", [release.version]),
    { label: t("查看更新"), run: () => window.dispatchEvent(new Event('pt:open-updates')) },
    'default', 9000,
  ),
});

export function useUpdateStatus() {
  return useSyncExternalStore(updateController.subscribe, updateController.getSnapshot, updateController.getSnapshot);
}

/** 仅主界面启动调度；恢复前台会补查，关闭应用后不运行。 */
export function useUpdateChecks(enabled: boolean, config: string | undefined) {
  useEffect(() => {
    if (!enabled) return;
    const check = () => { void updateController.tick(); };
    const resume = () => { if (document.visibilityState === 'visible') check(); };
    const startup = window.setTimeout(check, 3000);
    const timer = window.setInterval(check, 60_000);
    window.addEventListener('focus', check);
    document.addEventListener('visibilitychange', resume);
    return () => {
      clearTimeout(startup);
      clearInterval(timer);
      window.removeEventListener('focus', check);
      document.removeEventListener('visibilitychange', resume);
    };
  }, [enabled, config]);
}
