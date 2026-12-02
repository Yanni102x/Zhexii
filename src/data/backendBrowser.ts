import type { Backend } from './backend';
import type { Attachment, Bootstrap, ListGroup, Step, Task, TaskList } from './types';
import { addDays, diffDays, nowStamp } from '@/lib/date';
import { nextOccurrence, parseRepeat } from './repeat';
import { browserDatabase, validateBrowserMemory, type BrowserMemory } from './browserDatabase';
import { checkBackupSize, sharedPreferences, portableSnapshot } from './privacy';
import { metadata, nextClock } from './syncProtocol';

function nextStamp(stamps: string[]): string {
  return new Date(Math.max(Date.now(), ...stamps.map((stamp) => (Date.parse(stamp) || 0) + 1))).toISOString();
}

function editedTask(m: BrowserMemory, task: Task, previous?: Task): Task {
  if (!previous) return structuredClone(task);
  const current = m.tasks.find((candidate) => candidate.id === task.id);
  if (previous.id !== task.id || !current || current.deletedAt) {
    throw new Error('任务已被删除或不存在，请刷新后重试');
  }
  const changes = Object.fromEntries((Object.keys(task) as Array<keyof Task>)
    .filter((key) => !['id', 'createdAt', 'updatedAt', 'deletedAt'].includes(key) && task[key] !== previous[key])
    .map((key) => [key, task[key]]));
  return { ...current, ...changes, updatedAt: nextStamp([current.updatedAt, task.updatedAt]) };
}

