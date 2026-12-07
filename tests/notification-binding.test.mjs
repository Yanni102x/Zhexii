import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';
import * as notificationBinding from '../src/data/notificationBinding.ts';
const { NOTIFICATION_CHANNELS, QR_NOTIFICATION_CHANNELS, notificationChannelConfigs, notificationConnectionState, notificationCredentialFields, notificationCredentialValues, notificationCredentialsComplete, verifiedBindingUrl, watchNotificationBinding } = notificationBinding;

test('saved credentials are never reported online before gateway READY', /* 验证凭据已保存但网关未就绪时不显示在线 */ () => {
  const config = { configured: true, enabled: true, channel: 'qq', connection: { state: 'connecting', error: null } };
  assert.equal(notificationConnectionState(config), 'connecting');
  assert.equal(notificationConnectionState({ ...config, connection: { state: 'connected' } }), 'online');
  assert.equal(notificationConnectionState({ ...config, channel: 'slack', connection: { state: 'connected' } }), 'verified');
  assert.equal(notificationConnectionState({ ...config, connection: { state: 'error' } }), 'error');
  assert.equal(notificationConnectionState({ ...config, enabled: false }), 'paused');
  assert.equal(notificationConnectionState({ ...config, configured: false }), 'unbound');
});

test('credential configuration and WeChat activation are distinct from verified delivery', /* 验证凭据配置、微信激活和已验证送达状态分别处理 */ () => {
  const config = { configured: true, enabled: true, channel: 'discord', connection: { state: 'unchecked' } };
  assert.equal(notificationConnectionState(config), 'unchecked');
  assert.equal(notificationConnectionState({ ...config, channel: 'wechat', connection: { state: 'activation' } }), 'activation');
  assert.equal(notificationConnectionState({ ...config, channel: 'wechat', connection: { state: 'connected' } }), 'wechat_online');
  assert.equal(notificationConnectionState({ ...config, enabled: false }), 'paused');
});

test('WeChat QR codes must use the specific official pairing host and path', /* 验证微信授权二维码仅接受指定官方配对域名和路径 */ () => {
  const wechat = session({ channel: 'wechat', verificationUrl: 'https://liteapp.weixin.qq.com/q/synthetic' });
  assert.equal(new URL(verifiedBindingUrl(wechat)).hostname, 'liteapp.weixin.qq.com');
  for (const verificationUrl of ['https://liteapp.weixin.qq.com/', 'https://liteapp.weixin.qq.com/qrcode/synthetic',
    'https://liteapp.weixin.qq.com.evil.example/q/synthetic', ['https://user', 'liteapp.weixin.qq.com/q/synthetic'].join('@'),
    'http://liteapp.weixin.qq.com/q/synthetic', 'https://liteapp.weixin.qq.com:444/q/synthetic', 'https://q.qq.com/q/synthetic']) {
    assert.throws(/* 调用verifiedBindingUrl触发预期失败，核对微信授权二维码仅接受指定官方配对域名和路径中的错误拒绝条件 */ () => verifiedBindingUrl({ ...wechat, verificationUrl }));
  }
  assert.throws(/* 调用verifiedBindingUrl触发预期失败，核对微信授权二维码仅接受指定官方配对域名和路径中的错误拒绝条件 */ () => verifiedBindingUrl({ ...wechat, channel: 'feishu_bot' }));
  assert.throws(/* 调用verifiedBindingUrl触发预期失败，核对微信授权二维码仅接受指定官方配对域名和路径中的错误拒绝条件 */ () => verifiedBindingUrl({ ...wechat, channel: 'unknown' }));
});

/** 创建可覆盖字段的合成授权会话供绑定流程测试 */
const session = (patch = {}) => ({ id: 'synthetic', channel: 'qq', verificationUrl: 'https://q.qq.com/qqbot/openclaw/connect.html?task_id=synthetic', expiresAt: 60000, intervalMs: 5000, ...patch });
/** 提供可手动推进的假时钟与等待队列以确定性测试轮询间隔 */
function clock() {
  let time = 0;
  const waits = [];
  return { now: /** 读取假时钟当前时间 */ () => time, advance: /** 推进假时钟而不等待真实时间 */ ms => { time += ms; }, waits, wait: /** 记录轮询等待时长并推进假时钟 */ async ms => { waits.push(ms); time += ms; } };
}

test('QR URLs accept only official HTTPS authorization hosts', /* 验证授权二维码网址仅接受官方 HTTPS 主机 */ () => {
  assert.equal(new URL(verifiedBindingUrl(session())).hostname, 'q.qq.com');
  for (const verificationUrl of ['http://q.qq.com/', 'https://q.qq.com.evil.example/', 'https://' + ['user:password', 'q.qq.com/'].join('@'), 'https://q.qq.com:444/', 'https://liteapp.weixin.qq.com/q/synthetic', 'javascript:alert(1)']) {
    assert.throws(/* 调用verifiedBindingUrl触发预期失败，核对授权二维码网址仅接受官方 HTTPS 主机中的错误拒绝条件 */ () => verifiedBindingUrl(session({ verificationUrl })));
  }
});

