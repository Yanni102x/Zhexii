import test from 'node:test';
import assert from 'node:assert/strict';
import { createSyntheticBootstrap, syntheticAttachmentBytes } from './helpers/synthetic-data.mjs';

/** 同种子生成相同内容，不同种子改变任务及标识。 */
test('synthetic data is deterministic and seed-specific', () => {
  assert.deepEqual(createSyntheticBootstrap({ taskCount: 30 }), createSyntheticBootstrap({ taskCount: 30 }));
  assert.notDeepEqual(createSyntheticBootstrap({ taskCount: 30, seed: 1 }), createSyntheticBootstrap({ taskCount: 30, seed: 2 }));
});

/** 一万任务下所有实体唯一、归属正确且附件内容大小可独立重算。 */
test('synthetic 10k task dataset has valid identities and relations', () => {
  const data = createSyntheticBootstrap({ taskCount: 10000 });
  assert.equal(data.tasks.length, 10000);
  assert.equal(data.steps.length, 4000);
  assert.equal(data.attachments.length, 500);
  const all = [...data.groups, ...data.lists, ...data.tasks, ...data.steps, ...data.attachments];
  assert.equal(new Set(all.map(/* 读取实体 ID 以检测重复。 */ row => row.id)).size, all.length);
  for (const row of all) assert.match(row.id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  const lists = new Set(data.lists.map(/* 建立合法清单 ID 集合。 */ row => row.id));
  const tasks = new Set(data.tasks.map(/* 建立合法父任务 ID 集合。 */ row => row.id));
  for (const row of data.tasks) assert.ok(lists.has(row.listId));
  for (const row of [...data.steps, ...data.attachments]) assert.ok(tasks.has(row.taskId));
  for (const row of data.attachments) assert.equal(row.size, syntheticAttachmentBytes(row).byteLength);
  assert.ok(data.tasks.some(/* 确认夹具覆盖重复任务。 */ row => row.repeatRule));
  assert.ok(data.tasks.some(/* 确认夹具覆盖软删除任务。 */ row => row.deletedAt));
  assert.ok(data.tasks.some(/* 确认夹具覆盖已完成任务。 */ row => row.completedAt));
  assert.equal(data.lists.filter(/* 只允许一个默认清单。 */ row => row.isDefault).length, 1);
  assert.equal(data.dbPath, ':memory:');
});

/** 零任务可以生成；非法规模及种子在分配数据前被拒绝。 */
test('synthetic data validates generation bounds', () => {
  assert.equal(createSyntheticBootstrap({ taskCount: 0 }).tasks.length, 0);
  for (const taskCount of [-1, 0.5, 100001, NaN, Infinity]) assert.throws(/* 验证非法规模。 */ () => createSyntheticBootstrap({ taskCount }), RangeError);
  for (const seed of [-1, 1.5, 0x100000000, NaN]) assert.throws(/* 验证非法种子。 */ () => createSyntheticBootstrap({ seed }), RangeError);
});
