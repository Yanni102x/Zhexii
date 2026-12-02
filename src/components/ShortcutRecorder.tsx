import { t } from '@/lib/i18n';
import { useState } from 'react';
import { cn } from '@/lib/cn';
import { comboOf } from '@/lib/keys';

const MODIFIER_KEYS = new Set(['Control', 'Alt', 'Shift', 'Meta', 'OS']);

/** 系统或编辑器常用的组合，占了会把别的软件搞坏 */
const RESERVED = new Set([
  'Ctrl+A', 'Ctrl+C', 'Ctrl+V', 'Ctrl+X', 'Ctrl+Z', 'Ctrl+S', 'Ctrl+P', 'Ctrl+W', 'Ctrl+T',
  'Alt+Tab', 'Alt+F4', 'Super+D', 'Super+E', 'Super+L', 'Super+R',
]);

/** 应用内固定占用的单键：只允许单键时也不能抢 */
const FIXED = new Set(['Enter', 'Space', 'Escape', 'ArrowUp', 'ArrowDown', 'Tab']);

/**
 * 点一下进入录制，按下组合键写回。
 * - 纯修饰键不算
 * - 只给字母/数字配修饰键，或直接按功能键（F1~F12）
 * - 撞上保留组合直接提示，不写回
 */
export function ShortcutRecorder({
  value,
  onChange,
  disabled,
  allowBare = false,
  className,
}: {
  value: string;
  onChange: (next: string) => void;
  disabled?: boolean;
  /** 允许单键（如 Delete），默认要求至少一个修饰键 */
  allowBare?: boolean;
  className?: string;
}) {
  const [recording, setRecording] = useState(false);
  const [conflict, setConflict] = useState<string | null>(null);

  if (disabled) {
    return (
      <button type="button" className={cn('shortcut', className)} disabled>{t("未启用")}</button>
    );
  }

  return (
    <button
      type="button"
      className={cn('shortcut', recording && 'is-recording', className)}
      onClick={() => {
        setConflict(null);
        setRecording((v) => !v);
      }}
      onBlur={() => {
        setRecording(false);
        setConflict(null);
      }}
      onKeyDown={(event) => {
        if (!recording) return;
        event.preventDefault();
        event.stopPropagation();

        if (event.key === 'Escape') {
          setRecording(false);
          setConflict(null);
          return;
        }
        if (MODIFIER_KEYS.has(event.key)) return;

        const combo = comboOf(event);
        const hasModifier = event.ctrlKey || event.altKey || event.shiftKey || event.metaKey;
        const isFunctionKey = event.key.startsWith('F') && event.key.length > 1;
        const isSingle = event.key.length === 1;

        if (!hasModifier && !allowBare && !isFunctionKey) {
          setConflict(t("至少要带 Ctrl / Alt / Shift 之一"));
          return;
        }
        if (!isSingle && !isFunctionKey && !allowBare) {
          setConflict(t("只支持字母、数字或 F1~F12"));
          return;
        }
        if (!isSingle && !isFunctionKey && allowBare && combo.length === 1) {
          setConflict(t("这个键单独用会和输入冲突"));
          return;
        }
        if (RESERVED.has(combo)) {
          setConflict(t("{0} 会和系统快捷键打架，换一个", [combo]));
          return;
        }
        if (allowBare && FIXED.has(combo)) {
          setConflict(t("{0} 已经被应用内的固定快捷键占用", [combo]));
          return;
        }

        setConflict(null);
        setRecording(false);
        onChange(combo);
      }}
    >
      {recording ? (conflict ?? t("按下组合键…")) : value || t("未设置")}
    </button>
  );
}
