-- Proposal view tracking and dashboard sign-in ("track when somebody has viewed a proposal
-- and how many times it was viewed"; dashboard gated to an email allowlist).
CREATE TABLE IF NOT EXISTS proposal_views (
  id TEXT PRIMARY KEY,
  proposal_id TEXT NOT NULL REFERENCES proposals(id),
  kind TEXT NOT NULL,              -- public | signed | draft
  viewed_at TEXT NOT NULL,
  visitor_hash TEXT,               -- sha256 of ip + user agent, never the raw IP
  country TEXT,
  city TEXT,
  device TEXT,                     -- desktop | mobile | tablet
  referer_host TEXT,
  is_bot INTEGER NOT NULL DEFAULT 0,
  is_internal INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_views_proposal ON proposal_views(proposal_id, viewed_at);
CREATE INDEX IF NOT EXISTS idx_views_time ON proposal_views(viewed_at);

CREATE TABLE IF NOT EXISTS dashboard_codes (
  email TEXT PRIMARY KEY,
  code_hash TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  requests INTEGER NOT NULL DEFAULT 0,
  window_start TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS dashboard_logins (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL,
  event TEXT NOT NULL,             -- code_requested | denied | signed_in | bad_code
  ip_hash TEXT,
  created_at TEXT NOT NULL
);
