import { cleanLocalSettings } from './privacy';
import { deriveKey, seal, unseal, requireNewPassword, type CipherBox, type VaultKey } from './crypto';
import type { ListGroup, Step, Task, TaskList } from './types';
import { nowStamp, todayISO } from '@/lib/date';

export const LEGACY_BROWSER_KEY = 'peoples-todo:v1';
export interface BrowserMemory {
  lists: TaskList[];
  groups: ListGroup[];
  tasks: Task[];
  steps: Step[];
  settings: Record<string, string>;
  syncState?: {
    deviceId: string;
    settingsUpdatedAt: string;
    groupTombstones: Record<string, string>;
    attachments: Array<{ id: string; taskId: string; name: string; size: number; relPath: string; createdAt: string; deletedAt: string | null }>;
  };
}

export function initialBrowserMemory(): BrowserMemory {
  const now = nowStamp();
  const listId = crypto.randomUUID();
  return {
    lists: [{ id: listId, name: '任务', emoji: '📋', color: 'red', groupId: null,
      isDefault: true, sortOrder: 1, createdAt: now, updatedAt: now, deletedAt: null }],
    groups: [], steps: [],
    tasks: [
      ['欢迎来到褶隙，试着完成这条任务', '任务会保存在这台设备上。可以删除这些引导任务，开始记录自己的日常。'],
      ['把褶隙添加到主屏幕', 'iPhone / iPad：用 Safari 打开，点分享，再选“添加到主屏幕”。安装与离线状态可在设置中查看。'],
      ['在设置中导出一份备份', '定期导出备份，并保存到“文件”或其他安全位置。清除网站数据或更换设备可能丢失本机任务。'],
    ].map(([title, note], index) => ({
      id: crypto.randomUUID(), listId, title, note, isImportant: false, dueDate: null,
      reminderAt: null, repeatRule: null, myDayDate: todayISO(), myDayOrder: index + 1,
      completedAt: null, seriesId: null, sortOrder: index + 1, flagSource: null,
      createdAt: now, updatedAt: now, deletedAt: null,
    })),
    settings: { theme: 'system', accent: 'people', language: 'zh-CN' },
  };
}

/** Validate before replacing durable data. Missing fields from older backups receive defaults. */
export function validateBrowserMemory(value: unknown, multipleDefaults = false): BrowserMemory {
  if (!value || typeof value !== 'object') throw new Error('备份记录格式无效或包含重复 ID');
  const data = structuredClone(value) as BrowserMemory;
  for (const rows of [data.lists, data.groups, data.tasks, data.steps]) {
    if (!Array.isArray(rows) || rows.some(row => !row || typeof row.id !== 'string' || !row.id)
      || new Set(rows.map(row => row.id)).size !== rows.length) {
      throw new Error('备份记录格式无效或包含重复 ID');
    }
  }
  if (multipleDefaults ? !data.lists.some(list => list.isDefault && !list.deletedAt) : data.lists.filter(list => list.isDefault && !list.deletedAt).length !== 1) {
    throw new Error(multipleDefaults ? '备份必须包含未删除的默认清单' : '备份缺少唯一的默认任务清单');
  }
  const string = (v: unknown) => typeof v === 'string';
  const number = (v: unknown) => typeof v === 'number' && Number.isFinite(v);
  const nullable = (v: unknown) => v === null || string(v);
  const groupIds = new Set(data.groups.map(group => group.id));
  const listIds = new Set(data.lists.map(list => list.id));
  const taskIds = new Set(data.tasks.map(task => task.id));
  for (const list of data.lists) {
    list.deletedAt ??= null;
    list.groupId ??= null;
    if (![list.name, list.emoji, list.color, list.createdAt, list.updatedAt].every(string)
      || !number(list.sortOrder) || typeof list.isDefault !== 'boolean'
      || !nullable(list.deletedAt) || (list.groupId !== null && !groupIds.has(list.groupId))) {
      throw new Error('备份清单格式无效');
    }
  }
  for (const group of data.groups) {
    if (![group.name, group.createdAt, group.updatedAt].every(string)
      || !number(group.sortOrder) || typeof group.collapsed !== 'boolean') throw new Error('备份分组格式无效');
  }
  for (const task of data.tasks) {
    task.myDayOrder ??= 0;
    for (const key of ['dueDate', 'reminderAt', 'repeatRule', 'myDayDate', 'completedAt', 'seriesId', 'flagSource', 'deletedAt'] as const) {
      task[key] ??= null;
      if (!nullable(task[key])) throw new Error('备份任务格式无效');
    }
    if (!listIds.has(task.listId) || ![task.title, task.note, task.createdAt, task.updatedAt].every(string)
      || !number(task.sortOrder) || !number(task.myDayOrder) || typeof task.isImportant !== 'boolean') {
      throw new Error('备份包含无效任务或步骤引用');
    }
  }
  for (const step of data.steps) {
    step.completedAt ??= null;
    if (!taskIds.has(step.taskId) || ![step.title, step.createdAt].every(string)
      || !number(step.sortOrder) || !nullable(step.completedAt)) throw new Error('备份包含无效任务或步骤引用');
  }
  data.settings ??= {};
  if (!data.settings || Array.isArray(data.settings) || typeof data.settings !== 'object'
    || Object.values(data.settings).some(value => !string(value))) throw new Error('备份设置格式无效');
  const meta = data.syncState;
  if (meta) {
    if (!string(meta.deviceId) || !meta.deviceId || !string(meta.settingsUpdatedAt) || !Number.isFinite(Date.parse(meta.settingsUpdatedAt))
      || !meta.groupTombstones || typeof meta.groupTombstones !== 'object' || Array.isArray(meta.groupTombstones)
      || Object.entries(meta.groupTombstones).some(([id, at]) => !id || !string(at) || !Number.isFinite(Date.parse(at)))
      || !Array.isArray(meta.attachments) || meta.attachments.some(a => !a || !string(a.id) || !a.id || !taskIds.has(a.taskId)
        || !string(a.name) || !Number.isSafeInteger(a.size) || a.size < 0 || !string(a.relPath) || !a.relPath
        || /[\\/:\u0000]/.test(a.relPath) || ['.', '..'].includes(a.relPath) || !string(a.createdAt) || !nullable(a.deletedAt))
      || new Set(meta.attachments.map(a => a.id)).size !== meta.attachments.length) throw new Error('本地同步记录格式无效，请保留数据并从备份恢复');
  }
  return { lists: data.lists, groups: data.groups, tasks: data.tasks, steps: data.steps, settings: cleanLocalSettings(data.settings),
    ...(meta ? { syncState: { deviceId: meta.deviceId, settingsUpdatedAt: meta.settingsUpdatedAt,
      groupTombstones: meta.groupTombstones, attachments: meta.attachments } } : {}) };
}

