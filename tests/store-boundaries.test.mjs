import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { IDBFactory, IDBObjectStore } from 'fake-indexeddb';
import * as store from '../src/data/store.ts';
import { setState } from '../src/data/state/appState.ts';
import { BrowserDatabase, browserDatabase } from '../src/data/browserDatabase.ts';
import { createSyntheticBootstrap } from './helpers/synthetic-data.mjs';

const activeSignals = new Set();

/** 创建可显式释放的异步门，精确控制后端调用边界；失败清理也会释放尚未结束的门。 */
function deferred() {
  let resolve;
  const promise = new Promise(/* 暴露测试需要的完成信号。 */ done => { resolve = done; });
  activeSignals.add(resolve);
  return { promise, resolve };
}

/** 推进微任务和下一轮事件循环，不依赖固定毫秒延迟。 */
async function tick() { await new Promise(/* 等待当前回调队列结算。 */ resolve => setImmediate(resolve)); }

/** 按稳定 ID 定位记录，避免依赖后端或界面的数组顺序。 */
function row(rows, id) { return rows.find(/* 比较目标记录的稳定 ID。 */ value => value.id === id); }

/** 使用隔离 fake IndexedDB 运行真实 BrowserDatabase 和 browserBackend，不访问用户数据库。 */
async function withDatabase(run) {
  const originalBackend = { ...store.backend };
  const originalRun = browserDatabase.run;
  const originalPut = IDBObjectStore.prototype.put;
  const originalError = console.error;
  const originalIndexedDB = Object.getOwnPropertyDescriptor(globalThis, 'indexedDB');
  const originalStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'indexedDB', { configurable: true, value: new IDBFactory() });
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    /** 隔离旧版迁移入口，禁止读取真实浏览器设置。 */
    getItem: () => null,
    /** 合成存储没有旧版记录需要删除。 */
    removeItem: () => {},
  } });
  const db = new BrowserDatabase(`save-boundaries-${crypto.randomUUID()}`);
  const env = { db, seed: createSyntheticBootstrap({ taskCount: 8 }), failCommits: 0, failedCommits: 0 };
  env.seed.settings.sound = 'off';
  // 固定把首项及其已有步骤放入默认清单，避免随机分布令删除关联清理成为空断言。
  env.seed.tasks[0].listId = env.seed.lists[0].id;
  store.clearBrowserState();
  console.error = /* 合成故障通过明确断言核对，不重复打印。 */ () => {};
  browserDatabase.run = db.run.bind(db);
  IDBObjectStore.prototype.put = /* 在真实提交位置注入存储失败，保留事务回滚行为。 */ function (...args) {
    if (env.failCommits > 0) {
      env.failCommits--; env.failedCommits++;
      throw new DOMException('synthetic storage full', 'QuotaExceededError');
    }
    return originalPut.apply(this, args);
  };
  try {
    await db.run(/* 用独立合成快照初始化本测试数据库。 */ memory => Object.assign(memory, structuredClone(env.seed)));
    await store.init();
    await run(env);
  } finally {
    // 即使门内的断言失败，也先解开全部人工暂停，避免把断言失败误报为产品死锁。
    for (const release of activeSignals) release();
    activeSignals.clear();
    await store.waitForWrites();
    store.dismissToast();
    Object.assign(store.backend, originalBackend);
    browserDatabase.run = originalRun;
    IDBObjectStore.prototype.put = originalPut;
    store.clearBrowserState();
    await db.close();
    console.error = originalError;
    if (originalIndexedDB) Object.defineProperty(globalThis, 'indexedDB', originalIndexedDB);
    else delete globalThis.indexedDB;
    if (originalStorage) Object.defineProperty(globalThis, 'localStorage', originalStorage);
    else delete globalThis.localStorage;
  }
}

