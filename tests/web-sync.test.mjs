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
globalThis.localStorage = { getItem: /** 从测试用内存存储读取旧版数据或设置值，不访问真实浏览器存储 */ () => null, removeItem: /** 清除测试内存中的旧版存储值 */ () => {} };
const config = { ...EMPTY_SYNC, provider: 'github', repo: 'example/private', token: 'synthetic-token' };
/** 构造 JSON HTTP 响应供同步传输测试使用 */
const response = (value, status = 200, headers = {}) => new Response(value == null ? null : JSON.stringify(value), { status, headers });
/** 把同步文档编码成模拟 GitHub 文件响应并附上版本 SHA */
function file(doc, sha = 'revision-one') { return { type: 'file', encoding: 'base64', sha, content: toBase64(new TextEncoder().encode(JSON.stringify(doc))) }; }
/** 创建独立测试数据库并登记用例结束时关闭连接 */
async function database(t) {
  const db = new BrowserDatabase(`sync-${crypto.randomUUID()}`);
  t.after(/* 在用例结束后关闭本测试创建的数据库连接 */ () => db.close());
  await db.run(/* 在隔离数据库事务中修改测试数据库记录，验证本测试文件的状态、持久化或接口行为的提交、回滚或并发读取结果 */ memory => Object.assign(memory, structuredClone(fixture)));
  return db;
}

test('web and native merges use the same independently specified protocol cases', /* 验证网页端同步合并符合共享协议案例 */ () => {
  for (const item of cases) assert.deepEqual(mergeDocuments(validateSyncDocument(item.local), validateSyncDocument(item.remote)), item.expected, item.name);
  assert.equal(compareClocks('2026-01-01T00:00:00.000001Z', '2026-01-01T00:00:00Z'), 1);
  assert.equal(compareClocks('2026-01-01T08:00:00+08:00', '2026-01-01T00:00:00Z'), 0);
});

test('a stale-device rename cannot remove the default handoff after list deletion', /* 验证旧设备重命名不会在删除后移除默认清单交接 */ () => {
  const original = structuredClone(fixture);
  const inbox = { ...original.lists[0], isDefault: true, deletedAt: null, updatedAt: '2026-01-01T00:00:00Z' };
  const replacement = { ...inbox, id: 'synthetic-replacement', isDefault: false, sortOrder: inbox.sortOrder + 1 };
  original.lists = [inbox, replacement];
  const local = structuredClone(original), remote = structuredClone(original);
  local.lists[0] = { ...inbox, isDefault: false, deletedAt: '2026-01-02T00:00:00Z', updatedAt: '2026-01-02T00:00:00Z' };
  local.lists[1] = { ...replacement, isDefault: true, updatedAt: '2026-01-02T00:00:00Z' };
  remote.lists[1] = { ...replacement, name: 'renamed on stale device', updatedAt: '2026-01-03T00:00:00Z' };
  for (const merged of [mergeDocuments(local, remote), mergeDocuments(remote, local)]) {
    const checked = validateSyncDocument(merged);
    assert.ok(checked.lists.find(/* 查找标识与目标记录一致的数据项，以核对旧设备重命名不会在删除后移除默认清单交接 */ list => list.id === inbox.id).deletedAt);
    assert.equal(checked.lists.filter(/* 筛选符合删除标记、默认标记条件的数据项，以核对旧设备重命名不会在删除后移除默认清单交接 */ list => !list.deletedAt && list.isDefault).length, 1);
    assert.equal(checked.lists.find(/* 查找标识与目标记录一致的数据项，以核对旧设备重命名不会在删除后移除默认清单交接 */ list => list.id === replacement.id).isDefault, true);
    assert.equal(checked.lists.find(/* 查找标识与目标记录一致的数据项，以核对旧设备重命名不会在删除后移除默认清单交接 */ list => list.id === replacement.id).name, 'renamed on stale device');
  }
  remote.lists[1].deletedAt = remote.lists[1].updatedAt;
  assert.throws(/* 调用validateSyncDocument触发预期失败，核对旧设备重命名不会在删除后移除默认清单交接中的错误拒绝条件 */ () => validateSyncDocument(mergeDocuments(local, remote)), /默认清单/);
});

