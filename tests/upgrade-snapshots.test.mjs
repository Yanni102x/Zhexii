import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, writeFile, symlink } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { compareUpgradeSnapshots, readEvidenceJson, MAX_EVIDENCE_BYTES } from '../scripts/compare-upgrade-snapshots.mjs';
import { createSyntheticBootstrap, syntheticAttachmentBytes } from './helpers/synthetic-data.mjs';

/** 把生成器数据装进证据包，附件内容只来自内存合成字节，不访问用户文件。 */
function evidence(contract = 'synthetic-storage-v6', seed = 20261206) {
  const snapshot = createSyntheticBootstrap({ taskCount: 70, seed });
  for (const attachment of snapshot.attachments) attachment.deletedAt = null;
  // 显式投影真实读取契约；不能把生成器包含的软删除行冒充 bootstrap。
  if (contract !== 'synthetic-storage-v6') {
    snapshot.tasks = snapshot.tasks.filter(/** 原生启动与导出只返回活动任务。 */ row => row.deletedAt === null);
    const ids = new Set(snapshot.tasks.map(/** 建立活动父任务集合。 */ row => row.id));
    snapshot.steps = snapshot.steps.filter(/** 原生步骤读取要求父任务活动。 */ row => ids.has(row.taskId));
    snapshot.attachments = snapshot.attachments.filter(/** 原生附件读取要求父任务活动。 */ row => ids.has(row.taskId));
  }
  const entries = snapshot.attachments.map(/** 为每个合成原件建立可独立核对的字节与摘要清单。 */ row => {
    const bytes = Buffer.from(syntheticAttachmentBytes(row));
    return { ...row, sha256: createHash('sha256').update(bytes).digest('hex'), bytesBase64: bytes.toString('base64') };
  });
  let captured = snapshot;
  if (contract === 'windows-json-export-v6') {
    const { schemaVersion, dbPath: _dbPath, attachments: _attachments, ...data } = snapshot;
    captured = { format: 'peoples-todo/snapshot', version: schemaVersion, exportedAt: '2026-12-06T00:00:00Z', ...data };
  }
  return { schema: 1, contract, snapshot: captured, attachmentInventory: { schema: 1, entries } };
}

/** 为一次变异生成两份独立证据并返回差异报告。 */
function changed(mutate) {
  const before = evidence();
  const after = structuredClone(before);
  mutate(after);
  return compareUpgradeSnapshots(before, after);
}

/** 确认传入变异在校验或比较时失败，不允许无声放行。 */
function rejected(mutate) {
  const before = evidence();
  const after = structuredClone(before);
  mutate(after);
  assert.throws(/** 在纯内存中校验损坏证据。 */ () => compareUpgradeSnapshots(before, after));
}

/** 同种子身份与完整数据确定，数组顺序不影响按 ID 比较，不同种子不能冒充保留。 */
test('deterministic identities survive reordering and reject replacement', () => {
  const before = evidence();
  assert.deepEqual(before, evidence());
  const after = structuredClone(before);
  for (const table of ['tasks', 'steps', 'lists', 'groups', 'attachments']) after.snapshot[table].reverse();
  after.attachmentInventory.entries.reverse();
  assert.equal(compareUpgradeSnapshots(before, after).ok, true);
  const large = evidence();
  const thousand = createSyntheticBootstrap({ taskCount: 1000 });
  large.snapshot = thousand;
  large.attachmentInventory.entries = thousand.attachments.map(/** 为千任务规模的附件生成独立原件清单。 */ row => {
    const bytes = Buffer.from(syntheticAttachmentBytes(row));
    return { ...row, deletedAt: null, sha256: createHash('sha256').update(bytes).digest('hex'), bytesBase64: bytes.toString('base64') };
  });
  assert.equal(compareUpgradeSnapshots(large, structuredClone(large)).ok, true);
  const report = compareUpgradeSnapshots(before, evidence('synthetic-storage-v6', 1));
  assert.equal(report.ok, false);
  assert.ok(report.differences.some(/** 检查相同数量无法掩盖实体替换。 */ path => path.at(-1) === '$identity'));
});

