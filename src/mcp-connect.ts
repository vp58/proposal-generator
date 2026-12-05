// Connect MCP ("On the dashboard, there should also be a Connect MCP button at the top, and it
// should allow anybody to connect their own Claude or MCP to the proposal generator too").
//
// Two ways in, both tied to one person on the dashboard allowlist, never a shared secret:
// 1. OAuth 2.1 (Claude web and desktop custom connectors, Claude Code /mcp, any OAuth MCP client). Discovery at
//    /.well-known/oauth-protected-resource and /.well-known/oauth-authorization-server, dynamic client
//    registration, PKCE S256 only. The person signs in with the same email plus Slack code as the dashboard,
//    then approves the client. The access token is a personal API key in api_keys (label "mcp-oauth: ...").
// 2. A personal key made on the dashboard (label "mcp-key: personal"), for clients that take a header.
// Keys with an "mcp-" label stop working as soon as the email leaves the allowlist (checked in requireActor).
import type { Env } from "./index";
import { FAVICON_LINKS } from "./og";
import { isAllowedEmail, sessionEmail, loginPage, BASE_CSS, AUTH_CSS, BRAND_MARK } from "./dashboard";

const CODE_MINUTES = 10;

function base(env: Env): string {
  return (env.APP_BASE_URL || "https://proposals.example.com").replace(/\/+$/, "");
}
function hexOf(buf: ArrayBuffer): string {
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
async function sha(value: string): Promise<string> {
  return hexOf(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)));
}
function b64url(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
function randomToken(prefix: string): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return `${prefix}${b64url(bytes)}`;
}
function rid(prefix: string): string {
  return `${prefix}_${crypto.randomUUID().replace(/-/g, "")}`;
}
function esc(s: unknown): string {
  return String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c] as string));
}
const CORS = { "access-control-allow-origin": "*", "access-control-allow-headers": "authorization, content-type, mcp-protocol-version", "access-control-allow-methods": "GET, POST, OPTIONS" };
function jres(data: unknown, status = 200, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...CORS, ...extra } });
}
function hres(body: string, status = 200, extra: Record<string, string> = {}): Response {
  return new Response(body, { status, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "x-robots-tag": "noindex, nofollow", "x-frame-options": "DENY", ...extra } });
}
function oauthError(error: string, description: string, status = 400): Response {
  return jres({ error, error_description: description }, status);
}

// 401 for /mcp, pointing OAuth clients at the protected resource metadata (MCP authorization spec).
export function mcpUnauthorized(env: Env, message: string): Response {
  return jres({ error: "unauthorized", message }, 401, {
    "www-authenticate": `Bearer realm="proposal-generator", resource_metadata="${base(env)}/.well-known/oauth-protected-resource"`
  });
}

function resourceMetadata(env: Env): Record<string, unknown> {
  return {
    resource: `${base(env)}/mcp`,
    authorization_servers: [base(env)],
    bearer_methods_supported: ["header"],
    resource_name: "Acme Proposal Generator",
    resource_documentation: `${base(env)}/dashboard`
  };
}
function serverMetadata(env: Env): Record<string, unknown> {
  const b = base(env);
  return {
    issuer: b,
    authorization_endpoint: `${b}/oauth/authorize`,
    token_endpoint: `${b}/oauth/token`,
    registration_endpoint: `${b}/oauth/register`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none"],
    scopes_supported: ["proposals"]
  };
}

// Only https callbacks, or loopback http for desktop and CLI clients (Claude Code listens on localhost).
function okRedirect(uri: string): boolean {
  try {
    const u = new URL(uri);
    if (u.hash) return false;
    if (u.protocol === "https:") return true;
    if (u.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname)) return true;
    return false;
  } catch {
    return false;
  }
}

