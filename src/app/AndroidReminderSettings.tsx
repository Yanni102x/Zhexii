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

export function AndroidReminderSettings() {
  const [status, setStatus] = useState<ReminderStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const refresh = async () => {
    const next = await invoke<ReminderStatus>('android_reminder_status');
    setStatus(next);
    return next;
  };
  useEffect(() => {
    const read = () => { if (document.visibilityState === 'visible') void refresh().catch(() => undefined); };
    read();
    window.addEventListener('focus', read);
    document.addEventListener('visibilitychange', read);
    return () => { window.removeEventListener('focus', read); document.removeEventListener('visibilitychange', read); };
  }, []);

  return <>
    <div className="setting-row"><div>
      <div className="setting-row__label">{t('系统通知')}</div>
      <div className="setting-row__hint">{t('已保存的到期提醒由安卓系统调度，后台无需保持界面打开')}</div>
    </div><Button variant="soft" disabled={busy} onClick={async () => {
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
    </div><Button variant="soft" onClick={async () => {
      try { await invoke('android_reminder_request_exact'); }
      catch (error) { showToast(t('通知权限设置失败：{0}', [String(error)]), undefined, 'danger'); }
    }}>{t('允许准时提醒')}</Button></div>}
    {status?.lastError && <p className="settings__note">{t('后台提醒暂未安排成功，请重新打开软件后重试。')}</p>}
  </>;
}
