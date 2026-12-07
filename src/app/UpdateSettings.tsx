import { getLanguage, systemMessage, t } from '@/lib/i18n';
import { useEffect, useRef } from 'react';
import { Button, Field, Switch } from '@/components/ui';
import { Icon } from '@/components/Icon';
import { cn } from '@/lib/cn';
import { retryFailedWrites, useAppState } from '@/data/store';
import { APP_VERSION } from '@/data/version';
import {
  UPDATE_CONFIG_KEY, UPDATE_HISTORY_KEY, UPDATE_INTERVALS, UPDATE_SOURCES,
  isUpdateAvailable, nextUpdateCheckAt, parseUpdateConfig, parseUpdateHistory,
} from '@/data/updates';
import { updateController, useUpdateStatus } from '@/hooks/useUpdateChecks';

/** 按当前界面语言将时间字符串显示为本地二十四小时制时间。 */
function formatTime(value: string): string {
  return new Date(value).toLocaleString(getLanguage(), { hour12: false });
}

/** 用本地数字格式显示实际字节数，不根据计时或估计制造进度。 */
function formatBytes(value: number): string {
  return t('{0} 字节', [value.toLocaleString(getLanguage())]);
}

/** 展示真实发布、共享下载状态及显式安装入口，保留原有调度与设置布局。 */
export function UpdateSettings({ focus = false }: { focus?: boolean }) {
  const { settings, saveError, saveRetrying } = useAppState();
  const status = useUpdateStatus();
  const config = parseUpdateConfig(settings[UPDATE_CONFIG_KEY]);
  const history = parseUpdateHistory(settings[UPDATE_HISTORY_KEY], config);
  const source = UPDATE_SOURCES.find(/* 查找当前选中来源的展示信息。 */ item => item.key === config.source)!;
  const available = isUpdateAvailable(history?.release);
  const nextAt = nextUpdateCheckAt(config, history);
  const section = useRef<HTMLElement>(null);
  const download = status.download;
  const downloading = download.phase === 'downloading';
  const cancelling = download.phase === 'cancelling';
  const installing = download.phase === 'installing';
  const ready = download.phase === 'ready';
  const opened = download.phase === 'opened';
  const busy = status.checking || status.saving || downloading || cancelling || installing;

  useEffect(/* 从更新入口进入时将更新区域滚动到可见位置。 */ () => {
    if (focus) section.current?.scrollIntoView({ block: 'start' });
  }, [focus]);

  const title = !status.supported ? t('当前平台不支持安装包更新')
    : status.checking ? t('正在检查更新…')
      : history?.error ? t('暂时无法检查更新')
        : available ? t('发现新版本 v{0}', [history!.release!.version])
            : history?.checkedAt ? t('未发现可用更新') : t('检查是否有新版本');

  const action = downloading ? t('正在下载…') : cancelling ? t('正在取消…')
    : installing ? t('正在保存并打开安装器…') : opened ? t('安装器已打开')
      : ready ? download.error ? t('重试打开安装器') : t('打开安装器')
        : download.phase === 'error' || download.phase === 'cancelled' ? t('重新下载') : t('下载更新');

  return (
    <section ref={section} className="settings__group updates" aria-label={t('软件更新')}>
      <div className="updates__heading"><h3 className="settings__head">{t('软件更新')}</h3></div>
      <div className={cn('updates__status', status.supported && available && 'is-available', history?.error && 'is-error')}>
        <div className={cn('updates__status-icon', status.checking && 'is-checking')} aria-hidden="true">
          <Icon name={status.checking ? 'repeat' : status.supported && available ? 'download' : history?.checkedAt ? 'check' : 'repeat'} size={22} />
        </div>
        <div className="updates__status-copy" role="status" aria-live="polite">
          <strong>{title}</strong>
          <span>{t('当前版本 v{0} · {1}', [APP_VERSION, source.label])}</span>
        </div>
        <Button variant="soft" disabled={!status.supported || busy} onClick={/* 通过共享控制器请求真实发布信息。 */ () => void updateController.check()}>
          {status.checking ? t('检查中…') : history?.error ? t('重新检查') : t('检查更新')}
        </Button>
      </div>

      {!status.supported && <p className="settings__note">{t('此平台不支持下载安装更新，仅 Windows 原生版可用。')}</p>}
      {saveError && <div className="updates__error" role="alert"><p>{t('有更改保存失败，请先导出当前数据备份并处理保存问题，再安装更新。')}</p>
        <Button variant="soft" disabled={saveRetrying} onClick={/* 在更新页也提供安全保存重试入口。 */ () => void retryFailedWrites()}>{saveRetrying ? t('正在重试保存…') : t('重试保存')}</Button>
      </div>}
      {(status.error || history?.error) && <p className="updates__error" role="alert">{systemMessage(status.error || history?.error || '')}</p>}

      {status.supported && available && !status.checking && (
        <div className="updates__release">
          <div className="updates__release-heading"><strong>{t('本次更新')}</strong><span>{history!.release!.assetName}</span></div>
          <ul>{history!.release!.notes.map(/* 原样展示仓库发布说明，不翻译发布者文本。 */ (note, index) => <li key={index}>{note}</li>)}</ul>
          {history!.release!.size !== null && <p className="settings__note">{t('安装包大小：{0}', [formatBytes(history!.release!.size)])}</p>}
          <Button variant="primary" icon="download" disabled={busy || opened} onClick={/* 下载完成后的独立点击才会执行保存保护并打开安装器。 */ () => void (ready ? updateController.install() : updateController.download())}>
            {action}
          </Button>
          <p className="settings__note">{t('仅自动检查；下载和打开安装器都需要手动点击。安装器打开后，请按其要求关闭应用并完成更新。')}</p>
        </div>
      )}

      {download.phase !== 'idle' && (
        <div className="updates__download">
          {(downloading || cancelling || download.total !== null) && <progress value={download.total === null ? undefined : download.downloaded}
            max={download.total ?? 1} aria-label={t('下载进度')} />}
          <p role="status" aria-live="polite">{download.total === null
            ? t('已下载 {0}，总大小未知', [formatBytes(download.downloaded)])
            : t('已下载 {0} / {1}', [formatBytes(download.downloaded), formatBytes(download.total)])}</p>
          {(downloading || cancelling) && <Button variant="ghost" size="sm" disabled={cancelling}
            onClick={/* 取消真实下载并使任何迟到凭证失效。 */ () => void updateController.cancelDownload()}>{cancelling ? t('正在取消…') : t('取消下载')}</Button>}
          {download.phase === 'cancelled' && <p role="status">{t('下载已取消，可重新下载。')}</p>}
          {ready && <p role="status">{t('下载和校验已完成，请点击“打开安装器”继续。')}</p>}
          {installing && <p role="status">{t('正在保存并打开安装器…')}</p>}
          {opened && <p role="status">{t('安装器已打开，请按安装器要求关闭应用并完成更新。')}</p>}
          {download.error && <p className="updates__error" role="alert">{systemMessage(download.error)}</p>}
        </div>
      )}

      <div className="setting-row">
        <div>
          <div className="setting-row__label">{t('自动检查更新')}</div>
          <div className="setting-row__hint">{t('应用运行期间检查，发现新版时提醒')}</div>
        </div>
        <Switch checked={config.autoCheck} label={t('自动检查更新')} disabled={status.saving || installing}
          onChange={/* 配置变更会取消当前下载，再保存自动检查开关。 */ () => void updateController.saveConfig({ autoCheck: !config.autoCheck })} />
      </div>
      <Field label={t('检查频率')}>
        <select className="input" aria-label={t('检查频率')} value={config.intervalHours} disabled={!config.autoCheck || status.saving || installing}
          onChange={/* 保存所选检查间隔，取消属于旧配置的下载。 */ event => void updateController.saveConfig({ intervalHours: Number(event.target.value) })}>
          {UPDATE_INTERVALS.map(/* 展示支持的更新检查频率。 */ item => <option key={item.hours} value={item.hours}>{item.label}</option>)}
        </select>
      </Field>

      <Field label={t('更新来源')}>
        <div className="updates__sources" role="radiogroup" aria-label={t('更新来源')}>
          {UPDATE_SOURCES.map(/* 保留原有来源卡片，下载期间也可切源并触发取消。 */ item => (
            <label key={item.key} className={cn('updates__source', config.source === item.key && 'is-active')}>
              <input type="radio" name="update-source" value={item.key} checked={config.source === item.key}
                disabled={status.saving || installing} onChange={/* 取消旧来源的操作并保存新来源。 */ () => void updateController.saveConfig({ source: item.key })} />
              <span><strong>{item.label}</strong><small>{item.provider}</small></span>
              {config.source === item.key && <Icon name="check" size={16} />}
            </label>
          ))}
        </div>
        <p className="updates__source-hint">{source.hint}</p>
      </Field>

      <div className="updates__schedule">
        <p>{t('上次成功检查：{0}', [history?.checkedAt ? formatTime(history.checkedAt) : t('尚未检查')])}</p>
        {history?.error && <p>{t('上次尝试：{0}（失败）', [formatTime(history.attemptedAt)])}</p>}
        <p>{!config.autoCheck ? t('自动检查已关闭，仍可手动检查')
          : config.intervalHours === 0 ? t('每次启动检查一次；手动检查不受限制')
            : nextAt ? t('下次检查：{0}（应用运行时）', [formatTime(nextAt)]) : t('应用运行后自动检查')}</p>
      </div>
    </section>
  );
}
