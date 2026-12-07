import { validateBrowserMemory, type BrowserMemory } from './browserDatabase';
import { sharedPreferences } from './privacy';
import type { Task, Step, TaskList, ListGroup } from './types';

export type SyncAttachment = NonNullable<BrowserMemory['syncState']>['attachments'][number];
export interface SyncDocument {
  format: 'peoples-todo/sync'; version: 1; deviceId: string; updatedAt: string;
  lists: TaskList[]; groups: ListGroup[]; tasks: Task[]; steps: Step[];
  attachments: SyncAttachment[]; settings: Record<string, string>;
  settingsUpdatedAt: string; groupTombstones: Record<string, string>;
}

/** 将可解析时间戳转换为纳秒精度整数，保留小数秒参与排序。 */
function instant(value: string): bigint | null {
  const ms = Date.parse(value);
  const fraction = /\.(\d+)(?:Z|[+-]\d{2}:\d{2})$/.exec(value)?.[1] ?? '';
  if (!Number.isFinite(ms)) return null;
  return BigInt(Math.floor(ms / 1000)) * 1_000_000_000n + BigInt((fraction + '000000000').slice(0, 9));
}
/** 比较两个同步时钟；均可解析时按纳秒比较，否则按字符串排序。 */
export function compareClocks(a: string, b: string): number {
  const left = instant(a), right = instant(b);
  if (left !== null && right !== null) return left > right ? 1 : left < right ? -1 : 0;
  return a > b ? 1 : a < b ? -1 : 0;
}
/** 生成不早于当前时间、晚于给定可解析时钟的毫秒精度 ISO 时间戳。 */
export function nextClock(stamps: string[]): string {
  return new Date(stamps.reduce(/* 从现有时间戳中计算满足后续写入要求的时间。 */ (max, value) => Math.max(max, (Date.parse(value) || 0) + 1), Date.now())).toISOString();
}
/** 从时钟集合中选出最新值，集合为空时使用当前时间。 */
function latest(stamps: string[]): string {
  return stamps.reduce(/* 从现有时间戳中计算满足后续写入要求的时间。 */ (a, b) => compareClocks(b, a) > 0 ? b : a, '') || new Date().toISOString();
}
/** 惰性初始化本地同步元数据并返回同一可变记录。 */
export function metadata(memory: BrowserMemory): NonNullable<BrowserMemory['syncState']> {
  return memory.syncState ??= { deviceId: crypto.randomUUID(),
    settingsUpdatedAt: latest([...memory.lists, ...memory.groups, ...memory.tasks].map(/* 将每项转换为此处后续处理所需的值。 */ row => row.updatedAt)),
    groupTombstones: {}, attachments: [] };
}
/** 把本地内存及同步元数据复制成协议版本 1 的同步文档。 */
export function localDocument(memory: BrowserMemory): SyncDocument {
  const meta = metadata(memory);
  return structuredClone({ format: 'peoples-todo/sync', version: 1, deviceId: meta.deviceId,
    updatedAt: latest([...memory.lists, ...memory.groups, ...memory.tasks].map(/* 将每项转换为此处后续处理所需的值。 */ row => row.updatedAt)
      .concat(meta.settingsUpdatedAt, Object.values(meta.groupTombstones))),
    lists: memory.lists, groups: memory.groups, tasks: memory.tasks, steps: memory.steps,
    attachments: meta.attachments, settings: sharedPreferences(memory.settings),
    settingsUpdatedAt: meta.settingsUpdatedAt, groupTombstones: meta.groupTombstones });
}

