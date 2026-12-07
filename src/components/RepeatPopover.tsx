import { t } from '@/lib/i18n';
import { useState } from 'react';
import { Popover, Button } from './ui';
import { cn } from '@/lib/cn';
import { weekdayLabel } from '@/lib/date';
import { describeRepeat } from '@/data/repeat';
import type { RepeatKind, RepeatRule } from '@/data/types';

const KINDS: Array<{ key: RepeatKind | 'none'; label: string }> = [
  { key: 'none', /** 按当前语言读取不重复选项名称。 */ get label() { return t("从不"); } },
  { key: 'daily', /** 按当前语言读取每天重复选项名称。 */ get label() { return t("每天"); } },
  { key: 'weekdays', /** 按当前语言读取工作日重复选项名称。 */ get label() { return t("每个工作日"); } },
  { key: 'weekly', /** 按当前语言读取每周重复选项名称。 */ get label() { return t("每周"); } },
  { key: 'monthly', /** 按当前语言读取每月重复选项名称。 */ get label() { return t("每月"); } },
  { key: 'yearly', /** 按当前语言读取每年重复选项名称。 */ get label() { return t("每年"); } },
  { key: 'custom', /** 按当前语言读取自定义重复选项名称。 */ get label() { return t("自定义"); } },
];

const WEEK_ORDER = [1, 2, 3, 4, 5, 6, 0];

/** 编辑重复方式、间隔、星期和结束日，变更时即时回传规则并显示摘要。 */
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

  /** 将局部变更合并为规则，间隔至少为一；不重复时回传空值，仅每周规则携带星期。 */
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

  /** 切换指定星期的选中状态，并即时回传更新后的规则。 */
  function toggleWeekday(day: number) {
    const next = weekdays.includes(day) ? weekdays.filter(/* 移除本次取消选择的星期 */ (d) => d !== day) : [...weekdays, day];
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
          {KINDS.map(/* 展示重复类型及当前选择状态 */ (k) => (
            <button
              key={k.key}
              type="button"
              className={cn('repeat-option', kind === k.key && 'is-active')}
              onClick={/* 更新重复类型并回传规则 */ () => {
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
              {WEEK_ORDER.map(/* 按周一开始的顺序生成星期选择按钮 */ (d) => (
                <button
                  key={d}
                  type="button"
                  className={cn('weekday-pill', weekdays.includes(d) && 'is-on')}
                  onClick={/* 切换此星期并回传规则 */ () => toggleWeekday(d)}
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
              onChange={/* 更新间隔草稿并回传规则，空值或零按一处理 */ (e) => {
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
              onChange={/* 更新结束日期并回传规则，空值表示不设结束日 */ (e) => {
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

/** 返回重复类型对应的间隔单位，其他类型使用天。 */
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
