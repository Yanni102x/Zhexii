import { displayListName, t } from '@/lib/i18n';
import { memo, useRef, useState } from 'react';
import type { DragEvent } from 'react';
import { Checkbox, IconButton, MenuButton } from '@/components/ui';
import { Icon } from '@/components/Icon';
import { cn } from '@/lib/cn';
import { highlight, snippetAround } from '@/lib/highlight';
import { diffDays, formatDueLabel, formatFullDate, splitLocalStamp, todayISO } from '@/lib/date';
import type { TaskWithSteps } from '@/data/selectors';
import { equalTaskRowState, taskRowState } from '@/data/selectors';
import {
  addToMyDay,
  deleteTasks,
  openDetail,
  removeFromMyDay,
  toggleImportant,
  updateTask,
  useAppSelector,
} from '@/data/store';
import { parseRepeat, describeRepeat } from '@/data/repeat';
import { useTaskCompletion } from '@/hooks/useTaskCompletion';

export interface RowClickMods {
  additive: boolean;
  range: boolean;
}

export interface TaskRowProps {
  task: TaskWithSteps;
  showList?: boolean;
  dragging?: boolean;
  dropEdge?: 'before' | 'after' | null;
  compact?: boolean;
  onClick?: (mods: RowClickMods) => void;
  onDragStart?: (event: DragEvent<HTMLDivElement>) => void;
  onDragOver?: (event: DragEvent<HTMLDivElement>) => void;
  onDragLeave?: () => void;
  onDragEnd?: () => void;
  onDrop?: (event: DragEvent<HTMLDivElement>) => void;
}

