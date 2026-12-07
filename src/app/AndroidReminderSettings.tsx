import { useEffect, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { Button } from '@/components/ui';
import { showToast } from '@/data/store';
import { t } from '@/lib/i18n';

interface ReminderStatus {
  notificationsEnabled: boolean;
  channelEnabled: boolean;
  exactAlarmsAllowed: boolean;
  lastError: string | null;
}

/** 展示安卓提醒权限状态，并提供通知权限和精确闹钟授权入口。 */
export function AndroidReminderSettings() {
  const [status, setStatus] = useState<ReminderStatus | null>(null);
  const [busy, setBusy] = useState(false);
  /** 从原生端读取提醒权限、通知渠道和最近调度错误，更新页面状态。 */
  const refresh = async () => {
    const next = await invoke<ReminderStatus>('android_reminder_status');
    setStatus(next);
    return next;
  };
  useEffect(/* 首次挂载及窗口恢复可见时刷新权限状态 */ () => {
    /** 页面可见时读取状态，读取失败不打断设置页。 */
    const read = () => { if (document.visibilityState === 'visible') void refresh().catch(/* 忽略后台刷新失败 */ () => undefined); };
    read();
    window.addEventListener('focus', read);
    document.addEventListener('visibilitychange', read);
    return /* 卸载时移除焦点和可见性监听 */ () => { window.removeEventListener('focus', read); document.removeEventListener('visibilitychange', read); };
  }, []);

  return <>
    <div className="setting-row"><div>
      <div className="setting-row__label">{t('系统通知')}</div>
      <div className="setting-row__hint">{t('已保存的到期提醒由安卓系统调度，后台无需保持界面打开')}</div>
    </div><Button variant="soft" disabled={busy} onClick={/* 请求通知权限并重新读取系统状态，提示实际授权结果 */ async () => {
      setBusy(true);
      try {
        const notifications = await import('@tauri-apps/plugin-notification');
        const granted = await notifications.isPermissionGranted() || await notifications.requestPermission() === 'granted';
        const next = await refresh();
        showToast(granted && next.notificationsEnabled && next.channelEnabled ? t('通知权限已开启') : t('请在安卓系统设置中允许通知'));
      } catch (error) { showToast(t('通知权限设置失败：{0}', [String(error)]), undefined, 'danger'); }
      finally { setBusy(false); }
    }}>{t('开启通知')}</Button></div>
    {status && !status.exactAlarmsAllowed && <div className="setting-row"><div>
      <div className="setting-row__label">{t('准时提醒')}</div>
      <div className="setting-row__hint">{t('允许“闹钟和提醒”可提高省电状态下的准时性；未允许时可能延后。')}</div>
    </div><Button variant="soft" onClick={/* 调用原生精确闹钟授权入口，失败时展示错误 */ async () => {
      try { await invoke('android_reminder_request_exact'); }
      catch (error) { showToast(t('通知权限设置失败：{0}', [String(error)]), undefined, 'danger'); }
    }}>{t('允许准时提醒')}</Button></div>}
    {status?.lastError && <p className="settings__note">{t('后台提醒暂未安排成功，请重新打开软件后重试。')}</p>}
  </>;
}