test('removed Feishu app and bot channels cannot create authorization QR codes or credential payloads', /* 验证移除的飞书渠道不能生成授权码或凭据负载 */ () => {
  for (const channel of ['feishu', 'feishu_bot']) {
    for (const host of ['accounts.feishu.cn', 'open.feishu.cn', 'accounts.larksuite.com', 'open.larksuite.com', 'q.qq.com']) {
      assert.throws(/* 调用verifiedBindingUrl触发预期失败，核对移除的飞书渠道不能生成授权码或凭据负载中的错误拒绝条件 */ () => verifiedBindingUrl(session({ channel, verificationUrl: `https://${host}/oauth/confirm?user_code=synthetic` })));
    }
    assert.deepEqual(notificationCredentialFields(channel), []);
    assert.equal(notificationCredentialsComplete(channel, { app_id: 'synthetic', app_secret: 'synthetic' }), false);
  }
});

test('polls sequentially, follows slow_down, and stops on confirmed binding', /* 验证轮询保持串行、遵循延迟并在绑定确认后停止 */ async () => {
  const c = clock();
  const states = [{ status: 'waiting', intervalMs: 5000 }, { status: 'slow_down', intervalMs: 10000 }, { status: 'bound', intervalMs: 10000 }];
  let inFlight = 0;
  const seen = [];
  await watchNotificationBinding(session(), /* 模拟每次授权轮询返回的服务端状态，供用例验证顺序、间隔及终态处理 */ async () => {
    assert.equal(++inFlight, 1);
    await Promise.resolve();
    --inFlight;
    return states.shift();
  }, /* 记录轮询流程交付给界面的状态，供用例核对结果顺序与取消行为 */ r => seen.push(r.status), new AbortController().signal, c.wait, c.now);
  assert.deepEqual(seen, ['waiting', 'slow_down', 'bound']);
  assert.deepEqual(c.waits, [5000, 5000, 10000]);
  assert.equal(states.length, 0);
});

test('cancel during a pending network response suppresses late authorization', /* 验证取消中的请求忽略迟到的授权响应 */ async () => {
  const c = clock(), controller = new AbortController();
  let started;
  const requestStarted = new Promise(/* 发出异步操作已进入关键步骤的信号，供用例继续验证取消中的请求忽略迟到的授权响应 */ resolve => { started = resolve; });
  let finish;
  const results = [];
  const run = watchNotificationBinding(session(), /* 模拟每次授权轮询返回的服务端状态，供用例验证顺序、间隔及终态处理 */ () => { started(); return new Promise(/* 把异步执行器的完成出口交给用例控制，以验证取消中的请求忽略迟到的授权响应的等待与完成时序 */ resolve => { finish = resolve; }); }, /* 记录轮询流程交付给界面的状态，供用例核对结果顺序与取消行为 */ r => results.push(r), controller.signal, c.wait, c.now);
  await requestStarted;
  controller.abort();
  finish({ status: 'bound', intervalMs: 5000 });
  await run;
  assert.deepEqual(results, []);
});

test('an expired QR cannot poll or accept a late success', /* 验证二维码过期后不再轮询也不接受迟到成功 */ async () => {
  for (const expiresDuringRequest of [false, true]) {
    const c = clock(), results = [];
    let calls = 0;
    await watchNotificationBinding(session({ expiresAt: expiresDuringRequest ? 6000 : 4000 }), /* 模拟每次授权轮询返回的服务端状态，供用例验证顺序、间隔及终态处理 */ async () => {
      calls++; c.advance(1000); return { status: 'bound', intervalMs: 5000 };
    }, /* 记录轮询流程交付给界面的状态，供用例核对结果顺序与取消行为 */ r => results.push(r.status), new AbortController().signal, c.wait, c.now);
    assert.deepEqual(results, ['expired']);
    assert.equal(calls, expiresDuringRequest ? 1 : 0);
  }
});

test('terminal provider states stop polling and failures propagate', /* 验证提供方终态停止轮询且请求失败向上传播 */ async () => {
  for (const status of ['denied', 'expired', 'cancelled', 'verify_code']) {
    const c = clock(), results = [];
    let calls = 0;
    await watchNotificationBinding(session(), /* 模拟每次授权轮询返回的服务端状态，供用例验证顺序、间隔及终态处理 */ async () => { calls++; return { status, intervalMs: 5000 }; }, /* 记录轮询流程交付给界面的状态，供用例核对结果顺序与取消行为 */ r => results.push(r.status), new AbortController().signal, c.wait, c.now);
    assert.equal(calls, 1); assert.deepEqual(results, [status]);
  }
  const c = clock();
  await assert.rejects(watchNotificationBinding(session(), /* 模拟每次授权轮询返回的服务端状态，供用例验证顺序、间隔及终态处理 */ async () => { throw new Error('synthetic network failure'); }, /* 记录轮询流程交付给界面的状态，供用例核对结果顺序与取消行为 */ () => assert.fail('no successful result'), new AbortController().signal, c.wait, c.now), /synthetic network failure/);
});