/** 原生 bootstrap 与 export 各按真实契约比较，导出不能伪造附件元数据字段。 */
test('native bootstrap and JSON export retain separate visibility contracts', () => {
  for (const contract of ['windows-bootstrap-v6', 'windows-json-export-v6']) {
    const before = evidence(contract);
    const report = compareUpgradeSnapshots(before, structuredClone(before));
    assert.equal(report.ok, true);
    assert.ok(report.boundaries.some(/** 证明报告明示回收站不可见。 */ text => text.includes('omit tombstones')));
  }
  const raw = evidence();
  raw.contract = 'windows-bootstrap-v6';
  assert.throws(/** 生成器删除行不是原生 bootstrap 输出。 */ () => compareUpgradeSnapshots(raw, raw), /active tasks/);
  const exported = evidence('windows-json-export-v6');
  exported.snapshot.attachments = [];
  assert.throws(/** 当前原生 Snapshot 根本没有 attachments 字段。 */ () => compareUpgradeSnapshots(exported, exported), /fields/);
  assert.throws(/** 不允许混用前后可见范围。 */ () => compareUpgradeSnapshots(evidence(), evidence('windows-bootstrap-v6')), /matching contracts/);
});

/** 业务字段与集合逐项比较，不能仅靠数量相等或粗略忽略字段获得通过。 */
test('meaningful content, order, completion, tombstones and settings are preserved', () => {
  const mutations = [
    /** 修改任务标题。 */ data => { data.snapshot.tasks[0].title += '丢失'; },
    /** 修改任务备注。 */ data => { data.snapshot.tasks[0].note = ''; },
    /** 修改任务清单归属。 */ data => { data.snapshot.tasks[0].listId = data.snapshot.lists[1].id; },
    /** 修改任务独立排序。 */ data => { data.snapshot.tasks[0].myDayOrder++; },
    /** 修改完成状态。 */ data => { data.snapshot.tasks[0].completedAt = null; },
    /** 修改持久重复规则。 */ data => { data.snapshot.tasks[0].repeatRule = '{"kind":"daily","interval":2}'; },
    /** 修改逻辑序列根。 */ data => { data.snapshot.tasks[0].seriesId = data.snapshot.tasks[0].id; },
    /** 复活删除样本。 */ data => { data.snapshot.tasks[16].deletedAt = null; },
    /** 修改步骤内容。 */ data => { data.snapshot.steps[0].title = '变化'; },
    /** 修改清单名称。 */ data => { data.snapshot.lists[0].name = '变化'; },
    /** 修改分组折叠状态。 */ data => { data.snapshot.groups[0].collapsed = true; },
    /** 丢失设置键。 */ data => { delete data.snapshot.settings.theme; },
    /** 修改未来未知的设置键也必须被检查。 */ data => { data.snapshot.settings['future.option'] = 'new'; },
    /** 删除没有子项的任务。 */ data => { data.snapshot.tasks.pop(); },
  ];
  for (const mutate of mutations) assert.equal(changed(mutate).ok, false);
});

/** 类型、schema、唯一键、默认清单和真实外键关系都必须有效。 */
test('schema6 and required types and references reject malformed evidence', () => {
  const mutations = [
    /** 错误数据库版本。 */ data => { data.snapshot.schemaVersion = 5; },
    /** 缺失业务字段。 */ data => { delete data.snapshot.tasks[0].note; },
    /** 新业务字段必须更新显式契约。 */ data => { data.snapshot.tasks[0].futureField = 'lost'; },
    /** 重复任务标识。 */ data => { data.snapshot.tasks.push(data.snapshot.tasks[0]); },
    /** 步骤孤儿。 */ data => { data.snapshot.steps[0].taskId = 'missing'; },
    /** 任务孤儿。 */ data => { data.snapshot.tasks[0].listId = 'missing'; },
    /** 分组孤儿。 */ data => { data.snapshot.lists[1].groupId = 'missing'; },
    /** 活动任务不能指向删除清单。 */ data => { data.snapshot.lists[1].deletedAt = '2026-12-06T00:00:00Z'; },
    /** 多个活动默认清单。 */ data => { data.snapshot.lists[1].isDefault = true; },
    /** 没有活动默认清单。 */ data => { data.snapshot.lists[0].isDefault = false; },
    /** 非字符串设置值。 */ data => { data.snapshot.settings.theme = false; },
    /** 数值不能使用字符串。 */ data => { data.snapshot.tasks[0].sortOrder = '1'; },
    /** 布尔值不能使用数字。 */ data => { data.snapshot.tasks[0].isImportant = 1; },
    /** 非法规则间隔。 */ data => { data.snapshot.tasks[0].repeatRule = '{"kind":"daily","interval":0}'; },
    /** 规则星期不能重复。 */ data => { data.snapshot.tasks[0].repeatRule = '{"kind":"weekly","interval":1,"weekdays":[1,1]}'; },
    /** 规则日期必须是真实日期。 */ data => { data.snapshot.tasks[0].repeatRule = '{"kind":"daily","interval":1,"endDate":"2026-02-30"}'; },
    /** 规则未知字段不能静默丢失。 */ data => { data.snapshot.tasks[0].repeatRule = '{"kind":"daily","interval":1,"other":1}'; },
    /** 无效 JSON 规则不能宽容规范化。 */ data => { data.snapshot.tasks[0].repeatRule = '{'; },
  ];
  for (const mutate of mutations) rejected(mutate);
});

