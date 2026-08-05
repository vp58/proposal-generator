-- Proposal image assets stored in D1 and served by the Worker.
-- Keeps the full designed proposal self-contained (no external image host).
CREATE TABLE IF NOT EXISTS proposal_assets (
  id TEXT PRIMARY KEY,
  proposal_id TEXT NOT NULL REFERENCES proposals(id),
  slug TEXT NOT NULL,
  name TEXT NOT NULL,
  content_type TEXT NOT NULL DEFAULT 'image/jpeg',
  bytes_b64 TEXT NOT NULL,
  width INTEGER,
  height INTEGER,
  sha256 TEXT,
  created_at TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_proposal_assets_slug_name ON proposal_assets(slug, name);
CREATE INDEX IF NOT EXISTS idx_proposal_assets_proposal ON proposal_assets(proposal_id);