/** 验证同步文档版本、记录引用、附件和时钟，再规范化可选字段。 */
export function validateSyncDocument(value: unknown): SyncDocument {
  const doc = structuredClone(value) as SyncDocument;
  if (!doc || doc.format !== 'peoples-todo/sync' || doc.version !== 1 || typeof doc.deviceId !== 'string'
    || !doc.deviceId || typeof doc.updatedAt !== 'string') throw new Error('远端文件不是支持的褶隙同步版本');
  doc.attachments ??= [];
  doc.settingsUpdatedAt ||= doc.updatedAt;
  doc.groupTombstones ??= {};
  if (!doc.groupTombstones || typeof doc.groupTombstones !== 'object' || Array.isArray(doc.groupTombstones)
    || Object.entries(doc.groupTombstones).some(/* 检查是否存在满足此处约束的项。 */ ([id, at]) => !id || typeof at !== 'string' || !Number.isFinite(Date.parse(at)))
    || !Array.isArray(doc.attachments)) throw new Error('远端同步记录格式无效');
  const data = validateBrowserMemory(doc, true);
  const tasks = new Set(data.tasks.map(/* 生成与源任务对应的记录或时间戳。 */ task => task.id));
  if (doc.attachments.some(/* 检查附件元数据是否存在无效值。 */ a => !a || typeof a.id !== 'string' || !a.id || !tasks.has(a.taskId)
    || typeof a.name !== 'string' || !Number.isSafeInteger(a.size) || a.size < 0
    || typeof a.relPath !== 'string' || !a.relPath || /[\\/:\u0000]/.test(a.relPath) || ['.', '..'].includes(a.relPath)
    || typeof a.createdAt !== 'string' || (a.deletedAt != null && typeof a.deletedAt !== 'string'))
    || new Set(doc.attachments.map(/* 将每项转换为此处后续处理所需的值。 */ a => a.id)).size !== doc.attachments.length) throw new Error('远端附件记录格式无效');
  for (const at of [doc.updatedAt, doc.settingsUpdatedAt, ...[...data.lists, ...data.groups, ...data.tasks].map(/* 将每项转换为此处后续处理所需的值。 */ row => row.updatedAt)]) {
    if (typeof at !== 'string' || !Number.isFinite(Date.parse(at))) throw new Error('远端同步时间格式无效');
  }
  return { ...doc, lists: data.lists, groups: data.groups, tasks: data.tasks, steps: data.steps,
    settings: sharedPreferences(data.settings), attachments: doc.attachments.map(/* 将每项转换为此处后续处理所需的值。 */ a => ({ ...a, deletedAt: a.deletedAt ?? null })) };
}

/** 按记录时钟执行逐 ID 最后写入者胜出合并；同一时钟保留本地版本。 */
function mergeRecords<T extends { id: string }>(local: T[], remote: T[], clock: (row: T) => string): T[] {
  const localMap = new Map(local.map(/* 将每项转换为此处后续处理所需的值。 */ row => [row.id, row]));
  const seen = new Set(remote.map(/* 将每项转换为此处后续处理所需的值。 */ row => row.id));
  return remote.map(/* 将每项转换为此处后续处理所需的值。 */ row => {
    const old = localMap.get(row.id);
    return old && compareClocks(clock(row), clock(old)) <= 0 ? old : row;
  }).concat(local.filter(/* 按回调条件筛选出此处需要保留的记录。 */ row => !seen.has(row.id))).map(/* 将每项转换为此处后续处理所需的值。 */ row => structuredClone(row));
}

