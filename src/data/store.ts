import { displayListName, getLanguage, LANGUAGE_SETTING, normalizeLanguage, setLanguage, systemMessage, t } from '@/lib/i18n';
import { useSyncExternalStore } from 'react';
import { emit as emitEvent } from '@tauri-apps/api/event';
import { isNative, type Backend } from './backend';
import { tauriBackend } from './backendTauri';
import { browserBackend } from './backendBrowser';
import { defaultList, type SortMode } from './selectors';
import type { Attachment, Bootstrap, ListGroup, RepeatRule, Step, Task, TaskList, View } from './types';
import { serializeRepeat } from './repeat';
import { formatDueLabel, nowStamp, todayISO } from '@/lib/date';
import { playCompleteChime } from '@/lib/sound';
import { between, uid } from '@/lib/id';
import { portableSnapshot, sharedPreferences } from './privacy';
import { encryptBackup, decryptBackup } from './crypto';

export const backend: Backend = isNative() ? tauriBackend : browserBackend;

export interface Toast {
  id: string;
  text: string;
  tone?: 'default' | 'danger';
  action?: { label: string; run: () => void };
}

export interface AppState {
  status: 'loading' | 'ready' | 'error';
  error: string | null;
  saveError: string | null;
  dbPath: string;
  lists: TaskList[];
  groups: ListGroup[];
  tasks: Task[];
  steps: Step[];
  attachments: Attachment[];
  settings: Record<string, string>;

  view: View;
  /** 每个视图（我的一天 / 每个清单）各自的排序方式 */
  sortBy: Record<string, SortMode>;
  searchQuery: string;

  detailId: string | null;
  focusId: string | null;
  selected: string[];
  editingListId: string | null;
  completedOpen: Record<string, boolean>;

  toast: Toast | null;
}

const initialState: AppState = {
  status: 'loading',
  error: null,
  saveError: null,
  dbPath: '',
  lists: [],
  groups: [],
  tasks: [],
  steps: [],
  attachments: [],
  settings: {},
  view: { kind: 'myday' },
  sortBy: {},
  searchQuery: '',
  detailId: null,
  focusId: null,
  selected: [],
  editingListId: null,
  completedOpen: {},
  toast: null,
};

let state: AppState = initialState;
let stateGeneration = 0;
const listeners = new Set<() => void>();

function emit() {
  for (const l of listeners) l();
}

function set(patch: Partial<AppState>) {
  state = { ...state, ...patch };
  emit();
}

export function getState(): AppState {
  return state;
}

export function clearBrowserState() {
  if (backend.kind !== 'browser') return;
  stateGeneration++;
  clearTimeout(toastTimer);
  state = { ...initialState };
  emit();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useAppState(): AppState {
  return useSyncExternalStore(subscribe, getState, getState);
}

// =============================================================================
//  基础工具
// =============================================================================

function fail(e: unknown) {
  console.error(e);
  showToast(systemMessage(e) || t('操作失败'), undefined, 'danger');
}

let writeRevision = 0;
const pendingWrites = new Set<Promise<unknown>>();
const completionPresentations = new Map<string, Promise<unknown>>();
export function hasPendingWrites(): boolean { return pendingWrites.size > 0 || completionPresentations.size > 0; }

function persistWrite<T>(operation: Promise<T>, preserveUnsaved = true): Promise<T> {
  writeRevision++;
  pendingWrites.add(operation);
  void operation.then(() => pendingWrites.delete(operation), (error) => {
    pendingWrites.delete(operation);
    if (preserveUnsaved && backend.kind === 'browser') set({ saveError: systemMessage(error) });
  });
  return operation;
}

export async function waitForWrites() {
  while (hasPendingWrites()) await Promise.allSettled([...pendingWrites, ...completionPresentations.values()]);
}

let toastTimer: ReturnType<typeof setTimeout> | undefined;

export function showToast(
  text: string,
  action?: { label: string; run: () => void },
  tone: 'default' | 'danger' = 'default',
  duration?: number,
) {
  const toast: Toast = { id: uid(), text, action, tone };
  set({ toast });
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => dismissToast(toast.id), duration ?? (action ? 6500 : 3200));
}

export function dismissToast(id?: string) {
  if (id && state.toast?.id !== id) return;
  set({ toast: null });
}

function setting(key: string) {
  return state.settings[key];
}

// =============================================================================
//  启动
// =============================================================================

