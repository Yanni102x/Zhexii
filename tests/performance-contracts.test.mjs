import 'fake-indexeddb/auto';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import path from 'node:path';
import { BrowserDatabase, browserDatabase, validateBrowserMemory } from '../src/data/browserDatabase.ts';
import { browserBackend } from '../src/data/backendBrowser.ts';
import { portableSnapshot } from '../src/data/privacy.ts';
import { tasksForView, completedForView, sortTasks, countsOf } from '../src/data/selectors.ts';
import { createInitialState } from '../src/data/state/appState.ts';
import { outputPath, prepareFixture, summarize } from '../scripts/benchmark-data.mjs';

globalThis.localStorage = {
  getItem: /** 让测试始终读取空的旧版存储，避免访问真实数据。 */ () => null,
  removeItem: /** 测试不持有旧版存储数据。 */ () => {},
};

test('performance statistics preserve nearest-rank tail and do not mutate raw samples', /** 验证汇总算法的中位数、最近秩尾部和输入不变性。 */ () => {
  const raw = [4, 1, 20, 2];
  assert.deepEqual(summarize(raw), { n: 4, medianMs: 3, p95Ms: 20, minMs: 1, maxMs: 20 });
  assert.deepEqual(raw, [4, 1, 20, 2]);
  assert.throws(/* 拒绝没有真实测量值的样本集合。 */ () => summarize([]));
  assert.throws(/* 拒绝无法比较的无穷耗时。 */ () => summarize([Infinity]));
  const root = path.resolve('performance-fixtures');
  assert.equal(outputPath('sample.json', root), path.join(root, 'sample.json'));
  assert.throws(/* 拒绝逃逸到显式性能目录以外的输出。 */ () => outputPath('../outside.json', root));
  assert.throws(/* 没有显式绝对输出目录时拒绝写入。 */ () => outputPath('sample.json', ''));
});

test('schema6 generator maps explicitly to browser portable v1 with active relation fidelity', /** 验证千项和万项输入的墓碑、重复规则、附件及便携快照契约。 */ () => {
  for (const size of [1000, 10000]) {
    const fixture = prepareFixture(size);
    assert.equal(fixture.contract.deletedTasks, Math.floor(size / 17));
    assert.equal(fixture.contract.attachmentMetadata, size / 20);
    assert.ok(fixture.contract.repeatTasks > 0);
    assert.equal(fixture.portable.version, 1);
    assert.equal(fixture.portable.tasks.length, size - Math.floor(size / 17));
    assert.ok(fixture.source.steps.some(/* 保证数据含已删除任务的步骤，检验过滤路径确实被覆盖。 */ step => fixture.source.tasks.find(
      /* 定位步骤所属的任务。 */ task => task.id === step.taskId).deletedAt));
    assert.equal(fixture.portable.attachments, undefined);
    assert.equal(validateBrowserMemory(fixture.memory, true).syncState.attachments.length, size / 20);
    assert.throws(/* 证明 schema6 不能冒充浏览器支持的快照版本。 */ () => portableSnapshot({ ...fixture.portable, version: 6 }), /不是支持/);
    const first = fixture.contract;
    assert.deepEqual(prepareFixture(size).contract, first);
  }
});

test('real backend imports active data, persists bulk edits and retains full database metadata separately', /** 验证实际后端导入、步骤、重复规则与批量持久化，并检查完整低层数据库。 */ async t => {
  const fixture = prepareFixture(1000);
  const full = new BrowserDatabase('performance-contract-full');
  t.after(/* 只关闭本测试的内存连接。 */ async () => { await full.close(); await browserDatabase.close(); });
  await full.run(/* 将含墓碑和同步附件元数据的完整合成数据写入独立数据库。 */ memory => Object.assign(memory, fixture.memory));
  const stored = await full.read();
  assert.equal(stored.tasks.length, 1000);
  assert.equal(stored.syncState.attachments.length, 50);
  assert.equal(stored.tasks.filter(/* 检查软删除记录仍被保留。 */ task => task.deletedAt).length, 58);
  await browserBackend.snapshotImport(fixture.payload);
  const boot = await browserBackend.bootstrap();
  assert.equal(boot.tasks.length, fixture.contract.activeTasks);
  assert.equal(boot.steps.length, fixture.contract.activeSteps);
  assert.equal(boot.attachments.length, 0);
  assert.deepEqual(boot.tasks.map(/* 比较重复规则在导入后原样保留。 */ task => task.repeatRule), fixture.portable.tasks.map(
    /* 提取便携快照中的对应重复规则。 */ task => task.repeatRule));
  const before = boot.tasks.slice(0, 100);
  await browserBackend.tasksPut(before.map(/* 为一百项分别修改标题。 */ task => ({ ...task, title: `已验证 ${task.id}` })), before);
  const saved = await browserDatabase.read();
  for (const task of before) assert.equal(saved.tasks.find(/* 检查每个ID的持久标题。 */ value => value.id === task.id).title, `已验证 ${task.id}`);
  assert.equal(saved.tasks.length, fixture.contract.activeTasks);
});

