import { t } from '@/lib/i18n';
import { useState } from 'react';
import { Popover, Button } from './ui';
import { cn } from '@/lib/cn';
import { weekdayLabel } from '@/lib/date';
import { describeRepeat } from '@/data/repeat';
import type { RepeatKind, RepeatRule } from '@/data/types';

const KINDS: Array<{ key: RepeatKind | 'none'; label: string }> = [
  { key: 'none', get label() { return t("从不"); } },
  { key: 'daily', get label() { return t("每天"); } },
  { key: 'weekdays', get label() { return t("每个工作日"); } },
  { key: 'weekly', get label() { return t("每周"); } },
  { key: 'monthly', get label() { return t("每月"); } },
  { key: 'yearly', get label() { return t("每年"); } },
  { key: 'custom', get label() { return t("自定义"); } },
];

const WEEK_ORDER = [1, 2, 3, 4, 5, 6, 0];

export function RepeatPopover({
  anchor,
  rule,
  onChange,
  onClose,
}: {
  anchor: HTMLElement | null;
  rule: RepeatRule | null;
  onChange: (next: RepeatRule | null) => void;
  onClose: () => void;
}) {
  const [kind, setKind] = useState<RepeatKind | 'none'>(rule?.kind ?? 'none');
  const [every, setEvery] = useState(rule?.interval ?? 1);
  const [weekdays, setWeekdays] = useState<number[]>(rule?.weekdays ?? []);
  const [endDate, setEndDate] = useState<string | null>(rule?.endDate ?? null);

  function build(next: {
    kind?: RepeatKind | 'none';
    every?: number;
    weekdays?: number[];
    endDate?: string | null;
  }): void {
    const k = next.kind ?? kind;
    const n = Math.max(1, next.every ?? every);
    const wd = next.weekdays ?? weekdays;
    const end = next.endDate === undefined ? endDate : next.endDate;
    if (k === 'none') {
      onChange(null);
      return;
    }
    const repeatWeekdays = k === 'weekly' ? (wd.length ? wd : undefined) : undefined;
    onChange({
      kind: k,
      interval: n,
      weekdays: repeatWeekdays,
      endDate: end,
    });
  }

  function toggleWeekday(day: number) {
    const next = weekdays.includes(day) ? weekdays.filter((d) => d !== day) : [...weekdays, day];
    setWeekdays(next);
    build({ weekdays: next });
  }

  const current: RepeatRule | null =
    kind === 'none'
      ? null
      : { kind, interval: Math.max(1, every), weekdays: kind === 'weekly' ? weekdays : undefined, endDate };

  return (
    <Popover anchor={anchor} onClose={onClose} width={288} align="start" className="popover--panel">
      <div className="panel">
        <div className="panel__section-label">{t("重复")}</div>
        <div className="repeat-list">
          {KINDS.map((k) => (
            <button
              key={k.key}
              type="button"
              className={cn('repeat-option', kind === k.key && 'is-active')}
              onClick={() => {
                setKind(k.key);
                build({ kind: k.key });
              }}
            >
              <span className="repeat-option__dot" />
              {k.label}
            </button>
          ))}
        </div>

        {kind === 'weekly' && (
          <div className="repeat-week">
            <div className="panel__section-label">{t("重复于")}</div>
            <div className="repeat-week__days">
              {WEEK_ORDER.map((d) => (
                <button
                  key={d}
                  type="button"
                  className={cn('weekday-pill', weekdays.includes(d) && 'is-on')}
                  onClick={() => toggleWeekday(d)}
                  aria-pressed={weekdays.includes(d)}
                >
                  {weekdayLabel(d, true)}
                </button>
              ))}
            </div>
          </div>
        )}

        {(kind === 'custom' || kind === 'daily' || kind === 'monthly' || kind === 'yearly' || kind === 'weekly') && (
          <div className="repeat-every">
            <span>{t("每")}</span>
            <input
              type="number"
              min={1}
              max={99}
              className="input input--num"
              value={every}
              onChange={(e) => {
                const n = Number(e.target.value) || 1;
                setEvery(n);
                build({ every: n });
              }}
            />
            <span>{unitLabel(kind)}</span>
          </div>
        )}

        {kind !== 'none' && (
          <div className="repeat-end">
            <span className="panel__label">{t("结束")}</span>
            <input
              type="date"
              className="input input--date"
              value={endDate ?? ''}
              onChange={(e) => {
                const v = e.target.value || null;
                setEndDate(v);
                build({ endDate: v });
              }}
            />
            <span className="panel__label panel__label--muted">{t("留空为一直重复")}</span>
          </div>
        )}

        <div className="panel__foot">
          <span className="panel__summary">{current ? describeRepeat(current) : t("不重复")}</span>
          <Button variant="soft" size="sm" onClick={onClose}>{t("完成")}</Button>
        </div>
      </div>
    </Popover>
  );
}

function unitLabel(kind: RepeatKind | 'none'): string {
  switch (kind) {
    case 'weekly':
      return t("周");
    case 'monthly':
      return t("个月");
    case 'yearly':
      return t("年");
    default:
      return t("天");
  }
}
