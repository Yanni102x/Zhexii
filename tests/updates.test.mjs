import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  DEFAULT_UPDATE_CONFIG, UPDATE_CONFIG_KEY, UPDATE_HISTORY_KEY, UPDATE_INTERVALS,
  UpdateController, isUpdateCheckDue, nextUpdateCheckAt, parseUpdateConfig,
  parseUpdateHistory, simulateUpdateCheck, updateKey,
} from '../src/data/updates.ts';
import { APP_VERSION } from '../src/data/version.ts';

const start = Date.parse('2026-11-25T08:00:00Z');
const newer = { version: '999.0.0', notes: ['模拟更新'] };
const current = { version: APP_VERSION, notes: [] };
const historyFor = (config, release = newer) => ({
  key: updateKey(config), attemptedAt: new Date(start).toISOString(),
  checkedAt: new Date(start).toISOString(), release, error: null,
});

function fixture(config = {}, provider = async () => newer) {
  const settings = { [UPDATE_CONFIG_KEY]: JSON.stringify({ ...DEFAULT_UPDATE_CONFIG, ...config }) };
  let now = start;
  let calls = 0;
  const notices = [];
  const writes = [];
  const options = {
    readSettings: () => settings,
    saveSetting: async (key, value) => { writes.push(key); settings[key] = value; },
    provider: (...args) => { calls++; return provider(...args); },
    now: () => now,
    onAvailable: (release) => notices.push(release.version),
  };
  return {
    settings, notices, writes, options, controller: new UpdateController(options),
    advance: (ms) => { now += ms; }, calls: () => calls,
  };
}

test('update settings sanitize missing, invalid and imported values', () => {
  for (const raw of [undefined, '{broken', 'null', '[]', '1']) {
    assert.deepEqual(parseUpdateConfig(raw), DEFAULT_UPDATE_CONFIG);
  }
  assert.deepEqual(parseUpdateConfig(JSON.stringify({
    autoCheck: 'false', source: 'unknown', scenario: 'unknown', intervalHours: -1,
  })), DEFAULT_UPDATE_CONFIG);
  const wanted = { autoCheck: false, source: 'mirror', scenario: 'error', intervalHours: 168 };
  assert.deepEqual(parseUpdateConfig(JSON.stringify(wanted)), wanted);
});

test('hour/day/week schedules respect exact boundaries, saved attempts and clock rollback', () => {
  for (const { hours } of UPDATE_INTERVALS.filter((item) => item.hours > 0)) {
    const config = { ...DEFAULT_UPDATE_CONFIG, intervalHours: hours };
    const history = historyFor(config);
    assert.equal(isUpdateCheckDue(config, null, start, false), true);
    assert.equal(isUpdateCheckDue(config, history, start + hours * 3_600_000 - 1, false), false);
    assert.equal(isUpdateCheckDue(config, history, start + hours * 3_600_000, true), true);
    assert.equal(isUpdateCheckDue(config, history, start - 1, true), true);
    assert.equal(nextUpdateCheckAt(config, history), new Date(start + hours * 3_600_000).toISOString());
  }
});

test('startup frequency checks once per session and auto off never schedules', () => {
  const config = { ...DEFAULT_UPDATE_CONFIG, intervalHours: 0 };
  assert.equal(isUpdateCheckDue(config, historyFor(config), start, false), true);
  assert.equal(isUpdateCheckDue(config, null, start, true), false);
  assert.equal(nextUpdateCheckAt(config, historyFor(config)), null);
  assert.equal(isUpdateCheckDue({ ...config, autoCheck: false }, null, start, false), false);
});

test('old versions, other sources/scenarios and malformed history cannot produce false current status', () => {
  const config = DEFAULT_UPDATE_CONFIG;
  const history = historyFor(config);
  const raw = JSON.stringify(history);
  assert.deepEqual(parseUpdateHistory(raw, config), history);
  assert.equal(parseUpdateHistory(raw, { ...config, source: 'mirror' }), null);
  assert.equal(parseUpdateHistory(raw, { ...config, scenario: 'latest' }), null);
  for (const patch of [
    { key: 'old-version:origin:available' }, { attemptedAt: 'invalid' },
    { checkedAt: null }, { release: { version: 7, notes: [] } },
    { release: { version: '1.0.0', notes: [null] } }, { release: null },
  ]) {
    assert.equal(parseUpdateHistory(JSON.stringify({ ...history, ...patch }), config), null);
  }
});

test('manual checks remain available with auto off and save the real check result', async () => {
  const f = fixture({ autoCheck: false }, async () => current);
  await f.controller.tick();
  assert.equal(f.calls(), 0);
  const result = await f.controller.check();
  assert.deepEqual(result.release, current);
  assert.equal(result.checkedAt, new Date(start).toISOString());
  assert.equal(f.calls(), 1);
  assert.deepEqual(f.notices, []);
  assert.equal(JSON.parse(f.settings[UPDATE_HISTORY_KEY]).release.version, APP_VERSION);
});

test('concurrent manual and automatic checks share one request and notify once', async () => {
  let resolve;
  const f = fixture({}, () => new Promise((done) => { resolve = done; }));
  const auto = f.controller.tick();
  const manual = f.controller.check();
  assert.equal(auto, manual);
  assert.equal(f.controller.getSnapshot().checking, true);
  assert.equal(f.calls(), 1);
  resolve(newer);
  await auto;
  assert.equal(f.controller.getSnapshot().checking, false);
  assert.deepEqual(f.notices, [newer.version]);
  assert.deepEqual(f.writes, [UPDATE_HISTORY_KEY]);
});

