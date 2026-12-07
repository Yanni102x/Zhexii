import { displayListName, getLanguage, LANGUAGE_SETTING, normalizeLanguage, setLanguage, systemMessage, t } from '@/lib/i18n';
import { isNative, type Backend } from './backend';
import { tauriBackend } from './backendTauri';
import { browserBackend } from './backendBrowser';
import { defaultList } from './selectors';
import type { Attachment, Bootstrap, ListGroup, RepeatRule, Step, Task, TaskList, View } from './types';
import type { AppState, SortMode, Toast } from './state/types';
import { state, setState as set, clearState } from './state/appState';
import { blurActiveField, downloadJson, flushFields, notifyLanguageChanged, pickAttachmentPaths } from './platform/files';
import { serializeRepeat } from './repeat';
import { formatDueLabel, nowStamp, todayISO } from '@/lib/date';
import { playCompleteChime } from '@/lib/sound';
import { between, uid } from '@/lib/id';
import { portableSnapshot, sharedPreferences } from './privacy';
import { encryptBackup, decryptBackup } from './crypto';
import { WriteRecovery, type WriteRecoveryAction } from './writeRecovery';

export type { AppState, Toast } from './state/types';
export { getState } from './state/appState';
export { useAppState, useAppSelector } from './state/useAppSelector';

export const backend: Backend = isNative() ? tauriBackend : browserBackend;

let stateGeneration = 0;

/** 让字段识别完整数据替换或锁定后失效的旧编辑会话，不暴露修改代次的权限。 */
export function getDatasetGeneration(): number { return stateGeneration; }
let datasetReplacement: symbol | null = null;
let replacementRequest: Promise<boolean> | null = null;
const deletingLists = new Set<string>();

/** 数据替换期间拒绝旧界面的编辑；删除中的清单也不能继续接收新任务。 */
function canEditDataset(listId?: string): boolean {
  if (datasetReplacement || (listId && deletingLists.has(listId))) {
    showToast(t('数据正在替换或删除，请完成后再编辑。'), undefined, 'danger');
    return false;
  }
  return true;
}

/** 仅在浏览器后端递增代次、清理提示计时器并重置内存状态；原生后端不受影响。 */
export function clearBrowserState() {
  if (backend.kind !== 'browser') return;
  stateGeneration++;
  writeRecovery.reset();
  completionIntents.clear();
  deletingLists.clear();
  clearTimeout(toastTimer);
  clearState();
}

// =============================================================================
//  基础工具
// =============================================================================

/** 记录错误并显示经本地化转换的失败提示。 */
function fail(e: unknown) {
  console.error(e);
  showToast(systemMessage(e) || t('操作失败'), undefined, 'danger');
}

let writeRevision = 0;
let recoveryRequest: Promise<void> | null = null;
const writeRecovery = new WriteRecovery(/* 将失败摘要同步到界面，重试闭包和设置值不进入公开状态。 */ failures => {
  const rows = failures.map(/* 只发布失败编号、类别和错误，不暴露待执行请求。 */ entry => ({
    id: entry.id, label: entry.action?.label ?? '需要核对的操作',
    error: systemMessage(entry.error) || t('操作失败'), retryable: Boolean(entry.action),
  }));
  set({ saveFailures: rows, saveError: rows.at(-1)?.error ?? null });
});
const pendingWrites = writeRecovery.pending;
const completionPresentations = new Map<string, Promise<unknown>>();
/** 检查写入、恢复及完成动画是否仍有未结束工作。 */
export function hasPendingWrites(): boolean { return pendingWrites.size > 0 || completionPresentations.size > 0 || recoveryRequest !== null || replacementRequest !== null; }

/** 递增写版本并登记惰性请求；恢复期间的新请求在屏障后按提交顺序执行。 */
function persistWrite<T>(operation: (assertCurrent: () => void) => Promise<T>, preserveUnsaved = true, action?: WriteRecoveryAction): Promise<T> {
  if (datasetReplacement) return Promise.reject(new Error('数据正在替换，请完成后再编辑。'));
  writeRevision++;
  return writeRecovery.run(operation, action, preserveUnsaved);
}

/** 排空普通写入和恢复；数据替换流程使用此函数，避免等待自身。 */
async function drainWrites() {
  while (pendingWrites.size || completionPresentations.size || recoveryRequest) await Promise.allSettled([...pendingWrites, ...completionPresentations.values(), ...(recoveryRequest ? [recoveryRequest] : [])]);
}

/** 等待写入、恢复及整个数据替换结束，供锁定、导出和更新安装保护使用。 */
export async function waitForWrites() {
  while (hasPendingWrites()) {
    await drainWrites();
    if (replacementRequest) await replacementRequest;
  }
}

/** 提交当前字段并重试明确安全的失败项；同一恢复期间的重复点击共享结果。 */
export function retryFailedWrites(): Promise<void> {
  if (!canEditDataset()) return Promise.resolve();
  if (recoveryRequest) return recoveryRequest;
  flushFields();
  if (!writeRecovery.snapshot().length) return Promise.resolve();
  writeRevision++;
  set({ saveRetrying: true });
  const job = (/* 恢复后等待屏障中积累的新编辑，确认最后状态再报告结果。 */ async () => {
    await writeRecovery.retry([...completionPresentations.values()]);
    while (pendingWrites.size || completionPresentations.size) await Promise.allSettled([...pendingWrites, ...completionPresentations.values()]);
    if (writeRecovery.snapshot().length) showToast(t('仍有更改未保存，请保留当前内容并检查失败原因。'), undefined, 'danger');
    else showToast(t('未保存的更改已恢复。'));
  })();
  recoveryRequest = job.finally(/* 无论恢复结果如何都解除按钮忙碌状态。 */ () => { recoveryRequest = null; set({ saveRetrying: false }); });
  return recoveryRequest;
}

/** 将失败提交的字段映射到最新内存值，保留后端的无关字段；已删除目标先核对而不重建。 */
function recordRecovery<T extends { id: string }>(
  label: string, submitted: T[], previous: T[] | undefined, read: () => T[],
  persisted: (data: Bootstrap) => T[], put: (rows: T[], base: T[], assertCurrent: () => void) => Promise<unknown>,
): WriteRecoveryAction {
  const masks = submitted.map(/* 固定原始失败提交触及的字段，防止重试扩大覆盖范围。 */ row => {
    const before = previous?.find(/* 按 ID 对齐旧快照。 */ value => value.id === row.id);
    return Object.keys(row).filter(/* 新建保留全字段，编辑只恢复当时改动的字段。 */ key => !before || !Object.is(row[key as keyof T], before[key as keyof T])) as (keyof T)[];
  });
  return { label, retry: /* 使用重试开始时的最新草稿恢复，绝不重放过期字段值。 */ async assertCurrent => {
    const current = read();
    const rows: T[] = [];
    const base: T[] = [];
    for (let index = 0; index < submitted.length; index++) {
      const original = submitted[index];
      const row = current.find(/* 按稳定 ID 读取当前草稿。 */ value => value.id === original.id);
      if (!row) {
        const data = await backend.bootstrap();
        if (persisted(data).some(/* 仍在后端的目标不能被旧保存请求复活。 */ value => value.id === original.id)) throw new Error('目标已移除，请先重试对应删除操作。');
        continue;
      }
      const before = previous?.find(/* 批量提交不要求新旧数组顺序一致。 */ value => value.id === original.id);
      if (before) {
        const retryBase = { ...row };
        for (const key of masks[index]) retryBase[key] = before[key];
        rows.push(row); base.push(retryBase);
        continue;
      }
      const existing = persisted(await backend.bootstrap()).find(/* 新建请求结果不明时，先读取同 ID 记录。 */ value => value.id === row.id);
      if (existing) {
        if (masks[index].some(/* 避免以失败的新建覆盖其他来源已修改的记录。 */ key => key !== 'updatedAt' && !Object.is(existing[key], row[key]))) throw new Error('后端记录已变化，请先备份并核对后再恢复。');
        continue;
      }
      rows.push(row); base.push(row);
    }
    if (rows.length) {
      assertCurrent();
      await put(rows, previous ? base : [], assertCurrent);
    }
  } };
}