function applyData(data: Bootstrap) {
  const settings = { ...data.settings };
  settings.language = normalizeLanguage(settings.language);
  setLanguage(settings.language);
  // 兼容旧版把宣纸放在配色中的设置，保留用户选择的纸色外观。
  if (settings.accent === 'paper') {
    settings.theme = 'paper';
    settings.accent = 'people';
  } else if (settings.accent === 'fluent') {
    settings.accent = 'tianqing';
  }
  state = {
    ...state,
    dbPath: data.dbPath,
    lists: data.lists,
    groups: data.groups,
    tasks: data.tasks,
    steps: data.steps,
    attachments: data.attachments ?? [],
    settings,
    sortBy: parseSortMap(data.settings['ui.sort']),
    completedOpen: parseBoolMap(data.settings['ui.completedOpen']),
  };
  emit();
  for (const key of ['theme', 'accent']) {
    if (settings[key] !== data.settings[key]) {
      persistWrite(backend.settingsPut(key, settings[key])).catch(fail);
    }
  }
}

/** 首次载入：窗口刚创建时后端可能还没准备好状态，短暂重试几次 */
export async function init() {
  const generation = stateGeneration;
  for (let attempt = 0; attempt < 12; attempt++) {
    try {
      const data = await backend.bootstrap();
      if (generation !== stateGeneration) return;
      state = { ...state, status: 'ready', view: firstView() };
      applyData(data);
      return;
    } catch (e) {
      if (generation !== stateGeneration) return;
      if (attempt === 11) {
        console.error(e);
        set({ status: 'error', error: String(e) });
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
  }
}

let refreshJob: Promise<void> | null = null;
let refreshRequested = false;

/** 等待正在保存的修改；读取期间出现新写入或新同步通知时，丢弃旧快照并重读。 */
export function refreshFromBackend(): Promise<void> {
  // Preserve unsaved edits for recovery instead of replacing them on focus or a cross-tab event.
  if (state.saveError) return Promise.resolve();
  refreshRequested = true;
  if (!refreshJob) {
    const generation = stateGeneration;
    refreshJob = (async () => {
      do {
        refreshRequested = false;
        await waitForWrites();
        if (state.saveError || generation !== stateGeneration) return;
        const revision = writeRevision;
        const data = await backend.bootstrap();
        if (state.saveError || generation !== stateGeneration) return;
        if (revision !== writeRevision || refreshRequested) {
          refreshRequested = true;
          continue;
        }
        applyData(data);
      } while (refreshRequested);
    })().finally(() => { refreshJob = null; });
  }
  return refreshJob;
}

function parseSortMap(raw: string | undefined): Record<string, SortMode> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as Record<string, string>;
    const out: Record<string, SortMode> = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (['manual', 'due', 'added', 'alpha', 'important'].includes(value)) {
        out[key] = value as SortMode;
      }
    }
    return out;
  } catch {
    return {};
  }
}

function parseBoolMap(raw: string | undefined): Record<string, boolean> {
  if (!raw) return {};
  try {
    return JSON.parse(raw) as Record<string, boolean>;
  } catch {
    return {};
  }
}

function firstView(): View {
  return { kind: 'myday' };
}

// =============================================================================
//  主题 / 偏好
// =============================================================================

export type ThemeMode = 'light' | 'dark' | 'paper' | 'system';

export function themeMode(): ThemeMode {
  const v = setting('theme');
  return v === 'dark' || v === 'light' || v === 'paper' ? v : 'system';
}

export function accentName(): string {
  return setting('accent') || 'people';
}

export function setTheme(mode: ThemeMode) {
  setSetting('theme', mode);
}

export function setAccent(accent: string) {
  setSetting('accent', accent);
}

export function setSetting(key: string, value: string) {
  void saveSetting(key, value).catch(fail);
}

/** 需要依赖保存结果的操作必须 await；失败时还原当前尚未被再次编辑的设置。 */
export async function saveSetting(key: string, value: string) {
  if (key === LANGUAGE_SETTING) value = normalizeLanguage(value);
  const previous = state.settings[key];
  if (key === LANGUAGE_SETTING) setLanguage(value);
  set({ settings: { ...state.settings, [key]: value } });
  try {
    await persistWrite(backend.settingsPut(key, value));
    if (key === LANGUAGE_SETTING && backend.kind === 'tauri') {
      void emitEvent('pt:language-changed', getLanguage()).catch(() => undefined);
    }
  } catch (error) {
    if (state.settings[key] === value) {
      const settings = { ...state.settings };
      if (previous === undefined) delete settings[key];
      else settings[key] = previous;
      if (key === LANGUAGE_SETTING) setLanguage(previous);
      set({ settings });
    }
    throw error;
  }
}