/** seriesId 并非外键，允许保留已清除的历史根，但必须比较原值。 */
test('logical repeat root may be absent without inventing a foreign key', () => {
  const before = evidence();
  before.snapshot.tasks[0].seriesId = 'already-purged-root';
  const report = compareUpgradeSnapshots(before, structuredClone(before));
  assert.equal(report.ok, true);
  assert.equal(report.unresolvedSeriesRoots.before, 1);
});

/** 原件长度与 hash 必须重算；只复制元数据、摘要或替换同长度内容不能通过。 */
test('attachment originals require byte and hash evidence and exact metadata coverage', () => {
  const mutations = [
    /** 移除原件字节。 */ data => { delete data.attachmentInventory.entries[0].bytesBase64; },
    /** 丢失清单条目。 */ data => { data.attachmentInventory.entries.pop(); },
    /** 篡改同长度字节但保留原摘要。 */ data => {
      const entry = data.attachmentInventory.entries[0];
      const bytes = Buffer.from(entry.bytesBase64, 'base64');
      bytes[0] ^= 1;
      entry.bytesBase64 = bytes.toString('base64');
    },
    /** 不接受伪造摘要。 */ data => { data.attachmentInventory.entries[0].sha256 = '0'.repeat(64); },
    /** 非标准 Base64 不能宽松解码。 */ data => { data.attachmentInventory.entries[0].bytesBase64 += '\n'; },
    /** 字节长度不能只信元数据。 */ data => { data.attachmentInventory.entries[0].size++; },
    /** 附件数据库元数据与清单不一致。 */ data => { data.snapshot.attachments[0].name = 'changed'; },
    /** 不读取路径穿越附件。 */ data => { data.attachmentInventory.entries[0].relPath = '../private.db'; },
  ];
  for (const mutate of mutations) rejected(mutate);
  const before = evidence();
  const after = structuredClone(before);
  const entry = after.attachmentInventory.entries[0];
  const bytes = Buffer.from(entry.bytesBase64, 'base64');
  bytes[0] ^= 1;
  entry.bytesBase64 = bytes.toString('base64');
  entry.sha256 = createHash('sha256').update(bytes).digest('hex');
  assert.equal(compareUpgradeSnapshots(before, after).ok, false);
  const exported = evidence('windows-json-export-v6');
  delete exported.attachmentInventory;
  assert.throws(/** JSON 导出本身不足以证明附件保留。 */ () => compareUpgradeSnapshots(exported, exported));
});

