import { useState } from 'react';
import type { DragEvent } from 'react';
import { TaskRow } from './TaskRow';
import { cn } from '@/lib/cn';
import { moveMyDayTasks, moveTasks, toggleSelected, setSelected, setFocus, useAppState } from '@/data/store';
import type { TaskWithSteps } from '@/data/selectors';
import { dragBus } from './dragBus';

export type ReorderMode = 'list' | 'myday' | null;

/** 组织任务行的焦点与多选，并在手动排序下支持整组选中任务拖放。 */
export function TaskSection({
  tasks,
  listId,
  mode,
  showList,
  onOpenTask,
  className,
}: {
  tasks: TaskWithSteps[];
  listId: string;
  mode: ReorderMode;
  showList?: boolean;
  onOpenTask: (task: TaskWithSteps) => void;
  className?: string;
}) {
  const state = useAppState();
  const [dragId, setDragId] = useState<string | null>(null);
  const [groupCount, setGroupCount] = useState(1);
  const [target, setTarget] = useState<{ id: string; edge: 'before' | 'after' } | null>(null);

  const orderedIds = tasks.map(/* 按当前显示顺序提取任务标识，供范围选择与拖放定位。 */ (t) => t.id);

  /** 记录拖动源；拖动已选任务时按显示顺序携带当前分区内的选中任务。 */
  function handleDragStart(task: TaskWithSteps, event: DragEvent<HTMLDivElement>) {
    event.dataTransfer.effectAllowed = 'move';
    event.dataTransfer.setData('text/plain', task.id);
    // 拖动的是选中项之一时，整组一起走
    const group =
      state.selected.includes(task.id) && state.selected.length > 1
        ? orderedIds.filter(/* 只携带当前分区内已选中的任务，保留显示顺序。 */ (id) => state.selected.includes(id))
        : [task.id];
    dragBus.taskId = task.id;
    dragBus.taskIds = group;
    setDragId(task.id);
    setGroupCount(group.length);
  }

  /** 根据指针在目标行的上下半区标记插入边缘，并排除拖动组自身。 */
  function handleDragOver(task: TaskWithSteps, event: DragEvent<HTMLDivElement>) {
    if (!dragId) return;
    if (dragBus.taskIds.includes(task.id)) {
      setTarget(null);
      return;
    }
    event.preventDefault();
    event.dataTransfer.dropEffect = 'move';
    const rect = event.currentTarget.getBoundingClientRect();
    const edge = event.clientY > rect.top + rect.height / 2 ? 'after' : 'before';
    setTarget(/* 目标与边缘未变化时复用状态，避免重复更新拖放标记。 */ (prev) => (prev?.id === task.id && prev.edge === edge ? prev : { id: task.id, edge }));
  }

  /** 按目标边缘计算相邻任务，将拖动组移入清单或我的一天的新位置并复位拖动状态。 */
  function handleDrop(event: DragEvent<HTMLDivElement>) {
    event.preventDefault();
    event.stopPropagation();
    if (!dragId || !target) {
      setDragId(null);
      setTarget(null);
      return;
    }
    const group = dragBus.taskIds.length ? dragBus.taskIds : [dragId];
    const remaining = orderedIds.filter(/* 排除正在移动的任务组，以剩余顺序计算插入邻居。 */ (id) => !group.includes(id));
    const index = remaining.indexOf(target.id);
    if (index < 0) {
      clearDrag();
      return;
    }
    const insertAt = target.edge === 'before' ? index : index + 1;
    const prevId = insertAt > 0 ? remaining[insertAt - 1] : null;
    const nextId = insertAt < remaining.length ? remaining[insertAt] : null;

    if (mode === 'myday') moveMyDayTasks(group, prevId, nextId);
    else if (mode === 'list') moveTasks(group, listId, prevId, nextId);

    dragBus.taskIds = [];
    dragBus.taskId = null;
    setDragId(null);
    setTarget(null);
    setGroupCount(1);
  }

  /** 清空跨组件拖动总线、插入标记及组数量，结束或取消本次拖动。 */
  function clearDrag() {
    dragBus.taskIds = [];
    dragBus.taskId = null;
    setDragId(null);
    setTarget(null);
    setGroupCount(1);
  }

  /** 根据 Shift 范围选择、修饰键追加选择和已有选择状态决定选中任务或打开详情。 */
  function handleRowClick(task: TaskWithSteps, mods: { additive: boolean; range: boolean }) {
    const { additive, range } = mods;
    if (range && state.focusId) {
      const a = orderedIds.indexOf(state.focusId);
      const b = orderedIds.indexOf(task.id);
      if (a >= 0 && b >= 0) {
        const slice = orderedIds.slice(Math.min(a, b), Math.max(a, b) + 1);
        setSelected(slice);
        return;
      }
    }
    setFocus(task.id);
    if (additive) {
      toggleSelected(task.id, true);
      return;
    }
    if (state.selected.length) {
      setSelected([task.id]);
      return;
    }
    onOpenTask(task);
  }

  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: 容器只是拖拽放置区
    <div
      className={cn('section', dragId && 'is-dragging', className)}
      data-group-count={groupCount > 1 ? groupCount : undefined}
      onDragOver={/* 拖动任务靠近滚动容器上下边缘时逐步滚动长列表。 */ (e) => {
        if (!dragId) return;
        e.preventDefault();
        // 拖到滚动区上下边缘时自动滚动，长列表才拖得动
        const scroller = (e.currentTarget as HTMLElement).closest('.pane__scroll') as HTMLElement | null;
        if (!scroller) return;
        const rect = scroller.getBoundingClientRect();
        const EDGE = 64;
        if (e.clientY < rect.top + EDGE) scroller.scrollTop -= 16;
        else if (e.clientY > rect.bottom - EDGE) scroller.scrollTop += 16;
      }}
      onDrop={handleDrop}
    >
      {tasks.map(/* 为每行绑定当前任务的选择、拖动源与插入边缘。 */ (task) => (
        <TaskRow
          key={task.id}
          task={task}
          showList={showList}
          dragging={dragId === task.id}
          dropEdge={target?.id === task.id ? target.edge : null}
          onClick={/* 将该行任务和点击修饰键交给分区的选择策略。 */ (mods) => handleRowClick(task, mods)}
          onDragStart={mode ? /* 允许手动排序时，以该任务启动拖动。 */ (e) => handleDragStart(task, e) : undefined}
          onDragOver={mode ? /* 用该行的几何位置更新任务插入边缘。 */ (e) => handleDragOver(task, e) : undefined}
          onDragLeave={/* 指针离开行时尝试清除该行的插入标记。 */ () => setTarget(/* 只清除当前行的标记，保留已切到其他行的目标。 */ (prev) => (prev?.id === task.id ? null : prev))}
          onDragEnd={clearDrag}
          onDrop={mode ? handleDrop : undefined}
        />
      ))}
    </div>
  );
}
