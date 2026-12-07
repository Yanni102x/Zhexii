-- =============================================================================
-- Version 6: one durable delivery per reminder and notification channel.
-- Legacy rows are assigned once by the native worker to the previous/current
-- enabled account; enabling another channel never expands existing reminders.
-- =============================================================================
BEGIN IMMEDIATE;

ALTER TABLE reminder_deliveries RENAME TO reminder_deliveries_legacy;
DROP INDEX idx_reminder_deliveries_pending;

CREATE TABLE reminder_deliveries (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    task_id TEXT NOT NULL,
    reminder_at TEXT NOT NULL,
    channel TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending', 'accepted', 'failed', 'cancelled')),
    attempts INTEGER NOT NULL DEFAULT 0,
    next_attempt_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
    accepted_at TEXT,
    last_error TEXT,
    UNIQUE (task_id, reminder_at, channel)
);

INSERT INTO reminder_deliveries
    (id, task_id, reminder_at, channel, status, attempts, next_attempt_at,
     created_at, accepted_at, last_error)
SELECT id, task_id, reminder_at, '', status, attempts, next_attempt_at,
       created_at, accepted_at, last_error
FROM reminder_deliveries_legacy;

DROP TABLE reminder_deliveries_legacy;
CREATE INDEX idx_reminder_deliveries_pending
    ON reminder_deliveries (channel, status, next_attempt_at, id);

COMMIT;
