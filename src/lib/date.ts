/** 本地日期/时间工具。约定：
 *  - `YYYY-MM-DD`：墙上日期（due_date）
 *  - `YYYY-MM-DDTHH:mm`：墙上时刻（reminder_at，本地时区）
 *  - ISO + Z：UTC 瞬时（created_at / completed_at 等）
 */

import { getLanguage, t } from './i18n';

export const WEEKDAY_CN = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'] as const;
export const WEEKDAY_SHORT = ['日', '一', '二', '三', '四', '五', '六'] as const;

export function weekdayLabel(day: number, short = false): string {
  return getLanguage() === 'en-US' ? ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][day]
    : (short ? WEEKDAY_SHORT : WEEKDAY_CN)[day];
}

export function formatMonth(year: number, month: number): string {
  return new Date(year, month, 1).toLocaleDateString(getLanguage(), { month: 'long', year: 'numeric' });
}

export function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}

export function toISODate(d: Date): string {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

export function todayISO(): string {
  return toISODate(new Date());
}

export function parseISODate(s: string): Date {
  const [y, m, d] = s.slice(0, 10).split('-').map(Number);
  return new Date(y, (m ?? 1) - 1, d ?? 1);
}

export function addDays(iso: string, n: number): string {
  const d = parseISODate(iso);
  d.setDate(d.getDate() + n);
  return toISODate(d);
}

export function addMonths(iso: string, n: number): string {
  const d = parseISODate(iso);
  const day = d.getDate();
  d.setDate(1);
  d.setMonth(d.getMonth() + n);
  const lastDay = new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate();
  d.setDate(Math.min(day, lastDay));
  return toISODate(d);
}

export function addYears(iso: string, n: number): string {
  const d = parseISODate(iso);
  const month = d.getMonth();
  d.setFullYear(d.getFullYear() + n);
  if (d.getMonth() !== month) d.setDate(0); // 2/29 → 2/28
  return toISODate(d);
}

/** 相差天数（b - a），忽略时分秒 */
export function diffDays(a: string, b: string): number {
  const ms = parseISODate(b).getTime() - parseISODate(a).getTime();
  return Math.round(ms / 86_400_000);
}

/** 周一为一周之始 */
export function startOfWeek(d: Date): Date {
  const x = new Date(d.getFullYear(), d.getMonth(), d.getDate());
  const shift = (x.getDay() + 6) % 7;
  x.setDate(x.getDate() - shift);
  return x;
}

export function weekdayOf(iso: string): number {
  return parseISODate(iso).getDay();
}

/** 紧凑截止日期标签：今天 / 明天 / 昨天 / 周五 / 3月5日 / 2026年3月5日 */
export function formatDueLabel(due: string, base = todayISO()): string {
  const delta = diffDays(base, due);
  if (delta === 0) return t('今天');
  if (delta === 1) return t('明天');
  if (delta === -1) return t('昨天');
  const d = parseISODate(due);
  const b = parseISODate(base);
  if (delta > 1 && delta < 7 && sameWeek(d, b)) return weekdayLabel(d.getDay());
  if (delta < -1 && delta > -7 && sameWeek(d, b)) return weekdayLabel(d.getDay());
  if (getLanguage() === 'en-US') return d.toLocaleDateString('en-US', {
    month: 'short', day: 'numeric', ...(d.getFullYear() !== b.getFullYear() ? { year: 'numeric' as const } : {}),
  });
  if (d.getFullYear() === b.getFullYear()) return `${d.getMonth() + 1}月${d.getDate()}日`;
  return `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日`;
}

function sameWeek(a: Date, b: Date): boolean {
  return startOfWeek(a).getTime() === startOfWeek(b).getTime();
}

/** 完整日期：2026年3月5日 周四 */
export function formatFullDate(due: string): string {
  const d = parseISODate(due);
  if (getLanguage() === 'en-US') return d.toLocaleDateString('en-US', { weekday: 'short', year: 'numeric', month: 'long', day: 'numeric' });
  return `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日 ${WEEKDAY_CN[d.getDay()]}`;
}

export function nowStamp(): string {
  return new Date().toISOString();
}

/** 墙上时刻：YYYY-MM-DDTHH:mm */
export function nowLocalStamp(): string {
  const d = new Date();
  return `${toISODate(d)}T${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

export function splitLocalStamp(s: string): { date: string; time: string } {
  const [date, time = '09:00'] = s.split('T');
  return { date, time: time.slice(0, 5) };
}

/** 把墙上时刻转成 "今天 09:00" / "3月5日 09:00" */
export function formatReminder(s: string, base = todayISO()): string {
  const { date, time } = splitLocalStamp(s);
  const clock = getLanguage() === 'en-US'
    ? new Date(`${date}T${time}`).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' }) : time;
  return `${formatDueLabel(date, base)} ${clock}`;
}

export function formatStamp(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const now = new Date();
  const sameYear = d.getFullYear() === now.getFullYear();
  if (getLanguage() === 'en-US') return d.toLocaleDateString('en-US', {
    month: 'short', day: 'numeric', ...(!sameYear ? { year: 'numeric' as const } : {}),
  });
  const day = `${d.getMonth() + 1}月${d.getDate()}日`;
  return sameYear ? day : `${d.getFullYear()}年${day}`;
}

/** 月份网格：6 行 × 7 列，周一起始 */
export function monthGrid(year: number, month: number): string[] {
  const first = new Date(year, month, 1);
  const start = startOfWeek(first);
  const cells: string[] = [];
  for (let i = 0; i < 42; i++) {
    const d = new Date(start);
    d.setDate(start.getDate() + i);
    cells.push(toISODate(d));
  }
  return cells;
}

export function isWeekend(iso: string): boolean {
  const w = weekdayOf(iso);
  return w === 0 || w === 6;
}
