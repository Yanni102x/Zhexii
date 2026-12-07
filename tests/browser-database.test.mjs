import 'fake-indexeddb/auto';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { BrowserDatabase, LEGACY_BROWSER_KEY, validateBrowserMemory } from '../src/data/browserDatabase.ts';

const legacy = readFileSync(new URL('./fixtures/browser-demo.json', import.meta.url), 'utf8');
let stored = null;
globalThis.localStorage = { getItem: /** 从测试用内存存储读取旧版数据或设置值，不访问真实浏览器存储 */ key => key === LEGACY_BROWSER_KEY ? stored : null, removeItem: /** 清除测试内存中的旧版存储值 */ () => { stored = null; } };

/** 创建独立测试数据库并登记用例结束时关闭连接 */
function database(t) {
  const db = new BrowserDatabase(`test-${crypto.randomUUID()}`);
  t.after(/* 在用例结束后关闭本测试创建的数据库连接 */ () => db.close());
  return db;
}

test('new installs have three removable guides and persist without localStorage writes', /* 验证新安装的引导任务写入数据库且不再写回旧版存储 */ async t => {
  stored = null;
  const db = database(t);
  const first = await db.read();
  assert.equal(first.lists.length, 1);
  assert.equal(first.tasks.length, 3);
  assert.ok(first.tasks.every(/* 确认每个任务都归属于预期清单，以核对新安装的引导任务写入数据库且不再写回旧版存储 */ task => task.listId === first.lists[0].id));
  await db.close();
  assert.deepEqual(await db.read(), first);
});

test('legacy data migrates once, cleans the old copy after commit, and never overrides new edits', /* 验证旧版数据仅在提交后清理并保留迁移后的后续编辑 */ async t => {
  stored = legacy;
  const db = database(t);
  const before = JSON.parse(legacy);
  assert.deepEqual(await db.read(), before);
  assert.equal(stored, null);
  await db.run(/* 在隔离数据库事务中修改任务的标题，验证旧版数据仅在提交后清理并保留迁移后的后续编辑的提交、回滚或并发读取结果 */ memory => { memory.tasks[0].title = 'migrated edit'; });
  await db.close();
  assert.equal((await db.read()).tasks[0].title, 'migrated edit');
  assert.equal(stored, null);
});

test('corrupt legacy data fails visibly, is preserved, and can be recovered without resetting IDB', /* 验证损坏的旧数据保留原状并允许修复后重试 */ async t => {
  stored = '{ broken';
  const db = database(t);
  await assert.rejects(db.read(), /旧版浏览器数据无法读取/);
  assert.equal(stored, '{ broken');
  stored = legacy;
  assert.deepEqual(await db.read(), JSON.parse(legacy));
});

test('concurrent independent connections do not overwrite each other', /* 验证多个数据库连接并发写入时互不覆盖 */ async t => {
  stored = legacy;
  const name = `test-${crypto.randomUUID()}`;
  const first = new BrowserDatabase(name);
  const second = new BrowserDatabase(name);
  t.after(/* 在用例结束后关闭本测试创建的数据库连接 */ async () => { await first.close(); await second.close(); });
  await Promise.all(Array.from({ length: 40 }, /* 按序号奇偶在两个独立数据库连接间分配并发写入操作 */ (_, index) => (index % 2 ? first : second).run(/* 在隔离数据库事务中追加合成任务，验证多个数据库连接并发写入时互不覆盖的并发保留或本地写入合并 */ memory => {
    memory.tasks.push({ ...memory.tasks[0], id: `concurrent-${index}`, title: String(index) });
  })));
  const data = await first.read();
  for (let index = 0; index < 40; index++) assert.equal(data.tasks.find(/* 查找标识与目标记录一致的数据项，以核对多个数据库连接并发写入时互不覆盖 */ task => task.id === `concurrent-${index}`).title, String(index));
});

