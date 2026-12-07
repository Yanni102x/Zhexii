import { getLanguage, t } from "@/lib/i18n";
import { addDays, parseISODate as parseISO } from "@/lib/date";
import { cn } from "@/lib/cn";

/** 按周一为起点展示今天所在周，支持切换单日筛选或显示全部计划。 */
export function WeekPicker({
  today,
  selected,
  onSelect,
}: {
  today: string;
  selected: string | null;
  onSelect: (date: string | null) => void;
}) {
  const day = parseISO(today).getDay();
  const start = addDays(today, -(day === 0 ? 6 : day - 1));
  return (
    <section className="m-week">
      <div className="m-section__heading">
        <h2>
          {parseISO(today).toLocaleDateString(getLanguage(), {
            year: "numeric",
            month: "long",
          })}
        </h2>
        <button
          className={cn("m-week-all", !selected && "is-active")}
          aria-pressed={!selected}
          onClick={/* 清除日期筛选以显示全部计划。 */ () => onSelect(null)}
        >{t("全部计划")}</button>
      </div>
      <div className="m-week__days">
        {[t("一"), t("二"), t("三"), t("四"), t("五"), t("六"), t("日")].map(/* 为本周每天生成日期按钮并标记今天和选中状态。 */ (label, index) => {
          const date = addDays(start, index);
          return (
            <button
              key={date}
              aria-label={`${date}${date === today ? t(" 今天") : ""}`}
              aria-pressed={date === selected}
              className={cn(
                date === selected && "is-selected",
                date === today && "is-today",
              )}
              onClick={/* 选择所点日期，再次点击已选日期则清除筛选。 */ () => onSelect(date === selected ? null : date)}
            >
              <span>{label}</span>
              <strong>{parseISO(date).getDate()}</strong>
              <i />
            </button>
          );
        })}
      </div>
    </section>
  );
}
