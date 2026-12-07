import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import { clearState, createInitialState, getState, setState, subscribe } from '../src/data/state/appState.ts';
import { createSelectorSnapshot } from '../src/data/state/selectorSnapshot.ts';
import { equalTaskRowState, taskRowState } from '../src/data/selectors.ts';

beforeEach(/* 在每个用例开始前重置共享状态，隔离测试影响 */ () => clearState());

/** 建立指定任务行的缓存选择器快照 */
function rowSnapshot(id = 'a', listId = 'list-a', showList = true) {
  return createSelectorSnapshot(getState, /* 把应用状态投影为所测任务行或提示快照，供缓存及相等性规则核对 */ state => taskRowState(state, id, listId, showList), equalTaskRowState);
}

/** 订阅状态并统计选择器快照身份变化次数 */
function observe(getSnapshot) {
  let value = getSnapshot();
  let changes = 0;
  const unsubscribe = subscribe(/* 在状态发布时重新读取当前快照，只统计快照身份实际变化的通知 */ () => {
    const next = getSnapshot();
    if (!Object.is(value, next)) changes++;
    value = next;
  });
  return { /** 返回订阅期间观察到的快照身份变化次数 */ get changes() { return changes; }, unsubscribe };
}

test('an allocating selector returns the same cached snapshot on repeated reads', /* 验证分配新对象的选择器重复读取仍复用缓存快照 */ () => {
  let reads = 0;
  const snapshot = createSelectorSnapshot(getState, /* 把应用状态投影为所测任务行或提示快照，供缓存及相等性规则核对 */ state => {
    reads++;
    return { selected: state.selected.length };
  });
  const first = snapshot();
  for (let index = 0; index < 20; index++) assert.equal(snapshot(), first);
  assert.equal(reads, 1, 'getSnapshot must not allocate on each React consistency check');
});

test('custom equality preserves identity across unrelated source snapshots', /* 验证自定义相等比较使无关源状态变更不替换快照身份 */ () => {
  let reads = 0;
  const snapshot = createSelectorSnapshot(getState, /* 把应用状态投影为所测任务行或提示快照，供缓存及相等性规则核对 */ state => {
    reads++;
    return [state.detailId];
  }, /* 比较两个候选快照中本用例关注的字段，决定是否保留旧快照对象身份 */ (a, b) => a[0] === b[0]);
  const first = snapshot();
  setState({ toast: { id: 'toast', text: 'saved' } });
  assert.equal(snapshot(), first);
  assert.equal(snapshot(), first);
  assert.equal(reads, 2);
  setState({ detailId: 'a' });
  const changed = snapshot();
  assert.notEqual(changed, first);
  assert.deepEqual(changed, ['a']);
  assert.equal(snapshot(), changed);
});

test('toast and other task selections/focus/details do not change a row snapshot', /* 验证提示消息及其他任务焦点变化不影响当前行快照 */ () => {
  const snapshot = rowSnapshot();
  const first = snapshot();
  const observed = observe(snapshot);
  try {
    setState({ toast: { id: 'toast', text: 'saved' } });
    setState({ selected: ['b'], focusId: 'b', detailId: 'b' });
    setState({ selected: ['b', 'c'], focusId: 'c', detailId: 'c' });
    setState({ tasks: [{ id: 'b', title: 'changed elsewhere' }] });
    setState({ steps: [{ id: 'step-b', taskId: 'b', title: 'unrelated' }] });
    setState({ attachments: [{ id: 'attachment-b', taskId: 'b' }] });
    assert.equal(snapshot(), first);
    assert.equal(observed.changes, 0);
  } finally { observed.unsubscribe(); }
});

test('selection, focus and detail changes affect only their matching rows', /* 验证选择、焦点和详情变化只通知对应任务行 */ () => {
  const a = observe(rowSnapshot('a'));
  const b = observe(rowSnapshot('b'));
  const c = observe(rowSnapshot('c'));
  try {
    setState({ selected: ['a'] });
    assert.deepEqual([a.changes, b.changes, c.changes], [1, 0, 0]);
    setState({ selected: ['a', 'b'] });
    assert.deepEqual([a.changes, b.changes, c.changes], [1, 1, 0]);
    setState({ focusId: 'b', detailId: 'b' });
    assert.deepEqual([a.changes, b.changes, c.changes], [1, 2, 0]);
    setState({ focusId: 'a', detailId: 'a' });
    assert.deepEqual([a.changes, b.changes, c.changes], [2, 3, 0]);
  } finally { a.unsubscribe(); b.unsubscribe(); c.unsubscribe(); }
});

test('search snippets track only the current row steps', /* 验证搜索摘要仅随当前行步骤变化 */ () => {
  setState({ view: { kind: 'search', query: 'needle' }, steps: [
    { id: 'a-step', taskId: 'a', title: 'needle in this task' },
    { id: 'b-step', taskId: 'b', title: 'other task' },
  ] });
  const snapshot = rowSnapshot();
  const first = snapshot();
  assert.equal(first.stepText, 'needle in this task');
  setState({ steps: getState().steps.map(/* 把集合项转换为需要核对的任务归属、step信息，以核对搜索摘要仅随当前行步骤变化 */ step => step.taskId === 'b' ? { ...step, title: 'changed elsewhere' } : step) });
  assert.equal(snapshot(), first);
  setState({ steps: getState().steps.map(/* 把集合项转换为需要核对的任务归属、step信息，以核对搜索摘要仅随当前行步骤变化 */ step => step.taskId === 'a' ? { ...step, title: 'updated needle' } : step) });
  assert.equal(snapshot().stepText, 'updated needle');
  assert.notEqual(snapshot(), first);
  setState({ view: { kind: 'myday' } });
  const outsideSearch = snapshot();
  setState({ steps: [] });
  assert.equal(snapshot(), outsideSearch);
});

