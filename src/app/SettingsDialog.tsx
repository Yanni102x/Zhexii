import { WebDataSettings } from '@/pwa/WebDataSettings';
import { WebSyncSettings } from '@/pwa/WebSyncSettings';
import { PwaSettings } from '@/pwa/PwaControls';
import { LANGUAGE_SETTING, normalizeLanguage, systemMessage, t } from '@/lib/i18n';
import { useBackDismiss } from '@/hooks/useBackDismiss';
import { useEffect, useId, useRef, useState } from 'react';
import { Button, Dialog, Field, Switch } from '@/components/ui';
import { Icon, type IconName } from '@/components/Icon';
import { SyncSettings } from './SyncSettings';
import { CaptureSettings } from './CaptureSettings';
import { ShortcutSettings } from './ShortcutSettings';
import { UpdateSettings } from './UpdateSettings';
import { APP_VERSION } from '@/data/version';
import { AppIcon } from '@/components/AppIcon';
import { AndroidReminderSettings } from './AndroidReminderSettings';
import { NotificationSettings } from './NotificationSettings';
import { AgentSettings } from './AgentSettings';
import { cn } from '@/lib/cn';
import { isDesktop, isMobileNative, isWindowsDesktop } from '@/lib/platform';
import {
  accentName,
  backend,
  exportSnapshot,
  setSetting,
  saveSetting,
  importSnapshot,
  setAccent,
  setTheme,
  themeMode,
  showToast,
  useAppState,
  type ThemeMode,
} from '@/data/store';

const THEMES: Array<{ key: ThemeMode; label: string }> = [
  { key: 'light', /** 按当前语言读取浅色主题名称。 */ get label() { return t("浅色"); } },
  { key: 'dark', /** 按当前语言读取深色主题名称。 */ get label() { return t("深色"); } },
  { key: 'paper', /** 按当前语言读取宣纸主题名称。 */ get label() { return t("宣纸"); } },
  { key: 'system', /** 按当前语言读取跟随系统选项名称。 */ get label() { return t("跟随系统"); } },
];

const ACCENTS = [
  { key: 'people', /** 按当前语言读取朱红配色名称。 */ get label() { return t("朱红"); }, hex: '#c1281f' },
  { key: 'tianqing', /** 按当前语言读取天青配色名称。 */ get label() { return t("天青"); }, hex: '#3f7180' },
  { key: 'moss', /** 按当前语言读取苔绿配色名称。 */ get label() { return t("苔绿"); }, hex: '#2c6f52' },
  { key: 'cinnabar', /** 按当前语言读取朱砂配色名称。 */ get label() { return t("朱砂"); }, hex: '#a93832' },
  { key: 'celadon', /** 按当前语言读取青瓷配色名称。 */ get label() { return t("青瓷"); }, hex: '#3e7467' },
  { key: 'indigo', /** 按当前语言读取黛蓝配色名称。 */ get label() { return t("黛蓝"); }, hex: '#405574' },
  { key: 'ochre', /** 按当前语言读取赭石配色名称。 */ get label() { return t("赭石"); }, hex: '#8b543b' },
  { key: 'lotus', /** 按当前语言读取藕荷配色名称。 */ get label() { return t("藕荷"); }, hex: '#875b78' },
];

type SettingsSection = 'general' | 'shortcuts' | 'agent' | 'notifications' | 'data' | 'about';

