import { useEffect, useState } from 'react';
import { Button, Field, Switch } from '@/components/ui';
import { saveSetting, showToast, useAppState } from '@/data/store';
import { systemMessage, t } from '@/lib/i18n';
import { runBrowserSync, setWebCredentials, testBrowserSync, webSyncConfig, cancelWebSync } from '@/data/browserSync';
import { safeWebConfig, validateWebConfig, allowedSyncOrigins } from '@/data/webSyncTransport';
import { syncFilePath, type SyncConfig } from '@/data/sync';
import { EMPTY_SYNC } from '@/data/sync';

export function WebSyncSettings() {
  const state = useAppState();
  const [config, setConfig] = useState(webSyncConfig);
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    const clearSecrets = () => setConfig(previous => safeWebConfig(previous));
    window.addEventListener('pt:credentials-cleared', clearSecrets);
    return () => window.removeEventListener('pt:credentials-cleared', clearSecrets);
  }, []);
  const patch = (value: Partial<SyncConfig>) => { setConfig(previous => ({ ...previous, ...value })); setDirty(true); };
  async function save() {
    if (config.provider !== 'off') validateWebConfig(config);
    cancelWebSync();
    await saveSetting('pwa.sync', JSON.stringify(safeWebConfig(config)));
    setWebCredentials(config);
    setDirty(false);
  }
  async function act(action: 'save' | 'test' | 'sync') {
    setBusy(true);
    try {
      await save();
      if (action === 'test') showToast(systemMessage(await testBrowserSync()), undefined, 'default', 9000);
      else if (action === 'sync') { await runBrowserSync(); showToast(t('同步完成')); }
      else showToast(t('同步设置已保存，凭据仅保留在当前页面。'));
    } catch (error) { showToast(systemMessage(error), undefined, 'danger', 9000); }
    finally { setBusy(false); }
  }
  const input = (field: keyof SyncConfig, label: string, secret = false) => <Field label={label}>
    <input className="input" aria-label={label} type={secret ? 'password' : 'text'} autoComplete="off" spellCheck={false}
      value={config[field]} disabled={busy} onChange={event => patch({ [field]: event.target.value })} />
  </Field>;
  return <div className="sync" data-pwa-dirty={dirty ? 'true' : undefined}>
    <Field label={t('同步方式')}>
      <select className="input" aria-label={t('同步方式')} value={config.provider} disabled={busy}
        onChange={event => { setConfig({ ...EMPTY_SYNC, provider: event.target.value as SyncConfig['provider'] }); setDirty(true); }}>
        <option value="off">{t('未启用')}</option><option value="github">GitHub</option><option value="webdav">WebDAV</option><option value="s3">S3</option>
      </select>
    </Field>
    {config.provider === 'github' && <>
      {input('repo', t('私有仓库（owner/repo）'))}
      {input('branch', t('分支'))}
      {input('token', t('GitHub Token（仅当前页面）'), true)}
      <p className="settings__note">{t('使用仅授权此私有仓库、具有 Contents 读写权限的细粒度 Token。不要使用发布网站的仓库存放任务。')}</p>
    </>}
    {config.provider === 'webdav' && <>
      {input('url', t('WebDAV HTTPS 地址'))}{input('username', t('用户名'))}{input('password', t('应用密码（仅当前页面）'), true)}
    </>}
    {config.provider === 's3' && <>
      {input('url', t('S3 HTTPS endpoint'))}{input('bucket', t('存储桶'))}{input('region', t('区域'))}
      {input('accessKey', t('Access Key（仅当前页面）'), true)}{input('secretKey', t('Secret Key（仅当前页面）'), true)}
    </>}
    {config.provider !== 'off' && <>
      {input('path', t('同步文件名（可留空）'))}
      <p className="settings__note">{t('同步位置：{0}', [syncFilePath(config)])}</p>
      <p className="settings__note">{t('凭据不会写入本机数据库、备份或同步文件；重新打开页面后需要重新输入。')}</p>
      {config.provider !== 'github' && <p className="settings__note">{t('服务端需要允许本站跨域访问、暴露 ETag 并支持条件写入。站点允许的来源：{0}', [allowedSyncOrigins().join('、')])}</p>}
    </>}
    <div className="settings__actions">
      <Button variant="soft" disabled={busy} onClick={() => void act('save')}>{t('保存设置')}</Button>
      <Button variant="soft" disabled={busy || config.provider === 'off'} onClick={() => void act('test')}>{t('测试连接')}</Button>
      <Button variant="primary" disabled={busy || config.provider === 'off'} onClick={() => void act('sync')}>{busy ? t('处理中…') : t('立即同步')}</Button>
    </div>
    <div className="setting-row"><div><div className="setting-row__label">{t('自动同步')}</div>
      <div className="setting-row__hint">{t('只在页面可见且已输入凭据时运行，关闭后不保证后台同步。')}</div></div>
      <Switch label={t('自动同步')} checked={state.settings['pwa.syncAuto'] === 'on'} onChange={() => void saveSetting('pwa.syncAuto', state.settings['pwa.syncAuto'] === 'on' ? 'off' : 'on').catch(error => showToast(systemMessage(error), undefined, 'danger'))} />
    </div>
    {state.settings['pwa.lastSync'] && <p className="settings__note">{t('上次成功同步：{0}', [new Date(state.settings['pwa.lastSync']).toLocaleString()])}</p>}
    <p className="settings__note">{t('与原生版共用记录级合并规则。同一任务的较新修改会覆盖旧修改，步骤随任务合并；附件仅保留关联信息，文件请在原生版管理。')}</p>
    <p className="settings__note">{t('同步文件遵循原生版格式，不是端到端加密。请使用私有存储并限制访问权限。')}</p>
  </div>;
}
