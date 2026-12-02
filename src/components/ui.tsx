import { t } from '@/lib/i18n';
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ComponentProps,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import { Icon, type IconName } from './Icon';
import { cn } from '@/lib/cn';
import { useBackDismiss } from '@/hooks/useBackDismiss';

// =============================================================================
//  按钮
// =============================================================================

type Variant = 'primary' | 'ghost' | 'soft' | 'danger' | 'plain';
type Size = 'sm' | 'md';

export interface ButtonProps extends ComponentProps<'button'> {
  variant?: Variant;
  size?: Size;
  icon?: IconName;
  block?: boolean;
}

export function Button({
  className,
  variant = 'plain',
  size = 'md',
  icon,
  block,
  children,
  ...rest
}: ButtonProps) {
  return (
    <button
      type="button"
      {...rest}
      className={cn('btn', `btn--${variant}`, `btn--${size}`, block && 'btn--block', className)}
    >
      {icon && <Icon name={icon} size={size === 'sm' ? 16 : 18} />}
      {children}
    </button>
  );
}

export interface IconButtonProps extends ComponentProps<'button'> {
  icon: IconName;
  label: string;
  size?: number;
  tone?: 'default' | 'accent' | 'danger';
  active?: boolean;
}

export function IconButton({
  icon,
  label,
  size = 18,
  tone = 'default',
  active,
  className,
  ...rest
}: IconButtonProps) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      {...rest}
      className={cn('icon-btn', active && 'is-active', tone !== 'default' && `icon-btn--${tone}`, className)}
    >
      <Icon name={icon} size={size} solid={icon === 'star' && active} />
    </button>
  );
}

// =============================================================================
//  勾选框
// =============================================================================

export function Checkbox({
  checked,
  onChange,
  label,
  size = 20,
  stopPropagation,
}: {
  checked: boolean;
  onChange: () => void;
  label: string;
  size?: number;
  stopPropagation?: boolean;
}) {
  return (
    // biome-ignore lint/a11y/useSemanticElements: 勾选框需要自定义外观与点击区域，保留 button + role
    <button
      type="button"
      role="checkbox"
      aria-checked={checked}
      aria-label={label}
      title={label}
      className={cn('checkbox', checked && 'is-checked')}
      style={{ width: size, height: size }}
      onClick={(e) => {
        if (stopPropagation) e.stopPropagation();
        onChange();
      }}
      onPointerDown={(e) => {
        if (stopPropagation) e.stopPropagation();
      }}
    >
      <svg viewBox="0 0 20 20" aria-hidden="true">
        <circle cx="10" cy="10" r="8.6" className="checkbox__ring" />
        <path d="M5.9 10.3 8.6 13 14.2 7.2" className="checkbox__tick" />
      </svg>
    </button>
  );
}

// =============================================================================
//  浮层
// =============================================================================

export interface PopoverProps {
  anchor: HTMLElement | null;
  onClose: () => void;
  children: ReactNode;
  align?: 'start' | 'end' | 'center';
  width?: number;
  className?: string;
}

export function Popover({ anchor, onClose, children, align = 'start', width, className }: PopoverProps) {
  const ref = useRef<HTMLDivElement>(null);
  useBackDismiss(true, onClose);
  const [style, setStyle] = useState<{ top: number; left: number; maxHeight: number } | null>(null);

  useLayoutEffect(() => {
    if (!anchor || !ref.current) return;
    const a = anchor.getBoundingClientRect();
    const rect = ref.current.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const gap = 6;

    let top = a.bottom + gap;
    if (top + rect.height > vh - 10 && a.top - gap - rect.height > 10) top = a.top - gap - rect.height;
    top = Math.max(10, Math.min(top, vh - rect.height - 10));

    let left: number;
    if (align === 'end') left = a.right - rect.width;
    else if (align === 'center') left = a.left + a.width / 2 - rect.width / 2;
    else left = a.left;
    left = Math.max(10, Math.min(left, vw - rect.width - 10));

    setStyle({ top, left, maxHeight: Math.max(180, vh - top - 12) });
  }, [anchor, align]);

  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (ref.current?.contains(target)) return;
      if (anchor?.contains(target)) return;
      onClose();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        onClose();
      }
    };
    // 延后一帧，避免触发浮层的同一次点击立刻把它关掉
    const timer = window.setTimeout(() => {
      document.addEventListener('mousedown', onDown);
      document.addEventListener('keydown', onKey, true);
    }, 0);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey, true);
    };
  }, [anchor, onClose]);

  return createPortal(
    <div
      ref={ref}
      className={cn('popover', className)}
      style={{
        top: style?.top ?? -9999,
        left: style?.left ?? -9999,
        width,
        maxHeight: style?.maxHeight,
        visibility: style ? 'visible' : 'hidden',
      }}
      role="dialog"
    >
      {children}
    </div>,
    document.body,
  );
}

export interface MenuItem {
  key: string;
  label: string;
  icon?: IconName;
  hint?: string;
  danger?: boolean;
  disabled?: boolean;
  checked?: boolean;
  onSelect: () => void;
}

function menuGlyph(item: MenuItem) {
  if (item.checked) return <Icon name="check" size={16} />;
  if (item.icon) return <Icon name={item.icon} size={16} />;
  return null;
}

