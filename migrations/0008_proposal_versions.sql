-- Version history.
-- Append-only: one full snapshot per saved version, never updated or deleted. Older edits made before this table
-- existed keep their who/when/which-fields record in proposal_events; their content was never stored.
CREATE TABLE IF NOT EXISTS proposal_versions (
  id TEXT PRIMARY KEY,
  proposal_id TEXT NOT NULL REFERENCES proposals(id),
  version INTEGER NOT NULL,
  actor_user_id TEXT,
  reason TEXT NOT NULL,             -- created | updated | backfill
  company_name TEXT NOT NULL,
  status TEXT NOT NULL,
  data_json TEXT NOT NULL,
  fields_json TEXT NOT NULL,
  sections_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (proposal_id, version)
);
CREATE INDEX IF NOT EXISTS idx_versions_proposal ON proposal_versions(proposal_id, version);

-- Backfill: the current content of every proposal becomes its saved copy of its current version.
INSERT OR IGNORE INTO proposal_versions (id, proposal_id, version, actor_user_id, reason, company_name, status, data_json, fields_json, sections_json, created_at)
SELECT 'pver_' || lower(hex(randomblob(16))), p.id, p.version, NULL, 'backfill', p.company_name, p.status, p.data_json, p.fields_json, p.sections_json, p.updated_at
FROM proposals p;
