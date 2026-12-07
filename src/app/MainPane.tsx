import { displayListName, t } from '@/lib/i18n';
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Icon, type IconName } from '@/components/Icon';
import { Button, EmptyHint, IconButton, MenuList, Popover } from '@/components/ui';
import { TaskSection, type ReorderMode } from './TaskSection';
import { TaskRow } from './TaskRow';
import { ListDialog } from './ListDialog';
import { cn } from '@/lib/cn';
import { formatDueLabel, formatFullDate } from '@/lib/date';
import { useToday } from '@/hooks/useToday';
import {
  bucketPlanned,
  completedForView,
  listOf,
  myDaySuggestions,
  sortModeOf,
  tasksForView,
  viewTitle,
  withSteps,
  type SortMode,
  type TaskWithSteps,
} from '@/data/selectors';
import type { TaskList, View } from '@/data/types';
import {
  addTask,
  addToMyDay,
  setFocus,
  batchComplete,
  batchMoveToList,
  clearMyDay,
  clearSelection,
  deleteList,
  deleteTasks,
  toggleComplete,
  openDetail,
  setSortMode,
  toggleCompletedOpen,
  useAppState,
} from '@/data/store';

const SORT_LABELS: Record<SortMode, string> = {
  /** 返回当前语言的手动排序菜单标签。 */
  get manual() { return t("我的顺序"); },
  /** 返回当前语言的截止日期排序标签。 */
  get due() { return t("截止日期"); },
  /** 返回当前语言的添加日期排序标签。 */
  get added() { return t("添加日期"); },
  /** 返回当前语言的字母排序标签。 */
  get alpha() { return t("字母顺序"); },
  /** 返回当前语言的重要程度排序标签。 */
  get important() { return t("重要程度"); },
};

