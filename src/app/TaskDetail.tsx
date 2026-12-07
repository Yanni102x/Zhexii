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

/** 根据附件扩展名显示简短徽标，并用文件类别属性选择对应外观。 */
function FileBadge({ name }: { name: string }) {
  const ext = (name.split('.').pop() ?? '').toLowerCase();
  const known = ext.length > 0 && ext.length <= 5 && name.includes('.');
  return (
    <span className="file-badge" data-kind={fileKind(ext)} title={ext ? `.${ext}` : t("文件")}>
      {known ? ext.toUpperCase() : 'FILE'}
    </span>
  );
}

/** 将常见扩展名归入文档、媒体、压缩包或代码等徽标类别，未知类型返回通用类别。 */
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

/** 找到当前详情目标任务；不存在时隐藏面板，切换任务时按标识重建编辑状态。 */
export function TaskDetail({ mobile = false }: { mobile?: boolean }) {
  const state = useAppState();
  const task = state.tasks.find(/* 查找全局详情标识对应的任务。 */ (t) => t.id === state.detailId);

  if (!task) return null;
  return <TaskDetailBody key={task.id} task={task} mobile={mobile} />;
}

/** 编辑当前任务的标题、步骤和备注，提供日期、重复、归类及附件操作入口。 */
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

  /** 按目标步骤的前后边缘重排步骤标识，提交新顺序并清除拖动源与目标。 */
  function handleStepDrop(targetId: string) {
    if (!stepDragId || stepDragId === targetId) {
      setStepDragId(null);
      setStepDrop(null);
      return;
    }
    const edge = stepDrop?.id === targetId ? stepDrop.edge : 'after';
    const ids = steps.map(/* 提取步骤当前显示顺序中的标识。 */ (s) => s.id).filter(/* 移除拖动源，为重新插入计算目标位置。 */ (id) => id !== stepDragId);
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

  const title = useField(task.title, /* 将标题字段提交值保存到当前任务。 */ (v) => setTitle(task.id, v));
  const note = useField(task.note, /* 接收备注字段经防抖或失焦提交的值并保存。 */ (v) => setNote(task.id, v), 500);

  return (
    <aside className="detail">
      <div className="detail__top">
        <Checkbox
          checked={!!task.completedAt}
          label={task.completedAt ? t("标记为未完成") : t("标记为完成")}
          onChange={/* 切换当前任务的完成状态。 */ () => toggleComplete(task.id)}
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
            onClick={/* 切换当前任务的重要标记。 */ () => toggleImportant(task.id)}
          />
          <IconButton ref={moveBtn} icon="arrowRight" size={16} label={t("移动到其他清单")} onClick={/* 切换当前任务的目标清单菜单。 */ () => setMoveOpen(/* 按上次状态反转移动菜单的展开状态。 */ (v) => !v)} />
          {!mobile && <IconButton icon="close" size={16} label={t("关闭")} onClick={/* 从详情顶部关闭当前任务面板。 */ () => openDetail(null)} />}
        </div>
      </div>

      {moveOpen && (
        <Popover anchor={moveBtn.current} align="end" onClose={/* 关闭移动浮层并清除展开状态。 */ () => setMoveOpen(false)} width={208}>
          <MenuList
            onDone={/* 完成目标清单菜单操作后收起浮层。 */ () => setMoveOpen(false)}
            items={state.lists.map(/* 为每个清单生成移动选项，并勾选当前所属清单。 */ (l) => ({
              key: l.id,
              label: displayListName(l),
              checked: l.id === task.listId,
              onSelect: /* 将选择限定为当前详情任务，再把它移动到目标清单。 */ () => {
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
        onChange={/* 更新标题字段的本地编辑值，交由字段 Hook 提交保存。 */ (e) => title.onChange(e.target.value)}
        onBlur={title.flush}
        onKeyDown={/* 避开输入法确认；回车阻止默认行为并失焦，触发标题提交。 */ (e) => {
          if (e.nativeEvent.isComposing || e.keyCode === 229) return;
          if (e.key === 'Enter') {
            e.preventDefault();
            e.currentTarget.blur();
          }
        }}
      />

      <div className="detail__steps">
        {steps.map(/* 渲染步骤编辑行，并绑定源标识、插入边缘和放置操作。 */ (step) => (
          <StepRow
            key={step.id}
            step={step}
            taskId={task.id}
            dropEdge={stepDrop?.id === step.id ? stepDrop.edge : null}
            onDragStart={/* 记录当前开始拖动的步骤，独立于后续经过的目标步骤。 */ () => setStepDragId(step.id)}
            onDragOver={/* 将当前步骤和指针所在边缘写入放置目标。 */ (edge) =>
              setStepDrop(/* 目标和边缘未变化时复用状态，减少拖动期间的更新。 */ (prev) =>
                prev?.id === step.id && prev.edge === edge ? prev : { id: step.id, edge },
              )
            }
            onDrop={/* 将拖动步骤放到当前步骤的标记边缘。 */ () => handleStepDrop(step.id)}
            onDragEnd={/* 步骤拖动结束或取消后清空源与目标标记。 */ () => {
              setStepDragId(null);
              setStepDrop(null);
            }}
          />
        ))}
        {addingStep ? (
          <AddStepInput
            taskId={task.id}
            onDone={/* 添加步骤结束时恢复添加按钮。 */ () => setAddingStep(false)}
          />
        ) : (
          <button type="button" className="detail__add-step" onClick={/* 显示并聚焦新增步骤输入框。 */ () => setAddingStep(true)}>
            <Icon name="plus" size={15} />{t("添加步骤")}</button>
        )}
      </div>

      <div className="detail__rows">
        <button
          type="button"
          className={cn('drow', inMyDay && 'is-active')}
          onClick={/* 根据当前是否属于今天，在我的一天中加入或移除该任务。 */ () => (inMyDay ? removeFromMyDay([task.id]) : addToMyDay([task.id]))}
        >
          <Icon name="sun" size={16} />
          <span className="drow__label">{inMyDay ? t("从我的一天中移除") : t("添加到我的一天")}</span>
          {inMyDay && <Icon name="check" size={14} className="drow__check" />}
        </button>

        <button ref={dueBtn} type="button" className="drow" onClick={/* 切换截止日期选择浮层。 */ () => setDueOpen(/* 反转截止日期浮层的展开状态。 */ (v) => !v)}>
          <Icon name="calendar" size={16} />
          <span className="drow__label">{t("截止日期")}</span>
          <span className={cn('drow__value', task.dueDate && 'is-set')}>
            {task.dueDate ? formatDueLabel(task.dueDate) : t("添加")}
          </span>
        </button>

        <button ref={reminderBtn} type="button" className="drow" onClick={/* 切换提醒时间选择浮层。 */ () => setReminderOpen(/* 反转提醒时间浮层的展开状态。 */ (v) => !v)}>
          <Icon name="bell" size={16} />
          <span className="drow__label">{t("提醒我")}</span>
          <span className={cn('drow__value', task.reminderAt && 'is-set')}>
            {task.reminderAt ? formatReminder(task.reminderAt) : t("添加")}
          </span>
        </button>

        <button ref={repeatBtn} type="button" className="drow" onClick={/* 切换重复规则选择浮层。 */ () => setRepeatOpen(/* 反转重复规则浮层的展开状态。 */ (v) => !v)}>
          <Icon name="repeat" size={16} />
          <span className="drow__label">{t("重复")}</span>
          <span className={cn('drow__value', repeat && 'is-set')}>{repeat ? describeRepeat(repeat) : t("添加")}</span>
        </button>

        {backend.kind === 'tauri' && !isMobileNative() && <button
          type="button"
          className="drow"
          onClick={/* 为当前任务启动桌面附件选择流程。 */ () => void pickAttachments(task.id)}
          title={t("单个文件上限 25 MB")}
        >
          <Icon name="clip" size={16} />
          <span className="drow__label">{t("添加文件")}</span>
          <span className="drow__value">{backend.kind === 'tauri' ? t("浏览…") : t("桌面版可用")}</span>
        </button>}

        {attachments.length > 0 && (
          <div className="attach-list">
            {attachments.map(/* 渲染附件类型、名称、大小及可用的附件操作。 */ (item) => (
              <div key={item.id} className="attach">
                <FileBadge name={item.name} />
                <button
                  type="button"
                  className="attach__name"
                  title={item.name}
                  onClick={/* 在非移动原生环境下打开该附件。 */ () => !isMobileNative() && openAttachment(item.id)}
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
                    { key: 'open', label: t("打开"), icon: 'arrowRight', disabled: isMobileNative(), onSelect: /* 从附件菜单请求打开当前附件。 */ () => openAttachment(item.id) },
                    {
                      key: 'reveal',
                      label: t("在文件夹中显示"),
                      icon: 'folder',
                      disabled: isMobileNative(),
                      onSelect: /* 在系统文件夹中定位当前附件。 */ () => revealAttachment(item.id),
                    },
                    {
                      key: 'remove',
                      label: t("移除附件"),
                      icon: 'trash',
                      danger: true,
                      onSelect: /* 从当前任务移除该附件。 */ () => removeAttachment(item.id),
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
          onChange={/* 更新备注字段的本地编辑值，交由字段 Hook 防抖提交。 */ (e) => note.onChange(e.target.value)}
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
              onSelect: /* 将当前详情任务设为唯一选中项。 */ () => setSelected([task.id]),
            }] : []),
            {
              key: 'delete',
              label: t("删除任务"),
              icon: 'trash',
              danger: true,
              onSelect: /* 删除当前详情任务。 */ () => deleteTasks([task.id]),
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
          onChange={/* 将日期选择结果保存为当前任务的截止日期。 */ (v) => setDueDate(task.id, v)}
          onClose={/* 收起截止日期选择浮层。 */ () => setDueOpen(false)}
        />
      )}
      {reminderOpen && (
        <DateTimePopover
          anchor={reminderBtn.current}
          mode="reminder"
          dueDate={task.dueDate}
          value={task.reminderAt}
          onChange={/* 将时间选择结果保存为当前任务的提醒时间。 */ (v) => setReminder(task.id, v)}
          onClose={/* 收起提醒时间选择浮层。 */ () => setReminderOpen(false)}
        />
      )}
      {repeatOpen && (
        <RepeatPopover
          anchor={repeatBtn.current}
          rule={repeat}
          onChange={/* 将选择或清除的重复规则保存到当前任务。 */ (rule) => setRepeat(task.id, rule)}
          onClose={/* 收起重复规则选择浮层。 */ () => setRepeatOpen(false)}
        />
      )}
    </aside>
  );
}

/** 提供单个步骤的完成、字段提交和删除操作，并把拖动位置交给详情面板排序。 */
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
  const field = useField(step.title, /* 将当前步骤的标题字段提交值保存到所属任务。 */ (v) => updateStep(taskId, step.id, { title: v }));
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
      onDragOver={/* 允许步骤放置，并按指针处于行的上下半区通知插入边缘。 */ (event) => {
        event.preventDefault();
        const rect = event.currentTarget.getBoundingClientRect();
        onDragOver(event.clientY > rect.top + rect.height / 2 ? 'after' : 'before');
      }}
      onDrop={/* 阻止浏览器默认放置行为，将步骤重排交给父级。 */ (event) => {
        event.preventDefault();
        onDrop();
      }}
      onDragEnd={onDragEnd}
    >
      <span
        className="step__grip"
        draggable
        title={t("拖动调整顺序")}
        onDragStart={/* 由步骤拖柄设置移动载荷，并通知父级记录源步骤。 */ (event) => {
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
        onChange={/* 切换当前步骤的完成状态。 */ () => toggleStep(taskId, step.id)}
      />
      <input
        className="step__input"
        value={field.value}
        onChange={/* 更新步骤标题的本地字段值，待字段提交时保存。 */ (e) => field.onChange(e.target.value)}
        onBlur={field.flush}
        onKeyDown={/* 避开输入法确认；回车提交并失焦，空标题按退格删除当前步骤。 */ (e) => {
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
        onClick={/* 从所属任务删除当前步骤。 */ () => deleteStep(taskId, step.id)}
      />
    </div>
  );
}

/** 展示自动聚焦的新增步骤输入，支持回车连续添加和失焦结束。 */
function AddStepInput({ taskId, onDone }: { taskId: string; onDone: () => void }) {
  const [value, setValue] = useState('');
  const ref = useRef<HTMLInputElement>(null);

  useEffect(/* 新增步骤输入挂载后立即获取键盘焦点。 */ () => {
    ref.current?.focus();
  }, []);

  /** 将非空草稿添加为步骤并清空输入，根据参数决定保留输入或退出添加。 */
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
        onChange={/* 更新待新增步骤的标题草稿。 */ (e) => setValue(e.target.value)}
        onBlur={/* 失焦时提交非空步骤并结束添加。 */ () => commit(false)}
        onKeyDown={/* 输入法确认期间不提交；回车连续添加并保留焦点，Escape 直接结束添加。 */ (e) => {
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
