import { t } from '@/lib/i18n';
import { useState } from 'react';
import { Popover, Button } from './ui';
import { Calendar } from './Calendar';
import { Icon } from './Icon';
import { todayISO, addDays } from '@/lib/date';

export type DateMode = 'due' | 'reminder';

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
  const [datePart, setDatePart] = useState(() => {
    if (mode === 'due') return value ?? dueDate ?? today;
    return value ? value.slice(0, 10) : (dueDate ?? today);
  });
  const [timePart, setTimePart] = useState(() => (mode === 'reminder' ? (value?.split('T')[1] ?? '09:00') : '09:00'));

  function pickDate(iso: string) {
    setDatePart(iso);
    if (mode === 'due') {
      onChange(iso);
      onClose();
    } else {
      onChange(`${iso}T${timePart}`);
    }
  }

  function pickReminder(date: string, time: string) {
    setDatePart(date);
    setTimePart(time);
    onChange(`${date}T${time}`);
  }

  function pickTime(time: string) {
    setTimePart(time);
    onChange(`${datePart}T${time}`);
  }

  return (
    <Popover anchor={anchor} onClose={onClose} width={300} align="start" className="popover--panel">
      <div className="panel">
        {mode === 'due' ? (
          <div className="panel__row panel__row--quick">
            <QuickChip label={t("今天")} onClick={() => pickDate(today)} />
            <QuickChip label={t("明天")} onClick={() => pickDate(addDays(today, 1))} />
            <QuickChip label={t("下周一")} onClick={() => pickDate(nextMonday())} />
          </div>
        ) : (
          <div className="panel__row panel__row--quick">
            <QuickChip label={t("今天 9:00")} onClick={() => pickReminder(today, '09:00')} />
            <QuickChip label={t("今天 18:00")} onClick={() => pickReminder(today, '18:00')} />
            <QuickChip label={t("明天 9:00")} onClick={() => pickReminder(addDays(today, 1), '09:00')} />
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
              onChange={(e) => pickTime(e.target.value || '09:00')}
            />
          </div>
        )}

        <div className="panel__foot">
          <Button
            variant="ghost"
            size="sm"
            onClick={() => {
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

function QuickChip({ label, onClick }: { label: string; onClick: () => void }) {
  return (
    <button type="button" className="chip" onClick={onClick}>
      {label}
    </button>
  );
}

function nextMonday(): string {
  const d = new Date();
  const shift = (8 - d.getDay()) % 7 || 7;
  d.setDate(d.getDate() + shift);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
