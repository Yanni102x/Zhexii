import 'fake-indexeddb/auto';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { BrowserDatabase, LockedError } from '../src/data/browserDatabase.ts';
import { encryptBackup, decryptBackup } from '../src/data/crypto.ts';
import { portableSnapshot } from '../src/data/privacy.ts';
import { inspectBackup } from '../src/data/inspectBackup.ts';

const fixture = JSON.parse(readFileSync(new URL('./fixtures/browser-demo.json', import.meta.url), 'utf8'));
let legacy = null;
globalThis.localStorage = { getItem: /** 从测试用内存存储读取旧版数据或设置值，不访问真实浏览器存储 */ () => legacy, removeItem: /** 清除测试内存中的旧版存储值 */ () => { legacy = null; } };
/** 创建独立安全测试数据库并在用例结束时关闭 */
function db(t) { const value = new BrowserDatabase(`security-${crypto.randomUUID()}`); t.after(/* 在用例结束后关闭本测试创建的数据库连接 */ () => value.close()); return value; }
/** 为安全测试夹具添加备份格式标记和版本号 */
const snapshot = () => ({ ...structuredClone(fixture), format: 'peoples-todo/snapshot', version: 1 });

test('backup import/export allowlists preferences and excludes every credential and endpoint', /* 验证备份导入导出仅允许偏好设置并排除凭据和端点 */ async () => {
  const input = snapshot();
  input.settings = { theme: 'dark', 'sync.config': JSON.stringify({ password: 'test-password' }),
    'pwa.sync': JSON.stringify({ repo: 'example/private' }), 'updates.config': 'private-config',
    token: 'synthetic-token', password: 'test-password', 'pwa.backupConfirmedAt': 'yesterday' };
  const result = portableSnapshot(input);
  assert.deepEqual(result.settings, { theme: 'dark' });
  assert.deepEqual(JSON.parse(await inspectBackup(JSON.stringify(input))).settings, { theme: 'dark' });
  assert.throws(/* 调用portableSnapshot触发预期失败，核对备份导入导出仅允许偏好设置并排除凭据和端点中的错误拒绝条件 */ () => portableSnapshot({ ...input, settings: { theme: {} } }));
});

test('encrypted backups authenticate content, use fresh salt/IV, reject wrong passwords and bound KDF cost', /* 验证加密备份可解密、错误口令或篡改内容会失败并限制 KDF 参数 */ async () => {
  const text = JSON.stringify(snapshot());
  const first = await encryptBackup(text, 'backup-test-password');
  const second = await encryptBackup(text, 'backup-test-password');
  assert.notEqual(first, second);
  assert.equal(first.includes(fixture.tasks[0].title), false);
  assert.equal(await decryptBackup(first, 'backup-test-password'), text);
  await assert.rejects(decryptBackup(first, 'wrong-password'), /密码错误/);
  const tampered = JSON.parse(first);
  tampered.ciphertext = (tampered.ciphertext[0] === 'A' ? 'B' : 'A') + tampered.ciphertext.slice(1);
  await assert.rejects(decryptBackup(JSON.stringify(tampered), 'backup-test-password'));
  tampered.iterations = 2_000_000_000;
  await assert.rejects(decryptBackup(JSON.stringify(tampered), 'backup-test-password'), /格式无效/);
  await assert.rejects(encryptBackup(text, 'short'), /12/);
  const inspected = JSON.parse(await inspectBackup(first, 'backup-test-password'));
  assert.deepEqual(inspected.tasks, fixture.tasks);
});

test('failed migration never removes legacy data; committed migration removes credentials and old copy', /* 验证迁移失败保留旧数据而提交后清除凭据和旧副本 */ async t => {
  const input = structuredClone(fixture);
  input.settings['sync.config'] = JSON.stringify({ token: 'synthetic-token' });
  legacy = JSON.stringify(input);
  const database = db(t);
  const original = IDBObjectStore.prototype.put;
  IDBObjectStore.prototype.put = /* 替换IDBObjectStore.prototype.put测试桩，在迁移失败保留旧数据而提交后清除凭据和旧副本中模拟对应存储或刷新结果 */ () => { throw new DOMException('full', 'QuotaExceededError'); };
  try { await assert.rejects(database.read()); assert.notEqual(legacy, null); }
  finally { IDBObjectStore.prototype.put = original; }
  const stored = await database.read();
  assert.equal(stored.settings['sync.config'], undefined);
  assert.equal(legacy, null);
});