/** Same record LWW and task/steps aggregate as src-tauri/src/sync.rs. Ties keep local. */
/** 按同步协议合并两端数据，保留默认清单约束及任务步骤聚合关系。 */
export function mergeDocuments(local: SyncDocument, remote: SyncDocument): SyncDocument {
  const groupTombstones = { ...local.groupTombstones };
  for (const [id, at] of Object.entries(remote.groupTombstones)) {
    if (!Object.hasOwn(groupTombstones, id) || compareClocks(at, groupTombstones[id]) > 0) {
      Object.defineProperty(groupTombstones, id, { value: at, enumerable: true, configurable: true, writable: true });
    }
  }
  const groups = mergeRecords(local.groups, remote.groups, /* 以分组更新时间作为合并时钟。 */ row => row.updatedAt).filter(/* 按回调条件筛选出此处需要保留的记录。 */ group => !Object.hasOwn(groupTombstones, group.id));
  const lists = mergeRecords(local.lists, remote.lists, /* 以清单更新时间作为合并时钟。 */ row => row.updatedAt).map(/* 将每项转换为此处后续处理所需的值。 */ list => {
    if (list.groupId && Object.hasOwn(groupTombstones, list.groupId)) {
      const at = groupTombstones[list.groupId];
      return { ...list, groupId: null, updatedAt: compareClocks(at, list.updatedAt) > 0 ? at : list.updatedAt };
    }
    return list;
  });
  // A later edit from a stale device can overwrite a default handoff.
  if (!lists.some(/* 确认目标清单未删除且仍可用。 */ list => !list.deletedAt && list.isDefault)) {
    const fallback = lists.filter(/* 筛除不符合当前清单范围或删除状态的项。 */ list => !list.deletedAt)
      .sort(/* 按当前操作要求排列记录顺序。 */ (a, b) => a.sortOrder - b.sortOrder || a.id.localeCompare(b.id))[0];
    if (fallback) {
      fallback.isDefault = true;
      fallback.updatedAt = latest(lists.map(/* 将每项转换为此处后续处理所需的值。 */ list => list.updatedAt));
    }
  }
  const tasks = mergeRecords(local.tasks, remote.tasks, /* 以任务更新时间作为合并时钟。 */ row => row.updatedAt);
  const left = new Map(local.tasks.map(/* 生成与源任务对应的记录或时间戳。 */ task => [task.id, task]));
  const right = new Map(remote.tasks.map(/* 生成与源任务对应的记录或时间戳。 */ task => [task.id, task]));
  const steps = tasks.flatMap(/* 按任务选择对应步骤并展开为合并结果。 */ task => {
    const l = left.get(task.id), r = right.get(task.id);
    const useRemote = !!r && (!l || compareClocks(r.updatedAt, l.updatedAt) > 0);
    return (useRemote ? remote.steps : local.steps).filter(/* 按回调条件筛选出此处需要保留的记录。 */ step => step.taskId === task.id).sort(/* 按当前操作要求排列记录顺序。 */ (a, b) => a.sortOrder - b.sortOrder);
  });
  const preferences = compareClocks(remote.settingsUpdatedAt || remote.updatedAt, local.settingsUpdatedAt || local.updatedAt) > 0 ? remote : local;
  return { ...local, updatedAt: latest([local.updatedAt, remote.updatedAt]), lists, groups, tasks, steps,
    attachments: mergeRecords(local.attachments, remote.attachments, /* 以删除时间优先、创建时间兜底作为附件合并时钟。 */ row => row.deletedAt || row.createdAt),
    settings: sharedPreferences(preferences.settings), settingsUpdatedAt: preferences.settingsUpdatedAt || preferences.updatedAt,
    groupTombstones };
}

/** 验证同步文档后将同步字段写入本地内存，同时保留本机 PWA 偏好和设备 ID。 */
export function applyDocument(memory: BrowserMemory, doc: SyncDocument) {
  const checked = validateSyncDocument(doc);
  const localSettings = Object.fromEntries(Object.entries(memory.settings).filter(/* 按回调条件筛选出此处需要保留的记录。 */ ([key]) => key.startsWith('pwa.')));
  Object.assign(memory, { lists: checked.lists, groups: checked.groups, tasks: checked.tasks, steps: checked.steps,
    settings: { ...localSettings, ...checked.settings }, syncState: { deviceId: metadata(memory).deviceId,
      settingsUpdatedAt: checked.settingsUpdatedAt, groupTombstones: checked.groupTombstones, attachments: checked.attachments } });
}

/** 按稳定键顺序规范化同步内容并序列化，用于确定性比较或传输。 */
export function documentPayload(doc: SyncDocument): string {
  /** 按记录 ID 排序副本，确保同步负载序列化稳定。 */
  const sorted = (rows: { id: string }[]) => [...rows].sort(/* 按 ID 字典序排列记录。 */ (a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  /** 递归规范化数组元素和对象键，供同步负载确定性序列化。 */
  const canonical = (value: unknown): unknown => Array.isArray(value) ? value.map(canonical) : value && typeof value === 'object'
    ? Object.fromEntries(Object.entries(value).sort(/* 按当前操作要求排列记录顺序。 */ ([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(/* 将每项转换为此处后续处理所需的值。 */ ([k, v]) => [k, canonical(v)])) : value;
  return JSON.stringify(canonical({ lists: sorted(doc.lists), groups: sorted(doc.groups), tasks: sorted(doc.tasks),
    steps: sorted(doc.steps), attachments: sorted(doc.attachments), settings: sharedPreferences(doc.settings),
    settingsUpdatedAt: doc.settingsUpdatedAt, groupTombstones: doc.groupTombstones }));
}