test('pre-cancelled sessions and cancellation during the default timer never poll', /* 验证预先取消或计时等待中取消时不发起轮询 */ async () => {
  const controller = new AbortController();
  controller.abort();
  await watchNotificationBinding(session(), /* 模拟每次授权轮询返回的服务端状态，供用例验证顺序、间隔及终态处理 */ async () => assert.fail('cancelled request'), /* 记录轮询流程交付给界面的状态，供用例核对结果顺序与取消行为 */ () => assert.fail('cancelled result'), controller.signal);
  const next = new AbortController();
  const run = watchNotificationBinding(session({ expiresAt: Date.now() + 60000 }), /* 模拟每次授权轮询返回的服务端状态，供用例验证顺序、间隔及终态处理 */ async () => assert.fail('cancelled timer'), /* 记录轮询流程交付给界面的状态，供用例核对结果顺序与取消行为 */ () => assert.fail('cancelled result'), next.signal);
  next.abort(); await run;
});

/** 构造可覆盖连接状态的合成渠道配置 */
const configuredChannel = (channel, patch = {}) => ({ channel, enabled: true, configured: true, pendingCount: 0, failedCount: 0, lastError: null, connection: { state: 'unchecked', error: null }, ...patch });
/** 汇总渠道列表并生成兼容测试用的配置摘要 */
const configuration = channels => ({ enabled: channels.some(/* 汇总渠道设置时检查是否至少有一个渠道已启用 */ item => item.enabled), channel: channels[0]?.channel ?? null, configured: channels.length > 0, pendingCount: 0, failedCount: 0, lastError: null, connection: { state: 'idle', error: null }, channels });

test('channel collection is authoritative, including an empty list after disconnecting', /* 验证显式渠道集合权威且断开后空集合不回退旧摘要 */ () => {
  const qq = configuredChannel('qq'), slack = configuredChannel('slack', { enabled: false });
  const config = configuration([qq, slack, configuredChannel('telegram', { configured: false })]);
  assert.deepEqual(notificationChannelConfigs(config), [qq, slack]);
  assert.deepEqual(notificationChannelConfigs({ ...config, channels: [] }), []);
  const { channels, ...legacy } = configuration([qq]);
  assert.equal(notificationChannelConfigs(legacy)[0].channel, 'qq');
});

test('removed and unknown channels are ignored in collections and legacy summaries', /* 验证已移除及未知渠道不进入集合或旧格式摘要 */ () => {
  const retained = NOTIFICATION_CHANNELS.map(/* 把保留渠道名称转换为合成渠道配置，以核对已移除及未知渠道不进入集合或旧格式摘要 */ channel => configuredChannel(channel));
  const removed = ['dingtalk', 'wecom', 'wecom_app', 'matrix', 'imessage', 'whatsapp', 'feishu', 'feishu_bot', 'unknown'];
  assert.deepEqual(notificationChannelConfigs(configuration([...removed.map(/* 把已移除渠道名称转换为合成渠道配置，以核对已移除及未知渠道不进入集合或旧格式摘要 */ channel => configuredChannel(channel)), ...retained])), retained);
  for (const channel of removed) {
    const config = configuration([configuredChannel(channel)]);
    assert.deepEqual(notificationChannelConfigs(config), [], channel);
    const { channels, ...legacy } = config;
    assert.deepEqual(notificationChannelConfigs(legacy), [], `legacy ${channel}`);
    assert.deepEqual(notificationChannelConfigs({ ...legacy, channels: [] }), [], `empty ${channel}`);
  }
  for (const channel of NOTIFICATION_CHANNELS) {
    const { channels, ...legacy } = configuration([configuredChannel(channel)]);
    assert.equal(notificationChannelConfigs(legacy)[0].channel, channel, `legacy ${channel}`);
    assert.deepEqual(notificationChannelConfigs({ ...legacy, channels: [] }), [], `authoritative empty ${channel}`);
  }
});

test('only the six retained channels are available and only two support QR authorization', /* 验证只开放保留渠道且二维码能力限于指定渠道 */ () => {
  assert.deepEqual(NOTIFICATION_CHANNELS, ['wechat', 'qq', 'telegram', 'discord', 'slack', 'email']);
  assert.deepEqual(QR_NOTIFICATION_CHANNELS, ['qq', 'wechat']);
  for (const channel of NOTIFICATION_CHANNELS.filter(/* 筛选不支持二维码授权的通知渠道，以核对只开放保留渠道且二维码能力限于指定渠道 */ value => !QR_NOTIFICATION_CHANNELS.includes(value))) {
    assert.throws(/* 调用verifiedBindingUrl触发预期失败，核对只开放保留渠道且二维码能力限于指定渠道中的错误拒绝条件 */ () => verifiedBindingUrl(session({ channel })), channel);
  }
});