/** 只重试设置当前显示值；原本不存在的设置在显式重试成功后才恢复原提交值。 */
function settingRecovery(key: string, submitted: string): WriteRecoveryAction {
  return { label: '设置', retry: /* 不将更早设置覆盖用户后来选择的设置。 */ async assertCurrent => {
    let value = state.settings[key] ?? submitted;
    if (key === 'ui.sort') value = JSON.stringify(state.sortBy);
    else if (key === 'ui.completedOpen') value = JSON.stringify(state.completedOpen);
    const revision = writeRevision;
    await backend.settingsPut(key, value);
    assertCurrent();
    if (state.settings[key] !== value && revision === writeRevision) set({ settings: { ...state.settings, [key]: value } });
  } };
}

/** 为单个清单建立字段级恢复动作。 */
function listRecovery(submitted: TaskList, previous?: TaskList): WriteRecoveryAction {
  return recordRecovery('清单', [submitted], previous ? [previous] : undefined, /* 读取当前清单。 */ () => state.lists, /* 读取持久化清单。 */ data => data.lists, /* 保存恢复后的清单字段。 */ async (rows, base) => { await backend.listPut(rows[0], base[0]); });
}

/** 分组接口写整行，恢复时先合并后端无关字段再提交。 */
function groupRecovery(submitted: ListGroup, previous?: ListGroup): WriteRecoveryAction {
  return recordRecovery('分组', [submitted], previous ? [previous] : undefined, /* 读取当前分组。 */ () => state.groups, /* 读取持久化分组。 */ data => data.groups, /* 仅把失败提交涉及的分组字段合并回后端。 */ async (rows, base, assertCurrent) => {
    const row = rows[0];
    const existing = (await backend.bootstrap()).groups.find(/* 读取同 ID 分组的最新后端值。 */ value => value.id === row.id);
    const merged = { ...(existing ?? row) };
    for (const key of Object.keys(row) as (keyof ListGroup)[]) {
      if (!base[0] || !Object.is(row[key], base[0][key])) Object.assign(merged, { [key]: row[key] });
    }
    assertCurrent();
    await backend.groupPut(merged);
  });
}

let toastTimer: ReturnType<typeof setTimeout> | undefined;

/** 更新当前提示并重置自动关闭计时；带操作的提示默认显示更久。 */
export function showToast(
  text: string,
  action?: { label: string; run: () => void },
  tone: 'default' | 'danger' = 'default',
  duration?: number,
) {
  const toast: Toast = { id: uid(), text, action, tone };
  set({ toast });
  clearTimeout(toastTimer);
  toastTimer = setTimeout(/* 到期时只关闭本次 toast，避免误关后续提示 */ () => dismissToast(toast.id), duration ?? (action ? 6500 : 3200));
}

/** 仅在 ID 匹配当前提示时关闭它，避免旧计时器误关新提示。 */
export function dismissToast(id?: string) {
  if (id && state.toast?.id !== id) return;
  set({ toast: null });
}

/** 从当前内存状态读取指定设置值。 */
function setting(key: string) {
  return state.settings[key];
}

// =============================================================================
//  启动
// =============================================================================

/** 规范化启动快照和偏好后一次性更新应用状态，必要时补存兼容转换结果。 */
function applyData(data: Bootstrap, patch: Partial<AppState> = {}) {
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
  set({
    ...patch,
    dbPath: data.dbPath,
    lists: data.lists,
    groups: data.groups,
    tasks: data.tasks,
    steps: data.steps,
    attachments: data.attachments ?? [],
    settings,
    sortBy: parseSortMap(data.settings['ui.sort']),
    completedOpen: parseBoolMap(data.settings['ui.completedOpen']),
  });
  for (const key of ['theme', 'accent']) {
    if (settings[key] !== data.settings[key]) {
      persistWrite(/* 保存兼容转换后的设置。 */ () => backend.settingsPut(key, settings[key]), true, settingRecovery(key, settings[key])).catch(fail);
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
      applyData(data, { status: 'ready', view: firstView() });
      return;
    } catch (e) {
      if (generation !== stateGeneration) return;
      if (attempt === 11) {
        console.error(e);
        set({ status: 'error', error: String(e) });
        return;
      }
      await new Promise(/* 启动重试间隔结束后继续读取后端 */ (resolve) => setTimeout(resolve, 150));
    }
  }
}

let refreshJob: Promise<void> | null = null;
let refreshRequested = false;

/** 等待正在保存的修改；读取期间出现新写入或新同步通知时，丢弃旧快照并重读。 */
export function refreshFromBackend(): Promise<void> {
  // Preserve unsaved edits for recovery instead of replacing them on focus or a cross-tab event.
  if (state.saveError || state.saveFailures.length || datasetReplacement) return Promise.resolve();
  refreshRequested = true;
  if (!refreshJob) {
    const generation = stateGeneration;
    refreshJob = (/* 排空写入后读取快照；若读取期间版本变化则循环重读 */ async () => {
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
    })().finally(/* 清除单例任务引用以允许后续刷新 */ () => { refreshJob = null; });
  }
  return refreshJob;
}

/** 解析排序偏好并过滤未知模式；空值或损坏 JSON 返回空映射。 */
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

/** 解析已完成区块展开偏好；缺失或损坏 JSON 返回空映射。 */
function parseBoolMap(raw: string | undefined): Record<string, boolean> {
  if (!raw) return {};
  try {
    return JSON.parse(raw) as Record<string, boolean>;
  } catch {
    return {};
  }
}

/** 返回应用首次展示的“我的一天”视图。 */
function firstView(): View {
  return { kind: 'myday' };
}

// =============================================================================
//  主题 / 偏好
// =============================================================================

export type ThemeMode = 'light' | 'dark' | 'paper' | 'system';

/** 返回当前主题设置的有效模式，未知值按系统主题处理。 */
export function themeMode(): ThemeMode {
  const v = setting('theme');
  return v === 'dark' || v === 'light' || v === 'paper' ? v : 'system';
}

/** 返回当前强调色设置；未设置时使用应用默认色。 */
export function accentName(): string {
  return setting('accent') || 'people';
}

/** 将主题模式写入设置并由保存流程同步持久化。 */
export function setTheme(mode: ThemeMode) {
  setSetting('theme', mode);
}

/** 将强调色写入设置并由保存流程同步持久化。 */
export function setAccent(accent: string) {
  setSetting('accent', accent);
}

/** 异步保存单项设置；调用方不等待结果，失败交由统一错误提示处理。 */
export function setSetting(key: string, value: string) {
  void saveSetting(key, value).catch(fail);
}

