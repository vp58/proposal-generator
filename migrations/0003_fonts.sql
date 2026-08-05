-- Self-hosted brand fonts (woff2), served by the Worker at /font/{name}.
-- Keeps typography honest and self-contained: no third-party font CDN at runtime.
CREATE TABLE IF NOT EXISTS fonts (
  name TEXT PRIMARY KEY,
  bytes_b64 TEXT NOT NULL,
  created_at TEXT NOT NULL
);
