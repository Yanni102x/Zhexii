import { useEffect, useRef, useState, type ReactNode } from 'react';
import { browserDatabase } from '@/data/browserDatabase';
import { cancelWebSync, forgetWebCredentials } from '@/data/browserSync';
import { clearBrowserState, getState, showToast, waitForWrites } from '@/data/store';
import { Button, Field } from '@/components/ui';
import { systemMessage, t } from '@/lib/i18n';
import { AppIcon } from '@/components/AppIcon';
import { hasBrowserDrafts } from './drafts';

/** 根据浏览器数据保护状态显示应用或解锁界面，并协调后台超时锁定与未保存内容检查。 */
export function BrowserGate({ children }: { children: ReactNode }) {
  const [mode, setMode] = useState<'checking' | 'open' | 'locked' | 'error'>('checking');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const locking = useRef(false);
  useEffect(/* 读取初始锁定状态并注册主动锁定和后台五分钟锁定监听，卸载时停止监听及计时。 */ () => {
    let disposed = false;
    void browserDatabase.protection().then(/* 仅在组件仍存活时根据保护状态打开应用或进入解锁模式。 */ state => { if (!disposed) setMode(state.locked ? 'locked' : 'open'); })
      .catch(/* 仅在组件仍存活时显示保护状态读取错误。 */ error => { if (!disposed) { setError(systemMessage(error)); setMode('error'); } });
    /** 防止并发锁定；仅对已加密且无草稿的数据提交字段并等待写入，确认无保存错误后清除同步凭据并锁定。 */
    const lock = async () => {
      if (locking.current) return;
      locking.current = true;
      try {
        const protection = await browserDatabase.protection();
        if (!protection.encrypted) return;
        if (hasBrowserDrafts()) {
          showToast(t('仍有未提交的草稿，暂未锁定。请先保存或关闭编辑内容。'), undefined, 'danger', 9000);
          return;
        }
        window.dispatchEvent(new Event('pt:flush-fields'));
        if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
        await waitForWrites();
        if (getState().saveError) {
          showToast(t('请先导出未保存的内容，再锁定。'), undefined, 'danger');
          return;
        }
        cancelWebSync(); forgetWebCredentials();
        await browserDatabase.lock();
        setMode('locked'); setPassword(''); setError(''); clearBrowserState();
      } finally { locking.current = false; }
    };
    /** 启动锁定流程并将失败原因显示为错误提示。 */
    const onLock = () => { void lock().catch(/* 显示锁定流程抛出的本地化错误。 */ error => showToast(systemMessage(error), undefined, 'danger')); };
    let hiddenAt = 0;
    let timer: ReturnType<typeof setTimeout>;
    /** 隐藏时记录时间并安排五分钟锁定；恢复时校验实际隐藏时长并按需补锁。 */
    const visibility = () => {
      if (document.visibilityState === 'hidden') { hiddenAt = Date.now(); timer = setTimeout(onLock, 5 * 60_000); }
      else { clearTimeout(timer); if (hiddenAt && Date.now() - hiddenAt >= 5 * 60_000) onLock(); hiddenAt = 0; }
    };
    window.addEventListener('pt:vault-locked', onLock);
    document.addEventListener('visibilitychange', visibility);
    return /* 标记初始读取已失效，取消后台计时并移除锁定与可见性监听。 */ () => { disposed = true; clearTimeout(timer); window.removeEventListener('pt:vault-locked', onLock); document.removeEventListener('visibilitychange', visibility); };
  }, []);
  if (mode === 'open') return children;
  return <main className="vault-screen">
    <AppIcon size={64} />
    <h1>{mode === 'checking' ? t('正在载入…') : t('解锁褶隙')}</h1>
    {mode === 'locked' && <form onSubmit={/* 阻止表单默认提交，以输入密码尝试解锁；成功后清空密码并开放应用，失败时保留错误。 */ async event => {
      event.preventDefault(); setBusy(true); setError('');
      try { await browserDatabase.unlock(password); setPassword(''); setMode('open'); }
      catch (error) { setError(systemMessage(error)); }
      finally { setBusy(false); }
    }}>
      <Field label={t('本机密码')}><input className="input" autoFocus type="password" aria-label={t('本机密码')}
        autoComplete="current-password" value={password} disabled={busy} onChange={/* 更新仅保存在解锁界面状态中的密码输入。 */ event => setPassword(event.target.value)} /></Field>
      <Button type="submit" variant="primary" disabled={busy || !password}>{busy ? t('正在解锁…') : t('解锁')}</Button>
      <p className="settings__note">{t('密码不会上传。忘记密码无法解密本机数据，请保留独立的恢复备份。')}</p>
    </form>}
    {error && <p role="alert">{error}</p>}
    {mode === 'error' && <Button onClick={/* 重新载入页面以重试保护状态初始化。 */ () => location.reload()}>{t('重新载入')}</Button>}
  </main>;
}
