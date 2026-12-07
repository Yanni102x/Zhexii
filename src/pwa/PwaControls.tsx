import { syncInProgress } from '@/data/browserSync';
import { useState } from 'react';
import { Button } from '@/components/ui';
import { exportSnapshot, getState, retryFailedWrites, saveSetting, showToast, useAppState, waitForWrites } from '@/data/store';
import { systemMessage, t } from '@/lib/i18n';
import { isNative } from '@/lib/platform';
import { applyPwaUpdate, checkPwaUpdate, installPwa, usePwaStatus } from './client';
import { hasBrowserDrafts } from './drafts';

/** 同步或未提交草稿存在时拒绝更新；否则提交字段并等待写入，确认无保存错误后请求激活新版。 */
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

/** 所有平台持续展示保存失败及恢复入口；浏览器另展示 PWA 更新和备份提醒。 */
export function PwaNotice() {
  const state = useAppState();
  const pwa = usePwaStatus();
  const [dismissed, setDismissed] = useState(false);
  if (state.saveError) return <aside className="pwa-notice pwa-notice--error" role="alert">
    <strong>{t('部分更改未保存')}</strong>
    <p>{t('请保留当前内容，处理保存问题后重试；恢复完成前不会安装更新。')}</p>
    <p>{systemMessage(state.saveError)}</p>
    {state.saveFailures.length > 0 && <details className="pwa-notice__failures"><summary>{t('查看失败项')}</summary><ul>
      {state.saveFailures.map(/* 按失败提交显示类别和错误，不暴露设置值或重试闭包。 */ row => <li key={row.id}>{t(row.label)}：{systemMessage(row.error)}</li>)}
    </ul></details>}
    <div className="settings__actions">
      <Button variant="soft" disabled={state.saveRetrying || !state.saveFailures.some(/* 仅允许有安全恢复动作的失败进入重试。 */ row => row.retryable)} onClick={/* 请求安全恢复；恢复失败仍保留草稿和错误记录。 */ () => void retryFailedWrites().catch(/* 意外恢复错误保持可见。 */ error => showToast(systemMessage(error), undefined, 'danger'))}>{state.saveRetrying ? t('正在重试保存…') : t('重试保存')}</Button>
      <Button variant="ghost" onClick={/* 从内存导出恢复副本，备份成功不冒充已保存。 */ () => void exportSnapshot()}>{t('导出当前内容')}</Button>
      {!isNative() && <Button variant="ghost" onClick={/* 经用户确认已有恢复备份后重新载入页面。 */ () => { if (window.confirm(t('请确认已保存恢复备份。重新打开将放弃未保存的更改，之后可导入备份恢复。'))) window.location.reload(); }}>{t('重新打开')}</Button>}
    </div>
    {isNative() && <p>{t('导出备份不含附件原文件，请另行备份附件。')}</p>}
  </aside>;
  if (isNative()) return null;
  if (!pwa.updateReady || dismissed) {
    const last = Date.parse(state.settings['pwa.backupConfirmedAt'] || state.settings['pwa.startedAt'] || '') || Date.now();
    const snoozed = Date.parse(state.settings['pwa.backupDismissedAt'] || '') || 0;
    if (Date.now() - last < 7 * 86400_000 || Date.now() - snoozed < 86400_000) return null;
    return <aside className="pwa-notice" role="status"><strong>{t('该保存一份备份了')}</strong>
      <p>{t('已超过 7 天未确认备份，请将备份保存到网站之外，并校验能否恢复。')}</p>
      <div className="settings__actions"><Button variant="soft" onClick={/* 派发共用的打开更新设置事件，进入设置的关于分区。 */ () => window.dispatchEvent(new Event('pt:open-updates'))}>{t('打开设置')}</Button>
        <Button variant="ghost" onClick={/* 保存备份提醒延后时间，并在保存失败时显示错误。 */ () => void saveSetting('pwa.backupDismissedAt', new Date().toISOString()).catch(/* 显示备份提醒延后时间的保存错误。 */ error => showToast(systemMessage(error), undefined, 'danger'))}>{t('明天提醒')}</Button></div>
    </aside>;
  }
  return <aside className="pwa-notice" role="status">
    <strong>{t('褶隙有更新')}</strong>
    <p>{t('新版已准备好，更新后会保留本机任务。')}</p>
    <div className="settings__actions">
      <Button variant="primary" onClick={/* 检查草稿和待写入状态后尝试激活 PWA 更新。 */ () => void update()}>{t('更新并重新打开')}</Button>
      <Button variant="ghost" onClick={/* 暂时隐藏本次更新提示。 */ () => setDismissed(true)}>{t('稍后')}</Button>
    </div>
  </aside>;
}