/** 需要依赖保存结果的操作必须 await；失败时仅在当前值仍等于本次提交值时还原设置。 */
export async function saveSetting(key: string, inputValue: string) {
  if (!canEditDataset()) throw new Error('数据正在替换，请完成后再编辑。');
  const generation = stateGeneration;
  const value = key === LANGUAGE_SETTING ? normalizeLanguage(inputValue) : inputValue;
  const previous = state.settings[key];
  if (key === LANGUAGE_SETTING) setLanguage(value);
  set({ settings: { ...state.settings, [key]: value } });
  try {
    await persistWrite(/* 提交本次设置值。 */ () => backend.settingsPut(key, value), true, settingRecovery(key, value));
    if (key === LANGUAGE_SETTING && backend.kind === 'tauri') {
      void notifyLanguageChanged(getLanguage()).catch(/* 原生语言通知失败不回滚已保存的设置 */ () => undefined);
    }
  } catch (error) {
    if (generation === stateGeneration && state.settings[key] === value) {
      const settings = { ...state.settings };
      if (previous === undefined) delete settings[key];
      else settings[key] = previous;
      if (key === LANGUAGE_SETTING) setLanguage(previous);
      set({ settings });
    }
    throw error;
  }
}

/** 以乐观方式更新排序偏好，并把当前视图的排序记忆写回设置。 */
export function setSortMode(mode: SortMode) {
  if (!canEditDataset()) return;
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

/** 切换主视图并清空选择、焦点、详情和正在编辑的清单。 */
export function setView(view: View) {
  set({ view, selected: [], focusId: null, detailId: null, editingListId: null });
}

/** 打开搜索结果视图并记录查询，同时清空不再适用的选中项和详情。 */
export function openSearch(query: string) {
  set({ searchQuery: query, view: { kind: 'search', query }, selected: [], detailId: null });
}

/** 设置或关闭当前任务详情面板。 */
export function openDetail(id: string | null) {
  set({ detailId: id });
}

/** 设置当前键盘焦点任务 ID；传 null 清除焦点。 */
export function setFocus(id: string | null) {
  set({ focusId: id });
}

/** 切换指定已完成区块的展开状态并排队保存其偏好。 */
export function toggleCompletedOpen(key: string) {
  if (!canEditDataset()) return;
  set({ completedOpen: { ...state.completedOpen, [key]: !state.completedOpen[key] } });
  persistCompleted();
}

/** 设置当前进入重命名编辑态的清单 ID，传 null 退出编辑。 */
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

/** 返回指定清单现有任务中最大的排序值加一，作为新任务末尾位置。 */
function nextSortOrder(listId: string): number {
  const inList = state.tasks.filter(/* 只统计目标清单中的任务 */ (t) => t.listId === listId);
  return inList.reduce(/* 取最大清单顺序值作为末尾基准 */ (max, t) => Math.max(max, t.sortOrder), 0) + 1;
}

/** 返回今天已加入“我的一天”的任务最大顺序值加一。 */
function nextMyDayOrder(): number {
  const today = todayISO();
  const inDay = state.tasks.filter(/* 仅统计日期为今天的我的一天任务 */ (t) => t.myDayDate === today);
  return inDay.reduce(/* 取最大我的一天顺序值作为末尾基准 */ (max, t) => Math.max(max, t.myDayOrder), 0) + 1;
}

/** 创建带默认字段的新任务，立即乐观加入内存并排队写入后端。 */
export function addTask(input: NewTaskInput): Task | null {
  if (!canEditDataset(input.listId)) return null;
  if (input.listId && !state.lists.some(/* 显式指定的清单失效时保留输入，不能悄悄改投其他清单。 */ list => list.id === input.listId && !list.deletedAt)) {
    showToast(t('任务清单已被删除，请刷新后重试'), undefined, 'danger');
    return null;
  }
  const list = input.listId
    ? (state.lists.find(/* 优先查找调用方指定的有效清单 */ (l) => l.id === input.listId) ?? defaultList(state))
    : defaultList(state);
  if (!canEditDataset(list.id)) return null;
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
  persistWrite(/* 保存新任务。 */ () => backend.taskPut(task), true, recordRecovery('任务', [task], undefined, /* 读取最新任务草稿。 */ () => state.tasks, /* 从快照读取任务。 */ data => data.tasks, /* 写回恢复任务。 */ (rows, base) => backend.tasksPut(rows, base))).catch(fail);
  return task;
}

/** 将单项更新交由批量替换流程处理，以统一乐观更新和保存错误处理。 */
function replaceTask(task: Task): boolean {
  return replaceTasks([task]);
}

/** 按 ID 乐观合并任务并保存；旧快照供后端合并字段，失败交给错误处理，保留当前内存草稿。 */
function replaceTasks(tasks: Task[]): boolean {
  if (!tasks.length || !canEditDataset() || tasks.some(/* 删除中的清单不接收迟到的编辑。 */ task => deletingLists.has(task.listId))) return false;
  const byId = new Map(tasks.map(/* 建立更新任务的 ID 到新值索引 */ (task) => [task.id, task]));
  const previous = state.tasks.filter(/* 只记录本次将覆盖的旧任务快照 */ (task) => byId.has(task.id));
  set({ tasks: state.tasks.map(/* 用更新映射替换命中的任务，其余保留原值 */ (task) => byId.get(task.id) ?? task) });
  persistWrite(/* 延迟到恢复屏障之后再发送原提交。 */ () => tasks.length === 1
    ? backend.taskPut(tasks[0], previous[0])
    : backend.tasksPut(tasks, previous), true, recordRecovery('任务', tasks, previous, /* 读取最新任务草稿。 */ () => state.tasks, /* 从快照读取任务。 */ data => data.tasks, /* 按原字段范围批量恢复。 */ (rows, base) => backend.tasksPut(rows, base))).catch(fail);
  return true;
}

/** 按补丁更新命中的任务时间戳；找不到任务时不做持久化。 */
export function updateTask(id: string, patch: Partial<Task>): boolean {
  const task = state.tasks.find(/* 定位待修改任务 */ (t) => t.id === id);
  if (!task) return false;
  return replaceTask({ ...task, ...patch, updatedAt: nowStamp() });
}

/** 乐观移除任务及关联步骤、附件和选择项，排队删除；撤销操作等待删除完成后恢复并重读数据。 */
export function deleteTasks(ids: string[]) {
  if (!ids.length || !canEditDataset()) return;
  const generation = stateGeneration;
  const removed = state.tasks.filter(/* 保存即将删除任务的快照以供撤销恢复 */ (t) => ids.includes(t.id));
  set({
    tasks: state.tasks.filter(/* 从内存列表移除所选 ID */ (t) => !ids.includes(t.id)),
    steps: state.steps.filter(/* 同步移除被删任务的步骤 */ (s) => !ids.includes(s.taskId)),
    attachments: state.attachments.filter(/* 同步移除被删任务的附件记录 */ (a) => !ids.includes(a.taskId)),
    selected: state.selected.filter(/* 取消已删除任务的选择状态 */ (s) => !ids.includes(s)),
    detailId: state.detailId && ids.includes(state.detailId) ? null : state.detailId,
  });
  const deletion = persistWrite(/* 为每个 ID 提交删除。 */ () => Promise.all(ids.map(/* 删除指定任务。 */ id => backend.taskDelete(id))), true, { label: '删除任务', retry: /* 只删除仍在后端且已从当前草稿移除的任务。 */ async assertCurrent => {
    const data = await backend.bootstrap();
    for (const id of ids) {
      assertCurrent();
      if (state.tasks.some(/* 当前已恢复的任务不能被旧删除请求再次删除。 */ task => task.id === id)) throw new Error('任务已恢复，请核对删除状态后再重试。');
      if (data.tasks.some(/* 已成功删除的任务无需重复操作。 */ task => task.id === id)) await backend.taskDelete(id);
    }
  } });
  void deletion.catch(fail);

  showToast(removed.length > 1 ? t("已删除 {0} 个任务", [removed.length]) : t("已删除任务"), {
    label: t("撤销"),
    run: /* 等待删除成功后逐项恢复任务并刷新快照 */ async () => {
      try {
        await deletion;
        if (generation !== stateGeneration || !canEditDataset()) return;
        await persistWrite(/* 逐项恢复已删除任务，失败时未改变当前草稿。 */ () => Promise.all(removed.map(/* 恢复原任务 ID。 */ task => backend.taskRestore(task.id))), false);
        await refreshFromBackend();
      } catch (error) {
        fail(error);
      }
    },
  });
}

const completionIntents = new Map<string, { completed: boolean }>();

/** 按最近一次用户意图串行提交完成状态；写入成功后才更新视图并展示后续动画，失败时保留原内存呈现。 */
export async function toggleComplete(id: string, beforePresent?: () => Promise<void>) {
  if (!canEditDataset()) return;
  if (state.saveError || state.saveFailures.length) {
    showToast(t('请先恢复未保存的更改，再完成任务。'), undefined, 'danger');
    return;
  }
  const task = state.tasks.find(/* 读取当前任务完成状态以确定下一步意图 */ (t) => t.id === id);
  if (!task) return;
  const completed = !(completionIntents.get(id)?.completed ?? !!task.completedAt);
  const intent = { completed };
  completionIntents.set(id, intent);
  const preceding = [...pendingWrites];
  const previousPresentation = completionPresentations.get(id);
  if (previousPresentation) preceding.push(previousPresentation);
  const generation = stateGeneration;
  const committed = persistWrite(/* 前序写入全部完成后，在实际调用后端前复查代次与保存状态。 */ async assertCurrent => {
    await Promise.all(preceding);
    assertCurrent();
    if (state.saveError || state.saveFailures.length || datasetReplacement) throw new Error('请先恢复未保存的更改，再完成任务。');
    return backend.taskSetCompleted(id, completed, todayISO());
  }, false);
  const operation = committed.then(/* 持久化成功后校验代次、呈现完成效果并合并后端返回结果 */ async result => {
    if (generation !== stateGeneration || !state.tasks.some(/* 任务已移除时丢弃迟到的完成响应 */ row => row.id === id)) return;
    // Persist first; a short exit animation must never delay the actual save.
    if (completed && beforePresent) {
      try { await beforePresent(); } catch { /* Presentation cannot undo a successful save. */ }
      if (generation !== stateGeneration || !state.tasks.some(/* 动画等待期间任务移除时忽略旧结果 */ row => row.id === id)) return;
    }
    const successor = result.successor;
    const added = successor && !state.tasks.some(/* 仅将内存中尚无此 ID 的后续任务追加 */ row => row.id === successor.id);
    set({ tasks: [...state.tasks.map(/* 仅替换目标任务；已有新编辑时只合并完成状态与版本时间。 */ row => {
      if (row.id !== id) return row;
      if (row === task) return result.task;
      return {
        ...row, completedAt: result.task.completedAt,
        updatedAt: Date.parse(row.updatedAt) > Date.parse(result.task.updatedAt) ? row.updatedAt : result.task.updatedAt,
      };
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

/** 切换任务重要标记，并经乐观替换流程持久化。 */
export function toggleImportant(id: string) {
  const task = state.tasks.find(/* 定位需要切换重要标记的任务 */ (t) => t.id === id);
  if (!task) return;
  replaceTask({ ...task, isImportant: !task.isImportant, updatedAt: nowStamp() });
}

/** 将指定任务加入今天的“我的一天”，按顺序分配位置并批量保存变更。 */
export function addToMyDay(ids: string[]) {
  const today = todayISO();
  let order = nextMyDayOrder();
  const next = state.tasks.map(/* 逐项更新命中任务的一天日期和排序值 */ (t) => {
    if (!ids.includes(t.id)) return t;
    return { ...t, myDayDate: today, myDayOrder: order++, updatedAt: nowStamp() };
  });
  if (next.every(/* 任务均未变化时避免执行批量写入 */ (t, i) => t === state.tasks[i])) return;
  replaceTasks(next.filter(/* 仅将选择 ID 的任务交给持久化流程 */ (t) => ids.includes(t.id)));
}

/** 从“我的一天”移除指定任务但保留清单归属和其他任务字段。 */
export function removeFromMyDay(ids: string[]) {
  const next = state.tasks.map(/* 清除命中任务的我的一天日期，其他对象保持不变 */ (t) =>
    ids.includes(t.id) ? { ...t, myDayDate: null, updatedAt: nowStamp() } : t,
  );
  replaceTasks(next.filter(/* 仅将选择 ID 的任务交给持久化流程 */ (t) => ids.includes(t.id)));
}

/** 移除今天的全部“我的一天”任务并显示清空提示。 */
export function clearMyDay() {
  const today = todayISO();
  const ids = state.tasks.filter(/* 找出今天“我的一天”任务 */ (t) => t.myDayDate === today).map(/* 提取任务 ID 供批量移除 */ (t) => t.id);
  if (!ids.length) return;
  removeFromMyDay(ids);
  showToast(t("已清空我的一天"));
}

/** 仅更新截止日期，不重排或清除独立的提醒时间字段。 */
export function setDueDate(id: string, dueDate: string | null) {
  const task = state.tasks.find(/* 定位待设置截止日期的任务 */ (t) => t.id === id);
  if (!task) return;
  // 截止日期与提醒时间是独立字段；调整截止日不应重排或清除提醒。
  replaceTask({ ...task, dueDate, updatedAt: nowStamp() });
}

/** 设置任务提醒时间并复用通用任务更新与保存流程。 */
export function setReminder(id: string, reminderAt: string | null) {
  updateTask(id, { reminderAt });
}

/** 序列化重复规则后写入任务；传 null 清除规则。 */
export function setRepeat(id: string, rule: RepeatRule | null) {
  updateTask(id, { repeatRule: serializeRepeat(rule) });
}

/** 将备注草稿交给任务保存流程；返回 false 表示数据集屏障拒绝接收，字段必须保留脏状态。 */
export function setNote(id: string, note: string): boolean {
  return updateTask(id, { note });
}

/** 将标题草稿交给任务保存流程；只有已接收的乐观修改才向字段返回 true。 */
export function setTitle(id: string, title: string): boolean {
  return updateTask(id, { title });
}

// =============================================================================
//  步骤
// =============================================================================

/** 根据步骤所属任务替换步骤集合，同时更新父任务时间；新增步骤会重新打开任务。 */
function writeSteps(taskId: string, steps: Step[]): boolean {
  if (!canEditDataset()) return false;
  const task = state.tasks.find(/* 查询需同步更新时间的父任务 */ (t) => t.id === taskId);
  if (!task || !canEditDataset(task.listId)) return false;
  const previousIds = new Set(state.steps.filter(/* 只收集该父任务已有步骤 */ step => step.taskId === taskId).map(/* 建立已存在步骤 ID 集合 */ step => step.id));
  const added = steps.some(/* 检测替换集合是否包含新步骤 ID */ step => !previousIds.has(step.id));
  const reopened = added && !!task.completedAt;
  const updatedAt = new Date(Math.max(Date.now(), Date.parse(task.updatedAt) + 1)).toISOString();
  set({
    tasks: state.tasks.map(/* 只递增所属父任务版本并在新增步骤时重开 */ (t) => t.id === taskId ? { ...t, updatedAt, completedAt: added ? null : t.completedAt } : t),
    steps: [...state.steps.filter(/* 先移除旧集合中该任务的步骤 */ (s) => s.taskId !== taskId), ...steps],
  });
  persistWrite(/* 保存当前步骤集合。 */ () => backend.stepsReplace(taskId, steps), true, { label: '步骤', retry: /* 恢复当前步骤及父任务的重开意图，避免删掉失败新增步骤后父任务仍保持完成。 */ async assertCurrent => {
    const parent = state.tasks.find(/* 读取当前父任务及其完成意图。 */ row => row.id === taskId);
    if (!parent) {
      const data = await backend.bootstrap();
      if (data.tasks.some(/* 后端仍有父任务时先处理对应删除。 */ row => row.id === taskId)) throw new Error('目标已移除，请先重试对应删除操作。');
      return;
    }
    assertCurrent();
    await backend.stepsReplace(taskId, state.steps.filter(/* 只保存该父任务当前的步骤。 */ row => row.taskId === taskId));
    assertCurrent();
    // 只恢复重开，不重放会生成重复任务后续项的完成事务。
    if (reopened && !parent.completedAt) await backend.taskSetCompleted(taskId, false, todayISO());
  } }).catch(fail);
  return true;
}

/** 校验并创建非空步骤，分配新排序号后替换该任务步骤并排队保存。 */
export function addStep(taskId: string, title: string): Step | null {
  const parent = state.tasks.find(/* 新增前核对实际父任务及其清单写入屏障。 */ task => task.id === taskId);
  if (!parent || !canEditDataset(parent.listId)) return null;
  const text = title.trim();
  if (!text) return null;
  const current = state.steps.filter(/* 读取目标父任务现有步骤以追加新项 */ (s) => s.taskId === taskId);
  const step: Step = {
    id: uid(),
    taskId,
    title: text,
    completedAt: null,
    sortOrder: current.reduce(/* 将新步骤放在现有最大顺序值之后 */ (m, s) => Math.max(m, s.sortOrder), 0) + 1,
    createdAt: nowStamp(),
  };
  writeSteps(taskId, [...current, step]);
  return step;
}

/** 对指定步骤应用补丁；返回接收结果，使字段在数据替换或删除屏障拒绝时保留草稿。 */
export function updateStep(taskId: string, stepId: string, patch: Partial<Step>): boolean {
  const current = state.steps.filter(/* 选取目标父任务的全部步骤 */ (s) => s.taskId === taskId);
  if (!current.some(/* 已失效的步骤不能向字段伪报提交成功。 */ step => step.id === stepId)) return false;
  return writeSteps(
    taskId,
    current.map(/* 仅将补丁合并至匹配 ID 的步骤 */ (s) => (s.id === stepId ? { ...s, ...patch } : s)),
  );
}

/** 切换步骤完成时间；找不到目标步骤时不写入。 */
export function toggleStep(taskId: string, stepId: string) {
  const current = state.steps.filter(/* 选取目标父任务的全部步骤 */ (s) => s.taskId === taskId);
  const step = current.find(/* 查找待切换完成状态的步骤 */ (s) => s.id === stepId);
  if (!step) return;
  writeSteps(
    taskId,
    current.map(/* 仅切换目标步骤的完成时间戳 */ (s) => (s.id === stepId ? { ...s, completedAt: s.completedAt ? null : nowStamp() } : s)),
  );
}

/** 从所属任务步骤集合中移除目标步骤并保存新集合。 */
export function deleteStep(taskId: string, stepId: string) {
  writeSteps(taskId, state.steps.filter(/* 保留属于该任务且 ID 不匹配的步骤 */ (s) => s.taskId === taskId && s.id !== stepId));
}

// =============================================================================
//  拖拽 / 排序
// =============================================================================

/** 乐观将任务移至目标清单末尾并发起保存；若清单存在则立即显示名称提示。 */
export function moveTaskToListEnd(taskId: string, listId: string) {
  if (!canEditDataset(listId)) return;
  const task = state.tasks.find(/* 定位待移动任务 */ (t) => t.id === taskId);
  if (!task) return;
  const max = state.tasks
    .filter(/* 查找目标清单内除待移动任务外的项目 */ (t) => t.listId === listId && t.id !== taskId)
    .reduce(/* 求目标清单末尾排序值 */ (m, t) => Math.max(m, t.sortOrder), 0);
  const list = state.lists.find(/* 读取目标清单名称供即时移动提示使用 */ (l) => l.id === listId);
  replaceTask({ ...task, listId, sortOrder: max + 1, updatedAt: nowStamp() });
  if (list) showToast(t("已移动到「{0}」", [displayListName(list)]));
}

/** 分数排序：把 n 条塞进 (lo, hi) 之间。n=1 时就取中点 */
function placeOrders(n: number, lo: number, hi: number): number[] {
  const gap = hi - lo;
  if (n === 1) return [lo + gap / 2];
  const step = gap / (n + 1);
  return Array.from({ length: n }, /* 依次生成间隔内均匀分布的排序值 */ (_, index) => lo + step * (index + 1));
}

/** 间隙被切得太碎时，把清单重排成整数序号（一次修好，之后又能切很久） */
function renumberList(listId: string) {
  const rows = state.tasks
    .filter(/* 只整理属于目标清单的任务 */ (t) => t.listId === listId)
    .sort(/* 按已有顺序值排列后重新编号 */ (a, b) => a.sortOrder - b.sortOrder);
  const ordered = new Map(rows.map(/* 把每项任务映射到连续的起始序号 */ (task, index) => [task.id, index + 1]));
  const patched = rows.map(/* 生成重编号任务并刷新修改时间 */ (task) => ({ ...task, sortOrder: ordered.get(task.id) ?? task.sortOrder, updatedAt: nowStamp() }));
  replaceTasks(patched);
}

/** 把一组任务放到 prev 与 next 之间（多选拖拽 / 单条拖拽都走这里） */
export function moveTasks(
  ids: string[],
  listId: string | null,
  prevId: string | null,
  nextId: string | null,
) {
  const moving = ids.filter(/* 过滤出当前状态中真实存在的移动任务 ID */ (id) => state.tasks.some(/* 检查候选 ID 是否对应现有任务 */ (t) => t.id === id));
  if (!moving.length) return;
  const targetList = listId ?? state.tasks.find(/* 未指定目标清单时沿用首个移动任务的清单 */ (t) => t.id === moving[0])?.listId;
  if (!targetList) return;

  /** 根据拖拽锚点读取前后排序值，并为缺失锚点推导可用区间。 */
  const readSlot = () => {
    const prev = prevId ? state.tasks.find(/* 读取前置锚点任务的当前排序值 */ (t) => t.id === prevId) : null;
    const next = nextId ? state.tasks.find(/* 读取后置锚点任务的当前排序值 */ (t) => t.id === nextId) : null;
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
  moving.forEach(/* 按传入顺序为每个任务分配间隔内的排序值 */ (id, index) => {
    const task = state.tasks.find(/* 读取准备更新的任务实体 */ (t) => t.id === id);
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
  const moving = ids.filter(/* 过滤出当前状态中真实存在的移动任务 ID */ (id) => state.tasks.some(/* 检查候选 ID 是否对应现有任务 */ (t) => t.id === id));
  if (!moving.length) return;

  const prev = prevId ? state.tasks.find(/* 读取前置任务的我的一天顺序 */ (t) => t.id === prevId) : null;
  const next = nextId ? state.tasks.find(/* 读取后置任务的我的一天顺序 */ (t) => t.id === nextId) : null;
  const lo = prev?.myDayOrder ?? (next ? next.myDayOrder - (moving.length + 1) : 0);
  const hi = next?.myDayOrder ?? lo + moving.length + 1;

  const orders = placeOrders(moving.length, lo, hi);
  const now = nowStamp();
  const patched = new Map<string, Task>();
  moving.forEach(/* 按输入顺序给“我的一天”任务分配新排序值 */ (id, index) => {
    const task = state.tasks.find(/* 读取准备更新的任务实体 */ (t) => t.id === id);
    if (!task) return;
    patched.set(id, { ...task, myDayOrder: orders[index], updatedAt: now });
  });

  replaceTasks([...patched.values()]);
}

/** 步骤拖拽排序 */
export function reorderSteps(taskId: string, orderedIds: string[]) {
  const current = state.steps.filter(/* 只读取目标任务拥有的步骤 */ (s) => s.taskId === taskId);
  const next = orderedIds
    .map(/* 按调用方顺序查找步骤并赋予连续排序值 */ (id, index) => {
      const step = current.find(/* 忽略不属于当前任务的 ID */ (s) => s.id === id);
      return step ? { ...step, sortOrder: index + 1 } : null;
    })
    .filter(/* 删除未匹配 ID 产生的空结果并收窄步骤类型 */ (step): step is Step => step !== null);
  writeSteps(taskId, next);
}

/** 将清单放到两个清单锚点之间，可调整所属分组并持久化新的分值。 */
export function moveList(listId: string, groupId: string | null, prevId: string | null, nextId: string | null) {
  if (!canEditDataset(listId)) return;
  const list = state.lists.find(/* 定位待移动清单 */ (l) => l.id === listId);
  if (!list) return;
  const prev = prevId ? state.lists.find(/* 读取清单列表中的前置排序锚点 */ (l) => l.id === prevId) : null;
  const next = nextId ? state.lists.find(/* 读取清单列表中的后置排序锚点 */ (l) => l.id === nextId) : null;
  const patched: TaskList = {
    ...list,
    groupId,
    sortOrder: between(prev?.sortOrder, next?.sortOrder),
    updatedAt: nowStamp(),
  };
  set({ lists: state.lists.map(/* 仅替换被移动清单，保留其余原值 */ (l) => (l.id === listId ? patched : l)) });
  persistWrite(/* 提交清单移动。 */ () => backend.listPut(patched, list), true, listRecovery(patched, list)).catch(fail);
}

// =============================================================================
//  清单 / 分组
// =============================================================================

/** 创建清单并应用名称、图标、颜色和分组默认值，乐观更新后排队持久化。 */
export function createList(name: string, options: { emoji?: string; color?: string; groupId?: string | null } = {}) {
  if (!canEditDataset()) return null;
  const now = nowStamp();
  const list: TaskList = {
    id: uid(),
    name: name.trim() || t("未命名清单"),
    emoji: options.emoji ?? '',
    color: options.color ?? 'slate',
    groupId: options.groupId ?? null,
    isDefault: false,
    sortOrder: state.lists.reduce(/* 将新清单追加到当前最大排序值之后 */ (m, l) => Math.max(m, l.sortOrder), 0) + 1,
    createdAt: now,
    updatedAt: now,
    deletedAt: null,
  };
  set({ lists: [...state.lists, list] });
  persistWrite(/* 提交新清单。 */ () => backend.listPut(list), true, recordRecovery('清单', [list], undefined, /* 读取当前清单。 */ () => state.lists, /* 从快照读取清单。 */ data => data.lists, /* 恢复新清单。 */ async (rows, base) => { await backend.listPut(rows[0], base[0]); })).catch(fail);
  return list;
}

/** 更新清单字段及修改时间并乐观替换内存；旧快照供后端合并字段，保存失败不自动回滚。 */
export function updateList(id: string, patch: Partial<TaskList>) {
  if (!canEditDataset(id)) return;
  const list = state.lists.find(/* 定位需要更新的清单并保存其旧值 */ (l) => l.id === id);
  if (!list) return;
  const patched: TaskList = { ...list, ...patch, updatedAt: nowStamp() };
  set({ lists: state.lists.map(/* 只替换 ID 命中的清单对象 */ (l) => (l.id === id ? patched : l)) });
  persistWrite(/* 提交清单编辑。 */ () => backend.listPut(patched, list), true, listRecovery(patched, list)).catch(fail);
}

/** 删除成功后局部移除清单及其任务，保留其他未保存草稿；撤销只合并该清单的后端记录。 */
export async function deleteList(id: string) {
  if (!canEditDataset(id)) return;
  if (state.saveError || state.saveFailures.length || recoveryRequest) {
    showToast(t('请先恢复未保存的更改，再删除清单。'), undefined, 'danger');
    return;
  }
  const list = state.lists.find(/* 查找待删除清单以校验和显示撤销提示。 */ row => row.id === id);
  if (!list) return;
  if (state.lists.length <= 1) {
    showToast(t('至少保留一个清单，请先新建其他清单'));
    return;
  }
  const generation = stateGeneration;
  deletingLists.add(id);
  try {
    await persistWrite(/* 清单删除成功后才更新视图，不自动重放删除。 */ () => backend.listDelete(id), false);
    if (generation !== stateGeneration) return;
    const removedIds = new Set(state.tasks.filter(/* 收集当前仍归属该清单的任务。 */ task => task.listId === id).map(/* 建立关联项清理索引。 */ task => task.id));
    const lists = state.lists.filter(/* 删除成功后不再向旧清单提交草稿。 */ row => row.id !== id);
    const replacement = [...lists].sort(/* 与后端一致，优先现有默认项，再按顺序和 ID 选择。 */ (a, b) => Number(b.isDefault) - Number(a.isDefault) || a.sortOrder - b.sortOrder || a.id.localeCompare(b.id))[0];
    set({
      lists: lists.map(/* 删除默认清单时同步移交标记，保留清单其他草稿字段。 */ row => list.isDefault ? { ...row, isDefault: row.id === replacement?.id } : row),
      tasks: state.tasks.filter(/* 只移除被删清单任务，保留无关草稿。 */ task => !removedIds.has(task.id)),
      steps: state.steps.filter(/* 移除已删除任务的步骤。 */ step => !removedIds.has(step.taskId)),
      attachments: state.attachments.filter(/* 移除已删除任务的附件引用。 */ attachment => !removedIds.has(attachment.taskId)),
      detailId: state.detailId && removedIds.has(state.detailId) ? null : state.detailId,
      focusId: state.focusId && removedIds.has(state.focusId) ? null : state.focusId,
      selected: state.selected.filter(/* 清除已删除任务的选择。 */ taskId => !removedIds.has(taskId)),
      editingListId: state.editingListId === id ? null : state.editingListId,
      view: state.view.kind === 'list' && state.view.listId === id ? { kind: 'myday' } : state.view,
    });
    await refreshFromBackend();
  } catch (error) {
    if (generation === stateGeneration) fail(error);
    return;
  } finally {
    deletingLists.delete(id);
  }
  if (generation !== stateGeneration) return;
  showToast(t('已删除清单「{0}」', [list.name]), {
    label: t('撤销'),
    run: /* 撤销只恢复该清单及其任务，不用完整快照覆盖无关未保存内容。 */ async () => {
      if (generation !== stateGeneration || !canEditDataset()) return;
      try {
        await persistWrite(/* 还原失败不改变当前草稿。 */ () => backend.listRestore(id), false);
        const data = await backend.bootstrap();
        if (generation !== stateGeneration || datasetReplacement) return;
        const restoredList = data.lists.find(/* 后端决定恢复后的默认标记与版本。 */ row => row.id === id);
        if (!restoredList) throw new Error('清单恢复后未找到记录，请核对后重试。');
        const restoredTasks = data.tasks.filter(/* 仅合并本次恢复清单的活动任务。 */ task => task.listId === id);
        const restoredIds = new Set(restoredTasks.map(/* 索引恢复后的任务关联。 */ task => task.id));
        set({
          lists: [...state.lists.filter(/* 旧清单残留不能重复追加。 */ row => row.id !== id).map(/* 只同步默认标记，不覆盖其他清单草稿。 */ row => ({ ...row, isDefault: data.lists.find(/* 读取后端默认标记。 */ value => value.id === row.id)?.isDefault ?? row.isDefault })), restoredList],
          tasks: [...state.tasks.filter(/* 保留其他任务草稿。 */ task => !restoredIds.has(task.id)), ...restoredTasks],
          steps: [...state.steps.filter(/* 保留其他任务步骤。 */ step => !restoredIds.has(step.taskId)), ...data.steps.filter(/* 补回恢复任务的步骤。 */ step => restoredIds.has(step.taskId))],
          attachments: [...state.attachments.filter(/* 保留其他附件。 */ attachment => !restoredIds.has(attachment.taskId)), ...data.attachments.filter(/* 补回恢复任务的附件引用。 */ attachment => restoredIds.has(attachment.taskId))],
        });
        await refreshFromBackend();
      } catch (error) {
        if (generation === stateGeneration) fail(error);
      }
    },
  });
}

/** 创建未折叠的新分组，按当前最大顺序追加并排队写入。 */
export function createGroup(name: string) {
  if (!canEditDataset()) return null;
  const now = nowStamp();
  const group: ListGroup = {
    id: uid(),
    name: name.trim() || t("未命名分组"),
    sortOrder: state.groups.reduce(/* 将新分组追加到当前最大顺序值之后 */ (m, g) => Math.max(m, g.sortOrder), 0) + 1,
    collapsed: false,
    createdAt: now,
    updatedAt: now,
  };
  set({ groups: [...state.groups, group] });
  persistWrite(/* 保存新分组。 */ () => backend.groupPut(group), true, groupRecovery(group)).catch(fail);
  return group;
}

/** 更新分组字段和修改时间，乐观替换内存项并排队持久化。 */
export function updateGroup(id: string, patch: Partial<ListGroup>) {
  if (!canEditDataset()) return;
  const group = state.groups.find(/* 定位需要修改的分组 */ (g) => g.id === id);
  if (!group) return;
  const patched: ListGroup = { ...group, ...patch, updatedAt: nowStamp() };
  set({ groups: state.groups.map(/* 只替换 ID 命中的分组对象 */ (g) => (g.id === id ? patched : g)) });
  persistWrite(/* 提交分组编辑。 */ () => backend.groupPut(patched), true, groupRecovery(patched, group)).catch(fail);
}

/** 从内存移除分组并解除其清单关联，再排队提交后端删除。 */
export function deleteGroup(id: string) {
  if (!canEditDataset()) return;
  set({
    groups: state.groups.filter(/* 移除目标分组 */ (g) => g.id !== id),
    lists: state.lists.map(/* 将所属清单解除分组关系 */ (l) => (l.groupId === id ? { ...l, groupId: null } : l)),
  });
  persistWrite(/* 删除分组并解除其清单关联。 */ () => backend.groupDelete(id), true, { label: '删除分组', retry: /* 不删除后来重新出现的同 ID 分组。 */ async assertCurrent => {
    if (state.groups.some(/* 有当前分组时要求用户先核对。 */ group => group.id === id)) throw new Error('分组已恢复，请核对后再重试。');
    const data = await backend.bootstrap();
    assertCurrent();
    if (data.groups.some(/* 已删除的分组不重复提交。 */ group => group.id === id)) await backend.groupDelete(id);
  } }).catch(fail);
}

// =============================================================================
//  选择 / 批量
// =============================================================================

/** 设置选中任务集合；非追加模式在单选、清空之间切换。 */
export function toggleSelected(id: string, additive: boolean) {
  if (!additive) {
    set({ selected: state.selected.includes(id) ? [] : [id] });
    return;
  }
  set({
    selected: state.selected.includes(id)
      ? state.selected.filter(/* 从多选集合中移除目标 ID */ (s) => s !== id)
      : [...state.selected, id],
  });
}

/** 用调用方提供的 ID 列表替换当前选择集合。 */
export function setSelected(ids: string[]) {
  set({ selected: ids });
}

/** 清空当前任务选择集合。 */
export function clearSelection() {
  set({ selected: [] });
}

/** 对当前选中且未完成的任务逐项启动完成操作，随后清空选择。 */
export function batchComplete() {
  const ids = state.selected;
  if (!ids.length) return;
  for (const id of ids) {
    const t = state.tasks.find(/* 查找当前选中任务以检查完成状态 */ (x) => x.id === id);
    if (t && !t.completedAt) toggleComplete(id);
  }
  clearSelection();
}

/** 将当前选中任务逐项移入目标清单，清空选择并显示移动数量提示。 */
export function batchMoveToList(listId: string) {
  const ids = state.selected;
  if (!ids.length) return;
  for (const id of ids) {
    const t = state.tasks.find(/* 查找当前选中任务以更新目标清单 */ (x) => x.id === id);
    if (t) replaceTask({ ...t, listId, updatedAt: nowStamp() });
  }
  clearSelection();
  showToast(t("已移动 {0} 个任务", [ids.length]));
}


/** 捕获窗（另一个 webview）建好任务后推进来，补进内存即可 */
export function ingestTask(task: Task) {
  if (datasetReplacement) return;
  if (state.tasks.some(/* 已在内存中时避免重复注入捕获任务 */ (t) => t.id === task.id)) return;
  set({ tasks: [...state.tasks, task] });
}

// =============================================================================
//  附件
// =============================================================================

/** 返回指定任务的附件，并按创建时间升序排列。 */
export function attachmentsOf(taskId: string): Attachment[] {
  return state.attachments
    .filter(/* 只返回该任务关联的附件 */ (a) => a.taskId === taskId)
    .sort(/* 按创建时间升序稳定展示附件 */ (a, b) => a.createdAt.localeCompare(b.createdAt));
}

/** 桌面端：弹系统文件选择框，把文件复制进数据目录 */
export async function pickAttachments(taskId: string) {
  if (!canEditDataset()) return;
  const generation = stateGeneration;
  if (backend.kind !== 'tauri') {
    showToast(t("网页版暂不支持附件，请在桌面版里使用"), undefined, 'danger');
    return;
  }
  try {
    const paths = await pickAttachmentPaths(t("添加文件"));
    for (const path of paths) {
      if (generation !== stateGeneration || !canEditDataset()) return;
      try {
        const attachment = await persistWrite(/* 新附件仅在后端成功返回后加入界面，不自动重试复制文件。 */ () => backend.addAttachment(taskId, path), false);
        if (generation !== stateGeneration) return;
        set({ attachments: [...state.attachments, attachment] });
      } catch (e) {
        fail(e);
      }
    }
  } catch (e) {
    fail(e);
  }
}

/** 从内存移除附件记录并排队调用后端删除，随后显示完成提示。 */
export function removeAttachment(id: string) {
  if (!canEditDataset()) return;
  const target = state.attachments.find(/* 查找待移除附件记录 */ (a) => a.id === id);
  if (!target) return;
  set({ attachments: state.attachments.filter(/* 内存附件列表保留其他 ID */ (a) => a.id !== id) });
  persistWrite(/* 删除指定附件。 */ () => backend.deleteAttachment(id), true, { label: '删除附件', retry: /* 先核对记录，仅重试仍未完成的删除。 */ async assertCurrent => {
    if (state.attachments.some(/* 后来恢复的附件不能被旧请求删除。 */ row => row.id === id)) throw new Error('附件已恢复，请核对后再重试。');
    const data = await backend.bootstrap();
    assertCurrent();
    if (data.attachments.some(/* 已删除的附件不再执行文件操作。 */ row => row.id === id)) await backend.deleteAttachment(id);
  } }).catch(fail);
  showToast(t("已移除附件"));
}

/** 请求后端打开附件，并将异步失败转为统一错误提示。 */
export function openAttachment(id: string) {
  backend.openAttachment(id).catch(fail);
}

/** 请求系统文件管理器定位附件，并将异步失败转为统一错误提示。 */
export function revealAttachment(id: string) {
  backend.revealAttachment(id).catch(fail);
}

// =============================================================================
//  分组排序
// =============================================================================

/** 在指定分组顺序锚点之间移动分组并保存新的排序值。 */
export function moveGroup(groupId: string, prevId: string | null, nextId: string | null) {
  if (!canEditDataset()) return;
  const group = state.groups.find(/* 定位要调整顺序的分组 */ (g) => g.id === groupId);
  if (!group) return;
  const prev = prevId ? state.groups.find(/* 读取分组序列中的前置锚点 */ (g) => g.id === prevId) : null;
  const next = nextId ? state.groups.find(/* 读取分组序列中的后置锚点 */ (g) => g.id === nextId) : null;
  const patched: ListGroup = {
    ...group,
    sortOrder: between(prev?.sortOrder, next?.sortOrder),
    updatedAt: nowStamp(),
  };
  set({ groups: state.groups.map(/* 仅替换被移动分组，保留其余项 */ (g) => (g.id === groupId ? patched : g)) });
  persistWrite(/* 提交分组移动。 */ () => backend.groupPut(patched), true, groupRecovery(patched, group)).catch(fail);
}

/** 把任务拖到侧栏「重要」上 = 打星 */
export function markImportant(ids: string[]) {
  const touched = state.tasks.filter(/* 仅选出尚未标记重要的目标任务 */ (t) => ids.includes(t.id) && !t.isImportant);
  if (!touched.length) return;
  const next = state.tasks.map(/* 对输入 ID 命中的任务设置重要标记 */ (t) =>
    ids.includes(t.id) ? { ...t, isImportant: true, updatedAt: nowStamp() } : t,
  );
  replaceTasks(next.filter(/* 仅批量保存本次触及的任务 */ (t) => ids.includes(t.id)));
}

// =============================================================================
//  备份
// =============================================================================

/** 等待待保存字段和写入完成后导出快照；浏览器输出便携设置，可选密码加密。 */
export async function exportSnapshot(password?: string): Promise<boolean> {
  try {
    flushFields();
    await waitForWrites();
    let json = state.saveError ? JSON.stringify({
      format: 'peoples-todo/snapshot', version: 1, exportedAt: nowStamp(),
      lists: state.lists, groups: state.groups, tasks: state.tasks, steps: state.steps, settings: backend.kind === 'browser' ? sharedPreferences(state.settings) : state.settings,
    }, null, 2) : await backend.snapshotExport();
    if (backend.kind === 'browser') json = JSON.stringify(portableSnapshot(JSON.parse(json)), null, 2);
    if (password) json = await encryptBackup(json, password);
    downloadJson(json, password ? `Zhexii-encrypted-${todayISO()}.json` : t("褶隙-备份-{0}.json", [todayISO()]));
    showToast(t("已发起备份下载，请确认文件已保存。"));
    return true;
  } catch (e) {
    fail(e);
    return false;
  }
}

/** 提交字段后建立同步写入屏障；排空旧请求再导入，同 ID 的旧编辑不能进入新数据集。 */
export function importSnapshot(payload: string, password?: string): Promise<boolean> {
  let json = payload;
  if (!canEditDataset()) return Promise.resolve(false);
  // 先提交当前字段，再封闭旧界面的写入入口，覆盖解密、导入及重读全过程。
  blurActiveField();
  flushFields();
  const token = Symbol('dataset replacement');
  datasetReplacement = token;
  set({ datasetReplacing: true });
  const generation = stateGeneration;
  let replaced = false;
  const job = (/* 导入独占数据集边界；失败时保留原草稿，替换成功后读取失败则清空旧界面。 */ async () => {
    try {
      const parsed = JSON.parse(json);
      if (parsed?.format === 'arclet/encrypted') {
        if (!password) throw new Error('请输入备份密码');
        json = await decryptBackup(json, password);
      }
      await drainWrites();
      if (generation !== stateGeneration) throw new Error('数据集已替换，旧导入已取消。');
      writeRevision++;
      await writeRecovery.run(/* 绕过普通编辑入口，屏障内只允许这一次完整替换。 */ () => backend.snapshotImport(json), undefined, false);
      if (generation !== stateGeneration) throw new Error('数据集已替换，旧导入已取消。');
      replaced = true;
      stateGeneration++;
      const importedGeneration = stateGeneration;
      completionIntents.clear();
      writeRecovery.reset();
      const data = await backend.bootstrap();
      if (importedGeneration !== stateGeneration) throw new Error('数据集已替换，旧导入响应已取消。');
      datasetReplacement = null;
      applyData(data, { status: 'ready', datasetReplacing: false, view: { kind: 'myday' }, detailId: null, focusId: null, selected: [], searchQuery: '', editingListId: null });
      showToast(t('已导入备份'));
      return true;
    } catch (error) {
      if (replaced && datasetReplacement === token) {
        clearState();
        set({ status: 'error', error: systemMessage(error) });
      }
      fail(error);
      return false;
    } finally {
      if (datasetReplacement === token) {
        datasetReplacement = null;
        set({ datasetReplacing: false });
      }
    }
  })();
  replacementRequest = job.finally(/* 替换完成后解除锁定、导出和更新流程的等待。 */ () => { replacementRequest = null; });
  return replacementRequest;
}

/** 生成排序偏好键：清单按 ID 区分，其余视图按各自 kind 区分。 */
export function sortKeyOf(view: View): string {
  return view.kind === 'list' ? `list:${view.listId}` : view.kind;
}
