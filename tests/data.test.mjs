import { readFileSync } from 'node:fs';
import { browserDatabase } from '../src/data/browserDatabase.ts';
import 'fake-indexeddb/auto';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { nextOccurrence, parseRepeat, describeRepeat } from '../src/data/repeat.ts';
import { tasksForView, completedForView, stepsOf, myDaySuggestions, bucketPlanned, countsOf } from '../src/data/selectors.ts';
import { browserBackend } from '../src/data/backendBrowser.ts';
import * as store from '../src/data/store.ts';
import { todayISO, addDays } from '../src/lib/date.ts';
import { EMPTY_SYNC, syncFilePath } from '../src/data/sync.ts';
import { isNative, isDesktop, isMobileNative } from '../src/lib/platform.ts';

test('Android uses native storage without enabling desktop window integrations', /* 验证Android 平台识别为原生移动端且不误启桌面集成 */ () => {
  const oldWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const oldNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  try {
    Object.defineProperty(globalThis, 'window', { configurable: true, value: { __TAURI_INTERNALS__: {} } });
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { userAgent: 'Mozilla/5.0 (Linux; Android 15)' } });
    assert.equal(isNative(), true);
    assert.equal(isMobileNative(), true);
    assert.equal(isDesktop(), false);
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' } });
    assert.equal(isNative(), true);
    assert.equal(isMobileNative(), false);
    assert.equal(isDesktop(), true);
    Object.defineProperty(globalThis, 'window', { configurable: true, value: {} });
    assert.equal(isNative(), false);
    assert.equal(isDesktop(), false);
  } finally {
    if (oldWindow) Object.defineProperty(globalThis, 'window', oldWindow);
    else delete globalThis.window;
    if (oldNavigator) Object.defineProperty(globalThis, 'navigator', oldNavigator);
    else delete globalThis.navigator;
  }
});

const storage = new Map([['peoples-todo:v1', readFileSync(new URL('./fixtures/browser-demo.json', import.meta.url), 'utf8')]]);
globalThis.localStorage = {
  getItem: /** 从测试用内存存储读取旧版数据或设置值，不访问真实浏览器存储 */ (key) => storage.get(key) ?? null,
  setItem: /** 把测试设置写入内存映射，供被测代码读取 */ (key, value) => storage.set(key, value),
};

/** 初始化浏览器状态、导入统一快照并返回当前状态 */
async function reset() {
  await store.init();
  const data = await browserBackend.bootstrap();
  data.settings.sound = 'off';
  await store.importSnapshot(JSON.stringify({ ...data, format: 'peoples-todo/snapshot', version: 1 }));
  return store.getState();
}

test('fresh profiles default to system theme and keep explicit choices', /* 验证新配置采用系统主题并保留用户明确选择 */ async () => {
  assert.equal((await browserBackend.bootstrap()).settings.theme, 'system');
  await store.init();
  assert.equal(store.themeMode(), 'system');
  store.setTheme('paper');
  await store.refreshFromBackend();
  assert.equal(store.themeMode(), 'paper');
  store.setTheme('system');
});

test('a refresh already waiting on a failed write preserves unsaved edits for recovery', /* 验证刷新遇到失败写入时保留未保存编辑供恢复 */ async () => {
  await reset();
  const original = browserBackend.taskPut;
  let rejectWrite;
  browserBackend.taskPut = /* 延迟任务写入并在用例触发时拒绝，验证刷新期间未保存的编辑仍留在内存 */ () => new Promise(/* 把异步执行器的完成出口交给用例控制，以验证刷新遇到失败写入时保留未保存编辑供恢复的等待与完成时序 */ (_, reject) => { rejectWrite = reject; });
  const oldError = console.error;
  console.error = /* 暂时屏蔽刷新遇到失败写入时保留未保存编辑供恢复触发的预期错误日志，避免测试输出干扰 */ () => {};
  try {
    const task = store.addTask({ title: 'unsaved recovery content', myDay: true });
    const refreshing = store.refreshFromBackend();
    rejectWrite(new Error('synthetic storage failure'));
    await refreshing;
    assert.ok(store.getState().saveError);
    assert.ok(store.getState().tasks.some(/* 检查是否存在满足标识条件的数据项，以核对刷新遇到失败写入时保留未保存编辑供恢复 */ item => item.id === task.id));
    assert.equal((await browserBackend.bootstrap()).tasks.some(/* 检查是否存在满足标识条件的数据项，以核对刷新遇到失败写入时保留未保存编辑供恢复 */ item => item.id === task.id), false);
  } finally {
    console.error = oldError;
    browserBackend.taskPut = original;
    await store.importSnapshot(await browserBackend.snapshotExport());
    store.dismissToast();
  }
});

test('sync location previews use the dedicated directory without duplicate nesting', /* 验证各同步提供方预览路径不会重复嵌套目录 */ () => {
  for (const provider of ['folder', 'webdav', 'github', 's3']) {
    assert.equal(syncFilePath({ ...EMPTY_SYNC, provider }), 'PeoplesTodo-Sync/peoples-todo-sync.json');
    assert.equal(syncFilePath({ ...EMPTY_SYNC, provider, path: 'nested/custom.json' }), 'PeoplesTodo-Sync/nested/custom.json');
    assert.equal(syncFilePath({ ...EMPTY_SYNC, provider, path: 'PeoplesTodo-Sync/custom.json' }), 'PeoplesTodo-Sync/custom.json');
  }
  assert.equal(syncFilePath({ ...EMPTY_SYNC, provider: 'webdav', url: 'https://example.invalid/dav/PeoplesTodo-Sync/' }), 'peoples-todo-sync.json');
  assert.equal(syncFilePath({ ...EMPTY_SYNC, provider: 'folder', folderPath: 'D:\\Sync\\PeoplesTodo-Sync\\' }), 'peoples-todo-sync.json');
});