test('transaction failure rolls back both edits and initialization and does not poison retries', /* 验证事务写入失败回滚数据且后续操作可重试 */ async t => {
  stored = legacy;
  const db = database(t);
  const before = await db.read();
  await assert.rejects(db.run(/* 在隔离数据库事务中修改任务的标题，验证事务失败同时回滚数据和初始化并允许重试的提交、回滚或并发读取结果 */ memory => {
    memory.tasks[0].title = 'must roll back';
    throw new DOMException('Storage full', 'QuotaExceededError');
  }), /Storage full/);
  assert.deepEqual(await db.read(), before);
  await db.run(/* 在隔离数据库事务中修改任务的标题，验证事务失败同时回滚数据和初始化并允许重试的提交、回滚或并发读取结果 */ memory => { memory.tasks[0].title = 'retry succeeds'; });
  assert.equal((await db.read()).tasks[0].title, 'retry succeeds');
});

test('failed IDB put is not reported as saved and leaves the previous durable state intact', /* 验证底层写入失败不冒报成功且保留此前持久化内容 */ async t => {
  stored = legacy;
  const db = database(t);
  const before = await db.read();
  const original = IDBObjectStore.prototype.put;
  try {
    IDBObjectStore.prototype.put = /* 替换IDBObjectStore.prototype.put测试桩，在底层写入失败不冒报成功且保留此前持久化内容中模拟对应存储或刷新结果 */ () => { throw new DOMException('Storage full', 'QuotaExceededError'); };
    await assert.rejects(db.run(/* 在隔离数据库事务中修改任务的标题，验证底层写入失败不冒报成功且保留此前持久化内容的提交、回滚或并发读取结果 */ memory => { memory.tasks[0].title = 'not durable'; }), /Storage full/);
  } finally { IDBObjectStore.prototype.put = original; }
  assert.deepEqual(await db.read(), before);
});

test('malformed backups are rejected before replacing valid data', /* 验证无效备份在替换有效数据库内容前被拒绝 */ async t => {
  stored = legacy;
  const db = database(t);
  const before = await db.read();
  const cases = [
    /* 仅修改备份副本中的字段，构造无效备份在替换有效数据库内容前被拒绝要拒绝的非法数据变体 */ data => { data.tasks[0].listId = 'missing'; },
    /* 仅修改备份副本中的字段，构造无效备份在替换有效数据库内容前被拒绝要拒绝的非法数据变体 */ data => { data.steps[0].taskId = 'missing'; },
    /* 仅修改备份副本中的字段，构造无效备份在替换有效数据库内容前被拒绝要拒绝的非法数据变体 */ data => { data.lists[0].groupId = 'missing'; },
    /* 修改备份副本的顶层数据字段，构造无效备份在替换有效数据库内容前被拒绝要拒绝的非法输入 */ data => { data.settings = { bad: {} }; },
    /* 仅修改备份副本中的字段，构造无效备份在替换有效数据库内容前被拒绝要拒绝的非法数据变体 */ data => { data.groups[0].name = {}; },
    /* 仅修改备份副本中的字段，构造无效备份在替换有效数据库内容前被拒绝要拒绝的非法数据变体 */ data => { data.tasks[0].title = 123; },
    /* 在副本中追加重复 ID 的任务，构造无效备份应拒绝的记录集合 */ data => { data.tasks.push(data.tasks[0]); },
    /* 仅修改备份副本中的字段，构造无效备份在替换有效数据库内容前被拒绝要拒绝的非法数据变体 */ data => { data.lists[1].isDefault = true; },
  ];
  for (const mutate of cases) {
    const invalid = structuredClone(before);
    mutate(invalid);
    assert.throws(/* 调用validateBrowserMemory触发预期失败，核对无效备份在替换有效数据库内容前被拒绝中的错误拒绝条件 */ () => validateBrowserMemory(invalid));
    assert.deepEqual(await db.read(), before);
  }
});

test('a conflicting edit that would leave a dangling reference aborts before committing', /* 验证编辑产生悬空引用时中止提交 */ async t => {
  stored = legacy;
  const db = database(t);
  const before = await db.read();
  await assert.rejects(db.run(/* 在隔离数据库事务中修改任务的清单归属，验证并发编辑导致悬空引用时中止提交的提交、回滚或并发读取结果 */ memory => { memory.tasks[0].listId = 'deleted-in-another-tab'; }));
  assert.deepEqual(await db.read(), before);
});
