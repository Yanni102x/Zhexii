import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  DEFAULT_UPDATE_CONFIG, UPDATE_CONFIG_KEY, UPDATE_HISTORY_KEY, UPDATE_INTERVALS,
  UpdateController, compareUpdateVersions, isStableUpdateVersion, isUpdateAvailable,
  isUpdateCheckDue, nextUpdateCheckAt, parseUpdateConfig, parseUpdateHistory,
  parseUpdateRelease, updateKey,
} from '../src/data/updates.ts';
import { APP_VERSION } from '../src/data/version.ts';

const start = Date.parse('2026-12-05T08:00:00Z');
const newer = {
  version: '0.2.0', notes: ['真实发布说明'], releaseUrl: 'https://github.com/example/app/releases/tag/v0.2.0',
  assetName: 'PeoplesTodo_0.2.0_x64-setup.exe', size: 12_345, sha256: 'a'.repeat(64),
};
const current = { ...newer, version: APP_VERSION, assetName: `PeoplesTodo_${APP_VERSION}_setup.exe` };
/** 构造与设置匹配的有效真实发布历史，供调度和持久化用例复用。 */
function historyFor(config, release = newer, at = start) {
  const timestamp = new Date(at).toISOString();
  return { key: updateKey(config), attemptedAt: timestamp, checkedAt: timestamp, release, error: null };
}

/** 创建注入真实发布、下载、取消、安装及保存保护接口的隔离控制器夹具。 */
function fixture(config = {}, overrides = {}) {
  const settings = { [UPDATE_CONFIG_KEY]: JSON.stringify({ ...DEFAULT_UPDATE_CONFIG, ...config }) };
  let now = start;
  let providerCalls = 0;
  let downloaderCalls = 0;
  const notices = [];
  const writes = [];
  const injectedProvider = overrides.provider ?? (async () => newer);
  const injectedDownloader = overrides.downloader ?? (async (downloadConfig, release) => {
    return { token: `fixture-${downloaderCalls + 1}`, version: release.version };
  });
  const options = {
    ...overrides,
    /** 读取夹具中的当前设置，避免访问浏览器或真实 IPC。 */
    readSettings: () => settings,
    /** 保存更新设置或历史到夹具内存并记录写入键。 */
    saveSetting: async (key, value) => { writes.push(key); settings[key] = value; },
    /** 注入明确的真实发布字段并统计 provider 调用。 */
    provider: async (...args) => { providerCalls++; return injectedProvider(...args); },
    /** 注入返回内存凭证的下载实现，不触发原生通道。 */
    downloader: async (...args) => { downloaderCalls++; return injectedDownloader(...args); },
    /** 注入取消接口，确保测试不调用原生 IPC。 */
    cancelDownload: overrides.cancelDownload ?? (async () => undefined),
    /** 注入安装器接口，确保测试不打开外部程序。 */
    installer: overrides.installer ?? (async () => undefined),
    /** 注入保存保护接口，确保测试不访问应用存储。 */
    beforeInstall: overrides.beforeInstall ?? (async () => undefined),
    /** 在平台能力上显式启用控制器测试。 */
    supported: overrides.supported ?? (() => true),
    /** 返回测试控制的时钟值。 */
    now: () => now,
    /** 记录仅对可用高版本产生的通知。 */
    onAvailable: release => notices.push(release.version),
  };
  const controller = new UpdateController(options);
  return {
    settings, notices, writes, options, controller,
    /** 推进假时钟，不等待真实时间。 */
    advance: ms => { now += ms; },
    /** 返回真实 provider 的调用次数。 */
    providerCalls: () => providerCalls,
    /** 返回注入 downloader 的调用次数。 */
    downloaderCalls: () => downloaderCalls,
  };
}

/** 创建可手动完成的 Promise，用于确定性地测试取消和并发竞态。 */
function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

test('settings sanitize old simulation fields and invalid imported values', /** 验证设置忽略旧模拟字段并清理非法导入值。 */ () => {
  for (const raw of [undefined, '{broken', 'null', '[]', '1']) assert.deepEqual(parseUpdateConfig(raw), DEFAULT_UPDATE_CONFIG);
  assert.deepEqual(parseUpdateConfig(JSON.stringify({ autoCheck: 'false', source: 'unknown', scenario: 'error', intervalHours: -1 })), DEFAULT_UPDATE_CONFIG);
  const expected = { autoCheck: false, source: 'mirror', intervalHours: 168 };
  assert.deepEqual(parseUpdateConfig(JSON.stringify({ ...expected, scenario: 'available', fakeProgress: true })), expected);
});