/** 根据当前视图组织任务、已完成项、排序菜单、批量操作及我的一天建议。 */
export function MainPane() {
  const state = useAppState();
  const view = state.view;
  const today = useToday();
  const [editingList, setEditingList] = useState(false);
  const [sortOpen, setSortOpen] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  const sortBtn = useRef<HTMLButtonElement>(null);
  const moreBtn = useRef<HTMLButtonElement>(null);

  const tasks = useMemo(
    /* 随视图相关数据变化重新生成带步骤统计的未完成任务。 */ () => tasksForView(state).map(/* 为每个可见任务补齐步骤统计。 */ (t) => withSteps(state, t)),
    [state.tasks, state.steps, state.view, state.sortBy, state.lists, state.settings.language, today],
  );
  const completed = useMemo(
    /* 随任务、步骤、视图或日期变化生成已完成任务行数据。 */ () => completedForView(state).map(/* 为已完成任务补齐步骤统计。 */ (t) => withSteps(state, t)),
    [state.tasks, state.steps, state.view, today],
  );

  useKeyboardNav(tasks.map(/* 提取可导航的未完成任务标识，保持当前显示顺序。 */ (t) => t.id), state.focusId);

  const list = view.kind === 'list' ? listOf(state, view.listId) : undefined;
  const subtitle = subtitleFor(view, tasks.length, completed.length, today);
  const sortMode = sortModeOf(state, view);
  const mode = reorderMode(sortMode, view);

  const completedKey = view.kind === 'list' ? `list:${view.listId}` : view.kind;
  const completedOpen = !!state.completedOpen[completedKey];

  let body: ReactNode;
  if (view.kind === 'planned') {
    body = <PlannedSections tasks={tasks} />;
  } else if (tasks.length > 0) {
    body = (
      <TaskSection
        tasks={tasks}
        listId={view.kind === 'list' ? view.listId : ''}
        mode={mode}
        showList={view.kind !== 'list'}
        onOpenTask={/* 打开未完成任务的详情。 */ (task) => openDetail(task.id)}
      />
    );
  } else {
    body = <EmptyState view={view.kind} query={view.kind === 'search' ? view.query : ''} />;
  }

  return (
    <main className="pane">
      <header className="pane__head">
        <div className="pane__head-text">
          <h1 className="pane__title">
            {view.kind === 'list' && list && (
              <span
                className="pane__list-mark"
                style={{
                  background: `color-mix(in srgb, var(--list-${list.color}) 15%, transparent)`,
                  color: `var(--list-${list.color})`,
                }}
              >
                {list.emoji || <Icon name="list" size={17} />}
              </span>
            )}
            {view.kind === 'myday' && (
              <span className="pane__title-icon">
                <Icon name="sun" size={20} />
              </span>
            )}
            {viewTitle(state)}
          </h1>
          <p className="pane__sub">{subtitle}</p>
        </div>

        <div className="pane__head-actions">
          {view.kind !== 'search' && (
            <IconButton
              ref={sortBtn}
              icon="sort"
              size={17}
              label={t("排序")}
              active={sortOpen}
              onClick={/* 点击排序按钮时切换排序菜单。 */ () => setSortOpen(/* 根据上一次状态反转排序菜单的展开状态。 */ (v) => !v)}
            />
          )}
          {(view.kind === 'list' || view.kind === 'myday') && (
            <IconButton
              ref={moreBtn}
              icon="more"
              size={17}
              label={t("更多")}
              active={moreOpen}
              onClick={/* 点击更多按钮时切换视图操作菜单。 */ () => setMoreOpen(/* 根据上一次状态反转更多菜单的展开状态。 */ (v) => !v)}
            />
          )}
          {state.detailId && (
            <IconButton
              icon="close"
              size={16}
              label={t("关闭详情")}
              onClick={/* 关闭当前打开的任务详情面板。 */ () => openDetail(null)}
              className="pane__close-detail"
            />
          )}
        </div>

        {sortOpen && (
          <Popover anchor={sortBtn.current} align="end" onClose={/* 点击外部或关闭排序浮层时收起菜单。 */ () => setSortOpen(false)} width={188}>
            <MenuList
              onDone={/* 排序菜单操作完成后收起菜单。 */ () => setSortOpen(false)}
              items={(Object.keys(SORT_LABELS) as SortMode[]).map(/* 为每种排序生成翻译标签、当前勾选状态及切换入口。 */ (mode) => ({
                key: mode,
                label: SORT_LABELS[mode],
                checked: sortMode === mode,
                onSelect: /* 为当前视图保存用户选中的排序方式。 */ () => setSortMode(mode),
              }))}
            />
          </Popover>
        )}

        {moreOpen && (
          <Popover anchor={moreBtn.current} align="end" onClose={/* 更多操作浮层关闭时复位展开状态。 */ () => setMoreOpen(false)} width={196}>
            <MenuList
              onDone={/* 执行视图操作后收起更多菜单。 */ () => setMoreOpen(false)}
              items={
                view.kind === 'myday'
                  ? [{ key: 'clear', label: t("清理我的一天"), icon: 'sun', onSelect: clearMyDay }]
                  : [
                      { key: 'edit', label: t("清单设置"), icon: 'palette', onSelect: /* 打开当前清单的设置对话框。 */ () => setEditingList(true) },
                      {
                        key: 'delete',
                        label: t("删除清单"),
                        icon: 'trash',
                        danger: true,
                        onSelect: /* 当前清单仍存在时执行删除。 */ () => list && deleteList(list.id),
                      },
                    ]
              }
            />
          </Popover>
        )}
      </header>

      {(view.kind === 'list' || view.kind === 'myday') && (
        <div className="pane__add">
          <QuickAdd listId={view.kind === 'list' ? view.listId : undefined} myDay={view.kind === 'myday'} />
        </div>
      )}

      <div className="pane__scroll">
        {state.selected.length > 0 && <SelectionBar lists={state.lists} />}

        {body}

        {completed.length > 0 && (
          <div className="completed">
            <button type="button" className="completed__toggle" onClick={/* 按当前视图键切换已完成任务分区的展开状态。 */ () => toggleCompletedOpen(completedKey)}>
              <Icon name={completedOpen ? 'chevronDown' : 'chevronRight'} size={14} />{t("已完成")}<span className="tnum">{completed.length}</span>
            </button>
            {completedOpen && (
              <TaskSection tasks={completed} listId="" mode={null} onOpenTask={/* 打开已完成任务的详情以查看或修改内容。 */ (task) => openDetail(task.id)} />
            )}
          </div>
        )}

        {view.kind === 'myday' && <Suggestions />}
      </div>

      {editingList && list && <ListDialog list={list} onClose={/* 关闭当前清单设置对话框。 */ () => setEditingList(false)} />}
    </main>
  );
}

// =============================================================================
//  键盘导航
// =============================================================================

