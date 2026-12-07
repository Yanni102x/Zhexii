import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

export const MAX_EVIDENCE_BYTES = 32 * 1024 * 1024;
export const MAX_ATTACHMENT_BYTES = 8 * 1024 * 1024;
const TABLES = ['groups', 'lists', 'tasks', 'steps', 'attachments'];
const FIELDS = {
  groups: 'id name sortOrder collapsed createdAt updatedAt',
  lists: 'id name emoji color groupId isDefault sortOrder createdAt updatedAt deletedAt',
  tasks: 'id listId title note isImportant dueDate reminderAt repeatRule myDayDate myDayOrder completedAt seriesId sortOrder flagSource createdAt updatedAt deletedAt',
  steps: 'id taskId title completedAt sortOrder createdAt',
  attachments: 'id taskId name size relPath createdAt deletedAt',
};
const NULLABLE = new Set('groupId dueDate reminderAt repeatRule myDayDate completedAt seriesId flagSource deletedAt'.split(' '));
const NUMERIC = new Set(['sortOrder', 'myDayOrder', 'size']);
const BOOLEAN = new Set(['collapsed', 'isDefault', 'isImportant']);
const CONTRACTS = ['windows-bootstrap-v6', 'windows-json-export-v6', 'synthetic-storage-v6'];
const DEVICE_KEYS = ['updates.config', 'updates.history', 'sync.deviceId', 'sync.generation', 'sync.settingsUpdatedAt'];

/** 对不满足证据契约的输入立即报错；错误只包含字段定位，不回显数据内容。 */
function requireThat(condition, location) {
  if (!condition) throw new Error(`Invalid evidence: ${location}`);
}

/** 判断输入是否为 JSON 对象，避免把数组或空值当作实体。 */
function object(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** 严格检查字段集合，使未来契约新增字段无法被静默忽略。 */
function exactKeys(value, keys, location) {
  requireThat(object(value), location);
  requireThat(isDeepStrictEqual(Object.keys(value).sort(), [...keys].sort()), `${location} fields`);
}

/** 验证有效的公历日期，与当前重复规则的 0100 至 9999 年范围一致。 */
function validDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value) || Number(value.slice(0, 4)) < 100) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

/** 按前后端持久重复规则契约校验，不做宽容规范化，也不生成后续任务。 */
function validateRepeat(raw, location) {
  if (raw === null) return;
  const rule = JSON.parse(raw);
  requireThat(object(rule), location);
  for (const key of Object.keys(rule)) requireThat(['kind', 'interval', 'weekdays', 'endDate'].includes(key), location);
  requireThat(['daily', 'weekdays', 'weekly', 'monthly', 'yearly', 'custom'].includes(rule.kind), location);
  requireThat(Number.isInteger(rule.interval) && rule.interval >= 1 && rule.interval <= 99, location);
  if (Object.hasOwn(rule, 'weekdays')) {
    requireThat(Array.isArray(rule.weekdays) && rule.weekdays.length <= 7, location);
    for (const day of rule.weekdays) requireThat(Number.isInteger(day) && day >= 0 && day <= 6, location);
    requireThat(new Set(rule.weekdays).size === rule.weekdays.length, location);
  }
  if (rule.endDate !== undefined && rule.endDate !== null) requireThat(validDate(rule.endDate), location);
}

/** 将单表转成按 ID 索引的实体；只对 Rust 附件 serde 默认的 deletedAt 缺省补 null。 */
function tableRows(rows, table) {
  requireThat(Array.isArray(rows) && rows.length <= 100000, table);
  const result = new Map();
  for (const original of rows) {
    requireThat(object(original), table);
    const row = { ...original };
    if (table === 'attachments' && !Object.hasOwn(row, 'deletedAt')) row.deletedAt = null;
    const keys = FIELDS[table].split(' ');
    exactKeys(row, keys, table);
    for (const key of keys) {
      const value = row[key];
      const location = `${table}.${key}`;
      if (value === null && NULLABLE.has(key)) continue;
      if (NUMERIC.has(key)) requireThat(typeof value === 'number' && Number.isFinite(value), location);
      else if (BOOLEAN.has(key)) requireThat(typeof value === 'boolean', location);
      else requireThat(typeof value === 'string', location);
    }
    requireThat(row.id.length > 0 && row.id.length <= 256 && !result.has(row.id), `${table} unique id`);
    if (table === 'tasks') validateRepeat(row.repeatRule, `${table}.repeatRule`);
    if (table === 'attachments') {
      requireThat(Number.isSafeInteger(row.size) && row.size >= 0 && row.size <= MAX_ATTACHMENT_BYTES, 'attachments.size');
      // relPath 只作为身份字段比较，绝不作为本机读取路径。
      requireThat(row.relPath.length > 0 && !/[\\/:]/.test(row.relPath) && !['.', '..'].includes(row.relPath), 'attachments.relPath');
    }
    result.set(row.id, row);
  }
  return result;
}

