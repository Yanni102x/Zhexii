import type { CSSProperties } from "react";
import { displayListName, t } from "@/lib/i18n";
import { Icon } from "@/components/Icon";
import type { Counts } from "@/data/selectors";
import { updateGroup } from "@/data/store";
import type { ListGroup as TaskListGroup, TaskList, View } from "@/data/types";
import type { MobileTab } from "./useMobileNavigation";

/** 展示智能清单计数、未分组清单及可折叠分组，并提供清单导航与新建入口。 */
export function ListOverview({
  lists, groups, counts, onNavigate, onNewList,
}: {
  lists: TaskList[];
  groups: TaskListGroup[];
  counts: Counts;
  onNavigate: (tab: MobileTab, view?: View) => void;
  onNewList: () => void;
}) {
  /** 导航到所选清单对应的任务视图。 */
  const openList = (list: TaskList) => onNavigate("lists", { kind: "list", listId: list.id });
  return (
    <>
      <div className="m-smart-lists">
        {(
          [
            {
              name: t("我的一天"),
              icon: "sun",
              color: "orange",
              count: counts.myday,
              tab: "today",
              view: { kind: "myday" },
            },
            {
              name: t("计划"),
              icon: "calendar",
              color: "blue",
              count: counts.planned,
              tab: "planned",
              view: { kind: "planned" },
            },
            {
              name: t("重要"),
              icon: "star",
              color: "pink",
              count: counts.important,
              tab: "lists",
              view: { kind: "important" },
            },
          ] as const
        ).map(/* 为智能清单生成显示计数的导航卡片。 */ (item) => (
          <button key={item.name} onClick={/* 打开智能清单所指定的页签及视图。 */ () => onNavigate(item.tab, item.view)}>
            <span className={`m-symbol m-symbol--${item.color}`}>
              <Icon name={item.icon} size={21} />
            </span>
            <strong>{item.count}</strong>
            <span>{item.name}</span>
          </button>
        ))}
      </div>
      <ListGroup
        title={t("我的清单")}
        lists={lists.filter(
          /* 保留未指定分组或所属分组已不存在的清单。 */ (list) => !list.groupId || !groups.some(/* 检查清单的分组标识是否对应现有分组。 */ (group) => group.id === list.groupId),
        )}
        counts={counts.byList}
        onOpen={openList}
      />
      {[...groups]
        .sort(/* 按持久化排序值排列清单分组。 */ (a, b) => a.sortOrder - b.sortOrder)
        .map(/* 为每个分组生成折叠按钮和清单区域。 */ (group) => (
          <section key={group.id} className="m-section">
            <button
              className="m-section__heading m-group-toggle"
              aria-expanded={!group.collapsed}
              onClick={/* 持久化切换当前分组的折叠状态。 */ () => updateGroup(group.id, { collapsed: !group.collapsed })}
            >
              <h2>{group.name}</h2>
              <Icon name={group.collapsed ? "chevronRight" : "chevronDown"} size={18} />
            </button>
            {!group.collapsed && (
              <ListGroup
                lists={lists.filter(/* 仅选取当前分组下的清单。 */ (list) => list.groupId === group.id)}
                counts={counts.byList}
                onOpen={openList}
              />
            )}
          </section>
        ))}
      <button className="m-new-list" onClick={onNewList}>
        <Icon name="plus" size={20} />{t("新建清单")}</button>
      <p className="m-footnote">
        <Icon name="check" size={13} />{t("每一件小事，都值得被认真对待")}</p>
    </>
  );
}

/** 展示一组按排序值排列的清单及各自待办数。 */
function ListGroup({
  title, lists, counts, onOpen,
}: {
  title?: string;
  lists: TaskList[];
  counts: Record<string, number>;
  onOpen: (list: TaskList) => void;
}) {
  return (
    <section className="m-section">
      {title && (
        <div className="m-section__heading">
          <h2>
            {title}
            <span>{lists.length}</span>
          </h2>
        </div>
      )}
      <div className="m-list-group">
        {[...lists]
          .sort(/* 按清单的排序值排列展示顺序。 */ (a, b) => a.sortOrder - b.sortOrder)
          .map(/* 为每个清单生成名称、颜色、计数及打开入口。 */ (list) => (
            <button className="m-list-row" key={list.id} onClick={/* 将点击的清单传给上层打开回调。 */ () => onOpen(list)}>
              <span
                className="m-list-icon"
                style={{ "--list-tint": `var(--list-${list.color})` } as CSSProperties}
              >
                {list.emoji || <Icon name="list" size={21} />}
              </span>
              <span>{displayListName(list)}</span>
              <small>{counts[list.id] ?? 0}</small>
              <Icon name="chevronRight" size={17} />
            </button>
          ))}
      </div>
    </section>
  );
}
