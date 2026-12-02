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

async function client(write) {
  const process = spawn(executable, ['--database', database, ...(write ? ['--allow-write'] : [])], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  const pending = new Map();
  let id = 0;
  let diagnostics = '';
  const exited = once(process, 'exit');
  process.stderr.setEncoding('utf8').on('data', chunk => { diagnostics += chunk; });
  createInterface({ input: process.stdout }).on('line', line => {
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
  process.on('exit', () => {
    for (const request of pending.values()) { clearTimeout(request.timer); request.reject(new Error(`Agent exited: ${diagnostics}`)); }
    pending.clear();
  });
  const rpc = (method, params = {}) => new Promise((resolve, reject) => {
    const requestId = ++id;
    const timer = setTimeout(() => { pending.delete(requestId); reject(new Error(`Timed out: ${method}`)); }, 15000);
    pending.set(requestId, { resolve, reject, timer });
    process.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: requestId, method, params })}\n`);
  });
  const api = {
    process,
    rpc,
    async call(name, args = {}) {
      const reply = await rpc('tools/call', { name, arguments: args });
      assert.ok(reply.result, JSON.stringify(reply.error));
      assert.equal(reply.result.structuredContent, undefined, 'A tool result must not duplicate its payload.');
      assert.equal(reply.result.content.length, 1);
      const data = JSON.parse(reply.result.content[0].text);
      assert.equal(reply.result.isError, !data.ok);
      return data;
    },
    async close() {
      if (process.exitCode !== null) return;
      process.stdin.end();
      const timer = setTimeout(() => process.kill(), 5000);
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
  for (const migration of ['001_init.sql', '002_reminder.sql', '003_attachments.sql', '004_attachment_tombstone.sql']) {
    observer.exec(readFileSync(resolve(projectRoot, 'src-tauri/migrations', migration), 'utf8'));
  }
  observer.exec("PRAGMA user_version = 4; PRAGMA journal_mode = WAL; INSERT INTO lists (id, name, is_default, created_at, updated_at) VALUES ('synthetic-list', 'Synthetic', 1, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');");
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
  assert.equal(writes.filter(result => result.ok).length, 1);
  assert.equal(writes.find(result => !result.ok).error.code, 'CONFLICT');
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
  await Promise.allSettled(clients.map(client => client.close()));
  observer?.close();
  // directory is created by mkdtempSync above and contains only this test's files.
  rmSync(directory, { recursive: true, force: true });
}