async function register(request: Request, env: Env): Promise<Response> {
  const body = await request.json().catch(() => null) as Record<string, unknown> | null;
  if (!body) return oauthError("invalid_client_metadata", "JSON body required");
  const uris = Array.isArray(body.redirect_uris) ? body.redirect_uris.map(String).slice(0, 10) : [];
  if (!uris.length || !uris.every(okRedirect)) return oauthError("invalid_redirect_uri", "redirect_uris must be https or loopback http");
  const name = String(body.client_name || "MCP client").replace(/[\u0000-\u001f]/g, "").slice(0, 80);
  const clientId = rid("mcpc");
  await env.DB.prepare("INSERT INTO oauth_clients (client_id, client_name, redirect_uris_json, created_at) VALUES (?, ?, ?, ?)")
    .bind(clientId, name, JSON.stringify(uris), new Date().toISOString()).run();
  return jres({
    client_id: clientId, client_id_issued_at: Math.floor(Date.now() / 1000), client_name: name, redirect_uris: uris,
    grant_types: ["authorization_code"], response_types: ["code"], token_endpoint_auth_method: "none"
  }, 201);
}

interface AuthParams { clientId: string; redirectUri: string; state: string; challenge: string; clientName: string }

async function readAuthParams(env: Env, p: URLSearchParams): Promise<AuthParams | Response> {
  const clientId = p.get("client_id") || "";
  const redirectUri = p.get("redirect_uri") || "";
  const client = clientId ? await env.DB.prepare("SELECT * FROM oauth_clients WHERE client_id = ?").bind(clientId).first<Record<string, string>>() : null;
  if (!client) return hres(simplePage("Unknown app", "This connection request is not valid. Start again from your MCP client."), 400);
  const uris = JSON.parse(client.redirect_uris_json || "[]") as string[];
  if (!uris.includes(redirectUri)) return hres(simplePage("Wrong callback", "This connection request is not valid. Start again from your MCP client."), 400);
  const back = (error: string, description: string) => {
    const u = new URL(redirectUri);
    u.searchParams.set("error", error);
    u.searchParams.set("error_description", description);
    if (p.get("state")) u.searchParams.set("state", p.get("state") as string);
    return Response.redirect(u.toString(), 302);
  };
  if ((p.get("response_type") || "") !== "code") return back("unsupported_response_type", "response_type must be code");
  const challenge = p.get("code_challenge") || "";
  if (!challenge || (p.get("code_challenge_method") || "") !== "S256") return back("invalid_request", "PKCE S256 is required");
  return { clientId, redirectUri, state: p.get("state") || "", challenge, clientName: client.client_name || "MCP client" };
}

async function authorize(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const params = request.method === "POST" ? new URLSearchParams(await request.text()) : url.searchParams;
  const ap = await readAuthParams(env, params);
  if (ap instanceof Response) return ap;
  const email = await sessionEmail(request, env);
  if (!email) {
    return hres(loginPage({ title: "Connect your MCP client", sub: `Sign in to let ${ap.clientName} use the Acme proposal generator. Enter your work email. We send a sign-in code to your Slack DMs.` }));
  }
  if (request.method === "GET") return hres(consentPage(ap, email, url.search));
  if (params.get("decision") !== "allow") {
    const u = new URL(ap.redirectUri);
    u.searchParams.set("error", "access_denied");
    if (ap.state) u.searchParams.set("state", ap.state);
    return Response.redirect(u.toString(), 302);
  }
  const code = randomToken("psc_");
  await env.DB.prepare("DELETE FROM oauth_codes WHERE expires_at < ?").bind(new Date().toISOString()).run();
  await env.DB.prepare("INSERT INTO oauth_codes (code_hash, client_id, redirect_uri, code_challenge, email, expires_at) VALUES (?, ?, ?, ?, ?, ?)")
    .bind(await sha(code), ap.clientId, ap.redirectUri, ap.challenge, email, new Date(Date.now() + CODE_MINUTES * 60 * 1000).toISOString()).run();
  const u = new URL(ap.redirectUri);
  u.searchParams.set("code", code);
  if (ap.state) u.searchParams.set("state", ap.state);
  return Response.redirect(u.toString(), 302);
}

