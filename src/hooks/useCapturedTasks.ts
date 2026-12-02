import { displayListName, systemMessage, t } from '@/lib/i18n';
import { useEffect } from 'react';
import { listen } from '@tauri-apps/api/event';
import { isDesktop } from '@/data/backend';
import { getState, ingestTask, openDetail, refreshFromBackend, setView, showToast } from '@/data/store';
import type { Task } from '@/data/types';

/** 捕获保存以数据库为准；事件即时展示，重新聚焦补齐其他进程或漏收的事件。 */
export function useCapturedTasks(enabled: boolean) {
  useEffect(() => {
    if (!enabled || !isDesktop()) return;
    let disposed = false;
    let refreshing = false;
    let unlisten: (() => void) | undefined;

    const present = (task: Task) => {
      const list = getState().lists.find((candidate) => candidate.id === task.listId);
      const locate = () => {
        setView({ kind: 'list', listId: task.listId });
        openDetail(task.id);
      };
      showToast(t("已保存到「{0}」：{1}", [displayListName(list), task.title]), { label: t("查看"), run: locate });
    };
    const refresh = async () => {
      if (disposed || refreshing || document.visibilityState === 'hidden') return;
      refreshing = true;
      const known = new Set(getState().tasks.map((task) => task.id));
      try {
        await refreshFromBackend();
        if (!disposed) {
          const added = getState().tasks.filter((task) => !known.has(task.id) && !task.deletedAt);
          if (added.length === 1) present(added[0]);
          else if (added.length > 1) showToast(t("已同步 {0} 条新任务，可在对应清单中查看", [added.length]));
        }
      } catch (error) {
        if (!disposed) showToast(t("刷新任务失败：{0}", [systemMessage(error)]), undefined, 'danger');
      } finally {
        refreshing = false;
      }
    };

    void listen<Task>('pt:task-created', (event) => {
      const alreadyPresent = getState().tasks.some((task) => task.id === event.payload.id);
      ingestTask(event.payload);
      if (!alreadyPresent) present(event.payload);
    })
      .then((fn) => {
        if (disposed) fn();
        else unlisten = fn;
      })
      .catch(() => undefined);
    const onFocus = () => { void refresh(); };
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onFocus);
    return () => {
      disposed = true;
      unlisten?.();
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onFocus);
    };
  }, [enabled]);
}
