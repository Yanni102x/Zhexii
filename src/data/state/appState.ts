import type { AppState } from './types';

/** 创建包含空数据容器和默认视图的加载状态。 */
export function createInitialState(): AppState {
  return {
    status: 'loading', error: null, saveError: null, saveFailures: [], saveRetrying: false, datasetReplacing: false, dbPath: '',
    lists: [], groups: [], tasks: [], steps: [], attachments: [], settings: {},
    view: { kind: 'myday' }, sortBy: {}, searchQuery: '', detailId: null,
    focusId: null, selected: [], editingListId: null, completedOpen: {}, toast: null,
  };
}

// Actions import this live binding; all publication stays inside this module.
export let state: AppState = createInitialState();
const listeners = new Set<() => void>();

/** 返回当前应用状态快照。 */
export function getState(): AppState {
  return state;
}

/** 替换当前状态并同步通知全部订阅者。 */
function publish(next: AppState) {
  state = next;
  for (const listener of listeners) listener();
}

/** 仅在补丁值实际变化时合并状态并发布更新。 */
export function setState(patch: Partial<AppState>) {
  if (Object.keys(patch).every(/* 确认所有字段都满足此处校验条件。 */ key => Object.is(state[key as keyof AppState], patch[key as keyof AppState]))) return;
  publish({ ...state, ...patch });
}

/** Reset creates fresh containers so later sessions cannot share mutable data. */
/** 创建新的初始状态并发布，避免后续会话共享可变容器。 */
export function clearState() {
  publish(createInitialState());
}

/** 注册状态变更监听器并返回取消订阅函数。 */
export function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return /* 从订阅者集合中移除此监听器。 */ () => { listeners.delete(listener); };
}
