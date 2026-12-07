import { displayListName, getLanguage, t } from '@/lib/i18n';
import type { Step, Task } from './types';
import type { AppState, SortMode } from './state/types';
import { todayISO, diffDays, addDays } from '@/lib/date';

export type { SortMode } from './state/types';

/** Only values rendered by this row participate in its subscription. */
/** 提取任务行实际渲染所依赖的选择、搜索、步骤、清单和附件状态。 */
export function taskRowState(state: AppState, taskId: string, listId: string, showList = false) {
  const query = state.view.kind === 'search' ? state.view.query : '';
  return {
    selected: state.selected.includes(taskId),
    focused: state.focusId === taskId,
    detailed: state.detailId === taskId,
    query,
    stepText: query ? state.steps.filter(/* 筛选当前任务的步骤或有效步骤引用。 */ step => step.taskId === taskId).map(/* 将每项转换为此处后续处理所需的值。 */ step => step.title).join(' · ') : '',
    list: showList ? listOf(state, listId) : undefined,
    attachCount: state.attachments.filter(/* 筛选当前任务的附件。 */ attachment => attachment.taskId === taskId).length,
    language: state.settings.language,
  };
}

export type TaskRowState = ReturnType<typeof taskRowState>;

/** 比较任务行订阅字段以避免无关状态变化触发更新。 */
export function equalTaskRowState(previous: TaskRowState, next: TaskRowState): boolean {
  return previous.selected === next.selected && previous.focused === next.focused &&
    previous.detailed === next.detailed && previous.query === next.query &&
    previous.stepText === next.stepText && previous.list === next.list &&
    previous.attachCount === next.attachCount && previous.language === next.language;
}

/** 当前视图的排序方式（每个清单各自记忆） */
/** 读取当前视图对应的排序模式，未设置时使用手动排序。 */
export function sortModeOf(state: AppState, view = state.view): SortMode {
  const key = view.kind === 'list' ? `list:${view.listId}` : view.kind;
  return state.sortBy[key] ?? 'manual';
}

export interface TaskWithSteps extends Task {
  steps: Step[];
  stepDone: number;
  stepTotal: number;
}

/** 筛选并按 sortOrder 排序指定任务的步骤。 */
export function stepsOf(state: AppState, taskId: string): Step[] {
  return state.steps.filter(/* 筛选当前任务的步骤或有效步骤引用。 */ (s) => s.taskId === taskId).sort(/* 按当前操作要求排列记录顺序。 */ (a, b) => a.sortOrder - b.sortOrder);
}

/** 为任务附加步骤列表及完成数和总数。 */
export function withSteps(state: AppState, task: Task): TaskWithSteps {
  const steps = stepsOf(state, task.id);
  return { ...task, steps, stepDone: steps.filter(/* 只统计已有完成时间的步骤。 */ (s) => s.completedAt).length, stepTotal: steps.length };
}

/** 按标识查找清单。 */
export function listOf(state: AppState, listId: string) {
  return state.lists.find(/* 定位满足此处标识或状态条件的记录。 */ (l) => l.id === listId);
}

/** 返回标记为默认的清单；缺失时回退到首个清单。 */
export function defaultList(state: AppState) {
  return state.lists.find(/* 定位满足此处标识或状态条件的记录。 */ (l) => l.isDefault) ?? state.lists[0];
}

/** 为单次搜索创建匹配器；标题或备注未命中时才扫描步骤，并在本次筛选中复用命中任务集合。 */
function searchMatcher(state: AppState, query: string): (task: Task) => boolean {
  const q = query.trim().toLowerCase();
  let stepMatches: Set<string> | undefined;
  return /* 保留标题、备注的短路匹配，仅对需要步骤搜索的任务查询局部集合。 */ (task) => {
    if (!q) return false;
    if (task.title.toLowerCase().includes(q)) return true;
    if (task.note.toLowerCase().includes(q)) return true;
    if (!stepMatches) {
      stepMatches = new Set<string>();
      for (const step of state.steps) {
        if (step.title.toLowerCase().includes(q)) stepMatches.add(step.taskId);
      }
    }
    return stepMatches.has(task.id);
  };
}

/** 返回任务到期日，缺失时回退到提醒日期。 */
export function plannedDate(task: Task): string | null {
  return task.dueDate ?? task.reminderAt?.slice(0, 10) ?? null;
}

