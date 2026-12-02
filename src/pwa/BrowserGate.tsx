import { useEffect, useRef, useState, type ReactNode } from 'react';
import { browserDatabase } from '@/data/browserDatabase';
import { cancelWebSync, forgetWebCredentials } from '@/data/browserSync';
import { clearBrowserState, getState, showToast, waitForWrites } from '@/data/store';
import { Button, Field } from '@/components/ui';
import { systemMessage, t } from '@/lib/i18n';
import { AppIcon } from '@/components/AppIcon';
import { hasBrowserDrafts } from './drafts';

export function BrowserGate({ children }: { children: ReactNode }) {
  const [mode, setMode] = useState<'checking' | 'open' | 'locked' | 'error'>('checking');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const locking = useRef(false);
  useEffect(() => {
    let disposed = false;
    void browserDatabase.protection().then(state => { if (!disposed) setMode(state.locked ? 'locked' : 'open'); })
      .catch(error => { if (!disposed) { setError(systemMessage(error)); setMode('error'); } });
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
    const onLock = () => { void lock().catch(error => showToast(systemMessage(error), undefined, 'danger')); };
    let hiddenAt = 0;
    let timer: ReturnType<typeof setTimeout>;
    const visibility = () => {
      if (document.visibilityState === 'hidden') { hiddenAt = Date.now(); timer = setTimeout(onLock, 5 * 60_000); }
      else { clearTimeout(timer); if (hiddenAt && Date.now() - hiddenAt >= 5 * 60_000) onLock(); hiddenAt = 0; }
    };
    window.addEventListener('pt:vault-locked', onLock);
    document.addEventListener('visibilitychange', visibility);
    return () => { disposed = true; clearTimeout(timer); window.removeEventListener('pt:vault-locked', onLock); document.removeEventListener('visibilitychange', visibility); };
  }, []);
  if (mode === 'open') return children;
  return <main className="vault-screen">
    <AppIcon size={64} />
    <h1>{mode === 'checking' ? t('正在载入…') : t('解锁褶隙')}</h1>
    {mode === 'locked' && <form onSubmit={async event => {
      event.preventDefault(); setBusy(true); setError('');
      try { await browserDatabase.unlock(password); setPassword(''); setMode('open'); }
      catch (error) { setError(systemMessage(error)); }
      finally { setBusy(false); }
    }}>
      <Field label={t('本机密码')}><input className="input" autoFocus type="password" aria-label={t('本机密码')}
        autoComplete="current-password" value={password} disabled={busy} onChange={event => setPassword(event.target.value)} /></Field>
      <Button type="submit" variant="primary" disabled={busy || !password}>{busy ? t('正在解锁…') : t('解锁')}</Button>
      <p className="settings__note">{t('密码不会上传。忘记密码无法解密本机数据，请保留独立的恢复备份。')}</p>
    </form>}
    {error && <p role="alert">{error}</p>}
    {mode === 'error' && <Button onClick={() => location.reload()}>{t('重新载入')}</Button>}
  </main>;
}
