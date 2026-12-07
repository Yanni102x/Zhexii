import assert from 'node:assert/strict';
import { test } from 'node:test';
import { clearState, getState, setState, subscribe } from '../src/data/state/appState.ts';
import { addStep, updateStep, deleteStep, reorderSteps, waitForWrites, backend } from '../src/data/store.ts';

const stamp = '2026-12-04T00:00:00.000Z';
/** 构造用于步骤操作测试的已完成合成任务 */
function completedTask() {
  return {
    id: 'task', listId: 'list', title: 'Synthetic completed task', note: '',
    isImportant: false, dueDate: null, reminderAt: null, repeatRule: null,
    myDayDate: null, myDayOrder: 0, completedAt: stamp, seriesId: null,
    sortOrder: 1, flagSource: null, createdAt: stamp, updatedAt: stamp, deletedAt: null,
  };
}

// Stub every persistence entry these actions may call. No database or user data is opened.
test('adding a step reopens the local parent in one publication and one steps write', /* 验证新增步骤在一次状态发布和一次步骤写入中重新打开父任务 */ async () => {
  const previousReplace = backend.stepsReplace;
  const previousPut = backend.taskPut;
  const writes = [];
  let taskWrites = 0;
  /** 作为安全默认清理器取消状态订阅 */
  let unsubscribe = () => {};
  backend.stepsReplace = /* 记录新增步骤在一次状态发布和一次步骤写入中重新打开父任务对步骤替换接口的调用次数，确保步骤持久化使用单一后端入口 */ async (taskId, steps) => { writes.push({ taskId, steps }); };
  backend.taskPut = /* 统计新增步骤在一次状态发布和一次步骤写入中重新打开父任务中独立任务写入是否被误触发，验证步骤变更仍与后端事务绑定 */ async () => { taskWrites++; };
  try {
    clearState();
    setState({ tasks: [completedTask()] });
    const publications = [];
    unsubscribe = subscribe(/* 在状态发布时重新读取当前快照，只统计快照身份实际变化的通知 */ () => publications.push(getState()));
    const step = addStep('task', 'New step');
    assert.equal(publications.length, 1);
    assert.equal(publications[0].tasks[0].completedAt, null);
    assert.equal(publications[0].steps[0], step);
    assert.equal(getState().tasks[0].completedAt, null);
    assert.ok(Date.parse(getState().tasks[0].updatedAt) > Date.parse(stamp));
    assert.equal(getState().steps[0], step);
    await waitForWrites();
    assert.equal(writes.length, 1);
    assert.equal(writes[0].taskId, 'task');
    assert.deepEqual(writes[0].steps, [step]);
    assert.equal(taskWrites, 0, 'reopening belongs to the backend steps transaction');
  } finally {
    unsubscribe();
    backend.stepsReplace = previousReplace;
    backend.taskPut = previousPut;
    clearState();
  }
});

test('editing, reordering and removing existing steps keep the parent completed', /* 验证编辑、排序和删除既有步骤不会重新打开已完成父任务 */ async () => {
  const previousReplace = backend.stepsReplace;
  const previousPut = backend.taskPut;
  let writes = 0;
  let taskWrites = 0;
  backend.stepsReplace = /* 记录编辑、排序和删除既有步骤不会重新打开已完成父任务对步骤替换接口的调用次数，确保步骤持久化使用单一后端入口 */ async () => { writes++; };
  backend.taskPut = /* 统计编辑、排序和删除既有步骤不会重新打开已完成父任务中独立任务写入是否被误触发，验证步骤变更仍与后端事务绑定 */ async () => { taskWrites++; };
  try {
    clearState();
    setState({ tasks: [completedTask()], steps: [
      { id: 'first', taskId: 'task', title: 'First', completedAt: null, sortOrder: 1, createdAt: stamp },
      { id: 'second', taskId: 'task', title: 'Second', completedAt: null, sortOrder: 2, createdAt: stamp },
    ] });
    updateStep('task', 'first', { title: 'Renamed' });
    assert.equal(getState().tasks[0].completedAt, stamp);
    reorderSteps('task', ['second', 'first']);
    assert.equal(getState().tasks[0].completedAt, stamp);
    deleteStep('task', 'first');
    assert.equal(getState().tasks[0].completedAt, stamp);
    await waitForWrites();
    assert.equal(writes, 3);
    assert.equal(taskWrites, 0);
  } finally {
    backend.stepsReplace = previousReplace;
    backend.taskPut = previousPut;
    clearState();
  }
});
