/** 数据模型：字段名与 Rust 侧 serde(camelCase) 一一对应 */

export interface TaskList {
  id: string;
  name: string;
  emoji: string;
  color: string;
  groupId: string | null;
  isDefault: boolean;
  sortOrder: number;
  createdAt: string;
  updatedAt: string;
  deletedAt: string | null;
}

export interface ListGroup {
  id: string;
  name: string;
  sortOrder: number;
  collapsed: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface Task {
  id: string;
  listId: string;
  title: string;
  note: string;
  isImportant: boolean;
  /** YYYY-MM-DD */
  dueDate: string | null;
  /** YYYY-MM-DDTHH:mm（本地墙上时刻） */
  reminderAt: string | null;
  /** JSON 序列化的 RepeatRule */
  repeatRule: string | null;
  /** 加入「我的一天」的日期 YYYY-MM-DD */
  myDayDate: string | null;
  /** 「我的一天」内部排序，与清单内排序相互独立 */
  myDayOrder: number;
  completedAt: string | null;
  seriesId: string | null;
  sortOrder: number;
  flagSource: string | null;
  createdAt: string;
  updatedAt: string;
  deletedAt: string | null;
}

export interface Step {
  id: string;
  taskId: string;
  title: string;
  completedAt: string | null;
  sortOrder: number;
  createdAt: string;
}

export interface Attachment {
  id: string;
  taskId: string;
  /** 原始文件名 */
  name: string;
  /** 字节数 */
  size: number;
  /** 数据目录 files/ 下的文件名 */
  relPath: string;
  createdAt: string;
}

export interface Bootstrap {
  schemaVersion: number;
  dbPath: string;
  lists: TaskList[];
  groups: ListGroup[];
  tasks: Task[];
  steps: Step[];
  attachments: Attachment[];
  settings: Record<string, string>;
}

export type RepeatKind = 'daily' | 'weekdays' | 'weekly' | 'monthly' | 'yearly' | 'custom';

export interface RepeatRule {
  kind: RepeatKind;
  /** 每隔 N 个周期（daily/weekly/monthly/yearly） */
  interval: number;
  /** 每周几，0=周日 … 6=周六；weekly/custom 用 */
  weekdays?: number[];
  /** YYYY-MM-DD，null 表示一直重复 */
  endDate?: string | null;
}

export type View =
  | { kind: 'myday' }
  | { kind: 'important' }
  | { kind: 'planned' }
  | { kind: 'list'; listId: string }
  | { kind: 'search'; query: string };

/** 清单可选的主题色（存色名，不存 hex，方便换主题） */
export const LIST_COLORS = [
  'red',
  'orange',
  'amber',
  'olive',
  'green',
  'teal',
  'blue',
  'indigo',
  'violet',
  'magenta',
  'slate',
] as const;

export const LIST_COLOR_HEX: Record<string, string> = {
  red: '#c1281f',
  orange: '#c9622a',
  amber: '#c29118',
  olive: '#7c8a2e',
  green: '#3f7c46',
  teal: '#2c7f7a',
  blue: '#2f6fb0',
  indigo: '#4b5aa8',
  violet: '#77529b',
  magenta: '#a8467c',
  slate: '#66666f',
};
