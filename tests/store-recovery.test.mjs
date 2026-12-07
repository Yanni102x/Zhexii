import test from 'node:test';
import assert from 'node:assert/strict';
import * as store from '../src/data/store.ts';
import { setState } from '../src/data/state/appState.ts';
import { createSyntheticBootstrap } from './helpers/synthetic-data.mjs';

/** 用独立内存对象模拟字段合并后端，完全不打开 IndexedDB、SQLite 或用户文件。 */
async function withStore(run) {
  const original = { ...store.backend };
  const error = console.error;
  const env = { data: createSyntheticBootstrap({ taskCount: 4 }), failed: new Set(), failSettings: false, failSteps: false, batchGate: null, calls: [] };
  /** 模拟现有后端仅合并实际修改字段的语义。 */
  const mergeTask = (task, previous) => {
    const existing = env.data.tasks.find(/* 定位后端记录。 */ row => row.id === task.id);
    const next = { ...(existing ?? task) };
    for (const [key, value] of Object.entries(task)) if (!previous || !Object.is(previous[key], value)) next[key] = value;
    env.data.tasks = [...env.data.tasks.filter(/* 用新记录替换同 ID 的旧记录。 */ row => row.id !== task.id), next];
  };
  store.clearBrowserState();
  setState({ status: 'ready', lists: structuredClone(env.data.lists), groups: structuredClone(env.data.groups), tasks: structuredClone(env.data.tasks), steps: structuredClone(env.data.steps), attachments: structuredClone(env.data.attachments), settings: { ...env.data.settings } });
  console.error = /* 合成保存故障由测试断言验证，避免污染输出。 */ () => {};
  Object.assign(store.backend, {
    /** 返回独立快照，确保测试不共享可变后端记录。 */
    bootstrap: async () => structuredClone(env.data),
    /** 模拟普通单任务保存及其故障。 */
    taskPut: async (task, previous) => { env.calls.push({ kind: 'put', id: task.id }); if (env.failed.has(task.id)) throw new Error('synthetic save failure'); mergeTask(task, previous); },
    /** 模拟原子批量保存，任一项失败前不写入。 */
    tasksPut: async (tasks, previous) => {
      env.calls.push({ kind: 'batch', ids: tasks.map(/* 记录本次批次的目标。 */ row => row.id) });
      if (env.batchGate) await env.batchGate;
      if (tasks.some(/* 故障检查先于全部写入。 */ row => env.failed.has(row.id))) throw new Error('synthetic batch failure');
      tasks.forEach(/* 按 ID 对齐旧快照后合并字段。 */ task => mergeTask(task, previous?.find(/* 查找对应任务旧值。 */ row => row.id === task.id)));
    },
    /** 模拟保存设置，不访问真实偏好或同步配置。 */
    settingsPut: async (key, value) => { if (env.failSettings) throw new Error('synthetic setting failure'); env.data.settings[key] = value; },
    /** 模拟真实后端：仅出现新步骤 ID 时重开父任务，删除步骤本身不会重开。 */
    stepsReplace: async (taskId, steps) => {
      env.calls.push({ kind: 'steps', id: taskId });
      if (env.failSteps) throw new Error('synthetic step failure');
      const oldIds = new Set(env.data.steps.filter(/* 只比较当前父任务的旧步骤。 */ row => row.taskId === taskId).map(/* 提取已持久化步骤 ID。 */ row => row.id));
      const parent = env.data.tasks.find(/* 定位需要同步的父任务。 */ row => row.id === taskId);
      assert.ok(parent);
      assert.ok(steps.every(/* 与真实后端一样拒绝跨任务的步骤集合。 */ row => row.taskId === taskId));
      parent.updatedAt = new Date(Math.max(Date.now(), Date.parse(parent.updatedAt) + 1)).toISOString();
      if (steps.some(/* 新步骤触发后端的重开语义。 */ row => !oldIds.has(row.id))) parent.completedAt = null;
      env.data.steps = [...env.data.steps.filter(/* 只替换所属任务步骤。 */ row => row.taskId !== taskId), ...structuredClone(steps)];
    },
    /** 模拟软删除的可见结果，不接触文件。 */
    taskDelete: async id => { env.data.tasks = env.data.tasks.filter(/* 从活动集合删除目标。 */ row => row.id !== id); },
    /** 模拟完成时间与重开事务；重复任务生成由真实后端边界测试核对。 */
    taskSetCompleted: async (id, completed) => {
      env.calls.push({ kind: 'completion', id, completed });
      const task = env.data.tasks.find(/* 找到实际需要持久化的父任务。 */ row => row.id === id);
      assert.ok(task);
      if (!!task.completedAt !== completed) {
        task.updatedAt = new Date(Math.max(Date.now(), Date.parse(task.updatedAt) + 1)).toISOString();
        task.completedAt = completed ? task.updatedAt : null;
      }
      return { task: structuredClone(task), successor: null, steps: [] };
    },
  });
  try { await run(env); }
  finally {
    await store.waitForWrites();
    Object.assign(store.backend, original);
    store.clearBrowserState();
    console.error = error;
  }
}

