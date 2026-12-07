import { PwaNotice } from '@/pwa/PwaControls';
import { useBrowserData } from '@/hooks/useBrowserData';
import { isNative } from '@/lib/platform';
import { systemMessage, t } from '@/lib/i18n';
import { useEffect, useState } from 'react';
import { Sidebar } from './Sidebar';
import { MainPane } from './MainPane';
import { TaskDetail } from './TaskDetail';
import { SettingsDialog } from './SettingsDialog';
import { ToastHost } from './ToastHost';
import { MobileApp } from '@/mobile/MobileApp';
import { useMobileLayout } from '@/hooks/useMobileLayout';
import { AppIcon } from '@/components/AppIcon';
import { cn } from '@/lib/cn';
import { useReminderTicker } from '@/hooks/useReminderTicker';
import { useSyncEvents } from '@/hooks/useSyncEvents';
import { isTyping, matchAction, parseKeys } from '@/lib/keys';
import { useCapturedTasks } from '@/hooks/useCapturedTasks';
import { useUpdateChecks } from '@/hooks/useUpdateChecks';
import { useLanguage } from '@/hooks/useLanguage';
import { clearSelection, deleteTasks, getState, init, openDetail, setView, themeMode, useAppState } from '@/data/store';

/** 订阅任务数据与全局事件，按布局和加载状态组织主界面及详情、设置入口。 */
export function App() {
  useLanguage();
  const state = useAppState();
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [focusUpdates, setFocusUpdates] = useState(false);
  const mobile = useMobileLayout();

  useEffect(/* 首次挂载时启动数据载入。 */ () => {
    void init();
  }, []);

  useReminderTicker(state.status === 'ready');
  useSyncEvents(state.status === 'ready');
  useCapturedTasks(state.status === 'ready');
  useBrowserData(state.status === 'ready');
  useUpdateChecks(isNative() && state.status === 'ready', state.settings['updates.config']);

  useEffect(/* 桌面布局监听更新入口事件，并在布局变化时解除监听。 */ () => {
    if (mobile) return;
    /** 打开设置并将初始焦点指向更新区域。 */
    const openUpdates = () => { setFocusUpdates(true); setSettingsOpen(true); };
    window.addEventListener('pt:open-updates', openUpdates);
    return /* 取消当前桌面布局注册的更新入口监听。 */ () => window.removeEventListener('pt:open-updates', openUpdates);
  }, [mobile]);

  // 主题：设置 > 系统偏好
  useEffect(/* 应用主题设置，并跟随系统配色变化更新根节点主题。 */ () => {
    const root = document.documentElement;
    const mode = themeMode();
    const media = window.matchMedia('(prefers-color-scheme: dark)');
    /** 使用固定主题或当前系统配色更新页面主题属性。 */
    const apply = () => {
      if (mode !== 'system') {
        root.dataset.theme = mode;
        return;
      }
      root.dataset.theme = media.matches ? 'dark' : 'light';
    };
    apply();
    media.addEventListener('change', apply);
    return /* 主题设置变化或卸载时解除系统配色监听。 */ () => media.removeEventListener('change', apply);
  }, [state.settings.theme]);

  useEffect(/* 将强调色设置同步到页面根节点，缺省使用品牌色。 */ () => {
    document.documentElement.dataset.accent = state.settings.accent || 'people';
  }, [state.settings.accent]);

  useShortcuts(settingsOpen || mobile);

  if (state.status === 'loading') return <BootScreen />;
  if (state.status === 'error') return <BootScreen error={state.error} />;

  if (mobile) return <><MobileApp /><PwaNotice /></>;

  return (
    <div className={cn('app', state.detailId && 'has-detail')}>
      <Sidebar onOpenSettings={/* 从侧栏打开设置时清除更新区域的初始焦点标记。 */ () => { setFocusUpdates(false); setSettingsOpen(true); }} />
      <div className="workspace">
        <MainPane />
        {state.detailId && <TaskDetail />}
      </div>
      <ToastHost />
      <PwaNotice />
      {settingsOpen && <SettingsDialog focusUpdates={focusUpdates} onClose={/* 关闭主界面上的设置弹窗。 */ () => setSettingsOpen(false)} />}
    </div>
  );
}

/** 全局快捷键：新建 / 搜索 / 关闭详情 / 删除所选 */
function useShortcuts(disabled: boolean) {
  useEffect(/* 随禁用状态注册全局快捷键，并在重注册前解除监听。 */ () => {
    /** 避开输入法和文字编辑，按快捷键执行搜索、新建、删除及关闭操作。 */
    const onKey = (event: KeyboardEvent) => {
      if (disabled || event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
      const typing = isTyping(event.target);
      const withModifier = event.ctrlKey || event.altKey || event.shiftKey || event.metaKey;
      // 输入框保留文字编辑组合；只允许显式的新建/搜索快捷键。
      if (typing && !withModifier) return;

      const keys = parseKeys(getState().settings['keys']);
      const action = matchAction(event, keys);
      if (typing && action !== 'search' && action !== 'newTask') return;

      if (action === 'search') {
        event.preventDefault();
        window.dispatchEvent(new Event('pt:focus-search'));
        return;
      }
      if (action === 'newTask') {
        event.preventDefault();
        const view = getState().view;
        if (view.kind !== 'list' && view.kind !== 'myday') {
          setView({ kind: 'myday' });
        }
        // 等这一帧渲染出添加框再聚焦
        window.requestAnimationFrame(/* 等待添加框随视图切换挂载后发送聚焦事件。 */ () => window.dispatchEvent(new Event('pt:focus-quickadd')));
        return;
      }
      if (action === 'deleteTask') {
        const selected = getState().selected;
        if (selected.length) {
          event.preventDefault();
          deleteTasks(selected);
        }
        return;
      }

      // 固定的几个：不参与改键
      if (event.key === '/' && !typing) {
        event.preventDefault();
        window.dispatchEvent(new Event('pt:focus-search'));
        return;
      }
      if (event.key === 'Escape') {
        if (getState().detailId) openDetail(null);
        else clearSelection();
        return;
      }
      if (!withModifier && (event.key === 'Delete' || event.key === 'Backspace')) {
        const selected = getState().selected;
        if (selected.length) {
          event.preventDefault();
          deleteTasks(selected);
        }
      }
    };
    window.addEventListener('keydown', onKey);
    return /* 卸载或禁用状态变化时解除全局快捷键监听。 */ () => window.removeEventListener('keydown', onKey);
  }, [disabled]);
}

/** 展示启动进度或载入错误，并在失败时提供整页重载入口。 */
function BootScreen({ error }: { error?: string | null }) {
  if (error) {
    return (
      <div className="boot">
        <div className="boot__mark boot__mark--error">!</div>
        <p>{t("数据载入失败")}</p>
        <pre className="boot__error">{systemMessage(error)}</pre>
        <button type="button" className="btn btn--soft" onClick={/* 重新载入页面以重试启动和数据载入。 */ () => window.location.reload()}>{t("重新载入")}</button>
      </div>
    );
  }
  return (
    <div className="boot">
      <AppIcon className="boot__mark" size={52} motion />
      <p>{t("正在载入…")}</p>
    </div>
  );
}