test('locking clears the store and a delayed refresh cannot expose the previous tasks again', /* 验证清空浏览器状态后延迟刷新不会恢复旧任务或设置 */ async () => {
  await reset();
  const original = browserBackend.bootstrap;
  let resume, started;
  const waiting = new Promise(/* 保存通知读取完成的出口，供用例等待旧数据快照就绪 */ resolve => { started = resolve; });
  browserBackend.bootstrap = /* 取得后端快照后暂停返回，模拟清空浏览器状态时仍在等待的刷新 */ async () => {
    const data = await original();
    started();
    await new Promise(/* 保存恢复出口，供用例在清空浏览器状态后释放旧快照 */ resolve => { resume = resolve; });
    return data;
  };
  try {
    const refresh = store.refreshFromBackend();
    await waiting;
    store.clearBrowserState();
    resume();
    await refresh;
    assert.equal(store.getState().status, 'loading');
    assert.deepEqual(store.getState().tasks, []);
    assert.deepEqual(store.getState().settings, {});
  } finally { browserBackend.bootstrap = original; await store.init(); }
});

test('repeat dates respect daily intervals and selected weekdays', /* 验证重复日期计算符合间隔、星期、截止日及月年边界 */ () => {
  assert.equal(nextOccurrence({ kind: 'daily', interval: 3 }, '2026-11-24'), '2026-11-27');
  assert.equal(describeRepeat({ kind: 'daily', interval: 3 }), '每 3 天');
  assert.equal(nextOccurrence({ kind: 'weekly', interval: 1, weekdays: [5] }, '2026-11-24'), '2026-11-27');
  assert.equal(nextOccurrence({ kind: 'weekly', interval: 2, weekdays: [1, 3] }, '2026-11-25'), '2026-12-07');
  assert.equal(nextOccurrence({ kind: 'weekly', interval: 2, weekdays: [1, 3] }, '2026-11-23'), '2026-11-25');
  assert.equal(nextOccurrence({ kind: 'daily', interval: 3, endDate: '2026-11-26' }, '2026-11-24'), null);
  assert.equal(nextOccurrence({ kind: 'monthly', interval: 1 }, '2026-01-31'), '2026-02-28');
  assert.equal(nextOccurrence({ kind: 'yearly', interval: 1 }, '2024-02-29'), '2025-02-28');
});

test('repeat parsing rejects unknown kinds and sanitizes invalid values', /* 验证重复规则解析拒绝未知类型并清理非法字段 */ () => {
  assert.equal(parseRepeat('{"kind":"unknown"}'), null);
  assert.deepEqual(parseRepeat('{"kind":"weekly","interval":2.8,"weekdays":[1,1,3,9,-1]}'), {
    kind: 'weekly', interval: 2, weekdays: [1, 3], endDate: null,
  });
});

test('yesterday unfinished My Day tasks remain available in suggestions', /* 验证昨天未完成的今日任务仍可加入建议 */ async () => {
  await reset();
  const task = store.addTask({ title: '昨日未完成', myDay: true });
  store.updateTask(task.id, { myDayDate: addDays(todayISO(), -1) });
  const current = store.getState();
  // 验证完整建议池的资格，避免固定演示日期过期后被默认前六条的排序截断。
  assert.ok(myDaySuggestions(current, current.tasks.length).some(/* 检查昨天未完成的任务仍符合建议池资格 */ (candidate) => candidate.id === task.id));
});

test('search separates completed results instead of double-counting them', /* 验证搜索结果将已完成任务与未完成任务分开计数 */ async () => {
  const state = await reset();
  const view = { kind: 'search', query: '备份手机照片' };
  assert.equal(tasksForView(state, view).length, 0);
  assert.equal(completedForView(state, view).length, 1);
});

test('browser bootstrap and snapshot do not revive deleted tasks or orphan steps', /* 验证数据库启动与快照导出不复活已删除任务或孤立步骤 */ async () => {
  await reset();
  await browserBackend.taskDelete('t-3');
  const data = await browserBackend.bootstrap();
  assert.equal(data.tasks.some(/* 检查是否存在满足标识条件的数据项，以核对数据库启动与快照导出不复活已删除任务或孤立步骤 */ (task) => task.id === 't-3'), false);
  assert.equal(data.steps.some(/* 检查是否存在满足任务归属条件的数据项，以核对数据库启动与快照导出不复活已删除任务或孤立步骤 */ (step) => step.taskId === 't-3'), false);
  const snapshot = JSON.parse(await browserBackend.snapshotExport());
  assert.equal(snapshot.tasks.some(/* 检查是否存在满足标识条件的数据项，以核对数据库启动与快照导出不复活已删除任务或孤立步骤 */ (task) => task.id === 't-3'), false);
  assert.equal(snapshot.steps.some(/* 检查是否存在满足任务归属条件的数据项，以核对数据库启动与快照导出不复活已删除任务或孤立步骤 */ (step) => step.taskId === 't-3'), false);
  await browserBackend.taskRestore('t-3');
});

test('browser deletion hides custom lists and their tasks', /* 验证删除清单后其本身及所属任务均从可见数据隐藏 */ async () => {
  await reset();
  await browserBackend.listDelete('l-work');
  const data = await browserBackend.bootstrap();
  assert.equal(data.lists.some(/* 检查是否存在满足标识条件的数据项，以核对删除清单后其本身及所属任务均从可见数据隐藏 */ (list) => list.id === 'l-work'), false);
  assert.equal(data.tasks.some(/* 检查是否存在满足清单归属条件的数据项，以核对删除清单后其本身及所属任务均从可见数据隐藏 */ (task) => task.listId === 'l-work'), false);
  const raw = (await browserDatabase.read());
  raw.lists.find(/* 查找标识与目标记录一致的数据项，以核对删除清单后其本身及所属任务均从可见数据隐藏 */ (list) => list.id === 'l-work').deletedAt = null;
  for (const task of raw.tasks.filter(/* 筛选符合清单归属条件的数据项，以核对删除清单后其本身及所属任务均从可见数据隐藏 */ (task) => task.listId === 'l-work')) task.deletedAt = null;
  await browserBackend.snapshotImport(JSON.stringify({ ...raw, format: 'peoples-todo/snapshot', version: 1 }));
});