/** 只报告 dbPath/exportedAt 差别；其余变动需精确、用尽且不覆盖内容的例外。 */
test('volatile values use narrow audited exceptions instead of broad ignores', () => {
  const before = evidence('windows-bootstrap-v6');
  before.snapshot.settings['updates.history'] = 'before';
  const after = structuredClone(before);
  after.snapshot.dbPath = 'isolated-after.db';
  after.snapshot.tasks[0].updatedAt = '2026-12-06T00:00:00Z';
  after.snapshot.settings['updates.history'] = 'after';
  assert.equal(compareUpgradeSnapshots(before, after).ok, false);
  const exceptions = { schema: 1, changes: [
    { path: ['tasks', before.snapshot.tasks[0].id, 'updatedAt'], before: before.snapshot.tasks[0].updatedAt, after: after.snapshot.tasks[0].updatedAt, reason: '记录具体迁移导致的时钟变化' },
    { path: ['settings', 'updates.history'], before: 'before', after: 'after', reason: '人工检查更新写入检查历史' },
  ] };
  const report = compareUpgradeSnapshots(before, after, exceptions);
  assert.equal(report.ok, true);
  assert.equal(report.acceptedChanges.length, 2);
  assert.equal(report.observations.length, 1);
  const tooBroad = structuredClone(exceptions);
  tooBroad.changes[0].path[2] = 'title';
  assert.throws(/** 禁止豁免业务内容。 */ () => compareUpgradeSnapshots(before, after, tooBroad));
  const stale = structuredClone(exceptions);
  stale.changes[0].after = 'incorrect';
  assert.throws(/** 陈旧例外不能掩盖其他变化。 */ () => compareUpgradeSnapshots(before, after, stale));
  assert.throws(/** 无实际变化的例外也必须被移除。 */ () => compareUpgradeSnapshots(before, before, exceptions));
  const exported = evidence('windows-json-export-v6');
  const later = structuredClone(exported);
  later.snapshot.exportedAt = '2026-12-07T00:00:00Z';
  assert.equal(compareUpgradeSnapshots(exported, later).observations.length, 1);
});

/** CLI 无默认数据库输入，仅在固定测试目录读取显式普通文件；保留全部失败夹具。 */
test('explicit bounded files and offline CLI have safe exit codes', async context => {
  const base = process.env.PEOPLES_TODO_TEST_TMP;
  if (!base) return context.skip('Set PEOPLES_TODO_TEST_TMP to an isolated evidence directory');
  await mkdir(base, { recursive: true });
  const directory = await mkdtemp(join(base, 'upgrade-snapshots-'));
  const beforePath = join(directory, 'before.json');
  const afterPath = join(directory, 'after.json');
  const before = evidence();
  await writeFile(beforePath, JSON.stringify(before));
  await writeFile(afterPath, JSON.stringify(before));
  assert.deepEqual(await readEvidenceJson(beforePath), before);
  const script = resolve('scripts/compare-upgrade-snapshots.mjs');
  /** 启动离线 Node 子进程，只提供所建合成 JSON 文件。 */
  function run(args) {
    return spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', timeout: 10000 });
  }
  assert.equal(run([]).status, 2);
  const success = run(['--before', beforePath, '--after', afterPath]);
  assert.equal(success.status, 0, success.stderr);
  assert.equal(JSON.parse(success.stdout).ok, true);
  const after = structuredClone(before);
  after.snapshot.tasks[0].title += 'changed';
  await writeFile(afterPath, JSON.stringify(after));
  assert.equal(run(['--before', beforePath, '--after', afterPath]).status, 1);
  assert.equal(run(['--before', beforePath, '--before', afterPath]).status, 2);
  await assert.rejects(/** 不接受目录作为 JSON 文件。 */ () => readEvidenceJson(directory));
  await assert.rejects(/** 在分配前拒绝超出调用方上限的文件。 */ () => readEvidenceJson(beforePath, 1));
  const oversized = join(directory, 'oversized.json');
  await writeFile(oversized, Buffer.alloc(MAX_EVIDENCE_BYTES + 1, 32));
  await assert.rejects(/** 验证固定 32 MiB 上限。 */ () => readEvidenceJson(oversized));
  const invalid = join(directory, 'invalid.json');
  await writeFile(invalid, Buffer.from([0xff]));
  await assert.rejects(/** 拒绝非法 UTF-8。 */ () => readEvidenceJson(invalid));
  const bom = join(directory, 'bom.json');
  await writeFile(bom, '\uFEFF{}');
  await assert.rejects(/** 保留并拒绝 UTF-8 BOM，不能由解码器静默吞掉。 */ () => readEvidenceJson(bom));
  await assert.rejects(/** 调用者也不能放大固定文件上限。 */ () => readEvidenceJson(beforePath, MAX_EVIDENCE_BYTES + 1));
  const linked = join(directory, 'linked.json');
  try {
    await symlink(beforePath, linked, 'file');
  } catch (error) {
    if (!['EPERM', 'EACCES', 'ENOTSUP'].includes(error.code)) throw error;
    context.diagnostic('Synthetic symlink creation unavailable; link rejection branch not executed');
    return;
  }
  await assert.rejects(/** 拒绝文件符号链接。 */ () => readEvidenceJson(linked));
});
