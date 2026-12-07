import { displayListName, t } from "@/lib/i18n";
import { Icon } from "@/components/Icon";
import { openDetail, toggleImportant, useAppState } from "@/data/store";
import type { Task } from "@/data/types";
import { useToday } from "@/hooks/useToday";
import { useTaskCompletion } from "@/hooks/useTaskCompletion";
import { formatDueLabel } from "@/lib/date";
import { cn } from "@/lib/cn";

/** 展示带任务数量和可选警示样式的移动端任务分组。 */
export function TaskGroup({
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
          {tasks.map(/* 为分组中的每项任务生成移动端任务行。 */ (task) => (
            <MobileTask key={task.id} task={task} />
          ))}
        </div>
      )}
    </section>
  );
}

/** 展示任务状态、清单、日期和步骤进度，并提供完成、详情及重要标记操作。 */
export function MobileTask({ task }: { task: Task }) {
  const state = useAppState();
  const today = useToday();
  const list = state.lists.find(/* 查找任务所属清单以显示名称和颜色。 */ (item) => item.id === task.listId);
  const steps = state.steps.filter(/* 选取当前任务的步骤以计算进度。 */ (step) => step.taskId === task.id);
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
        onClick={/* 触发带动画和重复点击保护的任务完成或恢复流程。 */ () => void completion.complete()}
      >
        <span>{completion.checked && <Icon name="check" size={15} weight={2.5} />}</span>
      </button>
      <button
        className="m-task__body"
        onClick={/* 打开当前任务的详情。 */ () => openDetail(task.id)}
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
              {steps.filter(/* 仅统计已完成的任务步骤。 */ (step) => step.completedAt).length}/{steps.length}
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
        onClick={/* 切换当前任务的重要标记。 */ () => toggleImportant(task.id)}
      >
        <Icon name="star" size={21} solid={task.isImportant} weight={1.5} />
      </button>
    </div>
  );
}
