import 'fake-indexeddb/auto';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { BrowserDatabase } from '../src/data/browserDatabase.ts';
import { compareClocks, mergeDocuments, localDocument, documentPayload, validateSyncDocument } from '../src/data/syncProtocol.ts';
import { WebSyncTransport, SyncConflictError, validateWebConfig, safeWebConfig, signS3 } from '../src/data/webSyncTransport.ts';
import { synchronizeBrowser } from '../src/data/browserSync.ts';
import { EMPTY_SYNC } from '../src/data/sync.ts';
import { toBase64 } from '../src/data/crypto.ts';

const cases = JSON.parse(readFileSync(new URL('./fixtures/sync-parity.json', import.meta.url), 'utf8'));
const fixture = cases[0].local;
globalThis.localStorage = { getItem: () => null, removeItem: () => {} };
const config = { ...EMPTY_SYNC, provider: 'github', repo: 'example/private', token: 'synthetic-token' };
const response = (value, status = 200, headers = {}) => new Response(value == null ? null : JSON.stringify(value), { status, headers });
function file(doc, sha = 'revision-one') { return { type: 'file', encoding: 'base64', sha, content: toBase64(new TextEncoder().encode(JSON.stringify(doc))) }; }
async function database(t) {
  const db = new BrowserDatabase(`sync-${crypto.randomUUID()}`);
  t.after(() => db.close());
  await db.run(memory => Object.assign(memory, structuredClone(fixture)));
  return db;
}

test('web and native merges use the same independently specified protocol cases', () => {
  for (const item of cases) assert.deepEqual(mergeDocuments(validateSyncDocument(item.local), validateSyncDocument(item.remote)), item.expected, item.name);
  assert.equal(compareClocks('2026-01-01T00:00:00.000001Z', '2026-01-01T00:00:00Z'), 1);
  assert.equal(compareClocks('2026-01-01T08:00:00+08:00', '2026-01-01T00:00:00Z'), 0);
});

test('sync excludes credentials, local backup and update settings but preserves attachments', () => {
  const memory = structuredClone(fixture);
  memory.settings['sync.config'] = 'synthetic-token';
  memory.settings['pwa.sync'] = 'private-endpoint';
  memory.settings['updates.config'] = 'private-update';
  const doc = localDocument(memory);
  assert.deepEqual(doc.settings, { theme: 'light' });
  const remote = validateSyncDocument(fixture);
  assert.deepEqual(mergeDocuments(doc, remote).attachments, fixture.attachments);
});

test('provider validation blocks arbitrary origins, HTTP, credentials and escaping paths', () => {
  assert.doesNotThrow(() => validateWebConfig(config));
  for (const url of ['http://api.github.com', 'https://api.github.com' + '@' + 'evil.invalid', 'https://evil.invalid', 'https://api.github.com/?token=abc']) {
    assert.throws(() => validateWebConfig({ ...config, url }));
  }
  for (const path of ['../private', '/absolute', 'a//b', 'a\\b', 'https://evil.invalid']) assert.throws(() => validateWebConfig({ ...config, path }));
  assert.equal(safeWebConfig(config).token, '');
});

test('GitHub requires a private repository and validates branches before creating files', async () => {
  const requests = [];
  const transport = new WebSyncTransport(config, async (url, options) => {
    requests.push([url, options]); return response({ private: false, default_branch: 'main' });
  });
  await assert.rejects(transport.read(), /私有/);
  assert.equal(requests.length, 1);
  assert.equal(requests[0][1].credentials, 'omit');
  assert.equal(requests[0][1].redirect, 'error');
  const missingBranch = new WebSyncTransport(config, async url => url.includes('/branches/') ? response({}, 404) : response({ private: true, default_branch: 'main' }));
  await assert.rejects(missingBranch.read(), /404/);
});

test('transport preserves the browser receiver required by native fetch', async () => {
  const transport = new WebSyncTransport(config, async function () {
    assert.equal(this, globalThis);
    return response({ private: false });
  });
  await assert.rejects(transport.read(), /私有/);
});

test('GitHub writes use the SHA from the read and conflicts trigger a fresh merge', async t => {
  const db = await database(t);
  let remote = structuredClone(fixture), revision = 'first', writes = 0;
  const transport = new WebSyncTransport(config, async (url, options) => {
    if (!url.includes('/contents/')) return response({ private: true, default_branch: 'main' });
    if (options.method === 'GET') return response(file(remote, revision));
    const payload = JSON.parse(options.body);
    writes++;
    if (writes === 1) {
      assert.equal(payload.sha, 'first');
      remote.tasks[0].title = 'concurrent remote edit';
      remote.tasks[0].updatedAt = '2027-01-01T00:00:00Z';
      revision = 'second';
      return response({}, 409);
    }
    assert.equal(payload.sha, 'second');
    remote = JSON.parse(Buffer.from(payload.content, 'base64').toString('utf8'));
    return response({});
  });
  await db.run(memory => { memory.tasks.push({ ...memory.tasks[0], id: 'new-local', title: 'local edit' }); });
  await synchronizeBrowser(config, db, transport);
  assert.equal(writes, 2);
  assert.ok(remote.tasks.some(task => task.id === 'new-local'));
  assert.equal(remote.tasks.find(task => task.id === 'task').title, 'concurrent remote edit');
  assert.equal((await db.read()).tasks.find(task => task.id === 'task').title, 'concurrent remote edit');
});

