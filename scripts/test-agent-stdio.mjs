// Exercise the actual executable using only a temporary, synthetic database.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { projectRoot } from './public-files.mjs';

const executable = resolve(process.argv[2] || resolve(projectRoot, 'src-tauri/target/release', process.platform === 'win32' ? 'arclet-agent.exe' : 'arclet-agent'));
assert.ok(existsSync(executable), 'Build arclet-agent first, or pass the executable path as the first argument.');
const directory = mkdtempSync(resolve(tmpdir(), 'arclet-agent-test-'));
const database = resolve(directory, 'synthetic.db');
const clients = [];
let observer;

/** 为合成库启动指定写权限的 Agent，建立带超时和退出处理的 JSON-RPC 客户端并验证初始化响应。 */
async function client(write) {
  const process = spawn(executable, ['--database', database, ...(write ? ['--allow-write'] : [])], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  const pending = new Map();
  let id = 0;
  let diagnostics = '';
  const exited = once(process, 'exit');
  process.stderr.setEncoding('utf8').on('data', /* 累积子进程诊断，供退出和关闭断言使用 */ chunk => { diagnostics += chunk; });
  createInterface({ input: process.stdout }).on('line', /* 解析响应并按请求编号兑现等待项；格式异常时拒绝全部未完成请求 */ line => {
    try {
      const result = JSON.parse(line);
      assert.equal(result.jsonrpc, '2.0');
      const request = pending.get(result.id);
      if (!request) throw new Error('Unexpected JSON-RPC response.');
      pending.delete(result.id);
      clearTimeout(request.timer);
      request.resolve(result);
    } catch (error) {
      for (const request of pending.values()) { clearTimeout(request.timer); request.reject(error); }
      pending.clear();
    }
  });
  process.on('exit', /* Agent 提前退出时清除超时并拒绝所有等待响应的请求 */ () => {
    for (const request of pending.values()) { clearTimeout(request.timer); request.reject(new Error(`Agent exited: ${diagnostics}`)); }
    pending.clear();
  });
  /** 分配请求编号、注册十五秒超时并将一行 JSON-RPC 请求写入子进程。 */
  const rpc = (method, params = {}) => new Promise(/* 保存请求的完成方法和计时器，再发送请求 */ (resolve, reject) => {
    const requestId = ++id;
    const timer = setTimeout(/* 超时后移除请求并返回包含方法名的错误 */ () => { pending.delete(requestId); reject(new Error(`Timed out: ${method}`)); }, 15000);
    pending.set(requestId, { resolve, reject, timer });
    process.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: requestId, method, params })}\n`);
  });
  const api = {
    process,
    rpc,
    /** 调用工具并断言响应只含一份 JSON 载荷，校验协议错误标记与业务结果一致。 */
    async call(name, args = {}) {
      const reply = await rpc('tools/call', { name, arguments: args });
      assert.ok(reply.result, JSON.stringify(reply.error));
      assert.equal(reply.result.structuredContent, undefined, 'A tool result must not duplicate its payload.');
      assert.equal(reply.result.content.length, 1);
      const data = JSON.parse(reply.result.content[0].text);
      assert.equal(reply.result.isError, !data.ok);
      return data;
    },
    /** 关闭标准输入并等待 Agent 正常退出，五秒内未结束则终止进程。 */
    async close() {
      if (process.exitCode !== null) return;
      process.stdin.end();
      const timer = setTimeout(/* 关闭输入后仍未退出时终止测试子进程 */ () => process.kill(), 5000);
      const [code] = await exited;
      clearTimeout(timer);
      assert.equal(code, 0, diagnostics);
    },
  };
  clients.push(api);
  const reply = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'synthetic-test', version: '1' } });
  assert.equal(reply.result.serverInfo.name, 'arclet');
  assert.ok(reply.result.instructions.includes('expectedUpdatedAt'));
  assert.ok(Buffer.byteLength(reply.result.instructions) <= 700, 'Initialization must stay brief.');
  process.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
  return api;
}

try {
  observer = new DatabaseSync(database);
  // 合成库使用与 db.rs 一致的迁移序列；Agent 的生产版本校验保持严格。
  const migrations = [
    '001_init.sql',
    '002_reminder.sql',
    '003_attachments.sql',
    '004_attachment_tombstone.sql',
    '005_notification_delivery.sql',
    '006_notification_channels.sql',
  ];
  for (const migration of migrations) {
    observer.exec(readFileSync(resolve(projectRoot, 'src-tauri/migrations', migration), 'utf8'));
  }
  observer.exec(`PRAGMA user_version = ${migrations.length}; PRAGMA journal_mode = WAL; INSERT INTO lists (id, name, is_default, created_at, updated_at) VALUES ('synthetic-list', 'Synthetic', 1, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');`);
  const versionBefore = observer.prepare('PRAGMA data_version').get().data_version;
  const reader = await client(false);
  assert.equal((await reader.rpc('tools/list')).result.tools.length, 4);
  const overview = await reader.call('arclet_get_rules');
  assert.equal(overview.data.allowWrite, false);
  assert.ok(Buffer.byteLength(JSON.stringify(overview)) < 1600, 'Default rules must stay brief.');
  const repeatRules = await reader.call('arclet_get_rules', { topic: 'repeat' });
  assert.ok(repeatRules.data.rules.startsWith('## 完成与重复'));
  assert.ok(!repeatRules.data.rules.includes('## 日期与提醒'));
  assert.equal((await reader.call('arclet_create_task', { requestId: 'read-only', title: 'Rejected' })).error.code, 'READ_ONLY');
  assert.equal(observer.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'agent_requests'").get().n, 0);

  const writer = await client(true);
  assert.equal((await writer.rpc('tools/list')).result.tools.length, 14);
  const args = { requestId: 'create-synthetic', title: '合成任务', note: 'SYNTHETIC_LONG_NOTE'.repeat(500), dueDate: '2026-11-26', repeatRule: { kind: 'daily', interval: 1 } };
  const created = await writer.call('arclet_create_task', args);
  assert.equal(created.ok, true);
  assert.equal(created.data.note, undefined);
  assert.equal(created.data.hasNote, true);
  assert.ok(Buffer.byteLength(JSON.stringify(created)) < 1600);
  assert.ok(observer.prepare('PRAGMA data_version').get().data_version > versionBefore, 'The desktop connection must observe external commits.');
  assert.equal((await reader.call('arclet_get_task', { taskId: created.data.id })).data.title, '合成任务');
  const details = (await reader.call('arclet_get_task', { taskId: created.data.id, fields: ['note'] })).data;
  assert.equal(details.note, args.note);
  assert.equal(details.steps, undefined);
  assert.equal((await reader.call('arclet_get_task', { taskId: created.data.id, fields: ['all'] })).data.repeatRule.kind, 'daily');
  assert.equal((await reader.call('arclet_list_tasks')).data.tasks[0].note, undefined);
  await writer.close();
  const restarted = await client(true);
  const replay = await restarted.call('arclet_create_task', args);
  assert.equal(replay.replayed, true);
  assert.deepEqual(replay.data, created.data);
  assert.equal(observer.prepare('SELECT COUNT(*) AS n FROM tasks').get().n, 1);

  // Two independent writers with the same old version: exactly one wins.
  const competing = await client(true);
  const patchArgs = { taskId: created.data.id, expectedUpdatedAt: created.data.updatedAt };
  const writes = await Promise.all([
    restarted.call('arclet_update_task', { ...patchArgs, requestId: 'writer-a', patch: { note: 'A' } }),
    competing.call('arclet_update_task', { ...patchArgs, requestId: 'writer-b', patch: { note: 'B' } }),
  ]);
  assert.equal(writes.filter(/* 统计并发写入中成功的结果，断言仅有一个写入者获胜 */ result => result.ok).length, 1);
  assert.equal(writes.find(/* 找出使用旧版本写入而被拒绝的竞争请求 */ result => !result.ok).error.code, 'CONFLICT');
  const current = (await reader.call('arclet_get_task', { taskId: created.data.id })).data;
  const completed = await restarted.call('arclet_set_completed', { requestId: 'complete', taskId: current.id, expectedUpdatedAt: current.updatedAt, completed: true });
  assert.equal(completed.ok, true);
  assert.equal(completed.data.successor.dueDate, '2026-11-27');
  assert.equal(observer.prepare('SELECT COUNT(*) AS n FROM tasks').get().n, 2);

  const missing = resolve(directory, 'missing.db');
  const bad = spawnSync(executable, ['--database', missing], { input: '', encoding: 'utf8', windowsHide: true });
  assert.equal(bad.status, 1);
  assert.equal(bad.stdout, '');
  assert.equal(existsSync(missing), false, 'A typo must not create a database.');
  console.log('MCP executable checks passed: compact context, topic rules, selective/full reads, single payload, read-only access, restart replay, concurrent conflict, recurrence and database handling.');
} finally {
  await Promise.allSettled(clients.map(/* 为所有已启动的测试客户端发起关闭，单个失败不阻断其余清理 */ client => client.close()));
  observer?.close();
  // directory is created by mkdtempSync above and contains only this test's files.
  rmSync(directory, { recursive: true, force: true });
}
