import { t } from '@/lib/i18n';
import { useEffect, useState } from "react";
import { Icon } from "@/components/Icon";
import { Button, Dialog } from "@/components/ui";
import { ListDialog } from "@/app/ListDialog";
import { SettingsDialog } from "@/app/SettingsDialog";
import { TaskDetail } from "@/app/TaskDetail";
import { ToastHost } from "@/app/ToastHost";
import { useToday } from "@/hooks/useToday";
import { cn } from "@/lib/cn";
import {
  completedForView,
  countsOf,
  myDaySuggestions,
  tasksForView,
  viewTitle,
} from "@/data/selectors";
import { deleteList, openDetail, useAppState } from "@/data/store";
import type { TaskList, View } from "@/data/types";
import { ComposeTask } from "./ComposeTask";
import { ListOverview } from "./ListOverview";
import { MobileHeader } from "./MobileHeader";
import { MobileTaskView } from "./MobileTaskView";
import { MobileTodayOverview } from "./MobileTodayOverview";
import { useMobileNavigation } from "./useMobileNavigation";

/** 组合移动端导航、任务视图和弹窗，并协调搜索、清单操作与新建任务入口。 */
export function MobileApp() {
  const state = useAppState();
  const today = useToday();
  const {
    tab, query, setQuery, searching, setSearching,
    completedOpen, setCompletedOpen, planDate, setPlanDate,
    scroll, navigate,
  } = useMobileNavigation();
  const [settings, setSettings] = useState(false);
  const [focusUpdates, setFocusUpdates] = useState(false);
  const [compose, setCompose] = useState(false);
  const [listDialog, setListDialog] = useState<TaskList | "new" | null>(null);
  const [deleteConfirm, setDeleteConfirm] = useState<TaskList | null>(null);
  const counts = countsOf(state);
  const overview =
    tab === "lists" &&
    state.view.kind !== "list" &&
    state.view.kind !== "important";
  const view: View = searching ? { kind: "search", query } : state.view;
  const tasks = tasksForView(state, view);
  const completed = completedForView(state, view);
  const listId = state.view.kind === "list" ? state.view.listId : null;
  const activeList = state.lists.find(/* 按当前清单视图的标识查找标题栏所需的清单。 */ (list) => list.id === listId);
  const suggestions = myDaySuggestions(state, 3);

  useEffect(/* 订阅打开更新设置的窗口事件，并在卸载时移除监听。 */ () => {
    /** 打开设置弹窗并将其焦点指向更新区域。 */
    const openUpdates = () => { setFocusUpdates(true); setSettings(true); };
    window.addEventListener('pt:open-updates', openUpdates);
    return /* 移除本组件注册的打开更新设置事件监听。 */ () => window.removeEventListener('pt:open-updates', openUpdates);
  }, []);

  const title = searching ? t("搜索") : overview ? t("我的清单") : viewTitle(state);

  return (
    <div className="mobile-app">
      <div className="m-scroll" ref={scroll}>
        <MobileHeader
          tab={tab}
          searching={searching}
          overview={overview}
          title={title}
          today={today}
          query={query}
          activeList={activeList}
          onBack={/* 返回清单总览并重置导航相关的临时状态。 */ () => navigate("lists")}
          onSettings={/* 打开常规设置并取消更新区域的优先聚焦。 */ () => { setFocusUpdates(false); setSettings(true); }}
          onNewList={/* 打开新建清单弹窗。 */ () => setListDialog("new")}
          onEditList={setListDialog}
          onDeleteList={setDeleteConfirm}
          onSearchFocus={/* 将标题栏搜索框切换为搜索模式。 */ () => setSearching(true)}
          onQueryChange={/* 进入搜索模式并更新查询文本。 */ (value) => { setSearching(true); setQuery(value); }}
          onClearQuery={/* 清空查询文本，保留搜索模式。 */ () => setQuery("")}
          onCancelSearch={/* 退出搜索模式并清空查询文本。 */ () => { setSearching(false); setQuery(""); }}
        />

        <main className="m-content">
          {!searching && tab === "today" && (
            <MobileTodayOverview
              pendingCount={tasks.length}
              completedCount={completed.length}
              counts={counts}
              onNavigate={navigate}
            />
          )}
          {overview && !searching ? (
            <ListOverview
              lists={state.lists}
              groups={state.groups}
              counts={counts}
              onNavigate={navigate}
              onNewList={/* 从清单总览打开新建清单弹窗。 */ () => setListDialog("new")}
            />
          ) : (
            <MobileTaskView
              tab={tab}
              searching={searching}
              query={query}
              today={today}
              tasks={tasks}
              completed={completed}
              suggestions={suggestions}
              lists={state.lists}
              planDate={planDate}
              onPlanDateChange={setPlanDate}
              completedOpen={completedOpen}
              onToggleCompleted={/* 切换已完成任务分组的展开状态。 */ () => setCompletedOpen(!completedOpen)}
            />
          )}
        </main>
      </div>

      <div className="m-dock">
        <nav className="m-tabs" aria-label={t("主导航")}>
          {(
            [
              { key: "today", label: t("今天"), icon: "sun" },
              { key: "planned", label: t("计划"), icon: "calendar" },
              { key: "lists", label: t("清单"), icon: "list" },
            ] as const
          ).map(/* 为三个主导航入口生成带选中状态的页签按钮。 */ (item) => (
            <button
              key={item.key}
              aria-current={tab === item.key ? "page" : undefined}
              className={cn("m-tab", tab === item.key && "is-active")}
              onClick={/* 切换到所点击的主导航页签。 */ () => navigate(item.key)}
            >
              <Icon
                name={item.icon}
                size={23}
                weight={tab === item.key ? 2 : 1.6}
              />
              <span>{item.label}</span>
            </button>
          ))}
        </nav>
        <button
          className="m-add"
          aria-label={t("新建任务")}
          onClick={/* 打开任务草稿弹窗。 */ () => setCompose(true)}
        >
          <Icon name="plus" size={28} weight={2} />
        </button>
      </div>

      {compose && (
        <ComposeTask
          defaultDue={tab === "planned" ? (planDate ?? today) : null}
          onClose={/* 关闭新建任务弹窗。 */ () => setCompose(false)}
        />
      )}
      {state.detailId && (
        <Dialog
          open
          title={t("任务详情")}
          autoFocusInput={false}
          className="m-detail-dialog"
          onClose={/* 清除当前任务详情标识以关闭详情弹窗。 */ () => openDetail(null)}
        >
          <TaskDetail mobile />
        </Dialog>
      )}
      {settings && <SettingsDialog mobile focusUpdates={focusUpdates} onClose={/* 关闭设置弹窗。 */ () => setSettings(false)} />}
      {listDialog && (
        <ListDialog
          list={listDialog === "new" ? undefined : listDialog}
          onClose={/* 关闭清单编辑或新建弹窗。 */ () => setListDialog(null)}
          onSaved={/* 保存清单后导航到该清单的任务视图。 */ (list) => navigate('lists', { kind: 'list', listId: list.id })}
        />
      )}
      {deleteConfirm && (
        <Dialog
          open
          title={t("删除清单")}
          onClose={/* 关闭删除清单确认弹窗。 */ () => setDeleteConfirm(null)}
          footer={
            <>
              <Button onClick={/* 取消本次清单删除确认。 */ () => setDeleteConfirm(null)}>{t("取消")}</Button>
              <Button
                variant="danger"
                onClick={/* 删除确认中的清单、关闭弹窗并返回清单总览。 */ () => {
                  deleteList(deleteConfirm.id);
                  setDeleteConfirm(null);
                  navigate("lists");
                }}
              >{t("删除清单")}</Button>
            </>
          }
        >
          <p>{t("删除「{0}」及其中的任务？删除后可以通过提示撤销。", [deleteConfirm.name])}</p>
        </Dialog>
      )}
      <ToastHost />
    </div>
  );
}