test('stable semantic versions handle greater, equal, smaller and invalid values', /** 验证较大、相等、较小及非法稳定版本的比较结果。 */ () => {
  assert.equal(isStableUpdateVersion('0.1.2'), true);
  assert.equal(compareUpdateVersions('0.2.0', '0.1.2'), 1);
  assert.equal(compareUpdateVersions('0.1.2', '0.1.2'), 0);
  assert.equal(compareUpdateVersions('0.1.1', '0.1.2'), -1);
  assert.equal(compareUpdateVersions('1.0.0', '0.99.99'), 1);
  assert.equal(compareUpdateVersions('01.0.0', '0.1.2'), null);
  assert.equal(isUpdateAvailable(newer), true);
  assert.equal(isUpdateAvailable(current), false);
  assert.equal(isUpdateAvailable({ ...newer, version: '0.1.1' }), false);
});

test('release parser retains real metadata and rejects unsafe or incomplete release fields', /** 验证真实 Release 元数据校验及敏感字段剔除。 */ () => {
  assert.deepEqual(parseUpdateRelease({ ...newer, privatePath: 'C:/secret', token: 's' + 'ynthetic' }), newer);
  for (const patch of [
    { version: 'v0.2.0' }, { notes: [4] }, { releaseUrl: 'http://github.com/example' },
    { assetName: '  ' }, { size: -1 }, { size: 1.5 }, { sha256: 'bad' },
  ]) assert.equal(parseUpdateRelease({ ...newer, ...patch }), null);
  assert.equal(parseUpdateRelease(null), null);
});

test('schedule boundaries, saved attempts, startup checks and rollback remain intact', /** 验证检查周期边界、已尝试记录、启动策略及系统时钟回拨。 */ () => {
  for (const { hours } of UPDATE_INTERVALS.filter(item => item.hours > 0)) {
    const config = { ...DEFAULT_UPDATE_CONFIG, intervalHours: hours };
    const history = historyFor(config);
    assert.equal(isUpdateCheckDue(config, null, start, false), true);
    assert.equal(isUpdateCheckDue(config, history, start + hours * 3_600_000 - 1, false), false);
    assert.equal(isUpdateCheckDue(config, history, start + hours * 3_600_000, true), true);
    assert.equal(isUpdateCheckDue(config, history, start - 1, true), true);
    assert.equal(nextUpdateCheckAt(config, history), new Date(start + hours * 3_600_000).toISOString());
  }
  const startup = { ...DEFAULT_UPDATE_CONFIG, intervalHours: 0 };
  assert.equal(isUpdateCheckDue(startup, historyFor(startup), start, false), true);
  assert.equal(isUpdateCheckDue(startup, null, start, true), false);
  assert.equal(nextUpdateCheckAt(startup, historyFor(startup)), null);
  assert.equal(isUpdateCheckDue({ ...startup, autoCheck: false }, null, start, false), false);
});

test('real history is isolated by source and old simulated histories are discarded', /** 验证真实历史按来源隔离并淘汰旧模拟历史记录。 */ () => {
  const config = DEFAULT_UPDATE_CONFIG;
  const history = historyFor(config);
  assert.deepEqual(parseUpdateHistory(JSON.stringify(history), config), history);
  assert.equal(parseUpdateHistory(JSON.stringify(history), { ...config, source: 'mirror' }), null);
  assert.equal(parseUpdateHistory(JSON.stringify({ ...history, key: `${APP_VERSION}:origin:available` }), config), null);
  assert.deepEqual(parseUpdateHistory(JSON.stringify({ ...history, scenario: 'available' }), config), history);
  for (const patch of [
    { attemptedAt: 'invalid' }, { checkedAt: null }, { release: { ...newer, version: 8 } },
    { release: { ...newer, notes: [null] } },
  ]) assert.equal(parseUpdateHistory(JSON.stringify({ ...history, ...patch }), config), null);
  const emptyRelease = { ...history, release: null };
  assert.deepEqual(parseUpdateHistory(JSON.stringify(emptyRelease), config), emptyRelease);
});

