import { t } from '@/lib/i18n';
import { useEffect } from 'react';
import { getState, openDetail, showToast } from '@/data/store';
import { nowLocalStamp } from '@/lib/date';

const TOAST_MS = 30_000;
const STALE_MINUTES = 30;
const TICK_MS = 15_000;

/** 将两个本地时间戳转换为分钟差；任一时间无效时返回零。 */
function minutesSince(from: string, to: string): number {
  const a = new Date(from.replace('T', ' ')).getTime();
  const b = new Date(to.replace('T', ' ')).getTime();
  if (Number.isNaN(a) || Number.isNaN(b)) return 0;
  return (b - a) / 60_000;
}

/**
 * 应用内提醒：每 15 秒扫一遍内存里的任务。
 * 桌面端另有系统通知（src-tauri/src/reminders.rs），两条路径互不依赖 ——
 * 前端这条在浏览器版里同样有效，所以演示版也能看到提醒。
 */
export function useReminderTicker(enabled: boolean) {
  useEffect(/* 启用期间立即扫描并每十五秒检查提醒，用本次订阅内的集合防止重复提示。 */ () => {
    if (!enabled) return;
    const fired = new Set<string>();

    /** 仅提示未删除且未完成任务的到期提醒，记住已检查项并跳过超过三十分钟的旧提醒。 */
    const tick = () => {
      const now = nowLocalStamp();
      for (const task of getState().tasks) {
        if (task.deletedAt || task.completedAt || !task.reminderAt) continue;
        const stamp = `${task.id}@${task.reminderAt}`;
        if (fired.has(stamp) || task.reminderAt > now) continue;
        fired.add(stamp);
        if (minutesSince(task.reminderAt, now) > STALE_MINUTES) continue;
        showToast(
          t("提醒：{0}", [task.title]),
          { label: t("查看"), /** 从提醒提示中打开对应任务详情。 */ run: () => openDetail(task.id) },
          'default',
          TOAST_MS,
        );
      }
    };

    tick();
    const timer = window.setInterval(tick, TICK_MS);
    return /* 停止当前订阅的提醒扫描计时器。 */ () => window.clearInterval(timer);
  }, [enabled]);
}