export function setSortMode(mode: SortMode) {
  const key = sortKeyOf(state.view);
  const next = { ...state.sortBy, [key]: mode };
  set({ sortBy: next });
  setSetting('ui.sort', JSON.stringify(next));
}

/** 已完成区块展开状态：持久化，重启后保持 */
function persistCompleted() {
  setSetting('ui.completedOpen', JSON.stringify(state.completedOpen));
}

// =============================================================================
//  导航
// =============================================================================

export function setView(view: View) {
  set({ view, selected: [], focusId: null, detailId: null, editingListId: null });
}

export function openSearch(query: string) {
  set({ searchQuery: query, view: { kind: 'search', query }, selected: [], detailId: null });
}

export function openDetail(id: string | null) {
  set({ detailId: id });
}

export function setFocus(id: string | null) {
  set({ focusId: id });
}

export function toggleCompletedOpen(key: string) {
  set({ completedOpen: { ...state.completedOpen, [key]: !state.completedOpen[key] } });
  persistCompleted();
}

export function startRenameList(id: string | null) {
  set({ editingListId: id });
}

// =============================================================================
//  任务
// =============================================================================

export interface NewTaskInput {
  title: string;
  listId?: string;
  myDay?: boolean;
  dueDate?: string | null;
  important?: boolean;
}

function nextSortOrder(listId: string): number {
  const inList = state.tasks.filter((t) => t.listId === listId);
  return inList.reduce((max, t) => Math.max(max, t.sortOrder), 0) + 1;
}

function nextMyDayOrder(): number {
  const today = todayISO();
  const inDay = state.tasks.filter((t) => t.myDayDate === today);
  return inDay.reduce((max, t) => Math.max(max, t.myDayOrder), 0) + 1;
}

export function addTask(input: NewTaskInput): Task {
  const list = input.listId
    ? (state.lists.find((l) => l.id === input.listId) ?? defaultList(state))
    : defaultList(state);
  const now = nowStamp();
  const task: Task = {
    id: uid(),
    listId: list.id,
    title: input.title.trim(),
    note: '',
    isImportant: input.important ?? false,
    dueDate: input.dueDate ?? null,
    reminderAt: null,
    repeatRule: null,
    myDayDate: input.myDay ? todayISO() : null,
    myDayOrder: input.myDay ? nextMyDayOrder() : 0,
    completedAt: null,
    seriesId: null,
    sortOrder: nextSortOrder(list.id),
    flagSource: null,
    createdAt: now,
    updatedAt: now,
    deletedAt: null,
  };
  set({ tasks: [...state.tasks, task] });
  persistWrite(backend.taskPut(task)).catch(fail);
  return task;
}

function replaceTask(task: Task) {
  replaceTasks([task]);
}

function replaceTasks(tasks: Task[]) {
  if (!tasks.length) return;
  const byId = new Map(tasks.map((task) => [task.id, task]));
  const previous = state.tasks.filter((task) => byId.has(task.id));
  set({ tasks: state.tasks.map((task) => byId.get(task.id) ?? task) });
  persistWrite(tasks.length === 1
    ? backend.taskPut(tasks[0], previous[0])
    : backend.tasksPut(tasks, previous)).catch(fail);
}

export function updateTask(id: string, patch: Partial<Task>) {
  const task = state.tasks.find((t) => t.id === id);
  if (!task) return;
  replaceTask({ ...task, ...patch, updatedAt: nowStamp() });
}

export function deleteTasks(ids: string[]) {
  if (!ids.length) return;
  const removed = state.tasks.filter((t) => ids.includes(t.id));
  set({
    tasks: state.tasks.filter((t) => !ids.includes(t.id)),
    steps: state.steps.filter((s) => !ids.includes(s.taskId)),
    attachments: state.attachments.filter((a) => !ids.includes(a.taskId)),
    selected: state.selected.filter((s) => !ids.includes(s)),
    detailId: state.detailId && ids.includes(state.detailId) ? null : state.detailId,
  });
  const deletion = persistWrite(Promise.all(ids.map((id) => backend.taskDelete(id))));
  void deletion.catch(fail);

  showToast(removed.length > 1 ? t("已删除 {0} 个任务", [removed.length]) : t("已删除任务"), {
    label: t("撤销"),
    run: async () => {
      try {
        await deletion;
        await persistWrite(Promise.all(removed.map((task) => backend.taskRestore(task.id))));
        await refreshFromBackend();
      } catch (error) {
        fail(error);
      }
    },
  });
}