test('credential payloads include only retained channel fields and the selected Discord mode', /* 验证凭据负载只包含保留字段及选定的 Discord 接入方式 */ () => {
  assert.deepEqual(notificationCredentialValues('discord', { mode: 'webhook', webhook_url: ' https://example.invalid/bot ', bot_token: 'stale', channel_id: 'stale' }), {
    mode: 'webhook', webhook_url: 'https://example.invalid/bot',
  });
  assert.deepEqual(notificationCredentialValues('discord', { bot_token: 'synthetic', channel_id: '123', webhook_url: 'stale' }), { mode: 'bot', bot_token: 'synthetic', channel_id: '123' });
  assert.deepEqual(notificationCredentialValues('telegram', { bot_token: ' synthetic ', chat_id: ' -12345 ', message_thread_id: ' ', unknown: 'never submit' }), { bot_token: ' synthetic ', chat_id: '-12345' });
});

test('credential channels require complete replacements, explicit defaults and no blank optional fields', /* 验证凭据替换必须完整且默认值与可选空字段按规则处理 */ () => {
  const fixtures = {
    telegram: { bot_token: 'synthetic', chat_id: '1' },
    discord: { bot_token: 'synthetic', channel_id: '1' },
    slack: { bot_token: 'synthetic', channel_id: 'C123' },
    email: { smtp_host: 'smtp.example.invalid', username: 'synthetic', password: 'synthetic', from: 'sender' + '@' + 'example.invalid', to: 'recipient' + '@' + 'example.invalid' },
  };
  for (const [channel, values] of Object.entries(fixtures)) {
    assert.equal(notificationCredentialsComplete(channel, {}), false, channel);
    assert.equal(notificationCredentialsComplete(channel, values), true, channel);
    for (const item of notificationCredentialFields(channel, values).filter(/* 筛选符合optional、defaultValue条件的数据项，以核对凭据替换必须完整且默认值与可选空字段按规则处理 */ item => !item.optional && !item.defaultValue)) {
      assert.equal(notificationCredentialsComplete(channel, { ...values, [item.key]: ' ' }), false, `${channel}.${item.key}`);
    }
  }
  assert.equal(notificationCredentialsComplete('discord', { mode: 'webhook', ...fixtures.discord }), false, 'stale bot credentials cannot complete webhook mode');
  assert.equal(notificationCredentialsComplete('discord', { mode: 'webhook', webhook_url: 'https://example.invalid/bot' }), true);
  assert.equal(notificationCredentialsComplete('discord', { mode: 'bot', webhook_url: 'https://example.invalid/bot' }), false, 'stale webhook cannot complete bot mode');
  assert.equal(notificationCredentialValues('email', {}).smtp_port, '465');
  assert.equal(notificationCredentialValues('email', {}).smtp_security, 'tls');
});

