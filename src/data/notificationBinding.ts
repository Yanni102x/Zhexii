export const NOTIFICATION_CHANNELS = ['wechat', 'qq', 'telegram', 'discord', 'slack', 'email'] as const;
export type NotificationChannel = typeof NOTIFICATION_CHANNELS[number];
export const QR_NOTIFICATION_CHANNELS: readonly NotificationChannel[] = ['qq', 'wechat'];
export type BindingState = 'waiting' | 'slow_down' | 'verify_code' | 'bound' | 'expired' | 'denied' | 'cancelled';
export interface NotificationChannelConfig {
  enabled: boolean;
  channel: NotificationChannel;
  configured: boolean;
  pendingCount: number;
  failedCount: number;
  lastError: string | null;
  connection: { state: 'idle' | 'connecting' | 'connected' | 'activation' | 'unchecked' | 'error'; error: string | null };
}
export interface NotificationConfig extends Omit<NotificationChannelConfig, 'channel'> {
  channel: NotificationChannel | null;
  channels: NotificationChannelConfig[];
}
export interface NotificationTestResult {
  channel: NotificationChannel;
  success: boolean;
  error: string | null;
}

/** The channels array is authoritative; the legacy summary is only a migration fallback. */
/** 优先从 channels 返回已配置且受支持的通道；旧版单通道字段仅作迁移回退。 */
export function notificationChannelConfigs(config: NotificationConfig): NotificationChannelConfig[] {
  if (Array.isArray(config.channels)) return config.channels.filter(/* 按回调条件筛选出此处需要保留的记录。 */ value => value.configured && NOTIFICATION_CHANNELS.includes(value.channel));
  return config.channel && config.configured && NOTIFICATION_CHANNELS.includes(config.channel) ? [{ ...config, channel: config.channel }] : [];
}

export interface NotificationCredentialField {
  key: string;
  secret?: boolean;
  optional?: boolean;
  defaultValue?: string;
}
const field = /** 构造通知凭据字段描述并合并字段选项。 */
(key: string, options: Omit<NotificationCredentialField, 'key'> = {}): NotificationCredentialField => ({ key, ...options });
const secret = /** 构造带有机密标记及可选性的凭据字段。 */
(key: string, optional = false) => field(key, { secret: true, optional });

/** Only the chosen mode's fields are submitted. Hidden drafts must not change another mode. */
/** 按通知渠道和 Discord 模式列出本次提交允许使用的凭据字段。 */
export function notificationCredentialFields(channel: NotificationChannel, values: Record<string, string> = {}): NotificationCredentialField[] {
  switch (channel) {
    case 'telegram': return [secret('bot_token'), field('chat_id'), field('message_thread_id', { optional: true })];
    case 'discord': return [field('mode', { defaultValue: 'bot' }), ...(values.mode === 'webhook'
      ? [secret('webhook_url')] : [secret('bot_token'), field('channel_id')])];
    case 'slack': return [secret('bot_token'), field('channel_id')];
    case 'email': return [field('smtp_host'), field('smtp_port', { defaultValue: '465' }), field('smtp_security', { defaultValue: 'tls' }), field('username'), secret('password'), field('from'), field('to')];

    default: return [];
  }
}

/** Saving replaces this channel's credentials, so every required value must be entered anew. */
/** 仅提取当前模式字段，保留机密值规则并应用字段默认值。 */
export function notificationCredentialValues(channel: NotificationChannel, draft: Record<string, string>): Record<string, string> {
  return Object.fromEntries(notificationCredentialFields(channel, draft).flatMap(/* 将当前模式的非空凭据字段展开为键值对，应用默认值并保留机密原值规则。 */ item => {
    const raw = draft[item.key] ?? '';
    const value = raw.trim() ? (item.secret && item.key !== 'webhook_url' ? raw : raw.trim()) : item.defaultValue ?? '';
    return value ? [[item.key, value]] : [];
  }));
}

/** 检查当前模式所有必填凭据是否已填写。 */
export function notificationCredentialsComplete(channel: NotificationChannel, draft: Record<string, string>): boolean {
  const fields = notificationCredentialFields(channel, draft);
  const values = notificationCredentialValues(channel, draft);
  return fields.length > 0 && fields.every(/* 确认所有字段都满足此处校验条件。 */ item => item.optional || Boolean(values[item.key]?.trim()));
}

/** 依据启用、配置及连接状态映射界面使用的连接状态。 */
export function notificationConnectionState(config: Pick<NotificationConfig, 'configured' | 'enabled' | 'channel' | 'connection'>) {
  if (!config.configured) return 'unbound';
  if (!config.enabled) return 'paused';
  if (config.connection?.state === 'unchecked') return 'unchecked';
  if (config.connection?.state === 'activation') return 'activation';
  if (config.connection?.state === 'connected') return config.channel === 'qq' ? 'online' : config.channel === 'wechat' ? 'wechat_online' : 'verified';
  if (config.connection?.state === 'error') return 'error';
  return 'connecting';
}
export interface BindingSession {
  id: string;
  channel: NotificationChannel;
  verificationUrl: string;
  expiresAt: number;
  intervalMs: number;
}
export interface BindingResult {
  status: BindingState;
  intervalMs: number;
}

/** Generate QR images locally. App secrets stay native; QQ/WeChat QR task IDs are public QR parameters. */
/** 校验授权二维码 URL 的 HTTPS 协议及官方主机范围后返回规范 URL。 */
export function verifiedBindingUrl(session: BindingSession): string {
  const url = new URL(session.verificationUrl);
  const hosts = session.channel === 'qq' ? ['q.qq.com']
    : session.channel === 'wechat' && url.pathname.startsWith('/q/') ? ['liteapp.weixin.qq.com'] : [];
  if (url.protocol !== 'https:' || !hosts.includes(url.hostname) || url.username || url.password || url.port) {
    throw new Error('Invalid official authorization URL');
  }
  return url.href;
}

/** One request at a time; a cancelled/expired run never publishes a late result. */
/** 按截止时间串行轮询绑定状态；取消或过期时不发布迟到结果。 */
export async function watchNotificationBinding(
  session: BindingSession,
  poll: () => Promise<BindingResult>,
  onResult: (result: BindingResult) => void,
  signal: AbortSignal,
  wait: (ms: number, signal: AbortSignal) => Promise<void> = abortableWait,
  now: () => number = Date.now,
): Promise<void> {
  let interval = session.intervalMs;
  while (!signal.aborted) {
    const remaining = session.expiresAt - now();
    if (remaining <= 0) { onResult({ status: 'expired', intervalMs: interval }); return; }
    await wait(Math.min(interval, remaining), signal);
    if (signal.aborted) return;
    if (now() >= session.expiresAt) { onResult({ status: 'expired', intervalMs: interval }); return; }
    const result = await poll();
    if (signal.aborted) return;
    if (now() >= session.expiresAt) { onResult({ status: 'expired', intervalMs: interval }); return; }
    onResult(result);
    if (!['waiting', 'slow_down'].includes(result.status)) return;
    interval = Math.max(2000, Math.min(60000, result.intervalMs));
  }
}

/** 提供可由 AbortSignal 提前结束并清理定时器和监听器的等待。 */
function abortableWait(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise(/* 在所属操作中处理该异步结果。 */ resolve => {
    /** 结束中断等待并清理定时器和 abort 监听器。 */
    const finish = () => { clearTimeout(timer); signal.removeEventListener('abort', finish); resolve(); };
    const timer = setTimeout(finish, ms);
    signal.addEventListener('abort', finish, { once: true });
    if (signal.aborted) finish();
  });
}
