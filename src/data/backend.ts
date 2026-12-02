import type { Attachment, Bootstrap, ListGroup, Step, Task, TaskList } from './types';

/**
 * 存储抽象。桌面端走 Tauri → SQLite；浏览器里走 IndexedDB。
 * 前端负责视图、排序与搜索；存储层负责原子完成、重复实例与持久化。
 */
export interface Backend {
  readonly kind: 'tauri' | 'browser';
  bootstrap(): Promise<Bootstrap>;
  /** 修改已有任务时传入编辑前的记录，仅提交实际改变的字段。 */
  taskPut(task: Task, previous?: Task): Promise<void>;
  tasksPut(tasks: Task[], previous?: Task[]): Promise<void>;
  /** 完成状态、下一次重复实例和步骤在同一事务中提交。 */
  taskSetCompleted(id: string, completed: boolean, today: string): Promise<CompletionResult>;
  taskDelete(id: string): Promise<void>;
  taskRestore(id: string): Promise<void>;
  listPut(list: TaskList, previous?: TaskList): Promise<void>;
  listDelete(id: string): Promise<void>;
  listRestore(id: string): Promise<void>;
  groupPut(group: ListGroup): Promise<void>;
  groupDelete(id: string): Promise<void>;
  stepsReplace(taskId: string, steps: Step[]): Promise<void>;
  /** 拷贝本地文件到数据目录并登记；仅桌面端实现 */
  addAttachment(taskId: string, srcPath: string): Promise<Attachment>;
  deleteAttachment(id: string): Promise<void>;
  openAttachment(id: string): Promise<void>;
  revealAttachment(id: string): Promise<void>;
  settingsPut(key: string, value: string): Promise<void>;
  snapshotExport(): Promise<string>;
  snapshotImport(payload: string): Promise<void>;
  openDataDir(): Promise<void>;
}

export interface CompletionResult {
  task: Task;
  successor: Task | null;
  steps: Step[];
}

export { isDesktop, isNative, isMobileNative } from '@/lib/platform';