test('a local write during the download is merged, and cancellation cannot import remote data', async t => {
  const db = await database(t);
  let uploaded;
  const transport = { read: async () => {
    await db.run(memory => { memory.tasks[0].title = 'local during fetch'; memory.tasks[0].updatedAt = '2027-01-01T00:00:00Z'; });
    return { document: structuredClone(fixture), revision: 'one', legacy: false };
  }, write: async doc => { uploaded = doc; } };
  await synchronizeBrowser(config, db, transport);
  assert.equal(uploaded.tasks[0].title, 'local during fetch');
  const before = documentPayload(localDocument(await db.read()));
  let current = true;
  await assert.rejects(synchronizeBrowser(config, db, { read: async () => { current = false; return { document: cases[0].remote }; }, write: async () => assert.fail('write after cancellation') }, () => current), /状态已变化/);
  assert.equal(documentPayload(localDocument(await db.read())), before);
});

test('a restore or connection change in another tab stops an old download before applying it', async t => {
  for (const replacement of ['restore', 'config']) {
    const db = await database(t);
    const other = new BrowserDatabase(db.name);
    t.after(() => other.close());
    await assert.rejects(synchronizeBrowser(config, db, {
      read: async () => {
        await other.run(memory => {
          memory.tasks[0].title = 'restored local data';
          if (replacement === 'restore') delete memory.syncState;
          else memory.settings['pwa.sync'] = JSON.stringify({ ...safeWebConfig(config), repo: 'example/different' });
        });
        return { document: structuredClone(cases[0].remote), revision: 'old', legacy: false };
      },
      write: async () => assert.fail('old sync must not upload after replacement'),
    }), replacement === 'restore' ? /本地数据已被替换/ : /状态已变化/);
    assert.equal((await db.read()).tasks[0].title, 'restored local data');
  }
});

test('WebDAV refuses writes without exposed ETag and uses conditional writes when available', async () => {
  const cfg = { ...EMPTY_SYNC, provider: 'webdav', url: 'https://dav.example.invalid/root', username: 'test-user', password: 'test-password' };
  const requests = [];
  const transport = new WebSyncTransport(cfg, async (url, options) => { requests.push([url, options]); return response(null, options.method === 'MKCOL' ? 405 : 204); }, ['https://dav.example.invalid']);
  await assert.rejects(transport.write(fixture, { document: fixture, revision: null, legacy: false }), /ETag/);
  assert.equal(requests.length, 0);
  await transport.write(fixture, { document: fixture, revision: '"etag-1"', legacy: false });
  assert.equal(requests.at(-1)[1].headers['if-match'], '"etag-1"');
  assert.ok(requests.at(-1)[0].endsWith('/PeoplesTodo-Sync/peoples-todo-sync.json'));
});

test('legacy attachment migration is blocked outside GitHub instead of publishing broken references', async () => {
  const cfg = { ...EMPTY_SYNC, provider: 's3', bucket: 'test-bucket', region: 'us-east-1', accessKey: 'test-access-key', secretKey: 'test-secret-key' };
  const transport = new WebSyncTransport(cfg, async () => assert.fail('network write'), ['https://s3.us-east-1.amazonaws.com']);
  await assert.rejects(transport.write(fixture, { document: fixture, revision: null, legacy: true }), /原生版/);
});

test('S3 signing includes exact payload, timestamp and condition and never sets the browser Host header', async () => {
  const cfg = { ...EMPTY_SYNC, region: 'us-east-1', accessKey: 'test-access-key', secretKey: 'test-secret-key' };
  const url = new URL('https://s3.us-east-1.amazonaws.com/test-bucket/PeoplesTodo-Sync/test.json');
  const headers = await signS3(cfg, url, 'PUT', '{}', new Date('2026-01-01T00:00:00Z'), ['if-none-match', '*']);
  assert.equal(headers['x-amz-date'], '20260101T000000Z');
  assert.equal(headers['x-amz-content-sha256'], '44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a');
  assert.equal(headers['if-none-match'], '*');
  assert.equal(headers.host, undefined);
  assert.match(headers.Authorization, /SignedHeaders=host;if-none-match;x-amz-content-sha256;x-amz-date/);
});

test('malformed remote files and oversized responses are rejected without a write', async () => {
  const transport = new WebSyncTransport(config, async url => !url.includes('/contents/')
    ? response({ private: true, default_branch: 'main' }) : response(file({ ...fixture, tasks: [{ ...fixture.tasks[0], listId: 'missing' }] })));
  await assert.rejects(transport.read());
  const tooLarge = new WebSyncTransport(config, async () => response({}, 200, { 'content-length': String(50 * 1024 * 1024) }));
  await assert.rejects(tooLarge.read(), /大小限制/);
  assert.ok(new SyncConflictError() instanceof Error);
});