test('sync excludes credentials, local backup and update settings but preserves attachments', /* 验证同步排除凭据及本地设置但保留附件 */ () => {
  const memory = structuredClone(fixture);
  memory.settings['sync.config'] = 'synthetic-token';
  memory.settings['pwa.sync'] = 'private-endpoint';
  memory.settings['updates.config'] = 'private-update';
  const doc = localDocument(memory);
  assert.deepEqual(doc.settings, { theme: 'light' });
  const remote = validateSyncDocument(fixture);
  assert.deepEqual(mergeDocuments(doc, remote).attachments, fixture.attachments);
});

test('provider validation blocks arbitrary origins, HTTP, credentials and escaping paths', /* 验证提供方配置拒绝任意来源、HTTP、凭据和越界路径 */ () => {
  assert.doesNotThrow(/* 执行允许通过的输入并确认不会抛出异常 */ () => validateWebConfig(config));
  for (const url of ['http://api.github.com', 'https://api.github.com' + '@' + 'evil.invalid', 'https://evil.invalid', 'https://api.github.com/?token=abc']) {
    assert.throws(/* 调用validateWebConfig触发预期失败，核对提供方配置拒绝任意来源、HTTP、凭据和越界路径中的错误拒绝条件 */ () => validateWebConfig({ ...config, url }));
  }
  for (const path of ['../private', '/absolute', 'a//b', 'a\\b', 'https://evil.invalid']) assert.throws(/* 调用validateWebConfig触发预期失败，核对提供方配置拒绝任意来源、HTTP、凭据和越界路径中的错误拒绝条件 */ () => validateWebConfig({ ...config, path }));
  assert.equal(safeWebConfig(config).token, '');
});

test('GitHub requires a private repository and validates branches before creating files', /* 验证 GitHub 读取时拒绝公开仓库并校验分支是否存在 */ async () => {
  const requests = [];
  const transport = new WebSyncTransport(config, /* 根据请求网址和方法构造GitHub 写入前要求私有仓库并校验分支所需的模拟 HTTP 响应，不访问真实网络 */ async (url, options) => {
    requests.push([url, options]); return response({ private: false, default_branch: 'main' });
  });
  await assert.rejects(transport.read(), /私有/);
  assert.equal(requests.length, 1);
  assert.equal(requests[0][1].credentials, 'omit');
  assert.equal(requests[0][1].redirect, 'error');
  const missingBranch = new WebSyncTransport(config, /* 根据请求网址和方法构造GitHub 写入前要求私有仓库并校验分支所需的模拟 HTTP 响应，不访问真实网络 */ async url => url.includes('/branches/') ? response({}, 404) : response({ private: true, default_branch: 'main' }));
  await assert.rejects(missingBranch.read(), /404/);
});

test('transport preserves the browser receiver required by native fetch', /* 验证传输请求保留原生 fetch 所需浏览器 this 接收者 */ async () => {
  const transport = new WebSyncTransport(config, /* 返回传输请求保留原生 fetch 所需浏览器 this 接收者所需的合成 HTTP 响应，用于控制远端状态或错误头信息 */ async function () {
    assert.equal(this, globalThis);
    return response({ private: false });
  });
  await assert.rejects(transport.read(), /私有/);
});

