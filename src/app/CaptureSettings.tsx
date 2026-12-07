import { systemMessage, t } from '@/lib/i18n';
import { useEffect, useRef, useState } from 'react';
import { Field, Switch } from '@/components/ui';
import { ShortcutRecorder } from '@/components/ShortcutRecorder';
import { backend, getState, refreshFromBackend, useAppState } from '@/data/store';
import { DEFAULT_COMBO, applyCaptureConfig, readCaptureConfig, type CaptureInfo } from '@/data/capture';

/** 配置桌面全局捕获快捷键，并显示原生端实际注册状态和错误。 */
export function CaptureSettings() {
  const state = useAppState();
  const [combo, setCombo] = useState(state.settings['capture.shortcut'] || DEFAULT_COMBO);
  const [enabled, setEnabled] = useState(state.settings['capture.enabled'] !== 'off');
  const [registered, setRegistered] = useState<boolean | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const saving = useRef(false);
  const generation = useRef(0);

  /** 用原生端返回的配置和注册结果同步表单及提示。 */
  function applyInfo(info: CaptureInfo) {
    setCombo(info.combo);
    setEnabled(info.enabled);
    setRegistered(info.registered);
    setError(info.error || null);
    setNotice(info.notice || '');
  }

  useEffect(/* 外部设置变化时同步快捷键与启用状态 */ () => {
    setCombo(state.settings['capture.shortcut'] || DEFAULT_COMBO);
    setEnabled(state.settings['capture.enabled'] !== 'off');
  }, [state.settings['capture.shortcut'], state.settings['capture.enabled']]);

  useEffect(/* 桌面端定期核对运行时注册状态，并在卸载时停止 */ () => {
    if (backend.kind !== 'tauri') return;
    let alive = true;
    let checking = false;
    /** 跳过重叠检查及保存过程，仅应用当前配置代次的有效响应。 */
    const check = async () => {
      if (checking || saving.current) return;
      const revision = generation.current;
      checking = true;
      try {
        const info = await readCaptureConfig();
        if (alive && !saving.current && generation.current === revision) applyInfo(info);
      } catch (e) {
        if (alive && generation.current === revision) setError(String(e));
      } finally {
        checking = false;
      }
    };
    void check();
    const timer = window.setInterval(/* 每三秒尝试核对原生配置 */ () => { void check(); }, 3000);
    return /* 阻止卸载后的状态回写并清除轮询 */ () => { alive = false; window.clearInterval(timer); };
  }, []);

  if (backend.kind !== 'tauri') {
    return <p className="settings__note">{t("全局快速捕获只在桌面版可用。")}</p>;
  }

  /** 串行应用快捷键配置并刷新存储；失败后核对运行时状态，必要时回退显示存储值。 */
  async function save(nextCombo: string, nextEnabled: boolean) {
    if (saving.current) return;
    saving.current = true;
    generation.current++;
    setBusy(true);
    setError(null);
    try {
      applyInfo(await applyCaptureConfig(nextCombo, nextEnabled));
      await refreshFromBackend();
    } catch (e) {
      // 保存失败后核对运行时实际状态；旧组合仍有效时也明确展示出来。
      let contextualNotice = false;
      try {
        const info = await readCaptureConfig();
        contextualNotice = !!info.notice;
        applyInfo(info);
      } catch {
        const settings = getState().settings;
        setCombo(settings['capture.shortcut'] || DEFAULT_COMBO);
        setEnabled(settings['capture.enabled'] !== 'off');
        setRegistered(null);
      }
      if (!contextualNotice) setError(String(e));
    } finally {
      saving.current = false;
      setBusy(false);
    }
  }

  let status = t("正在核对注册状态");
  if (!enabled) status = t("未启用");
  else if (registered) status = t("已生效，可在任意程序中使用");
  else if (notice) status = t("等待其他待办窗口释放快捷键");
  else if (error) status = t("尚未注册成功");

  return (
    <div className="sync">
      <div className="setting-row">
        <div>
          <div className="setting-row__label">{t("全局快速捕获")}</div>
          <div className="setting-row__hint">{t("在任意程序中唤起捕获小窗；第一行作标题，其余内容作备注")}</div>
        </div>
        <Switch
          checked={enabled}
          disabled={busy}
          label={t("全局快速捕获")}
          onChange={/* 应用当前快捷键的新启用状态 */ () => { void save(combo, !enabled); }}
        />
      </div>

      <Field label={t("捕获快捷键")} hint={t("点击后按组合键更改；注册失败会保留仍有效的原组合。")}>
        <ShortcutRecorder
          value={combo}
          disabled={!enabled || busy}
          onChange={/* 保留启用状态并应用录制的新快捷键 */ (next) => { void save(next, enabled); }}
        />
      </Field>
      <p className="settings__note" role="status">{busy ? t("正在应用快捷键…") : status}</p>
      {notice && <p className="capture-notice" role="status">{systemMessage(notice)}</p>}
      {error && <p className="sync__error">{systemMessage(error)}</p>}
    </div>
  );
}
