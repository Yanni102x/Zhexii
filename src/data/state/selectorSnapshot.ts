export type Equality<T> = (previous: T, next: T) => boolean;

/**
 * One cache per selector consumer. Repeated reads of the same source snapshot
 * never allocate a new selection, even when the selector returns an object.
 * Equal selections retain their identity across different source snapshots.
 */
/** 为单个订阅者缓存 selector 结果；相同快照复用结果，相等选择保留引用。 */
export function createSelectorSnapshot<State, Selection>(
  getSnapshot: () => State,
  selector: (state: State) => Selection,
  isEqual: Equality<Selection> = Object.is,
): () => Selection {
  let cached: { state: State; selection: Selection } | undefined;
  return /* 源快照相同时复用缓存；新选择相等时保留此前结果的身份。 */ () => {
    const state = getSnapshot();
    if (cached && Object.is(cached.state, state)) return cached.selection;
    const next = selector(state);
    const selection = cached && isEqual(cached.selection, next) ? cached.selection : next;
    cached = { state, selection };
    return selection;
  };
}
