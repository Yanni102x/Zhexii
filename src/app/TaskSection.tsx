import { useState } from 'react';
import type { DragEvent } from 'react';
import { TaskRow } from './TaskRow';
import { cn } from '@/lib/cn';
import { moveMyDayTasks, moveTasks, toggleSelected, setSelected, setFocus, useAppState } from '@/data/store';
import type { TaskWithSteps } from '@/data/selectors';
import { dragBus } from './dragBus';

export type ReorderMode = 'list' | 'myday' | null;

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

  const orderedIds = tasks.map((t) => t.id);

  function handleDragStart(task: TaskWithSteps, event: DragEvent<HTMLDivElement>) {
    event.dataTransfer.effectAllowed = 'move';
    event.dataTransfer.setData('text/plain', task.id);
    // 拖动的是选中项之一时，整组一起走
    const group =
      state.selected.includes(task.id) && state.selected.length > 1
        ? orderedIds.filter((id) => state.selected.includes(id))
        : [task.id];
    dragBus.taskId = task.id;
    dragBus.taskIds = group;
    setDragId(task.id);
    setGroupCount(group.length);
  }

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
    setTarget((prev) => (prev?.id === task.id && prev.edge === edge ? prev : { id: task.id, edge }));
  }

  function handleDrop(event: DragEvent<HTMLDivElement>) {
    event.preventDefault();
    event.stopPropagation();
    if (!dragId || !target) {
      setDragId(null);
      setTarget(null);
      return;
    }
    const group = dragBus.taskIds.length ? dragBus.taskIds : [dragId];
    const remaining = orderedIds.filter((id) => !group.includes(id));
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

  function clearDrag() {
    dragBus.taskIds = [];
    dragBus.taskId = null;
    setDragId(null);
    setTarget(null);
    setGroupCount(1);
  }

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
      onDragOver={(e) => {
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
      {tasks.map((task) => (
        <TaskRow
          key={task.id}
          task={task}
          showList={showList}
          dragging={dragId === task.id}
          dropEdge={target?.id === task.id ? target.edge : null}
          onClick={(mods) => handleRowClick(task, mods)}
          onDragStart={mode ? (e) => handleDragStart(task, e) : undefined}
          onDragOver={mode ? (e) => handleDragOver(task, e) : undefined}
          onDragLeave={() => setTarget((prev) => (prev?.id === task.id ? null : prev))}
          onDragEnd={clearDrag}
          onDrop={mode ? handleDrop : undefined}
        />
      ))}
    </div>
  );
}
