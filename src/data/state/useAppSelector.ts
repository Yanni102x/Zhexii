import { useEffect, useMemo, useRef, useSyncExternalStore } from 'react';
import { getState, subscribe } from './appState';
import { createSelectorSnapshot, type Equality } from './selectorSnapshot';
import type { AppState } from './types';

/** Select immutable state; pass equality when returning a derived object/array. */
/** 订阅应用状态并按 selector 与相等比较器稳定派生值的引用。 */
export function useAppSelector<Selection>(
  selector: (state: AppState) => Selection,
  isEqual: Equality<Selection> = Object.is,
): Selection {
  // Keep the last committed selection available when inline selectors change.
  // Each render owns its cache; abandoned concurrent renders cannot replace it.
  const committed = useRef<{ value: Selection } | undefined>(undefined);
  const getSelection = useMemo(/* 为本次 selector 与比较器创建独立的选择缓存。 */ () => {
    let first = true;
    return createSelectorSnapshot(getState, /* 计算选择，并在首次读取相等时复用最近已提交值的身份。 */ state => {
      const next = selector(state);
      if (first) {
        first = false;
        if (committed.current && isEqual(committed.current.value, next)) return committed.current.value;
      }
      return next;
    }, isEqual);
  }, [selector, isEqual]);
  const selection = useSyncExternalStore(subscribe, getSelection, getSelection);
  useEffect(/* 提交后记住选择值，供后续 selector 缓存首次读取时比较复用。 */ () => { committed.current = { value: selection }; }, [selection]);
  return selection;
}

/** 订阅并返回完整应用状态。 */
export function useAppState(): AppState {
  return useSyncExternalStore(subscribe, getState, getState);
}
