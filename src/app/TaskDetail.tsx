import { displayListName, t } from '@/lib/i18n';
import { useEffect, useRef, useState } from 'react';
import { Icon } from '@/components/Icon';
import { Checkbox, IconButton, MenuButton, Popover, MenuList } from '@/components/ui';
import { DateTimePopover } from '@/components/DateTimePopover';
import { RepeatPopover } from '@/components/RepeatPopover';
import { cn } from '@/lib/cn';
import { isMobileNative } from '@/lib/platform';
import { formatBytes } from '@/lib/format';
import { formatDueLabel, formatReminder, formatStamp, todayISO } from '@/lib/date';
import { useField } from '@/hooks/useField';
import { listOf, stepsOf } from '@/data/selectors';
import { describeRepeat, parseRepeat } from '@/data/repeat';
import type { Attachment, Step, Task } from '@/data/types';
import {
  attachmentsOf,
  openAttachment,
  reorderSteps,
  pickAttachments,
  removeAttachment,
  revealAttachment,
  addStep,
  addToMyDay,
  batchMoveToList,
  deleteStep,
  deleteTasks,
  openDetail,
  removeFromMyDay,
  setDueDate,
  setNote,
  setReminder,
  setRepeat,
  setSelected,
  setTitle,
  toggleComplete,
  toggleImportant,
  toggleStep,
  updateStep,
  useAppState,
  backend,
} from '@/data/store';

function FileBadge({ name }: { name: string }) {
  const ext = (name.split('.').pop() ?? '').toLowerCase();
  const known = ext.length > 0 && ext.length <= 5 && name.includes('.');
  return (
    <span className="file-badge" data-kind={fileKind(ext)} title={ext ? `.${ext}` : t("文件")}>
      {known ? ext.toUpperCase() : 'FILE'}
    </span>
  );
}