const completionIntents = new Map<string, { completed: boolean }>();

export async function toggleComplete(id: string, beforePresent?: () => Promise<void>) {
  const task = state.tasks.find((t) => t.id === id);
  if (!task) return;
  const completed = !(completionIntents.get(id)?.completed ?? !!task.completedAt);
  const intent = { completed };
  completionIntents.set(id, intent);
  const preceding = [...pendingWrites];
  const previousPresentation = completionPresentations.get(id);
  if (previousPresentation) preceding.push(previousPresentation);
  const generation = stateGeneration;
  const committed = persistWrite(Promise.all(preceding).then(() => backend.taskSetCompleted(id, completed, todayISO())), false);
  const operation = committed.then(async result => {
    if (generation !== stateGeneration || !state.tasks.some(row => row.id === id)) return;
    // Persist first; a short exit animation must never delay the actual save.
    if (completed && beforePresent) {
      try { await beforePresent(); } catch { /* Presentation cannot undo a successful save. */ }
      if (generation !== stateGeneration || !state.tasks.some(row => row.id === id)) return;
    }
    const successor = result.successor;
    const added = successor && !state.tasks.some(row => row.id === successor.id);
    set({ tasks: [...state.tasks.map(row => row.id !== id ? row : row === task ? result.task : {
      ...row, completedAt: result.task.completedAt,
      updatedAt: Date.parse(row.updatedAt) > Date.parse(result.task.updatedAt) ? row.updatedAt : result.task.updatedAt,
    }), ...(added ? [successor] : [])],
      steps: added ? [...state.steps, ...result.steps] : state.steps });
    if (completed && setting('sound') !== 'off') playCompleteChime();
    if (successor?.dueDate) showToast(t('已完成，下次在 {0}', [formatDueLabel(successor.dueDate)]));
  });
  completionPresentations.set(id, operation);
  try { await operation; }
  catch (error) {
    if (generation !== stateGeneration) return;
    fail(error);
  }
  finally {
    if (completionIntents.get(id) === intent) completionIntents.delete(id);
    if (completionPresentations.get(id) === operation) completionPresentations.delete(id);
  }
}

export function toggleImportant(id: string) {
  const task = state.tasks.find((t) => t.id === id);
  if (!task) return;
  replaceTask({ ...task, isImportant: !task.isImportant, updatedAt: nowStamp() });
}

export function addToMyDay(ids: string[]) {
  const today = todayISO();
  let order = nextMyDayOrder();
  const next = state.tasks.map((t) => {
    if (!ids.includes(t.id)) return t;
    return { ...t, myDayDate: today, myDayOrder: order++, updatedAt: nowStamp() };
  });
  if (next.every((t, i) => t === state.tasks[i])) return;
  replaceTasks(next.filter((t) => ids.includes(t.id)));
}

export function removeFromMyDay(ids: string[]) {
  const next = state.tasks.map((t) =>
    ids.includes(t.id) ? { ...t, myDayDate: null, updatedAt: nowStamp() } : t,
  );
  replaceTasks(next.filter((t) => ids.includes(t.id)));
}

export function clearMyDay() {
  const today = todayISO();
  const ids = state.tasks.filter((t) => t.myDayDate === today).map((t) => t.id);
  if (!ids.length) return;
  removeFromMyDay(ids);
  showToast(t("已清空我的一天"));
}

export function setDueDate(id: string, dueDate: string | null) {
  const task = state.tasks.find((t) => t.id === id);
  if (!task) return;
  // 截止日期与提醒时间是独立字段；调整截止日不应重排或清除提醒。
  replaceTask({ ...task, dueDate, updatedAt: nowStamp() });
}

export function setReminder(id: string, reminderAt: string | null) {
  updateTask(id, { reminderAt });
}

export function setRepeat(id: string, rule: RepeatRule | null) {
  updateTask(id, { repeatRule: serializeRepeat(rule) });
}

export function setNote(id: string, note: string) {
  updateTask(id, { note });
}

export function setTitle(id: string, title: string) {
  updateTask(id, { title });
}

// =============================================================================
//  步骤
// =============================================================================

function writeSteps(taskId: string, steps: Step[]) {
  const task = state.tasks.find((t) => t.id === taskId);
  if (!task) return;
  const updatedAt = new Date(Math.max(Date.now(), Date.parse(task.updatedAt) + 1)).toISOString();
  set({
    tasks: state.tasks.map((t) => t.id === taskId ? { ...t, updatedAt } : t),
    steps: [...state.steps.filter((s) => s.taskId !== taskId), ...steps],
  });
  persistWrite(backend.stepsReplace(taskId, steps)).catch(fail);
}

