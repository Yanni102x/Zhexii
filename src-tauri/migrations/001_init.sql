-- =============================================================================
-- Version 1 —— 初始 schema
-- 原则：
--   * 时间分为两类：`*_at` 是 UTC 瞬时（ISO-8601 + Z）；`due_date`/`reminder_at`
--     是**墙上时间**（本地日期与时刻），由前端按用户时区解释。
--   * 排序统一用 REAL 的 sort_order（分数排序），插入/拖动只改一行。
--   * 删除一律软删（deleted_at），30 天后由启动任务物理清理，顺带得到撤销能力。
-- =============================================================================

CREATE TABLE list_groups (
  id         TEXT PRIMARY KEY NOT NULL,
  name       TEXT NOT NULL DEFAULT '',
  sort_order REAL NOT NULL DEFAULT 0,
  collapsed  INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE lists (
  id         TEXT PRIMARY KEY NOT NULL,
  name       TEXT NOT NULL DEFAULT '',
  emoji      TEXT NOT NULL DEFAULT '',
  color      TEXT NOT NULL DEFAULT 'slate',
  group_id   TEXT REFERENCES list_groups (id) ON DELETE SET NULL,
  is_default INTEGER NOT NULL DEFAULT 0,
  sort_order REAL NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  deleted_at TEXT
);

CREATE INDEX idx_lists_order ON lists (deleted_at, sort_order);

CREATE TABLE tasks (
  id           TEXT PRIMARY KEY NOT NULL,
  list_id      TEXT NOT NULL REFERENCES lists (id) ON DELETE CASCADE,
  title        TEXT NOT NULL DEFAULT '',
  note         TEXT NOT NULL DEFAULT '',
  is_important INTEGER NOT NULL DEFAULT 0,
  due_date     TEXT,
  reminder_at  TEXT,
  repeat_rule  TEXT,
  my_day_date  TEXT,
  my_day_order REAL NOT NULL DEFAULT 0,
  completed_at TEXT,
  series_id    TEXT,
  sort_order   REAL NOT NULL DEFAULT 0,
  flag_source  TEXT,
  created_at   TEXT NOT NULL,
  updated_at   TEXT NOT NULL,
  deleted_at   TEXT
);

CREATE INDEX idx_tasks_list ON tasks (list_id, deleted_at, completed_at, sort_order);
CREATE INDEX idx_tasks_due ON tasks (due_date);
CREATE INDEX idx_tasks_myday ON tasks (my_day_date);
CREATE INDEX idx_tasks_completed ON tasks (completed_at);
CREATE INDEX idx_tasks_important ON tasks (is_important);

CREATE TABLE steps (
  id           TEXT PRIMARY KEY NOT NULL,
  task_id      TEXT NOT NULL REFERENCES tasks (id) ON DELETE CASCADE,
  title        TEXT NOT NULL DEFAULT '',
  completed_at TEXT,
  sort_order   REAL NOT NULL DEFAULT 0,
  created_at   TEXT NOT NULL
);

CREATE INDEX idx_steps_task ON steps (task_id, sort_order);

CREATE TABLE settings (
  key   TEXT PRIMARY KEY NOT NULL,
  value TEXT NOT NULL
);