// Users keep their existing role. A new person joins as a rep, so they can only change their own proposals.
async function ensureUser(env: Env, email: string): Promise<string> {
  await env.DB.prepare("INSERT INTO users (id, email, name, role, active, created_at) VALUES (?, ?, NULL, 'rep', 1, ?) ON CONFLICT(email) DO NOTHING")
    .bind(rid("usr"), email, new Date().toISOString()).run();
  const row = await env.DB.prepare("SELECT id, active FROM users WHERE email = ?").bind(email).first<{ id: string; active: number }>();
  if (!row || Number(row.active) !== 1) throw Object.assign(new Error("account inactive"), { status: 403 });
  return row.id;
}

async function issueKey(env: Env, email: string, label: string): Promise<string> {
  const userId = await ensureUser(env, email);
  const raw = randomToken("psprop_");
  await env.DB.prepare("INSERT INTO api_keys (id, user_id, key_hash, prefix, label, scopes_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .bind(rid("key"), userId, await sha(raw), raw.slice(0, 14), label.slice(0, 120), JSON.stringify(["mcp"]), new Date().toISOString()).run();
  return raw;
}

async function token(request: Request, env: Env): Promise<Response> {
  const ct = request.headers.get("content-type") || "";
  const p = ct.includes("application/json")
    ? new URLSearchParams(Object.entries((await request.json().catch(() => ({}))) as Record<string, string>).map(([k, v]) => [k, String(v)]))
    : new URLSearchParams(await request.text());
  if (p.get("grant_type") !== "authorization_code") return oauthError("unsupported_grant_type", "only authorization_code is supported");
  const code = p.get("code") || "";
  const verifier = p.get("code_verifier") || "";
  if (!code || !verifier) return oauthError("invalid_request", "code and code_verifier are required");
  const codeHash = await sha(code);
  const row = await env.DB.prepare("SELECT * FROM oauth_codes WHERE code_hash = ?").bind(codeHash).first<Record<string, string>>();
  await env.DB.prepare("DELETE FROM oauth_codes WHERE code_hash = ?").bind(codeHash).run();
  if (!row || Date.parse(row.expires_at) < Date.now()) return oauthError("invalid_grant", "code is invalid or expired");
  if (p.get("client_id") && p.get("client_id") !== row.client_id) return oauthError("invalid_grant", "client_id does not match");
  if (p.get("redirect_uri") && p.get("redirect_uri") !== row.redirect_uri) return oauthError("invalid_grant", "redirect_uri does not match");
  const challenge = b64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))));
  if (challenge !== row.code_challenge) return oauthError("invalid_grant", "PKCE check failed");
  if (!(await isAllowedEmail(env, row.email))) return oauthError("invalid_grant", "this email no longer has access");
  const client = await env.DB.prepare("SELECT client_name FROM oauth_clients WHERE client_id = ?").bind(row.client_id).first<{ client_name: string }>();
  const raw = await issueKey(env, row.email, `mcp-oauth: ${client?.client_name || "MCP client"}`);
  return jres({ access_token: raw, token_type: "Bearer", scope: "proposals" });
}

// Dashboard side: list, create and revoke your own MCP connections.
async function myKeys(env: Env, email: string): Promise<unknown[]> {
  const { results } = await env.DB.prepare(
    `SELECT k.id, k.prefix, k.label, k.created_at, k.last_used_at FROM api_keys k JOIN users u ON u.id = k.user_id
     WHERE u.email = ? AND k.revoked_at IS NULL AND k.label LIKE 'mcp-%' ORDER BY k.created_at DESC LIMIT 50`
  ).bind(email).all<Record<string, unknown>>();
  return results.map((r) => ({ ...r, label: String(r.label || "").replace(/^mcp-(oauth|key): /, "") }));
}