/** 注入最小 React hook 原语运行生产 useField，明确不模拟真实 DOM 渲染。 */
async function fieldHarness(readValue, commit) {
  const key = '__saveBoundaryFieldHooks';
  const oldRuntime = globalThis[key];
  const globals = new Map(['window', 'document', 'HTMLElement'].map(/* 保留并恢复测试前的全局对象定义。 */ name => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
  const slots = []; const cleanups = [];
  let cursor = 0; let effects = []; let current;
  const source = ts.transpileModule(readFileSync(new URL('../src/hooks/useField.ts', import.meta.url), 'utf8'), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } }).outputText;
  const instrumented = source.replace("import { useEffect, useRef, useState } from 'react';", `const { useEffect, useRef, useState } = globalThis.${key};`);
  assert.notEqual(instrumented, source, '只替换 React 原语导入，不改写 useField 业务逻辑');
  globalThis[key] = {
    /** 将状态写入稳定槽位，下一次 render 读取最新值。 */
    useState(initial) { const index = cursor++; if (!(index in slots)) slots[index] = initial; return [slots[index], /* 记录字段局部状态。 */ value => { slots[index] = value; }]; },
    /** 在多次 render 之间保留同一 ref 对象。 */
    useRef(initial) { const index = cursor++; if (!(index in slots)) slots[index] = { current: initial }; return slots[index]; },
    /** 按依赖是否变化安排 effect，并在 render 后执行。 */
    useEffect(effect, deps) { const index = cursor++; const previous = slots[index]; if (!previous || deps.some(/* 精确比较 effect 依赖。 */ (value, at) => !Object.is(value, previous[at]))) effects.push(effect); slots[index] = deps; },
  };
  Object.defineProperty(globalThis, 'window', { configurable: true, value: new EventTarget() });
  Object.defineProperty(globalThis, 'document', { configurable: true, value: Object.assign(new EventTarget(), { activeElement: null, visibilityState: 'visible' }) });
  Object.defineProperty(globalThis, 'HTMLElement', { configurable: true, value: class {} });
  const { useField } = await import(`data:text/javascript;base64,${Buffer.from(instrumented).toString('base64')}#${crypto.randomUUID()}`);
  return {
    /** 使用当前 store prop 重新执行真实 hook，随后结算 effect。 */
    render() { cursor = 0; effects = []; current = useField(readValue(), commit, 60000); for (const effect of effects) { const cleanup = effect(); if (cleanup) cleanups.push(cleanup); } return current; },
    /** 取消字段计时器及事件监听，恢复隔离前的全局对象。 */
    close() {
      current?.flush();
      for (const cleanup of cleanups) cleanup();
      if (oldRuntime === undefined) delete globalThis[key]; else globalThis[key] = oldRuntime;
      for (const [name, descriptor] of globals) { if (descriptor) Object.defineProperty(globalThis, name, descriptor); else delete globalThis[name]; }
    },
  };
}

/** 构造已完成且含合法重复规则的父任务，便于检查重开不会生成后续项。 */
async function completedParent(env) {
  const id = env.seed.tasks[0].id;
  await env.db.run(/* 在实际事务中建立已完成父任务。 */ memory => {
    row(memory.tasks, id).completedAt = '2026-12-01T00:00:00.000Z';
    row(memory.tasks, id).repeatRule = JSON.stringify({ kind: 'daily', interval: 1, endDate: null });
  });
  await store.refreshFromBackend();
  return id;
}

/** F1 的安全预期：失败新增再删除后，重试必须持久化父任务重开并经刷新保持一致。 */
test('F1 retry reopens completed parent durably after removing failed addition', /* 运行真实步骤与完成事务。 */ async () => withDatabase(/* 验证父任务、步骤和刷新后三者一致。 */ async env => {
  const id = await completedParent(env);
  const before = await env.db.read();
  env.failCommits = 1;
  const step = store.addStep(id, 'failed addition');
  await store.waitForWrites();
  assert.equal(env.failedCommits, 1);
  assert.equal(store.getState().saveFailures.length, 1);
  assert.equal(row((await env.db.read()).tasks, id).completedAt, '2026-12-01T00:00:00.000Z');
  store.deleteStep(id, step.id);
  await store.waitForWrites();
  assert.ok(row((await env.db.read()).tasks, id).completedAt);
  await store.retryFailedWrites();
  const persisted = await env.db.read();
  assert.equal(row(persisted.tasks, id).completedAt, null);
  assert.deepEqual(new Map(persisted.steps.map(/* 步骤替换可改变全局数组顺序，按稳定 ID 比较完整内容。 */ step => [step.id, step])), new Map(before.steps.map(/* 建立原始步骤的等价索引。 */ step => [step.id, step])));
  assert.equal(persisted.tasks.length, before.tasks.length);
  assert.equal(store.getState().saveFailures.length, 0);
  assert.equal(store.getState().saveError, null);
  await store.refreshFromBackend();
  assert.equal(row(store.getState().tasks, id).completedAt, null);
}));