// Exercise the component's actual handlers with isolated hooks and a mocked native bridge.
// No native process, task database, network connection or real account is used.
const componentSource = ts.transpileModule(readFileSync(new URL('../src/app/NotificationSettings.tsx', import.meta.url), 'utf8'), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true },
}).outputText;
/** 用隔离的 Hook、JSX 和原生桥接桩加载设置组件并暴露可控交互 */
function settingsHarness(initial, bridge = /* 默认桥接桩不返回命令结果，让组件按内建的模拟命令分支继续处理 */ () => undefined, overrides = {}) {
  const calls = [], slots = [], effects = [], intervals = new Map(), qrCalls = [];
  let index = 0, nextInterval = 1, tree;
  /** 构造供测试遍历的轻量 JSX 节点 */
  const makeNode = (type, props) => ({ type, props: props ?? {} });
  const hooks = {
    /** 模拟 React 状态槽并支持函数式状态更新 */
    useState(initialValue) {
      const slot = index++;
      if (!(slot in slots)) slots[slot] = typeof initialValue === 'function' ? initialValue() : initialValue;
      return [slots[slot], /* 模拟 React 函数式状态更新：以当前槽位值调用更新函数并写回新状态 */ value => { slots[slot] = typeof value === 'function' ? value(slots[slot]) : value; }];
    },
    /** 模拟跨渲染保留的 React 引用槽 */
    useRef(value) { const slot = index++; return slots[slot] ??= { current: value }; },
    /** 按依赖变化排队副作用并在重新运行前清理上次副作用 */
    useEffect(effect, deps) {
      const slot = index++, previous = slots[slot];
      if (!previous || deps.some(/* 比较依赖数组的每一项是否与上次快照不同，以决定是否重新运行副作用 */ (value, i) => !Object.is(value, previous.deps[i]))) {
        effects.push(/* 在副作用队列中安排一次执行：先清理旧副作用，再保存新依赖和清理函数 */ () => { previous?.cleanup?.(); slots[slot] = { deps, cleanup: effect() }; });
      }
    },
  };
  const exports = {};
  /** 记录组件发出的原生命令并交给测试桩返回结果 */
  const invoke = async (command, args) => {
    calls.push({ command, args });
    const result = bridge(command, args);
    if (result !== undefined) return result;
    if (command === 'notifications_get') return initial;
    if (command === 'notifications_binding_cancel') return;
    throw new Error(`Unexpected native command: ${command}`);
  };
  const dependencies = {
    react: hooks,
    'react/jsx-runtime': { jsx: makeNode, jsxs: makeNode, Fragment: 'Fragment' },
    '@tauri-apps/api/core': { invoke },
    qrcode: { toDataURL: /** 记录二维码生成参数并返回合成图片地址 */ async (...args) => { qrCalls.push(args); return 'data:image/png;base64,synthetic'; } },
    '@/components/ui': { Button: 'Button', Switch: 'Switch' },
    '@/components/Icon': { Icon: 'Icon' },
    '@/lib/i18n': { t: /** 以测试用键值和插值参数模拟翻译函数，供组件显示稳定文案 */ (key, values = []) => key.replace(/\{(\d+)\}/g, /* 把界面文案中的编号占位符替换为对应的参数文本 */ (_, i) => String(values[Number(i)])), systemMessage: String },
    '@/data/store': { /** 提供无副作用的提示桩，避免组件测试触发真实应用界面 */ showToast() {} },
    '@/data/notificationBinding': { ...notificationBinding, ...overrides },
  };
  vm.runInNewContext(componentSource, {
    exports, require: /** 从隔离依赖表解析组件模块并拒绝未登记依赖 */ name => { assert.ok(name in dependencies, name); return dependencies[name]; },
    AbortController, Date, crypto: { randomUUID: /** 为授权会话返回确定性的合成标识 */ () => 'synthetic-binding-id' },
    window: { setInterval: /** 记录组件注册的定时回调而不启动真实计时器 */ callback => { const id = nextInterval++; intervals.set(id, callback); return id; }, clearInterval: /** 从定时器映射中移除已清理的测试回调 */ id => intervals.delete(id) },
  });
  /** 重置 Hook 游标、渲染组件并执行排队副作用 */
  function render() { index = 0; tree = exports.NotificationSettings(); while (effects.length) effects.shift()(); return tree; }
  /** 递归展开 mock JSX 子节点以便断言界面结构 */
  function nodes(root) {
    if (arguments.length === 0) root = tree;
    if (Array.isArray(root)) return root.flatMap(/* 展开并收集node对应的子项，以核对隔离的通知设置组件测试夹具 */ node => nodes(node));
    if (!root || typeof root !== 'object') return [];
    return [root, ...nodes(root.props?.children)];
  }
  /** 把 mock JSX 树的可见子内容合成为文本 */
  function text(node) {
    if (Array.isArray(node)) return node.map(text).join('');
    if (node == null || typeof node === 'boolean') return '';
    return typeof node === 'object' ? text(node.props?.children) : String(node);
  }
  /** 在渲染树中定位满足条件的节点并在缺失时明确失败 */
  const find = (predicate, root) => { const result = nodes(root ?? tree).find(predicate); assert.ok(result, 'Expected settings element'); return result; };
  /** 按 CSS 类定位设置界面元素 */
  const element = className => find(/* 定位props、className、split匹配目标的数据项，以核对隔离的通知设置组件测试夹具 */ node => node.props.className?.split(' ').includes(className));
  /** 按显示文本定位指定按钮 */
  const button = (label, root) => find(/* 定位类型匹配目标的数据项，以核对隔离的通知设置组件测试夹具 */ node => node.type === 'Button' && text(node) === label, root);
  /** 模拟选择通知渠道并重新渲染组件 */
  const choose = label => { find(/* 定位类型、props、className匹配目标的数据项，以核对隔离的通知设置组件测试夹具 */ node => node.type === 'button' && node.props.className?.split(' ').includes('notification-channel') && nodes(node).some(/* 检查是否存在满足类型条件的数据项，以核对隔离的通知设置组件测试夹具 */ child => child.type === 'strong' && text(child) === label)).props.onClick(); render(); };
  /** 模拟表单输入变更并重新渲染组件 */
  const change = (label, value) => {
    const parent = find(/* 定位类型、props、children匹配目标的数据项，以核对隔离的通知设置组件测试夹具 */ node => node.type === 'label' && node.props.children[0] === label);
    find(/* 定位类型匹配目标的数据项，以核对隔离的通知设置组件测试夹具 */ node => node.type === 'input' || node.type === 'select', parent).props.onChange({ target: { value } }); render();
  };
  /** 等待异步组件工作进入下一轮任务后重新渲染 */
  const settle = async () => { await new Promise(/* 把异步执行器的完成出口交给用例控制，以验证隔离的通知设置组件测试夹具的等待与完成时序 */ resolve => setImmediate(resolve)); render(); };
  render();
  return { calls, qrCalls, nodes, text, find, element, button, choose, change, render, settle, intervals,
    /** 运行并清除 Hook 保存的副作用清理函数 */
    dispose() { for (const value of slots) value?.cleanup?.(); },
  };
}

