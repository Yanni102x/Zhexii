import 'fake-indexeddb/auto';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { BrowserDatabase, LEGACY_BROWSER_KEY, validateBrowserMemory } from '../src/data/browserDatabase.ts';

const legacy = readFileSync(new URL('./fixtures/browser-demo.json', import.meta.url), 'utf8');
let stored = null;
globalThis.localStorage = { getItem: key => key === LEGACY_BROWSER_KEY ? stored : null, removeItem: () => { stored = null; } };

function database(t) {
  const db = new BrowserDatabase(`test-${crypto.randomUUID()}`);
  t.after(() => db.close());
  return db;
}

test('new installs have three removable guides and persist without localStorage writes', async t => {
  stored = null;
  const db = database(t);
  const first = await db.read();
  assert.equal(first.lists.length, 1);
  assert.equal(first.tasks.length, 3);
  assert.ok(first.tasks.every(task => task.listId === first.lists[0].id));
  await db.close();
  assert.deepEqual(await db.read(), first);
});

test('legacy data migrates once, cleans the old copy after commit, and never overrides new edits', async t => {
  stored = legacy;
  const db = database(t);
  const before = JSON.parse(legacy);
  assert.deepEqual(await db.read(), before);
  assert.equal(stored, null);
  await db.run(memory => { memory.tasks[0].title = 'migrated edit'; });
  await db.close();
  assert.equal((await db.read()).tasks[0].title, 'migrated edit');
  assert.equal(stored, null);
});

test('corrupt legacy data fails visibly, is preserved, and can be recovered without resetting IDB', async t => {
  stored = '{ broken';
  const db = database(t);
  await assert.rejects(db.read(), /旧版浏览器数据无法读取/);
  assert.equal(stored, '{ broken');
  stored = legacy;
  assert.deepEqual(await db.read(), JSON.parse(legacy));
});

test('concurrent independent connections do not overwrite each other', async t => {
  stored = legacy;
  const name = `test-${crypto.randomUUID()}`;
  const first = new BrowserDatabase(name);
  const second = new BrowserDatabase(name);
  t.after(async () => { await first.close(); await second.close(); });
  await Promise.all(Array.from({ length: 40 }, (_, index) => (index % 2 ? first : second).run(memory => {
    memory.tasks.push({ ...memory.tasks[0], id: `concurrent-${index}`, title: String(index) });
  })));
  const data = await first.read();
  for (let index = 0; index < 40; index++) assert.equal(data.tasks.find(task => task.id === `concurrent-${index}`).title, String(index));
});

test('transaction failure rolls back both edits and initialization and does not poison retries', async t => {
  stored = legacy;
  const db = database(t);
  const before = await db.read();
  await assert.rejects(db.run(memory => {
    memory.tasks[0].title = 'must roll back';
    throw new DOMException('Storage full', 'QuotaExceededError');
  }), /Storage full/);
  assert.deepEqual(await db.read(), before);
  await db.run(memory => { memory.tasks[0].title = 'retry succeeds'; });
  assert.equal((await db.read()).tasks[0].title, 'retry succeeds');
});

test('failed IDB put is not reported as saved and leaves the previous durable state intact', async t => {
  stored = legacy;
  const db = database(t);
  const before = await db.read();
  const original = IDBObjectStore.prototype.put;
  try {
    IDBObjectStore.prototype.put = () => { throw new DOMException('Storage full', 'QuotaExceededError'); };
    await assert.rejects(db.run(memory => { memory.tasks[0].title = 'not durable'; }), /Storage full/);
  } finally { IDBObjectStore.prototype.put = original; }
  assert.deepEqual(await db.read(), before);
});

test('malformed backups are rejected before replacing valid data', async t => {
  stored = legacy;
  const db = database(t);
  const before = await db.read();
  const cases = [
    data => { data.tasks[0].listId = 'missing'; },
    data => { data.steps[0].taskId = 'missing'; },
    data => { data.lists[0].groupId = 'missing'; },
    data => { data.settings = { bad: {} }; },
    data => { data.groups[0].name = {}; },
    data => { data.tasks[0].title = 123; },
    data => { data.tasks.push(data.tasks[0]); },
    data => { data.lists[1].isDefault = true; },
  ];
  for (const mutate of cases) {
    const invalid = structuredClone(before);
    mutate(invalid);
    assert.throws(() => validateBrowserMemory(invalid));
    assert.deepEqual(await db.read(), before);
  }
});

test('a conflicting edit that would leave a dangling reference aborts before committing', async t => {
  stored = legacy;
  const db = database(t);
  const before = await db.read();
  await assert.rejects(db.run(memory => { memory.tasks[0].listId = 'deleted-in-another-tab'; }));
  assert.deepEqual(await db.read(), before);
});