function fileKind(ext: string): string {
  if (['pdf'].includes(ext)) return 'pdf';
  if (['doc', 'docx', 'rtf', 'odt'].includes(ext)) return 'doc';
  if (['xls', 'xlsx', 'csv', 'ods'].includes(ext)) return 'sheet';
  if (['ppt', 'pptx', 'odp', 'key'].includes(ext)) return 'slide';
  if (['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'bmp', 'heic'].includes(ext)) return 'image';
  if (['zip', 'rar', '7z', 'tar', 'gz'].includes(ext)) return 'archive';
  if (['mp3', 'wav', 'flac', 'm4a', 'ogg'].includes(ext)) return 'audio';
  if (['mp4', 'mov', 'mkv', 'avi', 'webm'].includes(ext)) return 'video';
  if (['txt', 'md', 'log'].includes(ext)) return 'text';
  if (['js', 'ts', 'py', 'rs', 'go', 'java', 'c', 'cpp', 'json', 'yml', 'yaml', 'html', 'css'].includes(ext))
    return 'code';
  return 'other';
}

export function TaskDetail({ mobile = false }: { mobile?: boolean }) {
  const state = useAppState();
  const task = state.tasks.find((t) => t.id === state.detailId);

  if (!task) return null;
  return <TaskDetailBody key={task.id} task={task} mobile={mobile} />;
}

function TaskDetailBody({ task, mobile }: { task: Task; mobile: boolean }) {
  const state = useAppState();
  const today = todayISO();
  const list = listOf(state, task.listId);
  const steps = stepsOf(state, task.id);
  const attachments: Attachment[] = attachmentsOf(task.id);
  const repeat = parseRepeat(task.repeatRule);
  const inMyDay = task.myDayDate === today;

  const [dueOpen, setDueOpen] = useState(false);
  const [reminderOpen, setReminderOpen] = useState(false);
  const [repeatOpen, setRepeatOpen] = useState(false);
  const [moveOpen, setMoveOpen] = useState(false);
  const [addingStep, setAddingStep] = useState(false);
  // 源与目标分开记：dragover 会把「目标」写进另一个状态，不能混用
  const [stepDragId, setStepDragId] = useState<string | null>(null);
  const [stepDrop, setStepDrop] = useState<{ id: string; edge: 'before' | 'after' } | null>(null);

  function handleStepDrop(targetId: string) {
    if (!stepDragId || stepDragId === targetId) {
      setStepDragId(null);
      setStepDrop(null);
      return;
    }
    const edge = stepDrop?.id === targetId ? stepDrop.edge : 'after';
    const ids = steps.map((s) => s.id).filter((id) => id !== stepDragId);
    const index = ids.indexOf(targetId);
    const insertAt = edge === 'before' ? index : index + 1;
    ids.splice(insertAt, 0, stepDragId);
    reorderSteps(task.id, ids);
    setStepDragId(null);
    setStepDrop(null);
  }

  const dueBtn = useRef<HTMLButtonElement>(null);
  const reminderBtn = useRef<HTMLButtonElement>(null);
  const repeatBtn = useRef<HTMLButtonElement>(null);
  const moveBtn = useRef<HTMLButtonElement>(null);

  const title = useField(task.title, (v) => setTitle(task.id, v));
  const note = useField(task.note, (v) => setNote(task.id, v), 500);

  return (
    <aside className="detail">
      <div className="detail__top">
        <Checkbox
          checked={!!task.completedAt}
          label={task.completedAt ? t("标记为未完成") : t("标记为完成")}
          onChange={() => toggleComplete(task.id)}
        />
        <span className="detail__list">
          <span className="meta__dot" style={{ background: `var(--list-${list?.color ?? 'slate'})` }} />
          {displayListName(list)}
        </span>
        <div className="detail__top-actions">
          <IconButton
            icon="star"
            size={17}
            label={t("重要")}
            tone={task.isImportant ? 'accent' : 'default'}
            className={cn('detail__star', task.isImportant && 'is-on')}
            onClick={() => toggleImportant(task.id)}
          />
          <IconButton ref={moveBtn} icon="arrowRight" size={16} label={t("移动到其他清单")} onClick={() => setMoveOpen((v) => !v)} />
          {!mobile && <IconButton icon="close" size={16} label={t("关闭")} onClick={() => openDetail(null)} />}
        </div>
      </div>

      {moveOpen && (
        <Popover anchor={moveBtn.current} align="end" onClose={() => setMoveOpen(false)} width={208}>
          <MenuList
            onDone={() => setMoveOpen(false)}
            items={state.lists.map((l) => ({
              key: l.id,
              label: displayListName(l),
              checked: l.id === task.listId,
              onSelect: () => {
                setSelected([task.id]);
                batchMoveToList(l.id);
              },
            }))}
          />
        </Popover>
      )}

      <input
        className={cn('detail__title', task.completedAt && 'is-done')}
        value={title.value}
        placeholder={t("任务标题")}
        onChange={(e) => title.onChange(e.target.value)}
        onBlur={title.flush}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing || e.keyCode === 229) return;
          if (e.key === 'Enter') {
            e.preventDefault();
            e.currentTarget.blur();
          }
        }}
      />

      <div className="detail__steps">
        {steps.map((step) => (
          <StepRow
            key={step.id}
            step={step}
            taskId={task.id}
            dropEdge={stepDrop?.id === step.id ? stepDrop.edge : null}
            onDragStart={() => setStepDragId(step.id)}
            onDragOver={(edge) =>
              setStepDrop((prev) =>
                prev?.id === step.id && prev.edge === edge ? prev : { id: step.id, edge },
              )
            }
            onDrop={() => handleStepDrop(step.id)}
            onDragEnd={() => {
              setStepDragId(null);
              setStepDrop(null);
            }}
          />
        ))}
        {addingStep ? (
          <AddStepInput
            taskId={task.id}
            onDone={() => setAddingStep(false)}
          />
        ) : (
          <button type="button" className="detail__add-step" onClick={() => setAddingStep(true)}>
            <Icon name="plus" size={15} />{t("添加步骤")}</button>
        )}
      </div>

      <div className="detail__rows">
        <button
          type="button"
          className={cn('drow', inMyDay && 'is-active')}
          onClick={() => (inMyDay ? removeFromMyDay([task.id]) : addToMyDay([task.id]))}
        >
          <Icon name="sun" size={16} />
          <span className="drow__label">{inMyDay ? t("从我的一天中移除") : t("添加到我的一天")}</span>
          {inMyDay && <Icon name="check" size={14} className="drow__check" />}
        </button>

        <button ref={dueBtn} type="button" className="drow" onClick={() => setDueOpen((v) => !v)}>
          <Icon name="calendar" size={16} />
          <span className="drow__label">{t("截止日期")}</span>
          <span className={cn('drow__value', task.dueDate && 'is-set')}>
            {task.dueDate ? formatDueLabel(task.dueDate) : t("添加")}
          </span>
        </button>

        <button ref={reminderBtn} type="button" className="drow" onClick={() => setReminderOpen((v) => !v)}>
          <Icon name="bell" size={16} />
          <span className="drow__label">{t("提醒我")}</span>
          <span className={cn('drow__value', task.reminderAt && 'is-set')}>
            {task.reminderAt ? formatReminder(task.reminderAt) : t("添加")}
          </span>
        </button>

        <button ref={repeatBtn} type="button" className="drow" onClick={() => setRepeatOpen((v) => !v)}>
          <Icon name="repeat" size={16} />
          <span className="drow__label">{t("重复")}</span>
          <span className={cn('drow__value', repeat && 'is-set')}>{repeat ? describeRepeat(repeat) : t("添加")}</span>
        </button>

        {backend.kind === 'tauri' && !isMobileNative() && <button
          type="button"
          className="drow"
          onClick={() => void pickAttachments(task.id)}
          title={t("单个文件上限 25 MB")}
        >
          <Icon name="clip" size={16} />
          <span className="drow__label">{t("添加文件")}</span>
          <span className="drow__value">{backend.kind === 'tauri' ? t("浏览…") : t("桌面版可用")}</span>
        </button>}

        {attachments.length > 0 && (
          <div className="attach-list">
            {attachments.map((item) => (
              <div key={item.id} className="attach">
                <FileBadge name={item.name} />
                <button
                  type="button"
                  className="attach__name"
                  title={item.name}
                  onClick={() => !isMobileNative() && openAttachment(item.id)}
                  disabled={isMobileNative()}
                >
                  {item.name}
                </button>
                <span className="attach__size tnum">{formatBytes(item.size)}</span>
                <MenuButton
                  label={t("附件操作")}
                  size={14}
                  buttonClassName="attach__menu"
                  items={[
                    { key: 'open', label: t("打开"), icon: 'arrowRight', disabled: isMobileNative(), onSelect: () => openAttachment(item.id) },
                    {
                      key: 'reveal',
                      label: t("在文件夹中显示"),
                      icon: 'folder',
                      disabled: isMobileNative(),
                      onSelect: () => revealAttachment(item.id),
                    },
                    {
                      key: 'remove',
                      label: t("移除附件"),
                      icon: 'trash',
                      danger: true,
                      onSelect: () => removeAttachment(item.id),
                    },
                  ]}
                />
              </div>
            ))}
          </div>
        )}
        {isMobileNative() && attachments.length > 0 && <p className="settings__note">{t("附件可同步保存；当前安卓版请在桌面端打开或添加附件。")}</p>}
      </div>

      {backend.kind === 'browser' && task.reminderAt && <p className="settings__note pwa-reminder-note">{t('网页版提醒仅在应用打开时显示。')}</p>}
      <div className="detail__note">
        <textarea
          className="detail__note-input"
          placeholder={t("添加备注")}
          value={note.value}
          rows={3}
          onChange={(e) => note.onChange(e.target.value)}
          onBlur={note.flush}
        />
      </div>

      <div className="detail__foot">
        <span className="detail__stamp">{t("创建于 {0}", [formatStamp(task.createdAt)])}</span>
        <MenuButton
          label={t("更多操作")}
          size={16}
          items={[
            ...(!mobile ? [{
              key: 'select',
              label: t("选择此任务"),
              icon: 'check' as const,
              onSelect: () => setSelected([task.id]),
            }] : []),
            {
              key: 'delete',
              label: t("删除任务"),
              icon: 'trash',
              danger: true,
              onSelect: () => deleteTasks([task.id]),
            },
          ]}
        />
      </div>

      {dueOpen && (
        <DateTimePopover
          anchor={dueBtn.current}
          mode="due"
          dueDate={task.dueDate}
          value={task.dueDate}
          onChange={(v) => setDueDate(task.id, v)}
          onClose={() => setDueOpen(false)}
        />
      )}
      {reminderOpen && (
        <DateTimePopover
          anchor={reminderBtn.current}
          mode="reminder"
          dueDate={task.dueDate}
          value={task.reminderAt}
          onChange={(v) => setReminder(task.id, v)}
          onClose={() => setReminderOpen(false)}
        />
      )}
      {repeatOpen && (
        <RepeatPopover
          anchor={repeatBtn.current}
          rule={repeat}
          onChange={(rule) => setRepeat(task.id, rule)}
          onClose={() => setRepeatOpen(false)}
        />
      )}
    </aside>
  );
}

