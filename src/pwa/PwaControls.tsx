import { syncInProgress } from '@/data/browserSync';
import { useState } from 'react';
import { Button } from '@/components/ui';
import { exportSnapshot, getState, saveSetting, showToast, useAppState, waitForWrites } from '@/data/store';
import { systemMessage, t } from '@/lib/i18n';
import { isNative } from '@/lib/platform';
import { applyPwaUpdate, checkPwaUpdate, installPwa, usePwaStatus } from './client';
import { hasBrowserDrafts } from './drafts';

async function update() {
  if (syncInProgress() || hasBrowserDrafts()) {
    showToast(t('请先保存或关闭正在编辑的内容，再更新。'));
    return;
  }
  window.dispatchEvent(new Event('pt:flush-fields'));
  if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
  await waitForWrites();
  if (getState().saveError) {
    showToast(t('请先导出未保存的内容，再重新打开应用。'), undefined, 'danger');
    return;
  }
  applyPwaUpdate();
}

export function PwaNotice() {
  const state = useAppState();
  const pwa = usePwaStatus();
  const [dismissed, setDismissed] = useState(false);
  if (isNative()) return null;
  if (state.saveError) return <aside className="pwa-notice pwa-notice--error" role="alert">
    <strong>{t('部分更改未保存')}</strong>
    <p>{t('请保留此页面，导出当前内容后再重新打开应用。')}</p>
    <p>{systemMessage(state.saveError)}</p>
    <div className="settings__actions">
      <Button variant="soft" onClick={() => void exportSnapshot()}>{t('导出当前内容')}</Button>
      <Button variant="ghost" onClick={() => { if (window.confirm(t('请确认已保存恢复备份。重新打开将放弃未保存的更改，之后可导入备份恢复。'))) window.location.reload(); }}>{t('重新打开')}</Button>
    </div>
  </aside>;
  if (!pwa.updateReady || dismissed) {
    const last = Date.parse(state.settings['pwa.backupConfirmedAt'] || state.settings['pwa.startedAt'] || '') || Date.now();
    const snoozed = Date.parse(state.settings['pwa.backupDismissedAt'] || '') || 0;
    if (Date.now() - last < 7 * 86400_000 || Date.now() - snoozed < 86400_000) return null;
    return <aside className="pwa-notice" role="status"><strong>{t('该保存一份备份了')}</strong>
      <p>{t('已超过 7 天未确认备份，请将备份保存到网站之外，并校验能否恢复。')}</p>
      <div className="settings__actions"><Button variant="soft" onClick={() => window.dispatchEvent(new Event('pt:open-updates'))}>{t('打开设置')}</Button>
        <Button variant="ghost" onClick={() => void saveSetting('pwa.backupDismissedAt', new Date().toISOString()).catch(error => showToast(systemMessage(error), undefined, 'danger'))}>{t('明天提醒')}</Button></div>
    </aside>;
  }
  return <aside className="pwa-notice" role="status">
    <strong>{t('褶隙有更新')}</strong>
    <p>{t('新版已准备好，更新后会保留本机任务。')}</p>
    <div className="settings__actions">
      <Button variant="primary" onClick={() => void update()}>{t('更新并重新打开')}</Button>
      <Button variant="ghost" onClick={() => setDismissed(true)}>{t('稍后')}</Button>
    </div>
  </aside>;
}

export function PwaSettings() {
  const pwa = usePwaStatus();
  const [storage, setStorage] = useState('');
  return <section className="settings__group pwa-settings">
    <h3 className="settings__head">{t('安装与离线使用')}</h3>
    <p className="settings__note">{pwa.installed ? t('已从主屏幕打开') : t('iPhone / iPad：在 Safari 中点“分享”→“添加到主屏幕”；如有“作为网页 App 打开”，请开启。')}</p>
    {!pwa.installed && <p className="settings__note">{t('电脑或 Android：使用浏览器菜单中的“安装应用”或“添加到主屏幕”。')}</p>}
    {pwa.canInstall && <Button variant="soft" onClick={() => void installPwa().catch(() => showToast(t('请通过浏览器菜单添加到主屏幕。')))}>{t('安装褶隙')}</Button>}
    <div className="pwa-status" role="status">
      <span className={pwa.offlineReady ? 'pwa-status__dot is-ready' : 'pwa-status__dot'} />
      {pwa.offlineReady ? t('离线已就绪，可断网使用本机任务') : t('离线尚未就绪，请保持联网完成首次加载')}
    </div>
    {!pwa.online && <p className="settings__note">{t('当前离线，本机任务仍可编辑。')}</p>}
    <div className="settings__actions">
      <Button variant="soft" disabled={pwa.checking || import.meta.env.MODE !== 'web'} onClick={() => void checkPwaUpdate()}>{pwa.checking ? t('正在检查更新…') : t('检查网页更新')}</Button>
      {pwa.updateReady && <Button variant="primary" onClick={() => void update()}>{t('更新并重新打开')}</Button>}
    </div>
    {pwa.checked && !pwa.updateReady && !pwa.checking && !pwa.error && <p className="settings__note">{t('当前网页已是最新版本。')}</p>}
    {pwa.error && <p className="settings__note" role="status">{systemMessage(pwa.error)}</p>}
    {import.meta.env.MODE !== 'web' && <p className="settings__note">{t('当前为开发预览，正式网页版支持离线安装和更新。')}</p>}
    <p className="settings__note">{t('任务默认保存在这台设备，可另行配置同步。请定期导出备份；清除网站数据、更换网址或更换设备可能无法找回本机任务。')}</p>
    {'storage' in navigator && navigator.storage.persist && <Button variant="ghost" size="sm" onClick={async () => {
      try { setStorage(await navigator.storage.persist() ? '已获准保留本机数据，仍建议定期备份。' : '浏览器未授予持久保存，请继续定期导出备份。'); }
      catch { setStorage('浏览器未授予持久保存，请继续定期导出备份。'); }
    }}>{t('申请保留本机数据')}</Button>}
    {storage && <p className="settings__note">{systemMessage(storage)}</p>}
    <p className="settings__note">{t('网页版提醒需要应用打开；请在“数据与同步”分类中配置同步，附件文件请在原生版管理。')}</p>
  </section>;
}
