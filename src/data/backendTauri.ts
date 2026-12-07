import { invoke } from '@tauri-apps/api/core';
import type { Backend, CompletionResult } from './backend';
import type { Attachment, Bootstrap, ListGroup, Step, Task, TaskList } from './types';

export const tauriBackend: Backend = {
  kind: 'tauri',
  bootstrap: /* 调用 Rust 后端读取启动数据。 */ () => invoke<Bootstrap>('bootstrap'),
  taskPut: /* 将任务及旧快照交给 Rust 后端校验并保存。 */ (task: Task, previous?: Task) => invoke('task_put', { task, previous }),
  tasksPut: /* 将任务批次及旧快照交给 Rust 后端统一保存。 */ (tasks: Task[], previous?: Task[]) => invoke('tasks_put', { tasks, previous }),
  taskSetCompleted: /* 请求 Rust 后端切换完成状态并返回重复任务结果。 */ (id, completed, today) => invoke<CompletionResult>('task_set_completed', { id, completed, today }),
  taskDelete: /* 请求 Rust 后端软删除任务。 */ (id: string) => invoke('task_delete', { id }),
  taskRestore: /* 请求 Rust 后端恢复任务。 */ (id: string) => invoke('task_restore', { id }),
  listPut: /* 将清单及旧快照交给 Rust 后端校验并保存。 */ (list: TaskList, previous?: TaskList) => invoke('list_put', { list, previous }),
  listDelete: /* 请求 Rust 后端删除清单并处理其关联数据。 */ (id: string) => invoke('list_delete', { id }),
  listRestore: /* 请求 Rust 后端恢复清单。 */ (id: string) => invoke('list_restore', { id }),
  groupPut: /* 请求 Rust 后端保存分组。 */ (group: ListGroup) => invoke('group_put', { group }),
  groupDelete: /* 请求 Rust 后端删除分组并处理关联清单。 */ (id: string) => invoke('group_delete', { id }),
  stepsReplace: /* 请求 Rust 后端校验并替换任务步骤。 */ (taskId: string, steps: Step[]) => invoke('steps_replace', { taskId, steps }),
  addAttachment: /* 请求 Rust 后端导入附件并返回附件记录。 */ (taskId: string, src: string) => invoke<Attachment>('attachment_add', { taskId, src }),
  deleteAttachment: /* 请求 Rust 后端删除附件。 */ (id: string) => invoke('attachment_delete', { id }),
  openAttachment: /* 请求 Rust 后端打开附件。 */ (id: string) => invoke('attachment_open', { id }),
  revealAttachment: /* 请求 Rust 后端在文件管理器中定位附件。 */ (id: string) => invoke('attachment_reveal', { id }),
  settingsPut: /* 请求 Rust 后端持久化设置键值。 */ (key: string, value: string) => invoke('settings_put', { key, value }),
  snapshotExport: /* 请求 Rust 后端生成快照备份。 */ () => invoke<string>('snapshot_export'),
  snapshotImport: /* 将快照内容交给 Rust 后端验证并导入。 */ (payload: string) => invoke('snapshot_import', { payload }),
  openDataDir: /* 请求 Rust 后端打开应用数据目录。 */ () => invoke('open_data_dir'),
};
