import { displayListName, getLanguage, t } from '@/lib/i18n';
import { useEffect, useRef, useState, type CSSProperties } from "react";
import { Icon, type IconName } from "@/components/Icon";
import { AppIcon } from '@/components/AppIcon';
import { Button, Dialog, IconButton, MenuButton } from "@/components/ui";
import { ListDialog } from "@/app/ListDialog";
import { SettingsDialog } from "@/app/SettingsDialog";
import { TaskDetail } from "@/app/TaskDetail";
import { ToastHost } from "@/app/ToastHost";
import { useToday } from "@/hooks/useToday";
import { useBackDismiss } from '@/hooks/useBackDismiss';
import { useTaskCompletion } from '@/hooks/useTaskCompletion';
import { addDays, formatDueLabel, parseISODate as parseISO } from "@/lib/date";
import { cn } from "@/lib/cn";
import {
  bucketPlanned,
  completedForView,
  countsOf,
  defaultList,
  myDaySuggestions,
  plannedDate,
  tasksForView,
  viewTitle,
} from "@/data/selectors";
import {
  addTask,
  addToMyDay,
  deleteList,
  getState,
  openDetail,
  setNote,
  setSortMode,
  setView,
  showToast,
  toggleImportant,
  updateGroup,
  useAppState,
} from "@/data/store";
import type { Task, TaskList, View } from "@/data/types";

type Tab = "today" | "planned" | "lists";
type Route = { tab: Tab; view: View };
const initialRoute: Route = { tab: "today", view: { kind: "myday" } };