export function addStep(taskId: string, title: string): Step | null {
  const text = title.trim();
  if (!text) return null;
  const current = state.steps.filter((s) => s.taskId === taskId);
  const step: Step = {
    id: uid(),
    taskId,
    title: text,
    completedAt: null,
    sortOrder: current.reduce((m, s) => Math.max(m, s.sortOrder), 0) + 1,
    createdAt: nowStamp(),
  };
  writeSteps(taskId, [...current, step]);
  const task = state.tasks.find((t) => t.id === taskId);
  if (task?.completedAt) replaceTask({ ...task, completedAt: null, updatedAt: nowStamp() });
  return step;
}

export function updateStep(taskId: string, stepId: string, patch: Partial<Step>) {
  const current = state.steps.filter((s) => s.taskId === taskId);
  writeSteps(
    taskId,
    current.map((s) => (s.id === stepId ? { ...s, ...patch } : s)),
  );
}

export function toggleStep(taskId: string, stepId: string) {
  const current = state.steps.filter((s) => s.taskId === taskId);
  const step = current.find((s) => s.id === stepId);
  if (!step) return;
  writeSteps(
    taskId,
    current.map((s) => (s.id === stepId ? { ...s, completedAt: s.completedAt ? null : nowStamp() } : s)),
  );
}

export function deleteStep(taskId: string, stepId: string) {
  writeSteps(
    taskId,
    state.steps.filter((s) => s.taskId === taskId && s.id !== stepId),
  );
}

// =============================================================================
//  拖拽 / 排序
// =============================================================================

/** 把任务放到 listId 中 prev 与 next 之间（两者可为 null 表示首/尾） */
export function moveTask(taskId: string, listId: string, prevId: string | null, nextId: string | null) {
  const task = state.tasks.find((t) => t.id === taskId);
  if (!task) return;
  const prev = prevId ? state.tasks.find((t) => t.id === prevId) : null;
  const next = nextId ? state.tasks.find((t) => t.id === nextId) : null;
  const sortOrder = between(prev?.sortOrder, next?.sortOrder);
  replaceTask({
    ...task,
    listId,
    sortOrder,
    // 拖到别的清单时，保留原「我的一天」状态（To Do 的行为）
    updatedAt: nowStamp(),
  });
}

export function moveTaskToListEnd(taskId: string, listId: string) {
  const task = state.tasks.find((t) => t.id === taskId);
  if (!task) return;
  const max = state.tasks
    .filter((t) => t.listId === listId && t.id !== taskId)
    .reduce((m, t) => Math.max(m, t.sortOrder), 0);
  const list = state.lists.find((l) => l.id === listId);
  replaceTask({ ...task, listId, sortOrder: max + 1, updatedAt: nowStamp() });
  if (list) showToast(t("已移动到「{0}」", [displayListName(list)]));
}

export function moveMyDayTask(taskId: string, prevId: string | null, nextId: string | null) {
  const task = state.tasks.find((t) => t.id === taskId);
  if (!task) return;
  const prev = prevId ? state.tasks.find((t) => t.id === prevId) : null;
  const next = nextId ? state.tasks.find((t) => t.id === nextId) : null;
  replaceTask({
    ...task,
    myDayOrder: between(prev?.myDayOrder, next?.myDayOrder),
    updatedAt: nowStamp(),
  });
}

/** 分数排序：把 n 条塞进 (lo, hi) 之间。n=1 时就取中点 */
function placeOrders(n: number, lo: number, hi: number): number[] {
  const gap = hi - lo;
  if (n === 1) return [lo + gap / 2];
  const step = gap / (n + 1);
  return Array.from({ length: n }, (_, index) => lo + step * (index + 1));
}

/** 间隙被切得太碎时，把清单重排成整数序号（一次修好，之后又能切很久） */
function renumberList(listId: string) {
  const rows = state.tasks
    .filter((t) => t.listId === listId)
    .sort((a, b) => a.sortOrder - b.sortOrder);
  const ordered = new Map(rows.map((task, index) => [task.id, index + 1]));
  const patched = rows.map((task) => ({ ...task, sortOrder: ordered.get(task.id) ?? task.sortOrder, updatedAt: nowStamp() }));
  replaceTasks(patched);
}