test('GitHub writes use the SHA from the read and conflicts trigger a fresh merge', /* 验证GitHub 写入使用读取所得 SHA 且冲突后重新合并 */ async t => {
  const db = await database(t);
  let remote = structuredClone(fixture), revision = 'first', writes = 0;
  const transport = new WebSyncTransport(config, /* 根据请求网址和方法构造GitHub 写入使用读取所得 SHA 且冲突后重新合并所需的模拟 HTTP 响应，不访问真实网络 */ async (url, options) => {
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
  await db.run(/* 在隔离数据库事务中追加合成任务，验证GitHub 写入使用读取所得 SHA 且冲突后重新合并的并发保留或本地写入合并 */ memory => { memory.tasks.push({ ...memory.tasks[0], id: 'new-local', title: 'local edit' }); });
  await synchronizeBrowser(config, db, transport);
  assert.equal(writes, 2);
  assert.ok(remote.tasks.some(/* 检查是否存在满足标识条件的数据项，以核对GitHub 写入使用读取所得 SHA 且冲突后重新合并 */ task => task.id === 'new-local'));
  assert.equal(remote.tasks.find(/* 查找标识与目标记录一致的数据项，以核对GitHub 写入使用读取所得 SHA 且冲突后重新合并 */ task => task.id === 'task').title, 'concurrent remote edit');
  assert.equal((await db.read()).tasks.find(/* 查找标识与目标记录一致的数据项，以核对GitHub 写入使用读取所得 SHA 且冲突后重新合并 */ task => task.id === 'task').title, 'concurrent remote edit');
});

test('a local write during the download is merged, and cancellation cannot import remote data', /* 验证下载期间本地写入参与合并且取消时不导入远端数据 */ async t => {
  const db = await database(t);
  let uploaded;
  const transport = { read: /** 返回测试传输准备的远端同步文档、版本信息和兼容标记 */ async () => {
    await db.run(/* 在隔离数据库事务中修改任务的标题，验证下载期间本地写入参与合并且取消时不导入远端数据的提交、回滚或并发读取结果 */ memory => { memory.tasks[0].title = 'local during fetch'; memory.tasks[0].updatedAt = '2027-01-01T00:00:00Z'; });
    return { document: structuredClone(fixture), revision: 'one', legacy: false };
  }, write: /** 接收合并后的同步文档并记录上传负载，供后续比较 */ async doc => { uploaded = doc; } };
  await synchronizeBrowser(config, db, transport);
  assert.equal(uploaded.tasks[0].title, 'local during fetch');
  const before = documentPayload(localDocument(await db.read()));
  let current = true;
  await assert.rejects(synchronizeBrowser(config, db, { read: /** 模拟读取远端期间同步状态已变化，并返回迟到的远端文档以验证其不会应用 */ async () => { current = false; return { document: cases[0].remote }; }, write: /** 作为同步写入禁止调用保护桩，若取消或拒绝迁移后仍尝试上传则立即失败 */ async () => assert.fail('write after cancellation') }, /* 返回同步任务仍可应用结果的状态标记，用于在连接变化后阻止旧下载写回 */ () => current), /状态已变化/);
  assert.equal(documentPayload(localDocument(await db.read())), before);
});

test('a restore or connection change in another tab stops an old download before applying it', /* 验证另一标签页恢复或改连接时旧下载不能覆盖新状态 */ async t => {
  for (const replacement of ['restore', 'config']) {
    const db = await database(t);
    const other = new BrowserDatabase(db.name);
    t.after(/* 在用例结束后关闭本测试创建的数据库连接 */ () => other.close());
    await assert.rejects(synchronizeBrowser(config, db, {
      read: /** 返回测试传输准备的远端同步文档、版本信息和兼容标记 */ async () => {
        await other.run(/* 在隔离数据库事务中修改任务的标题，验证另一标签页恢复或改连接时旧下载不能覆盖新状态的提交、回滚或并发读取结果 */ memory => {
          memory.tasks[0].title = 'restored local data';
          if (replacement === 'restore') delete memory.syncState;
          else memory.settings['pwa.sync'] = JSON.stringify({ ...safeWebConfig(config), repo: 'example/different' });
        });
        return { document: structuredClone(cases[0].remote), revision: 'old', legacy: false };
      },
      write: /** 作为同步写入禁止调用保护桩，若取消或拒绝迁移后仍尝试上传则立即失败 */ async () => assert.fail('old sync must not upload after replacement'),
    }), replacement === 'restore' ? /本地数据已被替换/ : /状态已变化/);
    assert.equal((await db.read()).tasks[0].title, 'restored local data');
  }
});

test('WebDAV refuses writes without exposed ETag and uses conditional writes when available', /* 验证WebDAV 无 ETag 时拒绝写入并在有 ETag 时使用条件请求 */ async () => {
  const cfg = { ...EMPTY_SYNC, provider: 'webdav', url: 'https://dav.example.invalid/root', username: 'test-user', password: 'test-password' };
  const requests = [];
  const transport = new WebSyncTransport(cfg, /* 根据请求网址和方法构造WebDAV 无 ETag 时拒绝写入并在有 ETag 时使用条件请求所需的模拟 HTTP 响应，不访问真实网络 */ async (url, options) => { requests.push([url, options]); return response(null, options.method === 'MKCOL' ? 405 : 204); }, ['https://dav.example.invalid']);
  await assert.rejects(transport.write(fixture, { document: fixture, revision: null, legacy: false }), /ETag/);
  assert.equal(requests.length, 0);
  await transport.write(fixture, { document: fixture, revision: '"etag-1"', legacy: false });
  assert.equal(requests.at(-1)[1].headers['if-match'], '"etag-1"');
  assert.ok(requests.at(-1)[0].endsWith('/PeoplesTodo-Sync/peoples-todo-sync.json'));
});

test('legacy attachment migration is blocked outside GitHub instead of publishing broken references', /* 验证非 GitHub 提供方阻止会留下失效引用的旧附件迁移 */ async () => {
  const cfg = { ...EMPTY_SYNC, provider: 's3', bucket: 'test-bucket', region: 'us-east-1', accessKey: 'test-access-key', secretKey: 'test-secret-key' };
  const transport = new WebSyncTransport(cfg, /* 作为非 GitHub 提供方阻止会留下失效引用的旧附件迁移中的禁止调用保护桩，一旦执行便立即失败以证明不应触发该路径 */ async () => assert.fail('network write'), ['https://s3.us-east-1.amazonaws.com']);
  await assert.rejects(transport.write(fixture, { document: fixture, revision: null, legacy: true }), /原生版/);
});

test('S3 signing includes exact payload, timestamp and condition and never sets the browser Host header', /* 验证S3 签名绑定准确负载、时间和条件且不设置浏览器 Host */ async () => {
  const cfg = { ...EMPTY_SYNC, region: 'us-east-1', accessKey: 'test-access-key', secretKey: 'test-secret-key' };
  const url = new URL('https://s3.us-east-1.amazonaws.com/test-bucket/PeoplesTodo-Sync/test.json');
  const headers = await signS3(cfg, url, 'PUT', '{}', new Date('2026-01-01T00:00:00Z'), ['if-none-match', '*']);
  assert.equal(headers['x-amz-date'], '20260101T000000Z');
  assert.equal(headers['x-amz-content-sha256'], '44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a');
  assert.equal(headers['if-none-match'], '*');
  assert.equal(headers.host, undefined);
  assert.match(headers.Authorization, /SignedHeaders=host;if-none-match;x-amz-content-sha256;x-amz-date/);
});

test('malformed remote files and oversized responses are rejected without a write', /* 验证拒绝格式错误或超限的远端同步响应 */ async () => {
  const transport = new WebSyncTransport(config, /* 根据请求网址和方法构造拒绝格式错误或超限的远端文件且不执行写入所需的模拟 HTTP 响应，不访问真实网络 */ async url => !url.includes('/contents/')
    ? response({ private: true, default_branch: 'main' }) : response(file({ ...fixture, tasks: [{ ...fixture.tasks[0], listId: 'missing' }] })));
  await assert.rejects(transport.read());
  const tooLarge = new WebSyncTransport(config, /* 返回拒绝格式错误或超限的远端文件且不执行写入所需的合成 HTTP 响应，用于控制远端状态或错误头信息 */ async () => response({}, 200, { 'content-length': String(50 * 1024 * 1024) }));
  await assert.rejects(tooLarge.read(), /大小限制/);
  assert.ok(new SyncConflictError() instanceof Error);
});
