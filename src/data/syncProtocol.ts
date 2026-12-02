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

function instant(value: string): bigint | null {
  const ms = Date.parse(value);
  const fraction = /\.(\d+)(?:Z|[+-]\d{2}:\d{2})$/.exec(value)?.[1] ?? '';
  if (!Number.isFinite(ms)) return null;
  return BigInt(Math.floor(ms / 1000)) * 1_000_000_000n + BigInt((fraction + '000000000').slice(0, 9));
}
export function compareClocks(a: string, b: string): number {
  const left = instant(a), right = instant(b);
  if (left !== null && right !== null) return left > right ? 1 : left < right ? -1 : 0;
  return a > b ? 1 : a < b ? -1 : 0;
}
export function nextClock(stamps: string[]): string {
  return new Date(stamps.reduce((max, value) => Math.max(max, (Date.parse(value) || 0) + 1), Date.now())).toISOString();
}
function latest(stamps: string[]): string {
  return stamps.reduce((a, b) => compareClocks(b, a) > 0 ? b : a, '') || new Date().toISOString();
}
export function metadata(memory: BrowserMemory): NonNullable<BrowserMemory['syncState']> {
  return memory.syncState ??= { deviceId: crypto.randomUUID(),
    settingsUpdatedAt: latest([...memory.lists, ...memory.groups, ...memory.tasks].map(row => row.updatedAt)),
    groupTombstones: {}, attachments: [] };
}
export function localDocument(memory: BrowserMemory): SyncDocument {
  const meta = metadata(memory);
  return structuredClone({ format: 'peoples-todo/sync', version: 1, deviceId: meta.deviceId,
    updatedAt: latest([...memory.lists, ...memory.groups, ...memory.tasks].map(row => row.updatedAt)
      .concat(meta.settingsUpdatedAt, Object.values(meta.groupTombstones))),
    lists: memory.lists, groups: memory.groups, tasks: memory.tasks, steps: memory.steps,
    attachments: meta.attachments, settings: sharedPreferences(memory.settings),
    settingsUpdatedAt: meta.settingsUpdatedAt, groupTombstones: meta.groupTombstones });
}

export function validateSyncDocument(value: unknown): SyncDocument {
  const doc = structuredClone(value) as SyncDocument;
  if (!doc || doc.format !== 'peoples-todo/sync' || doc.version !== 1 || typeof doc.deviceId !== 'string'
    || !doc.deviceId || typeof doc.updatedAt !== 'string') throw new Error('远端文件不是支持的褶隙同步版本');
  doc.attachments ??= [];
  doc.settingsUpdatedAt ||= doc.updatedAt;
  doc.groupTombstones ??= {};
  if (!doc.groupTombstones || typeof doc.groupTombstones !== 'object' || Array.isArray(doc.groupTombstones)
    || Object.entries(doc.groupTombstones).some(([id, at]) => !id || typeof at !== 'string' || !Number.isFinite(Date.parse(at)))
    || !Array.isArray(doc.attachments)) throw new Error('远端同步记录格式无效');
  const data = validateBrowserMemory(doc, true);
  const tasks = new Set(data.tasks.map(task => task.id));
  if (doc.attachments.some(a => !a || typeof a.id !== 'string' || !a.id || !tasks.has(a.taskId)
    || typeof a.name !== 'string' || !Number.isSafeInteger(a.size) || a.size < 0
    || typeof a.relPath !== 'string' || !a.relPath || /[\\/:\u0000]/.test(a.relPath) || ['.', '..'].includes(a.relPath)
    || typeof a.createdAt !== 'string' || (a.deletedAt != null && typeof a.deletedAt !== 'string'))
    || new Set(doc.attachments.map(a => a.id)).size !== doc.attachments.length) throw new Error('远端附件记录格式无效');
  for (const at of [doc.updatedAt, doc.settingsUpdatedAt, ...[...data.lists, ...data.groups, ...data.tasks].map(row => row.updatedAt)]) {
    if (typeof at !== 'string' || !Number.isFinite(Date.parse(at))) throw new Error('远端同步时间格式无效');
  }
  return { ...doc, lists: data.lists, groups: data.groups, tasks: data.tasks, steps: data.steps,
    settings: sharedPreferences(data.settings), attachments: doc.attachments.map(a => ({ ...a, deletedAt: a.deletedAt ?? null })) };
}

