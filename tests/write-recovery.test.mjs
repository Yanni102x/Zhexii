import test from 'node:test';
import assert from 'node:assert/strict';
import { WriteRecovery } from '../src/data/writeRecovery.ts';

/** 创建可由测试显式释放的 Promise，不使用墙上时钟等待。 */
function deferred() {
  let resolve;
  const promise = new Promise(/* 暴露完成信号供测试控制写入时序。 */ done => { resolve = done; });
  return { promise, resolve };
}

/** 让 Promise 回调有机会推进至异步等待点。 */
async function tick() { await new Promise(/* 使用下一事件循环推进异步队列。 */ resolve => setImmediate(resolve)); }

/** 记录单次失败；错误不会因其他写入成功而消失。 */
test('write recovery retains failures independently of other successful writes', async () => {
  const queue = new WriteRecovery(/* 此测试只检查内部快照。 */ () => {});
  await assert.rejects(queue.run(/* 模拟持久化失败。 */ async () => { throw new Error('first'); }, { label: '任务', retry: /* 后续恢复成功。 */ async () => {} }), /first/);
  await queue.run(/* 无关写入成功。 */ async () => {});
  assert.equal(queue.snapshot().length, 1);
  assert.equal(queue.pending.size, 0);
  await queue.retry();
  assert.equal(queue.snapshot().length, 0);
});

/** 重复重试共享同一任务，新编辑在恢复请求之后才发出并成为最终持久化值。 */
test('write recovery defers newer edits and merges repeated retry clicks', async () => {
  const queue = new WriteRecovery(/* 此测试只检查调用时序。 */ () => {});
  const gate = deferred();
  let persisted = 'before';
  let started = 0;
  await assert.rejects(queue.run(/* 制造初始失败。 */ async () => { throw new Error('failed'); }, { label: '任务', retry: /* 模拟耗时的旧恢复写入。 */ async () => { started++; await gate.promise; persisted = 'recovered'; } }));
  const retry = queue.retry();
  assert.equal(queue.retry(), retry);
  await tick();
  let newStarted = false;
  const newer = queue.run(/* 最新编辑应在旧恢复写入之后提交。 */ async () => { newStarted = true; persisted = 'newest'; });
  assert.equal(newStarted, false);
  gate.resolve();
  await Promise.all([retry, newer]);
  assert.equal(started, 1);
  assert.equal(persisted, 'newest');
  assert.equal(queue.snapshot().length, 0);
});

/** 一项恢复失败不会阻止另一项；再次失败保留原编号及最新错误。 */
test('write recovery preserves partial failures without duplicating entries', async () => {
  const queue = new WriteRecovery(/* 此测试检查失败列表。 */ () => {});
  await assert.rejects(queue.run(/* 第一项保存失败。 */ async () => { throw new Error('initial'); }, { label: '第一项', retry: /* 第一项仍然失败。 */ async () => { throw new Error('still failing'); } }));
  await assert.rejects(queue.run(/* 第二项保存失败。 */ async () => { throw new Error('second'); }, { label: '第二项', retry: /* 第二项可成功恢复。 */ async () => {} }));
  const id = queue.snapshot()[0].id;
  await queue.retry();
  assert.equal(queue.snapshot().length, 1);
  assert.equal(queue.snapshot()[0].id, id);
  assert.match(String(queue.snapshot()[0].error), /still failing/);
});

/** 没有安全恢复动作的操作不能被默认清错或重放。 */
test('write recovery does not replay unknown operations', async () => {
  const queue = new WriteRecovery(/* 不需要发布状态。 */ () => {});
  await assert.rejects(queue.run(/* 模拟无法自动恢复的失败。 */ async () => { throw new Error('review required'); }));
  await queue.retry();
  assert.equal(queue.snapshot().length, 1);
  queue.reset();
  assert.equal(queue.snapshot().length, 0);
});

/** 同步异常与 Promise 拒绝走同样的失败记录逻辑。 */
test('write recovery records synchronous write errors', async () => {
  const queue = new WriteRecovery(/* 不需要发布状态。 */ () => {});
  await assert.rejects(queue.run(/* 模拟请求在返回 Promise 前抛错。 */ () => { throw new Error('sync'); }), /sync/);
  assert.equal(queue.snapshot().length, 1);
});

/** 不需保留草稿的操作失败后只通知调用者，不生成虚假的未保存项。 */
test('write recovery excludes operations that did not change memory', async () => {
  const queue = new WriteRecovery(/* 不需要发布状态。 */ () => {});
  await assert.rejects(queue.run(/* 非乐观写入失败。 */ async () => { throw new Error('no draft'); }, undefined, false));
  assert.equal(queue.snapshot().length, 0);
});

/** 替换数据集后，尚未执行的旧排队请求失效，旧恢复不会发布新失败。 */
test('write recovery invalidates deferred writes after a dataset reset', async () => {
  const queue = new WriteRecovery(/* 不需要发布状态。 */ () => {});
  const gate = deferred();
  await assert.rejects(queue.run(/* 制造可恢复失败。 */ async () => { throw new Error('initial'); }, { label: '任务', retry: /* 保持恢复屏障，供测试执行重置。 */ async () => { await gate.promise; } }));
  const retry = queue.retry();
  await tick();
  let called = false;
  const queued = queue.run(/* 旧排队请求不得写入新数据集。 */ async () => { called = true; });
  const rejected = assert.rejects(queued, /数据集已替换/);
  queue.reset();
  gate.resolve();
  await Promise.all([retry, rejected]);
  assert.equal(called, false);
  assert.equal(queue.snapshot().length, 0);
});

/** 请求已经进入异步等待时，调用方可在真正写入前用 assertCurrent 拒绝旧数据集意图。 */
test('write recovery invalidates an already started operation after its await', /* 检查运行中而非仅排队中的代次边界。 */ async () => {
  const queue = new WriteRecovery(/* 通过内部快照检查不会发布旧失败。 */ () => {});
  const entered = deferred(); const release = deferred();
  let effects = 0;
  const job = queue.run(/* 等待之后必须重新校验，再执行不可撤回的副作用。 */ async assertCurrent => {
    entered.resolve(); await release.promise; assertCurrent(); effects++;
  });
  await entered.promise;
  queue.reset(); release.resolve();
  await assert.rejects(job, /数据集已替换/);
  assert.equal(effects, 0);
  assert.equal(queue.pending.size, 0);
  assert.equal(queue.snapshot().length, 0);
});

/** 恢复闭包收到独立的代次检查，reset 后不能进行第二阶段写入或复活旧失败。 */
test('write recovery retry callback rejects a second phase after reset', /* 模拟先读取或保存步骤，再准备写父任务。 */ async () => {
  const queue = new WriteRecovery(/* 公开快照应与内部失败集合一致。 */ () => {});
  const entered = deferred(); const release = deferred();
  let secondPhase = 0;
  await assert.rejects(queue.run(/* 制造需要恢复的原提交失败。 */ async () => { throw new Error('initial'); }, {
    label: '步骤',
    retry: /* 第一阶段可结束，但旧代次不得继续第二阶段。 */ async assertCurrent => { entered.resolve(); await release.promise; assertCurrent(); secondPhase++; },
  }));
  const retrying = queue.retry();
  await entered.promise;
  queue.reset(); release.resolve();
  await retrying;
  assert.equal(secondPhase, 0);
  assert.equal(queue.snapshot().length, 0);
  await queue.run(/* 新代次仍能正常执行，不被旧恢复屏障锁住。 */ async () => { secondPhase++; });
  assert.equal(secondPhase, 1);
});