export function MobileApp() {
  const state = useAppState();
  const today = useToday();
  const [tab, setTab] = useState<Tab>("today");
  const [query, setQuery] = useState("");
  const [searching, setSearching] = useState(false);
  const [settings, setSettings] = useState(false);
  const [focusUpdates, setFocusUpdates] = useState(false);
  const [compose, setCompose] = useState(false);
  const [listDialog, setListDialog] = useState<TaskList | "new" | null>(null);
  const [deleteConfirm, setDeleteConfirm] = useState<TaskList | null>(null);
  const [completedOpen, setCompletedOpen] = useState(false);
  const [planDate, setPlanDate] = useState<string | null>(null);
  useBackDismiss(searching, () => { setSearching(false); setQuery(''); });
  const scroll = useRef<HTMLDivElement>(null);
  const routeRef = useRef(initialRoute);
  const counts = countsOf(state);
  const overview =
    tab === "lists" &&
    state.view.kind !== "list" &&
    state.view.kind !== "important";
  const view: View = searching ? { kind: "search", query } : state.view;
  const tasks = tasksForView(state, view);
  const completed = completedForView(state, view);
  const listId = state.view.kind === "list" ? state.view.listId : null;
  const activeList = state.lists.find((list) => list.id === listId);
  const suggestions = myDaySuggestions(state, 3);
  const dayTotal = tasks.length + completed.length;

  useEffect(() => {
    const openUpdates = () => { setFocusUpdates(true); setSettings(true); };
    window.addEventListener('pt:open-updates', openUpdates);
    return () => window.removeEventListener('pt:open-updates', openUpdates);
  }, []);

  useEffect(() => {
    history.replaceState({ ptRoute: initialRoute }, "");
    setView(initialRoute.view);
    const onPop = (event: PopStateEvent) => {
      if (event.state?.ptSheet) return;
      let route = (event.state?.ptRoute ?? initialRoute) as Route;
      if (route.view.kind === 'list') {
        const id = route.view.listId;
        if (!getState().lists.some((list) => list.id === id)) route = { tab: 'lists', view: { kind: 'myday' } };
      }
      if (JSON.stringify(route) === JSON.stringify(routeRef.current)) return;
      routeRef.current = route;
      setTab(route.tab);
      setView(route.view);
      setQuery("");
      setSearching(false);
    };
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);

  function navigate(nextTab: Tab, nextView?: View) {
    const route: Route = {
      tab: nextTab,
      view: nextView ?? { kind: nextTab === "planned" ? "planned" : "myday" },
    };
    routeRef.current = route;
    setTab(nextTab);
    setView(route.view);
    setQuery("");
    setSearching(false);
    setCompletedOpen(false);
    setPlanDate(null);
    if (history.state?.ptSheet) history.replaceState({ ptRoute: route }, "");
    else if (JSON.stringify(history.state?.ptRoute) !== JSON.stringify(route))
      history.pushState({ ptRoute: route }, "");
    scroll.current?.scrollTo({ top: 0 });
  }

  const title = searching ? t("搜索") : overview ? t("我的清单") : viewTitle(state);
  const dateLabel = parseISO(today).toLocaleDateString(getLanguage(), {
    month: "long",
    day: "numeric",
    weekday: "long",
  });

  return (
    <div className="mobile-app">
      <div className="m-scroll" ref={scroll}>
        <header className="m-header">
          <div className="m-topline">
            {!searching && tab === "lists" && !overview ? (
              <button className="m-back" onClick={() => navigate("lists")}>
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
              onClick={() => { setFocusUpdates(false); setSettings(true); }}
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
                      onSelect: () => setSortMode("manual"),
                    },
                    {
                      key: "due",
                      label: t("按截止日期"),
                      icon: "calendar",
                      onSelect: () => setSortMode("due"),
                    },
                    {
                      key: "important",
                      label: t("重要事项优先"),
                      icon: "star",
                      onSelect: () => setSortMode("important"),
                    },
                    ...(activeList
                      ? [
                          {
                            key: "edit",
                            label: t("编辑清单"),
                            icon: "pencil" as IconName,
                            onSelect: () => setListDialog(activeList),
                          },
                          ...(!activeList.isDefault
                            ? [
                                {
                                  key: "delete",
                                  label: t("删除清单"),
                                  icon: "trash" as IconName,
                                  danger: true,
                                  onSelect: () => setDeleteConfirm(activeList),
                                },
                              ]
                            : []),
                        ]
                      : []),
                  ]}
                />
              ) : (
                <IconButton
                  icon="plus"
                  label={t("新建清单")}
                  className="m-circle-button"
                  onClick={() => setListDialog("new")}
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
                onFocus={() => setSearching(true)}
                onChange={(event) => {
                  setSearching(true);
                  setQuery(event.target.value);
                }}
              />
              {query && (
                <button aria-label={t("清空搜索")} onClick={() => setQuery("")}>
                  <Icon name="close" size={16} />
                </button>
              )}
            </label>
            {searching && (
              <button
                className="m-text-button"
                onClick={() => {
                  setSearching(false);
                  setQuery("");
                }}
              >{t("取消")}</button>
            )}
          </div>
        </header>

        <main className="m-content">
          {!searching && tab === "today" && (
            <>
              <section className="m-day-card" aria-label={t("今日进度")}>
                <div className="m-day-card__copy">
                  <span className="m-kicker">
                    <Icon name="sun" size={16} />{t("今日小目标")}</span>
                  <h2>
                    {dayTotal && !tasks.length
                      ? t("今天的事，都做好了")
                      : t("专注当下，慢慢来")}
                  </h2>
                  <p>
                    {dayTotal
                      ? t("已完成 {0} 项，还有 {1} 项待办", [completed.length, tasks.length])
                      : t("从一件小事开始，开启新的一天")}
                  </p>
                </div>
                <div
                  className="m-progress"
                  role="progressbar"
                  aria-label={t("今日完成进度")}
                  aria-valuemin={0}
                  aria-valuemax={dayTotal || 1}
                  aria-valuenow={completed.length}
                >
                  <svg viewBox="0 0 80 80">
                    <circle
                      className="m-progress__track"
                      cx="40"
                      cy="40"
                      r="32"
                    />
                    <circle
                      className="m-progress__fill"
                      cx="40"
                      cy="40"
                      r="32"
                      pathLength="100"
                      strokeDasharray={`${dayTotal ? (completed.length / dayTotal) * 100 : 0} 100`}
                    />
                  </svg>
                  <span>
                    <strong>
                      {completed.length}
                      <small>/{dayTotal}</small>
                    </strong>
                    <em>{t("已完成")}</em>
                  </span>
                </div>
              </section>
              <div className="m-shortcuts">
                <button onClick={() => navigate("planned")}>
                  <span className="m-symbol m-symbol--blue">
                    <Icon name="calendar" size={19} />
                  </span>
                  <span>{t("计划")}</span>
                  <strong>{counts.planned}</strong>
                  <Icon name="chevronRight" size={14} />
                </button>
                <button
                  onClick={() => navigate("lists", { kind: "important" })}
                >
                  <span className="m-symbol m-symbol--orange">
                    <Icon name="star" size={19} />
                  </span>
                  <span>{t("重要")}</span>
                  <strong>{counts.important}</strong>
                  <Icon name="chevronRight" size={14} />
                </button>
              </div>
            </>
          )}

          {overview && !searching ? (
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
                ).map((item) => (
                  <button
                    key={item.name}
                    onClick={() => navigate(item.tab, item.view)}
                  >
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
                lists={state.lists.filter(
                  (list) =>
                    !list.groupId ||
                    !state.groups.some((group) => group.id === list.groupId),
                )}
                counts={counts.byList}
                onOpen={(list) =>
                  navigate("lists", { kind: "list", listId: list.id })
                }
              />
              {[...state.groups]
                .sort((a, b) => a.sortOrder - b.sortOrder)
                .map((group) => (
                  <section key={group.id} className="m-section">
                    <button
                      className="m-section__heading m-group-toggle"
                      aria-expanded={!group.collapsed}
                      onClick={() =>
                        updateGroup(group.id, { collapsed: !group.collapsed })
                      }
                    >
                      <h2>{group.name}</h2>
                      <Icon
                        name={group.collapsed ? "chevronRight" : "chevronDown"}
                        size={18}
                      />
                    </button>
                    {!group.collapsed && (
                      <ListGroup
                        lists={state.lists.filter(
                          (list) => list.groupId === group.id,
                        )}
                        counts={counts.byList}
                        onOpen={(list) =>
                          navigate("lists", { kind: "list", listId: list.id })
                        }
                      />
                    )}
                  </section>
                ))}
              <button
                className="m-new-list"
                onClick={() => setListDialog("new")}
              >
                <Icon name="plus" size={20} />{t("新建清单")}</button>
              <p className="m-footnote">
                <Icon name="check" size={13} />{t("每一件小事，都值得被认真对待")}</p>
            </>
          ) : (
            <>
              {tab === "planned" && !searching && (
                <WeekPicker
                  today={today}
                  selected={planDate}
                  onSelect={setPlanDate}
                />
              )}
              {tab === "planned" && !searching ? (
                <>
                  {bucketPlanned(
                    planDate
                      ? tasks.filter((task) => plannedDate(task) === planDate)
                      : tasks,
                    today,
                  ).map((bucket) => (
                    <TaskGroup
                      key={bucket.key}
                      title={bucket.label}
                      tasks={bucket.tasks}
                      danger={bucket.key === "overdue"}
                    />
                  ))}
                  {!(
                    planDate
                      ? tasks.filter((task) => plannedDate(task) === planDate)
                      : tasks
                  ).length && (
                    <MobileEmpty
                      icon="calendar"
                      title={t("这段时间，留一点空白")}
                      hint={t("添加一个有截止日期的任务，提前安排好。")}
                    />
                  )}
                </>
              ) : (
                <TaskGroup
                  title={
                    searching
                      ? query.trim()
                        ? t("搜索结果 · {0}", [tasks.length + completed.length])
                        : t("搜索所有清单")
                      : t("待办事项")
                  }
                  tasks={tasks}
                />
              )}
              {!(tab === "planned" && !searching) &&
                !tasks.length &&
                !(searching && completed.length) && (
                  <MobileEmpty
                    icon={searching ? "search" : "check"}
                    title={
                      searching
                        ? query.trim()
                          ? t("没有找到相关任务")
                          : t("想找点什么？")
                        : completed.length
                          ? t("做得不错，给自己一点时间")
                          : t("留白，也是好的开始")
                    }
                    hint={
                      searching
                        ? t("试试任务标题、备注或步骤中的关键词。")
                        : t("轻点右下角的 +，记下接下来想做的事。")
                    }
                  />
                )}
              {completed.length > 0 && (
                <section className="m-section">
                  <button
                    className="m-section__heading m-group-toggle"
                    aria-label={t("已完成 {0} 项", [completed.length])}
                    aria-expanded={searching || completedOpen}
                    onClick={() => setCompletedOpen(!completedOpen)}
                  >
                    <h2>{t("已完成 ")}<span>{completed.length}</span>
                    </h2>
                    <Icon
                      name={searching || completedOpen ? "chevronDown" : "chevronRight"}
                      size={17}
                    />
                  </button>
                  {(searching || completedOpen) && (
                    <div className="m-task-list">
                      {completed.map((task) => (
                        <MobileTask key={task.id} task={task} />
                      ))}
                    </div>
                  )}
                </section>
              )}
              {tab === "today" && !searching && suggestions.length > 0 && (
                <section className="m-section m-suggestions">
                  <div className="m-section__heading">
                    <h2>{t("也许今天做")}</h2>
                    <span>{t("给一天一点灵感")}</span>
                  </div>
                  <div className="m-task-list">
                    {suggestions.map((task) => (
                      <div className="m-suggestion" key={task.id}>
                        <span className="m-suggestion__icon">
                          <Icon
                            name={task.isImportant ? "star" : "calendar"}
                            size={19}
                          />
                        </span>
                        <button
                          className="m-suggestion__title"
                          onClick={() => openDetail(task.id)}
                        >
                          {task.title}
                          <small>
                            {task.dueDate
                              ? formatDueLabel(task.dueDate)
                              : displayListName(state.lists.find(
                                  (list) => list.id === task.listId,
                                ))}
                          </small>
                        </button>
                        <IconButton
                          icon="plus"
                          label={t("将「{0}」加入今天", [task.title])}
                          onClick={() => {
                            addToMyDay([task.id]);
                            showToast(t("已加入我的一天"));
                          }}
                        />
                      </div>
                    ))}
                  </div>
                </section>
              )}
            </>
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
          ).map((item) => (
            <button
              key={item.key}
              aria-current={tab === item.key ? "page" : undefined}
              className={cn("m-tab", tab === item.key && "is-active")}
              onClick={() => navigate(item.key)}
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
          onClick={() => setCompose(true)}
        >
          <Icon name="plus" size={28} weight={2} />
        </button>
      </div>

      {compose && (
        <ComposeTask
          defaultDue={tab === "planned" ? (planDate ?? today) : null}
          onClose={() => setCompose(false)}
        />
      )}
      {state.detailId && (
        <Dialog
          open
          title={t("任务详情")}
          autoFocusInput={false}
          className="m-detail-dialog"
          onClose={() => openDetail(null)}
        >
          <TaskDetail mobile />
        </Dialog>
      )}
      {settings && <SettingsDialog mobile focusUpdates={focusUpdates} onClose={() => setSettings(false)} />}
      {listDialog && (
        <ListDialog
          list={listDialog === "new" ? undefined : listDialog}
          onClose={() => setListDialog(null)}
          onSaved={(list) => navigate('lists', { kind: 'list', listId: list.id })}
        />
      )}
      {deleteConfirm && (
        <Dialog
          open
          title={t("删除清单")}
          onClose={() => setDeleteConfirm(null)}
          footer={
            <>
              <Button onClick={() => setDeleteConfirm(null)}>{t("取消")}</Button>
              <Button
                variant="danger"
                onClick={() => {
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

function TaskGroup({
  title,
  tasks,
  danger,
}: {
  title: string;
  tasks: Task[];
  danger?: boolean;
}) {
  return (
    <section className={cn("m-section", danger && "m-section--danger")}>
      <div className="m-section__heading">
        <h2>
          {title}
          <span>{tasks.length || ""}</span>
        </h2>
      </div>
      {tasks.length > 0 && (
        <div className="m-task-list">
          {tasks.map((task) => (
            <MobileTask key={task.id} task={task} />
          ))}
        </div>
      )}
    </section>
  );
}

function MobileTask({ task }: { task: Task }) {
  const state = useAppState();
  const today = useToday();
  const list = state.lists.find((item) => item.id === task.listId);
  const steps = state.steps.filter((step) => step.taskId === task.id);
  const done = !!task.completedAt;
  const completion = useTaskCompletion(task.id, done);
  return (
    <div ref={completion.rowRef} aria-busy={completion.pending || undefined} className={cn("m-task", completion.checked && "is-done")}>
      <button
        className="m-task__check"
        role="checkbox"
        aria-checked={completion.checked}
        disabled={completion.pending}
        aria-label={`${done ? t("恢复") : t("完成")}：${task.title}`}
        onClick={() => void completion.complete()}
      >
        <span>{completion.checked && <Icon name="check" size={15} weight={2.5} />}</span>
      </button>
      <button
        className="m-task__body"
        onClick={() => openDetail(task.id)}
        aria-label={t("编辑：{0}", [task.title])}
      >
        <span className="m-task__title">{task.title}</span>
        <span className="m-task__meta">
          <span
            className="m-list-dot"
            style={{ background: `var(--list-${list?.color ?? "slate"})` }}
          />
          {list ? displayListName(list) : t("任务")}
          {task.dueDate && (
            <span className={cn(task.dueDate < today && !done && "is-overdue")}>
              <Icon name="calendar" size={12} />
              {formatDueLabel(task.dueDate)}
            </span>
          )}
          {steps.length > 0 && (
            <span>
              <Icon name="list" size={12} />
              {steps.filter((step) => step.completedAt).length}/{steps.length}
            </span>
          )}
          {task.repeatRule && <Icon name="repeat" size={12} />}
          {task.reminderAt && <Icon name="bell" size={12} />}
          {task.note && <Icon name="note" size={13} />}
        </span>
      </button>
      <button
        className={cn("m-task__star", task.isImportant && "is-on")}
        aria-label={`${task.isImportant ? t("取消重要") : t("标记重要")}：${task.title}`}
        aria-pressed={task.isImportant}
        onClick={() => toggleImportant(task.id)}
      >
        <Icon name="star" size={21} solid={task.isImportant} weight={1.5} />
      </button>
    </div>
  );
}

function ListGroup({
  title,
  lists,
  counts,
  onOpen,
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
          .sort((a, b) => a.sortOrder - b.sortOrder)
          .map((list) => (
            <button
              className="m-list-row"
              key={list.id}
              onClick={() => onOpen(list)}
            >
              <span
                className="m-list-icon"
                style={
                  {
                    "--list-tint": `var(--list-${list.color})`,
                  } as CSSProperties
                }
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

function WeekPicker({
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
          onClick={() => onSelect(null)}
        >{t("全部计划")}</button>
      </div>
      <div className="m-week__days">
        {[t("一"), t("二"), t("三"), t("四"), t("五"), t("六"), t("日")].map((label, index) => {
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
              onClick={() => onSelect(date === selected ? null : date)}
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

function MobileEmpty({
  icon,
  title,
  hint,
}: {
  icon: IconName;
  title: string;
  hint: string;
}) {
  return (
    <div className="m-empty">
      <span>
        <Icon name={icon} size={25} />
      </span>
      <h3>{title}</h3>
      <p>{hint}</p>
    </div>
  );
}

function ComposeTask({
  defaultDue,
  onClose,
}: {
  defaultDue: string | null;
  onClose: () => void;
}) {
  const state = useAppState();
  const [title, setTitle] = useState("");
  const [note, setDraftNote] = useState("");
  const [listId, setListId] = useState(
    state.view.kind === "list"
      ? state.view.listId
      : (defaultList(state)?.id ?? ""),
  );
  const [myDay, setMyDay] = useState(state.view.kind === "myday");
  const [important, setImportant] = useState(state.view.kind === "important");
  const [due, setDue] = useState(defaultDue ?? "");
  function save() {
    if (!title.trim() || !state.lists.some((list) => list.id === listId))
      return;
    const task = addTask({
      title,
      listId,
      myDay,
      important,
      dueDate: due || null,
    });
    if (note.trim()) setNote(task.id, note.trim());
    onClose();
    showToast(t("已添加任务"), { label: t("查看"), run: () => openDetail(task.id) });
  }
  return (
    <Dialog
      open
      title={t("新的待办")}
      className="m-compose-dialog"
      onClose={onClose}
      footer={
        <Button
          variant="primary"
          block
          disabled={
            !title.trim() || !state.lists.some((list) => list.id === listId)
          }
          onClick={save}
        >{t("添加任务")}<Icon name="arrowRight" size={19} />
        </Button>
      }
    >
      <div className="m-compose">
        <input
          className="m-compose__title"
          aria-label={t("任务标题")}
          placeholder={t("接下来，想做什么？")}
          value={title}
          onChange={(event) => setTitle(event.target.value)}
          autoFocus
          enterKeyHint="done"
          onKeyDown={(event) => {
            if (
              event.key === "Enter" &&
              !event.nativeEvent.isComposing &&
              event.keyCode !== 229
            ) {
              event.preventDefault();
              save();
            }
          }}
        />
        <textarea
          aria-label={t("任务备注")}
          placeholder={t("添加一点备注…")}
          rows={3}
          value={note}
          onChange={(event) => setDraftNote(event.target.value)}
        />
        <div className="m-compose__options">
          <label>
            <span>
              <Icon name="list" size={20} />{t("所属清单")}</span>
            <select
              aria-label={t("所属清单")}
              value={listId}
              onChange={(event) => setListId(event.target.value)}
            >
              {state.lists.map((list) => (
                <option key={list.id} value={list.id}>
                  {displayListName(list)}
                </option>
              ))}
            </select>
          </label>
          <label>
            <span>
              <Icon name="calendar" size={20} />{t("截止日期")}</span>
            <input
              type="date"
              aria-label={t("截止日期")}
              value={due}
              onChange={(event) => setDue(event.target.value)}
            />
          </label>
        </div>
        <div className="m-compose__chips">
          <button
            aria-pressed={myDay}
            className={cn(myDay && "is-active")}
            onClick={() => setMyDay(!myDay)}
          >
            <Icon name="sun" size={18} />{t("我的一天")}{myDay && <Icon name="check" size={14} />}
          </button>
          <button
            aria-pressed={important}
            className={cn(important && "is-active")}
            onClick={() => setImportant(!important)}
          >
            <Icon name="star" size={18} />{t("重要")}{important && <Icon name="check" size={14} />}
          </button>
        </div>
      </div>
    </Dialog>
  );
}
