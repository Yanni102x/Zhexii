import type { Backend } from './backend';
import type { Attachment, Bootstrap, ListGroup, Step, Task, TaskList } from './types';
import { addDays, diffDays, nowStamp } from '@/lib/date';
import { nextOccurrence, repeatForCompletion } from './repeat';
import { browserDatabase, validateBrowserMemory, type BrowserMemory } from './browserDatabase';
import { checkBackupSize, sharedPreferences, portableSnapshot } from './privacy';
import { metadata, nextClock } from './syncProtocol';

/** 生成严格晚于现有时间戳的 ISO 时间，供本机数据变更排序。 */
function nextStamp(stamps: string[]): string {
  return new Date(Math.max(Date.now(), ...stamps.map(/* 提取时间戳以计算下一修订时间。 */ (stamp) => (Date.parse(stamp) || 0) + 1))).toISOString();
}

/** 根据调用方旧快照合并任务字段；未提供旧快照时直接克隆输入，提供时拒绝已删除或身份不符的任务。 */
function editedTask(m: BrowserMemory, task: Task, previous?: Task): Task {
  if (!previous) return structuredClone(task);
  const current = m.tasks.find(/* 定位满足此处标识或状态条件的记录。 */ (candidate) => candidate.id === task.id);
  if (previous.id !== task.id || !current || current.deletedAt) {
    throw new Error('任务已被删除或不存在，请刷新后重试');
  }
  const changes = Object.fromEntries((Object.keys(task) as Array<keyof Task>)
    .filter(/* 按回调条件筛选出此处需要保留的记录。 */ (key) => !['id', 'createdAt', 'updatedAt', 'deletedAt'].includes(key) && task[key] !== previous[key])
    .map(/* 将每项转换为此处后续处理所需的值。 */ (key) => [key, task[key]]));
  return { ...current, ...changes, updatedAt: nextStamp([current.updatedAt, task.updatedAt]) };
}