interface StoredState { format: 'arclet/local-v2'; revision: string; data?: BrowserMemory; encrypted?: CipherBox }
const databaseQueues = new Map<string, Promise<unknown>>();
export class LockedError extends Error {
  constructor() { super('本机数据已锁定，请输入密码解锁'); }
}
export class BrowserDatabase {
  private connection: Promise<IDBDatabase> | null = null;
  private key: VaultKey | null = null;
  private queue: Promise<unknown> = Promise.resolve();
  private readonly name: string;
  legacyCleanupFailed = false;
  constructor(name = `arclet:${import.meta.env?.BASE_URL ?? '/'}`) { this.name = name; }

  private open(): Promise<IDBDatabase> {
    if (!this.connection) this.connection = new Promise<IDBDatabase>((resolve, reject) => {
      if (typeof indexedDB === 'undefined') { reject(new Error('当前浏览器无法使用本地数据库，请使用普通浏览模式并允许网站保存数据。')); return; }
      // Retire connections from the old plaintext schema before introducing encrypted records.
      // A cached v1 page must fail to reopen instead of writing an old-format snapshot over them.
      const request = indexedDB.open(this.name, 2);
      let blocked = false;
      request.onupgradeneeded = () => {
        if (!request.result.objectStoreNames.contains('state')) request.result.createObjectStore('state');
      };
      request.onblocked = () => { blocked = true; reject(new Error('请关闭其他褶隙页面后重试，本地数据不会被清除。')); };
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        const db = request.result;
        if (blocked) { db.close(); return; }
        db.onversionchange = () => { db.close(); this.connection = null; };
        db.onclose = () => { this.connection = null; };
        resolve(db);
      };
    }).catch(error => { this.connection = null; throw error; });
    return this.connection;
  }
  private async raw(): Promise<StoredState | BrowserMemory | undefined> {
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction('state');
      const request = tx.objectStore('state').get('current');
      tx.oncomplete = () => resolve(request.result);
      tx.onabort = () => reject(tx.error || new Error('本地读取失败，请重试'));
    });
  }
  private revision(record: StoredState | BrowserMemory | undefined): string {
    return record && 'format' in record ? record.revision : record ? 'legacy' : 'empty';
  }
  private async decode(record: StoredState | BrowserMemory | undefined): Promise<BrowserMemory> {
    let value: unknown = record;
    if (record && 'format' in record) {
      if (record.format !== 'arclet/local-v2') throw new Error('本地数据版本不受支持');
      if (record.encrypted) {
        if (!this.key || this.key.salt !== record.encrypted.salt) throw new LockedError();
        value = JSON.parse(await unseal(record.encrypted, this.key));
      } else value = record.data;
    } else if (!record) {
      const legacy = localStorage.getItem(LEGACY_BROWSER_KEY);
      if (legacy !== null) {
        try { value = validateBrowserMemory(JSON.parse(legacy), true); }
        catch { throw new Error('旧版浏览器数据无法读取，已保留原始数据。请先导出旧数据或联系支持，不要清除网站数据。'); }
      } else value = initialBrowserMemory();
    }
    return validateBrowserMemory(value, true);
  }
  private async commit(previous: StoredState | BrowserMemory | undefined, next: StoredState): Promise<boolean> {
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction('state', 'readwrite');
      const store = tx.objectStore('state');
      const request = store.get('current');
      let conflict = false;
      let failure: unknown;
      request.onsuccess = () => {
        try {
          if (this.revision(request.result) !== this.revision(previous)) { conflict = true; tx.abort(); }
          else store.put(next, 'current');
        } catch (error) { failure = error; tx.abort(); }
      };
      tx.onabort = () => conflict ? resolve(false) : reject(failure ?? new Error('本地保存失败，请检查设备剩余空间和浏览器存储权限。'));
      tx.oncomplete = () => resolve(true);
    });
  }
  private cleanupLegacy() {
    try { localStorage.removeItem?.(LEGACY_BROWSER_KEY); this.legacyCleanupFailed = false; }
    catch { this.legacyCleanupFailed = true; }
  }
  private serial<T>(job: () => Promise<T>): Promise<T> {
    const previous = databaseQueues.get(this.name) ?? Promise.resolve();
    const operation: Promise<T> = previous.then(async () => {
      if (typeof navigator !== 'undefined' && navigator.locks) return await navigator.locks.request(`arclet-db:${this.name}`, job);
      return await job();
    });
    this.queue = operation.catch(() => {});
    databaseQueues.set(this.name, this.queue);
    return operation;
  }
  run<T>(operation: (memory: BrowserMemory) => T, write = true): Promise<T> {
    return this.serial(async () => {
      for (let attempt = 0; attempt < 12; attempt++) {
        const previous = await this.raw();
        const memory = await this.decode(previous);
        const before = JSON.stringify(memory);
        const result = operation(memory);
        const validated = validateBrowserMemory(memory, true);
        const legacy = !previous || !('format' in previous);
        const sanitizeExisting = previous && 'format' in previous && previous.data && JSON.stringify(previous.data) !== before;
        if (!write && !legacy && !sanitizeExisting) { this.cleanupLegacy(); return result; }
        const key = previous && 'format' in previous && previous.encrypted ? this.key : null;
        const next: StoredState = { format: 'arclet/local-v2', revision: crypto.randomUUID(),
          ...(key ? { encrypted: await seal(JSON.stringify(validated), key) } : { data: validated }) };
        if (!await this.commit(previous, next)) continue;
        this.cleanupLegacy();
        if (write && typeof window !== 'undefined') window.dispatchEvent(new Event('pt:browser-saved'));
        return result;
      }
      throw new Error('其他页面正在频繁修改数据，请稍后重试');
    });
  }
  read(): Promise<BrowserMemory> { return this.run(memory => memory, false); }
  async protection(): Promise<{ encrypted: boolean; locked: boolean }> {
    const raw = await this.raw();
    const cipher = raw && 'format' in raw ? raw.encrypted : undefined;
    return { encrypted: !!cipher, locked: !!cipher && (!this.key || this.key.salt !== cipher.salt) };
  }
  async unlock(password: string): Promise<void> {
    const record = await this.raw();
    if (!record || !('format' in record) || !record.encrypted) return;
    const key = await deriveKey(password, record.encrypted.salt);
    validateBrowserMemory(JSON.parse(await unseal(record.encrypted, key)), true);
    this.key = key;
  }
  async protect(password: string | null): Promise<void> {
    if (password !== null) requireNewPassword(password);
    await this.serial(async () => {
      const key = password === null ? null : await deriveKey(password);
      for (let attempt = 0; attempt < 12; attempt++) {
        const previous = await this.raw();
        const memory = await this.decode(previous);
        const next: StoredState = { format: 'arclet/local-v2', revision: crypto.randomUUID(),
          ...(key ? { encrypted: await seal(JSON.stringify(memory), key) } : { data: memory }) };
        if (!await this.commit(previous, next)) continue;
        this.key = key;
        this.cleanupLegacy();
        if (typeof window !== 'undefined') window.dispatchEvent(new Event('pt:browser-saved'));
        return;
      }
      throw new Error('其他页面正在频繁修改数据，请稍后重试');
    });
  }
  async lock(): Promise<void> { await this.queue; this.key = null; }
  async close(): Promise<void> { await this.queue; (await this.connection)?.close(); this.connection = null; this.key = null; }
}
export const browserDatabase = new BrowserDatabase();

