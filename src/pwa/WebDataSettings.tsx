import { useEffect, useRef, useState } from 'react';
import { Button, Field, Switch } from '@/components/ui';
import { browserDatabase } from '@/data/browserDatabase';
import { cancelWebSync } from '@/data/browserSync';
import { MAX_BACKUP_BYTES } from '@/data/privacy';
import { exportSnapshot, getState, importSnapshot, saveSetting, showToast, useAppState, waitForWrites } from '@/data/store';
import { systemMessage, t } from '@/lib/i18n';

/** 提供网页本机保护、备份导出与校验恢复，并用脏标记阻止有草稿时锁定或更新。 */
export function WebDataSettings() {
  const state = useAppState();
  const input = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [protectedData, setProtected] = useState(false);
  const [localPassword, setLocalPassword] = useState('');
  const [localConfirm, setLocalConfirm] = useState('');
  const [encryptedBackup, setEncryptedBackup] = useState(true);
  const [backupPassword, setBackupPassword] = useState('');
  const [backupConfirm, setBackupConfirm] = useState('');
  const [importText, setImportText] = useState('');
  const [importPassword, setImportPassword] = useState('');
  const [downloaded, setDownloaded] = useState(false);
  const [verified, setVerified] = useState(false);
  useEffect(/* 挂载时读取本机数据是否已启用加密保护。 */ () => { void browserDatabase.protection().then(/* 将保护状态中的加密标记同步到界面。 */ result => setProtected(result.encrypted)); }, []);
  /** 校验启用密码或确认关闭保护，提交字段并等待写入后取消同步并修改本机加密保护。 */
  async function protect(password: string | null) {
    if (password !== null && password !== localConfirm) { showToast(t('两次输入的密码不一致'), undefined, 'danger'); return; }
    if (password === null && !window.confirm(t('关闭后本机数据将不再使用应用密码加密，是否继续？'))) return;
    setBusy(true);
    try {
      window.dispatchEvent(new Event('pt:flush-fields'));
      await waitForWrites();
      if (getState().saveError) throw new Error(t('请先导出未保存的内容，再修改保护设置。'));
      cancelWebSync();
      await browserDatabase.protect(password);
      setProtected(password !== null); setLocalPassword(''); setLocalConfirm('');
      showToast(t('本机保护设置已保存'));
    } catch (error) { showToast(systemMessage(error), undefined, 'danger'); }
    finally { setBusy(false); }
  }
  /** 在备份大小允许时读取文件文本，并清除旧恢复密码及校验状态。 */
  async function chooseFile(file: File) {
    if (file.size > MAX_BACKUP_BYTES) { showToast(t('备份文件过大，无法在网页中处理'), undefined, 'danger'); return; }
    try { setImportText(await file.text()); setImportPassword(''); setVerified(false); }
    catch { showToast(t('无法读取备份文件'), undefined, 'danger'); }
  }
  /** 检查备份及密码；仅校验时保留当前数据，正式恢复需确认替换并取消同步后导入。 */
  async function restore(checkOnly: boolean) {
    if (!checkOnly && !window.confirm(t('导入会替换当前任务、清单和设置。建议先导出备份，确定继续吗？'))) return;
    setBusy(true);
    try {
      const { inspectBackup } = await import('@/data/inspectBackup');
      const plain = await inspectBackup(importText, importPassword);
      if (checkOnly) { setVerified(true); showToast(t('备份校验通过，密码和数据可读取；当前任务未改变。')); }
      else {
        cancelWebSync();
        if (await importSnapshot(plain)) { setImportText(''); setImportPassword(''); setVerified(false); }
      }
    } catch (error) { showToast(systemMessage(error), undefined, 'danger', 9000); }
    finally { setBusy(false); }
  }
  return <>
    <section className="settings__group pwa-settings" data-pwa-dirty={busy || localPassword || localConfirm || backupPassword || backupConfirm || importText ? 'true' : undefined}>
      <h3 className="settings__head">{t('数据保护与备份')}</h3>
      <p className="settings__note">{protectedData ? t('本机密码保护已开启；无未提交草稿时，后台停留 5 分钟后锁定，重新打开需要密码。') : t('本机数据尚未使用应用密码加密。可启用密码保护。')}</p>
      {!protectedData && <>
        <Field label={t('本机密码（至少 12 个字符）')}><input className="input" type="password" autoComplete="new-password" aria-label={t('本机密码（至少 12 个字符）')} value={localPassword} onChange={/* 更新待启用的本机保护密码。 */ event => setLocalPassword(event.target.value)} /></Field>
        <Field label={t('再次输入本机密码')}><input className="input" type="password" autoComplete="new-password" aria-label={t('再次输入本机密码')} value={localConfirm} onChange={/* 更新本机保护密码的确认输入。 */ event => setLocalConfirm(event.target.value)} /></Field>
        <Button variant="soft" disabled={busy || !localPassword} onClick={/* 以当前输入密码请求启用本机保护。 */ () => void protect(localPassword)}>{t('启用本机密码保护')}</Button>
      </>}
      {protectedData && <div className="settings__actions">
        <Button variant="soft" disabled={busy} onClick={/* 派发立即锁定请求，由保护入口检查草稿和写入状态。 */ () => window.dispatchEvent(new Event('pt:vault-locked'))}>{t('立即锁定')}</Button>
        <Button variant="ghost" disabled={busy} onClick={/* 请求关闭本机密码保护，并由保护流程提示确认。 */ () => void protect(null)}>{t('关闭本机密码保护')}</Button>
      </div>}
      <p className="settings__note">{t('忘记密码无法找回。解锁后的恶意网页代码仍可能读取数据，请只使用可信网址。')}</p>
      {browserDatabase.legacyCleanupFailed && <p role="alert">{t('旧存储副本未能清理，不能视为全部数据已加密。请先保存备份后联系支持。')}</p>}
      <div className="setting-row"><span>{t('加密备份')}</span><Switch label={t('加密备份')} checked={encryptedBackup} onChange={/* 切换导出备份是否加密。 */ () => setEncryptedBackup(/* 基于最新状态反转加密备份选项。 */ value => !value)} /></div>
      {encryptedBackup && <>
        <Field label={t('备份密码（至少 12 个字符）')}><input className="input" type="password" autoComplete="new-password" aria-label={t('备份密码（至少 12 个字符）')} value={backupPassword} onChange={/* 更新用于加密导出备份的密码。 */ event => setBackupPassword(event.target.value)} /></Field>
        <Field label={t('再次输入备份密码')}><input className="input" type="password" autoComplete="new-password" aria-label={t('再次输入备份密码')} value={backupConfirm} onChange={/* 更新导出备份密码的确认输入。 */ event => setBackupConfirm(event.target.value)} /></Field>
      </>}
      <p className="settings__note">{encryptedBackup ? t('加密文件需要备份密码才能恢复。原生版暂不直接读取此加密格式。') : t('普通 JSON 可被直接阅读，可导入原生版；请私下保存。')}</p>
      <p className="settings__note">{t('所有网页备份只包含任务与界面偏好，不包含同步地址、密码、Token 或附件文件。')}</p>
      <div className="settings__actions">
        <Button variant="soft" disabled={busy} onClick={/* 校验加密密码后导出备份；成功时显示保存确认入口并清除密码，最终恢复按钮状态。 */ async () => {
          if (encryptedBackup && (backupPassword.length < 12 || backupPassword !== backupConfirm)) { showToast(t('请输入至少 12 个字符且一致的备份密码'), undefined, 'danger'); return; }
          setBusy(true);
          try { if (await exportSnapshot(encryptedBackup ? backupPassword : undefined)) { setDownloaded(true); setBackupPassword(''); setBackupConfirm(''); } }
          finally { setBusy(false); }
        }}>{t('导出备份')}</Button>
        <Button variant="soft" disabled={busy} onClick={/* 打开隐藏的备份文件选择器。 */ () => input.current?.click()}>{t('选择恢复备份')}</Button>
        <input ref={input} className="sr-only" type="file" accept=".json,application/json" aria-label={t('选择备份文件')}
          onChange={/* 读取选中的首个备份文件，并清空文件控件以允许再次选择同一文件。 */ event => { const file = event.target.files?.[0]; if (file) void chooseFile(file); event.target.value = ''; }} />
      </div>
      {downloaded && <Button variant="ghost" onClick={/* 保存用户确认备份已留存的时间，并报告保存失败。 */ () => void saveSetting('pwa.backupConfirmedAt', new Date().toISOString()).then(/* 确认时间保存成功后隐藏本次备份确认入口。 */ () => setDownloaded(false)).catch(/* 显示备份确认时间的保存错误。 */ error => showToast(systemMessage(error), undefined, 'danger'))}>{t('我已确认备份文件已保存')}</Button>}
      <p className="settings__note">{state.settings['pwa.backupConfirmedAt'] ? t('最近确认备份：{0}', [new Date(state.settings['pwa.backupConfirmedAt']).toLocaleString()]) : t('尚未确认备份。建议至少每周保存一份到设备之外。')}</p>
      {importText && <div className="stack">
        <Field label={t('恢复密码（普通 JSON 留空）')}><input className="input" type="password" autoComplete="off" aria-label={t('恢复密码（普通 JSON 留空）')} value={importPassword} onChange={/* 更新恢复密码并撤销此前的备份校验通过状态。 */ event => { setImportPassword(event.target.value); setVerified(false); }} /></Field>
        <div className="settings__actions">
          <Button variant="soft" disabled={busy} onClick={/* 仅验证备份及密码可读性，不替换当前数据。 */ () => void restore(true)}>{t('仅校验备份')}</Button>
          <Button variant="primary" disabled={busy} onClick={/* 请求校验并导入备份以替换当前数据。 */ () => void restore(false)}>{t('导入并替换')}</Button>
          <Button variant="ghost" disabled={busy} onClick={/* 取消恢复草稿，清除文件文本、恢复密码及校验状态。 */ () => { setImportText(''); setImportPassword(''); setVerified(false); }}>{t('取消')}</Button>
        </div>
        {verified && <p role="status">{t('备份可恢复，校验没有修改当前任务。')}</p>}
      </div>}
    </section>
  </>;
}