function StepRow({
  step,
  taskId,
  dropEdge,
  onDragStart,
  onDragOver,
  onDrop,
  onDragEnd,
}: {
  step: Step;
  taskId: string;
  dropEdge: 'before' | 'after' | null;
  onDragStart: () => void;
  onDragOver: (edge: 'before' | 'after') => void;
  onDrop: () => void;
  onDragEnd: () => void;
}) {
  const field = useField(step.title, (v) => updateStep(taskId, step.id, { title: v }));
  const done = !!step.completedAt;

  return (
    <div
      className={cn(
        'step',
        done && 'is-done',
        dropEdge === 'before' && 'drop-before',
        dropEdge === 'after' && 'drop-after',
      )}
      data-step-id={step.id}
      onDragOver={(event) => {
        event.preventDefault();
        const rect = event.currentTarget.getBoundingClientRect();
        onDragOver(event.clientY > rect.top + rect.height / 2 ? 'after' : 'before');
      }}
      onDrop={(event) => {
        event.preventDefault();
        onDrop();
      }}
      onDragEnd={onDragEnd}
    >
      <span
        className="step__grip"
        draggable
        title={t("拖动调整顺序")}
        onDragStart={(event) => {
          event.dataTransfer.effectAllowed = 'move';
          event.dataTransfer.setData('text/plain', step.id);
          onDragStart();
        }}
      >
        <Icon name="grip" size={12} />
      </span>
      <Checkbox
        checked={done}
        size={16}
        label={done ? t("标记步骤为未完成") : t("标记步骤为完成")}
        onChange={() => toggleStep(taskId, step.id)}
      />
      <input
        className="step__input"
        value={field.value}
        onChange={(e) => field.onChange(e.target.value)}
        onBlur={field.flush}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing || e.keyCode === 229) return;
          if (e.key === 'Enter') {
            e.preventDefault();
            field.flush();
            e.currentTarget.blur();
          }
          if (e.key === 'Backspace' && !field.value) deleteStep(taskId, step.id);
        }}
      />
      <IconButton
        icon="close"
        size={13}
        label={t("删除步骤")}
        className="step__remove"
        onClick={() => deleteStep(taskId, step.id)}
      />
    </div>
  );
}

function AddStepInput({ taskId, onDone }: { taskId: string; onDone: () => void }) {
  const [value, setValue] = useState('');
  const ref = useRef<HTMLInputElement>(null);

  useEffect(() => {
    ref.current?.focus();
  }, []);

  function commit(keepOpen: boolean) {
    const text = value.trim();
    if (text) addStep(taskId, text);
    setValue('');
    if (!keepOpen) onDone();
  }

  return (
    <div className="step step--adding">
      <span className="step__bullet" />
      <input
        ref={ref}
        className="step__input"
        placeholder={t("下一步要做什么？")}
        value={value}
        onChange={(e) => setValue(e.target.value)}
        onBlur={() => commit(false)}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing || e.keyCode === 229) return;
          if (e.key === 'Enter') {
            e.preventDefault();
            commit(true);
            ref.current?.focus();
          }
          if (e.key === 'Escape') onDone();
        }}
      />
    </div>
  );
}
