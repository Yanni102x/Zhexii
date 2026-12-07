import { useEffect, useState } from 'react';
import { todayISO } from '@/lib/date';

/** 午夜以及休眠恢复后刷新所有依赖本地日期的视图。 */
export function useToday(): string {
  const [today, setToday] = useState(todayISO);
  useEffect(/* 立即校准日期，并注册午夜计时、窗口聚焦及可见性监听。 */ () => {
    let timer: ReturnType<typeof setTimeout>;
    /** 刷新本地今天日期并按下一次本地午夜重新安排计时。 */
    const update = () => {
      clearTimeout(timer);
      setToday(todayISO());
      const now = new Date();
      const midnight = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
      timer = setTimeout(update, midnight.getTime() - now.getTime() + 50);
    };
    update();
    window.addEventListener('focus', update);
    document.addEventListener('visibilitychange', update);
    return /* 取消午夜计时并移除聚焦和可见性监听。 */ () => {
      clearTimeout(timer);
      window.removeEventListener('focus', update);
      document.removeEventListener('visibilitychange', update);
    };
  }, []);
  return today;
}