/** 校验附件原始字节的标准 Base64、实际长度和摘要；不跟随清单内任何路径。 */
function validateInventory(inventory) {
  exactKeys(inventory, ['schema', 'entries'], 'attachmentInventory');
  requireThat(inventory.schema === 1 && Array.isArray(inventory.entries), 'attachmentInventory schema');
  requireThat(inventory.entries.length <= 100000, 'attachmentInventory count');
  const rows = [];
  const hashes = new Map();
  const paths = new Set();
  for (const entry of inventory.entries) {
    exactKeys(entry, [...FIELDS.attachments.split(' '), 'sha256', 'bytesBase64'], 'attachmentInventory entry');
    const { sha256, bytesBase64, ...row } = entry;
    requireThat(typeof sha256 === 'string' && /^[0-9a-f]{64}$/.test(sha256), 'attachmentInventory sha256');
    requireThat(typeof bytesBase64 === 'string' && bytesBase64.length <= Math.ceil(MAX_ATTACHMENT_BYTES / 3) * 4, 'attachmentInventory bytes bound');
    const bytes = Buffer.from(bytesBase64, 'base64');
    requireThat(bytes.toString('base64') === bytesBase64 && bytes.length === row.size, 'attachmentInventory byte length');
    requireThat(createHash('sha256').update(bytes).digest('hex') === sha256, 'attachmentInventory byte hash');
    requireThat(!paths.has(row.relPath), 'attachmentInventory unique relPath');
    paths.add(row.relPath);
    rows.push(row);
    hashes.set(row.id, sha256);
  }
  return { rows: tableRows(rows, 'attachments'), hashes };
}

/** 校验一份显式证据包，保留真实导出与合成存储的可见性边界。 */
function validateEvidence(evidence) {
  exactKeys(evidence, ['schema', 'contract', 'snapshot', 'attachmentInventory'], 'evidence');
  requireThat(evidence.schema === 1 && CONTRACTS.includes(evidence.contract), 'evidence contract');
  const snapshot = evidence.snapshot;
  const isExport = evidence.contract === 'windows-json-export-v6';
  const isStorage = evidence.contract === 'synthetic-storage-v6';
  const keys = isExport
    ? ['format', 'version', 'exportedAt', 'groups', 'lists', 'tasks', 'steps', 'settings']
    : ['schemaVersion', 'dbPath', ...TABLES, 'settings'];
  exactKeys(snapshot, keys, 'snapshot');
  if (isExport) {
    requireThat(snapshot.format === 'peoples-todo/snapshot' && snapshot.version === 6, 'snapshot format/version');
    requireThat(typeof snapshot.exportedAt === 'string' && snapshot.exportedAt.length > 0, 'snapshot exportedAt');
  } else {
    requireThat(snapshot.schemaVersion === 6 && typeof snapshot.dbPath === 'string' && snapshot.dbPath.length > 0, 'snapshot schemaVersion/dbPath');
  }
  const inventory = validateInventory(evidence.attachmentInventory);
  const tables = {};
  for (const table of TABLES) tables[table] = isExport && table === 'attachments' ? inventory.rows : tableRows(snapshot[table], table);
  requireThat(isDeepStrictEqual(tables.attachments, inventory.rows), 'attachmentInventory metadata coverage');
  requireThat(object(snapshot.settings), 'settings');
  for (const value of Object.values(snapshot.settings)) requireThat(typeof value === 'string', 'settings value');
  let defaults = 0;
  let unresolvedSeriesRoots = 0;
  for (const row of tables.lists.values()) {
    if (row.deletedAt === null && row.isDefault) defaults++;
    if (!isStorage) requireThat(row.deletedAt === null, 'active lists deletedAt');
    requireThat(row.groupId === null || tables.groups.has(row.groupId), 'lists group reference');
  }
  requireThat(defaults === 1, 'one active default list');
  for (const row of tables.tasks.values()) {
    requireThat(tables.lists.has(row.listId), 'tasks list reference');
    if (row.deletedAt === null) requireThat(tables.lists.get(row.listId).deletedAt === null, 'active task list');
    if (!isStorage) requireThat(row.deletedAt === null, 'active tasks deletedAt');
    // seriesId 是逻辑序列根而非外键；首个任务可已被永久删除，不能强造引用约束。
    if (row.seriesId !== null && !tables.tasks.has(row.seriesId)) unresolvedSeriesRoots++;
  }
  for (const table of ['steps', 'attachments']) for (const row of tables[table].values()) {
    requireThat(tables.tasks.has(row.taskId), `${table} task reference`);
    if (!isStorage) {
      requireThat(tables.tasks.get(row.taskId).deletedAt === null, `${table} active parent`);
      if (table === 'attachments') requireThat(row.deletedAt === null, 'active attachments deletedAt');
    }
  }
  return { tables, settings: snapshot.settings, hashes: inventory.hashes, unresolvedSeriesRoots };
}