/** 第二阶段重开失败不能被步骤写入成功掩盖；重复恢复及期间的新编辑必须保留。 */
test('F1 retry retains failure when reopening fails then accepts latest edits on repeated retry', /* 检查恢复二阶段的真实提交失败。 */ async () => withDatabase(/* 先让步骤成功，再让父任务重开提交失败。 */ async env => {
  const id = await completedParent(env);
  env.failCommits = 1;
  const step = store.addStep(id, 'failed addition');
  await store.waitForWrites();
  store.deleteStep(id, step.id);
  await store.waitForWrites();
  const completion = store.backend.taskSetCompleted;
  store.backend.taskSetCompleted = /* 只在重开阶段使下一次 IndexedDB 提交失败。 */ async (...args) => {
    assert.equal(args[1], false);
    env.failCommits = 1;
    return completion(...args);
  };
  const failureId = store.getState().saveFailures[0].id;
  await store.retryFailedWrites();
  assert.equal(store.getState().saveFailures[0].id, failureId);
  assert.ok(store.getState().saveError);
  assert.ok(row((await env.db.read()).tasks, id).completedAt);
  assert.equal(row(store.getState().tasks, id).completedAt, null);
  const entered = deferred();
  const release = deferred();
  store.backend.taskSetCompleted = /* 暂停重开，让最新标题在恢复屏障后排队。 */ async (...args) => {
    entered.resolve(); await release.promise;
    return completion(...args);
  };
  const retrying = store.retryFailedWrites();
  await entered.promise;
  assert.equal(store.retryFailedWrites(), retrying);
  store.setTitle(id, 'latest title while reopening');
  release.resolve();
  await retrying;
  const persisted = row((await env.db.read()).tasks, id);
  assert.equal(persisted.title, 'latest title while reopening');
  assert.equal(persisted.completedAt, null);
  assert.equal(store.getState().saveFailures.length, 0);
  assert.equal(store.getState().saveRetrying, false);
  assert.equal(store.hasPendingWrites(), false);
}));

/** F2 的安全预期：旧完成请求经过前序等待后失效，不得调用后端修改同 ID 新数据集。 */
test('F2 delayed completion has no backend effect after reset with same ID', /* 控制前序保存和数据集重置的交错。 */ async () => withDatabase(/* 核对后端调用数和实际持久记录。 */ async env => {
  const id = env.seed.tasks[0].id;
  await env.db.run(/* 确保原任务开始时未完成且不生成重复项。 */ memory => { row(memory.tasks, id).completedAt = null; row(memory.tasks, id).repeatRule = null; });
  await store.refreshFromBackend();
  const entered = deferred(); const release = deferred();
  store.backend.taskPut = /* 模拟旧数据集尚未结束的保存，解除后不触碰新数据集。 */ async () => { entered.resolve(); await release.promise; };
  let completionCalls = 0;
  const completion = store.backend.taskSetCompleted;
  store.backend.taskSetCompleted = /* 记录真正进入后端的完成调用。 */ (...args) => { completionCalls++; return completion(...args); };
  store.setTitle(id, 'old draft');
  await entered.promise;
  const completing = store.toggleComplete(id);
  await tick();
  store.clearBrowserState();
  await env.db.run(/* 模拟替换为具有相同 ID 的新任务。 */ memory => { row(memory.tasks, id).title = 'new dataset'; row(memory.tasks, id).completedAt = null; });
  await store.init();
  release.resolve();
  await completing;
  await store.waitForWrites();
  assert.equal(completionCalls, 0);
  const persisted = row((await env.db.read()).tasks, id);
  assert.equal(persisted.title, 'new dataset');
  assert.equal(persisted.completedAt, null);
  assert.equal(row(store.getState().tasks, id).completedAt, null);
  assert.equal(store.getState().saveFailures.length, 0);
}));

