/**
 * 拖拽期间的最小共享状态。
 * HTML5 DnD 在 dragover 阶段读不到 dataTransfer 的自定义数据（Chromium 安全限制），
 * 所以用一个模块级变量在拖拽开始时记下被拖的任务 / 清单。
 */
export const dragBus: {
  taskId: string | null;
  /** 多选拖拽时带上整组；单选时就是 [taskId] */
  taskIds: string[];
  listId: string | null;
  groupId: string | null;
} = {
  taskId: null,
  taskIds: [],
  listId: null,
  groupId: null,
};
