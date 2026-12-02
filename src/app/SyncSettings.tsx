import { getLanguage, systemMessage, t } from '@/lib/i18n';
import { useState } from 'react';
import { Button, Field, Switch } from '@/components/ui';
import { useAppState, refreshFromBackend, saveSetting, showToast, backend } from '@/data/store';
import { isMobileNative } from '@/lib/platform';
import {
  parseSyncConfig,
  runSyncNow,
  testSyncConnection,
  PROVIDERS,
  syncFilePath,
  SYNC_DIRECTORY,
  type SyncConfig,
  type SyncProvider,
} from '@/data/sync';

export function SyncSettings() {
  const state = useAppState();
  const [cfg, setCfg] = useState<SyncConfig>(() => parseSyncConfig(state.settings['sync.config']));
  const [busy, setBusy] = useState<null | 'save' | 'test' | 'sync'>(null);

  const lastAt = state.settings['sync.lastAt'];
  const lastResult = state.settings['sync.lastResult'];
  const lastError = state.settings['sync.lastError'];
  const autoOn = state.settings['sync.auto'] !== 'off';
  const intervalMin = Number(state.settings['sync.intervalMin'] ?? 5) || 5;

  if (backend.kind !== 'tauri') {
    return <p className="settings__note">{t("请在安卓版或桌面版中配置同步；浏览器演示版仅保存本地演示数据。")}</p>;
  }

  function update(patch: Partial<SyncConfig>) {
    setCfg((prev) => ({ ...prev, ...patch }));
  }

  async function save(config = cfg) {
    await saveSetting('sync.config', JSON.stringify(config));
  }

  async function handleSave(config = cfg) {
    setBusy('save');
    try {
      await save(config);
      showToast(config.provider === 'off' ? t("已关闭同步") : t("同步设置已保存"));
    } catch (error) {
      setCfg(parseSyncConfig(state.settings['sync.config']));
      showToast(t("保存同步设置失败：{0}", [systemMessage(error)]), undefined, 'danger', 9000);
    } finally {
      setBusy(null);
    }
  }

  function changeProvider(provider: SyncProvider) {
    const next = { ...cfg, provider };
    setCfg(next);
    if (provider === 'off') void handleSave(next);
  }

  async function saveAuto(nextOn: boolean, nextMin: number) {
    try {
      await saveSetting('sync.auto', nextOn ? 'on' : 'off');
      await saveSetting('sync.intervalMin', String(nextMin));
    } catch (error) {
      showToast(t("保存自动同步设置失败：{0}", [systemMessage(error)]), undefined, 'danger');
    }
  }

  async function handleTest() {
    setBusy('test');
    try {
      await save();
      showToast(systemMessage(await testSyncConnection()));
    } catch (e) {
      showToast(systemMessage(e), undefined, 'danger', 9000);
    } finally {
      setBusy(null);
    }
  }

  async function handleSync() {
    setBusy('sync');
    try {
      await save();
      const report = await runSyncNow();
      await refreshFromBackend();
      const parts = [
        report.pushed ? t("已上传") : t("已是最新"),
        report.remoteChanges > 0 ? t("远端变化 {0} 条", [report.remoteChanges]) : '',
        report.filesUp > 0 ? t("附件↑{0}", [report.filesUp]) : '',
        report.filesDown > 0 ? t("附件↓{0}", [report.filesDown]) : '',
      ].filter(Boolean);
      showToast(t("同步完成：{0}", [parts.join(getLanguage() === 'en-US' ? ', ' : '，')]));
    } catch (e) {
      showToast(systemMessage(e), undefined, 'danger', 9000);
    } finally {
      setBusy(null);
    }
  }

  const hint = PROVIDERS.find((p) => p.key === cfg.provider)?.hint;

  return (
    <div className="sync">
      <Field label={t("方式")}>
        <select
          className="input"
          value={cfg.provider}
          disabled={busy !== null}
          aria-label={t("同步方式")}
          onChange={(e) => changeProvider(e.target.value as SyncProvider)}
        >
          {PROVIDERS.map((p) => (
            <option key={p.key} value={p.key} disabled={isMobileNative() && p.key === 'folder'}>
              {p.label}
            </option>
          ))}
        </select>
      </Field>
      {hint && <p className="sync__hint">{hint}</p>}
      {cfg.provider !== 'off' && (
        <p className="sync__hint">{t("同步内容统一存入 {0} 专用目录，首次同步时自动创建。文件位置：{1}。", [SYNC_DIRECTORY, syncFilePath(cfg)])}</p>
      )}

      {cfg.provider === 'folder' && isMobileNative() && <p className="settings__note">{t("安卓端请使用 WebDAV、GitHub 或 S3；桌面的文件夹路径无法在手机访问。")}</p>}
      {cfg.provider === 'folder' && !isMobileNative() && (
        <Field label={t("文件夹")} hint={t("选择同步盘目录，应用会在其中创建 PeoplesTodo-Sync 文件夹")}>
          <input
            className="input"
            placeholder="D:\Sync"
            value={cfg.folderPath}
            onChange={(e) => update({ folderPath: e.target.value })}
          />
        </Field>
      )}

      {cfg.provider === 'webdav' && (
        <>
          <Field label={t("目录地址")} hint={t("可填写 WebDAV 根目录，应用会自动创建 PeoplesTodo-Sync 及附件子目录")}>
            <input
              className="input"
              placeholder="https://dav.jianguoyun.com/dav/"
              value={cfg.url}
              onChange={(e) => update({ url: e.target.value })}
            />
          </Field>
          <Field label={t("用户名")}>
            <input
              className="input"
              value={cfg.username}
              onChange={(e) => update({ username: e.target.value })}
            />
          </Field>
          <Field label={t("密码 / 应用密码")}>
            <input
              className="input"
              type="password"
              value={cfg.password}
              onChange={(e) => update({ password: e.target.value })}
            />
          </Field>
        </>
      )}

      {cfg.provider === 'github' && (
        <>
          <Field label={t("仓库")} hint={t("owner/repo，建议用私有仓库")}>
            <input
              className="input"
              placeholder="your-name/todo-data"
              value={cfg.repo}
              onChange={(e) => update({ repo: e.target.value })}
            />
          </Field>
          <Field label={t("分支")}>
            <input
              className="input"
              value={cfg.branch}
              onChange={(e) => update({ branch: e.target.value })}
            />
          </Field>
          <Field label="Token" hint={t("fine-grained token，只需要该仓库的 Contents 读写权限")}>
            <input
              className="input"
              type="password"
              value={cfg.token}
              onChange={(e) => update({ token: e.target.value })}
            />
          </Field>
        </>
      )}

      {cfg.provider === 's3' && (
        <>
          <Field label="Endpoint" hint={t("留空用 AWS 官方；R2/MinIO 填自己的地址")}>
            <input
              className="input"
              placeholder="https://<account>.r2.cloudflarestorage.com"
              value={cfg.url}
              onChange={(e) => update({ url: e.target.value })}
            />
          </Field>
          <Field label="Bucket">
            <input
              className="input"
              value={cfg.bucket}
              onChange={(e) => update({ bucket: e.target.value })}
            />
          </Field>
          <Field label="Region">
            <input
              className="input"
              value={cfg.region}
              onChange={(e) => update({ region: e.target.value })}
            />
          </Field>
          <Field label="Access Key">
            <input
              className="input"
              value={cfg.accessKey}
              onChange={(e) => update({ accessKey: e.target.value })}
            />
          </Field>
          <Field label="Secret Key">
            <input
              className="input"
              type="password"
              value={cfg.secretKey}
              onChange={(e) => update({ secretKey: e.target.value })}
            />
          </Field>
        </>
      )}

      {(cfg.provider === 'webdav' || cfg.provider === 'github' || cfg.provider === 's3') && (
        <Field label={t("文件名")} hint={t("相对于专用目录，可带子目录；留空用 peoples-todo-sync.json")}>
          <input
            className="input"
            placeholder="peoples-todo-sync.json"
            value={cfg.path}
            onChange={(e) => update({ path: e.target.value })}
          />
        </Field>
      )}

      <div className="sync__actions">
        <Button variant="soft" size="sm" onClick={() => void handleSave()} disabled={busy !== null}>
          {busy === 'save' ? t("保存中…") : t("保存设置")}
        </Button>
        <Button variant="soft" size="sm" onClick={() => void handleTest()} disabled={busy !== null || cfg.provider === 'off'}>
          {busy === 'test' ? t("测试中…") : t("测试连接")}
        </Button>
        <Button
          variant="primary"
          size="sm"
          onClick={() => void handleSync()}
          disabled={busy !== null || cfg.provider === 'off'}
        >
          {busy === 'sync' ? t("同步中…") : t("立即同步")}
        </Button>
        {lastAt && <span className="sync__stamp">{t("上次：{0}", [formatStampTime(lastAt)])}</span>}
      </div>
      <div className="setting-row">
        <div>
          <div className="setting-row__label">{t("自动同步")}</div>
          <div className="setting-row__hint">{t("打开应用先同步一次，之后按间隔继续；关掉就只在你点「立即同步」时同步")}</div>
        </div>
        <div className="sync__auto">
          <Switch
            checked={autoOn}
            label={t("自动同步")}
            onChange={() => void saveAuto(!autoOn, intervalMin)}
          />
          <select
            className="sync__select"
            value={intervalMin}
            disabled={!autoOn}
            onChange={(e) => void saveAuto(autoOn, Number(e.target.value))}
            aria-label={t("自动同步间隔")}
          >
            {[1, 5, 15, 30, 60].map((m) => (
              <option key={m} value={m}>{t("每 {0} 分钟", [m])}</option>
            ))}
          </select>
        </div>
      </div>

      {lastError ? (
        <p className="sync__error">{t("上次失败：{0}", [systemMessage(lastError)])}</p>
      ) : (
        lastResult && <p className="sync__hint">{systemMessage(lastResult)}</p>
      )}
      <p className="sync__hint">{t("冲突按「记录级」处理：同一条任务以最后修改时间较新的为准；任务和它的步骤算一个整体。")}</p>
    </div>
  );
}

/** UTC ISO → 本地「月-日 时:分」 */
function formatStampTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