/** F3 的安全预期：导入写入与重读期间均阻止旧编辑，waitForWrites 覆盖整个替换。 */
test('F3 same-ID import blocks stale edits and waitForWrites includes bootstrap', /* 分别暂停导入提交与导入后的重读。 */ async () => withDatabase(/* 核对无旧编辑后端调用及备份内容不被覆盖。 */ async env => {
  const id = env.seed.tasks[0].id;
  const imported = JSON.parse(await store.backend.snapshotExport());
  row(imported.tasks, id).title = 'imported same-ID title';
  const importingEntered = deferred(); const releaseImport = deferred();
  const readingEntered = deferred(); const releaseRead = deferred();
  const snapshotImport = store.backend.snapshotImport;
  const bootstrap = store.backend.bootstrap;
  let editCalls = 0;
  const taskPut = store.backend.taskPut;
  store.backend.taskPut = /* 旧编辑必须在进入此后端方法前被屏障挡住。 */ (...args) => { editCalls++; return taskPut(...args); };
  store.backend.snapshotImport = /* 保留真实导入，只暂停其开始时机。 */ async payload => { importingEntered.resolve(); await releaseImport.promise; await snapshotImport(payload); };
  store.backend.bootstrap = /* 保留真实重读，检查替换屏障未提前释放。 */ async () => { readingEntered.resolve(); await releaseRead.promise; return bootstrap(); };
  const importing = store.importSnapshot(JSON.stringify(imported));
  await importingEntered.promise;
  const oldTitle = row(store.getState().tasks, id).title;
  store.setTitle(id, 'stale during import');
  assert.equal(row(store.getState().tasks, id).title, oldTitle);
  assert.equal(store.addTask({ title: 'blocked new task' }), null);
  await assert.rejects(store.saveSetting('theme', 'dark'), /数据正在替换/);
  let waited = false;
  const waiting = store.waitForWrites().then(/* 标记安装或锁定等待确实覆盖重读。 */ () => { waited = true; });
  releaseImport.resolve();
  await readingEntered.promise;
  await tick();
  assert.equal(waited, false);
  assert.equal(store.hasPendingWrites(), true);
  store.setTitle(id, 'stale during bootstrap');
  assert.equal(editCalls, 0);
  assert.equal(row((await env.db.read()).tasks, id).title, 'imported same-ID title');
  releaseRead.resolve();
  assert.equal(await importing, true);
  await waiting;
  assert.equal(waited, true);
  assert.equal(row(store.getState().tasks, id).title, 'imported same-ID title');
  assert.equal(editCalls, 0);
  assert.equal(store.getState().saveFailures.length, 0);
  assert.equal(store.hasPendingWrites(), false);
}));

/** 导入未替换持久数据即失败时，旧草稿与失败编号必须原样保留且解除编辑屏障。 */
test('failed import preserves unsaved drafts and permits subsequent recovery', /* 在真实 IndexedDB 提交点让导入失败。 */ async () => withDatabase(/* 核对旧失败不是被导入清错。 */ async env => {
  const id = env.seed.tasks[0].id;
  const imported = await store.backend.snapshotExport();
  env.failCommits = 1;
  store.setTitle(id, 'preserve this unsaved draft');
  await store.waitForWrites();
  const failures = structuredClone(store.getState().saveFailures);
  env.failCommits = 1;
  assert.equal(await store.importSnapshot(imported), false);
  assert.deepEqual(store.getState().saveFailures, failures);
  assert.equal(row(store.getState().tasks, id).title, 'preserve this unsaved draft');
  assert.notEqual(row((await env.db.read()).tasks, id).title, 'preserve this unsaved draft');
  store.setNote(id, 'edit after failed import');
  await store.waitForWrites();
  await store.retryFailedWrites();
  assert.equal(row((await env.db.read()).tasks, id).title, 'preserve this unsaved draft');
  assert.equal(row((await env.db.read()).tasks, id).note, 'edit after failed import');
  assert.equal(store.getState().saveFailures.length, 0);
}));

/** 新建失败的恢复在 bootstrap 后必须复查代次，防止旧草稿写入新数据集。 */
test('reset during retry bootstrap prevents stale creation backend call', /* 在恢复读取持久快照时重置。 */ async () => withDatabase(/* 同时检查后端实际记录与调用数。 */ async env => {
  env.failCommits = 1;
  const task = store.addTask({ title: 'old unsaved new task' });
  await store.waitForWrites();
  const entered = deferred(); const release = deferred();
  const bootstrap = store.backend.bootstrap;
  store.backend.bootstrap = /* 返回旧快照前暂停，给 reset 留出确定的窗口。 */ async () => { const data = await bootstrap(); entered.resolve(); await release.promise; return data; };
  let puts = 0;
  const tasksPut = store.backend.tasksPut;
  store.backend.tasksPut = /* 记录恢复真正提交批次的次数。 */ (...args) => { puts++; return tasksPut(...args); };
  const retrying = store.retryFailedWrites();
  await entered.promise;
  store.clearBrowserState();
  setState({ status: 'ready', ...(await bootstrap()) });
  release.resolve();
  await retrying;
  await store.waitForWrites();
  assert.equal(puts, 0);
  assert.equal(row((await env.db.read()).tasks, task.id), undefined);
  assert.equal(store.getState().saveFailures.length, 0);
}));