test('manual checks work with automatic checks off and persist real releases or an empty release', /** 验证关闭自动检查后仍可手动检查并保存真实发布或空发布。 */ async () => {
  const f = fixture({ autoCheck: false });
  await f.controller.tick();
  assert.equal(f.providerCalls(), 0);
  const result = await f.controller.check();
  assert.deepEqual(result.release, newer);
  assert.equal(JSON.parse(f.settings[UPDATE_HISTORY_KEY]).release.assetName, newer.assetName);
  assert.deepEqual(f.notices, []);

  const empty = fixture({}, { provider: async () => null });
  const noRelease = await empty.controller.check();
  assert.equal(noRelease.release, null);
  assert.equal(noRelease.error, null);
  assert.ok(noRelease.checkedAt);
  assert.equal(parseUpdateHistory(empty.settings[UPDATE_HISTORY_KEY], DEFAULT_UPDATE_CONFIG).release, null);
});

test('concurrent manual and automatic checks share one request and only notify for a higher release', /** 验证并发检查共享请求且仅对真实高版本提示一次。 */ async () => {
  const pending = deferred();
  const f = fixture({}, { provider: () => pending.promise });
  const automatic = f.controller.tick();
  const manual = f.controller.check();
  assert.equal(automatic, manual);
  assert.equal(f.controller.getSnapshot().checking, true);
  pending.resolve(newer);
  await automatic;
  assert.equal(f.providerCalls(), 1);
  assert.deepEqual(f.notices, [newer.version]);

  const equal = fixture({}, { provider: async () => current });
  await equal.controller.tick();
  assert.deepEqual(equal.notices, []);
});

test('failed real checks persist errors, keep last successful time and allow manual retry', /** 验证检查失败持久化、保留成功时间且可手动重试。 */ async () => {
  let fail = true;
  const f = fixture({ intervalHours: 1 }, { provider: async () => {
    if (fail) throw new Error('network unavailable');
    return newer;
  } });
  const failed = await f.controller.tick();
  assert.equal(failed.error, 'network unavailable');
  assert.equal(failed.checkedAt, null);
  await f.controller.tick();
  assert.equal(f.providerCalls(), 1);
  fail = false;
  f.advance(10_000);
  assert.equal((await f.controller.check()).release.version, newer.version);
  await f.controller.tick();
  assert.equal(f.providerCalls(), 2);
});

test('repository access errors keep a failed check and cannot reuse a stale downloadable release', /** 验证仓库404保留为检查失败，保留旧成功时间但清除旧发布，且不启动下载或伪造更新通知。 */ async () => {
  const error = '更新仓库 GitHub Yanni102x/Zhexii 返回 HTTP 404，可能尚未公开、已迁移或地址有误。请发布者确认地址和公开状态，或切换更新来源。';
  const f = fixture({}, { provider: async () => { throw error; } });
  f.settings[UPDATE_HISTORY_KEY] = JSON.stringify(historyFor(DEFAULT_UPDATE_CONFIG));
  f.advance(10_000);
  const failed = await f.controller.check();
  assert.equal(failed.error, error);
  assert.equal(failed.release, null);
  assert.equal(failed.checkedAt, new Date(start).toISOString());
  assert.equal(failed.attemptedAt, new Date(start + 10_000).toISOString());
  assert.deepEqual(parseUpdateHistory(f.settings[UPDATE_HISTORY_KEY], DEFAULT_UPDATE_CONFIG), failed);
  await f.controller.download();
  assert.equal(f.downloaderCalls(), 0);
  assert.equal(f.controller.getSnapshot().download.phase, 'idle');
  assert.deepEqual(f.notices, []);
});

test('source changes abort old checks and never persist a late callback', /** 验证切换来源取消旧检查并阻止迟到回调污染历史。 */ async () => {
  const oldRequest = deferred();
  let oldSignal;
  const f = fixture({}, { provider: (config, signal) => {
    if (config.source === 'origin') { oldSignal = signal; return oldRequest.promise; }
    return Promise.resolve(current);
  } });
  const oldCheck = f.controller.check();
  const change = f.controller.saveConfig({ source: 'mirror' });
  assert.equal(oldSignal.aborted, true);
  oldRequest.resolve(newer);
  assert.equal(await oldCheck, null);
  await change;
  assert.equal(f.settings[UPDATE_HISTORY_KEY], undefined);
  const mirror = await f.controller.check();
  assert.match(mirror.key, /:mirror:real-v1$/);
  assert.deepEqual(mirror.release, current);
});

test('turning automatic checks off suppresses a pending automatic high-version notice', /** 验证关闭自动检查后抑制在途自动检查的版本提示。 */ async () => {
  const pending = deferred();
  const f = fixture({}, { provider: () => pending.promise });
  const automatic = f.controller.tick();
  const save = f.controller.saveConfig({ autoCheck: false });
  pending.resolve(newer);
  await Promise.all([automatic, save]);
  assert.deepEqual(f.notices, []);
  await f.controller.tick();
  assert.equal(f.providerCalls(), 1);
});

