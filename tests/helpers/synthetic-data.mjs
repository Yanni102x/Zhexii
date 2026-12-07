const STAMP = '2026-01-01T00:00:00.000Z';

/** 用固定种子的整数生成器产生可复现测试数据；不用于生产标识或密码学。 */
function randomSource(seed) {
  let value = seed >>> 0;
  return /* 推进整数状态并返回无符号随机字。 */ () => {
    value = (Math.imul(value, 1664525) + 1013904223) >>> 0;
    return value;
  };
}

/** 按测试序号生成确定性的 UUID v4 外形，保证同一数据集的实体 ID 唯一。 */
function fixtureId(seed, index) {
  const head = (seed >>> 0).toString(16).padStart(8, '0');
  return `${head}-0000-4000-8000-${index.toString(16).padStart(12, '0')}`;
}

/** 根据附件元数据生成内存测试内容，不访问磁盘或用户目录。 */
export function syntheticAttachmentBytes(attachment) {
  return new TextEncoder().encode(`Synthetic attachment ${attachment.id}\n`);
}

/** 生成固定日期、关系完整的 Bootstrap 合成数据；大数据按需生成，不随源码保存。 */
export function createSyntheticBootstrap({ taskCount = 1000, seed = 20261206 } = {}) {
  if (!Number.isSafeInteger(taskCount) || taskCount < 0 || taskCount > 100000) throw new RangeError('taskCount must be between 0 and 100000');
  if (!Number.isSafeInteger(seed) || seed < 0 || seed > 0xffffffff) throw new RangeError('seed must be an unsigned 32-bit integer');
  const random = randomSource(seed);
  let serial = 0;
  /** 为下一个合成实体分配 ID。 */
  const nextId = () => fixtureId(seed, ++serial);
  const groups = [{ id: nextId(), name: '合成分组', sortOrder: 1, collapsed: false, createdAt: STAMP, updatedAt: STAMP }];
  const lists = Array.from({ length: 8 }, /* 创建默认清单及不同主题的合成清单。 */ (_, index) => ({
    id: nextId(), name: `合成清单 ${index + 1}`, emoji: '', color: 'slate', groupId: index ? groups[0].id : null,
    isDefault: index === 0, sortOrder: index + 1, createdAt: STAMP, updatedAt: STAMP, deletedAt: null,
  }));
  const tasks = [];
  const steps = [];
  const attachments = [];
  for (let index = 0; index < taskCount; index++) {
    const task = {
      id: nextId(), listId: lists[random() % lists.length].id, title: `合成任务 ${index + 1} ${random() % 10000}`,
      note: index % 3 === 0 ? '仅供隔离测试的备注。' : '', isImportant: index % 7 === 0,
      dueDate: index % 4 === 0 ? '2026-01-10' : null, reminderAt: index % 13 === 0 ? '2026-01-10T09:00' : null,
      repeatRule: index % 11 === 0 ? JSON.stringify({ kind: 'daily', interval: 1, endDate: null }) : null,
      myDayDate: index % 5 === 0 ? '2026-01-01' : null, myDayOrder: index + 1,
      completedAt: index % 9 === 0 ? STAMP : null, seriesId: null, sortOrder: index + 1, flagSource: null,
      createdAt: STAMP, updatedAt: STAMP, deletedAt: index % 17 === 16 ? STAMP : null,
    };
    tasks.push(task);
    if (index % 5 === 0) for (let step = 0; step < 2; step++) steps.push({
      id: nextId(), taskId: task.id, title: `合成步骤 ${step + 1}`, completedAt: step ? null : STAMP,
      sortOrder: step + 1, createdAt: STAMP,
    });
    if (index % 20 === 0) {
      const attachment = { id: nextId(), taskId: task.id, name: `fixture-${index + 1}.txt`, size: 0, relPath: `fixture-${index + 1}.txt`, createdAt: STAMP };
      attachment.size = syntheticAttachmentBytes(attachment).byteLength;
      attachments.push(attachment);
    }
  }
  return { schemaVersion: 6, dbPath: ':memory:', lists, groups, tasks, steps, attachments, settings: { language: 'zh-CN', theme: 'light' } };
}