/** ↑/↓ 切换焦点行，空格完成，回车打开详情 */
function useKeyboardNav(ids: string[], focusId: string | null) {
  useEffect(/* 随任务顺序或焦点变化更新键盘导航监听，并解除旧监听。 */ () => {
    /** 避开输入控件和弹窗，响应上下移动、空格完成及回车打开详情。 */
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.ctrlKey || event.altKey || event.metaKey || document.querySelector('[role="dialog"]')) return;
      const target = event.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.tagName === 'BUTTON' ||
          target.isContentEditable)
      ) {
        return;
      }
      if (!ids.length) return;
      const current = focusId && ids.includes(focusId) ? focusId : null;

      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        const index = current ? ids.indexOf(current) : -1;
        const next =
          event.key === 'ArrowDown' ? Math.min(index + 1, ids.length - 1) : Math.max(index - 1, 0);
        setFocus(ids[next]);
        document
          .querySelector(`[data-task-id="${ids[next]}"]`)
          ?.scrollIntoView({ block: 'nearest' });
        return;
      }
      if (event.key === ' ' && current) {
        event.preventDefault();
        // 完成后这一行会从列表消失，焦点要顺手挪到下一行，否则接着按 ↓/Enter 全哑
        const index = ids.indexOf(current);
        const next = ids[index + 1] ?? ids[index - 1] ?? null;
        toggleComplete(current);
        setFocus(next);
        return;
      }
      if (event.key === 'Enter' && current) {
        event.preventDefault();
        openDetail(current);
      }
    };
    window.addEventListener('keydown', onKey);
    return /* 分区导航依赖变化或卸载时移除原键盘监听。 */ () => window.removeEventListener('keydown', onKey);
  }, [ids.join(','), focusId]);
}

// =============================================================================
//  小工具
// =============================================================================

/** 按视图返回日期与任务数，搜索视图同时统计未完成和已完成结果。 */
function subtitleFor(view: View, active: number, completed: number, today: string): string {
  if (view.kind === 'myday') return t("{0} · {1} 个任务", [formatFullDate(today), active]);
  if (view.kind === 'search') return t("“{0}” · {1} 个结果", [view.query, active + completed]);
  return t("{0} 个任务", [active]);
}

/** 只有手动排序时才允许拖拽（按日期/字母排序时拖拽没有意义） */
function reorderMode(sortMode: SortMode, view: View): ReorderMode {
  if (sortMode !== 'manual') return null;
  if (view.kind === 'list') return 'list';
  if (view.kind === 'myday') return 'myday';
  return null;
}

// =============================================================================
//  快速添加
// =============================================================================

/** 提供清单或我的一天的快速添加输入，并响应全局新建快捷键聚焦。 */
function QuickAdd({ listId, myDay }: { listId?: string; myDay?: boolean }) {
  const [value, setValue] = useState('');
  const input = useRef<HTMLInputElement>(null);

  useEffect(/* 注册快速添加框的外部聚焦事件，并在卸载时解除。 */ () => {
    /** 将键盘焦点移入当前快速添加输入框。 */
    const focus = () => input.current?.focus();
    window.addEventListener('pt:focus-quickadd', focus);
    return /* 快速添加框卸载时解除聚焦事件监听。 */ () => window.removeEventListener('pt:focus-quickadd', focus);
  }, []);

  /** 忽略空白标题；创建任务后清空草稿并保留输入焦点，便于连续添加。 */
  function submit() {
    const title = value.trim();
    if (!title) return;
    if (!addTask({ title, listId, myDay, dueDate: null })) return;
    setValue('');
    input.current?.focus();
  }

  return (
    <div className="quickadd">
      <span className="quickadd__icon">
        <Icon name="plus" size={17} />
      </span>
      <input
        ref={input}
        className="quickadd__input"
        placeholder={t("添加任务")}
        value={value}
        onChange={/* 将快速添加输入同步到标题草稿。 */ (e) => setValue(e.target.value)}
        onKeyDown={/* 避开输入法确认，回车创建任务，Escape 清空草稿并移出焦点。 */ (e) => {
          if (e.nativeEvent.isComposing || e.keyCode === 229) return;
          if (e.key === 'Enter') submit();
          if (e.key === 'Escape') {
            setValue('');
            e.currentTarget.blur();
          }
        }}
      />
      {value.trim() && (
        <span className="quickadd__hint">
          <kbd>Enter</kbd>{t(" 添加")}</span>
      )}
    </div>
  );
}

// =============================================================================
//  批量操作条
// =============================================================================

/** 为当前选中任务提供完成、移动、删除和取消选择入口。 */
function SelectionBar({ lists }: { lists: TaskList[] }) {
  const state = useAppState();
  const moveBtn = useRef<HTMLButtonElement>(null);
  const [moveOpen, setMoveOpen] = useState(false);

  return (
    <div className="selbar">
      <span className="selbar__count">{t("已选 {0} 个", [state.selected.length])}</span>
      <div className="selbar__actions">
        <Button variant="ghost" size="sm" icon="check" onClick={batchComplete}>{t("完成")}</Button>
        <Button
          ref={moveBtn}
          variant="ghost"
          size="sm"
          icon="arrowRight"
          onClick={/* 切换所选任务的目标清单菜单。 */ () => setMoveOpen(/* 反转批量移动菜单的展开状态。 */ (v) => !v)}
        >{t("移动")}</Button>
        <Button
          variant="ghost"
          size="sm"
          icon="trash"
          className="btn--danger-text"
          onClick={/* 删除当前所有选中的任务。 */ () => deleteTasks(state.selected)}
        >{t("删除")}</Button>
        <Button variant="ghost" size="sm" onClick={clearSelection}>{t("取消")}</Button>
      </div>
      {moveOpen && (
        <Popover anchor={moveBtn.current} align="start" onClose={/* 关闭批量移动浮层并复位展开状态。 */ () => setMoveOpen(false)} width={200}>
          <MenuList
            onDone={/* 目标清单选择完成后收起批量移动菜单。 */ () => setMoveOpen(false)}
            items={lists.map(/* 为每个可移动到的清单生成菜单项。 */ (l) => ({
              key: l.id,
              label: displayListName(l),
              icon: l.emoji ? undefined : ('list' as IconName),
              onSelect: /* 将当前选中任务批量移动到该清单。 */ () => batchMoveToList(l.id),
            }))}
          />
        </Popover>
      )}
    </div>
  );
}