test('startup scheduling repeats only for a new session while persisted daily checks remain due-aware', /** 验证启动检查按会话重置且每日检查遵守持久化间隔。 */ async () => {
  const daily = fixture();
  await daily.controller.tick();
  await new UpdateController(daily.options).tick();
  assert.equal(daily.providerCalls(), 1);
  const startup = fixture({ intervalHours: 0 });
  await startup.controller.check();
  await startup.controller.tick();
  assert.equal(startup.providerCalls(), 1);
  await new UpdateController(startup.options).tick();
  assert.equal(startup.providerCalls(), 2);
});

test('history and config persistence failures are surfaced without false success', /** 验证历史与设置持久化失败会显示错误且不冒报成功。 */ async () => {
  const f = fixture();
  const controller = new UpdateController({ ...f.options, saveSetting: async () => { throw new Error('disk full'); } });
  assert.equal(await controller.check(), null);
  assert.match(controller.getSnapshot().error, /检查记录保存失败/);
  await controller.saveConfig({ source: 'mirror' });
  assert.match(controller.getSnapshot().error, /更新设置保存失败/);
  assert.equal(parseUpdateConfig(f.settings[UPDATE_CONFIG_KEY]).source, 'origin');
  assert.equal(controller.getSnapshot().saving, false);
});

test('importing a new source invalidates a pending result and its late callback', /** 验证导入新来源设置后旧检查结果和迟到回调失效。 */ async () => {
  const pending = deferred();
  const f = fixture({}, { provider: () => pending.promise });
  const checking = f.controller.tick();
  f.settings[UPDATE_CONFIG_KEY] = JSON.stringify({ ...DEFAULT_UPDATE_CONFIG, source: 'mirror' });
  f.controller.syncConfig();
  pending.resolve(newer);
  assert.equal(await checking, null);
  assert.equal(f.settings[UPDATE_HISTORY_KEY], undefined);
  assert.deepEqual(f.notices, []);
});

test('download uses injected real byte progress and unknown totals stay indeterminate', /** 验证下载显示真实字节进度且未知总长保持不确定状态。 */ async () => {
  const download = deferred();
  let report;
  const f = fixture({}, { downloader: async (config, release, onProgress) => {
    report = onProgress;
    return download.promise;
  } });
  await f.controller.check();
  const request = f.controller.download();
  report({ downloaded: 37, total: null });
  assert.deepEqual(
    { downloaded: f.controller.getSnapshot().download.downloaded, total: f.controller.getSnapshot().download.total },
    { downloaded: 37, total: null },
  );
  report({ downloaded: 60, total: 120 });
  assert.deepEqual(
    { downloaded: f.controller.getSnapshot().download.downloaded, total: f.controller.getSnapshot().download.total },
    { downloaded: 60, total: 120 },
  );
  download.resolve({ token: 'test' + '-receipt', version: newer.version });
  await request;
  assert.equal(f.controller.getSnapshot().download.phase, 'ready');
  assert.equal(f.controller.getSnapshot().download.downloaded, 60);
});

test('parallel download clicks share the one active real download', /** 验证并发下载点击共用唯一的活动下载请求。 */ async () => {
  const download = deferred();
  const f = fixture({}, { downloader: () => download.promise });
  await f.controller.check();
  const first = f.controller.download();
  const second = f.controller.download();
  assert.equal(first, second);
  assert.equal(f.downloaderCalls(), 1);
  download.resolve({ token: 'fixture' + '-receipt', version: newer.version });
  await Promise.all([first, second]);
  assert.equal(f.controller.getSnapshot().download.phase, 'ready');
});

test('cancel waits for the old transfer, ignores its late progress and invalidates its receipt', /** 验证取消等待旧下载结算、忽略迟到进度并销毁下载凭证。 */ async () => {
  const download = deferred();
  let report;
  let cancelCalls = 0;
  const f = fixture({}, {
    downloader: async (config, release, onProgress) => { report = onProgress; return download.promise; },
    cancelDownload: async () => { cancelCalls++; },
  });
  await f.controller.check();
  const request = f.controller.download();
  report({ downloaded: 10, total: null });
  const cancellation = f.controller.cancelDownload();
  report({ downloaded: 99, total: 100 });
  assert.equal(f.controller.getSnapshot().download.phase, 'cancelling');
  assert.equal(f.controller.getSnapshot().download.downloaded, 10);
  download.resolve({ token: 'late' + '-receipt', version: newer.version });
  await Promise.all([request, cancellation]);
  assert.equal(cancelCalls, 1);
  assert.equal(f.controller.getSnapshot().download.phase, 'cancelled');
  await f.controller.install();
  assert.equal(f.controller.getSnapshot().download.phase, 'cancelled');
});

