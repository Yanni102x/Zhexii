import { t } from '@/lib/i18n';
import { useState } from 'react';
import { Icon } from './Icon';
import { cn } from '@/lib/cn';
import { formatMonth, isWeekend, monthGrid, parseISODate, todayISO, weekdayLabel } from '@/lib/date';

const MON_FIRST = [1, 2, 3, 4, 5, 6, 0] as const;

/** 展示可翻月的日期网格，标注今天、选中日和周末，并回传所选日期。 */
export function Calendar({
  value,
  onPick,
  initialMonth,
}: {
  value: string | null;
  onPick: (iso: string) => void;
  initialMonth?: string | null;
}) {
  const base = parseISODate(initialMonth ?? value ?? todayISO());
  const [cursor, setCursor] = useState({ year: base.getFullYear(), month: base.getMonth() });
  const today = todayISO();
  const cells = monthGrid(cursor.year, cursor.month);
  const currentMonth = cursor.month;

  /** 以当前年月为基准前后翻月，交由日期对象处理跨年。 */
  function shift(n: number) {
    const d = new Date(cursor.year, cursor.month + n, 1);
    setCursor({ year: d.getFullYear(), month: d.getMonth() });
  }

  return (
    <div className="cal">
      <div className="cal__head">
        <button type="button" className="cal__nav" onClick={/* 显示上一个月 */ () => shift(-1)} aria-label={t("上个月")}>
          <Icon name="chevronLeft" size={16} />
        </button>
        <div className="cal__title">{formatMonth(cursor.year, cursor.month)}</div>
        <button type="button" className="cal__nav" onClick={/* 显示下一个月 */ () => shift(1)} aria-label={t("下个月")}>
          <Icon name="chevronRight" size={16} />
        </button>
      </div>

      <div className="cal__weekdays">
        {MON_FIRST.map(/* 按周一开始的顺序生成星期表头 */ (i) => (
          <span key={i} className={cn('cal__weekday', i === 0 || i === 6 ? 'is-weekend' : undefined)}>
            {weekdayLabel(i, true)}
          </span>
        ))}
      </div>

      <div className="cal__grid">
        {cells.map(/* 为日期网格生成按钮并标记跨月、今天和选中状态 */ (iso) => {
          const d = parseISODate(iso);
          const outside = d.getMonth() !== currentMonth;
          return (
            <button
              key={iso}
              type="button"
              className={cn(
                'cal__day',
                outside && 'is-outside',
                iso === today && 'is-today',
                iso === value && 'is-selected',
                isWeekend(iso) && 'is-weekend',
              )}
              onClick={/* 将此单元格的日期回传给调用方 */ () => onPick(iso)}
            >
              {d.getDate()}
            </button>
          );
        })}
      </div>
    </div>
  );
}
