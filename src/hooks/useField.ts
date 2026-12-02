import { useEffect, useRef, useState } from 'react';

/**
 * 文本字段：输入时即时反馈，停顿 `delay` 毫秒后提交，失焦/回车立即提交。
 * 外部刷新只替换未编辑的字段，保留尚未提交的输入。
 */
export function useField(value: string, commit: (next: string) => void, delay = 450) {
  const [local, setLocal] = useState(value);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const dirty = useRef(false);
  const latest = useRef({ local, value, commit });
  latest.current = { local, value, commit };

  useEffect(() => {
    if (!dirty.current) setLocal(value);
  }, [value]);

  useEffect(() => () => flush(), []);

  useEffect(() => {
    const hidden = () => { if (document.visibilityState === 'hidden') flush(); };
    window.addEventListener('pt:flush-fields', flush);
    window.addEventListener('pagehide', flush);
    document.addEventListener('visibilitychange', hidden);
    return () => {
      window.removeEventListener('pt:flush-fields', flush);
      window.removeEventListener('pagehide', flush);
      document.removeEventListener('visibilitychange', hidden);
    };
  }, []);

  function flush() {
    clearTimeout(timer.current);
    if (!dirty.current) return;
    dirty.current = false;
    const { local: next, value: prev, commit: doCommit } = latest.current;
    if (next !== prev) {
      latest.current = { ...latest.current, value: next };
      doCommit(next);
    }
  }

  function onChange(next: string) {
    dirty.current = next !== latest.current.value;
    latest.current = { ...latest.current, local: next };
    setLocal(next);
    clearTimeout(timer.current);
    timer.current = setTimeout(flush, delay);
  }

  return { value: local, onChange, flush, set: setLocal };
}