test('component exposes only retained channels even when saved settings contain removed channels', /* 验证设置界面不展示已移除渠道或联系其服务 */ async () => {
  const removed = ['dingtalk', 'wecom', 'wecom_app', 'matrix', 'imessage', 'whatsapp', 'feishu', 'feishu_bot'];
  const h = settingsHarness(configuration(removed.map(/* 把已移除渠道名称转换为合成渠道配置，以核对设置界面不展示已移除渠道或联系其服务 */ channel => configuredChannel(channel))));
  try {
    await h.settle();
    const labels = h.nodes().filter(/* 筛选符合类型、props、className条件的数据项，以核对设置界面不展示已移除渠道或联系其服务 */ node => node.type === 'button' && node.props.className?.split(' ').includes('notification-channel'))
      .map(/* 把集合项转换为需要核对的文本、类型信息，以核对设置界面不展示已移除渠道或联系其服务 */ node => h.text(h.find(/* 定位类型匹配目标的数据项，以核对设置界面不展示已移除渠道或联系其服务 */ child => child.type === 'strong', node)));
    assert.deepEqual(labels, ['微信', 'QQ', 'Telegram', 'Discord', 'Slack', '电子邮件']);
    assert.equal(h.nodes().filter(/* 筛选符合props、className条件的数据项，以核对设置界面不展示已移除渠道或联系其服务 */ node => node.props.className === 'notification-overview').length, 0);
    assert.equal(h.calls.length, 1, 'discarding obsolete settings never contacts a channel');
  } finally { h.dispose(); }
});

test('component selection only edits; saving adds a channel and requires complete credentials', /* 验证选择渠道只编辑草稿且保存要求完整凭据 */ async () => {
  const original = [configuredChannel('qq', { connection: { state: 'connected', error: null } }), configuredChannel('telegram')];
  let saved = configuration(original);
  const h = settingsHarness(saved, /* 模拟组件调用原生通知命令并返回当前用例设定的渠道结果 */ (command, args) => {
    if (command === 'notifications_get') return saved;
    if (command === 'notifications_channel_save') {
      assert.deepEqual(JSON.parse(JSON.stringify(args)), { channel: 'slack', values: { bot_token: 'synthetic', channel_id: 'C123' } });
      return saved = configuration([...original, configuredChannel('slack')]);
    }
  });
  try {
    await h.settle();
    h.choose('Slack');
    assert.equal(h.calls.length, 1);
    assert.equal(h.nodes().filter(/* 筛选符合props、className条件的数据项，以核对选择渠道只编辑草稿且保存要求完整凭据 */ node => node.props.className === 'notification-overview').length, 2);
    assert.equal(h.button('保存渠道配置').props.disabled, true);
    await h.element('notification-credentials-form').props.onSubmit({ /** 阻止测试表单提交事件的默认行为 */ preventDefault() {} });
    assert.equal(h.calls.length, 1, 'an empty form cannot replace saved credentials');
    h.change('Bot Token', 'synthetic'); h.change('Channel ID', 'C123');
    assert.equal(h.button('保存渠道配置').props.disabled, false);
    h.element('notification-credentials-form').props.onSubmit({ /** 阻止测试表单提交事件的默认行为 */ preventDefault() {} });
    await h.settle();
    assert.equal(h.nodes().filter(/* 筛选符合props、className条件的数据项，以核对选择渠道只编辑草稿且保存要求完整凭据 */ node => node.props.className === 'notification-overview').length, 3);
    assert.deepEqual(saved.channels.slice(0, 2), original);
    assert.equal(h.find(/* 定位类型、props匹配目标的数据项，以核对选择渠道只编辑草稿且保存要求完整凭据 */ node => node.type === 'input' && node.props.type === 'password').props.value, '');
    assert.equal(h.calls.some(/* 检查是否存在满足command条件的数据项，以核对选择渠道只编辑草稿且保存要求完整凭据 */ call => call.command === 'notifications_test'), false, 'saving never sends messages');
    assert.equal(h.nodes().some(/* 检查是否存在满足props、className条件的数据项，以核对选择渠道只编辑草稿且保存要求完整凭据 */ node => node.props.className === 'notification-pairing'), false);
  } finally { h.dispose(); }
});

