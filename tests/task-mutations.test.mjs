import 'fake-indexeddb/auto';
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { readFileSync } from 'node:fs';
import { browserDatabase, initialBrowserMemory } from '../src/data/browserDatabase.ts';
import { browserBackend } from '../src/data/backendBrowser.ts';
import { repeatForCompletion } from '../src/data/repeat.ts';

const storage = new Map();
globalThis.localStorage = {
  getItem: /** 从测试用内存存储读取旧版数据或设置值，不访问真实浏览器存储 */ key => storage.get(key) ?? null,
  setItem: /** 把测试设置写入内存映射，供被测代码读取 */ (key, value) => storage.set(key, String(value)),
  removeItem: /** 清除测试内存中的旧版存储值 */ key => storage.delete(key),
};
const INITIAL = '2026-01-01T00:00:00.000Z';

/** 构造带任务归属和时间字段的步骤测试夹具 */
function step(id = 'existing', taskId = 'parent') {
  return { id, taskId, title: id, completedAt: INITIAL, sortOrder: 1, createdAt: INITIAL };
}

/** 将合成任务、步骤和重复规则写入测试数据库并返回读取结果 */
async function fixture(completed = true, repeatRule = null) {
  const memory = initialBrowserMemory();
  const task = { ...memory.tasks[0], id: 'parent', title: 'Synthetic task',
    completedAt: completed ? INITIAL : null, updatedAt: INITIAL, repeatRule };
  await browserDatabase.run(/* 在隔离数据库事务中装入预设任务和步骤夹具，供后续读取断言覆盖指定初始状态 */ current => {
    Object.assign(current, { ...memory, tasks: [task], steps: [step()] });
  });
  return await browserDatabase.read();
}

after(/* 在用例结束后关闭本测试创建的数据库连接 */ async () => { await browserDatabase.close(); });

test('adding any new step durably reopens its completed parent in the same mutation', /* 验证新增步骤与父任务重新打开在同一持久化变更中完成 */ async () => {
  const before = await fixture();
  const added = step('new');
  // Even an already checked new step reopens the parent, as on the native and Agent paths.
  await browserBackend.stepsReplace('parent', [step(), added]);
  const after = await browserDatabase.read();
  assert.equal(after.tasks[0].completedAt, null);
  assert.ok(after.tasks[0].updatedAt > before.tasks[0].updatedAt);
  assert.deepEqual(after.steps, [step(), added]);
  assert.deepEqual(after.lists, before.lists);
});

test('editing or deleting existing steps leaves the completed parent completed', /* 验证修改或删除现有步骤不解除父任务完成状态 */ async () => {
  await fixture();
  await browserBackend.stepsReplace('parent', [{ ...step(), title: 'Renamed', completedAt: null }]);
  let saved = await browserDatabase.read();
  assert.equal(saved.tasks[0].completedAt, INITIAL);
  assert.equal(saved.steps[0].title, 'Renamed');
  await browserBackend.stepsReplace('parent', []);
  saved = await browserDatabase.read();
  assert.equal(saved.tasks[0].completedAt, INITIAL);
  assert.deepEqual(saved.steps, []);
});

test('a failed durable write rolls back both the replacement steps and parent restoration', /* 验证持久化失败同时回滚步骤替换和父任务状态 */ async () => {
  const before = await fixture();
  const originalPut = IDBObjectStore.prototype.put;
  IDBObjectStore.prototype.put = /* 替换IDBObjectStore.prototype.put测试桩，在持久化失败同时回滚步骤替换和父任务状态中模拟对应存储或刷新结果 */ function () { throw new Error('synthetic disk failure'); };
  try {
    await assert.rejects(browserBackend.stepsReplace('parent', [step('new')]), /synthetic disk failure/);
  } finally { IDBObjectStore.prototype.put = originalPut; }
  assert.deepEqual(await browserDatabase.read(), before);
});

test('invalid step ownership and duplicate IDs leave durable state intact', /* 验证步骤归属错误或 ID 重复时保留原持久化数据 */ async () => {
  const before = await fixture();
  await assert.rejects(browserBackend.stepsReplace('parent', [step('new', 'other')]), /步骤不属于此任务/);
  assert.deepEqual(await browserDatabase.read(), before);
  await assert.rejects(browserBackend.stepsReplace('parent', [step('new'), step('new')]), /重复 ID/);
  assert.deepEqual(await browserDatabase.read(), before);
});

test('step replacement refuses a parent in a deleted list', /* 验证所属清单已删除时拒绝替换步骤 */ async () => {
  await fixture();
  await browserDatabase.run(/* 在隔离数据库事务中修改清单的删除标记，验证所属清单已删除时拒绝替换步骤的提交、回滚或并发读取结果 */ memory => { memory.lists[0].deletedAt = INITIAL; memory.lists[0].isDefault = false;
    memory.lists.push({ ...initialBrowserMemory().lists[0], id: 'other-list' }); });
  const before = await browserDatabase.read();
  await assert.rejects(browserBackend.stepsReplace('parent', [step('new')]), /任务已被删除或不存在/);
  assert.deepEqual(await browserDatabase.read(), before);
});

const invalidRules = JSON.parse(readFileSync(new URL('./repeat-invalid.json', import.meta.url), 'utf8'));
const repeatCases = JSON.parse(readFileSync(new URL('./repeat-cases.json', import.meta.url), 'utf8'));

test('completion validates the same malformed rule fixtures as the native core', /* 验证任务完成前按网页端规则拒绝损坏的重复配置 */ async () => {
  for (const raw of ['{broken', '', ...invalidRules.map(/* 把集合项转换为需要核对的stringify信息，以核对任务完成前按原生核心规则拒绝损坏的重复配置 */ rule => JSON.stringify(rule))]) {
    const before = await fixture(false, raw);
    assert.throws(/* 调用repeatForCompletion触发预期失败，核对任务完成前按原生核心规则拒绝损坏的重复配置中的错误拒绝条件 */ () => repeatForCompletion(raw), /已有重复规则/);
    await assert.rejects(browserBackend.taskSetCompleted('parent', true), /已有重复规则/);
    assert.deepEqual(await browserDatabase.read(), before, raw);
  }
});

test('strict completion rules accept supported optional fields and all date fixtures', /* 验证完成流程接受支持的可选重复字段及日期案例 */ () => {
  assert.equal(repeatForCompletion(null), null);
  for (const rule of [...repeatCases.map(/* 把集合项转换为需要核对的rule信息，以核对完成流程接受支持的可选重复字段及日期案例 */ row => row.rule),
    { kind: 'weekly', interval: 2, weekdays: [] },
    { kind: 'daily', interval: 1, endDate: null },
    { kind: 'daily', interval: 1, endDate: '0100-01-01' },
  ]) {
    assert.deepEqual(repeatForCompletion(JSON.stringify(rule)), rule);
  }
});

test('a malformed rule does not prevent reopening an already completed task', /* 验证已有重复规则损坏时仍允许重新打开已完成任务 */ async () => {
  await fixture(true, '{broken');
  await browserBackend.taskSetCompleted('parent', false);
  assert.equal((await browserDatabase.read()).tasks[0].completedAt, null);
});