test('deleting the default list promotes a remaining list and undo preserves one active default', /* 验证删除默认清单后提升替代项且撤销不破坏默认项与任务归属 */ async () => {
  await reset();
  const before = await browserBackend.snapshotExport();
  try {
    const original = store.getState().lists.find(/* 定位默认标记匹配目标的数据项，以核对删除默认清单后提升替代项且撤销不破坏默认项与任务归属 */ list => list.isDefault);
    const liveTaskIds = store.getState().tasks.filter(/* 筛选符合清单归属、标识条件的数据项，以核对删除默认清单后提升替代项且撤销不破坏默认项与任务归属 */ task => task.listId === original.id).map(/* 把集合项转换为需要核对的标识信息，以核对删除默认清单后提升替代项且撤销不破坏默认项与任务归属 */ task => task.id);
    await store.deleteList(original.id);
    const undo = store.getState().toast.action.run;
    let data = await browserBackend.bootstrap();
    assert.equal(data.lists.some(/* 检查是否存在满足标识条件的数据项，以核对删除默认清单后提升替代项且撤销不破坏默认项与任务归属 */ list => list.id === original.id), false);
    assert.equal(data.tasks.some(/* 检查是否存在满足清单归属、标识条件的数据项，以核对删除默认清单后提升替代项且撤销不破坏默认项与任务归属 */ task => task.listId === original.id), false);
    assert.equal(data.lists.filter(/* 筛选符合默认标记条件的数据项，以核对删除默认清单后提升替代项且撤销不破坏默认项与任务归属 */ list => list.isDefault).length, 1);
    const replacement = data.lists.find(/* 定位默认标记匹配目标的数据项，以核对删除默认清单后提升替代项且撤销不破坏默认项与任务归属 */ list => list.isDefault);
    const added = store.addTask({ title: 'task after deleting default' });
    await store.waitForWrites();
    assert.equal(added.listId, replacement.id);
    await undo();
    data = await browserBackend.bootstrap();
    assert.ok(data.lists.some(/* 检查是否存在满足标识条件的数据项，以核对删除默认清单后提升替代项且撤销不破坏默认项与任务归属 */ list => list.id === original.id));
    assert.equal(data.lists.filter(/* 筛选符合默认标记条件的数据项，以核对删除默认清单后提升替代项且撤销不破坏默认项与任务归属 */ list => list.isDefault).length, 1);
    assert.equal(data.lists.find(/* 定位默认标记匹配目标的数据项，以核对删除默认清单后提升替代项且撤销不破坏默认项与任务归属 */ list => list.isDefault).id, replacement.id);
    assert.ok(liveTaskIds.every(/* 检查每项是否都符合任务、标识条件，以核对删除默认清单后提升替代项且撤销不破坏默认项与任务归属 */ id => data.tasks.some(/* 检查是否存在满足标识条件的数据项，以核对删除默认清单后提升替代项且撤销不破坏默认项与任务归属 */ task => task.id === id)));
    assert.equal(data.tasks.find(/* 查找标识与目标记录一致的数据项，以核对删除默认清单后提升替代项且撤销不破坏默认项与任务归属 */ task => task.id === added.id).listId, replacement.id);
  } finally {
    await store.importSnapshot(before);
    store.dismissToast();
  }
});

test('last-list deletion is refused without changing durable data', /* 验证拒绝删除最后一个清单且不改变持久化状态 */ async () => {
  await reset();
  const before = await browserBackend.snapshotExport();
  try {
    const memory = await browserDatabase.read();
    const keep = memory.lists.find(/* 定位默认标记匹配目标的数据项，以核对拒绝删除最后一个清单且不改变持久化状态 */ list => list.isDefault);
    memory.lists = [keep];
    memory.tasks = memory.tasks.filter(/* 筛选符合清单归属、标识条件的数据项，以核对拒绝删除最后一个清单且不改变持久化状态 */ task => task.listId === keep.id);
    memory.steps = memory.steps.filter(/* 筛选符合任务、标识、任务归属条件的数据项，以核对拒绝删除最后一个清单且不改变持久化状态 */ step => memory.tasks.some(/* 检查是否存在满足标识、任务归属条件的数据项，以核对拒绝删除最后一个清单且不改变持久化状态 */ task => task.id === step.taskId));
    await store.importSnapshot(JSON.stringify({ ...memory, format: 'peoples-todo/snapshot', version: 1 }));
    const saved = await browserDatabase.read();
    await assert.rejects(browserBackend.listDelete(keep.id), /至少保留一个清单/);
    assert.deepEqual(await browserDatabase.read(), saved);
    await store.deleteList(keep.id);
    assert.ok(store.getState().toast.text.includes('至少保留一个清单'));
    assert.equal(store.getState().lists[0].id, keep.id);
  } finally {
    await store.importSnapshot(before);
    store.dismissToast();
  }
});

test('failed default-list deletion keeps the visible list, tasks and default unchanged', /* 验证默认清单删除失败时恢复可见清单及相关状态 */ async () => {
  await reset();
  const before = store.getState();
  const originalDelete = browserBackend.listDelete;
  browserBackend.listDelete = /* 替换browserBackend.listDelete测试桩，在默认清单删除失败时恢复可见清单及相关状态中模拟对应存储或刷新结果 */ async () => { throw new Error('synthetic list deletion failure'); };
  try {
    await store.deleteList(before.lists.find(/* 定位默认标记匹配目标的数据项，以核对默认清单删除失败时恢复可见清单及相关状态 */ list => list.isDefault).id);
    assert.deepEqual(store.getState().lists, before.lists);
    assert.deepEqual(store.getState().tasks, before.tasks);
    assert.equal(store.getState().saveError, before.saveError);
    assert.equal(store.getState().toast.tone, 'danger');
    assert.equal(store.getState().toast.action, undefined);
  } finally {
    browserBackend.listDelete = originalDelete;
    store.dismissToast();
  }
});

