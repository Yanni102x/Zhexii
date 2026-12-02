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
  get manual() { return t("我的顺序"); },
  get due() { return t("截止日期"); },
  get added() { return t("添加日期"); },
  get alpha() { return t("字母顺序"); },
  get important() { return t("重要程度"); },
};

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
    () => tasksForView(state).map((t) => withSteps(state, t)),
    [state.tasks, state.steps, state.view, state.sortBy, state.lists, state.settings.language, today],
  );
  const completed = useMemo(
    () => completedForView(state).map((t) => withSteps(state, t)),
    [state.tasks, state.steps, state.view, today],
  );

  useKeyboardNav(tasks.map((t) => t.id), state.focusId);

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
        onOpenTask={(task) => openDetail(task.id)}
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
              onClick={() => setSortOpen((v) => !v)}
            />
          )}
          {(view.kind === 'list' || view.kind === 'myday') && (
            <IconButton
              ref={moreBtn}
              icon="more"
              size={17}
              label={t("更多")}
              active={moreOpen}
              onClick={() => setMoreOpen((v) => !v)}
            />
          )}
          {state.detailId && (
            <IconButton
              icon="close"
              size={16}
              label={t("关闭详情")}
              onClick={() => openDetail(null)}
              className="pane__close-detail"
            />
          )}
        </div>

        {sortOpen && (
          <Popover anchor={sortBtn.current} align="end" onClose={() => setSortOpen(false)} width={188}>
            <MenuList
              onDone={() => setSortOpen(false)}
              items={(Object.keys(SORT_LABELS) as SortMode[]).map((mode) => ({
                key: mode,
                label: SORT_LABELS[mode],
                checked: sortMode === mode,
                onSelect: () => setSortMode(mode),
              }))}
            />
          </Popover>
        )}

        {moreOpen && (
          <Popover anchor={moreBtn.current} align="end" onClose={() => setMoreOpen(false)} width={196}>
            <MenuList
              onDone={() => setMoreOpen(false)}
              items={
                view.kind === 'myday'
                  ? [{ key: 'clear', label: t("清理我的一天"), icon: 'sun', onSelect: clearMyDay }]
                  : [
                      { key: 'edit', label: t("清单设置"), icon: 'palette', onSelect: () => setEditingList(true) },
                      {
                        key: 'delete',
                        label: t("删除清单"),
                        icon: 'trash',
                        danger: true,
                        disabled: !!list?.isDefault,
                        onSelect: () => list && deleteList(list.id),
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
            <button type="button" className="completed__toggle" onClick={() => toggleCompletedOpen(completedKey)}>
              <Icon name={completedOpen ? 'chevronDown' : 'chevronRight'} size={14} />{t("已完成")}<span className="tnum">{completed.length}</span>
            </button>
            {completedOpen && (
              <TaskSection tasks={completed} listId="" mode={null} onOpenTask={(task) => openDetail(task.id)} />
            )}
          </div>
        )}

        {view.kind === 'myday' && <Suggestions />}
      </div>

      {editingList && list && <ListDialog list={list} onClose={() => setEditingList(false)} />}
    </main>
  );
}

// =============================================================================
//  键盘导航
// =============================================================================

/** ↑/↓ 切换焦点行，空格完成，回车打开详情 */
function useKeyboardNav(ids: string[], focusId: string | null) {
  useEffect(() => {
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
    return () => window.removeEventListener('keydown', onKey);
  }, [ids.join(','), focusId]);
}

// =============================================================================
//  小工具
// =============================================================================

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

function QuickAdd({ listId, myDay }: { listId?: string; myDay?: boolean }) {
  const [value, setValue] = useState('');
  const input = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const focus = () => input.current?.focus();
    window.addEventListener('pt:focus-quickadd', focus);
    return () => window.removeEventListener('pt:focus-quickadd', focus);
  }, []);

  function submit() {
    const title = value.trim();
    if (!title) return;
    addTask({ title, listId, myDay, dueDate: null });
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
        onChange={(e) => setValue(e.target.value)}
        onKeyDown={(e) => {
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
          onClick={() => setMoveOpen((v) => !v)}
        >{t("移动")}</Button>
        <Button
          variant="ghost"
          size="sm"
          icon="trash"
          className="btn--danger-text"
          onClick={() => deleteTasks(state.selected)}
        >{t("删除")}</Button>
        <Button variant="ghost" size="sm" onClick={clearSelection}>{t("取消")}</Button>
      </div>
      {moveOpen && (
        <Popover anchor={moveBtn.current} align="start" onClose={() => setMoveOpen(false)} width={200}>
          <MenuList
            onDone={() => setMoveOpen(false)}
            items={lists.map((l) => ({
              key: l.id,
              label: displayListName(l),
              icon: l.emoji ? undefined : ('list' as IconName),
              onSelect: () => batchMoveToList(l.id),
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

function PlannedSections({ tasks }: { tasks: TaskWithSteps[] }) {
  const state = useAppState();
  const buckets = bucketPlanned(tasks);
  if (!buckets.length) return <EmptyState view="planned" query="" />;

  return (
    <div className="planned">
      {buckets.map((bucket) => (
        <section key={bucket.key} className="planned__bucket">
          <h2 className={cn('planned__head', bucket.key === 'overdue' && 'is-danger')}>
            {bucket.label}
            <span className="planned__count tnum">{bucket.tasks.length}</span>
          </h2>
          <div className="section">
            {bucket.tasks.map((task) => (
              <TaskRow
                key={task.id}
                task={withSteps(state, task)}
                showList
                onClick={() => openDetail(task.id)}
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
      {items.map((task) => {
        const list = listOf(state, task.listId);
        return (
          <div key={task.id} className="suggest__row">
            <button
              type="button"
              className="suggest__add"
              aria-label={t("添加到我的一天")}
              title={t("添加到我的一天")}
              onClick={() => addToMyDay([task.id])}
            >
              <Icon name="plus" size={14} />
            </button>
            <button type="button" className="suggest__text" onClick={() => openDetail(task.id)}>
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
