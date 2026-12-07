import { displayListName, t } from "@/lib/i18n";
import { Icon, type IconName } from "@/components/Icon";
import { IconButton } from "@/components/ui";
import { bucketPlanned, plannedDate } from "@/data/selectors";
import { addToMyDay, openDetail, showToast } from "@/data/store";
import type { Task, TaskList } from "@/data/types";
import { formatDueLabel } from "@/lib/date";
import { MobileTask, TaskGroup } from "./MobileTask";
import { WeekPicker } from "./WeekPicker";
import type { MobileTab } from "./useMobileNavigation";

/** 展示计划日期分桶、普通或搜索任务、已完成分组及今天建议任务。 */
export function MobileTaskView({
  tab, searching, query, today, tasks, completed, suggestions, lists,
  planDate, onPlanDateChange, completedOpen, onToggleCompleted,
}: {
  tab: MobileTab;
  searching: boolean;
  query: string;
  today: string;
  tasks: Task[];
  completed: Task[];
  suggestions: Task[];
  lists: TaskList[];
  planDate: string | null;
  onPlanDateChange: (date: string | null) => void;
  completedOpen: boolean;
  onToggleCompleted: () => void;
}) {
  const planned = tab === "planned" && !searching;
  const plannedTasks = planDate
    ? tasks.filter(/* 按任务的计划日期筛选用户选中的日期。 */ (task) => plannedDate(task) === planDate)
    : tasks;
  return (
    <>
      {planned && (
        <WeekPicker today={today} selected={planDate} onSelect={onPlanDateChange} />
      )}
      {planned ? (
        <>
          {bucketPlanned(plannedTasks, today).map(/* 为每个计划日期分桶生成任务分组并突出逾期项。 */ (bucket) => (
            <TaskGroup
              key={bucket.key}
              title={bucket.label}
              tasks={bucket.tasks}
              danger={bucket.key === "overdue"}
            />
          ))}
          {!plannedTasks.length && (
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
      {!planned && !tasks.length && !(searching && completed.length) && (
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
            onClick={onToggleCompleted}
          >
            <h2>{t("已完成 ")}<span>{completed.length}</span>
            </h2>
            <Icon name={searching || completedOpen ? "chevronDown" : "chevronRight"} size={17} />
          </button>
          {(searching || completedOpen) && (
            <div className="m-task-list">
              {completed.map(/* 为展开的已完成分组生成任务行。 */ (task) => (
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
            {suggestions.map(/* 为每项今日建议生成详情和加入今天的入口。 */ (task) => (
              <div className="m-suggestion" key={task.id}>
                <span className="m-suggestion__icon">
                  <Icon name={task.isImportant ? "star" : "calendar"} size={19} />
                </span>
                <button className="m-suggestion__title" onClick={/* 打开建议任务的详情。 */ () => openDetail(task.id)}>
                  {task.title}
                  <small>
                    {task.dueDate
                      ? formatDueLabel(task.dueDate)
                      : displayListName(lists.find(/* 查找建议任务所属清单以显示名称。 */ (list) => list.id === task.listId))}
                  </small>
                </button>
                <IconButton
                  icon="plus"
                  label={t("将「{0}」加入今天", [task.title])}
                  onClick={/* 将该建议任务加入我的一天并显示反馈提示。 */ () => {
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
  );
}

/** 展示移动端列表空状态的图标、标题和说明。 */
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