test('invalid snapshots cannot replace existing data', /* 验证缺少必要数据或格式不兼容的快照被拒绝，且现有任务数不变 */ async () => {
  await reset();
  const before = await browserBackend.snapshotExport();
  await assert.rejects(browserBackend.snapshotImport('{"format":"peoples-todo/snapshot","version":1,"lists":[]}'));
  await assert.rejects(browserBackend.snapshotImport('{"format":"peoples-todo/unrelated","version":1}'));
  assert.equal(await browserBackend.snapshotExport().then(/* 解析导出快照并提取任务数，供拒绝导入后与原任务数比较 */ (json) => JSON.parse(json).tasks.length), JSON.parse(before).tasks.length);
});

test('Planned includes tasks with a reminder and no due date', /* 验证计划视图和计数包含仅设置提醒的任务 */ async () => {
  await reset();
  const task = store.addTask({ title: '提醒但无截止日' });
  store.setReminder(task.id, `${todayISO()}T10:00`);
  const state = store.getState();
  const planned = tasksForView(state, { kind: 'planned' });
  assert.ok(planned.some(/* 检查是否存在满足标识条件的数据项，以核对计划视图和计数包含仅设置提醒的任务 */ (candidate) => candidate.id === task.id));
  assert.ok(bucketPlanned(planned).find(/* 定位键匹配目标的数据项，以核对计划视图和计数包含仅设置提醒的任务 */ (bucket) => bucket.key === 'today').tasks.some(/* 检查是否存在满足标识条件的数据项，以核对计划视图和计数包含仅设置提醒的任务 */ (candidate) => candidate.id === task.id));
  assert.equal(countsOf(state).planned, planned.length);
});

test('due date changes preserve an independently scheduled reminder', /* 验证截止日变更不会清除独立设置的提醒时间 */ async () => {
  await reset();
  store.setReminder('t-1', '2026-11-25T08:30');
  store.setDueDate('t-1', '2026-11-27');
  assert.equal(store.getState().tasks.find(/* 查找标识与目标记录一致的数据项，以核对截止日变更不会清除独立设置的提醒时间 */ (task) => task.id === 't-1').reminderAt, '2026-11-25T08:30');
  store.setDueDate('t-1', null);
  assert.equal(store.getState().tasks.find(/* 查找标识与目标记录一致的数据项，以核对截止日变更不会清除独立设置的提醒时间 */ (task) => task.id === 't-1').reminderAt, '2026-11-25T08:30');
});

test('step mutations advance both in-memory and persisted task timestamps', /* 验证新增步骤推进内存与持久化任务时间戳，随后删除测试步骤 */ async () => {
  await reset();
  const before = store.getState().tasks.find(/* 按任务标识取得新增步骤前的时间戳基线 */ (task) => task.id === 't-3').updatedAt;
  const step = store.addStep('t-3', '回归测试步骤');
  assert.ok(Date.parse(store.getState().tasks.find(/* 按任务标识取得新增步骤后的内存时间戳 */ (task) => task.id === 't-3').updatedAt) > Date.parse(before));
  assert.ok(Date.parse((await browserBackend.bootstrap()).tasks.find(/* 按任务标识取得新增步骤后的持久化时间戳 */ (task) => task.id === 't-3').updatedAt) > Date.parse(before));
  store.deleteStep('t-3', step.id);
});

test('completing an undone repeating occurrence does not create duplicate successors', /* 验证重复任务撤销完成后再次完成只生成一个后继项 */ async () => {
  await reset();
  const task = store.addTask({ title: 'repeat regression', dueDate: '2026-11-24' });
  store.setRepeat(task.id, { kind: 'daily', interval: 1 });
  store.addStep(task.id, '第一步');
  store.toggleComplete(task.id);
  store.toggleComplete(task.id);
  await store.toggleComplete(task.id);
  const successors = store.getState().tasks.filter(/* 筛选符合重复系列标识、标识条件的数据项，以核对重复任务撤销完成后再次完成只生成一个后继项 */ (candidate) => candidate.seriesId === task.id);
  assert.equal(successors.length, 1);
  assert.equal(stepsOf(store.getState(), successors[0].id).length, 1);
  await store.toggleComplete(successors[0].id);
  store.toggleComplete(task.id);
  await store.toggleComplete(task.id);
  const series = store.getState().tasks.filter(/* 筛选符合重复系列标识、标识条件的数据项，以核对重复任务撤销完成后再次完成只生成一个后继项 */ (candidate) => candidate.seriesId === task.id);
  assert.equal(series.length, 2);
  assert.equal(series.filter(/* 筛选符合截止日期条件的数据项，以核对重复任务撤销完成后再次完成只生成一个后继项 */ (candidate) => candidate.dueDate === '2026-11-25').length, 1);
});

test('failed repeating completion leaves both UI and storage unchanged, and retry commits task and steps together', /* 验证重复任务完成写入失败保持界面与存储不变且重试成组提交 */ async () => {
  await reset();
  const task = store.addTask({ title: 'atomic completion', dueDate: '2026-11-26' });
  store.setRepeat(task.id, { kind: 'daily', interval: 1 });
  store.addStep(task.id, 'copy only after commit');
  await store.waitForWrites();
  const before = await browserDatabase.read();
  const put = IDBObjectStore.prototype.put;
  const log = console.error;
  try {
    console.error = /* 暂时屏蔽重复任务完成写入失败保持界面与存储不变且重试成组提交触发的预期错误日志，避免测试输出干扰 */ () => {};
    IDBObjectStore.prototype.put = /* 替换IDBObjectStore.prototype.put测试桩，在重复任务完成写入失败保持界面与存储不变且重试成组提交中模拟对应存储或刷新结果 */ () => { throw new DOMException('Synthetic quota failure', 'QuotaExceededError'); };
    await store.toggleComplete(task.id);
  } finally { IDBObjectStore.prototype.put = put; console.error = log; }
  assert.deepEqual(await browserDatabase.read(), before);
  assert.equal(store.getState().tasks.find(/* 查找标识与目标记录一致的数据项，以核对重复任务完成写入失败保持界面与存储不变且重试成组提交 */ row => row.id === task.id).completedAt, null);
  assert.equal(store.getState().tasks.filter(/* 筛选符合重复系列标识、标识条件的数据项，以核对重复任务完成写入失败保持界面与存储不变且重试成组提交 */ row => row.seriesId === task.id).length, 0);
  assert.equal(store.getState().toast.tone, 'danger');
  assert.equal(store.getState().saveError, null);
  await store.toggleComplete(task.id);
  const saved = await browserBackend.bootstrap();
  const next = saved.tasks.find(/* 定位重复系列标识、标识匹配目标的数据项，以核对重复任务完成写入失败保持界面与存储不变且重试成组提交 */ row => row.seriesId === task.id);
  assert.ok(saved.tasks.find(/* 查找标识与目标记录一致的数据项，以核对重复任务完成写入失败保持界面与存储不变且重试成组提交 */ row => row.id === task.id).completedAt);
  assert.equal(next.dueDate, '2026-11-27');
  assert.equal(saved.steps.filter(/* 筛选符合任务归属、标识条件的数据项，以核对重复任务完成写入失败保持界面与存储不变且重试成组提交 */ row => row.taskId === next.id).length, 1);
});