function mergeRecords<T extends { id: string }>(local: T[], remote: T[], clock: (row: T) => string): T[] {
  const localMap = new Map(local.map(row => [row.id, row]));
  const seen = new Set(remote.map(row => row.id));
  return remote.map(row => {
    const old = localMap.get(row.id);
    return old && compareClocks(clock(row), clock(old)) <= 0 ? old : row;
  }).concat(local.filter(row => !seen.has(row.id))).map(row => structuredClone(row));
}

/** Same record LWW and task/steps aggregate as src-tauri/src/sync.rs. Ties keep local. */
export function mergeDocuments(local: SyncDocument, remote: SyncDocument): SyncDocument {
  const groupTombstones = { ...local.groupTombstones };
  for (const [id, at] of Object.entries(remote.groupTombstones)) {
    if (!Object.hasOwn(groupTombstones, id) || compareClocks(at, groupTombstones[id]) > 0) {
      Object.defineProperty(groupTombstones, id, { value: at, enumerable: true, configurable: true, writable: true });
    }
  }
  const groups = mergeRecords(local.groups, remote.groups, row => row.updatedAt).filter(group => !Object.hasOwn(groupTombstones, group.id));
  const lists = mergeRecords(local.lists, remote.lists, row => row.updatedAt).map(list => {
    if (list.groupId && Object.hasOwn(groupTombstones, list.groupId)) {
      const at = groupTombstones[list.groupId];
      return { ...list, groupId: null, updatedAt: compareClocks(at, list.updatedAt) > 0 ? at : list.updatedAt };
    }
    return list;
  });
  const tasks = mergeRecords(local.tasks, remote.tasks, row => row.updatedAt);
  const left = new Map(local.tasks.map(task => [task.id, task]));
  const right = new Map(remote.tasks.map(task => [task.id, task]));
  const steps = tasks.flatMap(task => {
    const l = left.get(task.id), r = right.get(task.id);
    const useRemote = !!r && (!l || compareClocks(r.updatedAt, l.updatedAt) > 0);
    return (useRemote ? remote.steps : local.steps).filter(step => step.taskId === task.id).sort((a, b) => a.sortOrder - b.sortOrder);
  });
  const preferences = compareClocks(remote.settingsUpdatedAt || remote.updatedAt, local.settingsUpdatedAt || local.updatedAt) > 0 ? remote : local;
  return { ...local, updatedAt: latest([local.updatedAt, remote.updatedAt]), lists, groups, tasks, steps,
    attachments: mergeRecords(local.attachments, remote.attachments, row => row.deletedAt || row.createdAt),
    settings: sharedPreferences(preferences.settings), settingsUpdatedAt: preferences.settingsUpdatedAt || preferences.updatedAt,
    groupTombstones };
}

export function applyDocument(memory: BrowserMemory, doc: SyncDocument) {
  const checked = validateSyncDocument(doc);
  const localSettings = Object.fromEntries(Object.entries(memory.settings).filter(([key]) => key.startsWith('pwa.')));
  Object.assign(memory, { lists: checked.lists, groups: checked.groups, tasks: checked.tasks, steps: checked.steps,
    settings: { ...localSettings, ...checked.settings }, syncState: { deviceId: metadata(memory).deviceId,
      settingsUpdatedAt: checked.settingsUpdatedAt, groupTombstones: checked.groupTombstones, attachments: checked.attachments } });
}

export function documentPayload(doc: SyncDocument): string {
  const sorted = (rows: { id: string }[]) => [...rows].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  const canonical = (value: unknown): unknown => Array.isArray(value) ? value.map(canonical) : value && typeof value === 'object'
    ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([k, v]) => [k, canonical(v)])) : value;
  return JSON.stringify(canonical({ lists: sorted(doc.lists), groups: sorted(doc.groups), tasks: sorted(doc.tasks),
    steps: sorted(doc.steps), attachments: sorted(doc.attachments), settings: sharedPreferences(doc.settings),
    settingsUpdatedAt: doc.settingsUpdatedAt, groupTombstones: doc.groupTombstones }));
}