/** 把一组任务放到 prev 与 next 之间（多选拖拽 / 单条拖拽都走这里） */
export function moveTasks(
  ids: string[],
  listId: string | null,
  prevId: string | null,
  nextId: string | null,
) {
  const moving = ids.filter((id) => state.tasks.some((t) => t.id === id));
  if (!moving.length) return;
  const targetList = listId ?? state.tasks.find((t) => t.id === moving[0])?.listId;
  if (!targetList) return;

  const readSlot = () => {
    const prev = prevId ? state.tasks.find((t) => t.id === prevId) : null;
    const next = nextId ? state.tasks.find((t) => t.id === nextId) : null;
    const lo = prev?.sortOrder ?? (next ? next.sortOrder - (moving.length + 1) : 0);
    const hi = next?.sortOrder ?? lo + moving.length + 1;
    return { lo, hi };
  };

  let { lo, hi } = readSlot();
  if (hi - lo < 0.001 * (moving.length + 1)) {
    renumberList(targetList);
    ({ lo, hi } = readSlot());
  }

  const orders = placeOrders(moving.length, lo, hi);
  const now = nowStamp();
  const patched = new Map<string, Task>();
  moving.forEach((id, index) => {
    const task = state.tasks.find((t) => t.id === id);
    if (!task) return;
    patched.set(id, {
      ...task,
      listId: targetList,
      sortOrder: orders[index],
      updatedAt: now,
    });
  });

  replaceTasks([...patched.values()]);
}

/** 我的一天的多选拖拽（顺序走 myDayOrder，不动 listId） */
export function moveMyDayTasks(ids: string[], prevId: string | null, nextId: string | null) {
  const moving = ids.filter((id) => state.tasks.some((t) => t.id === id));
  if (!moving.length) return;

  const prev = prevId ? state.tasks.find((t) => t.id === prevId) : null;
  const next = nextId ? state.tasks.find((t) => t.id === nextId) : null;
  const lo = prev?.myDayOrder ?? (next ? next.myDayOrder - (moving.length + 1) : 0);
  const hi = next?.myDayOrder ?? lo + moving.length + 1;

  const orders = placeOrders(moving.length, lo, hi);
  const now = nowStamp();
  const patched = new Map<string, Task>();
  moving.forEach((id, index) => {
    const task = state.tasks.find((t) => t.id === id);
    if (!task) return;
    patched.set(id, { ...task, myDayOrder: orders[index], updatedAt: now });
  });

  replaceTasks([...patched.values()]);
}

/** 步骤拖拽排序 */
export function reorderSteps(taskId: string, orderedIds: string[]) {
  const current = state.steps.filter((s) => s.taskId === taskId);
  const next = orderedIds
    .map((id, index) => {
      const step = current.find((s) => s.id === id);
      return step ? { ...step, sortOrder: index + 1 } : null;
    })
    .filter((step): step is Step => step !== null);
  writeSteps(taskId, next);
}

export function moveList(listId: string, groupId: string | null, prevId: string | null, nextId: string | null) {
  const list = state.lists.find((l) => l.id === listId);
  if (!list) return;
  const prev = prevId ? state.lists.find((l) => l.id === prevId) : null;
  const next = nextId ? state.lists.find((l) => l.id === nextId) : null;
  const patched: TaskList = {
    ...list,
    groupId,
    sortOrder: between(prev?.sortOrder, next?.sortOrder),
    updatedAt: nowStamp(),
  };
  set({ lists: state.lists.map((l) => (l.id === listId ? patched : l)) });
  persistWrite(backend.listPut(patched, list)).catch(fail);
}

// =============================================================================
//  清单 / 分组
// =============================================================================

export function createList(name: string, options: { emoji?: string; color?: string; groupId?: string | null } = {}) {
  const now = nowStamp();
  const list: TaskList = {
    id: uid(),
    name: name.trim() || t("未命名清单"),
    emoji: options.emoji ?? '',
    color: options.color ?? 'slate',
    groupId: options.groupId ?? null,
    isDefault: false,
    sortOrder: state.lists.reduce((m, l) => Math.max(m, l.sortOrder), 0) + 1,
    createdAt: now,
    updatedAt: now,
    deletedAt: null,
  };
  set({ lists: [...state.lists, list] });
  persistWrite(backend.listPut(list)).catch(fail);
  return list;
}

export function updateList(id: string, patch: Partial<TaskList>) {
  const list = state.lists.find((l) => l.id === id);
  if (!list) return;
  const patched: TaskList = { ...list, ...patch, updatedAt: nowStamp() };
  set({ lists: state.lists.map((l) => (l.id === id ? patched : l)) });
  persistWrite(backend.listPut(patched, list)).catch(fail);
}