function MenuItemRow({
  item,
  onDone,
}: {
  item: MenuItem;
  onDone: () => void;
}) {
  return (
    <button
      type="button"
      role="menuitem"
      className={cn('menu__item', item.danger && 'is-danger')}
      disabled={item.disabled}
      onClick={() => {
        onDone();
        item.onSelect();
      }}
    >
      <span className="menu__icon">{menuGlyph(item)}</span>
      <span className="menu__label">{item.label}</span>
      {item.hint && <span className="menu__hint">{item.hint}</span>}
    </button>
  );
}

export function MenuList({ items, onDone }: { items: MenuItem[]; onDone: () => void }) {
  return (
    <div className="menu" role="menu">
      {items.map((item) => (
        <MenuItemRow key={item.key} item={item} onDone={onDone} />
      ))}
    </div>
  );
}

export function MenuButton({
  items,
  label,
  icon = 'more',
  size = 18,
  align = 'end',
  className,
  buttonClassName,
}: {
  items: MenuItem[];
  label: string;
  icon?: IconName;
  size?: number;
  align?: 'start' | 'end';
  className?: string;
  buttonClassName?: string;
}) {
  const btn = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  return (
    <>
      <IconButton
        ref={btn}
        icon={icon}
        size={size}
        label={label}
        active={open}
        className={buttonClassName}
        onClick={(e) => {
          e.stopPropagation();
          setOpen((v) => !v);
        }}
      />
      {open && (
        <Popover anchor={btn.current} align={align} onClose={() => setOpen(false)} className={className}>
          <MenuList items={items} onDone={() => setOpen(false)} />
        </Popover>
      )}
    </>
  );
}

export function Switch({
  checked,
  onChange,
  label,
  disabled = false,
}: {
  checked: boolean;
  onChange: () => void;
  label: string;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      className={cn('switch', checked && 'is-on')}
      onClick={onChange}
    >
      <span className="switch__knob" />
    </button>
  );
}

// =============================================================================
//  对话框
// =============================================================================

export function Dialog({
  open,
  title,
  children,
  footer,
  onClose,
  width = 440,
  dismissable = true,
  backDismissable = dismissable,
  className,
  autoFocusInput = true,
}: {
  open: boolean;
  title: string;
  children: ReactNode;
  footer?: ReactNode;
  onClose: () => void;
  width?: number;
  dismissable?: boolean;
  backDismissable?: boolean;
  className?: string;
  autoFocusInput?: boolean;
}) {
  const panel = useRef<HTMLDivElement>(null);
  const close = useRef(onClose);
  close.current = onClose;
  useBackDismiss(open && backDismissable, onClose);

  useEffect(() => {
    if (!open) return;
    const previousFocus = document.activeElement as HTMLElement | null;
    const onKey = (e: KeyboardEvent) => {
      const dialogs = document.querySelectorAll('[role="dialog"]');
      if (dialogs[dialogs.length - 1] !== panel.current) return;
      if (e.key === 'Escape' && dismissable) {
        e.stopPropagation();
        close.current();
      }
      if (e.key === 'Tab' && panel.current) {
        const nodes = [...panel.current.querySelectorAll<HTMLElement>('button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex="0"]')].filter((node) => node.getClientRects().length > 0);
        const first = nodes[0];
        const last = nodes.at(-1);
        if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last?.focus(); }
        else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first?.focus(); }
      }
    };
    document.addEventListener('keydown', onKey, true);
    const first = (autoFocusInput ? panel.current?.querySelector<HTMLElement>('input, textarea') : null)
      ?? panel.current?.querySelector<HTMLElement>('button');
    first?.focus();
    return () => {
      document.removeEventListener('keydown', onKey, true);
      if (previousFocus?.isConnected) previousFocus.focus();
    };
  }, [open, dismissable, autoFocusInput]);

  if (!open) return null;

  return createPortal(
    // biome-ignore lint/a11y/noStaticElementInteractions: 遮罩属于鼠标辅助交互
    // biome-ignore lint/a11y/useKeyWithClickEvents: 遮罩点击关闭，键盘由 Esc 处理
    <div className="overlay" onMouseDown={(e) => e.target === e.currentTarget && dismissable && onClose()}>
      <div ref={panel} className={cn('dialog', className)} style={{ width }} role="dialog" aria-modal="true" aria-label={title}>
        <div className="dialog__head">
          <h2 className="dialog__title">{title}</h2>
          {dismissable && <IconButton icon="close" size={16} label={t("关闭")} onClick={onClose} />}
        </div>
        <div className="dialog__body">{children}</div>
        {footer && <div className="dialog__foot">{footer}</div>}
      </div>
    </div>,
    document.body,
  );
}

// =============================================================================
//  其它小组件
// =============================================================================

export function Field({
  label,
  children,
  hint,
}: {
  label: string;
  children: ReactNode;
  hint?: string;
}) {
  return (
    <div className="field">
      <span className="field__label">{label}</span>
      {children}
      {hint && <span className="field__hint">{hint}</span>}
    </div>
  );
}

export function EmptyHint({ icon, title, hint }: { icon: IconName; title: string; hint?: string }) {
  return (
    <div className="empty">
      <div className="empty__icon">
        <Icon name={icon} size={26} weight={1.4} />
      </div>
      <p className="empty__title">{title}</p>
      {hint && <p className="empty__hint">{hint}</p>}
    </div>
  );
}