/** 检查例外只能精确覆盖时间戳或列明的设备键，不能豁免任务内容、ID 或附件。 */
function validateExceptions(exceptions) {
  exactKeys(exceptions, ['schema', 'changes'], 'exceptions');
  requireThat(exceptions.schema === 1 && Array.isArray(exceptions.changes) && exceptions.changes.length <= 10000, 'exceptions schema/count');
  const result = new Map();
  for (const change of exceptions.changes) {
    exactKeys(change, ['path', 'before', 'after', 'reason'], 'exception');
    requireThat(Array.isArray(change.path), 'exception path');
    const [table, id, field] = change.path;
    const allowed = (change.path.length === 2 && table === 'settings' && DEVICE_KEYS.includes(id))
      || (change.path.length === 3 && ['groups', 'lists', 'tasks'].includes(table) && typeof id === 'string' && field === 'updatedAt');
    requireThat(allowed && typeof change.before === 'string' && typeof change.after === 'string'
      && typeof change.reason === 'string' && change.reason.trim().length > 0, 'exception allowed field/values/reason');
    const key = JSON.stringify(change.path);
    requireThat(!result.has(key), 'exception unique path');
    result.set(key, change);
  }
  return result;
}

/** 比较稳定身份、全部业务字段、设置及已核实附件字节；输出只列字段定位和统计。 */
export function compareUpgradeSnapshots(before, after, exceptions = { schema: 1, changes: [] }) {
  const left = validateEvidence(before);
  const right = validateEvidence(after);
  requireThat(before.contract === after.contract, 'matching contracts');
  const allowances = validateExceptions(exceptions);
  const used = new Set();
  const differences = [];
  const acceptedChanges = [];
  /** 比较一个确切字段；例外必须同时匹配旧值、新值和路径才生效。 */
  function compareField(path, oldValue, newValue) {
    if (isDeepStrictEqual(oldValue, newValue)) return;
    const key = JSON.stringify(path);
    const allowance = allowances.get(key);
    if (allowance && isDeepStrictEqual(allowance.before, oldValue) && isDeepStrictEqual(allowance.after, newValue)) {
      used.add(key);
      acceptedChanges.push({ path, reason: allowance.reason });
    } else differences.push(path);
  }
  const counts = {};
  for (const table of TABLES) {
    counts[table] = { before: left.tables[table].size, after: right.tables[table].size };
    const ids = new Set([...left.tables[table].keys(), ...right.tables[table].keys()]);
    for (const id of [...ids].sort()) {
      const oldRow = left.tables[table].get(id);
      const newRow = right.tables[table].get(id);
      if (!oldRow || !newRow) differences.push([table, id, '$identity']);
      else for (const field of FIELDS[table].split(' ')) compareField([table, id, field], oldRow[field], newRow[field]);
      if (table === 'attachments') compareField([table, id, 'sha256'], left.hashes.get(id), right.hashes.get(id));
    }
  }
  const settingKeys = new Set([...Object.keys(left.settings), ...Object.keys(right.settings)]);
  for (const key of [...settingKeys].sort()) compareField(['settings', key], left.settings[key], right.settings[key]);
  for (const key of allowances.keys()) requireThat(used.has(key), 'unused or mismatched exception');
  const observations = [];
  const volatileField = before.contract === 'windows-json-export-v6' ? 'exportedAt' : 'dbPath';
  if (before.snapshot[volatileField] !== after.snapshot[volatileField]) observations.push(`${volatileField} changed; human evidence required`);
  return {
    schema: 1,
    ok: differences.length === 0,
    contract: before.contract,
    counts,
    differences,
    acceptedChanges,
    observations,
    unresolvedSeriesRoots: { before: left.unresolvedSeriesRoots, after: right.unresolvedSeriesRoots },
    boundaries: [
      'Only the supplied evidence bytes were checked; capture completeness and origin require human review.',
      'No database, installer, GUI, network or path from JSON was opened.',
      before.contract === 'synthetic-storage-v6' ? 'Synthetic storage includes tombstones; it is not a native bootstrap/export.' : 'Native views omit tombstones; recycle-bin retention needs separate authorized evidence.',
      'Passing this comparison does not sign off installation, restart, signature enforcement or CSP.',
    ],
  };
}