test('switching source during a download cancels it and prevents stale progress or receipt reuse', /** 验证下载期间切源会取消旧任务并阻止旧进度或凭证复用。 */ async () => {
  const download = deferred();
  let report;
  let cancelCalls = 0;
  const f = fixture({}, {
    downloader: async (config, release, onProgress) => {
      report = onProgress;
      return download.promise;
    },
    cancelDownload: async () => { cancelCalls++; },
  });
  await f.controller.check();
  const request = f.controller.download();
  const change = f.controller.saveConfig({ source: 'mirror' });
  report({ downloaded: 44, total: 100 });
  download.resolve({ token: 'old-source' + '-receipt', version: newer.version });
  await Promise.all([request, change]);
  assert.equal(cancelCalls, 1);
  assert.equal(parseUpdateConfig(f.settings[UPDATE_CONFIG_KEY]).source, 'mirror');
  assert.equal(f.controller.getSnapshot().download.phase, 'idle');
  assert.equal(f.controller.getSnapshot().download.downloaded, 0);
});

test('switching source after a ready download cancels and invalidates the staged receipt', /** 验证切源时即使下载已完成也会取消并清除旧凭证。 */ async () => {
  let cancelCalls = 0;
  const f = fixture({}, { cancelDownload: async () => { cancelCalls++; } });
  await f.controller.check();
  await f.controller.download();
  assert.equal(f.controller.getSnapshot().download.phase, 'ready');
  await f.controller.saveConfig({ source: 'mirror' });
  assert.equal(cancelCalls, 1);
  assert.equal(f.controller.getSnapshot().download.phase, 'idle');
  await f.controller.install();
  assert.equal(f.controller.getSnapshot().download.phase, 'idle');
});

test('installer runs only after an explicit second call and retries a failed save guard', /** 验证下载不自动安装且保存保护失败后显式点击可以重试。 */ async () => {
  let guardCalls = 0;
  let installerCalls = 0;
  const f = fixture({}, {
    beforeInstall: async () => { guardCalls++; if (guardCalls === 1) throw new Error('save failed'); },
    installer: async token => { installerCalls++; assert.equal(token, 'protected' + '-fixture'); },
    downloader: async (config, release) => ({ token: 'protected' + '-fixture', version: release.version }),
  });
  await f.controller.check();
  await f.controller.download();
  assert.equal(f.controller.getSnapshot().download.phase, 'ready');
  assert.equal(installerCalls, 0);
  await f.controller.install();
  assert.equal(installerCalls, 0);
  assert.equal(f.controller.getSnapshot().download.phase, 'ready');
  assert.equal(f.controller.getSnapshot().download.error, 'save failed');
  await f.controller.install();
  assert.equal(guardCalls, 2);
  assert.equal(installerCalls, 1);
  assert.equal(f.controller.getSnapshot().download.phase, 'opened');
});

test('installer failure consumes the receipt, offers redownload, and still requires explicit clicks', /** 验证安装器失败后凭证失效、重新下载并保持仅用户点击安装。 */ async () => {
  let attempts = 0;
  let downloads = 0;
  const usedTokens = [];
  const f = fixture({}, {
    downloader: async (config, release) => { downloads++; return { token: ['fixture', downloads].join('-'), version: release.version }; },
    installer: async token => {
      attempts++;
      usedTokens.push(token);
      if (attempts === 1) throw new Error('installer unavailable');
    },
  });
  await f.controller.check();
  await f.controller.download();
  assert.equal(downloads, 1);
  assert.equal(attempts, 0);
  await f.controller.install();
  assert.equal(attempts, 1);
  assert.equal(f.controller.getSnapshot().download.phase, 'error');
  assert.match(f.controller.getSnapshot().download.error, /installer unavailable/);
  await f.controller.download();
  assert.equal(downloads, 2);
  assert.equal(attempts, 1);
  assert.equal(f.controller.getSnapshot().download.phase, 'ready');
  await f.controller.install();
  assert.equal(attempts, 2);
  assert.deepEqual(usedTokens, [['fixture', 1].join('-'), ['fixture', 2].join('-')]);
  assert.equal(f.controller.getSnapshot().download.phase, 'opened');
});

