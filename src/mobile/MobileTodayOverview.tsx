import { t } from "@/lib/i18n";
import { Icon } from "@/components/Icon";
import type { Counts } from "@/data/selectors";
import type { View } from "@/data/types";
import type { MobileTab } from "./useMobileNavigation";

/** 展示今日完成进度及计划、重要视图的快捷入口。 */
export function MobileTodayOverview({
  pendingCount, completedCount, counts, onNavigate,
}: {
  pendingCount: number;
  completedCount: number;
  counts: Counts;
  onNavigate: (tab: MobileTab, view?: View) => void;
}) {
  const dayTotal = pendingCount + completedCount;
  return (
    <>
      <section className="m-day-card" aria-label={t("今日进度")}>
        <div className="m-day-card__copy">
          <span className="m-kicker">
            <Icon name="sun" size={16} />{t("今日小目标")}</span>
          <h2>
            {dayTotal && !pendingCount
              ? t("今天的事，都做好了")
              : t("专注当下，慢慢来")}
          </h2>
          <p>
            {dayTotal
              ? t("已完成 {0} 项，还有 {1} 项待办", [completedCount, pendingCount])
              : t("从一件小事开始，开启新的一天")}
          </p>
        </div>
        <div
          className="m-progress"
          role="progressbar"
          aria-label={t("今日完成进度")}
          aria-valuemin={0}
          aria-valuemax={dayTotal || 1}
          aria-valuenow={completedCount}
        >
          <svg viewBox="0 0 80 80">
            <circle className="m-progress__track" cx="40" cy="40" r="32" />
            <circle
              className="m-progress__fill"
              cx="40"
              cy="40"
              r="32"
              pathLength="100"
              strokeDasharray={`${dayTotal ? (completedCount / dayTotal) * 100 : 0} 100`}
            />
          </svg>
          <span>
            <strong>
              {completedCount}
              <small>/{dayTotal}</small>
            </strong>
            <em>{t("已完成")}</em>
          </span>
        </div>
      </section>
      <div className="m-shortcuts">
        <button onClick={/* 从今日概览进入计划页签。 */ () => onNavigate("planned")}>
          <span className="m-symbol m-symbol--blue">
            <Icon name="calendar" size={19} />
          </span>
          <span>{t("计划")}</span>
          <strong>{counts.planned}</strong>
          <Icon name="chevronRight" size={14} />
        </button>
        <button onClick={/* 从今日概览进入重要任务视图。 */ () => onNavigate("lists", { kind: "important" })}>
          <span className="m-symbol m-symbol--orange">
            <Icon name="star" size={19} />
          </span>
          <span>{t("重要")}</span>
          <strong>{counts.important}</strong>
          <Icon name="chevronRight" size={14} />
        </button>
      </div>
    </>
  );
}
