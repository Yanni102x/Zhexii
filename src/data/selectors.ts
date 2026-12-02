import { displayListName, getLanguage, t } from '@/lib/i18n';
import type { Step, Task } from './types';
import type { AppState } from './store';
import { todayISO, diffDays, addDays } from '@/lib/date';

export type SortMode = 'manual' | 'due' | 'added' | 'alpha' | 'important';

/** 当前视图的排序方式（每个清单各自记忆） */
export function sortModeOf(state: AppState, view = state.view): SortMode {
  const key = view.kind === 'list' ? `list:${view.listId}` : view.kind;
  return state.sortBy[key] ?? 'manual';
}

export interface TaskWithSteps extends Task {
  steps: Step[];
  stepDone: number;
  stepTotal: number;
}

export function stepsOf(state: AppState, taskId: string): Step[] {
  return state.steps.filter((s) => s.taskId === taskId).sort((a, b) => a.sortOrder - b.sortOrder);
}

export function withSteps(state: AppState, task: Task): TaskWithSteps {
  const steps = stepsOf(state, task.id);
  return { ...task, steps, stepDone: steps.filter((s) => s.completedAt).length, stepTotal: steps.length };
}

export function listOf(state: AppState, listId: string) {
  return state.lists.find((l) => l.id === listId);
}

export function defaultList(state: AppState) {
  return state.lists.find((l) => l.isDefault) ?? state.lists[0];
}

function searchHits(state: AppState, task: Task, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return false;
  if (task.title.toLowerCase().includes(q)) return true;
  if (task.note.toLowerCase().includes(q)) return true;
  return state.steps.some((s) => s.taskId === task.id && s.title.toLowerCase().includes(q));
}

/** 视图范围内的所有未完成任务（已按各视图默认顺序排好） */
export function plannedDate(task: Task): string | null {
  return task.dueDate ?? task.reminderAt?.slice(0, 10) ?? null;
}

export function tasksForView(state: AppState, view = state.view): Task[] {
  const alive = state.tasks.filter((t) => !t.deletedAt);
  const today = todayISO();
  let pool: Task[];

  switch (view.kind) {
    case 'myday':
      pool = alive.filter((t) => !t.completedAt && t.myDayDate === today);
      // 手动排序时用我的一天自己的顺序；选了别的排序就按那个排
      if (sortModeOf(state, view) === 'manual') {
        return pool.sort((a, b) => a.myDayOrder - b.myDayOrder);
      }
      break;
    case 'important':
      pool = alive.filter((t) => !t.completedAt && t.isImportant);
      break;
    case 'planned':
      pool = alive.filter((t) => !t.completedAt && !!plannedDate(t));
      break;
    case 'search':
      pool = alive.filter((t) => !t.completedAt && searchHits(state, t, view.query));
      break;
    case 'list':
    default:
      pool = alive.filter((t) => !t.completedAt && t.listId === (view as { listId: string }).listId);
      break;
  }

  return sortTasks(pool, sortModeOf(state, view));
}

export function completedForView(state: AppState, view = state.view): Task[] {
  const alive = state.tasks.filter((t) => !t.deletedAt && t.completedAt);
  const today = todayISO();
  let pool: Task[];

  switch (view.kind) {
    case 'myday':
      // 我的一天完成的任务留在当天的「已完成」里
      pool = alive.filter((t) => t.myDayDate === today);
      break;
    case 'important':
      pool = alive.filter((t) => t.isImportant);
      break;
    case 'planned':
      pool = alive.filter((t) => !!plannedDate(t));
      break;
    case 'search':
      pool = alive.filter((t) => searchHits(state, t, view.query));
      break;
    case 'list':
    default:
      pool = alive.filter((t) => t.listId === (view as { listId: string }).listId);
      break;
  }

  return pool.sort((a, b) => (b.completedAt ?? '').localeCompare(a.completedAt ?? ''));
}

export function sortTasks(tasks: Task[], mode: SortMode): Task[] {
  const out = [...tasks];
  switch (mode) {
    case 'due':
      out.sort((a, b) => {
        if (a.dueDate && !b.dueDate) return -1;
        if (!a.dueDate && b.dueDate) return 1;
        if (a.dueDate && b.dueDate && a.dueDate !== b.dueDate) return a.dueDate.localeCompare(b.dueDate);
        return a.sortOrder - b.sortOrder;
      });
      break;
    case 'added':
      out.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
      break;
    case 'alpha':
      out.sort((a, b) => a.title.localeCompare(b.title, getLanguage()));
      break;
    case 'important':
      out.sort((a, b) => Number(b.isImportant) - Number(a.isImportant) || a.sortOrder - b.sortOrder);
      break;
    case 'manual':
    default:
      out.sort((a, b) => a.sortOrder - b.sortOrder);
      break;
  }
  return out;
}

export interface PlannedBucket {
  key: 'overdue' | 'today' | 'tomorrow' | 'later';
  label: string;
  tasks: Task[];
}

export function bucketPlanned(tasks: Task[], today = todayISO()): PlannedBucket[] {
  const buckets: PlannedBucket[] = [
    { key: 'overdue', label: t("已逾期"), tasks: [] },
    { key: 'today', label: t("今天"), tasks: [] },
    { key: 'tomorrow', label: t("明天"), tasks: [] },
    { key: 'later', label: t("之后"), tasks: [] },
  ];
  for (const t of tasks) {
    const date = plannedDate(t);
    if (!date) continue;
    const delta = diffDays(today, date);
    if (delta < 0) buckets[0].tasks.push(t);
    else if (delta === 0) buckets[1].tasks.push(t);
    else if (delta === 1) buckets[2].tasks.push(t);
    else buckets[3].tasks.push(t);
  }
  buckets[3].tasks.sort((a, b) => (plannedDate(a) ?? '').localeCompare(plannedDate(b) ?? ''));
  return buckets.filter((b) => b.tasks.length > 0);
}

/** My Day 的建议：昨日未完成 / 过期 / 今天到期 / 已星标，且尚未加入我的一天 */
export function myDaySuggestions(state: AppState, limit = 6): Task[] {
  const today = todayISO();
  const pool = state.tasks.filter(
    (t) =>
      !t.deletedAt &&
      !t.completedAt &&
      t.myDayDate !== today &&
      (t.myDayDate === addDays(today, -1) || t.isImportant || (t.dueDate && diffDays(today, t.dueDate) <= 0)),
  );
  return sortTasks(pool, 'due').slice(0, limit);
}

export interface Counts {
  myday: number;
  important: number;
  planned: number;
  byList: Record<string, number>;
}

export function countsOf(state: AppState): Counts {
  const today = todayISO();
  const result: Counts = { myday: 0, important: 0, planned: 0, byList: {} };
  for (const t of state.tasks) {
    if (t.deletedAt || t.completedAt) continue;
    if (t.myDayDate === today) result.myday++;
    if (t.isImportant) result.important++;
    if (plannedDate(t)) result.planned++;
    result.byList[t.listId] = (result.byList[t.listId] ?? 0) + 1;
  }
  return result;
}

/** 侧栏 / 视图标题 */
export function viewTitle(state: AppState): string {
  switch (state.view.kind) {
    case 'myday':
      return t("我的一天");
    case 'important':
      return t("重要");
    case 'planned':
      return t("计划");
    case 'search':
      return t("搜索");
    case 'list':
      return displayListName(listOf(state, state.view.listId));
    default:
      return t("任务");
  }
}