/** F4 起始已有失败时拒绝清单删除，不能偷偷调用后端或丢失无关草稿。 */
test('F4 blocks list deletion when save failures already exist', /* 验证起始删除屏障。 */ async () => withDatabase(/* 核对后端未删除和草稿未丢失。 */ async env => {
  const task = env.seed.tasks[0];
  const list = env.seed.lists.find(/* 选取与失败任务无关的可删清单。 */ value => !value.isDefault && value.id !== task.listId);
  env.failCommits = 1;
  store.setTitle(task.id, 'unsaved before deleting');
  await store.waitForWrites();
  let calls = 0;
  const listDelete = store.backend.listDelete;
  store.backend.listDelete = /* 起始屏障应该阻止此方法被调用。 */ (...args) => { calls++; return listDelete(...args); };
  await store.deleteList(list.id);
  assert.equal(calls, 0);
  assert.equal(row((await env.db.read()).lists, list.id).deletedAt, null);
  assert.ok(row(store.getState().lists, list.id));
  assert.equal(row(store.getState().tasks, task.id).title, 'unsaved before deleting');
}));

/** F4 删除进行中才出现无关失败时，成功删除仍须局部清理，撤销不能覆盖无关草稿。 */
test('F4 failure DURING successful default-list deletion keeps local cleanup and scoped undo', /* 控制删除请求与无关失败交错。 */ async () => withDatabase(/* 检查默认回退、关联项清理、撤销和草稿保护。 */ async env => {
  const target = env.seed.lists.find(/* 删除默认清单以同时验证默认项回退。 */ value => value.isDefault);
  const removed = env.seed.tasks.filter(/* 保存被删清单任务 ID。 */ value => value.listId === target.id);
  const removedIds = new Set(removed.map(/* 用于校验清理范围。 */ value => value.id));
  const other = env.seed.tasks.find(/* 无关任务在删除期间产生保存失败。 */ value => value.listId !== target.id && !value.deletedAt);
  const otherList = row(env.seed.lists, other.listId);
  const attachment = { id: 'synthetic-attachment', taskId: removed[0].id, name: 'memory.txt', size: 1, relPath: 'memory.txt', createdAt: removed[0].createdAt, deletedAt: null };
  setState({ view: { kind: 'list', listId: target.id }, selected: [removed[0].id, other.id], focusId: removed[0].id, detailId: removed[0].id, editingListId: target.id, attachments: [attachment] });
  const entered = deferred(); const release = deferred();
  const listDelete = store.backend.listDelete;
  store.backend.listDelete = /* 延迟真正删除，使无关故障发生于已开始的删除期间。 */ async id => { entered.resolve(); await release.promise; return listDelete(id); };
  const deleting = store.deleteList(target.id);
  await entered.promise;
  assert.equal(store.addTask({ title: 'blocked during deletion', listId: target.id }), null);
  env.failCommits = 2;
  store.setTitle(other.id, 'unrelated unsaved title');
  store.updateList(otherList.id, { name: 'unrelated unsaved list name' });
  // 不能调用 waitForWrites：删除仍在受控门上等待，分别等真实数据库队列与错误发布。
  await env.db.read(); await tick();
  assert.equal(store.getState().saveFailures.length, 2);
  const failures = structuredClone(store.getState().saveFailures);
  release.resolve();
  await deleting;
  assert.ok(row((await env.db.read()).lists, target.id).deletedAt);
  assert.equal(row(store.getState().lists, target.id), undefined);
  assert.equal(store.getState().tasks.some(/* 已删除清单任务必须从内存消失。 */ value => removedIds.has(value.id)), false);
  assert.equal(store.getState().steps.some(/* 同时清除其步骤，避免孤立关联。 */ value => removedIds.has(value.taskId)), false);
  assert.equal(store.getState().attachments.length, 0);
  assert.equal(store.getState().focusId, null);
  assert.equal(store.getState().detailId, null);
  assert.equal(store.getState().editingListId, null);
  assert.deepEqual(store.getState().selected, [other.id]);
  assert.equal(store.getState().view.kind, 'myday');
  const fallback = store.getState().lists.filter(/* 默认回退后只能有一个活动默认项。 */ value => value.isDefault);
  assert.equal(fallback.length, 1);
  assert.equal(row((await env.db.read()).lists, fallback[0].id).isDefault, true);
  const undo = store.getState().toast.action;
  assert.ok(undo);
  assert.equal(store.addTask({ title: 'reject ghost list', listId: target.id }), null);
  assert.deepEqual(store.getState().saveFailures, failures);
  await undo.run();
  assert.ok(row(store.getState().lists, target.id));
  for (const task of removed) assert.ok(row(store.getState().tasks, task.id));
  const expectedSteps = env.seed.steps.filter(/* 仅核对被恢复任务的真实浏览器步骤。 */ step => removedIds.has(step.taskId));
  for (const step of expectedSteps) assert.deepEqual(row(store.getState().steps, step.id), step);
  assert.equal(store.getState().lists.filter(/* 撤销不能制造两个默认清单。 */ value => value.isDefault).length, 1);
  assert.equal(row(store.getState().tasks, other.id).title, 'unrelated unsaved title');
  assert.equal(row(store.getState().lists, otherList.id).name, 'unrelated unsaved list name');
  assert.deepEqual(store.getState().saveFailures, failures);
  await store.retryFailedWrites();
  const data = await env.db.read();
  assert.equal(row(data.tasks, other.id).title, 'unrelated unsaved title');
  assert.equal(row(data.lists, otherList.id).name, 'unrelated unsaved list name');
  assert.equal(store.getState().saveFailures.length, 0);
}));

