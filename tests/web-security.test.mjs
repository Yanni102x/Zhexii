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
globalThis.localStorage = { getItem: () => legacy, removeItem: () => { legacy = null; } };
function db(t) { const value = new BrowserDatabase(`security-${crypto.randomUUID()}`); t.after(() => value.close()); return value; }
const snapshot = () => ({ ...structuredClone(fixture), format: 'peoples-todo/snapshot', version: 1 });

test('backup import/export allowlists preferences and excludes every credential and endpoint', async () => {
  const input = snapshot();
  input.settings = { theme: 'dark', 'sync.config': JSON.stringify({ password: 'test-password' }),
    'pwa.sync': JSON.stringify({ repo: 'example/private' }), 'updates.config': 'private-config',
    token: 'synthetic-token', password: 'test-password', 'pwa.backupConfirmedAt': 'yesterday' };
  const result = portableSnapshot(input);
  assert.deepEqual(result.settings, { theme: 'dark' });
  assert.deepEqual(JSON.parse(await inspectBackup(JSON.stringify(input))).settings, { theme: 'dark' });
  assert.throws(() => portableSnapshot({ ...input, settings: { theme: {} } }));
});

test('encrypted backups authenticate content, use fresh salt/IV, reject wrong passwords and bound KDF cost', async () => {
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

test('failed migration never removes legacy data; committed migration removes credentials and old copy', async t => {
  const input = structuredClone(fixture);
  input.settings['sync.config'] = JSON.stringify({ token: 'synthetic-token' });
  legacy = JSON.stringify(input);
  const database = db(t);
  const original = IDBObjectStore.prototype.put;
  IDBObjectStore.prototype.put = () => { throw new DOMException('full', 'QuotaExceededError'); };
  try { await assert.rejects(database.read()); assert.notEqual(legacy, null); }
  finally { IDBObjectStore.prototype.put = original; }
  const stored = await database.read();
  assert.equal(stored.settings['sync.config'], undefined);
  assert.equal(legacy, null);
});

test('local vault persists ciphertext only, locks on reopen, and denies older unlocked connections', async t => {
  legacy = JSON.stringify(fixture);
  const name = `vault-${crypto.randomUUID()}`;
  const first = new BrowserDatabase(name), second = new BrowserDatabase(name);
  t.after(async () => { await first.close(); await second.close(); });
  const plain = await first.read();
  await second.read();
  await first.protect('local-test-password');
  await assert.rejects(second.read(), LockedError);
  const raw = await new Promise((resolve, reject) => {
    const request = indexedDB.open(name); request.onerror = () => reject(request.error);
    request.onsuccess = () => { const conn = request.result; const tx = conn.transaction('state'); const read = tx.objectStore('state').get('current');
      tx.oncomplete = () => { resolve(read.result); conn.close(); }; };
  });
  assert.equal(raw.data, undefined);
  assert.equal(JSON.stringify(raw).includes(plain.tasks[0].title), false);
  await first.close();
  await assert.rejects(first.read(), LockedError);
  await assert.rejects(first.unlock('wrong-password'));
  await first.unlock('local-test-password');
  await first.run(memory => { memory.tasks[0].title = 'encrypted edit'; });
  await second.unlock('local-test-password');
  assert.equal((await second.read()).tasks[0].title, 'encrypted edit');
  await first.protect(null);
  await first.close();
  assert.equal((await first.read()).tasks[0].title, 'encrypted edit');
});

test('failed encryption commits preserve the previously readable database', async t => {
  legacy = JSON.stringify(fixture);
  const database = db(t);
  const before = await database.read();
  const original = IDBObjectStore.prototype.put;
  IDBObjectStore.prototype.put = () => { throw new DOMException('full', 'QuotaExceededError'); };
  try { await assert.rejects(database.protect('local-test-password')); }
  finally { IDBObjectStore.prototype.put = original; }
  assert.equal((await database.protection()).encrypted, false);
  assert.deepEqual(await database.read(), before);
});

test('the plaintext database schema upgrades without data loss and cached old pages cannot reopen it', async t => {
  legacy = null;
  const name = `old-schema-${crypto.randomUUID()}`;
  const old = await new Promise((resolve, reject) => {
    const request = indexedDB.open(name, 1);
    request.onupgradeneeded = () => { request.result.createObjectStore('state'); };
    request.onerror = () => reject(request.error);
    request.onsuccess = () => resolve(request.result);
  });
  await new Promise((resolve, reject) => {
    const tx = old.transaction('state', 'readwrite');
    tx.objectStore('state').put(structuredClone(fixture), 'current');
    tx.oncomplete = resolve; tx.onabort = () => reject(tx.error);
  });
  let retired = false;
  old.onversionchange = () => { retired = true; old.close(); };
  const upgraded = new BrowserDatabase(name);
  t.after(() => upgraded.close());
  assert.deepEqual(await upgraded.read(), fixture);
  assert.equal(retired, true);
  assert.throws(() => old.transaction('state', 'readwrite'), { name: 'InvalidStateError' });
  await upgraded.protect('local-test-password');
  await assert.rejects(new Promise((resolve, reject) => {
    const request = indexedDB.open(name, 1);
    request.onsuccess = () => { request.result.close(); resolve(); };
    request.onerror = () => reject(request.error);
  }), { name: 'VersionError' });
  assert.deepEqual((await upgraded.read()).tasks, fixture.tasks);
});
