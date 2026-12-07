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

/** 渲染带统一样式、可选图标和块级布局的按钮，并透传原生按钮属性。 */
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

/** 渲染带无障碍名称的图标按钮，应用激活色调并支持星标填充。 */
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

/** 用按钮展示受控勾选状态，可按需阻止点击和指针事件冒泡。 */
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
      onClick={/* 按配置阻止冒泡，再通知调用方切换勾选状态 */ (e) => {
        if (stopPropagation) e.stopPropagation();
        onChange();
      }}
      onPointerDown={/* 配置启用时阻止指针按下事件向父层传播 */ (e) => {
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

/** 将浮层挂载到页面根部，按锚点定位，并响应返回、外部点击和 Esc 关闭。 */
export function Popover({ anchor, onClose, children, align = 'start', width, className }: PopoverProps) {
  const ref = useRef<HTMLDivElement>(null);
  useBackDismiss(true, onClose);
  const [style, setStyle] = useState<{ top: number; left: number; maxHeight: number } | null>(null);

  useLayoutEffect(/* 测量锚点和浮层尺寸，选择上下位置并按视口边界调整坐标 */ () => {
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

  useEffect(/* 延迟注册外部点击和 Esc 监听，依赖变化或卸载时清理 */ () => {
    /** 仅在浮层及锚点之外按下鼠标时请求关闭。 */
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (ref.current?.contains(target)) return;
      if (anchor?.contains(target)) return;
      onClose();
    };
    /** 捕获 Esc 后阻止继续传播，并请求关闭浮层。 */
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        onClose();
      }
    };
    // 延后一帧，避免触发浮层的同一次点击立刻把它关掉
    const timer = window.setTimeout(/* 当前触发事件结束后注册浮层关闭监听 */ () => {
      document.addEventListener('mousedown', onDown);
      document.addEventListener('keydown', onKey, true);
    }, 0);
    return /* 清除延迟任务并移除浮层事件监听 */ () => {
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

/** 优先显示菜单勾选标记，其次显示配置图标，否则不显示图形。 */
function menuGlyph(item: MenuItem) {
  if (item.checked) return <Icon name="check" size={16} />;
  if (item.icon) return <Icon name={item.icon} size={16} />;
  return null;
}

/** 渲染单个菜单项，点击时先通知菜单收起，再执行选项动作。 */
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
      onClick={/* 先结束菜单交互，再调用当前菜单项动作 */ () => {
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

/** 按给定顺序渲染菜单项，并共享选中后的收起回调。 */
export function MenuList({ items, onDone }: { items: MenuItem[]; onDone: () => void }) {
  return (
    <div className="menu" role="menu">
      {items.map(/* 为每个菜单配置生成菜单行 */ (item) => (
        <MenuItemRow key={item.key} item={item} onDone={onDone} />
      ))}
    </div>
  );
}

/** 管理图标按钮菜单的展开状态，以按钮为锚点展示菜单浮层。 */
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
        onClick={/* 阻止触发父级点击并切换菜单展开状态 */ (e) => {
          e.stopPropagation();
          setOpen(/* 根据当前状态展开或收起菜单 */ (v) => !v);
        }}
      />
      {open && (
        <Popover anchor={btn.current} align={align} onClose={/* 浮层请求关闭时收起菜单 */ () => setOpen(false)} className={className}>
          <MenuList items={items} onDone={/* 菜单项开始执行动作前收起菜单 */ () => setOpen(false)} />
        </Popover>
      )}
    </>
  );
}

/** 用按钮展示受控开关状态，禁用时由原生按钮阻止交互。 */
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

/** 挂载模态对话框，管理初始焦点、Tab 循环和关闭入口，清理时恢复原焦点。 */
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

  useEffect(/* 打开时接管焦点和键盘监听，关闭或卸载时清理并尝试恢复原焦点 */ () => {
    if (!open) return;
    const previousFocus = document.activeElement as HTMLElement | null;
    /** 仅为最上层对话框处理 Esc 关闭及可见控件间的 Tab 首尾循环。 */
    const onKey = (e: KeyboardEvent) => {
      const dialogs = document.querySelectorAll('[role="dialog"]');
      if (dialogs[dialogs.length - 1] !== panel.current) return;
      if (e.key === 'Escape' && dismissable) {
        e.stopPropagation();
        close.current();
      }
      if (e.key === 'Tab' && panel.current) {
        const nodes = [...panel.current.querySelectorAll<HTMLElement>('button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex="0"]')].filter(/* 焦点循环仅纳入有可见布局区域的控件 */ (node) => node.getClientRects().length > 0);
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
    return /* 移除对话框键盘监听，并在原焦点仍连接文档时恢复焦点 */ () => {
      document.removeEventListener('keydown', onKey, true);
      if (previousFocus?.isConnected) previousFocus.focus();
    };
  }, [open, dismissable, autoFocusInput]);

  if (!open) return null;

  return createPortal(
    // biome-ignore lint/a11y/noStaticElementInteractions: 遮罩属于鼠标辅助交互
    // biome-ignore lint/a11y/useKeyWithClickEvents: 遮罩点击关闭，键盘由 Esc 处理
    <div className="overlay" onMouseDown={/* 仅直接按下遮罩且允许关闭时调用关闭回调 */ (e) => e.target === e.currentTarget && dismissable && onClose()}>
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

/** 组合字段标题、输入内容和可选说明文字。 */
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

/** 展示带图标和标题的空状态，可附加说明文字。 */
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