/** 删除默认清单期间，省略 listId 也必须解析并检查实际默认清单的删除屏障。 */
test('deleting default list blocks implicit-default task creation', /* 检查新增的调用结果和真实后端调用边界。 */ async () => withDatabase(/* 允许删除完整结束后才断言，确保失败也不会挂住测试清理。 */ async env => {
  const target = env.seed.lists[0];
  const entered = deferred(); const release = deferred();
  const listDelete = store.backend.listDelete;
  const taskPut = store.backend.taskPut;
  let taskCalls = 0;
  store.backend.taskPut = /* 屏障正确时此方法不能被调用。 */ (...args) => { taskCalls++; return taskPut(...args); };
  store.backend.listDelete = /* 在实际删除前提供稳定的新增窗口。 */ async id => { entered.resolve(); await release.promise; return listDelete(id); };
  const deleting = store.deleteList(target.id);
  await entered.promise;
  let added;
  try { added = store.addTask({ title: 'implicit default must be blocked' }); await env.db.read(); }
  finally { release.resolve(); await deleting; }
  assert.equal(added, null);
  assert.equal(taskCalls, 0);
}));

/** 删除中的清单不能继续接收步骤草稿，以免写入后又被清单删除静默带走。 */
test('deleting list blocks adding and editing steps of its existing parent', /* 检查步骤变更在后端调用前被拒绝。 */ async () => withDatabase(/* 删除期间提交步骤，并在删除结束后核对副作用。 */ async env => {
  const target = env.seed.lists[0];
  const parent = env.seed.tasks[0];
  const entered = deferred(); const release = deferred();
  const listDelete = store.backend.listDelete;
  const stepsReplace = store.backend.stepsReplace;
  let stepCalls = 0;
  store.backend.stepsReplace = /* 删除屏障必须阻止真实步骤事务。 */ (...args) => { stepCalls++; return stepsReplace(...args); };
  store.backend.listDelete = /* 暂停删除以重现旧详情面板迟到的步骤编辑。 */ async id => { entered.resolve(); await release.promise; return listDelete(id); };
  const deleting = store.deleteList(target.id);
  await entered.promise;
  let added;
  try {
    const beforeSteps = structuredClone(store.getState().steps);
    const current = beforeSteps.filter(/* 找出待删除清单父任务的已有步骤。 */ step => step.taskId === parent.id);
    added = store.addStep(parent.id, 'step while deleting parent list');
    store.updateStep(parent.id, current[0].id, { title: 'late update while deleting' });
    store.toggleStep(parent.id, current[0].id);
    store.deleteStep(parent.id, current[0].id);
    store.reorderSteps(parent.id, current.map(/* 反转已有步骤顺序以检验排序写入同样被挡住。 */ step => step.id).reverse());
    assert.deepEqual(store.getState().steps, beforeSteps);
    await env.db.read();
  }
  finally { release.resolve(); await deleting; }
  assert.equal(added, null);
  assert.equal(stepCalls, 0);
}));