/** 仅打开调用方显式指定的有界普通 JSON 文件，拒绝最终符号链接并限制增长后的读取长度。 */
export async function readEvidenceJson(path, maxBytes = MAX_EVIDENCE_BYTES) {
  requireThat(Number.isSafeInteger(maxBytes) && maxBytes > 0 && maxBytes <= MAX_EVIDENCE_BYTES, 'JSON byte limit');
  requireThat(typeof path === 'string' && path.toLowerCase().endsWith('.json'), 'explicit .json input');
  const stat = await lstat(path);
  requireThat(stat.isFile() && !stat.isSymbolicLink() && stat.size > 0 && stat.size <= maxBytes, 'ordinary bounded JSON file');
  const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const actual = await file.stat();
    requireThat(actual.isFile() && actual.size > 0 && actual.size <= maxBytes && actual.ino === stat.ino && actual.dev === stat.dev, 'opened bounded JSON file');
    const buffer = Buffer.alloc(Math.min(actual.size + 1, maxBytes + 1));
    let size = 0;
    while (size < buffer.length) {
      const chunk = await file.read(buffer, size, buffer.length - size, null);
      if (!chunk.bytesRead) break;
      size += chunk.bytesRead;
    }
    requireThat(size === actual.size && size <= maxBytes, 'stable bounded JSON length');
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buffer.subarray(0, size));
    requireThat(!text.startsWith('\uFEFF'), 'JSON without BOM');
    return JSON.parse(text);
  } finally {
    await file.close();
  }
}

/** 解析离线命令行；没有默认输入，也不从环境或用户数据目录发现文件。 */
async function main(args) {
  const options = new Map();
  for (let index = 0; index < args.length; index += 2) {
    const key = args[index];
    requireThat(['--before', '--after', '--exceptions'].includes(key) && !options.has(key) && typeof args[index + 1] === 'string', 'CLI arguments');
    options.set(key, args[index + 1]);
  }
  requireThat(options.has('--before') && options.has('--after'), 'usage: --before before.json --after after.json [--exceptions exceptions.json]');
  const before = await readEvidenceJson(options.get('--before'));
  const after = await readEvidenceJson(options.get('--after'));
  const exceptions = options.has('--exceptions') ? await readEvidenceJson(options.get('--exceptions'), 1024 * 1024) : undefined;
  const report = compareUpgradeSnapshots(before, after, exceptions);
  console.log(JSON.stringify(report, null, 2));
  if (!report.ok) process.exitCode = 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch(/** 只报告离线输入失败，避免将原始 JSON 内容带入日志。 */ () => {
    console.error('Upgrade comparison failed: invalid or unreadable explicit evidence. See docs/update-validation-v0.1.3.md.');
    process.exitCode = 2;
  });
}
