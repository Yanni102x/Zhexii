import { t } from '@/lib/i18n';
import { useState } from 'react';
import { Popover, Button } from './ui';
import { Calendar } from './Calendar';
import { Icon } from './Icon';
import { todayISO, addDays } from '@/lib/date';

export type DateMode = 'due' | 'reminder';

/** 编辑截止日期或提醒日期时间，选择后即时回传，清除或完成时关闭浮层。 */
export function DateTimePopover({
  anchor,
  mode,
  dueDate,
  value,
  onChange,
  onClose,
}: {
  anchor: HTMLElement | null;
  mode: DateMode;
  dueDate: string | null;
  value: string | null;
  onChange: (next: string | null) => void;
  onClose: () => void;
}) {
  const today = todayISO();
  const [datePart, setDatePart] = useState(/* 优先从当前值初始化日期，再回退到截止日或今天 */ () => {
    if (mode === 'due') return value ?? dueDate ?? today;
    return value ? value.slice(0, 10) : (dueDate ?? today);
  });
  const [timePart, setTimePart] = useState(/* 提醒模式沿用已有时间，其余情况默认上午九点 */ () => (mode === 'reminder' ? (value?.split('T')[1] ?? '09:00') : '09:00'));

  /** 截止日选择后回传并关闭；提醒模式保留时间并即时回传。 */
  function pickDate(iso: string) {
    setDatePart(iso);
    if (mode === 'due') {
      onChange(iso);
      onClose();
    } else {
      onChange(`${iso}T${timePart}`);
    }
  }

  /** 同时更新提醒日期和时间，并回传组合后的日期时间。 */
  function pickReminder(date: string, time: string) {
    setDatePart(date);
    setTimePart(time);
    onChange(`${date}T${time}`);
  }

  /** 更新提醒时间，保留当前日期并回传组合值。 */
  function pickTime(time: string) {
    setTimePart(time);
    onChange(`${datePart}T${time}`);
  }

  return (
    <Popover anchor={anchor} onClose={onClose} width={300} align="start" className="popover--panel">
      <div className="panel">
        {mode === 'due' ? (
          <div className="panel__row panel__row--quick">
            <QuickChip label={t("今天")} onClick={/* 将截止日设为今天 */ () => pickDate(today)} />
            <QuickChip label={t("明天")} onClick={/* 将截止日设为明天 */ () => pickDate(addDays(today, 1))} />
            <QuickChip label={t("下周一")} onClick={/* 将截止日设为下一个周一 */ () => pickDate(nextMonday())} />
          </div>
        ) : (
          <div className="panel__row panel__row--quick">
            <QuickChip label={t("今天 9:00")} onClick={/* 将提醒设为今天上午九点 */ () => pickReminder(today, '09:00')} />
            <QuickChip label={t("今天 18:00")} onClick={/* 将提醒设为今天下午六点 */ () => pickReminder(today, '18:00')} />
            <QuickChip label={t("明天 9:00")} onClick={/* 将提醒设为明天上午九点 */ () => pickReminder(addDays(today, 1), '09:00')} />
          </div>
        )}

        <Calendar value={datePart} onPick={pickDate} />

        {mode === 'reminder' && (
          <div className="panel__row panel__row--time">
            <span className="panel__label">{t("时间")}</span>
            <input
              type="time"
              className="input input--time"
              value={timePart}
              onChange={/* 回传输入时间，清空时使用上午九点 */ (e) => pickTime(e.target.value || '09:00')}
            />
          </div>
        )}

        <div className="panel__foot">
          <Button
            variant="ghost"
            size="sm"
            onClick={/* 清除当前日期或提醒值并关闭浮层 */ () => {
              onChange(null);
              onClose();
            }}
          >
            <Icon name="close" size={14} />{t("清除")}</Button>
          <Button variant="soft" size="sm" onClick={onClose}>{t("完成")}</Button>
        </div>
      </div>
    </Popover>
  );
}

/** 展示日期时间快捷选项，并透传点击行为。 */
function QuickChip({ label, onClick }: { label: string; onClick: () => void }) {
  return (
    <button type="button" className="chip" onClick={onClick}>
      {label}
    </button>
  );
}

/** 返回今天之后的下一个周一；今天为周一时返回七天后。 */
function nextMonday(): string {
  const d = new Date();
  const shift = (8 - d.getDay()) % 7 || 7;
  d.setDate(d.getDate() + shift);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
