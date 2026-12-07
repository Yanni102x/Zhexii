import { getLanguage, t } from '@/lib/i18n';
import { addDays, addMonths, addYears, weekdayLabel, weekdayOf, diffDays, parseISODate, startOfWeek, toISODate } from '@/lib/date';
import type { RepeatKind, RepeatRule } from './types';

const KINDS: RepeatKind[] = ['daily', 'weekdays', 'weekly', 'monthly', 'yearly', 'custom'];
const intervalOf = /** 将重复间隔规范到 1 至 99 的整数范围，非法值回退为 1。 */
(value: number | undefined) =>
  typeof value === 'number' && Number.isFinite(value) ? Math.max(1, Math.min(99, Math.floor(value))) : 1;

/** 解析并宽容规范化已存重复规则；格式错误时返回 null。 */
export function parseRepeat(raw: string | null): RepeatRule | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<RepeatRule>;
    if (!parsed || !KINDS.includes(parsed.kind as RepeatKind)) return null;
    return {
      kind: parsed.kind as RepeatKind,
      interval: intervalOf(Number(parsed.interval)),
      weekdays: Array.isArray(parsed.weekdays)
        ? [...new Set(parsed.weekdays.map(Number).filter(/* 按回调条件筛选出此处需要保留的记录。 */ (day) => Number.isInteger(day) && day >= 0 && day <= 6))]
        : undefined,
      endDate: typeof parsed.endDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(parsed.endDate)
        ? parsed.endDate : null,
    };
  } catch {
    return null;
  }
}

/** Persisted rules must be valid before a mutation creates another occurrence. */
/** 严格验证持久重复规则，避免完成任务时按错误规则生成后续任务。 */
export function repeatForCompletion(raw: string | null): RepeatRule | null {
  if (raw === null) return null;
  /** 为无效重复规则创建统一的契约错误。 */
  const invalid = () => new Error('已有重复规则不符合接口契约；先修改或清除 repeatRule，避免按不同规则生成后续任务');
  let rule: Record<string, unknown>;
  try {
    const value: unknown = JSON.parse(raw);
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalid();
    rule = value as Record<string, unknown>;
  } catch { throw invalid(); }
  if (Object.keys(rule).some(/* 检查是否存在满足此处约束的项。 */ key => !['kind', 'interval', 'weekdays', 'endDate'].includes(key))
    || !KINDS.includes(rule.kind as RepeatKind)
    || typeof rule.interval !== 'number' || !Number.isInteger(rule.interval) || rule.interval < 1 || rule.interval > 99) {
    throw invalid();
  }
  if (rule.weekdays !== undefined && (!Array.isArray(rule.weekdays) || rule.weekdays.length > 7
    || rule.weekdays.some(/* 检查是否存在满足此处约束的项。 */ day => typeof day !== 'number' || !Number.isInteger(day) || day < 0 || day > 6)
    || new Set(rule.weekdays).size !== rule.weekdays.length)) throw invalid();
  if (rule.endDate !== undefined && rule.endDate !== null) {
    if (typeof rule.endDate !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(rule.endDate)
      || Number(rule.endDate.slice(0, 4)) < 100) throw invalid();
    const date = new Date(`${rule.endDate}T00:00:00Z`);
    if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== rule.endDate) throw invalid();
  }
  // SAFETY: Every allowed property, the required kind/interval, and all optional values were validated above.
  return rule as unknown as RepeatRule;
}

/** 将重复规则序列化为存储字符串，空规则保留为 null。 */
export function serializeRepeat(rule: RepeatRule | null): string | null {
  return rule ? JSON.stringify(rule) : null;
}

/** 从 from（YYYY-MM-DD）算下一次发生日；返回 null 表示已到结束日期 */
/** 按重复类型计算下一发生日期，并遵守周末、周间隔和结束日期规则。 */
export function nextOccurrence(rule: RepeatRule, from: string): string | null {
  const step = intervalOf(rule.interval);
  let next: string;

  switch (rule.kind) {
    case 'daily':
      next = addDays(from, step);
      break;
    case 'weekdays': {
      next = addDays(from, 1);
      // 跳过周六周日
      while (weekdayOf(next) === 0 || weekdayOf(next) === 6) next = addDays(next, 1);
      break;
    }
    case 'weekly': {
      const days = [...new Set(rule.weekdays ?? [])]
        .filter(/* 按回调条件筛选出此处需要保留的记录。 */ (day) => Number.isInteger(day) && day >= 0 && day <= 6)
        .map(/* 将每项转换为此处后续处理所需的值。 */ (day) => (day + 6) % 7)
        .sort(/* 按当前操作要求排列记录顺序。 */ (a, b) => a - b);
      if (!days.length) {
        next = addDays(from, 7 * step);
      } else {
        const currentDay = (weekdayOf(from) + 6) % 7;
        const laterDay = days.find(/* 定位满足此处标识或状态条件的记录。 */ (day) => day > currentDay);
        const weekStart = toISODate(startOfWeek(parseISODate(from)));
        next = addDays(weekStart, laterDay ?? 7 * step + days[0]);
      }
      break;
    }
    case 'monthly':
      next = addMonths(from, step);
      break;
    case 'yearly':
      next = addYears(from, step);
      break;
    case 'custom':
    default:
      next = addDays(from, step);
      break;
  }

  if (rule.endDate && diffDays(next, rule.endDate) < 0) return null;
  return next;
}

const WEEKDAY_ORDER = [1, 2, 3, 4, 5, 6, 0];

/** 按当前语言生成重复规则的可读说明。 */
export function describeRepeat(rule: RepeatRule | null): string {
  if (!rule) return '';
  const n = intervalOf(rule.interval);
  switch (rule.kind) {
    case 'daily':
      return n === 1 ? t("每天") : t("每 {0} 天", [n]);
    case 'weekdays':
      return t("每个工作日");
    case 'weekly': {
      const days = rule.weekdays?.length ? [...rule.weekdays] : null;
      if (!days) return n === 1 ? t("每周") : t("每 {0} 周", [n]);
      const names = WEEKDAY_ORDER.filter(/* 按回调条件筛选出此处需要保留的记录。 */ (d) => days.includes(d))
        .map(/* 将每项转换为此处后续处理所需的值。 */ (d) => weekdayLabel(d, true))
        .join(getLanguage() === 'en-US' ? ', ' : '、');
      return (n === 1 ? t("每周") : t("每 {0} 周", [n])) + (getLanguage() === 'en-US' ? ' · ' : '') + names;
    }
    case 'monthly':
      return n === 1 ? t("每月") : t("每 {0} 个月", [n]);
    case 'yearly':
      return n === 1 ? t("每年") : t("每 {0} 年", [n]);
    case 'custom':
    default:
      return t("每 {0} 天", [n]);
  }
}