test('concurrent completion reads current fields and steps and generates only one successor', /* 验证并发完成读取最新任务字段和步骤且只创建一个后继项 */ async () => {
  await reset();
  const task = store.addTask({ title: 'old title', dueDate: '2026-11-26' });
  store.setRepeat(task.id, { kind: 'daily', interval: 1 });
  await store.waitForWrites();
  await browserDatabase.run(/* 更新持久层任务标题和备注并插入步骤，为并发完成读取最新内容准备数据 */ m => {
    const row = m.tasks.find(/* 查找标识与目标记录一致的数据项，以核对并发完成读取最新任务字段和步骤且只创建一个后继项 */ row => row.id === task.id);
    row.title = 'new title from another connection';
    row.note = 'new note';
    m.steps.push({ id: crypto.randomUUID(), taskId: row.id, title: 'new step', completedAt: null, sortOrder: 1, createdAt: row.createdAt });
  });
  await Promise.all([store.toggleComplete(task.id), browserBackend.taskSetCompleted(task.id, true, '2026-11-26')]);
  const saved = await browserBackend.bootstrap();
  const next = saved.tasks.filter(/* 筛选符合重复系列标识、标识条件的数据项，以核对并发完成读取最新任务字段和步骤且只创建一个后继项 */ row => row.seriesId === task.id);
  assert.equal(next.length, 1);
  assert.equal(next[0].title, 'new title from another connection');
  assert.equal(next[0].note, 'new note');
  assert.equal(saved.steps.find(/* 定位任务归属、标识匹配目标的数据项，以核对并发完成读取最新任务字段和步骤且只创建一个后继项 */ row => row.taskId === next[0].id).title, 'new step');
});

test('stale list edits preserve unrelated fields and cannot revive a deleted list', /* 验证过期清单编辑保留远端无关字段且不复活已删除清单 */ async () => {
  await reset();
  const list = store.createList('original name');
  await store.waitForWrites();
  await browserBackend.listPut({ ...list, name: 'remote name', color: 'blue' }, list);
  await browserBackend.listPut({ ...list, emoji: '🌳', isDefault: true }, list);
  const current = (await browserBackend.bootstrap()).lists.find(/* 查找标识与目标记录一致的数据项，以核对过期清单编辑保留远端无关字段且不复活已删除清单 */ row => row.id === list.id);
  assert.equal(current.name, 'remote name');
  assert.equal(current.color, 'blue');
  assert.equal(current.emoji, '🌳');
  assert.equal(current.isDefault, false);
  await browserBackend.listDelete(list.id);
  await assert.rejects(browserBackend.listPut({ ...list, name: 'stale rename' }, list), /已被删除/);
  await assert.rejects(browserBackend.listPut(list), /已被删除/);
  assert.equal((await browserBackend.bootstrap()).lists.some(/* 检查是否存在满足标识条件的数据项，以核对过期清单编辑保留远端无关字段且不复活已删除清单 */ row => row.id === list.id), false);
});

test('paper is an independent theme and preserves the selected classical accent', /* 验证纸张主题与强调色独立保存 */ async () => {
  await reset();
  store.setAccent('tianqing');
  store.setTheme('paper');
  assert.equal(store.themeMode(), 'paper');
  assert.equal(store.accentName(), 'tianqing');
  store.setAccent('cinnabar');
  assert.equal(store.themeMode(), 'paper');
  await store.refreshFromBackend();
  assert.equal(store.themeMode(), 'paper');
  assert.equal(store.accentName(), 'cinnabar');
  store.setTheme('light');
  assert.equal(store.accentName(), 'cinnabar');
});

test('legacy paper accent becomes a persisted paper theme', /* 验证旧版纸张强调色迁移为纸张主题并持久化 */ async () => {
  await reset();
  await browserBackend.settingsPut('theme', 'light');
  await browserBackend.settingsPut('accent', 'paper');
  await store.refreshFromBackend();
  assert.equal(store.themeMode(), 'paper');
  assert.equal(store.accentName(), 'people');
  const data = await browserBackend.bootstrap();
  assert.equal(data.settings.theme, 'paper');
  assert.equal(data.settings.accent, 'people');
});

test('legacy blue accent becomes tianqing without changing theme', /* 验证旧版蓝色强调色迁移为天青且不改变主题 */ async () => {
  await reset();
  await browserBackend.settingsPut('theme', 'dark');
  await browserBackend.settingsPut('accent', 'fluent');
  await store.refreshFromBackend();
  assert.equal(store.themeMode(), 'dark');
  assert.equal(store.accentName(), 'tianqing');
  assert.equal((await browserBackend.bootstrap()).settings.accent, 'tianqing');
});

test('import restores sort/completed preferences and clears stale navigation', /* 验证导入备份恢复排序及已完成项偏好并清除旧导航 */ async () => {
  await reset();
  const snapshot = JSON.parse(await browserBackend.snapshotExport());
  snapshot.settings['ui.sort'] = '{"myday":"alpha"}';
  snapshot.settings['ui.completedOpen'] = '{"myday":true}';
  store.setSelected(['t-1']);
  store.openSearch('stale');
  await store.importSnapshot(JSON.stringify(snapshot));
  assert.equal(store.getState().sortBy.myday, 'alpha');
  assert.equal(store.getState().completedOpen.myday, true);
  assert.equal(store.getState().searchQuery, '');
  assert.deepEqual(store.getState().selected, []);
  store.dismissToast();
});