/** 失败标题只恢复标题字段，不因后来的备注编辑而扩大覆盖后端的字段范围。 */
test('store recovery uses current drafts and preserves unrelated backend fields', async () => withStore(/* 执行字段级恢复场景。 */ async env => {
  const id = env.data.tasks[0].id;
  env.failed.add(id);
  store.setTitle(id, 'unsaved title');
  await store.waitForWrites();
  env.failed.delete(id);
  store.setNote(id, 'later local note');
  await store.waitForWrites();
  assert.equal(store.getState().saveFailures.length, 1);
  env.data.tasks.find(/* 模拟其他窗口修改无关字段。 */ row => row.id === id).note = 'remote note';
  store.dismissToast();
  await store.retryFailedWrites();
  const persisted = env.data.tasks.find(/* 检查后端实际记录。 */ row => row.id === id);
  assert.equal(persisted.title, 'unsaved title');
  assert.equal(persisted.note, 'remote note');
  assert.equal(store.getState().saveError, null);
  assert.equal(store.getState().saveFailures.length, 0);
  await store.refreshFromBackend();
  assert.equal(store.getState().tasks.find(/* 恢复后刷新可读取后端最新值。 */ row => row.id === id).note, 'remote note');
}));

/** 真实 store 中，恢复过程中继续编辑的请求必须最后提交。 */
test('store recovery cannot overwrite a newer edit queued during recovery', async () => withStore(/* 控制恢复请求与新编辑的时序。 */ async env => {
  const id = env.data.tasks[0].id;
  env.failed.add(id);
  store.setTitle(id, 'first failed draft');
  await store.waitForWrites();
  env.failed.clear();
  let release;
  env.batchGate = new Promise(/* 暂停恢复批次，允许测试提交新编辑。 */ resolve => { release = resolve; });
  const recovery = store.retryFailedWrites();
  await new Promise(/* 推进到恢复批次已发出。 */ resolve => setImmediate(resolve));
  store.setTitle(id, 'newest draft');
  assert.equal(store.retryFailedWrites(), recovery);
  release();
  await recovery;
  assert.equal(env.data.tasks.find(/* 最新编辑必须成为持久化结果。 */ row => row.id === id).title, 'newest draft');
  assert.equal(store.getState().saveError, null);
  assert.equal(store.getState().saveRetrying, false);
}));

/** 多个目标分别恢复；部分失败继续保留草稿和拦截，成功项不重复出现。 */
test('store recovery retains only failures that have not recovered', async () => withStore(/* 分两次修复不同目标的故障。 */ async env => {
  const [first, second, unrelated] = env.data.tasks;
  env.failed.add(first.id); env.failed.add(second.id);
  store.setTitle(first.id, 'first'); store.setTitle(second.id, 'second');
  await store.waitForWrites();
  store.setTitle(unrelated.id, 'unrelated success');
  await store.waitForWrites();
  assert.equal(store.getState().saveFailures.length, 2);
  env.failed.delete(first.id);
  await store.retryFailedWrites();
  assert.equal(store.getState().saveFailures.length, 1);
  assert.ok(store.getState().saveError);
  assert.equal(store.getState().tasks.find(/* 失败草稿不能被清除。 */ row => row.id === second.id).title, 'second');
  env.failed.clear();
  await store.retryFailedWrites();
  assert.equal(store.getState().saveError, null);
  assert.equal(env.data.tasks.find(/* 第二次重试成功落盘。 */ row => row.id === second.id).title, 'second');
}));

/** 设置沿用失败回滚语义，重试明确保存当前界面值。 */
test('store recovery respects setting rollback and current preference values', async () => withStore(/* 检查不会恢复用户已看不到的旧设置值。 */ async env => {
  env.failSettings = true;
  await assert.rejects(store.saveSetting('theme', 'dark'));
  assert.equal(store.getState().settings.theme, 'light');
  env.failSettings = false;
  await store.retryFailedWrites();
  assert.equal(env.data.settings.theme, 'light');
  assert.equal(store.getState().saveError, null);
}));

