import { displayListName, t } from '@/lib/i18n';
import { memo, useRef, useState } from 'react';
import type { DragEvent } from 'react';
import { Checkbox, IconButton, MenuButton } from '@/components/ui';
import { Icon } from '@/components/Icon';
import { cn } from '@/lib/cn';
import { highlight, snippetAround } from '@/lib/highlight';
import { diffDays, formatDueLabel, formatFullDate, splitLocalStamp, todayISO } from '@/lib/date';
import type { TaskWithSteps } from '@/data/selectors';
import type { Step } from '@/data/types';
import { listOf } from '@/data/selectors';
import {
  addToMyDay,
  deleteTasks,
  openDetail,
  removeFromMyDay,
  toggleImportant,
  updateTask,
  useAppState,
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

function stepsText(task: TaskWithSteps, steps: Step[]): string {
  return steps
    .filter((s) => s.taskId === task.id)
    .map((s) => s.title)
    .join(' · ');
}

export const TaskRow = memo(function TaskRow({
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
  const state = useAppState();
  const today = todayISO();
  const done = !!task.completedAt;
  const completion = useTaskCompletion(task.id, done);
  const overdue = !done && !!task.dueDate && diffDays(today, task.dueDate) < 0;
  const isToday = !!task.dueDate && task.dueDate === today;
  const selected = state.selected.includes(task.id);
  const focused = state.focusId === task.id;
  const query = state.view.kind === 'search' ? state.view.query : '';
  const snippet =
    query && !task.title.toLowerCase().includes(query.trim().toLowerCase())
      ? snippetAround(task.note, query) || snippetAround(stepsText(task, state.steps), query)
      : '';
  const detailed = state.detailId === task.id;
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(task.title);
  const clickTimer = useRef<number | undefined>(undefined);

  function beginEdit() {
    setDraft(task.title);
    setEditing(true);
  }

  function commitEdit() {
    const next = draft.trim();
    setEditing(false);
    if (next && next !== task.title) updateTask(task.id, { title: next });
  }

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
    clickTimer.current = window.setTimeout(() => onClick({ additive: false, range: false }), 170);
  }
  const list = listOf(state, task.listId);
  const inMyDay = task.myDayDate === today;
  const repeat = parseRepeat(task.repeatRule);
  const attachCount = state.attachments.filter((a) => a.taskId === task.id).length;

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
      onDoubleClick={(event) => {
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
        onChange={() => void completion.complete()}
        stopPropagation
      />

      <div className="row__body">
        {editing ? (
          <input
            className="row__edit"
            value={draft}
            autoFocus
            onChange={(event) => setDraft(event.target.value)}
            onClick={(event) => event.stopPropagation()}
            onDoubleClick={(event) => event.stopPropagation()}
            onBlur={commitEdit}
            onKeyDown={(event) => {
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
          onClick={(e) => {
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
              ? { key: 'myday', label: t("从我的一天中移除"), icon: 'sun', onSelect: () => removeFromMyDay([task.id]) }
              : { key: 'myday', label: t("添加到我的一天"), icon: 'sun', onSelect: () => addToMyDay([task.id]) },
            {
              key: 'due',
              label: task.dueDate ? t("截止：{0}", [formatDueLabel(task.dueDate)]) : t("设置截止日期"),
              icon: 'calendar',
              onSelect: () => openDetail(task.id),
            },
            {
              key: 'repeat',
              label: repeat ? t("重复：{0}", [describeRepeat(repeat)]) : t("设置重复"),
              icon: 'repeat',
              onSelect: () => openDetail(task.id),
            },
            { key: 'delete', label: t("删除任务"), icon: 'trash', danger: true, onSelect: () => deleteTasks([task.id]) },
          ]}
        />
      </div>

      {task.dueDate && <span className="row__due-flag" aria-hidden="true" />}
    </div>
  );
});
