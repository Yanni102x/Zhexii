import { useRef, useState } from 'react';
import { toggleComplete } from '@/data/store';
import { fadeCompletedTask } from '@/lib/completionMotion';

export function useTaskCompletion(id: string, completed: boolean) {
  const rowRef = useRef<HTMLDivElement>(null);
  const busy = useRef(false);
  const [pending, setPending] = useState(false);
  const complete = async () => {
    if (busy.current) return;
    busy.current = true;
    setPending(!completed);
    try {
      await toggleComplete(id, completed ? undefined : () => fadeCompletedTask(rowRef.current));
    } finally {
      busy.current = false;
      setPending(false);
    }
  };
  return { rowRef, pending, checked: completed || pending, complete };
}