test('undo after a refresh restores steps before the next step edit', /* 验证刷新后撤销任务删除先恢复步骤再接受后续编辑 */ async () => {
  await reset();
  const task = store.addTask({ title: 'undo with steps' });
  store.addStep(task.id, 'first');
  store.addStep(task.id, 'second');
  store.deleteTasks([task.id]);
  const undo = store.getState().toast.action.run;
  await store.refreshFromBackend();
  assert.equal(stepsOf(store.getState(), task.id).length, 0);
  await undo();
  assert.deepEqual(stepsOf(store.getState(), task.id).map(/* 把集合项转换为需要核对的标题信息，以核对刷新后撤销任务删除先恢复步骤再接受后续编辑 */ (step) => step.title), ['first', 'second']);
  store.addStep(task.id, 'third');
  await store.refreshFromBackend();
  assert.deepEqual(stepsOf(store.getState(), task.id).map(/* 把集合项转换为需要核对的标题信息，以核对刷新后撤销任务删除先恢复步骤再接受后续编辑 */ (step) => step.title), ['first', 'second', 'third']);
  store.dismissToast();
});

test('list undo restores complete data with a newer clock and keeps earlier deletions', /* 验证撤销清单删除使用较新时间戳并保留此前删除项 */ async () => {
  await reset();
  const list = store.createList('undo list');
  const live = store.addTask({ title: 'live task', listId: list.id });
  const deleted = store.addTask({ title: 'previously deleted', listId: list.id });
  store.addStep(live.id, 'preserved step');
  store.deleteTasks([deleted.id]);
  await store.deleteList(list.id);
  const undo = store.getState().toast.action.run;
  await store.refreshFromBackend();
  const tombstone = (await browserDatabase.read()).lists.find(/* 查找标识与目标记录一致的数据项，以核对撤销清单删除使用较新时间戳并保留此前删除项 */ (item) => item.id === list.id);
  await undo();
  const state = store.getState();
  const restored = state.lists.find(/* 查找标识与目标记录一致的数据项，以核对撤销清单删除使用较新时间戳并保留此前删除项 */ (item) => item.id === list.id);
  assert.ok(Date.parse(restored.updatedAt) > Date.parse(tombstone.updatedAt));
  assert.equal(state.tasks.find(/* 查找标识与目标记录一致的数据项，以核对撤销清单删除使用较新时间戳并保留此前删除项 */ (task) => task.id === live.id).updatedAt, restored.updatedAt);
  assert.equal(state.tasks.some(/* 检查是否存在满足标识条件的数据项，以核对撤销清单删除使用较新时间戳并保留此前删除项 */ (task) => task.id === deleted.id), false);
  assert.equal(stepsOf(state, live.id)[0].title, 'preserved step');
  store.addStep(live.id, 'new step');
  await store.refreshFromBackend();
  assert.equal(stepsOf(store.getState(), live.id).length, 2);
  store.dismissToast();
});

test('undo waits for the deletion to finish before restoring the task', /* 验证撤销任务等待删除提交后才执行恢复 */ async () => {
  await reset();
  const task = store.addTask({ title: 'delayed deletion' });
  const gate = Promise.withResolvers();
  const originalDelete = browserBackend.taskDelete;
  const originalRestore = browserBackend.taskRestore;
  let restores = 0;
  browserBackend.taskDelete = /* 替换browserBackend.taskDelete测试桩，在撤销任务等待删除提交后才执行恢复中模拟对应存储或刷新结果 */ async (id) => { await gate.promise; await originalDelete(id); };
  browserBackend.taskRestore = /* 替换browserBackend.taskRestore测试桩，在撤销任务等待删除提交后才执行恢复中模拟对应存储或刷新结果 */ async (id) => { restores++; await originalRestore(id); };
  try {
    store.deleteTasks([task.id]);
    const restoring = store.getState().toast.action.run();
    await Promise.resolve();
    assert.equal(restores, 0);
    gate.resolve();
    await restoring;
    assert.equal(restores, 1);
    assert.ok(store.getState().tasks.some(/* 检查是否存在满足标识条件的数据项，以核对撤销任务等待删除提交后才执行恢复 */ (item) => item.id === task.id));
  } finally {
    gate.resolve();
    browserBackend.taskDelete = originalDelete;
    browserBackend.taskRestore = originalRestore;
    store.dismissToast();
  }
});

test('a stale star edit preserves remote title, note and due date', /* 验证过期的重要标记编辑保留远端标题备注和截止日 */ async () => {
  await reset();
  const task = store.addTask({ title: 'old title' });
  const remote = { ...task, title: 'remote title', note: 'remote note', dueDate: '2027-01-01', updatedAt: '2099-01-01T00:00:00.000Z' };
  await browserBackend.taskPut(remote);
  store.toggleImportant(task.id);
  await store.refreshFromBackend();
  const saved = store.getState().tasks.find(/* 查找标识与目标记录一致的数据项，以核对过期的重要标记编辑保留远端标题备注和截止日 */ (item) => item.id === task.id);
  assert.equal(saved.title, remote.title);
  assert.equal(saved.note, remote.note);
  assert.equal(saved.dueDate, remote.dueDate);
  assert.equal(saved.isImportant, true);
  assert.ok(Date.parse(saved.updatedAt) > Date.parse(remote.updatedAt));
  store.setDueDate(task.id, null);
  await store.refreshFromBackend();
  assert.equal(store.getState().tasks.find(/* 查找标识与目标记录一致的数据项，以核对过期的重要标记编辑保留远端标题备注和截止日 */ (item) => item.id === task.id).dueDate, null);
});

