import { EN } from './en';
import { SYSTEM_MESSAGES } from './systemMessages';

export type Language = 'zh-CN' | 'en-US';
export const DEFAULT_LANGUAGE: Language = 'zh-CN';
export const LANGUAGE_SETTING = 'language';
let language: Language = DEFAULT_LANGUAGE;
const listeners = new Set<() => void>();

export function normalizeLanguage(value: unknown): Language {
  return value === 'en-US' ? 'en-US' : DEFAULT_LANGUAGE;
}

export function getLanguage(): Language { return language; }

export function setLanguage(value: unknown): void {
  const next = normalizeLanguage(value);
  if (next === language) return;
  language = next;
  for (const listener of listeners) listener();
}

export function subscribeLanguage(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** 只翻译显式标记的界面文案。插值作为原样文本处理，绝不再翻译任务内容。 */
export function t(message: string, values: readonly unknown[] = []): string {
  const template = language === 'en-US' && Object.hasOwn(EN, message) ? EN[message] : message;
  return template.replace(/\{(\d+)\}/g, (token, index: string) => {
    const value = values[Number(index)];
    if (Number(index) >= values.length) return token;
    return value == null || typeof value === 'boolean' ? '' : String(value);
  });
}

const messagePatterns = Object.entries({ ...EN, ...SYSTEM_MESSAGES }).filter(([key]) => /\{\d+\}/.test(key))
  .map(([key, english]) => {
    const indices: number[] = [];
    const pattern = key.split(/(\{\d+\})/g).map((part) => {
      if (/^\{\d+\}$/.test(part)) { indices.push(Number(part.slice(1, -1))); return '([\\s\\S]*?)'; }
      return part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    }).join('');
    return { match: new RegExp(`^${pattern}$`), english, indices, specificity: key.replace(/\{\d+\}/g, '').length };
  }).sort((a, b) => b.specificity - a.specificity);

/** 仅用于后端状态与错误，不用于任务、备注或用户自定义名称。 */
export function systemMessage(value: unknown): string {
  const message = value instanceof Error ? value.message : String(value ?? '');
  if (language !== 'en-US') return message;
  if (Object.hasOwn(SYSTEM_MESSAGES, message)) return SYSTEM_MESSAGES[message];
  if (Object.hasOwn(EN, message)) return EN[message];
  for (const pattern of messagePatterns) {
    const match = pattern.match.exec(message);
    if (!match) continue;
    const values: Record<number, string> = {};
    pattern.indices.forEach((index, position) => { values[index] = match[position + 1]; });
    return pattern.english.replace(/\{(\d+)\}/g, (_, index: string) => values[Number(index)] ?? '');
  }
  // 同步历史用独立字段拼接，不处理插值中的用户内容。
  if (message.startsWith('ok | ')) return message.split(' | ').map(systemMessage).join(' | ');
  return message;
}

/** 默认清单的初始名称属于界面；用户命名的清单始终原样显示。 */
export function displayListName(list: { name: string; isDefault: boolean } | null | undefined): string {
  if (!list) return t('清单');
  return list.isDefault && list.name === '任务' ? t('任务') : list.name;
}