export function deleteList(id: string) {
  const list = state.lists.find((l) => l.id === id);
  if (!list || list.isDefault) return;
  const removedTasks = state.tasks.filter((t) => t.listId === id);
  const removedAttachments = state.attachments.filter((a) =>
    removedTasks.some((t) => t.id === a.taskId),
  );
  set({
    lists: state.lists.filter((l) => l.id !== id),
    tasks: state.tasks.filter((t) => t.listId !== id),
    steps: state.steps.filter((s) => !removedTasks.some((task) => task.id === s.taskId)),
    attachments: state.attachments.filter((a) => !removedAttachments.includes(a)),
    detailId: state.detailId && removedTasks.some((t) => t.id === state.detailId) ? null : state.detailId,
    view: state.view.kind === 'list' && state.view.listId === id ? { kind: 'myday' } : state.view,
  });
  const deletion = persistWrite(backend.listDelete(id));
  void deletion.catch(fail);

  showToast(t("已删除清单「{0}」", [list.name]), {
    label: t("撤销"),
    run: async () => {
      try {
        await deletion;
        await persistWrite(backend.listRestore(id));
        await refreshFromBackend();
      } catch (error) {
        fail(error);
      }
    },
  });
}

export function createGroup(name: string) {
  const now = nowStamp();
  const group: ListGroup = {
    id: uid(),
    name: name.trim() || t("未命名分组"),
    sortOrder: state.groups.reduce((m, g) => Math.max(m, g.sortOrder), 0) + 1,
    collapsed: false,
    createdAt: now,
    updatedAt: now,
  };
  set({ groups: [...state.groups, group] });
  persistWrite(backend.groupPut(group)).catch(fail);
  return group;
}

export function updateGroup(id: string, patch: Partial<ListGroup>) {
  const group = state.groups.find((g) => g.id === id);
  if (!group) return;
  const patched: ListGroup = { ...group, ...patch, updatedAt: nowStamp() };
  set({ groups: state.groups.map((g) => (g.id === id ? patched : g)) });
  persistWrite(backend.groupPut(patched)).catch(fail);
}

export function deleteGroup(id: string) {
  set({
    groups: state.groups.filter((g) => g.id !== id),
    lists: state.lists.map((l) => (l.groupId === id ? { ...l, groupId: null } : l)),
  });
  persistWrite(backend.groupDelete(id)).catch(fail);
}

// =============================================================================
//  选择 / 批量
// =============================================================================

export function toggleSelected(id: string, additive: boolean) {
  if (!additive) {
    set({ selected: state.selected.includes(id) ? [] : [id] });
    return;
  }
  set({
    selected: state.selected.includes(id)
      ? state.selected.filter((s) => s !== id)
      : [...state.selected, id],
  });
}

export function setSelected(ids: string[]) {
  set({ selected: ids });
}

export function clearSelection() {
  set({ selected: [] });
}

export function batchComplete() {
  const ids = state.selected;
  if (!ids.length) return;
  for (const id of ids) {
    const t = state.tasks.find((x) => x.id === id);
    if (t && !t.completedAt) toggleComplete(id);
  }
  clearSelection();
}

export function batchMoveToList(listId: string) {
  const ids = state.selected;
  if (!ids.length) return;
  for (const id of ids) {
    const t = state.tasks.find((x) => x.id === id);
    if (t) replaceTask({ ...t, listId, updatedAt: nowStamp() });
  }
  clearSelection();
  showToast(t("已移动 {0} 个任务", [ids.length]));
}


/** 捕获窗（另一个 webview）建好任务后推进来，补进内存即可 */
export function ingestTask(task: Task) {
  if (state.tasks.some((t) => t.id === task.id)) return;
  set({ tasks: [...state.tasks, task] });
}

// =============================================================================
//  附件
// =============================================================================

