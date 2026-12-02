-- =============================================================================
-- Version 4 —— 附件也支持软删除
-- 同步时靠墓碑把「某台设备移除了附件」传播出去；否则另一端会把它当成新增再拉回来。
-- =============================================================================

ALTER TABLE attachments ADD COLUMN deleted_at TEXT;

CREATE INDEX idx_attachments_alive ON attachments (deleted_at, task_id);
