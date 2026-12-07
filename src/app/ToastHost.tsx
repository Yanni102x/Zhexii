import { t } from '@/lib/i18n';
import { Button } from '@/components/ui';
import { Icon } from '@/components/Icon';
import { cn } from '@/lib/cn';
import { dismissToast, useAppSelector } from '@/data/store';

/** 渲染当前提示及可选操作，并提供执行后关闭和手动关闭入口。 */
export function ToastHost() {
  const toast = useAppSelector(/* 仅订阅当前提示，随提示内容更新界面。 */ state => state.toast);
  useAppSelector(/* 语言变化时刷新关闭按钮的翻译。 */ state => state.settings.language);
  if (!toast) return null;

  return (
    <div className={cn('toast', toast.tone === 'danger' && 'is-danger')} role="status">
      <span className="toast__text">{toast.text}</span>
      {toast.action && (
        <Button
          variant="ghost"
          size="sm"
          className="toast__action"
          onClick={/* 执行提示携带的操作，然后收起当前提示。 */ () => {
            toast.action?.run();
            dismissToast();
          }}
        >
          {toast.action.label}
        </Button>
      )}
      <button type="button" className="toast__close" aria-label={t("关闭")} onClick={/* 手动关闭当前提示。 */ () => dismissToast()}>
        <Icon name="close" size={13} />
      </button>
    </div>
  );
}