test('each card scopes enable, check, test and clear to its own channel; batch failures remain visible', /* 验证每张渠道卡片只操作本渠道且批量测试失败可见 */ async () => {
  let saved = configuration([configuredChannel('qq', { connection: { state: 'connected', error: null } }), configuredChannel('slack')]);
  const results = [{ channel: 'qq', success: false, error: 'synthetic QQ failure' }, { channel: 'slack', success: true, error: null }];
  const h = settingsHarness(saved, /* 模拟组件调用原生通知命令并返回当前用例设定的渠道结果 */ (command, args) => {
    if (command === 'notifications_get') return saved;
    if (command === 'notifications_test') return args.channel ? results.filter(/* 筛选符合渠道条件的数据项，以核对每张渠道卡片只操作本渠道且批量测试失败可见 */ result => result.channel === args.channel) : results;
    if (command === 'notifications_set_enabled') return saved = configuration(saved.channels.map(/* 把集合项转换为需要核对的渠道、值、启用状态信息，以核对每张渠道卡片只操作本渠道且批量测试失败可见 */ value => value.channel === args.channel ? { ...value, enabled: args.enabled } : value));
    if (command === 'notifications_check') return saved;
    if (command === 'notifications_clear') return saved = configuration(saved.channels.filter(/* 筛选符合渠道条件的数据项，以核对每张渠道卡片只操作本渠道且批量测试失败可见 */ value => value.channel !== args.channel));
  });
  /** 定位包含指定渠道名称的设置卡片 */
  const card = name => h.find(/* 定位props、className、nodes匹配目标的数据项，以核对每张渠道卡片只操作本渠道且批量测试失败可见 */ node => node.props.className === 'notification-overview' && h.nodes(node).some(/* 检查是否存在满足props、className、文本条件的数据项，以核对每张渠道卡片只操作本渠道且批量测试失败可见 */ child => child.props.className === 'notification-overview__eyebrow' && h.text(child) === name));
  try {
    await h.settle();
    h.find(/* 定位类型、props、label匹配目标的数据项，以核对每张渠道卡片只操作本渠道且批量测试失败可见 */ node => node.type === 'Switch' && node.props.label === '开启 QQ 远程提醒').props.onChange(); await h.settle();
    assert.deepEqual(JSON.parse(JSON.stringify(h.calls.at(-1))), { command: 'notifications_set_enabled', args: { channel: 'qq', enabled: false } });
    assert.equal(saved.channels.find(/* 定位渠道匹配目标的数据项，以核对每张渠道卡片只操作本渠道且批量测试失败可见 */ value => value.channel === 'slack').enabled, true);
    h.button('检查连接', card('Slack')).props.onClick(); await h.settle();
    assert.deepEqual(JSON.parse(JSON.stringify(h.calls.at(-1))), { command: 'notifications_check', args: { channel: 'slack' } });
    h.button('发送测试通知', card('Slack')).props.onClick(); await h.settle();
    assert.equal(h.calls.at(-1).args.channel, 'slack');
    h.button('测试全部启用渠道').props.onClick(); await h.settle();
    assert.deepEqual(JSON.parse(JSON.stringify(h.calls.at(-1).args)), {});
    const resultText = h.text(h.element('notification-test-results'));
    assert.match(resultText, /synthetic QQ failure/); assert.match(resultText, /Slack平台已接收测试请求/);
    h.button('解除本机绑定', card('Slack')).props.onClick(); await h.settle();
    assert.equal(h.calls.at(-1).args.channel, 'slack');
    assert.equal(saved.channels.length, 1); assert.equal(saved.channels[0].channel, 'qq');
  } finally { h.dispose(); }
});

test('mode changes clear credential drafts and expose only the selected connection fields', /* 验证切换接入模式清空草稿并仅显示对应连接字段 */ async () => {
  const h = settingsHarness(configuration([]));
  try {
    await h.settle(); h.choose('Discord');
    h.change('Bot Token', 'synthetic-bot'); h.change('Channel ID', '123');
    assert.equal(h.button('保存渠道配置').props.disabled, false);
    h.change('接入方式', 'webhook');
    assert.equal(h.nodes().some(/* 检查是否存在满足类型、props、children条件的数据项，以核对切换接入模式清空草稿并仅显示对应连接字段 */ node => node.type === 'label' && node.props.children[0] === 'Bot Token'), false);
    assert.equal(h.nodes().some(/* 检查是否存在满足类型、props、children条件的数据项，以核对切换接入模式清空草稿并仅显示对应连接字段 */ node => node.type === 'label' && node.props.children[0] === 'Channel ID'), false);
    assert.equal(h.button('保存渠道配置').props.disabled, true);
    h.change('Webhook 地址', 'https://example.invalid/bot');
    assert.equal(h.button('保存渠道配置').props.disabled, false);
    h.change('接入方式', 'bot');
    assert.equal(h.nodes().some(/* 检查是否存在满足类型、props、children条件的数据项，以核对切换接入模式清空草稿并仅显示对应连接字段 */ node => node.type === 'label' && node.props.children[0] === 'Webhook 地址'), false);
    const botToken = h.find(/* 定位类型、props、children匹配目标的数据项，以核对切换接入模式清空草稿并仅显示对应连接字段 */ node => node.type === 'label' && node.props.children[0] === 'Bot Token');
    assert.equal(h.find(/* 定位类型匹配目标的数据项，以核对切换接入模式清空草稿并仅显示对应连接字段 */ node => node.type === 'input', botToken).props.value, '');
    const channelId = h.find(/* 定位类型、props、children匹配目标的数据项，以核对切换接入模式清空草稿并仅显示对应连接字段 */ node => node.type === 'label' && node.props.children[0] === 'Channel ID');
    assert.equal(h.find(/* 定位类型匹配目标的数据项，以核对切换接入模式清空草稿并仅显示对应连接字段 */ node => node.type === 'input', channelId).props.value, '');
    assert.equal(h.button('保存渠道配置').props.disabled, true);
    h.change('接入方式', 'webhook');
    const webhook = h.find(/* 定位类型、props、children匹配目标的数据项，以核对切换接入模式清空草稿并仅显示对应连接字段 */ node => node.type === 'label' && node.props.children[0] === 'Webhook 地址');
    assert.equal(h.find(/* 定位类型匹配目标的数据项，以核对切换接入模式清空草稿并仅显示对应连接字段 */ node => node.type === 'input', webhook).props.value, '', 'switching modes discards the old webhook draft');
    h.choose('Slack');
    const slackLabel = h.find(/* 定位类型、props、children匹配目标的数据项，以核对切换接入模式清空草稿并仅显示对应连接字段 */ node => node.type === 'label' && node.props.children[0] === 'Channel ID');
    assert.equal(h.find(/* 定位类型匹配目标的数据项，以核对切换接入模式清空草稿并仅显示对应连接字段 */ node => node.type === 'input', slackLabel).props.pattern, undefined, 'Slack channel IDs can contain letters');
    assert.equal(h.calls.length, 1, 'editing connection modes never contacts a native service');
  } finally { h.dispose(); }
});