test('row metadata updates on own attachments/list and language, not unrelated lists', /* 验证行元数据响应本行清单、附件和语言而忽略无关清单 */ () => {
  setState({ lists: [{ id: 'list-a', name: 'A' }, { id: 'list-b', name: 'B' }] });
  const snapshot = rowSnapshot();
  const hiddenList = rowSnapshot('a', 'list-a', false);
  const first = snapshot();
  const hiddenFirst = hiddenList();
  setState({ lists: getState().lists.map(/* 把集合项转换为需要核对的标识、list信息，以核对行元数据响应本行清单、附件和语言而忽略无关清单 */ list => list.id === 'list-b' ? { ...list, name: 'Renamed B' } : list) });
  assert.equal(snapshot(), first);
  setState({ lists: getState().lists.map(/* 把集合项转换为需要核对的标识、list信息，以核对行元数据响应本行清单、附件和语言而忽略无关清单 */ list => list.id === 'list-a' ? { ...list, name: 'Renamed A' } : list) });
  assert.equal(snapshot().list.name, 'Renamed A');
  assert.notEqual(snapshot(), first);
  assert.equal(hiddenList(), hiddenFirst);
  setState({ attachments: [{ id: 'attachment-a', taskId: 'a' }] });
  assert.equal(snapshot().attachCount, 1);
  const beforeLanguage = snapshot();
  setState({ settings: { language: 'en-US' } });
  assert.notEqual(snapshot(), beforeLanguage);
  assert.equal(snapshot().language, 'en-US');
});

test('toast snapshot stays stable during task changes and changes on dismissal', /* 验证任务变化期间提示快照稳定且关闭提示时更新 */ () => {
  const snapshot = createSelectorSnapshot(getState, /* 把应用状态投影为所测任务行或提示快照，供缓存及相等性规则核对 */ state => state.toast);
  const toast = { id: 'toast', text: 'saved' };
  setState({ toast });
  const observed = observe(snapshot);
  try {
    setState({ selected: ['a'], tasks: [{ id: 'a', title: 'changed' }] });
    assert.equal(snapshot(), toast);
    assert.equal(observed.changes, 0);
    setState({ toast: null });
    assert.equal(snapshot(), null);
    assert.equal(observed.changes, 1);
  } finally { observed.unsubscribe(); }
});

test('no-op patches keep the state identity and subscribers can unsubscribe', /* 验证空操作保留状态对象且取消订阅可重复调用 */ () => {
  let calls = 0;
  const unsubscribe = subscribe(/* 在状态发布时重新读取当前快照，只统计快照身份实际变化的通知 */ () => calls++);
  const first = getState();
  setState({});
  setState({ toast: first.toast, tasks: first.tasks });
  assert.equal(getState(), first);
  assert.equal(calls, 0);
  setState({ detailId: 'a' });
  assert.equal(calls, 1);
  unsubscribe();
  unsubscribe();
  setState({ detailId: 'b' });
  assert.equal(calls, 1);
});

test('clear publishes fresh empty containers and invalidates row and toast snapshots', /* 验证清空状态会发布新的空容器并使行与提示快照失效 */ () => {
  setState({ selected: ['a'], toast: { id: 'toast', text: 'private content' } });
  const row = rowSnapshot();
  const toast = createSelectorSnapshot(getState, /* 把应用状态投影为所测任务行或提示快照，供缓存及相等性规则核对 */ state => state.toast);
  const before = row();
  assert.ok(toast());
  clearState();
  assert.notEqual(row(), before);
  assert.equal(row().selected, false);
  assert.equal(toast(), null);
  const first = getState();
  clearState();
  assert.deepEqual(getState(), createInitialState());
  for (const key of ['tasks', 'steps', 'settings', 'selected', 'attachments']) {
    assert.notEqual(getState()[key], first[key], `${key} cannot be shared between cleared sessions`);
  }
});

test('selector failures do not cache an invalid source snapshot and can be retried', /* 验证选择器异常不缓存无效快照且后续可重试 */ () => {
  let fail = false;
  const snapshot = createSelectorSnapshot(getState, /* 把应用状态投影为所测任务行或提示快照，供缓存及相等性规则核对 */ state => {
    if (fail) throw new Error('selector failed');
    return state.detailId;
  });
  assert.equal(snapshot(), null);
  setState({ detailId: 'a' });
  fail = true;
  assert.throws(snapshot, /selector failed/);
  fail = false;
  assert.equal(snapshot(), 'a');
});

test('default equality handles undefined and NaN snapshots', /* 验证默认相等比较正确处理 undefined 和 NaN */ () => {
  let source = { value: undefined };
  const snapshot = createSelectorSnapshot(/* 提供可替换的源状态快照，供默认相等比较的 undefined 与 NaN 用例使用 */ () => source, /* 把应用状态投影为所测任务行或提示快照，供缓存及相等性规则核对 */ state => state.value);
  assert.equal(snapshot(), undefined);
  assert.equal(snapshot(), undefined);
  source = { value: NaN };
  assert.ok(Number.isNaN(snapshot()));
  source = { value: NaN };
  assert.ok(Object.is(snapshot(), snapshot()));
});