test('failed checks are persisted and do not retry continuously; manual retry bypasses interval', async () => {
  let failing = true;
  const f = fixture({ intervalHours: 1 }, async () => {
    if (failing) throw new Error('模拟连接失败');
    return newer;
  });
  const failed = await f.controller.tick();
  assert.equal(failed.error, '模拟连接失败');
  assert.equal(failed.checkedAt, null);
  await f.controller.tick();
  assert.equal(f.calls(), 1);
  failing = false;
  f.advance(10_000);
  assert.equal((await f.controller.check()).error, null);
  await f.controller.tick();
  assert.equal(f.calls(), 2);
  f.advance(3_600_000);
  await f.controller.tick();
  f.advance(3_600_000);
  await f.controller.tick();
  assert.equal(f.calls(), 4);
  assert.deepEqual(f.notices, [newer.version]);
});

test('failure preserves the previous successful check time without calling the version current', async () => {
  let failing = false;
  const f = fixture({}, async () => {
    if (failing) throw new Error('离线');
    return current;
  });
  await f.controller.check();
  f.advance(30_000);
  failing = true;
  const result = await f.controller.check();
  assert.equal(result.checkedAt, new Date(start).toISOString());
  assert.equal(result.attemptedAt, new Date(start + 30_000).toISOString());
  assert.equal(result.release, null);
  assert.equal(result.error, '离线');
});

test('switching source cancels an in-flight result and preserves only the new source result', async () => {
  let finish;
  let capturedSignal;
  const f = fixture({}, async (config, signal) => {
    capturedSignal = signal;
    if (config.source === 'origin') return new Promise((resolve) => { finish = resolve; });
    return current;
  });
  const request = f.controller.check();
  const saved = f.controller.saveConfig({ source: 'mirror' });
  assert.equal(capturedSignal.aborted, true);
  finish(newer); // 即使未来的传输实现未及时响应取消，也不能保存过期结果。
  assert.equal(await request, null);
  await saved;
  assert.equal(f.settings[UPDATE_HISTORY_KEY], undefined);
  const mirrored = await f.controller.check();
  assert.match(mirrored.key, /:mirror:available$/);
  assert.deepEqual(mirrored.release, current);
});

test('turning automatic checks off suppresses a pending automatic notice', async () => {
  let finish;
  const f = fixture({}, () => new Promise((resolve) => { finish = resolve; }));
  const pending = f.controller.tick();
  const saved = f.controller.saveConfig({ autoCheck: false });
  finish(newer);
  await Promise.all([pending, saved]);
  assert.deepEqual(f.notices, []);
  await f.controller.tick();
  assert.equal(f.calls(), 1);
});

test('restart keeps daily check frequency but repeats startup checks in a new session', async () => {
  const daily = fixture();
  await daily.controller.tick();
  await new UpdateController(daily.options).tick();
  assert.equal(daily.calls(), 1);
  const startup = fixture({ intervalHours: 0 });
  await startup.controller.check();
  await startup.controller.tick();
  assert.equal(startup.calls(), 1);
  await new UpdateController(startup.options).tick();
  assert.equal(startup.calls(), 2);
});

test('storage failure is visible and does not claim a successful saved check or setting', async () => {
  const f = fixture();
  const controller = new UpdateController({ ...f.options, saveSetting: async () => { throw new Error('disk full'); } });
  assert.equal(await controller.check(), null);
  assert.match(controller.getSnapshot().error, /检查记录保存失败/);
  assert.deepEqual(f.notices, []);
  await controller.saveConfig({ source: 'mirror' });
  assert.match(controller.getSnapshot().error, /更新设置保存失败/);
  assert.equal(parseUpdateConfig(f.settings[UPDATE_CONFIG_KEY]).source, 'origin');
  assert.equal(controller.getSnapshot().saving, false);
});

test('importing a different source during a check discards the old result', async () => {
  let finish;
  const f = fixture({}, () => new Promise((resolve) => { finish = resolve; }));
  const pending = f.controller.tick();
  f.settings[UPDATE_CONFIG_KEY] = JSON.stringify({ ...DEFAULT_UPDATE_CONFIG, source: 'mirror' });
  finish(newer);
  assert.equal(await pending, null);
  assert.equal(f.settings[UPDATE_HISTORY_KEY], undefined);
  assert.deepEqual(f.notices, []);
});

test('simulation provides all three scenarios for both sources and supports cancellation', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const source of ['origin', 'mirror']) {
    for (const scenario of ['available', 'latest', 'error']) {
      const promise = simulateUpdateCheck({ ...DEFAULT_UPDATE_CONFIG, source, scenario }, new AbortController().signal);
      const result = scenario === 'error'
        ? assert.rejects(promise, /模拟连接失败/)
        : promise.then((release) => assert.equal(release.version === APP_VERSION, scenario === 'latest'));
      t.mock.timers.tick(900);
      await result;
    }
  }
  const abort = new AbortController();
  const pending = simulateUpdateCheck(DEFAULT_UPDATE_CONFIG, abort.signal);
  abort.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  await assert.rejects(simulateUpdateCheck(DEFAULT_UPDATE_CONFIG, abort.signal), { name: 'AbortError' });
});

test('simulated release includes complete repository-based notes and the Android settings back fix', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const pending = simulateUpdateCheck(DEFAULT_UPDATE_CONFIG, new AbortController().signal);
  t.mock.timers.tick(900);
  const release = await pending;
  assert.ok(release.notes.length >= 10);
  assert.ok(release.notes.some((note) => note.includes('设置二级页面按系统返回键')));
  assert.ok(release.notes.some((note) => note.includes('不包含附件、同步地址、密码或 Token')));
  assert.ok(release.notes.some((note) => note.includes('不会访问发布仓库或安装更新')));
});