// =============================================================================
//  计划视图
// =============================================================================

/** 将计划任务按日期区间分桶展示，为每个任务补充步骤并提供详情入口。 */
function PlannedSections({ tasks }: { tasks: TaskWithSteps[] }) {
  const state = useAppState();
  const buckets = bucketPlanned(tasks);
  if (!buckets.length) return <EmptyState view="planned" query="" />;

  return (
    <div className="planned">
      {buckets.map(/* 渲染日期区间标题、任务数量及该区间内的任务行。 */ (bucket) => (
        <section key={bucket.key} className="planned__bucket">
          <h2 className={cn('planned__head', bucket.key === 'overdue' && 'is-danger')}>
            {bucket.label}
            <span className="planned__count tnum">{bucket.tasks.length}</span>
          </h2>
          <div className="section">
            {bucket.tasks.map(/* 渲染该日期区间内的任务及其所属清单。 */ (task) => (
              <TaskRow
                key={task.id}
                task={withSteps(state, task)}
                showList
                onClick={/* 打开该计划任务的详情。 */ () => openDetail(task.id)}
              />
            ))}
          </div>
        </section>
      ))}
    </div>
  );
}

// =============================================================================
//  My Day 建议
// =============================================================================

/** 展示我的一天候选任务，支持逐项加入今日安排或打开详情。 */
function Suggestions() {
  const state = useAppState();
  const items = myDaySuggestions(state);
  if (!items.length) return null;

  return (
    <section className="suggest">
      <div className="suggest__head">
        <Icon name="sun" size={14} />
        <span>{t("建议的任务")}</span>
        <span className="suggest__hint">{t("昨日未完成、到期或已星标")}</span>
      </div>
      {items.map(/* 将建议任务与所属清单组合成可加入今日安排的条目。 */ (task) => {
        const list = listOf(state, task.listId);
        return (
          <div key={task.id} className="suggest__row">
            <button
              type="button"
              className="suggest__add"
              aria-label={t("添加到我的一天")}
              title={t("添加到我的一天")}
              onClick={/* 将当前建议任务加入我的一天。 */ () => addToMyDay([task.id])}
            >
              <Icon name="plus" size={14} />
            </button>
            <button type="button" className="suggest__text" onClick={/* 从建议条目打开任务详情。 */ () => openDetail(task.id)}>
              <span className="suggest__title">{task.title}</span>
              <span className="suggest__meta">
                {displayListName(list)}
                {task.dueDate ? ` · ${formatDueLabel(task.dueDate)}` : ''}
              </span>
            </button>
            {task.isImportant && <Icon name="star" size={14} solid className="suggest__star" />}
          </div>
        );
      })}
    </section>
  );
}

// =============================================================================
//  空状态
// =============================================================================

/** 按搜索、计划、重要、我的一天或普通清单给出对应的空状态提示。 */
function EmptyState({ view, query }: { view: string; query: string }) {
  if (view === 'search') {
    return <EmptyHint icon="search" title={query ? t("没有找到“{0}”", [query]) : t("输入关键词开始搜索")} hint={t("标题、备注、步骤都会被搜索")} />;
  }
  if (view === 'planned') {
    return <EmptyHint icon="calendar" title={t("还没有安排日期的任务")} hint={t("给任务设置截止日期后会出现在这里")} />;
  }
  if (view === 'important') {
    return <EmptyHint icon="star" title={t("还没有标记为重要的任务")} hint={t("点任务右侧的星标即可标记")} />;
  }
  if (view === 'myday') {
    return <EmptyHint icon="sun" title={t("今天还没有安排")} hint={t("从清单里挑几件，或者接受下面的建议")} />;
  }
  return <EmptyHint icon="list" title={t("这个清单是空的")} hint={t("在上面的输入框里添加第一个任务")} />;
}
