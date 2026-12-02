import { getLanguage, t } from '@/lib/i18n';
import { useEffect, useRef, useState } from 'react';
import { Button, Field, Switch } from '@/components/ui';
import { Icon } from '@/components/Icon';
import { cn } from '@/lib/cn';
import { useAppState } from '@/data/store';
import { APP_VERSION } from '@/data/version';
import {
  UPDATE_CONFIG_KEY, UPDATE_HISTORY_KEY, UPDATE_INTERVALS, UPDATE_SOURCES,
  nextUpdateCheckAt, parseUpdateConfig, parseUpdateHistory, type UpdateScenario,
} from '@/data/updates';
import { updateController, useUpdateStatus } from '@/hooks/useUpdateChecks';

function formatTime(value: string): string {
  return new Date(value).toLocaleString(getLanguage(), { hour12: false });
}

export function UpdateSettings({ focus = false }: { focus?: boolean }) {
  const { settings } = useAppState();
  const status = useUpdateStatus();
  const config = parseUpdateConfig(settings[UPDATE_CONFIG_KEY]);
  const history = parseUpdateHistory(settings[UPDATE_HISTORY_KEY], config);
  const source = UPDATE_SOURCES.find((item) => item.key === config.source)!;
  const available = !!history?.release && history.release.version !== APP_VERSION;
  const nextAt = nextUpdateCheckAt(config, history);
  const section = useRef<HTMLElement>(null);
  const [progress, setProgress] = useState<number | null>(null);
  const downloading = progress !== null && progress < 100;

  useEffect(() => {
    if (focus) section.current?.scrollIntoView({ block: 'start' });
  }, [focus]);

  useEffect(() => { setProgress(null); }, [config.source, config.scenario, history?.attemptedAt]);

  useEffect(() => {
    if (!downloading) return;
    const timer = window.setInterval(() => setProgress((value) => Math.min(100, (value ?? 0) + 10)), 180);
    return () => clearInterval(timer);
  }, [downloading]);

  const title = status.checking ? t("正在检查更新…")
    : history?.error ? t("暂时无法检查更新")
      : available ? t("发现新版本 v{0}", [history!.release!.version])
        : history?.release ? t("当前已是最新版本") : t("检查是否有新版本");

  return (
    <section ref={section} className="settings__group updates" aria-label={t("软件更新")}>
      <div className="updates__heading">
        <h3 className="settings__head">{t("软件更新")}</h3>
        <span className="updates__badge">{t("模拟模式")}</span>
      </div>
      <div className={cn('updates__status', available && 'is-available', history?.error && 'is-error')}>
        <div className={cn('updates__status-icon', status.checking && 'is-checking')} aria-hidden="true">
          <Icon name={status.checking ? 'repeat' : available ? 'download' : history?.release ? 'check' : 'repeat'} size={22} />
        </div>
        <div className="updates__status-copy" role="status" aria-live="polite">
          <strong>{title}</strong>
          <span>{t("当前版本 v{0} · {1}", [APP_VERSION, source.label])}</span>
        </div>
        <Button variant="soft" disabled={status.checking || status.saving || downloading} onClick={() => void updateController.check()}>
          {status.checking ? t("检查中…") : history?.error ? t("重新检查") : t("检查更新")}
        </Button>
      </div>

      {(status.error || history?.error) && <p className="updates__error" role="alert">{t(status.error || history?.error || '')}</p>}

      {available && !status.checking && (
        <div className="updates__release">
          <div className="updates__release-heading"><strong>{t("本次更新")}</strong><span>{t("模拟版本说明")}</span></div>
          <ul>{history!.release!.notes.map((note, index) => <li key={index}>{t(note)}</li>)}</ul>
          <Button variant="primary" icon="download" disabled={downloading || status.saving} onClick={() => setProgress(0)}>
            {downloading ? t("模拟下载中 {0}%", [progress]) : progress === 100 ? t("再次模拟下载") : t("模拟下载更新")}
          </Button>
          {progress !== null && (
            <div className="updates__download">
              <progress value={progress} max={100} aria-label={t("模拟下载进度")} />
              <p role="status">{progress === 100 ? t("下载演示完成，未下载或安装文件。") : t("正在演示下载进度…")}</p>
            </div>
          )}
        </div>
      )}

      <div className="setting-row">
        <div>
          <div className="setting-row__label">{t("自动检查更新")}</div>
          <div className="setting-row__hint">{t("应用运行期间检查，发现新版时提醒")}</div>
        </div>
        <Switch checked={config.autoCheck} label={t("自动检查更新")} disabled={status.saving}
          onChange={() => void updateController.saveConfig({ autoCheck: !config.autoCheck })} />
      </div>
      <Field label={t("检查频率")}>
        <select className="input" aria-label={t("检查频率")} value={config.intervalHours} disabled={!config.autoCheck || status.saving}
          onChange={(event) => void updateController.saveConfig({ intervalHours: Number(event.target.value) })}>
          {UPDATE_INTERVALS.map((item) => <option key={item.hours} value={item.hours}>{item.label}</option>)}
        </select>
      </Field>

      <Field label={t("更新来源")}>
        <div className="updates__sources" role="radiogroup" aria-label={t("更新来源")}>
          {UPDATE_SOURCES.map((item) => (
            <label key={item.key} className={cn('updates__source', config.source === item.key && 'is-active')}>
              <input type="radio" name="update-source" value={item.key} checked={config.source === item.key}
                disabled={status.saving || downloading} onChange={() => void updateController.saveConfig({ source: item.key })} />
              <span><strong>{item.label}</strong><small>{t("{0} · 模拟", [item.provider])}</small></span>
              {config.source === item.key && <Icon name="check" size={16} />}
            </label>
          ))}
        </div>
        <p className="updates__source-hint">{t("{0}。当前两个来源均使用本地模拟数据。", [source.hint])}</p>
      </Field>

      <div className="updates__schedule">
        <p>{t("上次成功检查：{0}", [history?.checkedAt ? formatTime(history.checkedAt) : t("尚未检查")])}</p>
        {history?.error && <p>{t("上次尝试：{0}（失败）", [formatTime(history.attemptedAt)])}</p>}
        <p>{!config.autoCheck ? t("自动检查已关闭，仍可手动检查")
          : config.intervalHours === 0 ? t("每次启动检查一次；手动检查不受限制")
            : nextAt ? t("下次检查：{0}（应用运行时）", [formatTime(nextAt)]) : t("应用运行后自动检查")}</p>
      </div>

      <details className="updates__demo">
        <summary>{t("模拟场景")}</summary>
        <p>{t("发布仓库尚未建立。可切换以下场景体验检查结果；检查和下载均不会访问网络，实际版本保持不变。")}</p>
        <select className="input" aria-label={t("模拟检查结果")} value={config.scenario} disabled={status.saving || downloading}
          onChange={(event) => void updateController.saveConfig({ scenario: event.target.value as UpdateScenario })}>
          <option value="available">{t("发现新版本")}</option>
          <option value="latest">{t("已是最新版本")}</option>
          <option value="error">{t("检查失败")}</option>
        </select>
      </details>
    </section>
  );
}
