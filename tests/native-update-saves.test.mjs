import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

test('native save failures survive toast expiry and block installer launch until explicit recovery', /* 用合成原生 IPC 验证保存失败在提示消失后仍阻止安装，不接触数据库或真实安装器。 */ async () => {
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const previousError = console.error;
  const commands = [];
  let rejectWrites = true;
  const fakeWindow = new EventTarget();
  fakeWindow.__TAURI_INTERNALS__ = {
    /** 只模拟任务保存与批量恢复；测试显式切换保存故障，不启动真实原生操作。 */
    invoke: async (command) => {
      commands.push(command);
      assert.ok(['task_put', 'tasks_put'].includes(command));
      if (rejectWrites) throw new Error('synthetic native write failure');
    },
  };
  Object.defineProperty(globalThis, 'window', { configurable: true, value: fakeWindow });
  console.error = /* 合成错误已由断言检查，不污染全套测试输出。 */ () => undefined;
  let store;
  let appState;
  try {
    store = await import('../src/data/store.ts');
    appState = await import('../src/data/state/appState.ts');
    const { UpdateController } = await import('../src/data/updates.ts');
    const { prepareNativeUpdateInstall } = await import('../src/data/nativeUpdates.ts');
    const fixture = JSON.parse(readFileSync(new URL('./fixtures/browser-demo.json', import.meta.url), 'utf8'));
    assert.equal(store.backend.kind, 'tauri');
    appState.setState({
      status: 'ready', lists: fixture.lists, groups: fixture.groups ?? [],
      tasks: fixture.tasks, steps: fixture.steps ?? [], attachments: [], settings: { ...fixture.settings, sound: 'off' },
    });
    const task = store.getState().tasks.find(/* 选取可编辑的合成任务，避免已删除记录。 */ item => !item.deletedAt);
    assert.ok(task);
    store.updateTask(task.id, { title: 'synthetic unsaved native edit' });
    await store.waitForWrites();
    assert.ok(store.getState().saveError);
    assert.equal(store.getState().tasks.find(/* 检查失败写入仍保留在内存以供恢复。 */ item => item.id === task.id).title, 'synthetic unsaved native edit');
    store.dismissToast();
    assert.equal(store.getState().toast, null);
    assert.ok(store.getState().saveError, 'the persistent save error must outlive the toast');
    let bootstrapCalls = 0;
    const originalBootstrap = store.backend.bootstrap;
    store.backend.bootstrap = /* 持久保存错误存在时不允许新快照覆盖内存草稿。 */ async () => { bootstrapCalls++; throw new Error('unexpected refresh'); };
    try {
      await store.refreshFromBackend();
      assert.equal(bootstrapCalls, 0);
    } finally {
      store.backend.bootstrap = originalBootstrap;
    }
    const release = {
      version: '9.0.0', notes: ['synthetic release'],
      releaseUrl: 'https://github.com/Yanni102x/Zhexii/releases/tag/v9.0.0',
      assetName: 'Zhexii-9.0.0-windows-x64-setup.exe', size: 1, sha256: 'a'.repeat(64),
    };
    let installerCalls = 0;
    const controller = new UpdateController({
      /** 测试复用应用内存设置，不调用原生设置接口。 */
      readSettings: () => store.getState().settings,
      /** 仅模拟检查记录落入内存。 */
      saveSetting: async (key, value) => appState.setState({ settings: { ...store.getState().settings, [key]: value } }),
      /** 注入能力避免测试依赖宿主操作系统。 */
      supported: () => true,
      /** 返回明确的合成发布，不访问网络。 */
      provider: async () => release,
      /** 返回测试凭证，不创建安装文件。 */
      downloader: async () => ({ token: 'synthetic', version: release.version }),
      beforeInstall: prepareNativeUpdateInstall,
      /** 记录调用而不启动任何进程。 */
      installer: async () => { installerCalls++; },
    });
    await controller.check();
    await controller.download();
    await controller.install();
    assert.equal(installerCalls, 0);
    assert.equal(controller.getSnapshot().download.phase, 'ready');
    assert.match(controller.getSnapshot().download.error, /未保存/);
    assert.deepEqual(commands, ['task_put']);
    // 仅清空文案不能绕过未恢复的失败记录。
    appState.setState({ saveError: null });
    await controller.install();
    assert.equal(installerCalls, 0);
    assert.equal(store.getState().saveFailures.length, 1);
    rejectWrites = false;
    await store.retryFailedWrites();
    assert.equal(store.getState().saveFailures.length, 0);
    assert.equal(store.getState().saveError, null);
    assert.deepEqual(commands, ['task_put', 'tasks_put']);
    await controller.install();
    assert.equal(installerCalls, 1);
    assert.equal(controller.getSnapshot().download.phase, 'opened');
  } finally {
    store?.dismissToast();
    appState?.clearState();
    console.error = previousError;
    if (previousWindow) Object.defineProperty(globalThis, 'window', previousWindow);
    else delete globalThis.window;
  }
});
