import { useEffect, useRef, useState } from 'react';
import { getDatasetGeneration } from '@/data/store';

/**
 * 文本字段：输入时即时反馈，停顿 `delay` 毫秒后提交；调用方可在失焦/回车时调用 `flush` 立即提交。
 * 外部刷新只替换未编辑的字段；提交返回 false 时保留草稿，数据集替换后丢弃旧会话提交。
 */
export function useField(value: string, commit: (next: string) => boolean | void, delay = 450) {
  const datasetGeneration = getDatasetGeneration();
  const generation = useRef(datasetGeneration);
  const [local, setLocal] = useState(value);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const dirty = useRef(false);
  const latest = useRef({ local, value, commit });
  latest.current = { local, value, commit };

  useEffect(/* 完整数据集替换时重建字段基准；普通刷新仅接纳未编辑字段。 */ () => {
    if (generation.current !== getDatasetGeneration()) {
      generation.current = getDatasetGeneration();
      dirty.current = false;
      clearTimeout(timer.current);
      setLocal(value);
    } else if (!dirty.current) setLocal(value);
  }, [value, datasetGeneration]);

  useEffect(/* 注册卸载时提交字段的清理回调。 */ () => /* 卸载只提交当前会话仍未写出的输入，不返回提交状态给 React。 */ () => { flush(); }, []);

  useEffect(/* 监听统一提交、离开页面和页面隐藏事件以尽早写出字段草稿。 */ () => {
    /** 页面转为隐藏时立即提交本地字段。 */
    const hidden = () => { if (document.visibilityState === 'hidden') flush(); };
    window.addEventListener('pt:flush-fields', flush);
    window.addEventListener('pagehide', flush);
    document.addEventListener('visibilitychange', hidden);
    return /* 移除字段提交相关的窗口和文档监听。 */ () => {
      window.removeEventListener('pt:flush-fields', flush);
      window.removeEventListener('pagehide', flush);
      document.removeEventListener('visibilitychange', hidden);
    };
  }, []);

  /** 仅在 store 明确接收后清除脏标记；屏障拒绝可再次提交，旧数据集清理不能写入新数据集。 */
  function flush(): boolean {
    clearTimeout(timer.current);
    if (generation.current !== getDatasetGeneration()) {
      dirty.current = false;
      return true;
    }
    if (!dirty.current) return true;
    const { local: next, value: prev, commit: doCommit } = latest.current;
    if (next !== prev && doCommit(next) === false) return false;
    dirty.current = false;
    latest.current = { ...latest.current, value: next };
    return true;
  }

  /** 立即反馈输入并更新脏标记，重置防抖计时后安排提交。 */
  function onChange(next: string) {
    dirty.current = next !== latest.current.value;
    latest.current = { ...latest.current, local: next };
    setLocal(next);
    clearTimeout(timer.current);
    timer.current = setTimeout(flush, delay);
  }

  return { value: local, onChange, flush, set: setLocal };
}