test('real selectors cover step hits, misses and exclude deleted tasks in aggregate counts', /** 验证测量工作负载确实经过步骤扫描且保持选择器语义。 */ () => {
  const fixture = prepareFixture(1000);
  const state = { ...createInitialState(), ...fixture.source };
  const stepHit = tasksForView(state, { kind: 'search', query: '合成步骤' });
  assert.ok(stepHit.length > 0);
  for (const task of stepHit) {
    assert.equal(task.deletedAt, null); assert.equal(task.completedAt, null);
    assert.ok(fixture.source.steps.some(/* 验证每个步骤命中项都有对应步骤。 */ step => step.taskId === task.id));
  }
  assert.equal(tasksForView(state, { kind: 'search', query: '不存在的词' }).length, 0);
  const counts = countsOf(state);
  assert.equal(Object.values(counts.byList).reduce(/* 累加各清单的未完成数量。 */ (sum, value) => sum + value, 0),
    fixture.source.tasks.filter(/* 独立计算未删除且未完成的任务数量。 */ task => !task.deletedAt && !task.completedAt).length);
});

/** 按优化前逐任务扫描语义计算搜索结果，独立于产品匹配器实现。 */
function referenceSearch(state, query, completed) {
  const normalized = query.trim().toLowerCase();
  const rows = state.tasks.filter(/* 独立核对删除、完成、标题、备注及步骤命中规则。 */ task => !task.deletedAt && !!task.completedAt === completed && normalized && (
    task.title.toLowerCase().includes(normalized) || task.note.toLowerCase().includes(normalized) || state.steps.some(
      /* 保留优化前的逐任务步骤判断以作为语义对照。 */ step => step.taskId === task.id && step.title.toLowerCase().includes(normalized))));
  return completed ? rows.sort(/* 已完成结果仍按完成时间倒序，保留相同时间的稳定顺序。 */ (a, b) => b.completedAt.localeCompare(a.completedAt)) : sortTasks(rows, state.sortBy.search ?? 'manual');
}

test('search optimization matches previous semantics across text, status, sort modes and refreshed steps', /** 用独立旧算法核对搜索语义，且每次调用都读取新步骤。 */ () => {
  const fixture = prepareFixture(1000);
  const tasks = structuredClone(fixture.source.tasks);
  tasks[1].title = 'Alpha 中文标题'; tasks[2].note = 'MixedCASE 备注测试';
  const steps = structuredClone(fixture.source.steps);
  steps[0].title = 'STEP Match 中文';
  const state = { ...createInitialState(), ...fixture.source, tasks, steps };
  const original = structuredClone({ tasks, steps });
  for (const mode of ['manual', 'due', 'added', 'alpha', 'important']) {
    state.sortBy = { search: mode };
    for (const query of ['', '   ', ' alpha ', 'MIXEDcase', '备注测试', 'step match', '中文', '合成任务', '合成步骤', '不存在的词']) {
      const view = { kind: 'search', query };
      assert.deepEqual(tasksForView(state, view), referenceSearch(state, query, false), `active ${mode} ${query}`);
      assert.deepEqual(completedForView(state, view), referenceSearch(state, query, true), `completed ${mode} ${query}`);
    }
  }
  assert.deepEqual({ tasks, steps }, original);
  const parent = tasks.find(/* 选择一个活动未完成任务验证步骤修改后不读取陈旧集合。 */ task => !task.deletedAt && !task.completedAt);
  const query = '刚修改的步骤';
  assert.equal(tasksForView(state, { kind: 'search', query }).length, 0);
  state.steps.push({ ...steps[0], id: 'new-step-reference', taskId: parent.id, title: query });
  assert.deepEqual(tasksForView(state, { kind: 'search', query }).map(/* 提取命中任务以核对新步骤立即生效。 */ task => task.id), [parent.id]);
});

test('search scans step titles once per call and skips them for title hits or empty queries', /** 用访问次数约束算法复杂度，避免依赖机器速度的脆弱耗时断言。 */ () => {
  const fixture = prepareFixture(1000);
  let titleReads = 0;
  const steps = fixture.source.steps.map(/* 给步骤标题设置只读计数器以观察扫描次数。 */ step => ({ ...step,
    /** 记录每次步骤标题访问并返回原始文本。 */
    get title() { titleReads++; return step.title; },
  }));
  const state = { ...createInitialState(), ...fixture.source, steps };
  for (const query of ['合成步骤', '不存在的词']) {
    titleReads = 0;
    tasksForView(state, { kind: 'search', query });
    assert.equal(titleReads, steps.length);
    titleReads = 0;
    completedForView(state, { kind: 'search', query });
    assert.equal(titleReads, steps.length);
  }
  for (const query of ['合成任务', '   ']) {
    titleReads = 0;
    tasksForView(state, { kind: 'search', query });
    assert.equal(titleReads, 0);
  }
});
