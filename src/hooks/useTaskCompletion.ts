import { useRef, useState } from 'react';
import { toggleComplete } from '@/data/store';
import { fadeCompletedTask } from '@/lib/completionMotion';

/** 为任务行维护完成操作的防重入状态、乐观勾选状态，以及保存成功、更新视图前的淡出动画。 */
export function useTaskCompletion(id: string, completed: boolean) {
  const rowRef = useRef<HTMLDivElement>(null);
  const busy = useRef(false);
  const [pending, setPending] = useState(false);
  /** 阻止并发点击；完成时提供保存后的淡出回调，恢复时不提供动画回调，并最终清除忙碌状态。 */
  const complete = async () => {
    if (busy.current) return;
    busy.current = true;
    setPending(!completed);
    try {
      await toggleComplete(id, completed ? undefined : /* 作为完成操作的回调，播放当前任务行的淡出动画。 */ () => fadeCompletedTask(rowRef.current));
    } finally {
      busy.current = false;
      setPending(false);
    }
  };
  return { rowRef, pending, checked: completed || pending, complete };
}