test('WeChat verification resumes the same QR session and cancellation suppresses late verification', /* 验证微信校验继续原二维码会话且取消后屏蔽迟到结果 */ async () => {
  for (const cancelDuringVerify of [false, true]) {
    let finishVerify, follows = 0;
    const sessionValue = session({ channel: 'wechat', verificationUrl: 'https://liteapp.weixin.qq.com/q/synthetic', expiresAt: Date.now() + 60000 });
    const h = settingsHarness(configuration([]), /* 模拟组件调用原生通知命令并返回当前用例设定的渠道结果 */ (command, args) => {
      if (command === 'notifications_binding_start') return sessionValue;
      if (command === 'notifications_binding_verify') {
        assert.equal(args.id, 'synthetic-binding-id'); assert.equal(args.code, '123456');
        return new Promise(/* 把异步执行器的完成出口交给用例控制，以验证微信校验继续原二维码会话且取消后屏蔽迟到结果的等待与完成时序 */ resolve => { finishVerify = resolve; });
      }
    }, {
      watchNotificationBinding: /** 替换轮询逻辑以验证组件对绑定结果和会话的处理 */ async (value, poll, onResult, signal) => {
        assert.equal(value, sessionValue); assert.equal(signal.aborted, false);
        follows++; onResult({ status: follows === 1 ? 'verify_code' : 'bound', intervalMs: 5000 });
      },
    });
    try {
      await h.settle(); h.choose('微信'); h.button('生成授权二维码').props.onClick(); await h.settle();
      h.change('微信安全校验数字', '123456'); h.element('notification-verify').props.onSubmit({ /** 阻止测试表单提交事件的默认行为 */ preventDefault() {} }); await h.settle();
      if (cancelDuringVerify) h.button('取消扫码').props.onClick();
      finishVerify(); await h.settle();
      assert.equal(follows, cancelDuringVerify ? 1 : 2);
      assert.equal(h.button(cancelDuringVerify ? '生成授权二维码' : '刷新二维码').props.disabled, false, 'verification cancellation cannot leave controls busy');
      if (cancelDuringVerify) assert.match(h.text(h.element('notification-pairing')), /扫码已取消/);
    } finally { h.dispose(); }
  }
});

test('switching away during a pending QR start cancels and suppresses a late QR result', /* 验证切换渠道取消进行中的二维码启动并丢弃迟到结果 */ async () => {
  let finish;
  const h = settingsHarness(configuration([]), /* 模拟组件调用原生通知命令并返回当前用例设定的渠道结果 */ command => command === 'notifications_binding_start' ? new Promise(/* 把异步执行器的完成出口交给用例控制，以验证切换渠道取消进行中的二维码启动并丢弃迟到结果的等待与完成时序 */ resolve => { finish = resolve; }) : undefined);
  try {
    await h.settle(); h.choose('QQ');
    h.button('生成授权二维码').props.onClick(); await h.settle();
    h.choose('Telegram');
    assert.equal(h.calls.at(-1).command, 'notifications_binding_cancel');
    finish(session({ channel: 'qq', verificationUrl: 'https://q.qq.com/qqbot/openclaw/connect.html?task_id=synthetic' }));
    await h.settle();
    assert.equal(h.qrCalls.length, 0);
    assert.equal(h.calls.at(-1).command, 'notifications_binding_cancel', 'late native start is canceled again');
    assert.equal(h.nodes().some(/* 检查是否存在满足props、className条件的数据项，以核对切换渠道取消进行中的二维码启动并丢弃迟到结果 */ node => node.props.className === 'notification-pairing'), false);
    assert.equal(h.button('保存渠道配置').props.disabled, true);
  } finally { h.dispose(); }
});
