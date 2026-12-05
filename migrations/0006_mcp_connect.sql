-- Connect MCP ("there should also be a Connect MCP button at the top, and it should allow
-- anybody to connect their own Claude or MCP to the proposal generator"). OAuth 2.1 with PKCE and dynamic client
-- registration for Claude and other MCP clients. Sign-in reuses the dashboard email allowlist and Slack code.
CREATE TABLE IF NOT EXISTS oauth_clients (
  client_id TEXT PRIMARY KEY,
  client_name TEXT,
  redirect_uris_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS oauth_codes (
  code_hash TEXT PRIMARY KEY,
  client_id TEXT NOT NULL,
  redirect_uri TEXT NOT NULL,
  code_challenge TEXT NOT NULL,
  email TEXT NOT NULL,
  expires_at TEXT NOT NULL
);