/** 展示任务摘要、选择和焦点状态，支持双击改名、完成动画及任务菜单操作。 */
export const TaskRow = memo(/** 渲染单行任务，并将完成勾选交给动画 Hook 协调。 */ function TaskRow({
  task,
  showList,
  dragging,
  dropEdge,
  compact,
  onClick,
  onDragStart,
  onDragOver,
  onDragLeave,
  onDragEnd,
  onDrop,
}: TaskRowProps) {
  const { selected, focused, detailed, query, stepText, list, attachCount } = useAppSelector(
    /* 订阅该行需要的选择、焦点、搜索摘要、清单及附件数量。 */ state => taskRowState(state, task.id, task.listId, showList),
    equalTaskRowState,
  );
  const today = todayISO();
  const done = !!task.completedAt;
  const completion = useTaskCompletion(task.id, done);
  const overdue = !done && !!task.dueDate && diffDays(today, task.dueDate) < 0;
  const isToday = !!task.dueDate && task.dueDate === today;
  const snippet =
    query && !task.title.toLowerCase().includes(query.trim().toLowerCase())
      ? snippetAround(task.note, query) || snippetAround(stepText, query)
      : '';
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(task.title);
  const clickTimer = useRef<number | undefined>(undefined);

  /** 将当前标题复制到草稿并切换到行内编辑输入框。 */
  function beginEdit() {
    setDraft(task.title);
    setEditing(true);
  }

  /** 退出行内编辑，仅在非空标题发生变化时保存修剪后的草稿。 */
  function commitEdit() {
    const next = draft.trim();
    setEditing(false);
    if (next && next !== task.title) updateTask(task.id, { title: next });
  }

  /** 忽略控件内部点击；立即传递多选点击，普通点击延迟以允许双击改名取消打开详情。 */
  function handleClick(event: React.MouseEvent<HTMLDivElement>) {
    if (!onClick || editing) return;
    // 点在按钮/输入框上时交给它们自己
    const target = event.target as HTMLElement;
    if (target.closest('button, input, textarea')) return;

    const mods: RowClickMods = {
      additive: event.ctrlKey || event.metaKey,
      range: event.shiftKey,
    };
    if (mods.additive || mods.range) {
      onClick(mods);
      return;
    }
    // 延迟一点，让双击有机会取消「打开详情」
    window.clearTimeout(clickTimer.current);
    clickTimer.current = window.setTimeout(/* 等待双击判定后，将普通单击交给父级选择或详情策略。 */ () => onClick({ additive: false, range: false }), 170);
  }
  const inMyDay = task.myDayDate === today;
  const repeat = parseRepeat(task.repeatRule);

  return (
    <div
      ref={completion.rowRef}
      aria-busy={completion.pending || undefined}
      className={cn(
        'row',
        completion.checked && 'is-done',
        selected && 'is-selected',
        detailed && 'is-detailed',
        focused && 'is-focused',
        dragging && 'is-dragging',
        dropEdge === 'before' && 'drop-before',
        dropEdge === 'after' && 'drop-after',
        compact && 'row--compact',
      )}
      onClick={handleClick}
      onDoubleClick={/* 取消待执行的单击操作，阻止冒泡后进入标题编辑。 */ (event) => {
        event.stopPropagation();
        window.clearTimeout(clickTimer.current);
        beginEdit();
      }}
      onDragStart={onDragStart}
      onDragOver={onDragOver}
      onDragLeave={onDragLeave}
      onDragEnd={onDragEnd}
      onDrop={onDrop}
      draggable={!!onDragStart}
      data-task-id={task.id}
    >
      <Checkbox
        checked={completion.checked}
        label={done ? t("标记为未完成") : t("标记为完成")}
        onChange={/* 通过完成 Hook 触发勾选反馈、完成动画及后续状态提交。 */ () => void completion.complete()}
        stopPropagation
      />

      <div className="row__body">
        {editing ? (
          <input
            className="row__edit"
            value={draft}
            autoFocus
            onChange={/* 将输入中的标题保留在本行草稿，待提交时保存。 */ (event) => setDraft(event.target.value)}
            onClick={/* 阻止编辑框点击触发行选择或打开详情。 */ (event) => event.stopPropagation()}
            onDoubleClick={/* 保留输入框内的双击选词，避免再次触发行改名。 */ (event) => event.stopPropagation()}
            onBlur={commitEdit}
            onKeyDown={/* 输入法确认期间不提交；回车保存标题，Escape 放弃本次编辑。 */ (event) => {
              if (event.nativeEvent.isComposing || event.keyCode === 229) return;
              if (event.key === 'Enter') {
                event.preventDefault();
                commitEdit();
              }
              if (event.key === 'Escape') {
                event.preventDefault();
                setEditing(false);
              }
            }}
          />
        ) : (
          <div className="row__title" title={t("双击可改名")}>
            {task.title ? highlight(task.title, query) : <span className="row__untitled">{t("无标题任务")}</span>}
          </div>
        )}

        {snippet && <div className="row__snippet">{highlight(snippet, query)}</div>}
        {(task.stepTotal > 0 ||
          task.dueDate ||
          task.reminderAt ||
          repeat ||
          task.note ||
          attachCount > 0 ||
          (showList && list)) && (
          <div className="row__meta">
            {showList && list && (
              <span className="meta meta--list">
                <span className="meta__dot" style={{ background: `var(--list-${list.color})` }} />
                {displayListName(list)}
              </span>
            )}
            {task.stepTotal > 0 && (
              <span className={cn('meta', task.stepDone === task.stepTotal && 'is-done')}>
                <Icon name="check" size={13} />
                {task.stepDone}/{task.stepTotal}
              </span>
            )}
            {task.dueDate && (
              <span
                className={cn('meta', overdue && 'meta--danger', isToday && 'meta--accent')}
                title={formatFullDate(task.dueDate)}
              >
                <Icon name="calendar" size={13} />
                {formatDueLabel(task.dueDate)}
              </span>
            )}
            {task.reminderAt && (
              <span className="meta" title={t("提醒：{0}", [task.reminderAt.replace('T', ' ')])}>
                <Icon name="bell" size={13} />
                {splitLocalStamp(task.reminderAt).time}
              </span>
            )}
            {repeat && (
              <span className="meta" title={describeRepeat(repeat)}>
                <Icon name="repeat" size={13} />
              </span>
            )}
            {attachCount > 0 && (
              <span className="meta" title={t("{0} 个附件", [attachCount])}>
                <Icon name="clip" size={13} />
                {attachCount}
              </span>
            )}
            {task.note && (
              <span className="meta meta--icon" title={t("有备注")}>
                <Icon name="note" size={13} />
              </span>
            )}
          </div>
        )}
      </div>

      <div className="row__actions">
        <IconButton
          icon="star"
          label={task.isImportant ? t("取消标记为重要") : t("标记为重要")}
          size={17}
          tone={task.isImportant ? 'accent' : 'default'}
          className={cn('row__star', task.isImportant && 'is-on')}
          onClick={/* 阻止星标点击触发行操作，然后切换任务的重要标记。 */ (e) => {
            e.stopPropagation();
            toggleImportant(task.id);
          }}
        />
        <MenuButton
          label={t("任务操作")}
          size={17}
          className="row__menu"
          items={[
            inMyDay
              ? { key: 'myday', label: t("从我的一天中移除"), icon: 'sun', onSelect: /* 从我的一天移除当前任务。 */ () => removeFromMyDay([task.id]) }
              : { key: 'myday', label: t("添加到我的一天"), icon: 'sun', onSelect: /* 将当前任务加入我的一天。 */ () => addToMyDay([task.id]) },
            {
              key: 'due',
              label: task.dueDate ? t("截止：{0}", [formatDueLabel(task.dueDate)]) : t("设置截止日期"),
              icon: 'calendar',
              onSelect: /* 打开当前任务详情，供用户调整截止日期。 */ () => openDetail(task.id),
            },
            {
              key: 'repeat',
              label: repeat ? t("重复：{0}", [describeRepeat(repeat)]) : t("设置重复"),
              icon: 'repeat',
              onSelect: /* 打开当前任务详情，供用户调整重复规则。 */ () => openDetail(task.id),
            },
            { key: 'delete', label: t("删除任务"), icon: 'trash', danger: true, onSelect: /* 删除当前任务。 */ () => deleteTasks([task.id]) },
          ]}
        />
      </div>

      {task.dueDate && <span className="row__due-flag" aria-hidden="true" />}
    </div>
  );
});