/** 按视图规则筛选未完成任务，并使用对应排序方式整理结果。 */
export function tasksForView(state: AppState, view = state.view): Task[] {
  const alive = state.tasks.filter(/* 筛除不符合当前任务范围或删除状态的项。 */ (t) => !t.deletedAt);
  const today = todayISO();
  let pool: Task[];

  switch (view.kind) {
    case 'myday':
      pool = alive.filter(/* 选出当前视图中未完成且符合条件的任务。 */ (t) => !t.completedAt && t.myDayDate === today);
      // 手动排序时用我的一天自己的顺序；选了别的排序就按那个排
      if (sortModeOf(state, view) === 'manual') {
        return pool.sort(/* 按当前操作要求排列记录顺序。 */ (a, b) => a.myDayOrder - b.myDayOrder);
      }
      break;
    case 'important':
      pool = alive.filter(/* 选出当前视图中未完成且符合条件的任务。 */ (t) => !t.completedAt && t.isImportant);
      break;
    case 'planned':
      pool = alive.filter(/* 选出当前视图中未完成且符合条件的任务。 */ (t) => !t.completedAt && !!plannedDate(t));
      break;
    case 'search': {
      const matches = searchMatcher(state, view.query);
      pool = alive.filter(/* 选出未完成且命中本次查询的任务。 */ (t) => !t.completedAt && matches(t));
      break;
    }
    case 'list':
    default:
      pool = alive.filter(/* 选出当前视图中未完成且符合条件的任务。 */ (t) => !t.completedAt && t.listId === (view as { listId: string }).listId);
      break;
  }

  return sortTasks(pool, sortModeOf(state, view));
}

/** 按视图范围筛选已完成任务并按完成时间倒序排列。 */
export function completedForView(state: AppState, view = state.view): Task[] {
  const alive = state.tasks.filter(/* 筛除不符合当前任务范围或删除状态的项。 */ (t) => !t.deletedAt && t.completedAt);
  const today = todayISO();
  let pool: Task[];

  switch (view.kind) {
    case 'myday':
      // 我的一天完成的任务留在当天的「已完成」里
      pool = alive.filter(/* 保留已完成任务中属于今天“我的一天”的项。 */ (t) => t.myDayDate === today);
      break;
    case 'important':
      pool = alive.filter(/* 保留已完成任务中标为重要的项。 */ (t) => t.isImportant);
      break;
    case 'planned':
      pool = alive.filter(/* 保留已完成任务中有到期日或提醒日期的项。 */ (t) => !!plannedDate(t));
      break;
    case 'search':
      pool = alive.filter(searchMatcher(state, view.query));
      break;
    case 'list':
    default:
      pool = alive.filter(/* 保留已完成任务中属于当前清单的项。 */ (t) => t.listId === (view as { listId: string }).listId);
      break;
  }

  return pool.sort(/* 按当前操作要求排列记录顺序。 */ (a, b) => (b.completedAt ?? '').localeCompare(a.completedAt ?? ''));
}

/** 复制输入任务并按选定模式排序，不改变原数组。 */
export function sortTasks(tasks: Task[], mode: SortMode): Task[] {
  const out = [...tasks];
  switch (mode) {
    case 'due':
      out.sort(/* 按当前操作要求排列记录顺序。 */ (a, b) => {
        if (a.dueDate && !b.dueDate) return -1;
        if (!a.dueDate && b.dueDate) return 1;
        if (a.dueDate && b.dueDate && a.dueDate !== b.dueDate) return a.dueDate.localeCompare(b.dueDate);
        return a.sortOrder - b.sortOrder;
      });
      break;
    case 'added':
      out.sort(/* 按当前操作要求排列记录顺序。 */ (a, b) => b.createdAt.localeCompare(a.createdAt));
      break;
    case 'alpha':
      out.sort(/* 按当前操作要求排列记录顺序。 */ (a, b) => a.title.localeCompare(b.title, getLanguage()));
      break;
    case 'important':
      out.sort(/* 按当前操作要求排列记录顺序。 */ (a, b) => Number(b.isImportant) - Number(a.isImportant) || a.sortOrder - b.sortOrder);
      break;
    case 'manual':
    default:
      out.sort(/* 按当前操作要求排列记录顺序。 */ (a, b) => a.sortOrder - b.sortOrder);
      break;
  }
  return out;
}

export interface PlannedBucket {
  key: 'overdue' | 'today' | 'tomorrow' | 'later';
  label: string;
  tasks: Task[];
}

/** 将计划任务归入逾期、今天、明天和之后，并移除空分组。 */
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
  buckets[3].tasks.sort(/* 按当前操作要求排列记录顺序。 */ (a, b) => (plannedDate(a) ?? '').localeCompare(plannedDate(b) ?? ''));
  return buckets.filter(/* 去掉没有任务的日期分组。 */ (b) => b.tasks.length > 0);
}

/** My Day 的建议：昨日未完成 / 过期 / 今天到期 / 已星标，且尚未加入我的一天 */
/** 挑选尚未加入今天清单的逾期、昨日未完成或重要任务建议。 */
export function myDaySuggestions(state: AppState, limit = 6): Task[] {
  const today = todayISO();
  const pool = state.tasks.filter(
    /* 筛除不符合当前任务范围或删除状态的项。 */ (t) =>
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

/** 统计未完成任务在我的一天、重要、计划和各清单中的数量。 */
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
/** 根据当前视图生成侧栏标题。 */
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

