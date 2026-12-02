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

test('Android uses native storage without enabling desktop window integrations', () => {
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
  getItem: (key) => storage.get(key) ?? null,
  setItem: (key, value) => storage.set(key, value),
};

async function reset() {
  await store.init();
  const data = await browserBackend.bootstrap();
  data.settings.sound = 'off';
  await store.importSnapshot(JSON.stringify({ ...data, format: 'peoples-todo/snapshot', version: 1 }));
  return store.getState();
}

test('fresh profiles default to system theme and keep explicit choices', async () => {
  assert.equal((await browserBackend.bootstrap()).settings.theme, 'system');
  await store.init();
  assert.equal(store.themeMode(), 'system');
  store.setTheme('paper');
  await store.refreshFromBackend();
  assert.equal(store.themeMode(), 'paper');
  store.setTheme('system');
});

test('a refresh already waiting on a failed write preserves unsaved edits for recovery', async () => {
  await reset();
  const original = browserBackend.taskPut;
  let rejectWrite;
  browserBackend.taskPut = () => new Promise((_, reject) => { rejectWrite = reject; });
  const oldError = console.error;
  console.error = () => {};
  try {
    const task = store.addTask({ title: 'unsaved recovery content', myDay: true });
    const refreshing = store.refreshFromBackend();
    rejectWrite(new Error('synthetic storage failure'));
    await refreshing;
    assert.ok(store.getState().saveError);
    assert.ok(store.getState().tasks.some(item => item.id === task.id));
    assert.equal((await browserBackend.bootstrap()).tasks.some(item => item.id === task.id), false);
  } finally {
    console.error = oldError;
    browserBackend.taskPut = original;
    await store.importSnapshot(await browserBackend.snapshotExport());
    store.dismissToast();
  }
});

test('sync location previews use the dedicated directory without duplicate nesting', () => {
  for (const provider of ['folder', 'webdav', 'github', 's3']) {
    assert.equal(syncFilePath({ ...EMPTY_SYNC, provider }), 'PeoplesTodo-Sync/peoples-todo-sync.json');
    assert.equal(syncFilePath({ ...EMPTY_SYNC, provider, path: 'nested/custom.json' }), 'PeoplesTodo-Sync/nested/custom.json');
    assert.equal(syncFilePath({ ...EMPTY_SYNC, provider, path: 'PeoplesTodo-Sync/custom.json' }), 'PeoplesTodo-Sync/custom.json');
  }
  assert.equal(syncFilePath({ ...EMPTY_SYNC, provider: 'webdav', url: 'https://example.invalid/dav/PeoplesTodo-Sync/' }), 'peoples-todo-sync.json');
  assert.equal(syncFilePath({ ...EMPTY_SYNC, provider: 'folder', folderPath: 'D:\\Sync\\PeoplesTodo-Sync\\' }), 'peoples-todo-sync.json');
});

test('locking clears the store and a delayed refresh cannot expose the previous tasks again', async () => {
  await reset();
  const original = browserBackend.bootstrap;
  let resume, started;
  const waiting = new Promise(resolve => { started = resolve; });
  browserBackend.bootstrap = async () => {
    const data = await original();
    started();
    await new Promise(resolve => { resume = resolve; });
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

test('repeat dates respect daily intervals and selected weekdays', () => {
  assert.equal(nextOccurrence({ kind: 'daily', interval: 3 }, '2026-11-24'), '2026-11-27');
  assert.equal(describeRepeat({ kind: 'daily', interval: 3 }), '每 3 天');
  assert.equal(nextOccurrence({ kind: 'weekly', interval: 1, weekdays: [5] }, '2026-11-24'), '2026-11-27');
  assert.equal(nextOccurrence({ kind: 'weekly', interval: 2, weekdays: [1, 3] }, '2026-11-25'), '2026-12-07');
  assert.equal(nextOccurrence({ kind: 'weekly', interval: 2, weekdays: [1, 3] }, '2026-11-23'), '2026-11-25');
  assert.equal(nextOccurrence({ kind: 'daily', interval: 3, endDate: '2026-11-26' }, '2026-11-24'), null);
  assert.equal(nextOccurrence({ kind: 'monthly', interval: 1 }, '2026-01-31'), '2026-02-28');
  assert.equal(nextOccurrence({ kind: 'yearly', interval: 1 }, '2024-02-29'), '2025-02-28');
});

test('repeat parsing rejects unknown kinds and sanitizes invalid values', () => {
  assert.equal(parseRepeat('{"kind":"unknown"}'), null);
  assert.deepEqual(parseRepeat('{"kind":"weekly","interval":2.8,"weekdays":[1,1,3,9,-1]}'), {
    kind: 'weekly', interval: 2, weekdays: [1, 3], endDate: null,
  });
});

test('yesterday unfinished My Day tasks remain available in suggestions', async () => {
  await reset();
  const task = store.addTask({ title: '昨日未完成', myDay: true });
  store.updateTask(task.id, { myDayDate: addDays(todayISO(), -1) });
  assert.ok(myDaySuggestions(store.getState()).some((candidate) => candidate.id === task.id));
});

test('search separates completed results instead of double-counting them', async () => {
  const state = await reset();
  const view = { kind: 'search', query: '备份手机照片' };
  assert.equal(tasksForView(state, view).length, 0);
  assert.equal(completedForView(state, view).length, 1);
});

test('browser bootstrap and snapshot do not revive deleted tasks or orphan steps', async () => {
  await reset();
  await browserBackend.taskDelete('t-3');
  const data = await browserBackend.bootstrap();
  assert.equal(data.tasks.some((task) => task.id === 't-3'), false);
  assert.equal(data.steps.some((step) => step.taskId === 't-3'), false);
  const snapshot = JSON.parse(await browserBackend.snapshotExport());
  assert.equal(snapshot.tasks.some((task) => task.id === 't-3'), false);
  assert.equal(snapshot.steps.some((step) => step.taskId === 't-3'), false);
  await browserBackend.taskRestore('t-3');
});

test('browser deletion protects the default list and hides deleted custom lists', async () => {
  await reset();
  await browserBackend.listDelete('l-tasks');
  assert.ok((await browserBackend.bootstrap()).lists.some((list) => list.id === 'l-tasks'));
  await browserBackend.listDelete('l-work');
  const data = await browserBackend.bootstrap();
  assert.equal(data.lists.some((list) => list.id === 'l-work'), false);
  assert.equal(data.tasks.some((task) => task.listId === 'l-work'), false);
  const raw = (await browserDatabase.read());
  raw.lists.find((list) => list.id === 'l-work').deletedAt = null;
  for (const task of raw.tasks.filter((task) => task.listId === 'l-work')) task.deletedAt = null;
  await browserBackend.snapshotImport(JSON.stringify({ ...raw, format: 'peoples-todo/snapshot', version: 1 }));
});

test('invalid snapshots cannot replace existing data', async () => {
  await reset();
  const before = await browserBackend.snapshotExport();
  await assert.rejects(browserBackend.snapshotImport('{"format":"peoples-todo/snapshot","version":1,"lists":[]}'));
  await assert.rejects(browserBackend.snapshotImport('{"format":"peoples-todo/unrelated","version":1}'));
  assert.equal(await browserBackend.snapshotExport().then((json) => JSON.parse(json).tasks.length), JSON.parse(before).tasks.length);
});

test('Planned includes tasks with a reminder and no due date', async () => {
  await reset();
  const task = store.addTask({ title: '提醒但无截止日' });
  store.setReminder(task.id, `${todayISO()}T10:00`);
  const state = store.getState();
  const planned = tasksForView(state, { kind: 'planned' });
  assert.ok(planned.some((candidate) => candidate.id === task.id));
  assert.ok(bucketPlanned(planned).find((bucket) => bucket.key === 'today').tasks.some((candidate) => candidate.id === task.id));
  assert.equal(countsOf(state).planned, planned.length);
});

test('due date changes preserve an independently scheduled reminder', async () => {
  await reset();
  store.setReminder('t-1', '2026-11-25T08:30');
  store.setDueDate('t-1', '2026-11-27');
  assert.equal(store.getState().tasks.find((task) => task.id === 't-1').reminderAt, '2026-11-25T08:30');
  store.setDueDate('t-1', null);
  assert.equal(store.getState().tasks.find((task) => task.id === 't-1').reminderAt, '2026-11-25T08:30');
});

test('step mutations advance both in-memory and persisted task timestamps', async () => {
  await reset();
  const before = store.getState().tasks.find((task) => task.id === 't-3').updatedAt;
  const step = store.addStep('t-3', '回归测试步骤');
  assert.ok(Date.parse(store.getState().tasks.find((task) => task.id === 't-3').updatedAt) > Date.parse(before));
  assert.ok(Date.parse((await browserBackend.bootstrap()).tasks.find((task) => task.id === 't-3').updatedAt) > Date.parse(before));
  store.deleteStep('t-3', step.id);
});

test('completing an undone repeating occurrence does not create duplicate successors', async () => {
  await reset();
  const task = store.addTask({ title: 'repeat regression', dueDate: '2026-11-24' });
  store.setRepeat(task.id, { kind: 'daily', interval: 1 });
  store.addStep(task.id, '第一步');
  store.toggleComplete(task.id);
  store.toggleComplete(task.id);
  await store.toggleComplete(task.id);
  const successors = store.getState().tasks.filter((candidate) => candidate.seriesId === task.id);
  assert.equal(successors.length, 1);
  assert.equal(stepsOf(store.getState(), successors[0].id).length, 1);
  await store.toggleComplete(successors[0].id);
  store.toggleComplete(task.id);
  await store.toggleComplete(task.id);
  const series = store.getState().tasks.filter((candidate) => candidate.seriesId === task.id);
  assert.equal(series.length, 2);
  assert.equal(series.filter((candidate) => candidate.dueDate === '2026-11-25').length, 1);
});

test('failed repeating completion leaves both UI and storage unchanged, and retry commits task and steps together', async () => {
  await reset();
  const task = store.addTask({ title: 'atomic completion', dueDate: '2026-11-26' });
  store.setRepeat(task.id, { kind: 'daily', interval: 1 });
  store.addStep(task.id, 'copy only after commit');
  await store.waitForWrites();
  const before = await browserDatabase.read();
  const put = IDBObjectStore.prototype.put;
  const log = console.error;
  try {
    console.error = () => {};
    IDBObjectStore.prototype.put = () => { throw new DOMException('Synthetic quota failure', 'QuotaExceededError'); };
    await store.toggleComplete(task.id);
  } finally { IDBObjectStore.prototype.put = put; console.error = log; }
  assert.deepEqual(await browserDatabase.read(), before);
  assert.equal(store.getState().tasks.find(row => row.id === task.id).completedAt, null);
  assert.equal(store.getState().tasks.filter(row => row.seriesId === task.id).length, 0);
  assert.equal(store.getState().toast.tone, 'danger');
  assert.equal(store.getState().saveError, null);
  await store.toggleComplete(task.id);
  const saved = await browserBackend.bootstrap();
  const next = saved.tasks.find(row => row.seriesId === task.id);
  assert.ok(saved.tasks.find(row => row.id === task.id).completedAt);
  assert.equal(next.dueDate, '2026-11-27');
  assert.equal(saved.steps.filter(row => row.taskId === next.id).length, 1);
});

test('concurrent completion reads current fields and steps and generates only one successor', async () => {
  await reset();
  const task = store.addTask({ title: 'old title', dueDate: '2026-11-26' });
  store.setRepeat(task.id, { kind: 'daily', interval: 1 });
  await store.waitForWrites();
  await browserDatabase.run(m => {
    const row = m.tasks.find(row => row.id === task.id);
    row.title = 'new title from another connection';
    row.note = 'new note';
    m.steps.push({ id: crypto.randomUUID(), taskId: row.id, title: 'new step', completedAt: null, sortOrder: 1, createdAt: row.createdAt });
  });
  await Promise.all([store.toggleComplete(task.id), browserBackend.taskSetCompleted(task.id, true, '2026-11-26')]);
  const saved = await browserBackend.bootstrap();
  const next = saved.tasks.filter(row => row.seriesId === task.id);
  assert.equal(next.length, 1);
  assert.equal(next[0].title, 'new title from another connection');
  assert.equal(next[0].note, 'new note');
  assert.equal(saved.steps.find(row => row.taskId === next[0].id).title, 'new step');
});

test('stale list edits preserve unrelated fields and cannot revive a deleted list', async () => {
  await reset();
  const list = store.createList('original name');
  await store.waitForWrites();
  await browserBackend.listPut({ ...list, name: 'remote name', color: 'blue' }, list);
  await browserBackend.listPut({ ...list, emoji: '🌳', isDefault: true }, list);
  const current = (await browserBackend.bootstrap()).lists.find(row => row.id === list.id);
  assert.equal(current.name, 'remote name');
  assert.equal(current.color, 'blue');
  assert.equal(current.emoji, '🌳');
  assert.equal(current.isDefault, false);
  await browserBackend.listDelete(list.id);
  await assert.rejects(browserBackend.listPut({ ...list, name: 'stale rename' }, list), /已被删除/);
  await assert.rejects(browserBackend.listPut(list), /已被删除/);
  assert.equal((await browserBackend.bootstrap()).lists.some(row => row.id === list.id), false);
});

test('paper is an independent theme and preserves the selected classical accent', async () => {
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

test('legacy paper accent becomes a persisted paper theme', async () => {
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

test('legacy blue accent becomes tianqing without changing theme', async () => {
  await reset();
  await browserBackend.settingsPut('theme', 'dark');
  await browserBackend.settingsPut('accent', 'fluent');
  await store.refreshFromBackend();
  assert.equal(store.themeMode(), 'dark');
  assert.equal(store.accentName(), 'tianqing');
  assert.equal((await browserBackend.bootstrap()).settings.accent, 'tianqing');
});

test('import restores sort/completed preferences and clears stale navigation', async () => {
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

test('undo after a refresh restores steps before the next step edit', async () => {
  await reset();
  const task = store.addTask({ title: 'undo with steps' });
  store.addStep(task.id, 'first');
  store.addStep(task.id, 'second');
  store.deleteTasks([task.id]);
  const undo = store.getState().toast.action.run;
  await store.refreshFromBackend();
  assert.equal(stepsOf(store.getState(), task.id).length, 0);
  await undo();
  assert.deepEqual(stepsOf(store.getState(), task.id).map((step) => step.title), ['first', 'second']);
  store.addStep(task.id, 'third');
  await store.refreshFromBackend();
  assert.deepEqual(stepsOf(store.getState(), task.id).map((step) => step.title), ['first', 'second', 'third']);
  store.dismissToast();
});

test('list undo restores complete data with a newer clock and keeps earlier deletions', async () => {
  await reset();
  const list = store.createList('undo list');
  const live = store.addTask({ title: 'live task', listId: list.id });
  const deleted = store.addTask({ title: 'previously deleted', listId: list.id });
  store.addStep(live.id, 'preserved step');
  store.deleteTasks([deleted.id]);
  store.deleteList(list.id);
  const undo = store.getState().toast.action.run;
  await store.refreshFromBackend();
  const tombstone = (await browserDatabase.read()).lists.find((item) => item.id === list.id);
  await undo();
  const state = store.getState();
  const restored = state.lists.find((item) => item.id === list.id);
  assert.ok(Date.parse(restored.updatedAt) > Date.parse(tombstone.updatedAt));
  assert.equal(state.tasks.find((task) => task.id === live.id).updatedAt, restored.updatedAt);
  assert.equal(state.tasks.some((task) => task.id === deleted.id), false);
  assert.equal(stepsOf(state, live.id)[0].title, 'preserved step');
  store.addStep(live.id, 'new step');
  await store.refreshFromBackend();
  assert.equal(stepsOf(store.getState(), live.id).length, 2);
  store.dismissToast();
});

test('undo waits for the deletion to finish before restoring the task', async () => {
  await reset();
  const task = store.addTask({ title: 'delayed deletion' });
  const gate = Promise.withResolvers();
  const originalDelete = browserBackend.taskDelete;
  const originalRestore = browserBackend.taskRestore;
  let restores = 0;
  browserBackend.taskDelete = async (id) => { await gate.promise; await originalDelete(id); };
  browserBackend.taskRestore = async (id) => { restores++; await originalRestore(id); };
  try {
    store.deleteTasks([task.id]);
    const restoring = store.getState().toast.action.run();
    await Promise.resolve();
    assert.equal(restores, 0);
    gate.resolve();
    await restoring;
    assert.equal(restores, 1);
    assert.ok(store.getState().tasks.some((item) => item.id === task.id));
  } finally {
    gate.resolve();
    browserBackend.taskDelete = originalDelete;
    browserBackend.taskRestore = originalRestore;
    store.dismissToast();
  }
});

test('a stale star edit preserves remote title, note and due date', async () => {
  await reset();
  const task = store.addTask({ title: 'old title' });
  const remote = { ...task, title: 'remote title', note: 'remote note', dueDate: '2027-01-01', updatedAt: '2099-01-01T00:00:00.000Z' };
  await browserBackend.taskPut(remote);
  store.toggleImportant(task.id);
  await store.refreshFromBackend();
  const saved = store.getState().tasks.find((item) => item.id === task.id);
  assert.equal(saved.title, remote.title);
  assert.equal(saved.note, remote.note);
  assert.equal(saved.dueDate, remote.dueDate);
  assert.equal(saved.isImportant, true);
  assert.ok(Date.parse(saved.updatedAt) > Date.parse(remote.updatedAt));
  store.setDueDate(task.id, null);
  await store.refreshFromBackend();
  assert.equal(store.getState().tasks.find((item) => item.id === task.id).dueDate, null);
});

test('batch edits preserve remote content and cannot revive a deleted task', async () => {
  await reset();
  const a = store.addTask({ title: 'batch A' });
  const b = store.addTask({ title: 'batch B' });
  await browserBackend.taskPut({ ...a, title: 'remote A' });
  await browserBackend.taskPut({ ...b, note: 'remote B' });
  store.addToMyDay([a.id, b.id]);
  await store.refreshFromBackend();
  assert.equal(store.getState().tasks.find((task) => task.id === a.id).title, 'remote A');
  assert.equal(store.getState().tasks.find((task) => task.id === b.id).note, 'remote B');
  await browserBackend.taskDelete(a.id);
  await assert.rejects(browserBackend.taskPut({ ...a, isImportant: true }, a));
  assert.equal((await browserBackend.bootstrap()).tasks.some((task) => task.id === a.id), false);
});

test('refresh discards a snapshot taken before a local edit finished', async () => {
  await reset();
  const task = store.addTask({ title: 'snapshot race' });
  const original = browserBackend.bootstrap;
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  let reads = 0;
  browserBackend.bootstrap = async () => {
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
    assert.equal(store.getState().tasks.find((item) => item.id === task.id).note, 'saved during refresh');
  } finally {
    release.resolve();
    browserBackend.bootstrap = original;
  }
});

test('refresh waits for pending persistence before replacing optimistic data', async () => {
  await reset();
  const task = store.addTask({ title: 'pending edit' });
  const original = browserBackend.taskPut;
  const release = Promise.withResolvers();
  browserBackend.taskPut = async (...args) => { await release.promise; await original(...args); };
  try {
    store.setTitle(task.id, 'new title');
    let refreshed = false;
    const refresh = store.refreshFromBackend().then(() => { refreshed = true; });
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(refreshed, false);
    assert.equal(store.getState().tasks.find((item) => item.id === task.id).title, 'new title');
    release.resolve();
    await refresh;
    assert.equal(store.getState().tasks.find((item) => item.id === task.id).title, 'new title');
  } finally {
    release.resolve();
    browserBackend.taskPut = original;
  }
});

test('saving sync settings awaits persistence, rolls back errors and persists off', async () => {
  await reset();
  const enabled = JSON.stringify({ provider: 'github', repo: 'example/project' });
  const disabled = JSON.stringify({ provider: 'off' });
  await store.saveSetting('pwa.sync', enabled);
  const original = browserBackend.settingsPut;
  const gate = Promise.withResolvers();
  browserBackend.settingsPut = async () => { await gate.promise; throw new Error('synthetic write failure'); };
  try {
    let settled = false;
    const saving = store.saveSetting('pwa.sync', disabled);
    void saving.then(() => { settled = true; }, () => { settled = true; });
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

test('completion is durable before the exit animation while the visible row waits for it', async () => {
  await reset();
  const task = store.getState().tasks.find(row => !row.completedAt && !row.deletedAt && !row.repeatRule);
  assert.ok(task);
  const entered = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const completing = store.toggleComplete(task.id, async () => {
    try {
      assert.ok((await browserBackend.bootstrap()).tasks.find(row => row.id === task.id).completedAt);
      assert.equal(store.getState().tasks.find(row => row.id === task.id).completedAt, null);
      entered.resolve();
      await finish.promise;
    } catch (error) { entered.reject(error); throw error; }
  });
  try {
    await entered.promise;
    assert.equal(store.getState().tasks.find(row => row.id === task.id).completedAt, null);
  } finally { finish.resolve(); }
  await completing;
  assert.ok(store.getState().tasks.find(row => row.id === task.id).completedAt);
});

test('a failed completion never starts its exit animation or removes the task', async () => {
  await reset();
  const task = store.getState().tasks.find(row => !row.completedAt && !row.deletedAt && !row.repeatRule);
  assert.ok(task);
  const original = browserBackend.taskSetCompleted;
  let animated = false;
  browserBackend.taskSetCompleted = async () => { throw new Error('synthetic completion failure'); };
  try { await store.toggleComplete(task.id, async () => { animated = true; }); }
  finally { browserBackend.taskSetCompleted = original; }
  assert.equal(animated, false);
  assert.equal(store.getState().tasks.find(row => row.id === task.id).completedAt, null);
  assert.equal((await browserBackend.bootstrap()).tasks.find(row => row.id === task.id).completedAt, null);
});

test('animation failure cannot turn a committed completion into a failed save', async () => {
  await reset();
  const task = store.getState().tasks.find(row => !row.completedAt && !row.deletedAt && !row.repeatRule);
  assert.ok(task);
  await store.toggleComplete(task.id, async () => { throw new Error('synthetic animation cancellation'); });
  assert.ok(store.getState().tasks.find(row => row.id === task.id).completedAt);
  assert.ok((await browserBackend.bootstrap()).tasks.find(row => row.id === task.id).completedAt);
});

test('one task animation does not delay saving another task', async () => {
  await reset();
  const first = store.getState().tasks.find(row => !row.completedAt && !row.deletedAt && !row.repeatRule);
  assert.ok(first);
  const second = { ...first, id: 'completion-motion-second', title: 'Second synthetic task' };
  await browserBackend.taskPut(second);
  await store.refreshFromBackend();
  const entered = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const a = store.toggleComplete(first.id, async () => { entered.resolve(); await finish.promise; });
  await entered.promise;
  const b = store.toggleComplete(second.id);
  let timer;
  try {
    await Promise.race([b, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Second save waited for the first animation')), 1000); })]);
    assert.ok((await browserBackend.bootstrap()).tasks.find(row => row.id === second.id).completedAt);
    assert.equal(store.getState().tasks.find(row => row.id === first.id).completedAt, null);
  } finally { clearTimeout(timer); finish.resolve(); await Promise.allSettled([a, b]); }
});

test('undoing the same task during its exit presentation preserves intent order', async () => {
  await reset();
  const task = store.getState().tasks.find(row => !row.completedAt && !row.deletedAt && !row.repeatRule);
  assert.ok(task);
  const entered = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const completing = store.toggleComplete(task.id, async () => { entered.resolve(); await finish.promise; });
  await entered.promise;
  const undoing = store.toggleComplete(task.id);
  finish.resolve();
  await Promise.all([completing, undoing]);
  assert.equal(store.getState().tasks.find(row => row.id === task.id).completedAt, null);
  assert.equal((await browserBackend.bootstrap()).tasks.find(row => row.id === task.id).completedAt, null);
});
