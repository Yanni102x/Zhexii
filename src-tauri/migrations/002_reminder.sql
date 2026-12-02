-- =============================================================================
-- Version 2 —— 提醒触发记录
-- `reminder_fired_at` 只由后端调度器读写，不进前端模型：
-- 任务更新时若 reminder_at 变了，upsert 会把该字段清空，从而自动重新武装提醒。
-- =============================================================================

ALTER TABLE tasks ADD COLUMN reminder_fired_at TEXT;

CREATE INDEX idx_tasks_reminder ON tasks (reminder_fired_at, reminder_at);