export function attachmentsOf(taskId: string): Attachment[] {
  return state.attachments
    .filter((a) => a.taskId === taskId)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

export function attachmentCount(taskId: string): number {
  return state.attachments.filter((a) => a.taskId === taskId).length;
}

/** 桌面端：弹系统文件选择框，把文件复制进数据目录 */
export async function pickAttachments(taskId: string) {
  if (backend.kind !== 'tauri') {
    showToast(t("网页版暂不支持附件，请在桌面版里使用"), undefined, 'danger');
    return;
  }
  try {
    const { open } = await import('@tauri-apps/plugin-dialog');
    const picked = await open({ multiple: true, title: t("添加文件"), directory: false });
    const paths: string[] = [];
    if (Array.isArray(picked)) paths.push(...picked);
    else if (picked) paths.push(picked);
    for (const path of paths) {
      try {
        const attachment = await persistWrite(backend.addAttachment(taskId, path));
        set({ attachments: [...state.attachments, attachment] });
      } catch (e) {
        fail(e);
      }
    }
  } catch (e) {
    fail(e);
  }
}

export function removeAttachment(id: string) {
  const target = state.attachments.find((a) => a.id === id);
  if (!target) return;
  set({ attachments: state.attachments.filter((a) => a.id !== id) });
  persistWrite(backend.deleteAttachment(id)).catch(fail);
  showToast(t("已移除附件"));
}

export function openAttachment(id: string) {
  backend.openAttachment(id).catch(fail);
}

export function revealAttachment(id: string) {
  backend.revealAttachment(id).catch(fail);
}

// =============================================================================
//  分组排序
// =============================================================================

export function moveGroup(groupId: string, prevId: string | null, nextId: string | null) {
  const group = state.groups.find((g) => g.id === groupId);
  if (!group) return;
  const prev = prevId ? state.groups.find((g) => g.id === prevId) : null;
  const next = nextId ? state.groups.find((g) => g.id === nextId) : null;
  const patched: ListGroup = {
    ...group,
    sortOrder: between(prev?.sortOrder, next?.sortOrder),
    updatedAt: nowStamp(),
  };
  set({ groups: state.groups.map((g) => (g.id === groupId ? patched : g)) });
  persistWrite(backend.groupPut(patched)).catch(fail);
}

/** 把任务拖到侧栏「重要」上 = 打星 */
export function markImportant(ids: string[]) {
  const touched = state.tasks.filter((t) => ids.includes(t.id) && !t.isImportant);
  if (!touched.length) return;
  const next = state.tasks.map((t) =>
    ids.includes(t.id) ? { ...t, isImportant: true, updatedAt: nowStamp() } : t,
  );
  replaceTasks(next.filter((t) => ids.includes(t.id)));
}

// =============================================================================
//  备份
// =============================================================================

export async function exportSnapshot(password?: string): Promise<boolean> {
  try {
    if (typeof window !== 'undefined') window.dispatchEvent(new Event('pt:flush-fields'));
    await waitForWrites();
    let json = state.saveError ? JSON.stringify({
      format: 'peoples-todo/snapshot', version: 1, exportedAt: nowStamp(),
      lists: state.lists, groups: state.groups, tasks: state.tasks, steps: state.steps, settings: backend.kind === 'browser' ? sharedPreferences(state.settings) : state.settings,
    }, null, 2) : await backend.snapshotExport();
    if (backend.kind === 'browser') json = JSON.stringify(portableSnapshot(JSON.parse(json)), null, 2);
    if (password) json = await encryptBackup(json, password);
    const blob = new Blob([json], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = password ? `Zhexii-encrypted-${todayISO()}.json` : t("褶隙-备份-{0}.json", [todayISO()]);
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
    showToast(t("已发起备份下载，请确认文件已保存。"));
    return true;
  } catch (e) {
    fail(e);
    return false;
  }
}

export async function importSnapshot(json: string, password?: string): Promise<boolean> {
  // 先提交当前字段，再替换数据，防止详情卸载时将旧草稿写回新备份。
  if (typeof document !== 'undefined' && document.activeElement instanceof HTMLElement) {
    document.activeElement.blur();
  }
  try {
    const parsed = JSON.parse(json);
    if (parsed?.format === 'arclet/encrypted') {
      if (!password) throw new Error('请输入备份密码');
      json = await decryptBackup(json, password);
    }
    await waitForWrites();
    await persistWrite(backend.snapshotImport(json));
    set({ saveError: null });
    await refreshFromBackend();
    set({
      view: { kind: 'myday' },
      detailId: null,
      focusId: null,
      selected: [],
      searchQuery: '',
      editingListId: null,
    });
    showToast(t("已导入备份"));
    return true;
  } catch (e) {
    fail(e);
    return false;
  }
}

/** 视图 → 排序记忆的键：清单各自独立，其余视图共用 */
export function sortKeyOf(view: View): string {
  return view.kind === 'list' ? `list:${view.listId}` : view.kind;
}

export function sortModeOfCurrent(): SortMode {
  return state.sortBy[sortKeyOf(state.view)] ?? 'manual';
}
