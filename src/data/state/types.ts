import type { Attachment, ListGroup, Step, Task, TaskList, View } from '../types';

export type SortMode = 'manual' | 'due' | 'added' | 'alpha' | 'important';

export interface Toast {
  id: string;
  text: string;
  tone?: 'default' | 'danger';
  action?: { label: string; run: () => void };
}

export interface AppState {
  status: 'loading' | 'ready' | 'error';
  error: string | null;
  saveError: string | null;
  saveFailures: { id: number; label: string; error: string; retryable: boolean }[];
  saveRetrying: boolean;
  /** 完整导入覆盖解密、写入和重读期间的编辑/关闭保护。 */
  datasetReplacing: boolean;
  dbPath: string;
  lists: TaskList[];
  groups: ListGroup[];
  tasks: Task[];
  steps: Step[];
  attachments: Attachment[];
  settings: Record<string, string>;
  view: View;
  /** 每个视图（我的一天 / 每个清单）各自的排序方式 */
  sortBy: Record<string, SortMode>;
  searchQuery: string;
  detailId: string | null;
  focusId: string | null;
  selected: string[];
  editingListId: string | null;
  completedOpen: Record<string, boolean>;
  toast: Toast | null;
}