/** 步骤恢复已经保存第一阶段时，reset 仍须拦住后续重开事务。 */
test('reset during retry step await prevents reopening same-ID replacement', /* 检查 store 实际传递并调用 assertCurrent。 */ async () => withDatabase(/* 第一阶段真实落盘后重置，第二阶段不得进入后端。 */ async env => {
  const id = await completedParent(env);
  env.failCommits = 1;
  const step = store.addStep(id, 'failed before reset');
  await store.waitForWrites();
  store.deleteStep(id, step.id);
  await store.waitForWrites();
  const entered = deferred(); const release = deferred();
  const stepsReplace = store.backend.stepsReplace;
  store.backend.stepsReplace = /* 保留真实第一阶段保存，仅暂停响应。 */ async (...args) => { await stepsReplace(...args); entered.resolve(); await release.promise; };
  const completion = store.backend.taskSetCompleted;
  let completions = 0;
  store.backend.taskSetCompleted = /* reset 之后不能进入旧恢复的重开事务。 */ (...args) => { completions++; return completion(...args); };
  const retrying = store.retryFailedWrites();
  await entered.promise;
  store.clearBrowserState();
  await env.db.run(/* 用同 ID 已完成任务代表另一份数据集。 */ memory => { row(memory.tasks, id).title = 'replacement parent'; row(memory.tasks, id).completedAt = '2026-12-02T00:00:00.000Z'; });
  await store.init();
  release.resolve();
  await retrying;
  assert.equal(completions, 0);
  assert.equal(row((await env.db.read()).tasks, id).completedAt, '2026-12-02T00:00:00.000Z');
  assert.equal(row(store.getState().tasks, id).title, 'replacement parent');
  assert.equal(store.getState().saveFailures.length, 0);
}));

/** 已保存完成事务尚在展示动画时，恢复不能等待自己的屏障而死锁，最新编辑最后落盘。 */
test('recovery waits completion presentation without self-deadlock and saves newest draft', /* 保留真实完成事务，仅用门控制展示回调。 */ async () => withDatabase(/* 重现完成呈现、无关保存失败、重试和新编辑的交错。 */ async env => {
  const [task, other] = env.seed.tasks;
  await env.db.run(/* 清理初始完成和重复状态，避免此用例混入重复任务生成。 */ memory => { row(memory.tasks, task.id).completedAt = null; row(memory.tasks, task.id).repeatRule = null; });
  await store.refreshFromBackend();
  const entered = deferred(); const release = deferred();
  const completing = store.toggleComplete(task.id, /* 完成已经落盘，只有呈现仍在等待。 */ async () => { entered.resolve(); await release.promise; });
  await entered.promise;
  env.failCommits = 1;
  store.setTitle(other.id, 'failed before recovery');
  await env.db.read(); await tick();
  assert.equal(store.getState().saveFailures.length, 1);
  const retrying = store.retryFailedWrites();
  store.setTitle(other.id, 'newest queued draft');
  assert.equal(store.retryFailedWrites(), retrying);
  release.resolve();
  await Promise.all([completing, retrying]);
  assert.equal(row((await env.db.read()).tasks, other.id).title, 'newest queued draft');
  assert.equal(store.getState().saveFailures.length, 0);
  assert.equal(store.hasPendingWrites(), false);
}));

/** 批量恢复按 ID 而非数组位置对齐失败字段，并保留持久化层后来变化的无关字段。 */
test('batch recovery aligns reversed IDs and preserves unrelated durable notes', /* 经过真实字段合并和 IndexedDB 提交。 */ async () => withDatabase(/* 在失败后反转内存任务并更新后端备注。 */ async env => {
  const [first, second] = env.seed.tasks;
  await env.db.run(/* 确保两条任务都需执行重要标记变更。 */ memory => { row(memory.tasks, first.id).isImportant = false; row(memory.tasks, second.id).isImportant = false; });
  await store.refreshFromBackend();
  env.failCommits = 1;
  store.markImportant([first.id, second.id]);
  await store.waitForWrites();
  assert.equal(row((await env.db.read()).tasks, first.id).isImportant, false);
  await env.db.run(/* 模拟其他来源成功保存了无关备注。 */ memory => { row(memory.tasks, first.id).note = 'external first note'; row(memory.tasks, second.id).note = 'external second note'; });
  setState({ tasks: [...store.getState().tasks].reverse() });
  await store.retryFailedWrites();
  const data = await env.db.read();
  assert.equal(row(data.tasks, first.id).isImportant, true);
  assert.equal(row(data.tasks, second.id).isImportant, true);
  assert.equal(row(data.tasks, first.id).note, 'external first note');
  assert.equal(row(data.tasks, second.id).note, 'external second note');
  assert.equal(store.getState().saveFailures.length, 0);
}));

