-- =============================================================================
-- Version 3 —— 附件（对应 To Do 的「我的文件」）
-- 文件本体放在数据目录的 files/ 下，库里只存相对文件名；
-- 删任务时靠外键 CASCADE 清记录，启动时再按记录把孤儿文件扫掉。
-- =============================================================================

CREATE TABLE attachments (
  id         TEXT PRIMARY KEY NOT NULL,
  task_id    TEXT NOT NULL REFERENCES tasks (id) ON DELETE CASCADE,
  name       TEXT NOT NULL,
  size       INTEGER NOT NULL DEFAULT 0,
  rel_path   TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX idx_attachments_task ON attachments (task_id);
