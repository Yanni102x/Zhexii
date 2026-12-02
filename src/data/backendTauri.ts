import { invoke } from '@tauri-apps/api/core';
import type { Backend, CompletionResult } from './backend';
import type { Attachment, Bootstrap, ListGroup, Step, Task, TaskList } from './types';

export const tauriBackend: Backend = {
  kind: 'tauri',
  bootstrap: () => invoke<Bootstrap>('bootstrap'),
  taskPut: (task: Task, previous?: Task) => invoke('task_put', { task, previous }),
  tasksPut: (tasks: Task[], previous?: Task[]) => invoke('tasks_put', { tasks, previous }),
  taskSetCompleted: (id, completed, today) => invoke<CompletionResult>('task_set_completed', { id, completed, today }),
  taskDelete: (id: string) => invoke('task_delete', { id }),
  taskRestore: (id: string) => invoke('task_restore', { id }),
  listPut: (list: TaskList, previous?: TaskList) => invoke('list_put', { list, previous }),
  listDelete: (id: string) => invoke('list_delete', { id }),
  listRestore: (id: string) => invoke('list_restore', { id }),
  groupPut: (group: ListGroup) => invoke('group_put', { group }),
  groupDelete: (id: string) => invoke('group_delete', { id }),
  stepsReplace: (taskId: string, steps: Step[]) => invoke('steps_replace', { taskId, steps }),
  addAttachment: (taskId: string, src: string) => invoke<Attachment>('attachment_add', { taskId, src }),
  deleteAttachment: (id: string) => invoke('attachment_delete', { id }),
  openAttachment: (id: string) => invoke('attachment_open', { id }),
  revealAttachment: (id: string) => invoke('attachment_reveal', { id }),
  settingsPut: (key: string, value: string) => invoke('settings_put', { key, value }),
  snapshotExport: () => invoke<string>('snapshot_export'),
  snapshotImport: (payload: string) => invoke('snapshot_import', { payload }),
  openDataDir: () => invoke('open_data_dir'),
};
