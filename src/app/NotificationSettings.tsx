import { invoke } from '@tauri-apps/api/core';
import { useEffect, useRef, useState } from 'react';
import QRCode from 'qrcode';
import { Button, Switch } from '@/components/ui';
import { Icon } from '@/components/Icon';
import { systemMessage, t } from '@/lib/i18n';
import { showToast } from '@/data/store';
import {
  NOTIFICATION_CHANNELS, QR_NOTIFICATION_CHANNELS, notificationChannelConfigs, notificationConnectionState,
  notificationCredentialFields, notificationCredentialsComplete, notificationCredentialValues,
  verifiedBindingUrl, watchNotificationBinding,
  type BindingSession, type BindingState, type NotificationChannel, type NotificationChannelConfig,
  type NotificationConfig, type NotificationTestResult,
} from '@/data/notificationBinding';

const EMPTY: NotificationConfig = { enabled: false, channel: null, configured: false, pendingCount: 0, failedCount: 0, lastError: null, connection: { state: 'idle', error: null }, channels: [] };
type BindingRun = { id: string; controller: AbortController };

/** 返回通知渠道的界面名称。 */
function channelLabel(value: NotificationChannel) {
  switch (value) {
    case 'wechat': return t('微信');
    case 'email': return t('电子邮件');
    case 'qq': return 'QQ';
    case 'telegram': return 'Telegram';
    case 'discord': return 'Discord';
    case 'slack': return 'Slack';
  }
}

/** 返回渠道对应的授权或配置方式说明。 */
function channelDescription(value: NotificationChannel) {
  switch (value) {
    case 'wechat': return t('iLink 扫码绑定');
    case 'qq': return t('官方扫码绑定');
    case 'discord': return t('Bot 凭据或 Webhook');
    case 'telegram': case 'slack': return t('Bot 凭据');
    case 'email': return t('SMTP 加密连接');
  }
}

/** 根据连接状态生成提示，区分配置保存、连接检查与实际送达。 */
function connectionText(value: NotificationChannelConfig) {
  const state = notificationConnectionState(value);
  if (state === 'paused') return t('远程提醒已暂停');
  if (state === 'online') return t('QQ 机器人已上线');
  if (state === 'wechat_online') return t('微信会话已激活；请发送测试通知确认送达');
  if (state === 'activation') return t('请在手机微信的已绑定会话中发送一条消息以激活提醒，再检查连接');
  if (state === 'unchecked') return t('配置已保存；请发送测试通知确认权限和送达');
  if (state === 'verified') return t('连接检查通过；请发送测试通知确认送达');
  if (state === 'error') return t('渠道连接失败');
  if (state === 'unbound') return t('尚未绑定');
  if (value.channel === 'qq') return t('正在连接 QQ 机器人，请保持程序运行；上线确认最多等待 30 秒，失败后将提示原因');
  if (value.channel === 'wechat') return t('正在连接微信服务…');
  return t('正在检查渠道连接…');
}

/** 将凭据字段键转换为表单标签，未知键保留原文。 */
function credentialLabel(key: string) {
  switch (key) {
    case 'mode': return t('接入方式');
    case 'webhook_url': return t('Webhook 地址');
    case 'bot_token': return t('Bot Token');
    case 'chat_id': return t('Chat ID');
    case 'message_thread_id': return t('Topic / Thread ID（可选）');
    case 'channel_id': return t('Channel ID');
    case 'smtp_host': return t('SMTP 服务器');
    case 'smtp_port': return t('SMTP 端口');
    case 'smtp_security': return t('SMTP 连接安全');
    case 'username': return t('SMTP 用户名');
    case 'password': return t('SMTP 密码或应用专用密码');
    case 'from': return t('发件邮箱');
    case 'to': return t('收件邮箱（单个地址）');
    default: return key;
  }
}

/** 为接入模式和 SMTP 安全方式提供下拉选项。 */
function credentialOptions(key: string): [string, string][] | undefined {
  if (key === 'mode') return [['bot', t('Bot 凭据')], ['webhook', 'Webhook']];
  if (key === 'smtp_security') return [['tls', 'TLS'], ['starttls', 'STARTTLS']];
}

/** 为端口、线程及 Discord 渠道编号返回数字输入约束。 */
function credentialPattern(key: string, channel: NotificationChannel) {
  if (key === 'smtp_port' || key === 'message_thread_id' || (key === 'channel_id' && channel === 'discord')) return '[0-9]+';
}