test('local vault persists ciphertext only, locks on reopen, and denies older unlocked connections', /* 验证本地保险库仅存密文、锁定后拒绝旧连接读取 */ async t => {
  legacy = JSON.stringify(fixture);
  const name = `vault-${crypto.randomUUID()}`;
  const first = new BrowserDatabase(name), second = new BrowserDatabase(name);
  t.after(/* 在用例结束后关闭本测试创建的数据库连接 */ async () => { await first.close(); await second.close(); });
  const plain = await first.read();
  await second.read();
  await first.protect('local-test-password');
  await assert.rejects(second.read(), LockedError);
  const raw = await new Promise(/* 把异步执行器的完成出口交给用例控制，以验证本地保险库仅存密文、重开后锁定并拒绝旧连接读取的等待与完成时序 */ (resolve, reject) => {
    const request = indexedDB.open(name); request.onerror = /* 将 IndexedDB 请求错误传递给等待该请求的 Promise */ () => reject(request.error);
    request.onsuccess = /* 把 IndexedDB 请求的成功结果交给等待方，或在旧版本重开场景中关闭连接 */ () => { const conn = request.result; const tx = conn.transaction('state'); const read = tx.objectStore('state').get('current');
      tx.oncomplete = /* 在读写事务完成后结束等待 Promise，供数据落盘断言继续执行 */ () => { resolve(read.result); conn.close(); }; };
  });
  assert.equal(raw.data, undefined);
  assert.equal(JSON.stringify(raw).includes(plain.tasks[0].title), false);
  await first.close();
  await assert.rejects(first.read(), LockedError);
  await assert.rejects(first.unlock('wrong-password'));
  await first.unlock('local-test-password');
  await first.run(/* 在隔离数据库事务中修改任务的标题，验证本地保险库仅存密文、重开后锁定并拒绝旧连接读取的提交、回滚或并发读取结果 */ memory => { memory.tasks[0].title = 'encrypted edit'; });
  await second.unlock('local-test-password');
  assert.equal((await second.read()).tasks[0].title, 'encrypted edit');
  await first.protect(null);
  await first.close();
  assert.equal((await first.read()).tasks[0].title, 'encrypted edit');
});

test('failed encryption commits preserve the previously readable database', /* 验证加密提交失败保留此前可读数据库 */ async t => {
  legacy = JSON.stringify(fixture);
  const database = db(t);
  const before = await database.read();
  const original = IDBObjectStore.prototype.put;
  IDBObjectStore.prototype.put = /* 替换IDBObjectStore.prototype.put测试桩，在加密提交失败保留此前可读数据库中模拟对应存储或刷新结果 */ () => { throw new DOMException('full', 'QuotaExceededError'); };
  try { await assert.rejects(database.protect('local-test-password')); }
  finally { IDBObjectStore.prototype.put = original; }
  assert.equal((await database.protection()).encrypted, false);
  assert.deepEqual(await database.read(), before);
});

test('the plaintext database schema upgrades without data loss and cached old pages cannot reopen it', /* 验证明文数据库升级不丢数据且旧版页面不能重新打开 */ async t => {
  legacy = null;
  const name = `old-schema-${crypto.randomUUID()}`;
  const old = await new Promise(/* 把异步执行器的完成出口交给用例控制，以验证明文数据库升级不丢数据且旧版页面不能重新打开的等待与完成时序 */ (resolve, reject) => {
    const request = indexedDB.open(name, 1);
    request.onupgradeneeded = /* 创建旧版本数据库的 state 对象存储，用于验证后续升级的数据保留 */ () => { request.result.createObjectStore('state'); };
    request.onerror = /* 将 IndexedDB 请求错误传递给等待该请求的 Promise */ () => reject(request.error);
    request.onsuccess = /* 把 IndexedDB 请求的成功结果交给等待方，或在旧版本重开场景中关闭连接 */ () => resolve(request.result);
  });
  await new Promise(/* 把异步执行器的完成出口交给用例控制，以验证明文数据库升级不丢数据且旧版页面不能重新打开的等待与完成时序 */ (resolve, reject) => {
    const tx = old.transaction('state', 'readwrite');
    tx.objectStore('state').put(structuredClone(fixture), 'current');
    tx.oncomplete = resolve; tx.onabort = /* 把中止事务的错误传递给等待方，验证事务失败路径 */ () => reject(tx.error);
  });
  let retired = false;
  old.onversionchange = /* 记录旧数据库连接收到版本升级通知并主动关闭该连接 */ () => { retired = true; old.close(); };
  const upgraded = new BrowserDatabase(name);
  t.after(/* 在用例结束后关闭本测试创建的数据库连接 */ () => upgraded.close());
  assert.deepEqual(await upgraded.read(), fixture);
  assert.equal(retired, true);
  assert.throws(/* 调用old.transaction触发预期失败，核对明文数据库升级不丢数据且旧版页面不能重新打开中的错误拒绝条件 */ () => old.transaction('state', 'readwrite'), { name: 'InvalidStateError' });
  await upgraded.protect('local-test-password');
  await assert.rejects(new Promise(/* 把异步执行器的完成出口交给用例控制，以验证明文数据库升级不丢数据且旧版页面不能重新打开的等待与完成时序 */ (resolve, reject) => {
    const request = indexedDB.open(name, 1);
    request.onsuccess = /* 把 IndexedDB 请求的成功结果交给等待方，或在旧版本重开场景中关闭连接 */ () => { request.result.close(); resolve(); };
    request.onerror = /* 将 IndexedDB 请求错误传递给等待该请求的 Promise */ () => reject(request.error);
  }), { name: 'VersionError' });
  assert.deepEqual((await upgraded.read()).tasks, fixture.tasks);
});
