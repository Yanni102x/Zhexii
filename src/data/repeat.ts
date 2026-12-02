import { getLanguage, t } from '@/lib/i18n';
import { addDays, addMonths, addYears, weekdayLabel, weekdayOf, diffDays, parseISODate, startOfWeek, toISODate } from '@/lib/date';
import type { RepeatKind, RepeatRule } from './types';

const KINDS: RepeatKind[] = ['daily', 'weekdays', 'weekly', 'monthly', 'yearly', 'custom'];
const intervalOf = (value: number | undefined) =>
  typeof value === 'number' && Number.isFinite(value) ? Math.max(1, Math.min(99, Math.floor(value))) : 1;

export function parseRepeat(raw: string | null): RepeatRule | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<RepeatRule>;
    if (!parsed || !KINDS.includes(parsed.kind as RepeatKind)) return null;
    return {
      kind: parsed.kind as RepeatKind,
      interval: intervalOf(Number(parsed.interval)),
      weekdays: Array.isArray(parsed.weekdays)
        ? [...new Set(parsed.weekdays.map(Number).filter((day) => Number.isInteger(day) && day >= 0 && day <= 6))]
        : undefined,
      endDate: typeof parsed.endDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(parsed.endDate)
        ? parsed.endDate : null,
    };
  } catch {
    return null;
  }
}

export function serializeRepeat(rule: RepeatRule | null): string | null {
  return rule ? JSON.stringify(rule) : null;
}

/** 从 from（YYYY-MM-DD）算下一次发生日；返回 null 表示已到结束日期 */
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
        .filter((day) => Number.isInteger(day) && day >= 0 && day <= 6)
        .map((day) => (day + 6) % 7)
        .sort((a, b) => a - b);
      if (!days.length) {
        next = addDays(from, 7 * step);
      } else {
        const currentDay = (weekdayOf(from) + 6) % 7;
        const laterDay = days.find((day) => day > currentDay);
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
      const names = WEEKDAY_ORDER.filter((d) => days.includes(d))
        .map((d) => weekdayLabel(d, true))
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

