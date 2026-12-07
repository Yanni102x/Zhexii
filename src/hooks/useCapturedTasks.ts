import { displayListName, systemMessage, t } from '@/lib/i18n';
import { useEffect } from 'react';
import { listen } from '@tauri-apps/api/event';
import { isDesktop } from '@/data/backend';
import { getState, ingestTask, openDetail, refreshFromBackend, setView, showToast } from '@/data/store';
import type { Task } from '@/data/types';

/** 捕获保存以数据库为准；事件即时展示，重新聚焦补齐其他进程或漏收的事件。 */
export function useCapturedTasks(enabled: boolean) {
  useEffect(/* 仅在桌面启用时订阅捕获任务事件，并通过聚焦刷新补齐漏收数据。 */ () => {
    if (!enabled || !isDesktop()) return;
    let disposed = false;
    let refreshing = false;
    let unlisten: (() => void) | undefined;

    /** 显示新捕获任务所属清单和标题，并提供定位该任务的操作。 */
    const present = (task: Task) => {
      const list = getState().lists.find(/* 查找新任务所属清单以生成保存提示。 */ (candidate) => candidate.id === task.listId);
      /** 切换到捕获任务的清单并打开其详情。 */
      const locate = () => {
        setView({ kind: 'list', listId: task.listId });
        openDetail(task.id);
      };
      showToast(t("已保存到「{0}」：{1}", [displayListName(list), task.title]), { label: t("查看"), run: locate });
    };
    /** 避免隐藏、已卸载或并发刷新；读取最新数据后提示新增且未删除的任务。 */
    const refresh = async () => {
      if (disposed || refreshing || document.visibilityState === 'hidden') return;
      refreshing = true;
      const known = new Set(getState().tasks.map(/* 记录刷新前已有任务标识以识别本次新增任务。 */ (task) => task.id));
      try {
        await refreshFromBackend();
        if (!disposed) {
          const added = getState().tasks.filter(/* 选取刷新后此前未知且未删除的任务。 */ (task) => !known.has(task.id) && !task.deletedAt);
          if (added.length === 1) present(added[0]);
          else if (added.length > 1) showToast(t("已同步 {0} 条新任务，可在对应清单中查看", [added.length]));
        }
      } catch (error) {
        if (!disposed) showToast(t("刷新任务失败：{0}", [systemMessage(error)]), undefined, 'danger');
      } finally {
        refreshing = false;
      }
    };

    void listen<Task>('pt:task-created', /* 将捕获事件中的任务并入内存，仅对原本不存在的任务显示保存提示。 */ (event) => {
      const alreadyPresent = getState().tasks.some(/* 判断捕获事件的任务是否已经在内存中。 */ (task) => task.id === event.payload.id);
      ingestTask(event.payload);
      if (!alreadyPresent) present(event.payload);
    })
      .then(/* 保存异步订阅返回的取消函数；若已卸载则立即取消订阅。 */ (fn) => {
        if (disposed) fn();
        else unlisten = fn;
      })
      .catch(/* 忽略捕获事件订阅失败，仍保留聚焦刷新路径。 */ () => undefined);
    /** 在聚焦或可见性变化时尝试补齐捕获任务。 */
    const onFocus = () => { void refresh(); };
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onFocus);
    return /* 标记已卸载、取消捕获订阅并移除聚焦和可见性监听。 */ () => {
      disposed = true;
      unlisten?.();
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onFocus);
    };
  }, [enabled]);
}