export const browserBackend: Backend = {
  kind: 'browser',

  async bootstrap(): Promise<Bootstrap> {
    const m = await browserDatabase.read();
    return {
      schemaVersion: 1,
      dbPath: 'IndexedDB · Zhexii',
      lists: structuredClone(m.lists.filter((list) => !list.deletedAt)),
      groups: structuredClone(m.groups),
      tasks: structuredClone(m.tasks.filter((task) => !task.deletedAt && m.lists.some((list) => list.id === task.listId && !list.deletedAt))),
      steps: structuredClone(m.steps.filter((step) => m.tasks.some((task) => task.id === step.taskId && !task.deletedAt && m.lists.some((list) => list.id === task.listId && !list.deletedAt)))),
      attachments: [],
      settings: { ...m.settings },
    };
  },

  async taskPut(task: Task, previous?: Task) {
    return browserDatabase.run((m) => {
      if (!m.lists.some(list => list.id === task.listId && !list.deletedAt)) throw new Error('任务清单已被删除，请刷新后重试');
      const next = editedTask(m, task, previous);
      const i = m.tasks.findIndex((t) => t.id === task.id);
      if (i >= 0) m.tasks[i] = next;
      else m.tasks.push(next);
    });
  },

  async tasksPut(tasks: Task[], previous: Task[] = []) {
    return browserDatabase.run((m) => {
      if (tasks.some(task => !m.lists.some(list => list.id === task.listId && !list.deletedAt))) throw new Error('任务清单已被删除，请刷新后重试');
      const edited = tasks.map((task) => editedTask(m, task, previous.find((candidate) => candidate.id === task.id)));
      for (const task of edited) {
        const i = m.tasks.findIndex((t) => t.id === task.id);
        if (i >= 0) m.tasks[i] = structuredClone(task);
        else m.tasks.push(structuredClone(task));
      }
    });
  },

  async taskDelete(id: string) {
    return browserDatabase.run((m) => {
      const t = m.tasks.find((x) => x.id === id);
      if (t && !t.deletedAt) t.updatedAt = t.deletedAt = nextStamp([t.updatedAt]);
    });
  },

  async taskSetCompleted(id, completed, today) {
    return browserDatabase.run(m => {
      const task = m.tasks.find(row => row.id === id && !row.deletedAt);
      if (!task || !m.lists.some(list => list.id === task.listId && !list.deletedAt)) {
        throw new Error('任务已被删除或不存在，请刷新后重试');
      }
      if (!!task.completedAt === completed) return { task: structuredClone(task), successor: null, steps: [] };
      task.updatedAt = nextStamp([task.updatedAt]);
      task.completedAt = completed ? task.updatedAt : null;
      const rule = parseRepeat(task.repeatRule);
      const base = task.dueDate ?? today;
      const next = completed && rule ? nextOccurrence(rule, base) : null;
      const seriesId = task.seriesId ?? task.id;
      let successor: Task | null = null;
      const steps: Step[] = [];
      if (next && !m.tasks.some(row => row.id !== id && !row.deletedAt
        && (row.seriesId ?? row.id) === seriesId && !!row.dueDate && row.dueDate >= next)) {
        const reminder = task.reminderAt?.split('T');
        successor = { ...task, id: crypto.randomUUID(), completedAt: null, dueDate: next, seriesId,
          reminderAt: reminder?.length === 2 ? `${addDays(reminder[0], diffDays(base, next))}T${reminder[1]}` : task.reminderAt,
          myDayDate: next === today ? today : null,
          myDayOrder: next === today ? Math.max(0, ...m.tasks.filter(row => row.myDayDate === today).map(row => row.myDayOrder)) + 1 : 0,
          createdAt: task.updatedAt };
        for (const [index, step] of m.steps.filter(row => row.taskId === id).sort((a, b) => a.sortOrder - b.sortOrder).entries()) {
          steps.push({ ...step, id: crypto.randomUUID(), taskId: successor.id, completedAt: null, sortOrder: index + 1 });
        }
        m.tasks.push(successor);
        m.steps.push(...steps);
      }
      return structuredClone({ task, successor, steps });
    });
  },

  async taskRestore(id: string) {
    return browserDatabase.run((m) => {
      const t = m.tasks.find((x) => x.id === id);
      if (t?.deletedAt) {
        t.deletedAt = null;
        t.updatedAt = nextStamp([t.updatedAt]);
      }
    });
  },

  async listPut(list: TaskList, previous?: TaskList) {
    return browserDatabase.run((m) => {
      const i = m.lists.findIndex((l) => l.id === list.id);
      const current = m.lists[i];
      if (current?.deletedAt || (previous && (!current || previous.id !== list.id))) {
        throw new Error('任务清单已被删除，请刷新后重试');
      }
      if (current && !previous) throw new Error('清单已存在，请刷新后重试');
      if (current && previous) {
        const changes = Object.fromEntries((['name', 'emoji', 'color', 'groupId', 'sortOrder'] as const)
          .filter(key => list[key] !== previous[key]).map(key => [key, list[key]]));
        m.lists[i] = { ...current, ...changes, updatedAt: nextClock([current.updatedAt, list.updatedAt]) };
      } else m.lists.push(structuredClone(list));
    });
  },

  async listDelete(id: string) {
    return browserDatabase.run((m) => {
      const l = m.lists.find((x) => x.id === id);
      if (!l || l.isDefault || l.deletedAt) return;
      const at = nextStamp([l.updatedAt, ...m.tasks.filter((t) => t.listId === id).map((t) => t.updatedAt)]);
      l.updatedAt = l.deletedAt = at;
      for (const t of m.tasks) {
        if (t.listId === id && !t.deletedAt) t.updatedAt = t.deletedAt = at;
      }
    });
  },

  async listRestore(id: string) {
    return browserDatabase.run((m) => {
      const list = m.lists.find((candidate) => candidate.id === id);
      if (!list?.deletedAt) return;
      const deletedAt = list.deletedAt;
      const at = nextStamp([list.updatedAt, ...m.tasks.filter((task) => task.listId === id).map((task) => task.updatedAt)]);
      list.deletedAt = null;
      list.updatedAt = at;
      for (const task of m.tasks) {
        if (task.listId === id && task.deletedAt === deletedAt) {
          task.deletedAt = null;
          task.updatedAt = at;
        }
      }
    });
  },

  async groupPut(group: ListGroup) {
    return browserDatabase.run((m) => {
      if (Object.hasOwn(metadata(m).groupTombstones, group.id)) throw new Error('分组已被删除，请新建分组');
      const i = m.groups.findIndex((g) => g.id === group.id);
      if (i >= 0) m.groups[i] = { ...structuredClone(group), updatedAt: nextClock([m.groups[i].updatedAt, group.updatedAt]) };
      else m.groups.push(structuredClone(group));
    });
  },

  async groupDelete(id: string) {
    return browserDatabase.run((m) => {
      const at = nextClock([...m.groups, ...m.lists].map(row => row.updatedAt));
      metadata(m).groupTombstones[id] = at;
      m.groups = m.groups.filter((g) => g.id !== id);
      for (const l of m.lists) if (l.groupId === id) { l.groupId = null; l.updatedAt = at; }
    });
  },

  async stepsReplace(taskId: string, steps: Step[]) {
    return browserDatabase.run((m) => {
      if (!m.tasks.some(task => task.id === taskId && !task.deletedAt)) throw new Error('任务已被删除或不存在，请刷新后重试');
      m.steps = m.steps.filter((s) => s.taskId !== taskId).concat(structuredClone(steps));
      const task = m.tasks.find((t) => t.id === taskId);
      if (task) task.updatedAt = new Date(Math.max(Date.now(), Date.parse(task.updatedAt) + 1)).toISOString();
    });
  },

  async addAttachment(): Promise<Attachment> {
    throw new Error('网页版暂不支持附件，请在桌面版里使用');
  },

  async deleteAttachment() {
    throw new Error('网页版暂不支持附件');
  },

  async openAttachment() {
    throw new Error('网页版暂不支持附件');
  },

  async revealAttachment() {
    throw new Error('网页版暂不支持附件');
  },

  async settingsPut(key: string, value: string) {
    return browserDatabase.run((m) => {
      if (Object.hasOwn(sharedPreferences({ [key]: value }), key) && m.settings[key] !== value) {
        const meta = metadata(m);
        meta.settingsUpdatedAt = nextClock([meta.settingsUpdatedAt, ...m.tasks.map(task => task.updatedAt)]);
      }
      m.settings[key] = value;
    });
  },

  async snapshotExport(): Promise<string> {
    const m = await browserDatabase.read();
    return JSON.stringify(
      {
        format: 'peoples-todo/snapshot',
        version: 1,
        exportedAt: nowStamp(),
        lists: m.lists.filter((list) => !list.deletedAt),
        groups: m.groups,
        tasks: m.tasks.filter((task) => !task.deletedAt && m.lists.some((list) => list.id === task.listId && !list.deletedAt)),
        steps: m.steps.filter((step) => m.tasks.some((task) => task.id === step.taskId && !task.deletedAt && m.lists.some((list) => list.id === task.listId && !list.deletedAt))),
        settings: sharedPreferences(m.settings),
      },
      null,
      2,
    );
  },

  async snapshotImport(payload: string) {
    checkBackupSize(payload);
    const parsed = portableSnapshot(JSON.parse(payload));
    const validated = validateBrowserMemory(parsed, true);
    await browserDatabase.run(memory => {
      const local = Object.fromEntries(Object.entries(memory.settings).filter(([key]) => key.startsWith('pwa.')));
      Object.assign(memory, validated, { settings: { ...local, ...validated.settings, 'pwa.syncAuto': 'off' } });
      delete memory.syncState;
    });
    if (typeof window !== 'undefined') window.dispatchEvent(new Event('pt:data-replaced'));
  },

  async openDataDir() {
    /* 浏览器里没有数据目录 */
  },
};
