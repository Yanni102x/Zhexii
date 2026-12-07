import { getLanguage, t } from "@/lib/i18n";
import { parseISODate as parseISO } from "@/lib/date";
import { Icon, type IconName } from "@/components/Icon";
import { AppIcon } from "@/components/AppIcon";
import { IconButton, MenuButton } from "@/components/ui";
import { setSortMode } from "@/data/store";
import type { TaskList } from "@/data/types";
import type { MobileTab } from "./useMobileNavigation";

/** 根据页签、搜索和清单状态展示移动端标题、日期、操作菜单及搜索框。 */
export function MobileHeader({
  tab, searching, overview, title, today, query, activeList,
  onBack, onSettings, onNewList, onEditList, onDeleteList,
  onSearchFocus, onQueryChange, onClearQuery, onCancelSearch,
}: {
  tab: MobileTab;
  searching: boolean;
  overview: boolean;
  title: string;
  today: string;
  query: string;
  activeList?: TaskList;
  onBack: () => void;
  onSettings: () => void;
  onNewList: () => void;
  onEditList: (list: TaskList) => void;
  onDeleteList: (list: TaskList) => void;
  onSearchFocus: () => void;
  onQueryChange: (query: string) => void;
  onClearQuery: () => void;
  onCancelSearch: () => void;
}) {
  const dateLabel = parseISO(today).toLocaleDateString(getLanguage(), {
    month: "long",
    day: "numeric",
    weekday: "long",
  });
  return (
    <header className="m-header">
      <div className="m-topline">
        {!searching && tab === "lists" && !overview ? (
          <button className="m-back" onClick={onBack}>
            <Icon name="chevronLeft" size={19} />{t("所有清单")}</button>
        ) : (
          <span className="m-brand">
            <AppIcon className="m-brand__mark" size={26} />{t("褶隙")}</span>
        )}
        <IconButton
          icon="sliders"
          size={20}
          label={t("打开设置")}
          className="m-circle-button"
          onClick={onSettings}
        />
      </div>
      <p className="m-eyebrow">
        {searching
          ? t("为每一件小事，留个位置")
          : tab === "today"
            ? dateLabel
            : overview
              ? t("井井有条，从这里开始")
              : tab === "planned"
                ? t("把时间留给重要的事")
                : t("一件一件，慢慢完成")}
      </p>
      <div className="m-title-row">
        <h1>{title}</h1>
        {!searching &&
          (!overview ? (
            <MenuButton
              label={t("清单操作")}
              size={22}
              buttonClassName="m-circle-button"
              items={[
                {
                  key: "manual",
                  label: t("按我的顺序"),
                  icon: "list",
                  /** 将任务排序切换为手动顺序。 */
                  onSelect: () => setSortMode("manual"),
                },
                {
                  key: "due",
                  label: t("按截止日期"),
                  icon: "calendar",
                  /** 将任务排序切换为截止日期优先。 */
                  onSelect: () => setSortMode("due"),
                },
                {
                  key: "important",
                  label: t("重要事项优先"),
                  icon: "star",
                  /** 将任务排序切换为重要事项优先。 */
                  onSelect: () => setSortMode("important"),
                },
                ...(activeList
                  ? [
                      {
                        key: "edit",
                        label: t("编辑清单"),
                        icon: "pencil" as IconName,
                        /** 将当前清单交给上层打开编辑弹窗。 */
                        onSelect: () => onEditList(activeList),
                      },
                      {
                        key: "delete",
                        label: t("删除清单"),
                        icon: "trash" as IconName,
                        danger: true,
                        /** 将当前清单交给上层请求删除确认。 */
                        onSelect: () => onDeleteList(activeList),
                      },
                    ]
                  : []),
              ]}
            />
          ) : (
            <IconButton
              icon="plus"
              label={t("新建清单")}
              className="m-circle-button"
              onClick={onNewList}
            />
          ))}
      </div>
      <div className="m-search-row">
        <label className="m-search">
          <Icon name="search" size={18} />
          <input
            aria-label={t("搜索任务")}
            placeholder={t("搜索任务、备注和步骤")}
            value={query}
            onFocus={onSearchFocus}
            onChange={/* 把搜索输入文本传给上层更新查询。 */ (event) => onQueryChange(event.target.value)}
          />
          {query && (
            <button aria-label={t("清空搜索")} onClick={onClearQuery}>
              <Icon name="close" size={16} />
            </button>
          )}
        </label>
        {searching && (
          <button className="m-text-button" onClick={onCancelSearch}>{t("取消")}</button>
        )}
      </div>
    </header>
  );
}