test('batch edits preserve remote content and cannot revive a deleted task', /* 验证批量编辑保留远端内容且不能复活已删除任务 */ async () => {
  await reset();
  const a = store.addTask({ title: 'batch A' });
  const b = store.addTask({ title: 'batch B' });
  await browserBackend.taskPut({ ...a, title: 'remote A' });
  await browserBackend.taskPut({ ...b, note: 'remote B' });
  store.addToMyDay([a.id, b.id]);
  await store.refreshFromBackend();
  assert.equal(store.getState().tasks.find(/* 查找标识与目标记录一致的数据项，以核对批量编辑保留远端内容且不能复活已删除任务 */ (task) => task.id === a.id).title, 'remote A');
  assert.equal(store.getState().tasks.find(/* 查找标识与目标记录一致的数据项，以核对批量编辑保留远端内容且不能复活已删除任务 */ (task) => task.id === b.id).note, 'remote B');
  await browserBackend.taskDelete(a.id);
  await assert.rejects(browserBackend.taskPut({ ...a, isImportant: true }, a));
  assert.equal((await browserBackend.bootstrap()).tasks.some(/* 检查是否存在满足标识条件的数据项，以核对批量编辑保留远端内容且不能复活已删除任务 */ (task) => task.id === a.id), false);
});

test('refresh discards a snapshot taken before a local edit finished', /* 验证刷新丢弃本地编辑前取得的过期快照 */ async () => {
  await reset();
  const task = store.addTask({ title: 'snapshot race' });
  const original = browserBackend.bootstrap;
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  let reads = 0;
  browserBackend.bootstrap = /* 替换browserBackend.bootstrap测试桩，在刷新丢弃本地编辑前取得的过期快照中模拟对应存储或刷新结果 */ async () => {
    const snapshot = await original();
    if (++reads === 1) { entered.resolve(); await release.promise; }
    return snapshot;
  };
  try {
    const refresh = store.refreshFromBackend();
    await entered.promise;
    store.setNote(task.id, 'saved during refresh');
    release.resolve();
    await refresh;
    assert.ok(reads >= 2);
    assert.equal(store.getState().tasks.find(/* 查找标识与目标记录一致的数据项，以核对刷新丢弃本地编辑前取得的过期快照 */ (item) => item.id === task.id).note, 'saved during refresh');
  } finally {
    release.resolve();
    browserBackend.bootstrap = original;
  }
});

test('refresh waits for pending persistence before replacing optimistic data', /* 验证刷新等待未完成持久化后才替换乐观状态 */ async () => {
  await reset();
  const task = store.addTask({ title: 'pending edit' });
  const original = browserBackend.taskPut;
  const release = Promise.withResolvers();
  browserBackend.taskPut = /* 暂停任务持久化写入，供用例验证刷新会等待写入完成 */ async (...args) => { await release.promise; await original(...args); };
  try {
    store.setTitle(task.id, 'new title');
    let refreshed = false;
    const refresh = store.refreshFromBackend().then(/* 在异步操作完成后记录或核对其结果，确保刷新时序符合当前场景 */ () => { refreshed = true; });
    await new Promise(/* 等待零延时定时器，让用例随后检查刷新是否仍在等待写入 */ (resolve) => setTimeout(resolve, 0));
    assert.equal(refreshed, false);
    assert.equal(store.getState().tasks.find(/* 查找标识与目标记录一致的数据项，以核对刷新等待未完成持久化后才替换乐观状态 */ (item) => item.id === task.id).title, 'new title');
    release.resolve();
    await refresh;
    assert.equal(store.getState().tasks.find(/* 查找标识与目标记录一致的数据项，以核对刷新等待未完成持久化后才替换乐观状态 */ (item) => item.id === task.id).title, 'new title');
  } finally {
    release.resolve();
    browserBackend.taskPut = original;
  }
});

test('saving sync settings awaits persistence, rolls back errors and persists off', /* 验证保存同步设置等待写入、失败回滚并支持关闭配置 */ async () => {
  await reset();
  const enabled = JSON.stringify({ provider: 'github', repo: 'example/project' });
  const disabled = JSON.stringify({ provider: 'off' });
  await store.saveSetting('pwa.sync', enabled);
  const original = browserBackend.settingsPut;
  const gate = Promise.withResolvers();
  browserBackend.settingsPut = /* 替换browserBackend.settingsPut测试桩，在保存同步设置等待写入、失败回滚并支持关闭配置中模拟对应存储或刷新结果 */ async () => { await gate.promise; throw new Error('synthetic write failure'); };
  try {
    let settled = false;
    const saving = store.saveSetting('pwa.sync', disabled);
    void saving.then(/* 记录设置保存成功时已结束等待 */ () => { settled = true; }, /* 记录设置保存失败时已结束等待 */ () => { settled = true; });
    await Promise.resolve();
    assert.equal(settled, false);
    const rejected = assert.rejects(saving, /synthetic write failure/);
    gate.resolve();
    await rejected;
    assert.equal(store.getState().settings['pwa.sync'], enabled);
    assert.equal((await browserBackend.bootstrap()).settings['pwa.sync'], enabled);
  } finally {
    gate.resolve();
    browserBackend.settingsPut = original;
  }
  await store.saveSetting('pwa.sync', disabled);
  await store.refreshFromBackend();
  assert.equal(JSON.parse(store.getState().settings['pwa.sync']).provider, 'off');
});

test('completion is durable before the exit animation while the visible row waits for it', /* 验证完成状态先持久化而可见行等待退出动画 */ async () => {
  await reset();
  const task = store.getState().tasks.find(/* 定位完成标记、删除标记、repeatRule匹配目标的数据项，以核对完成状态先持久化而可见行等待退出动画 */ row => !row.completedAt && !row.deletedAt && !row.repeatRule);
  assert.ok(task);
  const entered = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const completing = store.toggleComplete(task.id, /* 模拟任务完成后的退出动画回调，并按用例需要检查或暂停可见行状态 */ async () => {
    try {
      assert.ok((await browserBackend.bootstrap()).tasks.find(/* 查找标识与目标记录一致的数据项，以核对完成状态先持久化而可见行等待退出动画 */ row => row.id === task.id).completedAt);
      assert.equal(store.getState().tasks.find(/* 查找标识与目标记录一致的数据项，以核对完成状态先持久化而可见行等待退出动画 */ row => row.id === task.id).completedAt, null);
      entered.resolve();
      await finish.promise;
    } catch (error) { entered.reject(error); throw error; }
  });
  try {
    await entered.promise;
    assert.equal(store.getState().tasks.find(/* 查找标识与目标记录一致的数据项，以核对完成状态先持久化而可见行等待退出动画 */ row => row.id === task.id).completedAt, null);
  } finally { finish.resolve(); }
  await completing;
  assert.ok(store.getState().tasks.find(/* 查找标识与目标记录一致的数据项，以核对完成状态先持久化而可见行等待退出动画 */ row => row.id === task.id).completedAt);
});