export const browserBackend: Backend = {
  kind: 'browser',

  /** 读取并组装启动所需数据，同时排除已删除记录及其孤立子项。 */
async bootstrap(): Promise<Bootstrap> {
    const m = await browserDatabase.read();
    return {
      schemaVersion: 1,
      dbPath: 'IndexedDB · Zhexii',
      lists: structuredClone(m.lists.filter(/* 筛除不符合当前清单范围或删除状态的项。 */ (list) => !list.deletedAt)),
      groups: structuredClone(m.groups),
      tasks: structuredClone(m.tasks.filter(/* 筛除不符合当前任务范围或删除状态的项。 */ (task) => !task.deletedAt && m.lists.some(/* 确认目标清单未删除且仍可用。 */ (list) => list.id === task.listId && !list.deletedAt))),
      steps: structuredClone(m.steps.filter(/* 筛选当前任务的步骤或有效步骤引用。 */ (step) => m.tasks.some(/* 确认任务引用的清单仍然存在且未删除。 */ (task) => task.id === step.taskId && !task.deletedAt && m.lists.some(/* 确认目标清单未删除且仍可用。 */ (list) => list.id === task.listId && !list.deletedAt)))),
      attachments: [],
      settings: { ...m.settings },
    };
  },

  /** 在一次 run 中校验清单并新增或合并任务字段；读取与修订号条件提交分属不同 IndexedDB 事务。 */
async taskPut(task: Task, previous?: Task) {
    return browserDatabase.run(/* 在待提交快照中校验清单并写入任务。 */ (m) => {
      if (!m.lists.some(/* 确认目标清单未删除且仍可用。 */ list => list.id === task.listId && !list.deletedAt)) throw new Error('任务清单已被删除，请刷新后重试');
      const next = editedTask(m, task, previous);
      const i = m.tasks.findIndex(/* 定位目标记录的位置以便原位更新。 */ (t) => t.id === task.id);
      if (i >= 0) m.tasks[i] = next;
      else m.tasks.push(next);
    });
  },

  /** 在一次 run 的内存快照中校验并合并整批任务，再按修订号条件提交整份快照。 */
async tasksPut(tasks: Task[], previous: Task[] = []) {
    return browserDatabase.run(/* 在同一待提交快照中校验并写入整批任务。 */ (m) => {
      if (tasks.some(/* 检查是否有任务引用不存在或已删除的清单。 */ task => !m.lists.some(/* 确认目标清单未删除且仍可用。 */ list => list.id === task.listId && !list.deletedAt))) throw new Error('任务清单已被删除，请刷新后重试');
      const edited = tasks.map(/* 生成与源任务对应的记录或时间戳。 */ (task) => editedTask(m, task, previous.find(/* 定位满足此处标识或状态条件的记录。 */ (candidate) => candidate.id === task.id)));
      for (const task of edited) {
        const i = m.tasks.findIndex(/* 定位目标记录的位置以便原位更新。 */ (t) => t.id === task.id);
        if (i >= 0) m.tasks[i] = structuredClone(task);
        else m.tasks.push(structuredClone(task));
      }
    });
  },

  /** 为任务写入删除时间戳，保留记录以供同步和恢复。 */
async taskDelete(id: string) {
    return browserDatabase.run(/* 在快照中软删除目标任务。 */ (m) => {
      const t = m.tasks.find(/* 定位满足此处标识或状态条件的记录。 */ (x) => x.id === id);
      if (t && !t.deletedAt) t.updatedAt = t.deletedAt = nextStamp([t.updatedAt]);
    });
  },

  /** 切换任务完成状态，并在有效重复规则下创建不重复的后续任务及步骤。 */
async taskSetCompleted(id, completed, today) {
    return browserDatabase.run(/* 在快照中切换完成状态，必要时生成重复任务及其步骤。 */ m => {
      const task = m.tasks.find(/* 定位满足此处标识或状态条件的记录。 */ row => row.id === id && !row.deletedAt);
      if (!task || !m.lists.some(/* 确认目标清单未删除且仍可用。 */ list => list.id === task.listId && !list.deletedAt)) {
        throw new Error('任务已被删除或不存在，请刷新后重试');
      }
      if (!!task.completedAt === completed) return { task: structuredClone(task), successor: null, steps: [] };
      task.updatedAt = nextStamp([task.updatedAt]);
      task.completedAt = completed ? task.updatedAt : null;
      const rule = completed ? repeatForCompletion(task.repeatRule) : null;
      const base = task.dueDate ?? today;
      const next = completed && rule ? nextOccurrence(rule, base) : null;
      const seriesId = task.seriesId ?? task.id;
      let successor: Task | null = null;
      const steps: Step[] = [];
      if (next && !m.tasks.some(/* 检查同系列是否已有到期日不早于下一期的未删除任务。 */ row => row.id !== id && !row.deletedAt
        && (row.seriesId ?? row.id) === seriesId && !!row.dueDate && row.dueDate >= next)) {
        const reminder = task.reminderAt?.split('T');
        successor = { ...task, id: crypto.randomUUID(), completedAt: null, dueDate: next, seriesId,
          reminderAt: reminder?.length === 2 ? `${addDays(reminder[0], diffDays(base, next))}T${reminder[1]}` : task.reminderAt,
          myDayDate: next === today ? today : null,
          myDayOrder: next === today ? Math.max(0, ...m.tasks.filter(/* 筛除不符合当前任务范围或删除状态的项。 */ row => row.myDayDate === today).map(/* 将每项转换为此处后续处理所需的值。 */ row => row.myDayOrder)) + 1 : 0,
          createdAt: task.updatedAt };
        for (const [index, step] of m.steps.filter(/* 筛选当前任务的步骤或有效步骤引用。 */ row => row.taskId === id).sort(/* 按当前操作要求排列记录顺序。 */ (a, b) => a.sortOrder - b.sortOrder).entries()) {
          steps.push({ ...step, id: crypto.randomUUID(), taskId: successor.id, completedAt: null, sortOrder: index + 1 });
        }
        m.tasks.push(successor);
        m.steps.push(...steps);
      }
      return structuredClone({ task, successor, steps });
    });
  },

  /** 恢复软删除任务并推进其更新时间。 */
async taskRestore(id: string) {
    return browserDatabase.run(/* 在快照中恢复已软删除的目标任务。 */ (m) => {
      const t = m.tasks.find(/* 定位满足此处标识或状态条件的记录。 */ (x) => x.id === id);
      if (t?.deletedAt) {
        t.deletedAt = null;
        t.updatedAt = nextStamp([t.updatedAt]);
      }
    });
  },

  /** 新增清单或按旧快照合并可编辑字段，同时拒绝对已删除或已存在记录的冲突写入。 */
async listPut(list: TaskList, previous?: TaskList) {
    return browserDatabase.run(/* 在快照中校验清单状态并新增或合并可编辑字段。 */ (m) => {
      const i = m.lists.findIndex(/* 定位目标记录的位置以便原位更新。 */ (l) => l.id === list.id);
      const current = m.lists[i];
      if (current?.deletedAt || (previous && (!current || previous.id !== list.id))) {
        throw new Error('任务清单已被删除，请刷新后重试');
      }
      if (current && !previous) throw new Error('清单已存在，请刷新后重试');
      if (current && previous) {
        const changes = Object.fromEntries((['name', 'emoji', 'color', 'groupId', 'sortOrder'] as const)
          .filter(/* 按回调条件筛选出此处需要保留的记录。 */ key => list[key] !== previous[key]).map(/* 将每项转换为此处后续处理所需的值。 */ key => [key, list[key]]));
        m.lists[i] = { ...current, ...changes, updatedAt: nextClock([current.updatedAt, list.updatedAt]) };
      } else m.lists.push(structuredClone(list));
    });
  },

  /** 软删除清单及其活动任务，并在删除默认清单时移交默认标记。 */
async listDelete(id: string) {
    return browserDatabase.run(/* 在快照中软删除清单及任务，必要时转移默认标记。 */ (m) => {
      const l = m.lists.find(/* 定位满足此处标识或状态条件的记录。 */ (x) => x.id === id);
      if (!l || l.deletedAt) return;
      const remaining = m.lists.filter(/* 筛除不符合当前清单范围或删除状态的项。 */ (list) => list.id !== id && !list.deletedAt)
        .sort(/* 按当前操作要求排列记录顺序。 */ (a, b) => Number(b.isDefault) - Number(a.isDefault) || a.sortOrder - b.sortOrder || a.id.localeCompare(b.id));
      const replacement = remaining[0];
      if (!replacement) throw new Error('至少保留一个清单，请先新建其他清单');
      const at = nextStamp([l.updatedAt, replacement.updatedAt, ...m.tasks.filter(/* 筛除不符合当前任务范围或删除状态的项。 */ (t) => t.listId === id).map(/* 将每项转换为此处后续处理所需的值。 */ (t) => t.updatedAt)]);
      if (l.isDefault && !replacement.isDefault) {
        replacement.isDefault = true;
        replacement.updatedAt = at;
      }
      l.isDefault = false;
      l.updatedAt = l.deletedAt = at;
      for (const t of m.tasks) {
        if (t.listId === id && !t.deletedAt) t.updatedAt = t.deletedAt = at;
      }
    });
  },

  /** 恢复清单及同批删除的任务，并在没有其他默认项时设为默认清单。 */
async listRestore(id: string) {
    return browserDatabase.run(/* 在快照中恢复清单及同一时间软删除的任务。 */ (m) => {
      const list = m.lists.find(/* 定位满足此处标识或状态条件的记录。 */ (candidate) => candidate.id === id);
      if (!list?.deletedAt) return;
      const deletedAt = list.deletedAt;
      const at = nextStamp([list.updatedAt, ...m.tasks.filter(/* 筛除不符合当前任务范围或删除状态的项。 */ (task) => task.listId === id).map(/* 将每项转换为此处后续处理所需的值。 */ (task) => task.updatedAt)]);
      list.isDefault = !m.lists.some(/* 确认目标清单未删除且仍可用。 */ (candidate) => candidate.id !== id && !candidate.deletedAt && candidate.isDefault);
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

  /** 保存分组并推进版本时钟，拒绝复用已删除分组的标识。 */
async groupPut(group: ListGroup) {
    return browserDatabase.run(/* 检查删除墓碑并在快照中保存分组。 */ (m) => {
      if (Object.hasOwn(metadata(m).groupTombstones, group.id)) throw new Error('分组已被删除，请新建分组');
      const i = m.groups.findIndex(/* 定位目标记录的位置以便原位更新。 */ (g) => g.id === group.id);
      if (i >= 0) m.groups[i] = { ...structuredClone(group), updatedAt: nextClock([m.groups[i].updatedAt, group.updatedAt]) };
      else m.groups.push(structuredClone(group));
    });
  },

  /** 记录分组删除墓碑、移除分组并解除所属清单的分组关联。 */
async groupDelete(id: string) {
    return browserDatabase.run(/* 在快照中记录分组墓碑并解除清单关联。 */ (m) => {
      const at = nextClock([...m.groups, ...m.lists].map(/* 将每项转换为此处后续处理所需的值。 */ row => row.updatedAt));
      metadata(m).groupTombstones[id] = at;
      m.groups = m.groups.filter(/* 按回调条件筛选出此处需要保留的记录。 */ (g) => g.id !== id);
      for (const l of m.lists) if (l.groupId === id) { l.groupId = null; l.updatedAt = at; }
    });
  },

  /** 整体替换任务步骤，校验归属并在新增步骤时重开已完成任务。 */
async stepsReplace(taskId: string, steps: Step[]) {
    return browserDatabase.run(/* 校验任务及步骤归属后，在快照中整体替换步骤。 */ (m) => {
      const task = m.tasks.find(/* 定位满足此处标识或状态条件的记录。 */ row => row.id === taskId && !row.deletedAt);
      if (!task || !m.lists.some(/* 确认目标清单未删除且仍可用。 */ list => list.id === task.listId && !list.deletedAt)) {
        throw new Error('任务已被删除或不存在，请刷新后重试');
      }
      if (steps.some(/* 检查是否存在不属于当前任务的步骤。 */ step => step.taskId !== taskId)) throw new Error('步骤不属于此任务');
      const previousIds = new Set(m.steps.filter(/* 筛选当前任务的步骤或有效步骤引用。 */ step => step.taskId === taskId).map(/* 将每项转换为此处后续处理所需的值。 */ step => step.id));
      const added = steps.some(/* 检查是否加入了原步骤集合之外的新步骤。 */ step => !previousIds.has(step.id));
      m.steps = m.steps.filter(/* 筛选当前任务的步骤或有效步骤引用。 */ step => step.taskId !== taskId).concat(structuredClone(steps));
      task.updatedAt = nextStamp([task.updatedAt]);
      if (added) task.completedAt = null;
    });
  },

  /** 明确拒绝浏览器端不支持的附件新增操作。 */
async addAttachment(): Promise<Attachment> {
    throw new Error('网页版暂不支持附件，请在桌面版里使用');
  },

  /** 明确拒绝浏览器端不支持的附件删除操作。 */
async deleteAttachment() {
    throw new Error('网页版暂不支持附件');
  },

  /** 明确拒绝浏览器端不支持的附件打开操作。 */
async openAttachment() {
    throw new Error('网页版暂不支持附件');
  },

  /** 明确拒绝浏览器端不支持的附件定位操作。 */
async revealAttachment() {
    throw new Error('网页版暂不支持附件');
  },

  /** 写入设置，并在共享偏好变化时更新同步时钟。 */
async settingsPut(key: string, value: string) {
    return browserDatabase.run(/* 在快照中保存设置，并为共享偏好变更推进同步时钟。 */ (m) => {
      if (Object.hasOwn(sharedPreferences({ [key]: value }), key) && m.settings[key] !== value) {
        const meta = metadata(m);
        meta.settingsUpdatedAt = nextClock([meta.settingsUpdatedAt, ...m.tasks.map(/* 生成与源任务对应的记录或时间戳。 */ task => task.updatedAt)]);
      }
      m.settings[key] = value;
    });
  },

  /** 读取当前数据并导出便携格式快照，不包含已删除或孤立记录。 */
async snapshotExport(): Promise<string> {
    const m = await browserDatabase.read();
    return JSON.stringify(
      {
        format: 'peoples-todo/snapshot',
        version: 1,
        exportedAt: nowStamp(),
        lists: m.lists.filter(/* 筛除不符合当前清单范围或删除状态的项。 */ (list) => !list.deletedAt),
        groups: m.groups,
        tasks: m.tasks.filter(/* 筛除不符合当前任务范围或删除状态的项。 */ (task) => !task.deletedAt && m.lists.some(/* 确认目标清单未删除且仍可用。 */ (list) => list.id === task.listId && !list.deletedAt)),
        steps: m.steps.filter(/* 筛选当前任务的步骤或有效步骤引用。 */ (step) => m.tasks.some(/* 确认任务引用的清单仍然存在且未删除。 */ (task) => task.id === step.taskId && !task.deletedAt && m.lists.some(/* 确认目标清单未删除且仍可用。 */ (list) => list.id === task.listId && !list.deletedAt))),
        settings: sharedPreferences(m.settings),
      },
      null,
      2,
    );
  },

  /** 校验备份后替换持久数据，保留本机 PWA 设置并关闭自动同步。 */
async snapshotImport(payload: string) {
    checkBackupSize(payload);
    const parsed = portableSnapshot(JSON.parse(payload));
    const validated = validateBrowserMemory(parsed, true);
    await browserDatabase.run(/* 用已校验备份替换快照，保留本机 PWA 设置并重置同步元数据。 */ memory => {
      const local = Object.fromEntries(Object.entries(memory.settings).filter(/* 按回调条件筛选出此处需要保留的记录。 */ ([key]) => key.startsWith('pwa.')));
      Object.assign(memory, validated, { settings: { ...local, ...validated.settings, 'pwa.syncAuto': 'off' } });
      delete memory.syncState;
    });
    if (typeof window !== 'undefined') window.dispatchEvent(new Event('pt:data-replaced'));
  },

  /** 浏览器环境没有可打开的数据目录，此实现为空操作。 */
async openDataDir() {
    /* 浏览器里没有数据目录 */
  },
};
