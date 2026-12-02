import { t } from '@/lib/i18n';
import { Button } from '@/components/ui';
import { Icon } from '@/components/Icon';
import { cn } from '@/lib/cn';
import { dismissToast, useAppState } from '@/data/store';

export function ToastHost() {
  const state = useAppState();
  const toast = state.toast;
  if (!toast) return null;

  return (
    <div className={cn('toast', toast.tone === 'danger' && 'is-danger')} role="status">
      <span className="toast__text">{toast.text}</span>
      {toast.action && (
        <Button
          variant="ghost"
          size="sm"
          className="toast__action"
          onClick={() => {
            toast.action?.run();
            dismissToast();
          }}
        >
          {toast.action.label}
        </Button>
      )}
      <button type="button" className="toast__close" aria-label={t("关闭")} onClick={() => dismissToast()}>
        <Icon name="close" size={13} />
      </button>
    </div>
  );
}