async function dashboardKeys(request: Request, env: Env, path: string): Promise<Response> {
  const email = await sessionEmail(request, env);
  if (!email) return jres({ error: "unauthorized" }, 401);
  if (request.method === "GET") return jres({ keys: await myKeys(env, email) });
  if (request.method !== "POST" || !(request.headers.get("content-type") || "").includes("application/json")) return jres({ error: "bad_request" }, 400);
  const body = await request.json().catch(() => ({})) as Record<string, unknown>;
  if (path.endsWith("/revoke")) {
    const keyId = String(body.id || "");
    await env.DB.prepare(
      `UPDATE api_keys SET revoked_at = ? WHERE id = ? AND label LIKE 'mcp-%' AND user_id = (SELECT id FROM users WHERE email = ?)`
    ).bind(new Date().toISOString(), keyId, email).run();
    return jres({ ok: true, keys: await myKeys(env, email) });
  }
  const name = String(body.name || "Personal key").replace(/[\u0000-\u001f]/g, "").slice(0, 60) || "Personal key";
  const raw = await issueKey(env, email, `mcp-key: ${name}`);
  return jres({ api_key: raw, mcp_url: `${base(env)}/mcp`, keys: await myKeys(env, email) }, 201);
}

export async function handleMcpConnect(request: Request, env: Env, path: string): Promise<Response | null> {
  if (path === "/.well-known/oauth-protected-resource" || path === "/.well-known/oauth-protected-resource/mcp") {
    return jres(resourceMetadata(env));
  }
  if (path === "/.well-known/oauth-authorization-server" || path === "/.well-known/oauth-authorization-server/mcp" || path === "/.well-known/openid-configuration") {
    return jres(serverMetadata(env));
  }
  if (path === "/oauth/register" && request.method === "POST") return register(request, env);
  if (path === "/oauth/authorize" && (request.method === "GET" || request.method === "POST")) return authorize(request, env);
  if (path === "/oauth/token" && request.method === "POST") return token(request, env);
  if (path === "/dashboard/api/mcp-keys" || path === "/dashboard/api/mcp-keys/revoke") return dashboardKeys(request, env, path);
  return null;
}

// Same tokens and card layout as the dashboard sign-in page, light and dark.
const PAGE_CSS = `${BASE_CSS}${AUTH_CSS}
.card{max-width:440px}.card ul{margin:0 0 24px;padding-left:18px;color:var(--text2)}.card li{margin:4px 0}
.row{display:flex;gap:8px}.card form .row .btn{flex:1;width:auto;height:40px;margin-top:0}
.who{font-size:13px;line-height:18px;color:var(--muted);margin-top:16px}`;

function simplePage(title: string, msg: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light dark"><title>${esc(title)}</title>${FAVICON_LINKS}<style>${PAGE_CSS}</style></head>
<body><div class="wrap"><div class="brand">${BRAND_MARK}Acme · Proposals</div><div class="card"><h1>${esc(title)}</h1><p>${esc(msg)}</p></div></div></body></html>`;
}

function consentPage(ap: AuthParams, email: string, search: string): string {
  let host = "";
  try { host = new URL(ap.redirectUri).host; } catch { host = ""; }
  const hidden = [...new URLSearchParams(search).entries()].map(([k, v]) => `<input type="hidden" name="${esc(k)}" value="${esc(v)}">`).join("");
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow"><title>Connect ${esc(ap.clientName)}</title>${FAVICON_LINKS}<style>${PAGE_CSS}</style></head>
<body><div class="wrap"><div class="brand">${BRAND_MARK}Acme · Proposals</div><div class="card">
<h1>Connect ${esc(ap.clientName)}</h1>
<p>${esc(ap.clientName)}${host ? ` (${esc(host)})` : ""} wants to use the proposal generator as <strong>${esc(email)}</strong>. It can:</p>
<ul><li>List proposals and read their status</li><li>Create draft proposals owned by you</li><li>Update and publish your own proposals</li></ul>
<form method="post" action="/oauth/authorize">${hidden}<div class="row">
<button class="btn" name="decision" value="deny" type="submit">Cancel</button>
<button class="btn btn-primary" name="decision" value="allow" type="submit">Allow</button></div></form>
<div class="who">Not you? <a href="/dashboard/logout">Sign out</a>. You can disconnect it any time from Connect MCP on the dashboard.</div>
</div></div></body></html>`;
}