/** 组织分区设置、备份导入与平台功能入口，并管理移动布局的导航和焦点。 */
export function SettingsDialog({ onClose, mobile = false, focusUpdates = false }: { onClose: () => void; mobile?: boolean; focusUpdates?: boolean }) {
  const state = useAppState();
  const settingsId = useId();
  const fileInput = useRef<HTMLInputElement>(null);
  const navigation = useRef<HTMLElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const lastSection = useRef<SettingsSection | null>(null);
  const [activeSection, setActiveSection] = useState<SettingsSection | null>(/* 按更新入口和移动布局选择初始分区 */ () => focusUpdates ? 'about' : mobile ? null : 'general');
  const [busy, setBusy] = useState(false);
  const importBusy = busy || state.datasetReplacing;
  useBackDismiss(!importBusy && mobile && activeSection !== null, /* 仅在没有数据替换时返回分类，防止导入期间离开当前流程。 */ () => setActiveSection(null));
  const [autostart, setAutostart] = useState(false);
  const [savingLanguage, setSavingLanguage] = useState(false);
  const soundOn = state.settings.sound !== 'off';
  const sections: Array<{ id: SettingsSection; label: string; description: string; icon: IconName }> = [
    { id: 'general', label: t('通用'), description: t('语言、外观与日常使用偏好'), icon: 'sliders' },
    ...(!mobile ? [{ id: 'shortcuts' as const, label: t('快捷键'), description: isDesktop() ? t('快速捕获与应用内快捷键') : t('应用内快捷键'), icon: 'command' as const }] : []),
    ...(isWindowsDesktop() ? [
      { id: 'agent' as const, label: t('Agent 接入'), description: t('连接本机 MCP 客户端'), icon: 'command' as const },
      { id: 'notifications' as const, label: t('消息通知'), description: t('扫码绑定通知渠道'), icon: 'bell' as const },
    ] : []),
    { id: 'data', label: t('数据与同步'), description: backend.kind === 'browser' ? t('本机存储、数据保护、备份与同步') : t('本机存储、备份与多端同步'), icon: 'folder' },
    { id: 'about', label: backend.kind === 'tauri' ? t('关于与更新') : t('关于'), description: backend.kind === 'tauri' ? t('版本信息与软件更新') : t('版本信息、安装与离线使用'), icon: 'info' },
  ];
  const currentSection = sections.find(/* 查找当前分区的标题和说明 */ (section) => section.id === activeSection);

  useEffect(/* 更新入口激活时切换到关于分区 */ () => {
    if (focusUpdates) setActiveSection('about');
  }, [focusUpdates]);

  useEffect(/* 监听全局打开更新页事件，并在卸载时移除 */ () => {
    /** 收到更新入口事件后显示关于分区。 */
    const openUpdates = () => setActiveSection('about');
    window.addEventListener('pt:open-updates', openUpdates);
    return /* 卸载时解除全局更新入口监听 */ () => window.removeEventListener('pt:open-updates', openUpdates);
  }, []);

  useEffect(/* 切换分区时重置滚动，并在移动布局中移动或恢复导航焦点 */ () => {
    if (content.current) content.current.scrollTop = 0;
    if (!mobile) return;
    if (activeSection) {
      lastSection.current = activeSection;
      heading.current?.focus({ preventScroll: true });
    } else if (lastSection.current) {
      navigation.current?.querySelector<HTMLButtonElement>(`[data-settings-section="${lastSection.current}"]`)?.focus({ preventScroll: true });
    }
  }, [activeSection, mobile]);

  useEffect(/* 桌面端异步读取开机启动状态，卸载后不回写 */ () => {
    if (!isDesktop()) return;
    let alive = true;
    void import('@tauri-apps/plugin-autostart')
      .then(/* 调用插件读取当前开机启动配置 */ (mod) => mod.isEnabled())
      .then(/* 组件仍挂载时更新开机启动开关 */ (enabled) => {
        if (alive) setAutostart(enabled);
      })
      .catch(/* 忽略初始开机启动状态读取失败 */ () => undefined);
    return /* 阻止卸载后的异步开机启动状态回写 */ () => {
      alive = false;
    };
  }, []);

  /** 调用插件启停开机启动并重新读取实际状态，失败时记录到控制台。 */
  async function toggleAutostart(next: boolean) {
    try {
      const mod = await import('@tauri-apps/plugin-autostart');
      await (next ? mod.enable() : mod.disable());
      setAutostart(await mod.isEnabled());
    } catch (e) {
      console.error(e);
    }
  }

  /** 用户确认后读取不超过 25 MB 的备份并替换当前数据，展示导入错误。 */
  async function handleImport(file: File) {
    if (!window.confirm(t('导入会替换当前任务、清单和设置。建议先导出备份，确定继续吗？'))) return;
    setBusy(true);
    try {
      if (file.size > 25 * 1024 * 1024) throw new Error(t('备份文件超过 25 MB，请拆分或在桌面版处理。'));
      await importSnapshot(await file.text());
    } catch (error) {
      showToast(systemMessage(error), undefined, 'danger');
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog
      open
      title={t("设置")}
      autoFocusInput={false}
      className={cn('settings-dialog', mobile && 'settings-dialog--mobile')}
      width={820}
      onClose={/* 导入期间保留阻塞界面，避免旧任务字段继续接收输入。 */ () => { if (!importBusy) onClose(); }}
      dismissable={!importBusy}
      backDismissable={!importBusy && (!mobile || activeSection === null)}
      footer={
        <Button variant="soft" disabled={importBusy} onClick={onClose}>{t("关闭")}</Button>
      }
    >
      <div className={cn('settings', mobile && 'settings--mobile')}>
        <nav ref={navigation} className="settings__nav" aria-label={t('设置分类')} hidden={mobile && activeSection !== null}>
          <div className="settings__nav-title">{t('设置分类')}</div>
          {sections.map(/* 生成分区导航及当前选中状态 */ (section) => (
            <button
              key={section.id}
              type="button"
              className={cn('settings__nav-item', activeSection === section.id && 'is-active')}
              aria-current={activeSection === section.id ? 'page' : undefined}
              aria-controls={`${settingsId}-${section.id}`}
              data-settings-section={section.id}
              onClick={/* 显示所选设置分区 */ () => setActiveSection(section.id)}
            >
              <span className="settings__nav-icon"><Icon name={section.icon} size={18} /></span>
              <span className="settings__nav-copy">
                <span className="settings__nav-label">{section.label}</span>
                {mobile && <span className="settings__nav-description">{section.description}</span>}
              </span>
              {mobile && <Icon name="chevronRight" size={17} className="settings__nav-chevron" />}
            </button>
          ))}
        </nav>
        <div ref={content} className="settings__content" hidden={mobile && activeSection === null}>
          {mobile && <Button variant="ghost" icon="chevronLeft" className="settings__back" onClick={/* 返回移动布局的全部分类导航 */ () => setActiveSection(null)}>{t('全部分类')}</Button>}
          <div className="settings__page-head">
            <h3 ref={heading} className="settings__title" tabIndex={-1}>{currentSection?.label}</h3>
            <p className="settings__description">{currentSection?.description}</p>
          </div>
          {/* Keep panels mounted so switching categories preserves unsaved form values. */}
          <section id={`${settingsId}-general`} aria-label={t('通用')} hidden={activeSection !== 'general'}>
            <section className="settings__group">
              <h3 className="settings__head">{t('界面语言')}</h3>
              <Field label={t('语言')} hint={t('切换后立即生效，默认使用中文。')}>
                <select className="input" aria-label="语言 / Language" value={normalizeLanguage(state.settings.language)} disabled={savingLanguage}
                  onChange={/* 保存语言设置，保存期间禁用选择并在失败时提示 */ async (event) => {
                    setSavingLanguage(true);
                    try { await saveSetting(LANGUAGE_SETTING, event.target.value); }
                    catch { showToast(t('语言设置保存失败，请重试。'), undefined, 'danger'); }
                    finally { setSavingLanguage(false); }
                  }}>
                  <option value="zh-CN">简体中文</option>
                  <option value="en-US">English</option>
                </select>
              </Field>
            </section>
            <section className="settings__group">
              <h3 className="settings__head">{t('使用偏好')}</h3>
              <div className="setting-row">
                <div>
                  <div className="setting-row__label">{t("完成任务的提示音")}</div>
                  <div className="setting-row__hint">{t("勾选任务时播放一声轻响")}</div>
                </div>
                <Switch
                  checked={soundOn}
                  label={t("提示音")}
                  onChange={/* 切换并写入完成任务提示音设置 */ () => setSetting('sound', soundOn ? 'off' : 'on')}
                />
              </div>
              {isDesktop() && (
                <div className="setting-row">
                  <div>
                    <div className="setting-row__label">{t("开机自动启动")}</div>
                    <div className="setting-row__hint">{t("登录 Windows 后自动打开，提醒不落空")}</div>
                  </div>
                  <Switch checked={autostart} label={t("开机自动启动")} onChange={/* 请求切换系统开机启动状态 */ () => void toggleAutostart(!autostart)} />
                </div>
              )}
              {isMobileNative() && <AndroidReminderSettings />}
            </section>
            <section className="settings__group">
              <h3 className="settings__head">{t('外观')}</h3>
              <Field label={t("主题")}>
                <div className="segmented">
                  {THEMES.map(/* 展示各主题及当前选中状态 */ (t) => (
                    <button
                      key={t.key}
                      type="button"
                      className={cn('segmented__item', themeMode() === t.key && 'is-active')}
                      aria-pressed={themeMode() === t.key}
                      onClick={/* 应用所选主题 */ () => setTheme(t.key)}
                    >
                      {t.label}
                    </button>
                  ))}
                </div>
              </Field>
              <Field label={t("主题配色")} hint={t("配色可与浅色、深色、宣纸主题自由组合。")}>
                <div className="accents">
                  {ACCENTS.map(/* 展示配色色块及当前选中状态 */ (a) => (
                    <button
                      key={a.key}
                      type="button"
                      className={cn('accent-opt', accentName() === a.key && 'is-active')}
                      aria-pressed={accentName() === a.key}
                      onClick={/* 应用所选主题配色 */ () => setAccent(a.key)}
                    >
                      <span className="accent-opt__dot" style={{ background: a.hex }} />
                      {a.label}
                    </button>
                  ))}
                </div>
              </Field>
            </section>
          </section>

          {!mobile && <section id={`${settingsId}-shortcuts`} aria-label={t('快捷键')} hidden={activeSection !== 'shortcuts'}>
            <section className="settings__group">
              {isDesktop() && <CaptureSettings />}
              <div className="keyset__fixed-title">{t("应用内快捷键")}</div>
              <ShortcutSettings />
            </section>
          </section>}

          <section id={`${settingsId}-data`} aria-label={t('数据与同步')} hidden={activeSection !== 'data'}>
            {backend.kind === 'browser' ? <WebDataSettings /> : <section className="settings__group">
              <h3 className="settings__head">{t('数据与备份')}</h3>
              <Field label={t("存储位置")}>
                <div className="path-row">
                  <code className="path">{state.dbPath || '—'}</code>
                  {isDesktop() && (
                    <Button variant="ghost" size="sm" onClick={/* 请求后端打开本机数据目录 */ () => void backend.openDataDir()}>{t("打开目录")}</Button>
                  )}
                </div>
              </Field>
              <div className="settings__actions">
                {!isMobileNative() && <Button variant="soft" icon="download" onClick={/* 请求导出当前数据快照 */ () => void exportSnapshot()}>{t("导出备份")}</Button>}
                <Button variant="soft" icon="upload" onClick={/* 打开备份文件选择器 */ () => fileInput.current?.click()} disabled={busy}>
                  {busy ? t("导入中…") : t("导入备份")}
                </Button>
                <input
                  ref={fileInput}
                  type="file"
                  accept="application/json,.json"
                  className="sr-only"
                  onChange={/* 导入首个所选文件，并清空选择以允许再次选取同一文件 */ (e) => {
                    const file = e.target.files?.[0];
                    if (file) void handleImport(file);
                    e.target.value = '';
                  }}
                />
              </div>
              <p className="settings__note">{t("备份包含私人任务和设置，可能含同步密码或 Token，请勿上传到公开仓库或问题报告。当前 JSON 备份不含附件文件或附件关联。")}</p>
            </section>}
            <section className="settings__group">
              <h3 className="settings__head">{t('同步')}</h3>
              {backend.kind === 'tauri' ? <SyncSettings /> : <WebSyncSettings />}
              {isMobileNative() && <p className="settings__note">{t('安卓端自动同步仍需应用运行；已保存的提醒由系统调度。系统强行停止应用后需重新打开；部分手机还需允许后台运行。')}</p>}
            </section>
          </section>

          <section id={settingsId + '-' + (activeSection ?? 'about')} aria-label={currentSection?.label} hidden={!['about', 'agent', 'notifications'].includes(activeSection ?? '')}>
            {activeSection === 'agent' && <AgentSettings />}
            {activeSection === 'notifications' && <NotificationSettings />}
            {activeSection === 'about' && <>
            <section className="settings__group settings__about">
              <div className="about">
                <AppIcon className="about__mark" size={40} motion />
                <div>
                  <div className="about__name">{t("褶隙")}</div>
                  <div className="about__meta">{t("版本 {0} · 本地优先 · {1}", [APP_VERSION, isMobileNative() ? t("安卓版") : backend.kind === 'tauri' ? t("桌面版") : t("网页版")])}</div>
                </div>
              </div>
            </section>
            {backend.kind === 'tauri' ? <UpdateSettings focus={focusUpdates && activeSection === 'about'} /> : <PwaSettings />}
            </>}
          </section>
        </div>
      </div>
    </Dialog>
  );
}