test('a failed completion never starts its exit animation or removes the task', /* 验证完成保存失败不启动退出动画也不移除任务 */ async () => {
  await reset();
  const task = store.getState().tasks.find(/* 定位完成标记、删除标记、repeatRule匹配目标的数据项，以核对完成保存失败不启动退出动画也不移除任务 */ row => !row.completedAt && !row.deletedAt && !row.repeatRule);
  assert.ok(task);
  const original = browserBackend.taskSetCompleted;
  let animated = false;
  browserBackend.taskSetCompleted = /* 替换browserBackend.taskSetCompleted测试桩，在完成保存失败不启动退出动画也不移除任务中模拟对应存储或刷新结果 */ async () => { throw new Error('synthetic completion failure'); };
  try { await store.toggleComplete(task.id, /* 记录动画回调是否被调用，供保存失败后断言未调用 */ async () => { animated = true; }); }
  finally { browserBackend.taskSetCompleted = original; }
  assert.equal(animated, false);
  assert.equal(store.getState().tasks.find(/* 查找标识与目标记录一致的数据项，以核对完成保存失败不启动退出动画也不移除任务 */ row => row.id === task.id).completedAt, null);
  assert.equal((await browserBackend.bootstrap()).tasks.find(/* 查找标识与目标记录一致的数据项，以核对完成保存失败不启动退出动画也不移除任务 */ row => row.id === task.id).completedAt, null);
});

test('animation failure cannot turn a committed completion into a failed save', /* 验证动画异常后任务仍保持已完成并已持久化 */ async () => {
  await reset();
  const task = store.getState().tasks.find(/* 选择未完成、未删除且无重复规则的任务，用于验证动画异常后的完成状态 */ row => !row.completedAt && !row.deletedAt && !row.repeatRule);
  assert.ok(task);
  await store.toggleComplete(task.id, /* 抛出动画异常，供用例检查已提交的完成状态仍保留 */ async () => { throw new Error('synthetic animation cancellation'); });
  assert.ok(store.getState().tasks.find(/* 按任务标识检查动画异常后内存仍为已完成 */ row => row.id === task.id).completedAt);
  assert.ok((await browserBackend.bootstrap()).tasks.find(/* 按任务标识检查动画异常后持久层仍为已完成 */ row => row.id === task.id).completedAt);
});

test('one task animation does not delay saving another task', /* 验证一项任务的动画等待不阻塞另一项任务保存 */ async () => {
  await reset();
  const first = store.getState().tasks.find(/* 定位完成标记、删除标记、repeatRule匹配目标的数据项，以核对一项任务的动画等待不阻塞另一项任务保存 */ row => !row.completedAt && !row.deletedAt && !row.repeatRule);
  assert.ok(first);
  const second = { ...first, id: 'completion-motion-second', title: 'Second synthetic task' };
  await browserBackend.taskPut(second);
  await store.refreshFromBackend();
  const entered = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const a = store.toggleComplete(first.id, /* 模拟任务完成后的退出动画回调，并按用例需要检查或暂停可见行状态 */ async () => { entered.resolve(); await finish.promise; });
  await entered.promise;
  const b = store.toggleComplete(second.id);
  let timer;
  try {
    await Promise.race([b, new Promise(/* 安排一秒超时拒绝，供第二项完成操作与超时竞争，并保存计时器供清理 */ (_, reject) => { timer = setTimeout(/* 超时仍未完成第二项保存时拒绝竞争中的 Promise，使测试失败 */ () => reject(new Error('Second save waited for the first animation')), 1000); })]);
    assert.ok((await browserBackend.bootstrap()).tasks.find(/* 查找标识与目标记录一致的数据项，以核对一项任务的动画等待不阻塞另一项任务保存 */ row => row.id === second.id).completedAt);
    assert.equal(store.getState().tasks.find(/* 查找标识与目标记录一致的数据项，以核对一项任务的动画等待不阻塞另一项任务保存 */ row => row.id === first.id).completedAt, null);
  } finally { clearTimeout(timer); finish.resolve(); await Promise.allSettled([a, b]); }
});

test('undoing the same task during its exit presentation preserves intent order', /* 验证退出展示期间撤销同一任务仍按用户意图顺序提交 */ async () => {
  await reset();
  const task = store.getState().tasks.find(/* 定位完成标记、删除标记、repeatRule匹配目标的数据项，以核对退出展示期间撤销同一任务仍按用户意图顺序提交 */ row => !row.completedAt && !row.deletedAt && !row.repeatRule);
  assert.ok(task);
  const entered = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const completing = store.toggleComplete(task.id, /* 模拟任务完成后的退出动画回调，并按用例需要检查或暂停可见行状态 */ async () => { entered.resolve(); await finish.promise; });
  await entered.promise;
  const undoing = store.toggleComplete(task.id);
  finish.resolve();
  await Promise.all([completing, undoing]);
  assert.equal(store.getState().tasks.find(/* 查找标识与目标记录一致的数据项，以核对退出展示期间撤销同一任务仍按用户意图顺序提交 */ row => row.id === task.id).completedAt, null);
  assert.equal((await browserBackend.bootstrap()).tasks.find(/* 查找标识与目标记录一致的数据项，以核对退出展示期间撤销同一任务仍按用户意图顺序提交 */ row => row.id === task.id).completedAt, null);
});
