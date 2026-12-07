import { t } from '@/lib/i18n';
export type KeyAction = 'search' | 'newTask' | 'deleteTask';

export const DEFAULT_KEYS: Record<KeyAction, string> = {
  search: 'Ctrl+F',
  newTask: 'Ctrl+N',
  deleteTask: 'Delete',
};

export const KEY_LABELS: Array<{ action: KeyAction; label: string; hint: string }> = [
  { action: 'search', /** 读取搜索快捷键的当前语言名称。 */ get label() { return t("搜索"); }, /** 读取搜索快捷键的当前语言说明。 */ get hint() { return t("把光标放进侧栏搜索框（「/」也一直可用）"); } },
  { action: 'newTask', /** 读取新建任务快捷键的当前语言名称。 */ get label() { return t("新建任务"); }, /** 读取新建任务快捷键的当前语言说明。 */ get hint() { return t("跳到添加框；当前不在清单里会先切到「我的一天」"); } },
  { action: 'deleteTask', /** 读取删除任务快捷键的当前语言名称。 */ get label() { return t("删除所选"); }, /** 读取删除任务快捷键的当前语言说明。 */ get hint() { return t("删除多选的任务，删完可以撤销"); } },
];

export const FIXED_KEYS: Array<[string, string]> = [
  ['↑ / ↓', '在任务之间移动焦点'],
  ['空格', '完成 / 取消完成当前焦点任务'],
  ['Enter', '打开当前焦点任务的详情'],
  ['Esc', '关闭详情 / 取消选择'],
  ['Ctrl / ⌘ + 单击', '多选任务'],
  ['Shift + 单击', '范围选择'],
];

const MODIFIER_ORDER = ['Ctrl', 'Alt', 'Shift', 'Super'] as const;

/** 只要这几个字段，DOM 事件和 React 合成事件都能传 */
export interface ComboSource {
  key: string;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  metaKey: boolean;
}

/** 把键盘事件归一化成 "Ctrl+Shift+K" / "Delete" / "ArrowDown" */
export function comboOf(event: ComboSource): string {
  const parts: string[] = [];
  if (event.ctrlKey) parts.push('Ctrl');
  if (event.altKey) parts.push('Alt');
  if (event.shiftKey) parts.push('Shift');
  if (event.metaKey) parts.push('Super');
  const key = event.key.length === 1 ? event.key.toUpperCase() : event.key;
  return [...parts, key].join('+');
}

/** 按固定顺序保留已识别的修饰键并规范单字符主键；主键本身不做有效性校验。 */
export function normalizeCombo(raw: string): string {
  const parts = raw
    .split('+')
    .map(/* 移除用户输入的组合键片段首尾空白。 */ (p) => p.trim())
    .filter(Boolean);
  if (!parts.length) return '';
  const key = parts.pop() ?? '';
  const mods = MODIFIER_ORDER.filter(/* 按固定修饰键顺序筛选输入中已出现的修饰键。 */ (m) =>
    parts.some(/* 以不区分大小写的方式匹配修饰键，并将 Meta 视为 Super。 */ (p) => p.toLowerCase() === m.toLowerCase() || (m === 'Super' && p.toLowerCase() === 'meta')),
  );
  const normalizedKey = key.length === 1 ? key.toUpperCase() : key;
  return [...mods, normalizedKey].join('+');
}

/** 从 JSON 中读取各操作的非空快捷键并归一化，未提供或解析失败时保留默认值。 */
export function parseKeys(raw: string | undefined): Record<KeyAction, string> {
  if (!raw) return { ...DEFAULT_KEYS };
  try {
    const parsed = JSON.parse(raw) as Partial<Record<KeyAction, string>>;
    const out = { ...DEFAULT_KEYS };
    for (const action of Object.keys(DEFAULT_KEYS) as KeyAction[]) {
      const value = parsed[action];
      if (typeof value === 'string' && value.trim()) out[action] = normalizeCombo(value);
    }
    return out;
  } catch {
    return { ...DEFAULT_KEYS };
  }
}

/** 将事件转换为组合键，返回首个不区分大小写匹配的操作，无匹配时返回空。 */
export function matchAction(event: ComboSource, keys: Record<KeyAction, string>): KeyAction | null {
  const combo = comboOf(event);
  for (const action of Object.keys(keys) as KeyAction[]) {
    if (combo.toLowerCase() === keys[action].toLowerCase()) return action;
  }
  return null;
}

/** 判断目标是否为输入框、文本域或可编辑元素，供调用方决定快捷键放行规则。 */
export function isTyping(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null;
  if (!el) return false;
  return el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.isContentEditable;
}