/** 展示安装、离线和更新状态，并提供申请持久存储的入口。 */
export function PwaSettings() {
  const pwa = usePwaStatus();
  const [storage, setStorage] = useState('');
  return <section className="settings__group pwa-settings">
    <h3 className="settings__head">{t('安装与离线使用')}</h3>
    <p className="settings__note">{pwa.installed ? t('已从主屏幕打开') : t('iPhone / iPad：在 Safari 中点“分享”→“添加到主屏幕”；如有“作为网页 App 打开”，请开启。')}</p>
    {!pwa.installed && <p className="settings__note">{t('电脑或 Android：使用浏览器菜单中的“安装应用”或“添加到主屏幕”。')}</p>}
    {pwa.canInstall && <Button variant="soft" onClick={/* 调用可用的安装提示，失败时提示使用浏览器菜单。 */ () => void installPwa().catch(/* 安装提示失败时显示手动添加到主屏幕的说明。 */ () => showToast(t('请通过浏览器菜单添加到主屏幕。')))}>{t('安装褶隙')}</Button>}
    <div className="pwa-status" role="status">
      <span className={pwa.offlineReady ? 'pwa-status__dot is-ready' : 'pwa-status__dot'} />
      {pwa.offlineReady ? t('离线已就绪，可断网使用本机任务') : t('离线尚未就绪，请保持联网完成首次加载')}
    </div>
    {!pwa.online && <p className="settings__note">{t('当前离线，本机任务仍可编辑。')}</p>}
    <div className="settings__actions">
      <Button variant="soft" disabled={pwa.checking || import.meta.env.MODE !== 'web'} onClick={/* 请求检查网页更新。 */ () => void checkPwaUpdate()}>{pwa.checking ? t('正在检查更新…') : t('检查网页更新')}</Button>
      {pwa.updateReady && <Button variant="primary" onClick={/* 检查未保存内容后尝试激活已就绪更新。 */ () => void update()}>{t('更新并重新打开')}</Button>}
    </div>
    {pwa.checked && !pwa.updateReady && !pwa.checking && !pwa.error && <p className="settings__note">{t('当前网页已是最新版本。')}</p>}
    {pwa.error && <p className="settings__note" role="status">{systemMessage(pwa.error)}</p>}
    {import.meta.env.MODE !== 'web' && <p className="settings__note">{t('当前为开发预览，正式网页版支持离线安装和更新。')}</p>}
    <p className="settings__note">{t('任务默认保存在这台设备，可另行配置同步。请定期导出备份；清除网站数据、更换网址或更换设备可能无法找回本机任务。')}</p>
    {'storage' in navigator && navigator.storage.persist && <Button variant="ghost" size="sm" onClick={/* 请求浏览器授予持久存储，并依据结果或异常显示仍需备份的反馈。 */ async () => {
      try { setStorage(await navigator.storage.persist() ? '已获准保留本机数据，仍建议定期备份。' : '浏览器未授予持久保存，请继续定期导出备份。'); }
      catch { setStorage('浏览器未授予持久保存，请继续定期导出备份。'); }
    }}>{t('申请保留本机数据')}</Button>}
    {storage && <p className="settings__note">{systemMessage(storage)}</p>}
    <p className="settings__note">{t('网页版提醒需要应用打开；请在“数据与同步”分类中配置同步，附件文件请在原生版管理。')}</p>
  </section>;
}