/** 管理通知渠道配置、扫码绑定、连接诊断及测试请求，展示后端返回状态。 */
export function NotificationSettings() {
  const [config, setConfig] = useState<NotificationConfig>(EMPTY);
  const [channel, setChannel] = useState<NotificationChannel>('qq');
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [session, setSession] = useState<BindingSession | null>(null);
  const [qr, setQr] = useState('');
  const [status, setStatus] = useState<BindingState | 'idle' | 'creating' | 'error'>('idle');
  const [error, setError] = useState('');
  const [verifyCode, setVerifyCode] = useState('');
  const [credentials, setCredentials] = useState<Record<string, string>>({});
  const [testResults, setTestResults] = useState<NotificationTestResult[]>([]);
  const [now, setNow] = useState(Date.now());
  const active = useRef<BindingRun | null>(null);
  const alive = useRef(true);
  const configEpoch = useRef(0);
  const mutating = useRef(false);
  const binding = status === 'creating' || status === 'waiting' || status === 'slow_down' || status === 'verify_code';
  const channels = notificationChannelConfigs(config);
  const selected = channels.find(/* 查找当前编辑渠道的已存配置 */ value => value.channel === channel);
  const qrChannel = QR_NOTIFICATION_CHANNELS.includes(channel);
  const fields = notificationCredentialFields(channel, credentials);

  useEffect(/* 首次读取并轮询通知配置，卸载时终止绑定和刷新 */ () => {
    alive.current = true;
    let initial = true, refreshing = false;
    /** 避免与配置修改或其他读取重叠，仅接收当前代次响应，首次读取选择已有渠道。 */
    const refresh = async () => {
      if (refreshing || mutating.current) return;
      refreshing = true;
      const epoch = configEpoch.current;
      try {
        const value = await invoke<NotificationConfig>('notifications_get');
        if (alive.current && epoch === configEpoch.current) {
          setConfig(value);
          if (initial) {
            const first = notificationChannelConfigs(value)[0]?.channel;
            if (first) setChannel(first);
          }
        }
      } catch (reason) { if (alive.current && initial) setError(systemMessage(reason)); }
      finally { initial = false; refreshing = false; if (alive.current) setLoading(false); }
    };
    void refresh();
    const timer = window.setInterval(/* 定期读取渠道连接和待发送状态 */ () => void refresh(), 3000);
    return /* 停止配置轮询和绑定监听，并请求原生端取消会话 */ () => {
      alive.current = false; window.clearInterval(timer);
      const run = active.current; active.current = null; run?.controller.abort();
      if (run) void invoke('notifications_binding_cancel', { id: run.id }).catch(/* 卸载时忽略取消会话失败 */ () => {});
    };
  }, []);

  useEffect(/* 绑定期间每秒更新时间，过期后取消会话 */ () => {
    if (!session || !binding) return;
    /** 更新倒计时；到期时终止本地监听并请求原生端取消绑定。 */
    const tick = () => {
      const time = Date.now(); setNow(time);
      if (time >= session.expiresAt) {
        const run = active.current; active.current = null; run?.controller.abort();
        if (run) void invoke('notifications_binding_cancel', { id: run.id }).catch(/* 过期清理失败不影响本地过期状态 */ () => {});
        setBusy(false); setStatus('expired');
      }
    };
    tick(); const timer = window.setInterval(tick, 1000);
    return /* 会话或绑定状态变化时移除倒计时 */ () => window.clearInterval(timer);
  }, [session, binding]);

  /** 终止绑定监听并请求取消原生会话，清空二维码、验证码及错误草稿。 */
  function cancel(next: 'idle' | 'cancelled' = 'cancelled') {
    const run = active.current; active.current = null; run?.controller.abort();
    if (run) {
      void invoke('notifications_binding_cancel', { id: run.id }).catch(/* 忽略取消请求失败，继续重置本地绑定界面 */ () => {});
      setBusy(false);
    }
    setStatus(next); setSession(null); setQr(''); setError(''); setVerifyCode('');
  }

  /** 清空本次编辑的凭据草稿，不读取已保存凭据。 */
  function resetDrafts() {
    setCredentials({});
  }

  /** 切换编辑渠道前取消现有扫码会话并清空凭据草稿。 */
  function selectChannel(value: NotificationChannel) {
    if (value === channel) return;
    cancel('idle'); resetDrafts(); setChannel(value);
  }

  /** 监听绑定进度，绑定完成后读取配置，并忽略已终止或过时的响应。 */
  async function follow(value: BindingSession, run: BindingRun) {
    await watchNotificationBinding(value, /* 向原生端轮询当前绑定会话 */ () => invoke('notifications_binding_poll', { id: run.id }), /* 接收当前会话状态，绑定成功后刷新配置 */ result => {
      if (!alive.current || active.current !== run) return;
      setStatus(result.status);
      if (result.status === 'bound') {
        const epoch = ++configEpoch.current;
        void invoke<NotificationConfig>('notifications_get').then(/* 仅回写仍有效且代次匹配的绑定配置 */ saved => {
          if (!run.controller.signal.aborted && alive.current && epoch === configEpoch.current) setConfig(saved);
        }).catch(/* 当前绑定仍有效时展示配置读取错误 */ reason => { if (!run.controller.signal.aborted && alive.current) setError(systemMessage(reason)); });
      }
    }, run.controller.signal);
  }

  /** 创建原生授权会话、校验链接并生成二维码，随后监听绑定；取消或失败时请求清理。 */
  async function start() {
    if (!QR_NOTIFICATION_CHANNELS.includes(channel)) return;
    cancel('idle');
    const run = { id: crypto.randomUUID(), controller: new AbortController() };
    active.current = run; setStatus('creating');
    try {
      const value = await invoke<BindingSession>('notifications_binding_start', { id: run.id, channel });
      if (run.controller.signal.aborted || !alive.current) return;
      const url = verifiedBindingUrl(value);
      const data = await QRCode.toDataURL(url, { width: 232, margin: 4, errorCorrectionLevel: 'M', color: { dark: '#111111', light: '#ffffff' } });
      if (run.controller.signal.aborted || !alive.current) return;
      setSession(value); setQr(data); setNow(Date.now()); setStatus('waiting');
      await follow(value, run);
    } catch (reason) {
      if (!run.controller.signal.aborted && alive.current) {
        setError(systemMessage(reason)); setStatus('error');
        void invoke('notifications_binding_cancel', { id: run.id }).catch(/* 启动失败时忽略会话清理错误 */ () => {});
      }
    } finally {
      // Also clean up a start that reached the native side after cancellation.
      if (run.controller.signal.aborted || !alive.current) {
        void invoke('notifications_binding_cancel', { id: run.id }).catch(/* 清理晚于取消操作到达原生端的会话，忽略清理失败 */ () => {});
      }
    }
  }

  /** 提交校验数字并恢复轮询；恢复后的监听失败会请求取消会话。 */
  async function verify() {
    const run = active.current;
    if (!run || !session || status !== 'verify_code') return;
    setBusy(true); setError('');
    let resumed = false;
    try {
      await invoke('notifications_binding_verify', { id: run.id, code: verifyCode });
      if (run.controller.signal.aborted || !alive.current) return;
      setVerifyCode(''); setStatus('waiting'); setBusy(false);
      resumed = true;
      await follow(session, run);
    } catch (reason) {
      if (!run.controller.signal.aborted && alive.current) {
        setError(systemMessage(reason));
        if (resumed) { setStatus('error'); void invoke('notifications_binding_cancel', { id: run.id }).catch(/* 监听恢复失败后忽略会话取消错误 */ () => {}); }
      }
    } finally { if (alive.current && active.current === run) setBusy(false); }
  }

  /** 绑定期间拒绝写入；串行调用配置命令，更新配置并清除当前渠道草稿与旧测试结果。 */
  async function save(command: string, args: Record<string, unknown>, message: string) {
    if (mutating.current || binding) return;
    mutating.current = true; ++configEpoch.current; setBusy(true); setError('');
    try {
      const saved = await invoke<NotificationConfig>(command, args);
      if (!alive.current) return;
      setConfig(saved); resetDrafts(); setTestResults(/* 保存配置后移除当前渠道的旧测试结果 */ results => results.filter(/* 保留其他渠道的测试结果 */ value => value.channel !== channel));
      showToast(message);
    } catch (reason) { if (alive.current) setError(systemMessage(reason)); }
    finally { mutating.current = false; ++configEpoch.current; if (alive.current) setBusy(false); }
  }

  /** 必填凭据完整时提交当前渠道配置；保存本身不发送测试通知。 */
  async function saveChannel() {
    if (!notificationCredentialsComplete(channel, credentials)) return;
    await save('notifications_channel_save', { channel, values: notificationCredentialValues(channel, credentials) }, t('渠道配置已保存；请发送测试通知确认送达。'));
  }

  /** 串行执行渠道启停、连接检查或解除本机绑定；解除时清理该渠道测试结果和草稿。 */
  async function updateChannel(command: 'notifications_set_enabled' | 'notifications_check' | 'notifications_clear', target: NotificationChannelConfig) {
    if (mutating.current || binding) return;
    if (command === 'notifications_clear' && target.channel === channel) cancel('idle');
    mutating.current = true; ++configEpoch.current; setBusy(true); setError('');
    try {
      const saved = await invoke<NotificationConfig>(command, command === 'notifications_set_enabled'
        ? { channel: target.channel, enabled: !target.enabled } : { channel: target.channel });
      if (!alive.current) return;
      setConfig(saved);
      if (command === 'notifications_clear') {
        setTestResults(/* 解除绑定后清除该渠道的旧测试结果 */ results => results.filter(/* 保留未解除渠道的测试结果 */ value => value.channel !== target.channel));
        if (target.channel === channel) resetDrafts();
      }
    } catch (reason) { if (alive.current) setError(systemMessage(reason)); }
    finally { mutating.current = false; ++configEpoch.current; if (alive.current) setBusy(false); }
  }

  /** 请求向指定渠道或全部启用渠道发送测试通知，展示请求结果而不保证最终送达。 */
  async function test(target?: NotificationChannel) {
    if (mutating.current || binding) return;
    mutating.current = true; setBusy(true); setError('');
    try {
      const results = await invoke<NotificationTestResult[]>('notifications_test', target ? { channel: target } : {});
      if (alive.current) setTestResults(/* 定向测试仅替换目标渠道结果，全量测试替换整个结果列表 */ previous => target ? [...previous.filter(/* 保留本次未测试渠道的结果 */ value => value.channel !== target), ...results] : results);
    } catch (reason) { if (alive.current) setError(systemMessage(reason)); }
    finally { mutating.current = false; if (alive.current) setBusy(false); }
  }

  const statusText = status === 'creating' ? t('正在向官方申请二维码…')
    : status === 'waiting' ? t('等待扫码并在手机端确认')
    : status === 'slow_down' ? t('官方服务繁忙，已降低查询频率')
    : status === 'verify_code' ? t('请输入手机微信显示的数字，完成安全校验')
    : status === 'bound' ? t('授权已保存')
    : status === 'expired' ? t('二维码已过期，请刷新后重新扫码')
    : status === 'denied' ? t('你已拒绝授权，可以重新扫码')
    : status === 'cancelled' ? t('扫码已取消') : '';

  return (
    <section className="settings__group notification-settings">
      <header className="notification-settings__header">
        <div>
          <h3 className="settings__head">{t('消息通知')}</h3>
          <p className="notification-settings__description">{t('多个渠道可同时接收提醒，分别启停；扫码渠道使用官方授权，其他渠道使用凭据接入。')}</p>
        </div>
      </header>

      {channels.length > 0 && <div className="notification-connections" aria-label={t('已绑定渠道')}>
        <div className="notification-connections__heading">
          <h4>{t('已绑定 {0} 个渠道，启用 {1} 个', [channels.length, channels.filter(/* 统计当前启用的通知渠道 */ value => value.enabled).length])}</h4>
          <Button variant="soft" size="sm" disabled={loading || busy || binding || !channels.some(/* 判断是否存在可供全量测试的启用渠道 */ value => value.enabled)} onClick={/* 请求向全部启用渠道发送测试通知 */ () => void test()}>{t('测试全部启用渠道')}</Button>
        </div>
        {channels.map(/* 展示已绑定渠道的连接状态和操作入口 */ value => <div key={value.channel} className="notification-overview" data-state={notificationConnectionState(value)}>
          <div className="notification-overview__body">
            <div className="notification-overview__main">
              <span className="notification-overview__icon"><Icon name="bell" size={19} /></span>
              <div className="notification-overview__copy">
                <span className="notification-overview__eyebrow">{channelLabel(value.channel)}</span>
                <p role="status">{connectionText(value)}</p>
                {value.enabled && value.connection?.error && <p className="sync__error">{systemMessage(value.connection.error)}</p>}
                {value.pendingCount > 0 && <p>{t('有 {0} 条提醒等待发送', [value.pendingCount])}</p>}
                {value.failedCount > 0 && <p className="sync__error">{t('有 {0} 条提醒发送失败', [value.failedCount])}{value.lastError && <><br />{t('最近错误：{0}', [systemMessage(value.lastError)])}</>}</p>}
              </div>
            </div>
            <div className="settings__actions notification-overview__actions" role="group" aria-label={t('{0} 渠道操作', [channelLabel(value.channel)])}>
              <Button size="sm" variant="soft" disabled={loading || busy || binding} onClick={/* 切换到此渠道编辑并取消当前扫码 */ () => selectChannel(value.channel)}>{t('配置')}</Button>
              <Button size="sm" variant="soft" disabled={loading || busy || binding || !value.enabled} onClick={/* 请求后端检查此渠道连接并更新配置状态 */ () => void updateChannel('notifications_check', value)}>{t('检查连接')}</Button>
              <Button size="sm" variant="soft" disabled={loading || busy || binding || !value.enabled || (value.channel === 'qq' && notificationConnectionState(value) !== 'online') || (value.channel === 'wechat' && notificationConnectionState(value) !== 'wechat_online')} onClick={/* 向此渠道提交测试通知请求 */ () => void test(value.channel)}>{t('发送测试通知')}</Button>
              <Button size="sm" variant="ghost" disabled={loading || busy || binding} onClick={/* 请求解除此渠道的本机绑定 */ () => void updateChannel('notifications_clear', value)}>{t('解除本机绑定')}</Button>
            </div>
          </div>
          <Switch checked={value.enabled} label={t('开启 {0} 远程提醒', [channelLabel(value.channel)])} onChange={/* 保存此渠道相反的启用状态 */ () => void updateChannel('notifications_set_enabled', value)} disabled={busy || loading || binding} />
        </div>)}
      </div>}

      {testResults.length > 0 && <div className="notification-test-results" role="status" aria-live="polite" aria-label={t('通知测试结果')}>
        <p className="settings__note">{t('测试请求成功不代表最终送达，请在目标渠道确认。单个渠道失败不会影响其他渠道。')}</p>
        {testResults.map(/* 展示各渠道测试请求成功与错误信息 */ (result, index) => <p key={result.channel + index} className="notification-test-results__item" data-success={result.success}>
          <strong>{channelLabel(result.channel)}</strong><span>{result.success ? t('平台已接收测试请求') : t('测试失败')}{result.error ? t('：{0}', [systemMessage(result.error)]) : ''}</span>
        </p>)}
      </div>}
      {error && <p className="sync__error notification-settings__error" role="alert">{error}</p>}

      <div className="notification-workspace">
        <div className="notification-channels" role="group" aria-label={t('选择通知渠道')}>
          <h4 className="notification-channels__heading">{t('选择通知渠道')}</h4>
          {NOTIFICATION_CHANNELS.map(/* 生成渠道选择按钮并标注已保存状态 */ value => {
            const saved = channels.find(/* 查找此候选渠道的保存状态 */ item => item.channel === value);
            return <button key={value} type="button" className={'notification-channel' + (channel === value ? ' is-active' : '')}
              aria-pressed={channel === value} disabled={loading || busy} onClick={/* 选择此渠道并清理之前的编辑会话 */ () => selectChannel(value)}>
              <span className={'notification-channel__glyph notification-channel__glyph--' + value} aria-hidden="true">{value === 'wechat' ? '微' : value === 'qq' ? 'QQ' : value === 'email' ? '@' : channelLabel(value).slice(0, 2)}</span>
              <span className="notification-channel__copy"><strong>{channelLabel(value)}</strong><span>{saved ? saved.enabled ? t('已启用') : t('已暂停') : channelDescription(value)}</span></span>
              <span className="notification-channel__check" aria-hidden="true"><Icon name="check" size={13} /></span>
            </button>;
          })}
        </div>

        <div className="notification-channel-panel" aria-busy={busy || status === 'creating'}>
          <div className="notification-channel-panel__heading">
            <div><h4>{channelLabel(channel)}</h4><p>{channelDescription(channel)}</p></div>
          </div>
          <p className="settings__note notification-channel-panel__note">{t('选中渠道仅用于编辑；保存或绑定此渠道不会替换其他渠道。')}</p>
          {selected && fields.length > 0 && <p className="settings__note notification-channel-panel__note">{t('已存凭据不会读取或显示。修改配置须完整重填当前接入方式的必填项；启停、检查和测试无需重填。')}</p>}
          {channel === 'wechat' && <p className="settings__note notification-channel-panel__note">{t('使用个人微信扫码，在手机端确认；绑定后向已连接的微信会话发送一条消息以激活提醒。受微信账号开放范围、会话时效及额度限制，不能保证永久主动推送。')}</p>}
          {channel === 'email' && <p className="settings__note notification-channel-panel__note">{t('使用支持 TLS 或 STARTTLS 的 SMTP 服务。端口须与服务商要求匹配；仅发送到一个收件邮箱。')}</p>}

          {fields.length > 0 && <form className="notification-bot-form notification-credentials-form" autoComplete="off" onSubmit={/* 阻止表单导航并提交完整渠道凭据 */ event => { event.preventDefault(); void saveChannel(); }}>
            <p className="settings__note">{t('保存仅检查配置格式，不会自动发送消息。所有必填凭据须完整填写；留空不会提交保存。')}</p>
            {fields.map(/* 按字段定义生成凭据输入框或下拉选项 */ item => {
              const options = credentialOptions(item.key);
              const value = credentials[item.key] ?? item.defaultValue ?? '';
              return <label key={channel + ':' + item.key}>{credentialLabel(item.key)}
                {options ? <select value={value} required={!item.optional} disabled={busy || loading} onChange={/* 将下拉选择写入凭据草稿 */ event => setCredentials(/* 切换接入方式时清空其他字段，否则合并当前字段 */ previous => item.key === 'mode' ? { mode: event.target.value } : { ...previous, [item.key]: event.target.value })}>
                  {options.map(/* 渲染当前凭据字段可选值 */ ([option, label]) => <option key={option} value={option}>{label}</option>)}
                </select> : <input type={item.secret ? 'password' : channel === 'email' && (item.key === 'from' || item.key === 'to') ? 'email' : 'text'}
                  autoComplete={item.secret ? 'new-password' : 'off'} spellCheck={false} value={value} required={!item.optional}
                  maxLength={item.secret ? 8192 : 2048} pattern={credentialPattern(item.key, channel)}
                  disabled={busy || loading}
                  onChange={/* 将输入值写入凭据草稿 */ event => setCredentials(/* 保留其他字段并更新当前字段 */ previous => ({ ...previous, [item.key]: event.target.value }))} />}
              </label>;
            })}
            <div className="settings__actions"><Button type="submit" variant="primary" disabled={loading || busy || !notificationCredentialsComplete(channel, credentials)}>{t('保存渠道配置')}</Button></div>
          </form>}

          {qrChannel && <div className="notification-pairing">
            {binding && qr && <img className="notification-pairing__qr" src={qr} alt={t('使用 {0} 扫码授权', [channelLabel(channel)])} width={232} height={232} />}
            {statusText && <p className="notification-pairing__status" role="status" aria-live="polite">{statusText}</p>}
            {binding && session && <p className="notification-pairing__expiry">{t('剩余 {0} 秒', [Math.max(0, Math.ceil((session.expiresAt - now) / 1000))])}</p>}
            {status === 'verify_code' && <form className="notification-verify" onSubmit={/* 阻止表单导航并提交微信安全校验数字 */ event => { event.preventDefault(); void verify(); }}>
              <label>{t('微信安全校验数字')}<input type="password" inputMode="numeric" autoComplete="one-time-code" pattern="[0-9]{4,16}" maxLength={16} value={verifyCode} disabled={busy} onChange={/* 更新待提交的安全校验数字 */ event => setVerifyCode(event.target.value)} /></label>
              <Button type="submit" variant="primary" disabled={busy || !/^[0-9]{4,16}$/.test(verifyCode)}>{t('确认校验数字')}</Button>
            </form>}
            <div className="settings__actions">
              <Button variant="primary" onClick={/* 创建或刷新当前渠道的授权二维码 */ () => void start()} disabled={loading || busy || status === 'creating'}>{session ? t('刷新二维码') : t('生成授权二维码')}</Button>
              {binding && <Button variant="ghost" onClick={/* 取消当前扫码并清空本地授权界面 */ () => cancel()}>{t('取消扫码')}</Button>}
            </div>
          </div>}

          <div className="notification-channel-panel__footer">
            <p className="settings__note">{t('授权凭据使用 Windows DPAPI 加密保存在本机，不进入备份和同步。绑定完成不代表消息已送达，请发送测试通知确认。')}</p>
            <p className="settings__note">{t('发送提醒受平台权限、主动消息额度和网络状态限制；从托盘退出或电脑睡眠时无法保证送达。')}</p>
          </div>
        </div>
      </div>
    </section>
  );
}
