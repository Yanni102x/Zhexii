-- =============================================================================
-- Version 5: durable third-party reminder delivery queue.
-- This table is local-only and is intentionally omitted from snapshots and sync.
-- =============================================================================
CREATE TABLE reminder_deliveries (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    task_id TEXT NOT NULL,
    reminder_at TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending', 'accepted', 'failed', 'cancelled')),
    attempts INTEGER NOT NULL DEFAULT 0,
    next_attempt_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
    accepted_at TEXT,
    last_error TEXT,
    UNIQUE (task_id, reminder_at)
);

CREATE INDEX idx_reminder_deliveries_pending
    ON reminder_deliveries (status, next_attempt_at, id);