/** 失败的旧步骤请求重试时采用最新集合，保留之后增加的步骤。 */
test('store recovery saves the latest step set without duplicate additions', async () => withStore(/* 先让步骤失败，再正常增加一条。 */ async env => {
  const id = env.data.tasks[0].id;
  env.failSteps = true;
  store.addStep(id, 'first unsaved step');
  await store.waitForWrites();
  env.failSteps = false;
  const latest = store.addStep(id, 'newer step');
  await store.waitForWrites();
  await store.retryFailedWrites();
  assert.equal(env.data.steps.filter(/* 新步骤不能重复创建。 */ row => row.id === latest.id).length, 1);
  assert.equal(env.data.steps.filter(/* 恢复后集合与当前草稿一致。 */ row => row.taskId === id).length, store.getState().steps.filter(/* 当前父任务步骤。 */ row => row.taskId === id).length);
  assert.equal(store.getState().saveError, null);
}));

/** 未恢复的编辑不能被完成事务返回的旧任务快照覆盖。 */
test('store recovery blocks completion while an unsaved draft exists', async () => withStore(/* 验证完成请求在前端屏障前停止。 */ async env => {
  const id = env.data.tasks[0].id;
  env.failed.add(id);
  store.setTitle(id, 'keep this unsaved title');
  await store.waitForWrites();
  await store.toggleComplete(id);
  assert.equal(store.getState().tasks.find(/* 失败草稿仍保留。 */ row => row.id === id).title, 'keep this unsaved title');
  assert.match(store.getState().toast.text, /先恢复/);
  assert.equal(env.calls.filter(/* 未保存草稿必须在后端调用之前挡住完成事务。 */ call => call.kind === 'completion').length, 0);
}));

/** 排序和完成区块使用乐观的独立映射，重试应保存映射当前值而非失败后回滚的 settings 字符串。 */
test('store recovery persists current sort and completed-section maps after settings rollback', /* 验证设置回滚与显示映射的既定语义。 */ async () => withStore(/* 同时制造两类偏好保存失败。 */ async env => {
  env.failSettings = true;
  store.setSortMode('alpha');
  store.toggleCompletedOpen('myday');
  await store.waitForWrites();
  assert.equal(store.getState().settings['ui.sort'], undefined);
  assert.equal(store.getState().settings['ui.completedOpen'], undefined);
  assert.equal(store.getState().sortBy.myday, 'alpha');
  assert.equal(store.getState().completedOpen.myday, true);
  assert.equal(store.getState().saveFailures.length, 2);
  env.failSettings = false;
  await store.retryFailedWrites();
  assert.deepEqual(JSON.parse(env.data.settings['ui.sort']), { myday: 'alpha' });
  assert.deepEqual(JSON.parse(env.data.settings['ui.completedOpen']), { myday: true });
  assert.equal(store.getState().settings['ui.sort'], env.data.settings['ui.sort']);
  assert.equal(store.getState().settings['ui.completedOpen'], env.data.settings['ui.completedOpen']);
  assert.equal(store.getState().saveFailures.length, 0);
}));

/** 较早设置失败不能回滚后来已成功选择的值；恢复应使用用户现在看见的偏好。 */
test('store recovery ignores a late settings rollback when a newer value succeeded', /* 用异步门控制两个设置请求的完成顺序。 */ async () => withStore(/* 旧请求最后失败，新请求先成功。 */ async env => {
  let release;
  const gate = new Promise(/* 暂停第一次设置，使第二次有机会先完成。 */ resolve => { release = resolve; });
  const settingsPut = store.backend.settingsPut;
  store.backend.settingsPut = /* 只让旧的 dark 请求延迟失败。 */ async (key, value) => {
    if (value === 'dark') { await gate; throw new Error('late old setting failure'); }
    return settingsPut(key, value);
  };
  const older = assert.rejects(store.saveSetting('theme', 'dark'), /late old setting failure/);
  try { await store.saveSetting('theme', 'paper'); }
  finally { release(); }
  await older;
  assert.equal(store.getState().settings.theme, 'paper');
  assert.equal(env.data.settings.theme, 'paper');
  await store.retryFailedWrites();
  assert.equal(env.data.settings.theme, 'paper');
  assert.equal(store.getState().saveFailures.length, 0);
}));