/** 被导入屏障拒绝的字段提交不能清掉待提交输入，使导入失败后只留下未受保护的显示文字。 */
test('rejected field commit during failed import keeps the dirty draft flushable', /* 生产useField配合真实store和fake IndexedDB，React调度器为合成。 */ async () => withDatabase(/* 导入失败后主动重提字段并核对真正持久结果。 */ async env => {
  const id = env.seed.tasks[0].id;
  const draft = 'field draft while import is pending';
  const original = row(store.getState().tasks, id).title;
  const harness = await fieldHarness(/* 传入当前store标题作为字段prop。 */ () => row(store.getState().tasks, id).title, /* 使用真实屏障检查标题提交。 */ value => store.setTitle(id, value));
  const entered = deferred(); const release = deferred();
  store.backend.snapshotImport = /* 在任何数据替换前失败，保留原任务与字段。 */ async () => { entered.resolve(); await release.promise; throw new Error('synthetic import failure'); };
  let field = harness.render();
  const importing = store.importSnapshot(JSON.stringify({ format: 'peoples-todo/snapshot', version: 1 }));
  try {
    await entered.promise;
    field.onChange(draft);
    field = harness.render();
    assert.equal(field.flush(), false);
    assert.equal(row(store.getState().tasks, id).title, original);
    release.resolve();
    assert.equal(await importing, false);
    field = harness.render();
    assert.equal(field.flush(), true);
    window.dispatchEvent(new Event('pt:flush-fields'));
    await store.waitForWrites();
    const persisted = row((await env.db.read()).tasks, id).title;
    field = harness.render();
    assert.equal(persisted, draft, '失败导入后必须能重新提交原dirty草稿');
    assert.equal(field.value, persisted);
  } finally {
    release.resolve(); await importing;
    harness.close();
  }
}));

/** 同 ID 且标题未变的成功导入后，旧字段不能回写旧草稿，也不能永久拒绝新会话编辑。 */
test('same-title same-ID successful import discards old field draft and accepts fresh input', /* 保留真实导入与数据库提交，覆盖useField代次切换但prop未变化的情况。 */ async () => withDatabase(/* 先验证旧输入无副作用，再验证新输入能够持久化。 */ async env => {
  const id = env.seed.tasks[0].id;
  const original = row(store.getState().tasks, id).title;
  const snapshot = await store.backend.snapshotExport();
  const generation = store.getDatasetGeneration();
  let taskPuts = 0;
  const taskPut = store.backend.taskPut;
  store.backend.taskPut = /* 记录旧会话与新输入的真实持久化调用，禁止仅靠最终值掩盖旧写入。 */ async (...args) => { taskPuts++; return taskPut(...args); };
  const harness = await fieldHarness(/* 同ID导入保持相同标题prop。 */ () => row(store.getState().tasks, id).title, /* 提交真实store并返回接受回执。 */ value => store.setTitle(id, value));
  const entered = deferred(); const release = deferred();
  const snapshotImport = store.backend.snapshotImport;
  store.backend.snapshotImport = /* 保留真实导入，在提交前暂停以输入旧会话草稿。 */ async payload => { entered.resolve(); await release.promise; return snapshotImport(payload); };
  let field = harness.render();
  const importing = store.importSnapshot(snapshot);
  try {
    await entered.promise;
    field.onChange('old local text while importing');
    field = harness.render(); field.flush();
    release.resolve(); assert.equal(await importing, true);
    assert.equal(store.getDatasetGeneration(), generation + 1);
    field = harness.render(); field.flush();
    field = harness.render();
    assert.equal(field.value, original);
    await store.waitForWrites();
    assert.equal(taskPuts, 0);
    assert.equal(row((await env.db.read()).tasks, id).title, original);
    field.onChange('fresh text after successful import');
    field = harness.render(); assert.equal(field.flush(), true);
    await store.waitForWrites();
    assert.equal(taskPuts, 1);
    assert.equal(row((await env.db.read()).tasks, id).title, 'fresh text after successful import');
  } finally {
    release.resolve(); await importing;
    harness.close();
  }
}));
