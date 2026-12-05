-- Dashboard access for every current Acme employee. Caches the daily Slack check
-- that the address belongs to an active, full (non-guest, non-bot) member of the Acme Slack.
CREATE TABLE IF NOT EXISTS dashboard_staff (
  email TEXT PRIMARY KEY,
  active INTEGER NOT NULL,
  reason TEXT,
  checked_at TEXT NOT NULL
);
