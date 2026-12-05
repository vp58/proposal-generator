// Proposal dashboard: every proposal with status, days open, edits and views. Access: every
// current Acme employee ("Give all the current Acme employees' email
// addresses access"). Rule: an @example.com address that belongs to an active, full member of the Acme
// Slack (not deactivated, not a guest, not a bot). Former staff drop out when Slack deactivates them: the code DM
// refuses them, and open sessions are rechecked against Slack every 24 hours. Sign-in: enter your email, get a
// 6-digit code by Slack DM from the Acme n8n bot, enter the code. Session is an HMAC-signed HttpOnly
// cookie. Look and feel follows the Stripe dashboard.
import type { Env } from "./index";
import { PS_FAVICON_SVG, FAVICON_LINKS } from "./og";
import { TEAM_HEADSHOTS } from "./team-headshots";
import SYSTEM_DOC from "../docs/SYSTEM.md";
import REFERENCE_DOC from "../docs/REFERENCE.md";
import CHANGELOG_DOC from "../docs/CHANGELOG.md";

// The Documentation page shows the written guide, then the generated reference and the changelog, all bundled at
// build time from docs/ so the page always matches the deployed code.
const demote = (md: string, title: string) => md.replace(/^## /gm, "### ").replace(/^# .*$/m, `## ${title}`);
const FULL_DOC = `${SYSTEM_DOC}\n\n${demote(REFERENCE_DOC, "Generated reference")}\n\n${demote(CHANGELOG_DOC, "Documentation changelog")}`;

// Owner thumbnails: the same team headshots the proposal pages use, keyed by first name.
const OWNER_HEADSHOTS: Record<string, string> = Object.fromEntries(
  Object.entries(TEAM_HEADSHOTS).map(([slug, e]) => [e.name.normalize("NFD").replace(/[\u0300-\u036f]/g, "").split(" ")[0].toLowerCase(), `/team/${slug}.jpg`])
);

// The official Acme mark (same icon as the favicon), used in the top-left brand lockup.
export const BRAND_MARK = PS_FAVICON_SVG.replace("<svg ", '<svg class="mark" aria-hidden="true" focusable="false" ');

export interface DashboardHelpers {
  isTestProposal(companyName: string, fields: Record<string, unknown>): boolean;
  totalOf(sections: Record<string, unknown>): string;
  // Same publish path as the generator and proposal_publish (owner or admin only, every publish check runs).
  publish(email: string, proposalId: string): Promise<Record<string, unknown>>;
  renderVersionPage(v: { company_name: string; proposal_id: string; data: Record<string, unknown>; fields: Record<string, unknown>; sections: Record<string, unknown>; banner: string }): string;
}

// Staff domain. Extra non-domain addresses can come from the DASHBOARD_ALLOWED_EMAILS var; they still need an
// active full Slack account to receive a code.
const STAFF_RE = /^[^@\s]+@example\.com$/i;
const STAFF_RECHECK_HOURS = 24;
const STAFF_GRACE_DAYS = 3; // n8n or Slack outage: keep a session whose last good check is this recent
// Internal test runs that are not flagged is_test in the generator (audit 2026-12-04): signed by our own team or
// a placeholder address. The dashboard counts them as tests so pipeline numbers show real customers only.
const KNOWN_TEST_IDS = new Set<string>([
  // "prop_..." ids of internal test proposals that are not flagged is_test
]);
const TEST_SIGNER_RE = /@example\.com$|@example\.|\.example$|\+.*test/i;
const COOKIE = "ps_dash";
const SESSION_DAYS = 14;
const CODE_MINUTES = 10;

const BOT_RE = /bot|crawl|spider|slurp|preview|facebookexternalhit|whatsapp|telegram|discord|skype|headless|puppeteer|playwright|python|curl|wget|httpclient|okhttp|go-http|node-fetch|axios|undici|lighthouse|pingdom|uptime|monitor|google-?inspection|bingpreview|linkedin|embedly|iframely|outlook|microsoft office|validator|scanner|proofpoint|mimecast|barracuda|safelinks/i;

function extraEmails(env: Env): string[] {
  return (env.DASHBOARD_ALLOWED_EMAILS || "").split(/[\s,]+/).map((e) => e.trim().toLowerCase()).filter(Boolean);
}
// Address shape gate only. Whether the person is a current employee is decided by Slack (see staffActive).
function emailEligible(env: Env, email: string): boolean {
  return STAFF_RE.test(email) || extraEmails(env).includes(email);
}
function loginHook(env: Env): string {
  const hook = (env.N8N_PROPOSAL_WEBHOOK_URL || "").replace(/proposal-generator-events/, "proposal-dashboard-login");
  return hook && hook !== env.N8N_PROPOSAL_WEBHOOK_URL ? hook : "";
}
async function recordStaff(env: Env, email: string, active: boolean, reason: string): Promise<void> {
  await env.DB.prepare("INSERT INTO dashboard_staff (email, active, reason, checked_at) VALUES (?, ?, ?, ?) ON CONFLICT(email) DO UPDATE SET active = excluded.active, reason = excluded.reason, checked_at = excluded.checked_at")
    .bind(email, active ? 1 : 0, reason.slice(0, 200), new Date().toISOString()).run();
}
// True when the address is an active full member of the Acme Slack, checked at most once a day.
async function staffActive(env: Env, email: string): Promise<boolean> {
  const row = await env.DB.prepare("SELECT active, checked_at FROM dashboard_staff WHERE email = ?").bind(email).first<{ active: number; checked_at: string }>();
  const age = row ? Date.now() - Date.parse(row.checked_at) : Infinity;
  if (row && age < STAFF_RECHECK_HOURS * 3600 * 1000) return row.active === 1;
  const hook = loginHook(env);
  try {
    if (!hook) throw new Error("no hook");
    const res = await fetch(hook, { method: "POST", headers: { "content-type": "application/json", "x-proposal-token": env.N8N_SHARED_SECRET || "" }, body: JSON.stringify({ email, mode: "check" }) });
    const body = await res.json().catch(() => ({})) as { active?: boolean; reason?: string };
    if (!res.ok || typeof body.active !== "boolean") throw new Error(`check ${res.status}`);
    await recordStaff(env, email, body.active, body.reason || (body.active ? "active" : "inactive"));
    return body.active;
  } catch {
    // Could not reach Slack. Keep a recently confirmed employee signed in; fail closed otherwise.
    return !!row && row.active === 1 && age < STAFF_GRACE_DAYS * 86400 * 1000;
  }
}

async function hex(buf: ArrayBuffer): Promise<string> {
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
async function sha(value: string): Promise<string> {
  return hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)));
}
async function sign(secret: string, payload: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return hex(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(payload)));
}
function secretOf(env: Env): string {
  const s = env.DASHBOARD_SESSION_SECRET || "";
  if (s.length < 32) throw Object.assign(new Error("dashboard_not_configured"), { status: 503 });
  return s;
}
function cookieOf(request: Request, name: string): string {
  const raw = request.headers.get("cookie") || "";
  for (const part of raw.split(/;\s*/)) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i) === name) return decodeURIComponent(part.slice(i + 1));
  }
  return "";
}

// Used by Connect MCP: a personal MCP key works only while its email can still sign in to the dashboard.
export async function isAllowedEmail(env: Env, email: string): Promise<boolean> {
  const e = String(email || "").trim().toLowerCase();
  return emailEligible(env, e) && (await staffActive(env, e));
}

export async function sessionEmail(request: Request, env: Env): Promise<string | null> {
  const raw = cookieOf(request, COOKIE);
  if (!raw || !env.DASHBOARD_SESSION_SECRET) return null;
  const [email, exp, sig] = raw.split("|");
  if (!email || !exp || !sig) return null;
  if (Number(exp) < Date.now()) return null;
  const want = await sign(env.DASHBOARD_SESSION_SECRET, `${email}|${exp}`);
  if (want !== sig) return null;
  if (!emailEligible(env, email)) return null;
  if (!(await staffActive(env, email))) return null;
  return email;
}

function page(body: string, status = 200, extra: Record<string, string> = {}): Response {
  return new Response(body, {
    status,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "x-robots-tag": "noindex, nofollow",
      "x-frame-options": "DENY",
      "referrer-policy": "same-origin",
      ...extra
    }
  });
}
function jsonRes(data: unknown, status = 200, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...extra } });
}

async function logLogin(env: Env, request: Request, email: string, event: string): Promise<void> {
  const ip = request.headers.get("cf-connecting-ip") || "";
  await env.DB.prepare("INSERT INTO dashboard_logins (id, email, event, ip_hash, created_at) VALUES (?, ?, ?, ?, ?)")
    .bind(`dl_${crypto.randomUUID().replace(/-/g, "")}`, email.slice(0, 254), event, ip ? (await sha(ip)).slice(0, 16) : null, new Date().toISOString()).run();
}

// Step 1: email in. Same answer whether or not the address is allowed, so the form never reveals the list.
async function requestCode(request: Request, env: Env): Promise<Response> {
  const body = await request.json().catch(() => ({})) as Record<string, unknown>;
  const email = String(body.email || "").trim().toLowerCase().slice(0, 254);
  const generic = { ok: true, message: "If that address has access, a 6-digit code is on its way to your Slack DMs." };
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return jsonRes({ ok: false, message: "Enter a valid email address." }, 400);
  if (!emailEligible(env, email)) { await logLogin(env, request, email, "denied"); return jsonRes(generic); }
  const now = Date.now();
  const row = await env.DB.prepare("SELECT * FROM dashboard_codes WHERE email = ?").bind(email).first<Record<string, string | number>>();
  const windowStart = row && now - Date.parse(String(row.window_start)) < 60 * 60 * 1000 ? String(row.window_start) : new Date(now).toISOString();
  const requests = row && windowStart === String(row.window_start) ? Number(row.requests) + 1 : 1;
  if (requests > 5) return jsonRes({ ok: false, message: "Too many codes requested. Try again in an hour." }, 429);
  const n = new Uint32Array(1); crypto.getRandomValues(n);
  const code = String(n[0] % 1000000).padStart(6, "0");
  const codeHash = await sign(secretOf(env), `${email}|${code}`);
  await env.DB.prepare("INSERT INTO dashboard_codes (email, code_hash, expires_at, attempts, requests, window_start) VALUES (?, ?, ?, 0, ?, ?) ON CONFLICT(email) DO UPDATE SET code_hash = excluded.code_hash, expires_at = excluded.expires_at, attempts = 0, requests = excluded.requests, window_start = excluded.window_start")
    .bind(email, codeHash, new Date(now + CODE_MINUTES * 60 * 1000).toISOString(), requests, windowStart).run();
  const hook = loginHook(env);
  if (!hook) return jsonRes({ ok: false, message: "Sign-in is not set up yet." }, 503);
  const payload = JSON.stringify({ email, code, minutes: CODE_MINUTES, url: `${env.APP_BASE_URL}/dashboard` });
  const res = await fetch(hook, { method: "POST", headers: { "content-type": "application/json", "x-proposal-token": env.N8N_SHARED_SECRET || "" }, body: payload });
  // n8n answers 200 {sent:true} for an active full Slack member, 200 {sent:false} for anyone else (former staff,
  // guests, bots, no Slack account). Both get the same generic message so the form never reveals who has access.
  type LoginAnswer = { sent?: boolean; reason?: string };
  const sent: LoginAnswer = res.ok ? ((await res.clone().json().catch(() => ({}))) as LoginAnswer) : {};
  if (res.ok && sent.sent === false) {
    await recordStaff(env, email, false, sent.reason || "not_active_staff");
    await logLogin(env, request, email, "denied_not_staff");
    return jsonRes(generic);
  }
  if (!res.ok) {
    await logLogin(env, request, email, `code_failed_${res.status}`);
    return jsonRes({ ok: false, message: "We could not send your code to Slack. Try again in a minute." }, 502);
  }
  await logLogin(env, request, email, "code_requested");
  return jsonRes(generic);
}

// Step 2: code in, cookie out.
async function verifyCode(request: Request, env: Env): Promise<Response> {
  const body = await request.json().catch(() => ({})) as Record<string, unknown>;
  const email = String(body.email || "").trim().toLowerCase().slice(0, 254);
  const code = String(body.code || "").replace(/\D/g, "").slice(0, 6);
  const bad = jsonRes({ ok: false, message: "That code is wrong or expired." }, 401);
  if (!emailEligible(env, email) || code.length !== 6) return bad;
  const row = await env.DB.prepare("SELECT * FROM dashboard_codes WHERE email = ?").bind(email).first<Record<string, string | number>>();
  if (!row || Date.parse(String(row.expires_at)) < Date.now() || Number(row.attempts) >= 5) return bad;
  const want = await sign(secretOf(env), `${email}|${code}`);
  if (want !== row.code_hash) {
    await env.DB.prepare("UPDATE dashboard_codes SET attempts = attempts + 1 WHERE email = ?").bind(email).run();
    await logLogin(env, request, email, "bad_code");
    return bad;
  }
  await env.DB.prepare("UPDATE dashboard_codes SET expires_at = ? WHERE email = ?").bind(new Date(0).toISOString(), email).run();
  const exp = Date.now() + SESSION_DAYS * 24 * 60 * 60 * 1000;
  const value = `${email}|${exp}|${await sign(secretOf(env), `${email}|${exp}`)}`;
  await recordStaff(env, email, true, "code_delivered_by_slack_dm");
  await logLogin(env, request, email, "signed_in");
  return jsonRes({ ok: true }, 200, { "set-cookie": `${COOKIE}=${encodeURIComponent(value)}; Path=/; Max-Age=${SESSION_DAYS * 86400}; HttpOnly; Secure; SameSite=Lax` });
}

// View tracking: one row per page load of a public or signed proposal. Bots and link previews are flagged, and
// loads by a signed-in dashboard user are flagged internal, so the dashboard counts customer views only.
export function newViewId(): string { return `pv_${crypto.randomUUID().replace(/-/g, "")}`; }

// Page beacon: the customer page reports active seconds, deepest scroll and the deepest section reached.
// Only grows the numbers of an existing row, so a forged beacon can never add or remove a view.
export async function recordViewPing(request: Request, env: Env): Promise<Response> {
  try {
    const b = await request.json().catch(() => ({})) as Record<string, unknown>;
    const id = String(b.v || "");
    if (!/^pv_[0-9a-f]{32}$/.test(id)) return new Response(null, { status: 204 });
    const secs = Math.max(0, Math.min(14400, Math.round(Number(b.s) || 0)));
    const pct = Math.max(0, Math.min(100, Math.round(Number(b.p) || 0)));
    const sec = typeof b.h === "string" ? b.h.slice(0, 80) : null;
    const heat = cleanHeat(b.hm);
    const t = viewTimes(b);
    await env.DB.prepare("UPDATE proposal_views SET seconds = MAX(COALESCE(seconds, 0), ?), scroll_pct = MAX(COALESCE(scroll_pct, 0), ?), last_section = CASE WHEN ? > COALESCE(scroll_pct, -1) AND ? IS NOT NULL THEN ? ELSE last_section END, heat_json = COALESCE(?, heat_json), open_seconds = MAX(COALESCE(open_seconds, 0), ?), idle_seconds = MAX(COALESCE(idle_seconds, 0), ?), scroll_px = MAX(COALESCE(scroll_px, 0), ?), scroll_ups = MAX(COALESCE(scroll_ups, 0), ?), page_px = COALESCE(?, page_px), screen_px = COALESCE(?, screen_px) WHERE id = ? AND viewed_at > ?")
      .bind(secs, pct, pct, sec, sec, heat, t.open, t.idle, t.scroll, t.ups, t.page, t.screen, id, new Date(Date.now() - 6 * 3600 * 1000).toISOString()).run();
  } catch { /* never fail the page */ }
  return new Response(null, { status: 204 });
}

// View time and scroll length.
// Clamped like everything else from the beacon. Open time is capped at 4 hours, scroll distance at 2,000,000 px.
export function viewTimes(b: Record<string, unknown>): { open: number; idle: number; scroll: number; ups: number; page: number | null; screen: number | null } {
  const n = (v: unknown, hi: number) => Math.max(0, Math.min(hi, Math.round(Number(v) || 0)));
  const ph = n(b.ph, 200000), vh = n(b.vh, 5000);
  return { open: n(b.o, 14400), idle: n(b.i, 14400), scroll: n(b.sd, 2000000), ups: n(b.su, 10000), page: ph >= 200 ? ph : null, screen: vh >= 200 ? vh : null };
}

// Heatmap payload from the page beacon (2026-12-05). The beacon always sends its full running state, so the latest
// ping replaces the stored copy. Everything is clamped: numbers only, capped lengths, nothing else kept.
export function cleanHeat(x: unknown): string | null {
  if (!x || typeof x !== "object") return null;
  const o = x as Record<string, unknown>;
  const n = (v: unknown, lo: number, hi: number) => Math.max(lo, Math.min(hi, Math.round(Number(v) || 0)));
  const w = n(o.w, 0, 5000), vh = n(o.vh, 0, 5000), H = n(o.H, 0, 200000);
  if (w < 200 || vh < 200 || H < 200) return null;
  const pts = (a: unknown, cap: number, wmax: number) => (Array.isArray(a) ? a.slice(0, cap) : [])
    .filter((p) => Array.isArray(p) && p.length >= 2)
    .map((p) => [n(p[0], 0, w), n(p[1], 0, H), n(p[2], 0, wmax)]);
  const m = pts(o.m, 2500, 100000).filter((p) => p[2] > 0);
  const c = pts(o.c, 400, 1);
  const d = (Array.isArray(o.d) ? o.d.slice(0, 50) : []).map((v) => n(v, 0, 86400));
  if (!m.length && !c.length && !d.some((v) => v > 0)) return null;
  return JSON.stringify({ w, vh, H, m, c, d });
}

export function parseUa(ua: string): { os: string | null; browser: string | null } {
  const m = (re: RegExp) => ua.match(re);
  let os: string | null = null;
  let v: RegExpMatchArray | null;
  if ((v = m(/iPhone OS (\d+)[_.](\d+)/)) || (v = m(/CPU OS (\d+)[_.](\d+)/))) os = `${/iPad/.test(ua) ? "iPadOS" : "iOS"} ${v[1]}.${v[2]}`;
  else if ((v = m(/Android (\d+(?:\.\d+)?)/))) os = `Android ${v[1]}`;
  else if ((v = m(/Windows NT (\d+\.\d+)/))) os = `Windows ${({ "10.0": "10/11", "6.3": "8.1", "6.2": "8", "6.1": "7" } as Record<string, string>)[v[1]] || v[1]}`;
  else if ((v = m(/Mac OS X (\d+)[_.](\d+)/))) os = `macOS ${v[1]}.${v[2]}`;
  else if (/CrOS/.test(ua)) os = "ChromeOS";
  else if (/Linux/.test(ua)) os = "Linux";
  let browser: string | null = null;
  const b: [RegExp, string][] = [[/Edg(?:e|A|iOS)?\/(\d+)/, "Edge"], [/OPR\/(\d+)/, "Opera"], [/SamsungBrowser\/(\d+)/, "Samsung Internet"], [/FxiOS\/(\d+)/, "Firefox"], [/CriOS\/(\d+)/, "Chrome"], [/Firefox\/(\d+)/, "Firefox"], [/Chrome\/(\d+)/, "Chrome"], [/Version\/(\d+(?:\.\d+)?).*Safari/, "Safari"]];
  for (const [re, name] of b) { const x = ua.match(re); if (x) { browser = `${name} ${x[1]}`; break; } }
  if (!browser && /(iPhone|iPad).*AppleWebKit/.test(ua)) browser = "In-app browser";
  return { os, browser };
}

export async function recordView(request: Request, env: Env, proposalId: string, kind: string, viewId?: string): Promise<void> {
  try {
    const ua = (request.headers.get("user-agent") || "").slice(0, 400);
    const ip = request.headers.get("cf-connecting-ip") || "";
    const cf = (request as unknown as { cf?: Record<string, unknown> }).cf || {};
    const purpose = `${request.headers.get("purpose") || ""} ${request.headers.get("sec-purpose") || ""}`;
    const isBot = !ua || BOT_RE.test(ua) || /prefetch|prerender/i.test(purpose) || Boolean((cf.botManagement as Record<string, unknown> | undefined)?.verifiedBot);
    let fromDash = false;
    try { const r = request.headers.get("referer"); if (r) { const u = new URL(r); fromDash = u.host === new URL(request.url).host && /^\/(dashboard|app\/)/.test(u.pathname); } } catch { fromDash = false; }
    // Clicks from the dashboard or the internal draft are team views, never customer views.
    const internal = fromDash || (await sessionEmail(request, env)) ? 1 : 0;
    const device = /ipad|tablet/i.test(ua) ? "tablet" : /mobi|iphone|android/i.test(ua) ? "mobile" : "desktop";
    let refHost: string | null = null;
    try { const r = request.headers.get("referer"); refHost = r ? new URL(r).host : null; } catch { refHost = null; }
    const { os, browser } = parseUa(ua);
    let refPath: string | null = null;
    try { const r = request.headers.get("referer"); refPath = r ? new URL(r).pathname.slice(0, 200) : null; } catch { refPath = null; }
    const str = (x: unknown, n = 120) => (typeof x === "string" && x ? x.slice(0, n) : null);
    const lang = (request.headers.get("accept-language") || "").split(",")[0].trim().slice(0, 20) || null;
    await env.DB.prepare("INSERT INTO proposal_views (id, proposal_id, kind, viewed_at, visitor_hash, country, city, device, referer_host, is_bot, is_internal, region, timezone, network, os, browser, language, referer_path) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .bind(viewId || newViewId(), proposalId, kind, new Date().toISOString(), ip ? (await sha(`${ip}|${ua}`)).slice(0, 24) : null,
        str(cf.country), str(cf.city), device, refHost, isBot ? 1 : 0, internal,
        str(cf.region), str(cf.timezone), str(cf.asOrganization), os, browser, lang, refPath).run();
  } catch {
    // Never let tracking break the proposal page.
  }
}

async function dashboardData(env: Env, h: DashboardHelpers): Promise<Record<string, unknown>> {
  const { results } = await env.DB.prepare(
    `SELECT p.id, p.company_name, p.slug, p.status, p.version, p.created_at, p.updated_at, p.published_at, p.accepted_at,
            p.fields_json, json_extract(p.sections_json, '$.investment') AS investment, u.email AS owner_email,
            (SELECT COUNT(*) FROM proposal_events e WHERE e.proposal_id = p.id AND e.event_type = 'proposal.updated') AS edits,
            (SELECT COUNT(*) FROM proposal_views v WHERE v.proposal_id = p.id AND v.is_bot = 0 AND v.is_internal = 0 AND v.kind != 'draft') AS views,
            (SELECT COUNT(DISTINCT v.visitor_hash) FROM proposal_views v WHERE v.proposal_id = p.id AND v.is_bot = 0 AND v.is_internal = 0 AND v.kind != 'draft') AS visitors,
            (SELECT MAX(v.viewed_at) FROM proposal_views v WHERE v.proposal_id = p.id AND v.is_bot = 0 AND v.is_internal = 0 AND v.kind != 'draft') AS last_viewed_at,
            (SELECT MIN(v.viewed_at) FROM proposal_views v WHERE v.proposal_id = p.id AND v.is_bot = 0 AND v.is_internal = 0 AND v.kind != 'draft') AS first_viewed_at,
            (SELECT json_extract(e.data_json, '$.signer_name') FROM proposal_events e WHERE e.proposal_id = p.id AND e.event_type = 'proposal.accepted' ORDER BY e.created_at DESC LIMIT 1) AS signer_name,
            (SELECT json_extract(e.data_json, '$.signer_email') FROM proposal_events e WHERE e.proposal_id = p.id AND e.event_type = 'proposal.accepted' ORDER BY e.created_at DESC LIMIT 1) AS signer_email,
            (SELECT o.status FROM outbox_jobs o WHERE o.proposal_id = p.id AND o.event_type = 'proposal.accepted' ORDER BY o.created_at DESC LIMIT 1) AS accept_delivery,
            (SELECT COUNT(*) FROM proposal_events e WHERE e.proposal_id = p.id AND e.event_type = 'hubspot.note_logged') AS hubspot_notes
     FROM proposals p JOIN users u ON u.id = p.owner_user_id
     ORDER BY p.created_at DESC`
  ).all<Record<string, unknown>>();
  const proposals = results.map((r) => {
    const fields = JSON.parse(String(r.fields_json || "{}")) as Record<string, unknown>;
    let investment: Record<string, unknown> = {};
    try { investment = JSON.parse(String(r.investment || "{}")) || {}; } catch { investment = {}; }
    const total = h.totalOf({ investment });
    const str = (v: unknown) => (typeof v === "string" ? v : "");
    return {
      id: r.id, company: r.company_name, slug: r.slug, status: r.status, version: r.version,
      created_at: r.created_at, updated_at: r.updated_at, published_at: r.published_at, accepted_at: r.accepted_at,
      owner: r.owner_email, account_lead: str(fields.account_lead), prepared_for: str(fields.prepared_for),
      valid_through: str(fields.valid_through), hubspot_deal_id: str(fields.hubspot_deal_id), plan: str(investment.plan_name),
      total, is_test: h.isTestProposal(String(r.company_name || ""), fields) || KNOWN_TEST_IDS.has(String(r.id))
        || /\btest\b/i.test(String(r.company_name || "")) || TEST_SIGNER_RE.test(String(r.signer_email || "")),
      edits: Number(r.edits || 0), views: Number(r.views || 0), visitors: Number(r.visitors || 0),
      first_viewed_at: r.first_viewed_at, last_viewed_at: r.last_viewed_at,
      signer_name: r.signer_name, signer_email: r.signer_email, accept_delivery: r.accept_delivery, hubspot_notes: Number(r.hubspot_notes || 0),
      draft_url: `${env.APP_BASE_URL}/app/proposals/${r.id}`, public_url: `${env.APP_BASE_URL}/p/${r.slug}`,
      signed_url: r.status === "accepted" ? `${env.APP_BASE_URL}/p/${r.slug}/signed` : null
    };
  });
  const views = await env.DB.prepare(
    "SELECT id, proposal_id, kind, viewed_at, country, city, region, timezone, network, device, os, browser, language, referer_host, referer_path, seconds, scroll_pct, last_section, open_seconds, idle_seconds, scroll_px, scroll_ups, page_px, screen_px, visitor_hash, heat_json IS NOT NULL AS has_heat FROM proposal_views WHERE is_bot = 0 AND is_internal = 0 AND kind != 'draft' ORDER BY viewed_at DESC LIMIT 2000"
  ).all<Record<string, unknown>>();
  // Chart ranges go up to 3 years, past the 2000-row detail list, so send light [proposal_id, viewed_at] pairs.
  const vt = await env.DB.prepare(
    "SELECT proposal_id, viewed_at FROM proposal_views WHERE is_bot = 0 AND is_internal = 0 AND kind != 'draft' AND viewed_at >= ? ORDER BY viewed_at"
  ).bind(new Date(Date.now() - 1100 * 86400000).toISOString()).all<{ proposal_id: string; viewed_at: string }>();
  const since = await env.DB.prepare("SELECT MIN(viewed_at) AS t FROM proposal_views").first<{ t: string | null }>();
  return { generated_at: new Date().toISOString(), tracking_since: since?.t || null, proposals, views: views.results, view_times: vt.results.map((r) => [r.proposal_id, r.viewed_at]) };
}


// Version history: who edited, when, and what changed, per saved version. Content diffs come
// from the append-only proposal_versions snapshots (migration 0008). Edits saved before snapshots existed still
// show who, when and which parts changed, from proposal_events.
const PART_LABELS: Record<string, string> = {
  investment: "Pricing", executive_summary: "Executive summary", scope: "Scope", timeline: "Timeline", team: "Team",
  case_studies: "Case studies", social_proof: "Social proof", next_steps: "Next steps", terms: "Terms", outcomes: "Outcomes",
  prepared_for: "Prepared for", account_lead: "Account lead", valid_through: "Valid through", contact_email: "Recipient email",
  customer_logo: "Customer logo", hero_image: "Cover photo", hubspot_deal_id: "HubSpot deal", image_qa: "Image check"
};
function labelOf(path: string): string {
  return path.split(".").map((seg) => {
    if (/^\d+$/.test(seg)) return `#${Number(seg) + 1}`;
    return PART_LABELS[seg] || seg.replace(/_/g, " ").replace(/^./, (c) => c.toUpperCase());
  }).join(" › ");
}
function flatten(v: unknown, prefix: string, out: Map<string, string>): void {
  if (v && typeof v === "object") {
    const entries = Array.isArray(v) ? v.map((x, i) => [String(i), x] as const) : Object.entries(v as Record<string, unknown>);
    if (!entries.length && prefix) { out.set(prefix, ""); return; }
    for (const [k, x] of entries) flatten(x, prefix ? `${prefix}.${k}` : k, out);
    return;
  }
  if (prefix) out.set(prefix, v == null ? "" : String(v));
}
// Internal bookkeeping that changes on its own and is not an edit anyone made.
const NOISE_RE = /^fields\.(image_qa|customer_logo_source|og_|logo_qa)/;
const clip = (x: string) => (x.length > 500 ? `${x.slice(0, 500)}…` : x);
function diffSnapshots(a: Record<string, unknown> | null, b: Record<string, unknown>): Array<Record<string, string>> {
  const fa = new Map<string, string>(); const fb = new Map<string, string>();
  if (a) { flatten(a.fields, "fields", fa); flatten(a.sections, "sections", fa); }
  flatten(b.fields, "fields", fb); flatten(b.sections, "sections", fb);
  const keys = [...new Set([...fa.keys(), ...fb.keys()])].filter((k) => !NOISE_RE.test(k)).sort();
  const out: Array<Record<string, string>> = [];
  for (const k of keys) {
    const x = fa.get(k); const y = fb.get(k);
    if ((x || "") === (y || "")) continue;
    const path = k.replace(/^(fields|sections)\./, "");
    out.push({ path, label: labelOf(path), kind: x == null || x === "" ? "added" : y == null || y === "" ? "removed" : "changed", before: clip(x || ""), after: clip(y || "") });
  }
  return out;
}
type Snap = { version: number; actor_user_id: string | null; reason: string; company_name: string; status: string; data_json: string; fields_json: string; sections_json: string; created_at: string };
async function versionHistory(env: Env, proposalId: string): Promise<Record<string, unknown> | null> {
  const p = await env.DB.prepare("SELECT p.id, p.version, p.company_name, p.created_at, u.email AS owner_email, u.name AS owner_name FROM proposals p LEFT JOIN users u ON u.id = p.owner_user_id WHERE p.id = ?").bind(proposalId).first<Record<string, unknown>>();
  if (!p) return null;
  const snaps = (await env.DB.prepare("SELECT version, actor_user_id, reason, company_name, status, data_json, fields_json, sections_json, created_at FROM proposal_versions WHERE proposal_id = ? ORDER BY version ASC").bind(proposalId).all<Snap>()).results;
  const events = (await env.DB.prepare("SELECT e.event_type, e.data_json, e.created_at, u.email, u.name, u.role FROM proposal_events e LEFT JOIN users u ON u.id = e.actor_user_id WHERE e.proposal_id = ? AND e.event_type IN ('proposal.created','proposal.updated','proposal.published','proposal.accepted') ORDER BY e.created_at ASC").bind(proposalId).all<Record<string, string>>()).results;
  const byVersion = new Map<number, Snap>(snaps.map((x) => [x.version, x]));
  const parse = (j: string) => { try { return JSON.parse(j || "{}"); } catch { return {}; } };
  const snapObj = (x: Snap) => ({ fields: parse(x.fields_json), sections: parse(x.sections_json) });
  const entries: Array<Record<string, unknown>> = [];
  let version = 1;
  for (const e of events) {
    const d = parse(e.data_json);
    const who = e.event_type === "proposal.accepted"
      ? { name: String(d.signer_name || "Customer"), email: String(d.signer_email || ""), customer: true }
      : { name: e.name || (e.email ? e.email.split("@")[0] : (e.role === "service" ? "The agent" : "Proposal generator")), email: e.email || "", customer: false };
    const entry: Record<string, unknown> = { at: e.created_at, type: e.event_type.replace("proposal.", ""), who };
    if (e.event_type === "proposal.created") { version = 1; entry.version = 1; }
    if (e.event_type === "proposal.updated") {
      version = Number(d.version) || version + 1;
      entry.version = version;
      entry.parts = [...(d.changed_fields || []), ...(d.changed_sections || [])].map((k: string) => labelOf(k));
      const cur = byVersion.get(version); const prev = byVersion.get(version - 1);
      if (cur && prev) entry.changes = diffSnapshots(snapObj(prev), snapObj(cur));
    }
    if (e.event_type === "proposal.published" || e.event_type === "proposal.accepted") entry.version = version;
    entry.viewable = byVersion.has(Number(entry.version)) && (e.event_type === "proposal.created" || e.event_type === "proposal.updated");
    entries.push(entry);
  }
  // Snapshot of the current version also covers proposals whose events predate the event log.
  const current = Number(p.version);
  if (!entries.some((x) => x.version === current && x.viewable) && byVersion.has(current)) {
    const last = [...entries].reverse().find((x) => x.version === current && (x.type === "updated" || x.type === "created"));
    if (last) last.viewable = true;
  }
  return { proposal_id: p.id, current_version: current, saved_since: snaps.find((x) => x.reason === "backfill")?.created_at || snaps[0]?.created_at || null, entries: entries.reverse() };
}
const escH = (x: string) => x.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c] as string));
async function versionPage(env: Env, proposalId: string, version: number, h: DashboardHelpers): Promise<Response> {
  const v = await env.DB.prepare("SELECT v.*, u.name, u.email FROM proposal_versions v LEFT JOIN users u ON u.id = v.actor_user_id WHERE v.proposal_id = ? AND v.version = ?").bind(proposalId, version).first<Snap & { proposal_id: string; name: string | null; email: string | null }>();
  if (!v) return page(loginPage({ title: "Version not saved", sub: "This version was edited before version history started, so only who, when and which parts changed were recorded." }), 404);
  const when = new Date(v.created_at).toLocaleString("en-US", { timeZone: "America/New_York", month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" }) + " ET";
  const by = v.reason === "backfill" ? "copy saved when version history started" : `saved by ${v.name || v.email || "the generator"}`;
  const banner = `<div style="position:sticky;top:0;z-index:50;background:#1a1b25;color:#fff;padding:10px 16px;text-align:center;font:600 14px system-ui,sans-serif">Version ${v.version}, ${escH(when)}, ${escH(by)}. Read only. <a href="/dashboard" style="color:#a9a4ff">Back to dashboard</a></div><script>addEventListener("submit",(e)=>{e.preventDefault();e.stopImmediatePropagation()},true);addEventListener("click",(e)=>{const t=e.target.closest("a,button");if(t&&/accept/i.test((t.textContent||"")+(t.getAttribute("href")||"")+(t.id||"")+(t.className||""))){e.preventDefault();e.stopImmediatePropagation()}},true)</script><style>form button[type=submit],form input[type=submit]{opacity:.4;pointer-events:none}</style>`;
  const parse = (j: string) => { try { return JSON.parse(j || "{}"); } catch { return {}; } };
  const body = h.renderVersionPage({ company_name: v.company_name, proposal_id: proposalId, data: parse(v.data_json), fields: parse(v.fields_json), sections: parse(v.sections_json), banner });
  return new Response(body, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "x-robots-tag": "noindex, nofollow" } });
}

// View heatmap. Two staff-only pages:
// the viewer (toolbar, legend, view summary) and a frame that renders the proposal as it read at view time, at the
// visitor's own screen width and height, with the heat drawn on a canvas over the page. Same-origin framing only.
type HeatData = { w: number; vh: number; H: number; m: number[][]; c: number[][]; d: number[] };
async function heatView(env: Env, vid: string) {
  const v = await env.DB.prepare("SELECT pv.*, p.company_name, p.version AS cur_version FROM proposal_views pv JOIN proposals p ON p.id = pv.proposal_id WHERE pv.id = ?").bind(vid)
    .first<Record<string, unknown> & { proposal_id: string; viewed_at: string; heat_json: string | null; company_name: string; cur_version: number }>();
  if (!v) return null;
  let heat: HeatData | null = null;
  try { heat = v.heat_json ? JSON.parse(v.heat_json) as HeatData : null; } catch { heat = null; }
  return { v, heat };
}

async function heatFrame(env: Env, vid: string, h: DashboardHelpers): Promise<Response> {
  const hv = await heatView(env, vid);
  if (!hv || !hv.heat) return new Response("Not found", { status: 404 });
  const { v, heat } = hv;
  const snap = await env.DB.prepare("SELECT * FROM proposal_versions WHERE proposal_id = ? AND created_at <= ? ORDER BY version DESC LIMIT 1").bind(v.proposal_id, v.viewed_at).first<Snap>()
    || await env.DB.prepare("SELECT company_name, status, data_json, fields_json, sections_json FROM proposals WHERE id = ?").bind(v.proposal_id).first<Snap>();
  if (!snap) return new Response("Not found", { status: 404 });
  const parse = (j: string) => { try { return JSON.parse(j || "{}"); } catch { return {}; } };
  let body = h.renderVersionPage({ company_name: snap.company_name, proposal_id: v.proposal_id, data: parse(snap.data_json), fields: parse(snap.fields_json), sections: parse(snap.sections_json), banner: "" });
  const data = JSON.stringify(heat).replace(/</g, "\\u003c");
  const js = `(()=>{const D=${data};let mode="mouse";const cv=document.createElement("canvas");cv.setAttribute("aria-hidden","true");cv.style.cssText="position:absolute;left:0;top:0;pointer-events:none;z-index:2147483000";document.documentElement.style.position="relative";document.documentElement.appendChild(cv);
const pal=(()=>{const c=document.createElement("canvas");c.width=1;c.height=256;const x=c.getContext("2d");const g=x.createLinearGradient(0,0,0,256);g.addColorStop(0,"rgba(0,0,255,0)");g.addColorStop(.25,"#2b6cff");g.addColorStop(.5,"#16d1c4");g.addColorStop(.7,"#d7f20f");g.addColorStop(.85,"#ffae00");g.addColorStop(1,"#ff1f1f");x.fillStyle=g;x.fillRect(0,0,1,256);return x.getImageData(0,0,1,256).data})();
const ramp=(t)=>{const i=Math.max(0,Math.min(255,Math.round(t*255)))*4;return "rgba("+pal[i]+","+pal[i+1]+","+pal[i+2]+",0.42)"};
function draw(){const de=document.documentElement;cv.style.display="none";const dw=de.scrollWidth,dh=de.scrollHeight;cv.style.display="";const sy=dh/Math.max(1,D.H);const r=Math.min(1,Math.sqrt(12e6/(dw*dh)));cv.width=Math.max(1,Math.round(dw*r));cv.height=Math.max(1,Math.round(dh*r));cv.style.width=dw+"px";cv.style.height=dh+"px";const c=cv.getContext("2d");c.setTransform(r,0,0,r,0,0);c.clearRect(0,0,dw,dh);
if(mode==="scroll"){const bh=dh/D.d.length;const mx=Math.max(1,...D.d);D.d.forEach((s,i)=>{c.fillStyle=s?ramp(.2+.8*s/mx):"rgba(15,18,23,.62)";c.fillRect(0,i*bh,dw,bh+.5)});c.font="600 13px system-ui,sans-serif";c.textBaseline="middle";D.d.forEach((s,i)=>{if(i%2)return;const t=s?(s>=60?Math.floor(s/60)+"m "+(s%60)+"s":s+"s"):"not seen";const y=i*bh+bh;const tw=c.measureText(t).width;c.fillStyle="rgba(26,27,37,.86)";c.fillRect(dw-tw-26,y-11,tw+16,22);c.fillStyle="#fff";c.fillText(t,dw-tw-18,y)});let last=-1;D.d.forEach((s,i)=>{if(s)last=i});if(last>=0){const y=(last+1)*bh;c.setLineDash([8,6]);c.strokeStyle="#ff1f1f";c.lineWidth=3;c.beginPath();c.moveTo(0,y);c.lineTo(dw,y);c.stroke();c.setLineDash([]);c.fillStyle="#ff1f1f";c.font="700 13px system-ui,sans-serif";c.fillText("Deepest point on screen",12,y+14)}return}
c.fillStyle="rgba(15,18,23,.28)";c.fillRect(0,0,dw,dh);
if(mode==="mouse"&&D.m.length){const R=34,B=22;const br=document.createElement("canvas");br.width=br.height=(R+B)*2;const bx=br.getContext("2d");bx.shadowOffsetX=bx.shadowOffsetY=br.width;bx.shadowBlur=B;bx.shadowColor="#000";bx.beginPath();bx.arc(-R-B,-R-B,R,0,Math.PI*2);bx.fill();
const ws=D.m.map((p)=>p[2]).sort((a,b)=>a-b);const top=Math.max(1,ws[Math.floor(ws.length*.95)]||1);const off=document.createElement("canvas");off.width=cv.width;off.height=cv.height;const o=off.getContext("2d");o.setTransform(r,0,0,r,0,0);
D.m.forEach((p)=>{o.globalAlpha=Math.min(1,Math.max(.08,p[2]/top));o.drawImage(br,p[0]-R-B,p[1]*sy-R-B)});const img=o.getImageData(0,0,off.width,off.height),px=img.data;for(let i=0;i<px.length;i+=4){const a=px[i+3];if(a){const j=a*4;px[i]=pal[j];px[i+1]=pal[j+1];px[i+2]=pal[j+2];px[i+3]=Math.min(235,a+40)}}o.putImageData(img,0,0);c.setTransform(1,0,0,1,0,0);c.drawImage(off,0,0);c.setTransform(r,0,0,r,0,0)}
D.c.forEach((p,k)=>{const x=p[0],y=p[1]*sy;c.lineWidth=3;c.strokeStyle="#fff";c.fillStyle=p[2]?"rgba(255,174,0,.9)":"rgba(255,31,31,.9)";c.beginPath();c.arc(x,y,mode==="clicks"?13:9,0,Math.PI*2);c.fill();c.stroke();if(mode==="clicks"){c.fillStyle="#fff";c.font="700 11px system-ui,sans-serif";c.textAlign="center";c.textBaseline="middle";c.fillText(String(k+1),x,y);c.textAlign="start"}})}
window.__heat={set(m){mode=m;draw()}};let t0;addEventListener("resize",()=>{clearTimeout(t0);t0=setTimeout(draw,200)});const go=()=>setTimeout(draw,250);if(document.readyState==="complete")go();else addEventListener("load",()=>{(document.fonts&&document.fonts.ready?document.fonts.ready:Promise.resolve()).then(go)});
document.addEventListener("submit",(e)=>e.preventDefault(),true)})()`;
  const i = body.lastIndexOf("</body>");
  body = i < 0 ? body + `<script>${js}</script>` : `${body.slice(0, i)}<script>${js}</script>${body.slice(i)}`;
  return new Response(body, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "x-robots-tag": "noindex, nofollow", "x-frame-options": "SAMEORIGIN" } });
}

// View time and scroll length strip for the heatmap page ("view time should also be calculated,
// scroll length etc"). Views before Dec 5, 2026 only have time on page and read depth.
function fdurS(n: number): string { n = Math.round(n); return n < 60 ? `${n}s` : n < 3600 ? `${Math.floor(n / 60)}m ${String(n % 60).padStart(2, "0")}s` : `${Math.floor(n / 3600)}h ${String(Math.floor((n % 3600) / 60)).padStart(2, "0")}m`; }
function viewStatsHtml(v: Record<string, unknown>, heat: HeatData | null): string {
  const num = (k: string) => (v[k] == null ? null : Number(v[k]));
  const secs = num("seconds"), idle = num("idle_seconds"), open = num("open_seconds"), sp = num("scroll_px"), ups = num("scroll_ups");
  const page = num("page_px") ?? (heat ? heat.H : null), screen = num("screen_px") ?? (heat ? heat.vh : null);
  const screens = (px: number) => (screen ? `${(Math.round((px / screen) * 10) / 10).toLocaleString("en-US")} screens` : "");
  const items: [string, string, string][] = [];
  if (secs != null) items.push(["Time on page", fdurS(secs), idle != null ? `${fdurS(secs - Math.min(idle, secs))} active, ${fdurS(Math.min(idle, secs))} idle` : "Tab visible"]);
  if (open != null) items.push(["Tab open", fdurS(Math.max(open, secs || 0)), secs != null && open > secs + 5 ? `${fdurS(open - secs)} in another tab or app` : "All of it on this page"]);
  if (v.scroll_pct != null) items.push(["Read to", `${v.scroll_pct}%`, v.last_section ? String(v.last_section) : "of the page"]);
  if (sp != null) items.push(["Scrolled", screens(sp) || `${sp.toLocaleString("en-US")} px`, `${sp.toLocaleString("en-US")} px, up and down`]);
  if (page) items.push(["Page length", screens(page) || `${page.toLocaleString("en-US")} px`, `${page.toLocaleString("en-US")} px at ${heat ? heat.w : "their"} px wide`]);
  if (ups != null) items.push(["Scrolled back up", ups ? `${ups} ${ups === 1 ? "time" : "times"}` : "Never", "300 px or more, to reread"]);
  if (heat && heat.d.some((x) => x > 0)) {
    const i = heat.d.indexOf(Math.max(...heat.d));
    items.push(["Most time on", `${i * 2}% to ${i * 2 + 2}%`, `${fdurS(heat.d[i])} on screen`]);
  }
  if (!items.length) return "";
  return `<div class="vstats">${items.map(([k, x, sub]) => `<div><span class="k">${escH(k)}</span><b>${escH(x)}</b><span class="s">${escH(sub)}</span></div>`).join("")}</div>`;
}

async function heatPage(env: Env, email: string, vid: string): Promise<Response> {
  const hv = await heatView(env, vid);
  if (!hv) return page(loginPage({ title: "View not found", sub: "This view does not exist." }), 404);
  const { v, heat } = hv;
  const when = new Date(v.viewed_at).toLocaleString("en-US", { timeZone: "America/New_York", month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" }) + " ET";
  const str = (k: string) => (typeof v[k] === "string" && v[k] ? String(v[k]) : "");
  const place = [str("city"), str("region"), str("country")].filter(Boolean).join(", ");
  const dev = str("device") ? str("device")[0].toUpperCase() + str("device").slice(1) : "";
  const secs = Number(v.seconds || 0);
  const dur = secs ? (secs >= 60 ? `${Math.floor(secs / 60)}m ${secs % 60}s` : `${secs}s`) : "";
  const meta = [when, place, [dev, str("os"), str("browser")].filter(Boolean).join(" · "), dur ? `${dur} on page` : "", v.scroll_pct != null ? `read to ${v.scroll_pct}%` : ""].filter(Boolean).map(escH).join(" · ");
  if (!heat) {
    const body = `<main><a class="back" href="/dashboard">← Dashboard</a><h1>${escH(v.company_name)}</h1><p class="lede">${meta}</p>${viewStatsHtml(v, null)}<div class="card empty"><b>No heatmap for this view.</b><p>Heatmaps record from Dec 5, 2026 on. Earlier views only have time, place, device and how far they read.</p></div></main>`;
    return page(shell(email, "dashboard", "Heatmap", `<style>${HEAT_CSS}</style>`, body));
  }
  const rest = heat.m.reduce((a, p) => a + (p[2] || 0), 0) / 4;
  const restTxt = rest >= 60 ? `${Math.floor(rest / 60)}m ${Math.round(rest % 60)}s` : `${Math.round(rest)}s`;
  const clicks = heat.c.length;
  const touch = heat.c.some((p) => p[2]);
  const frame = `/dashboard/views/${encodeURIComponent(vid)}/heatmap/frame`;
  const body = `<main class="hm"><a class="back" href="/dashboard">← Dashboard</a><h1>${escH(v.company_name)}</h1><p class="lede">${meta}</p>${viewStatsHtml(v, heat)}
<div class="bar"><div class="seg" role="group" aria-label="Heatmap layer"><button type="button" data-m="mouse" aria-pressed="true">Mouse</button><button type="button" data-m="clicks" aria-pressed="false">Clicks${clicks ? ` <span class="n">${clicks}</span>` : ""}</button><button type="button" data-m="scroll" aria-pressed="false">Scroll</button></div>
<div class="legend" id="lg"></div></div>
<p class="note">${heat.m.length ? `Mouse rested on the page for ${restTxt}.` : touch ? "Touch screen, so no mouse trail. Taps and scroll are shown." : "No mouse movement was recorded."} ${clicks} ${clicks === 1 ? "click or tap" : "clicks or taps"}. Shown as the proposal read at the time of the view, at their screen width of ${heat.w} px. The whole page is shown, top to bottom.</p>
<div class="stage" id="st"><div class="scaler" id="sc"><iframe id="f" src="${frame}" title="Proposal with heatmap" style="width:${heat.w}px;height:${heat.vh}px"></iframe></div></div></main>
<script>(()=>{const W=${heat.w},VH=${heat.vh};const st=document.getElementById("st"),sc=document.getElementById("sc"),f=document.getElementById("f"),lg=document.getElementById("lg");
const L={mouse:'<span>Less time</span><i class="grad"></i><span>More time</span>',clicks:'<span class="dot red"></span><span>Click</span><span class="dot amber"></span><span>Tap</span><span class="mute">Numbered in order</span>',scroll:'<span>Seconds on screen</span><i class="grad"></i><span class="dot dark"></span><span>Never on screen</span>'};
let mode="mouse";const set=(m)=>{mode=m;document.querySelectorAll(".seg button").forEach((b)=>b.setAttribute("aria-pressed",String(b.dataset.m===m)));lg.innerHTML=L[m];try{f.contentWindow.__heat.set(m)}catch(e){}};
document.querySelectorAll(".seg button").forEach((b)=>b.addEventListener("click",()=>set(b.dataset.m)));
let FH=VH;const fit=()=>{const s=Math.min(1,st.clientWidth/W);f.style.height=FH+"px";sc.style.transform="scale("+s+")";sc.style.width=W+"px";st.style.height=Math.ceil(FH*s)+"px";sc.style.marginLeft=Math.max(0,(st.clientWidth-W*s)/2)+"px"};
const grow=()=>{try{const h=f.contentDocument.documentElement.scrollHeight;if(h&&Math.abs(h-FH)>2){FH=h;fit()}}catch(e){}};
addEventListener("resize",fit);fit();f.addEventListener("load",()=>{grow();const w=()=>{try{if(f.contentWindow.__heat){grow();f.contentWindow.__heat.set(mode);setTimeout(grow,600);return}}catch(e){}setTimeout(w,200)};w()});lg.innerHTML=L.mouse})()</script>`;
  return page(shell(email, "dashboard", "Heatmap", `<style>${HEAT_CSS}</style>`, body));
}

const HEAT_CSS = `main.hm{max-width:1480px}.back{display:inline-block;margin:0 0 12px;font-size:13px}
.bar{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:12px;margin:0 0 8px}
.seg{display:inline-flex;background:var(--surface2);border-radius:8px;padding:3px;box-shadow:inset 0 0 0 1px var(--border)}
.seg button{height:30px;padding:0 14px;border:0;border-radius:6px;background:transparent;color:var(--text2);font-weight:500;cursor:pointer;display:inline-flex;align-items:center;gap:6px}
.seg button[aria-pressed=true]{background:var(--surface);color:var(--text);box-shadow:var(--shadow-btn)}.seg .n{font-size:12px;color:var(--muted)}
.legend{display:flex;align-items:center;gap:8px;font-size:13px;color:var(--text2);flex-wrap:wrap}.legend .mute{color:var(--muted)}
.grad{display:inline-block;width:120px;height:10px;border-radius:5px;background:linear-gradient(90deg,#2b6cff,#16d1c4,#d7f20f,#ffae00,#ff1f1f)}
.dot{display:inline-block;width:12px;height:12px;border-radius:50%;border:2px solid #fff;box-shadow:0 0 0 1px var(--border2)}.dot.red{background:#ff1f1f}.dot.amber{background:#ffae00}.dot.dark{background:#0f1217}
.note{color:var(--muted);font-size:13px;margin:0 0 16px}
.stage{position:relative;overflow:hidden;border-radius:8px;background:var(--surface2);box-shadow:var(--shadow)}
.scaler{transform-origin:0 0}.scaler iframe{display:block;border:0;background:#fff}
.empty{padding:20px 24px}.empty p{margin:4px 0 0;color:var(--text2)}
.vstats{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:1px;background:var(--border);border:1px solid var(--border);border-radius:8px;overflow:hidden;margin:0 0 16px}
.vstats>div{background:var(--surface);padding:10px 14px;display:flex;flex-direction:column;gap:2px;min-width:0}
.vstats .k{font-size:12px;color:var(--muted)}.vstats b{font-size:18px;font-weight:600;font-variant-numeric:tabular-nums}
.vstats .s{font-size:12px;color:var(--text2);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
@media(max-width:520px){.vstats{grid-template-columns:repeat(2,minmax(0,1fr))}.vstats>div:last-child:nth-child(odd){grid-column:1/-1}}`;

export async function handleDashboard(request: Request, env: Env, path: string, h: DashboardHelpers): Promise<Response | null> {
  if (!path.startsWith("/dashboard")) return null;
  if (path === "/dashboard/login" && request.method === "POST") return requestCode(request, env);
  if (path === "/dashboard/verify" && request.method === "POST") return verifyCode(request, env);
  if (path === "/dashboard/logout") {
    return page("", 302, { location: "/dashboard", "set-cookie": `${COOKIE}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax` });
  }
  const email = await sessionEmail(request, env);
  if (path === "/dashboard/api/data" && request.method === "GET") {
    if (!email) return jsonRes({ error: "unauthorized" }, 401);
    const me = await env.DB.prepare("SELECT email, role FROM users WHERE email = ? AND active = 1").bind(email).first<{ email: string; role: string }>();
    return jsonRes({ ...(await dashboardData(env, h)), me: { email, role: me?.role || "rep" } });
  }
  const pubMatch = path.match(/^\/dashboard\/api\/proposals\/([^/]+)\/publish$/);
  if (pubMatch && request.method === "POST") {
    if (!email) return jsonRes({ error: "unauthorized" }, 401);
    const origin = request.headers.get("origin");
    if (!origin || origin !== new URL(request.url).origin) return jsonRes({ error: "bad_origin" }, 403);
    try {
      const r = await h.publish(email, pubMatch[1]);
      return jsonRes({ published: true, proposal: r });
    } catch (e) {
      const st = typeof e === "object" && e && "status" in e ? Number((e as { status: unknown }).status) || 500 : 500;
      return jsonRes({ error: "publish_failed", message: e instanceof Error ? e.message : String(e) }, st);
    }
  }
  const hm = path.match(/^\/dashboard\/api\/proposals\/([A-Za-z0-9_-]+)\/history$/);
  if (hm && request.method === "GET") {
    if (!email) return jsonRes({ error: "unauthorized" }, 401);
    const hist = await versionHistory(env, hm[1]);
    return hist ? jsonRes(hist) : jsonRes({ error: "not_found" }, 404);
  }
  const vm = path.match(/^\/dashboard\/proposals\/([A-Za-z0-9_-]+)\/versions\/(\d+)$/);
  if (vm && request.method === "GET") {
    if (!email) return page(loginPage(), 401);
    return versionPage(env, vm[1], Number(vm[2]), h);
  }
  const hmPage = path.match(/^\/dashboard\/views\/(pv_[0-9a-f]{32})\/heatmap(\/frame)?$/);
  if (hmPage && request.method === "GET") {
    if (!email) return hmPage[2] ? new Response("Unauthorized", { status: 401 }) : page("", 302, { location: "/dashboard" });
    return hmPage[2] ? heatFrame(env, hmPage[1], h) : heatPage(env, email, hmPage[1]);
  }
  if (path === "/dashboard" || path === "/dashboard/") {
    return page(email ? appPage(email) : loginPage());
  }
  if (path === "/dashboard/settings") return email ? page(settingsPage(email)) : page("", 302, { location: "/dashboard" });
  if (path === "/dashboard/docs") return email ? page(docsPage(email, FULL_DOC)) : page("", 302, { location: "/dashboard" });
  return page(loginPage(), 404);
}

// Design system (redesign sprint, 2026-12-04): one set of tokens for light and dark, shared by the dashboard, the
// sign-in page and the Connect MCP pages. Look and feel follows the Stripe dashboard. Rules: text contrast meets
// WCAG AA in both schemes, every control has a visible keyboard focus ring, spacing sits on a 4 px grid, and motion
// is switched off for people who ask for reduced motion.
export const BASE_CSS = `
:root{color-scheme:light dark;--bg:#f6f8fa;--surface:#fff;--surface2:#f6f8fa;--text:#1a1b25;--text2:#414552;--muted:#687385;--border:#ebeef1;--border2:#d5dbe1;
--accent:#5851ea;--accent-h:#4b44d6;--link:#533afd;--focus:rgba(88,81,234,.36);--scrim:rgba(26,27,37,.32);
--green-bg:#d7f7c2;--green:#05690d;--blue-bg:#cff5f6;--blue:#0055bc;--gray-bg:#ebeef1;--gray:#545969;--orange-bg:#fcedb9;--orange:#a82c00;--red-bg:#ffe7f2;--red:#b3093c;
--c-signed:#1ea672;--c-sent:#0570de;--c-draft:#a3acb9;--c-archived:#d5dbe1;--c-views:#635bff;--grid:#ebeef1;--sk1:#eef1f4;--sk2:#f7f9fb;
--shadow:0 0 0 1px rgba(64,68,82,.08),0 1px 2px rgba(64,68,82,.06);--shadow-btn:0 0 0 1px rgba(64,68,82,.16),0 1px 1px rgba(0,0,0,.06);--shadow-pop:0 0 0 1px rgba(64,68,82,.08),0 12px 28px rgba(26,27,37,.12),0 4px 8px rgba(26,27,37,.06)}
@media(prefers-color-scheme:dark){:root{--bg:#0f1217;--surface:#171b22;--surface2:#1e232c;--text:#e8ebf0;--text2:#b6becb;--muted:#8d97a8;--border:#262c36;--border2:#3a424f;
--accent:#6a63f6;--accent-h:#7c76ff;--link:#a5a0ff;--focus:rgba(138,132,255,.5);--scrim:rgba(0,0,0,.56);
--green-bg:rgba(62,207,142,.16);--green:#6fe0a8;--blue-bg:rgba(59,155,255,.18);--blue:#8cc4ff;--gray-bg:rgba(255,255,255,.08);--gray:#b6becb;--orange-bg:rgba(240,160,40,.18);--orange:#f6bd66;--red-bg:rgba(240,60,100,.2);--red:#ff9bb0;
--c-signed:#3ecf8e;--c-sent:#3b9bff;--c-draft:#6b7686;--c-archived:#3a4250;--c-views:#8a84ff;--grid:#262c36;--sk1:#1e232c;--sk2:#262c36;
--shadow:0 0 0 1px #262c36;--shadow-btn:0 0 0 1px #3a424f;--shadow-pop:0 0 0 1px #2e3540,0 16px 40px rgba(0,0,0,.5)}}
*{box-sizing:border-box}html,body{margin:0}
body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,"Helvetica Neue",Ubuntu,sans-serif;font-size:14px;line-height:20px;color:var(--text);background:var(--bg);-webkit-font-smoothing:antialiased;-webkit-text-size-adjust:100%}
a{color:var(--link);text-decoration:none}a:hover{text-decoration:underline}
a:focus-visible,button:focus-visible,[tabindex]:focus-visible{outline:0;box-shadow:0 0 0 2px var(--surface),0 0 0 4px var(--focus);border-radius:6px}
button,input,select{font:inherit;color:inherit}
.btn{display:inline-flex;align-items:center;justify-content:center;gap:6px;height:32px;padding:0 12px;border-radius:6px;border:0;background:var(--surface);color:var(--text);box-shadow:var(--shadow-btn);font-weight:500;cursor:pointer;white-space:nowrap;text-decoration:none;transition:background .12s,box-shadow .12s}
.btn:hover{background:var(--surface2);text-decoration:none}.btn:focus-visible{box-shadow:var(--shadow-btn),0 0 0 4px var(--focus)}.btn:disabled{opacity:.55;cursor:default}
.btn-primary{background:var(--accent);color:#fff;box-shadow:0 1px 1px rgba(0,0,0,.12)}.btn-primary:hover{background:var(--accent-h);color:#fff}.btn-primary:focus-visible{box-shadow:0 0 0 2px var(--surface),0 0 0 4px var(--focus)}
.input{height:32px;padding:0 10px;border-radius:6px;border:0;background:var(--surface);color:var(--text);box-shadow:inset 0 0 0 1px var(--border2);min-width:0}
.input::placeholder{color:var(--muted)}.input:focus{outline:0;box-shadow:inset 0 0 0 1px var(--accent),0 0 0 4px var(--focus)}
.mark{width:24px;height:24px;display:block;flex:none}
@media(prefers-reduced-motion:reduce){*,*::before,*::after{animation:none!important;transition:none!important}}
`;

// Sign-in, Allow and error pages share one centred card layout.
export const AUTH_CSS = `
.wrap{min-height:100vh;min-height:100dvh;display:flex;flex-direction:column;align-items:center;justify-content:center;padding:24px 16px}
.brand{display:flex;align-items:center;gap:10px;font-weight:600;font-size:15px;margin-bottom:24px}
.card{width:100%;max-width:400px;background:var(--surface);border-radius:12px;box-shadow:var(--shadow-pop);padding:32px}
.card h1{font-size:20px;line-height:28px;margin:0 0 8px;font-weight:600;letter-spacing:-.01em}.card p{margin:0 0 16px;color:var(--text2)}p.sub{margin-bottom:24px}
.card label{display:block;font-weight:500;font-size:13px;margin:0 0 6px}.card .input{width:100%;height:40px;font-size:16px}
.card form .btn-primary{width:100%;height:40px;margin-top:16px}
.msg{font-size:13px;color:var(--text2)}.msg:not(:empty){margin-top:12px}.msg.err{color:var(--red)}
.foot{margin-top:20px;font-size:12px;line-height:18px;color:var(--muted);text-align:center}.card .foot{text-align:left;font-size:13px}#codeStep{display:none}
.card .input.code{letter-spacing:.4em;font-variant-numeric:tabular-nums;text-align:center;font-size:20px;height:48px}
@media(max-width:480px){.card{padding:24px 20px}}
`;

export function loginPage(opts: { title?: string; sub?: string } = {}): string {
  const title = (opts.title || "Sign in to the proposal dashboard").replace(/[<>&"]/g, "");
  const sub = (opts.sub || "Enter your work email. We send a sign-in code to your Slack DMs.").replace(/[<>&"]/g, "");
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow"><meta name="color-scheme" content="light dark">
<title>Sign in · Proposal dashboard</title>${FAVICON_LINKS}<style>${BASE_CSS}${AUTH_CSS}</style></head><body><main class="wrap">
<div class="brand">${BRAND_MARK}Acme · Proposals</div>
<div class="card">
 <form id="emailStep"><h1>${title}</h1><p class="sub">${sub}</p>
  <label for="email">Work email</label><input class="input" id="email" type="email" autocomplete="email" placeholder="user@example.com" required autofocus aria-describedby="m1">
  <button class="btn btn-primary" type="submit" id="b1">Send code</button><div class="msg" id="m1" role="status"></div></form>
 <form id="codeStep"><h1>Check Slack</h1><p class="sub" id="sentTo">Enter the 6-digit code from the Acme n8n bot.</p>
  <label for="code">Sign-in code</label><input class="input code" id="code" inputmode="numeric" autocomplete="one-time-code" maxlength="6" pattern="[0-9]{6}" required aria-describedby="m2">
  <button class="btn btn-primary" type="submit" id="b2">Sign in</button><div class="msg" id="m2" role="status"></div>
  <div class="foot"><a href="#" id="back">Use a different email</a></div></form>
</div><div class="foot">Only current Acme team members can sign in.</div></main>
<script>
const $=(id)=>document.getElementById(id);let email="";
$("emailStep").addEventListener("submit",async(e)=>{e.preventDefault();email=$("email").value.trim().toLowerCase();$("m1").className="msg";$("m1").textContent="Sending…";$("b1").disabled=true;
 let r,d={};try{r=await fetch("/dashboard/login",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({email})});d=await r.json().catch(()=>({}))}catch(_){r=null}
 $("b1").disabled=false;if(!r||!r.ok){$("m1").className="msg err";$("m1").textContent=d.message||"Something went wrong. Try again.";return}
 $("emailStep").style.display="none";$("codeStep").style.display="block";$("sentTo").textContent=d.message;$("code").focus()});
$("codeStep").addEventListener("submit",async(e)=>{e.preventDefault();$("m2").className="msg";$("m2").textContent="Checking…";$("b2").disabled=true;
 let r,d={};try{r=await fetch("/dashboard/verify",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({email,code:$("code").value})});d=await r.json().catch(()=>({}))}catch(_){r=null}
 $("b2").disabled=false;if(!r||!r.ok){$("m2").className="msg err";$("m2").textContent=d.message||"That code did not work.";return}location.reload()});
$("back").addEventListener("click",(e)=>{e.preventDefault();$("codeStep").style.display="none";$("emailStep").style.display="block";$("m1").textContent="";$("email").focus()});
</script></body></html>`;
}

function appPage(email: string): string {
  const safeEmail = email.replace(/[^a-z0-9@._+-]/gi, "");
  const HS = JSON.stringify(OWNER_HEADSHOTS).replace(/</g, "\\u003c");
  const X = '<svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" fill="none"/></svg>';
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow"><meta name="color-scheme" content="light dark">
<title>Proposals · Acme</title>${FAVICON_LINKS}<style>${BASE_CSS}${ACCOUNT_CSS}
.top{position:sticky;top:0;z-index:5;background:var(--surface);border-bottom:1px solid var(--border);height:56px;display:flex;align-items:center;justify-content:space-between;gap:12px;padding:0 24px}
.brand{display:flex;align-items:center;gap:10px;font-weight:600}
.who{color:var(--text2);font-size:13px;display:flex;gap:16px;align-items:center;min-width:0}.who span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
main{max-width:1280px;margin:0 auto;padding:32px 24px 64px}
h1{font-size:28px;line-height:36px;font-weight:700;margin:0 0 4px;letter-spacing:-.02em}.lede{color:var(--text2);margin:0 0 24px}
.card{background:var(--surface);border-radius:8px;box-shadow:var(--shadow)}
.kpis{display:grid;grid-template-columns:repeat(6,minmax(0,1fr));margin-bottom:16px;overflow:hidden}
.kpi{padding:16px 20px;box-shadow:-1px 0 0 var(--border),0 -1px 0 var(--border);min-width:0}
.kpi .l{color:var(--text2);font-size:13px;font-weight:500;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.kpi .v{font-size:24px;line-height:32px;font-weight:600;margin-top:4px;letter-spacing:-.01em;font-variant-numeric:tabular-nums}.kpi .s{color:var(--muted);font-size:12px;line-height:16px;margin-top:2px}
.charts{display:grid;grid-template-columns:minmax(0,1.3fr) minmax(0,1.3fr) minmax(0,1fr);gap:16px;margin-bottom:32px}
.panel{padding:16px 20px 16px;display:flex;flex-direction:column;min-width:0}
.phd{display:flex;align-items:center;justify-content:space-between;gap:8px;min-height:24px}.rsel{font-size:12px;line-height:16px;height:24px;padding:0 22px 0 8px;border:0;box-shadow:inset 0 0 0 1px var(--border2);border-radius:6px;background:var(--surface);color:var(--text2);cursor:pointer}.rsel{appearance:none;-webkit-appearance:none;background-image:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='12' height='12' viewBox='0 0 12 12'%3E%3Cpath d='M3 4.5l3 3 3-3' fill='none' stroke='%23808a9b' stroke-width='1.5' stroke-linecap='round' stroke-linejoin='round'/%3E%3C/svg%3E");background-repeat:no-repeat;background-position:right 7px center}.panel>h2{min-height:24px;display:flex;align-items:center}
.rsel:focus-visible{outline:0;box-shadow:inset 0 0 0 1px var(--accent),0 0 0 3px var(--focus)}.panel h2{margin:0;font-size:14px;line-height:20px;font-weight:600}.panel .sub{color:var(--muted);font-size:12px;line-height:16px;margin-bottom:12px}
.chart{height:172px}.chart.auto{height:auto;min-height:96px}.chart.auto .sk{height:96px!important}.chart.auto .cempty{height:96px}.chart svg{display:block}.ax{font-size:11px;fill:var(--muted);font-variant-numeric:tabular-nums}.gr{stroke:var(--grid)}
.c-accepted{fill:var(--c-signed);background:var(--c-signed)}.c-published{fill:var(--c-sent);background:var(--c-sent)}.c-draft{fill:var(--c-draft);background:var(--c-draft)}.c-archived{fill:var(--c-archived);background:var(--c-archived)}.c-views{fill:var(--c-views);background:var(--c-views)}
.cempty{height:100%;display:grid;place-items:center;color:var(--muted);font-size:13px;border:1px dashed var(--border2);border-radius:6px;text-align:center;padding:12px}
.legend{display:flex;gap:16px;flex-wrap:wrap;font-size:12px;line-height:16px;color:var(--text2);margin-top:12px}.legend i{display:inline-block;width:8px;height:8px;border-radius:2px;margin-right:6px}
.av{display:inline-flex;align-items:center;justify-content:center;width:22px;height:22px;border-radius:50%;flex:none;object-fit:cover;background:var(--gray-bg);color:var(--text2);font-size:10px;font-weight:600;vertical-align:middle;margin-right:8px;overflow:hidden}.av.s{width:18px;height:18px;font-size:9px;margin-right:6px}.ow{display:inline-flex;align-items:center;white-space:nowrap;vertical-align:middle}
.owners{display:grid;gap:10px;max-height:208px;overflow-y:auto;align-content:start}.orow{display:grid;grid-template-columns:128px 1fr 20px;gap:10px;align-items:center;font-size:12px;line-height:16px}
.orow .on{color:var(--text2);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.orow .ob{display:flex;gap:2px;height:12px}.orow .ob i{display:block;height:12px;border-radius:2px;min-width:3px}.orow .ot{color:var(--muted);text-align:right;font-variant-numeric:tabular-nums}
.tabs{display:flex;gap:4px;border-bottom:1px solid var(--border);margin-bottom:16px;overflow-x:auto;scrollbar-width:none}.tabs::-webkit-scrollbar{display:none}
.tab{background:none;border:0;padding:8px 12px 10px;font-weight:500;color:var(--text2);cursor:pointer;border-bottom:2px solid transparent;margin-bottom:-1px;white-space:nowrap;border-radius:6px 6px 0 0}
.tab:hover{color:var(--text)}.tab.on{color:var(--link);border-bottom-color:var(--link)}.tab .c{margin-left:6px;padding:0 6px;border-radius:10px;background:var(--gray-bg);color:var(--gray);font-size:12px;font-weight:500;font-variant-numeric:tabular-nums}.tab.on .c{background:var(--focus);color:var(--text)}
.tab:focus-visible{box-shadow:inset 0 0 0 2px var(--focus)}
.filters{display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-bottom:12px}.filters #q{width:280px}
select.input{appearance:none;-webkit-appearance:none;padding-right:28px;background-image:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='12' height='12' viewBox='0 0 12 12'%3E%3Cpath d='M3 4.5l3 3 3-3' fill='none' stroke='%23808a9b' stroke-width='1.5' stroke-linecap='round' stroke-linejoin='round'/%3E%3C/svg%3E");background-repeat:no-repeat;background-position:right 9px center;cursor:pointer}
#sortSel{display:none}
.chk{display:inline-flex;align-items:center;gap:8px;color:var(--text2);font-size:13px;margin-left:4px;min-height:32px;cursor:pointer}.chk input{width:16px;height:16px;margin:0;accent-color:var(--accent)}
.count{margin-left:auto;color:var(--muted);font-size:13px;font-variant-numeric:tabular-nums}
.tablewrap{overflow-x:auto}
table{width:100%;border-collapse:collapse;min-width:960px}
th{text-align:left;font-size:12px;line-height:16px;font-weight:500;color:var(--muted);padding:0;border-bottom:1px solid var(--border);white-space:nowrap}
.sort{background:none;border:0;padding:10px 10px;font:inherit;color:inherit;cursor:pointer;display:inline-flex;align-items:center;gap:4px;width:100%;border-radius:0}th.num .sort{justify-content:flex-end}
.sort:hover{color:var(--text)}.sort:focus-visible{box-shadow:inset 0 0 0 2px var(--focus)}th[aria-sort] .sort{color:var(--text)}.sort .ar{color:var(--link)}
th:first-child .sort,td:first-child{padding-left:20px}th:last-child .sort,td:last-child{padding-right:20px}
td{padding:8px 10px;border-bottom:1px solid var(--border);vertical-align:middle;white-space:nowrap;font-variant-numeric:tabular-nums}
tr.row{cursor:pointer}tr.row:hover td,tr.row:focus-visible td{background:var(--surface2)}tr.row:focus-visible{outline:0;box-shadow:inset 0 0 0 2px var(--focus)}tbody tr:last-child td{border-bottom:0}
td.num,th.num{text-align:right}td.m{display:none}
td.c-co{width:100%;max-width:0;min-width:200px}.co{font-weight:500;color:var(--text);overflow:hidden;text-overflow:ellipsis}.cs{overflow:hidden;text-overflow:ellipsis}.mute{color:var(--muted)}.sm{font-size:12px;line-height:16px}
.stale{color:var(--orange);font-weight:600}
.lastc{position:relative}.rowact{position:absolute;right:12px;top:50%;transform:translateY(-50%);display:inline-flex;gap:6px;align-items:center;opacity:0;pointer-events:none;transition:opacity .12s;background:var(--surface2);box-shadow:-16px 0 12px 4px var(--surface2);padding-left:4px}tr.row:hover .rowact,tr.row:focus-visible .rowact,tr.row:has(:focus-visible) .rowact{opacity:1;pointer-events:auto}.rowact.mob{display:none}.pubbtn.sm{height:28px;padding:0 12px;font-size:12px}.pmodal{position:fixed;inset:0;z-index:80;display:none;align-items:center;justify-content:center;background:var(--scrim);padding:16px}.pmodal.on{display:flex}.pmodal .pbox{background:var(--surface);color:var(--text);border-radius:12px;max-width:440px;width:100%;padding:24px;box-shadow:var(--shadow-pop);max-height:calc(100dvh - 32px);overflow-y:auto}.pmodal h2{margin:0 0 16px;font-size:20px;line-height:28px;font-weight:600;letter-spacing:-.01em}.pmodal dl{display:grid;grid-template-columns:auto minmax(0,1fr);gap:8px 16px;margin:0 0 16px;font-size:14px}.pmodal dt{color:var(--text2)}.pmodal dd{margin:0;overflow-wrap:anywhere}.pmodal p{margin:0 0 16px;font-size:14px;color:var(--text2)}.pmodal .pact{display:flex;justify-content:flex-end;gap:8px}.pmodal .perr{color:var(--red);background:var(--red-bg);border-radius:6px;padding:8px 12px;font-size:13px;line-height:18px;margin:0 0 16px}.pmodal .perr[hidden]{display:none}
.cbtn{display:inline-flex;align-items:center;gap:6px;height:28px;padding:0 10px;border:0;border-radius:6px;background:var(--accent);color:#fff;font:inherit;font-size:12px;font-weight:500;cursor:pointer;text-decoration:none;white-space:nowrap}.cbtn:hover{background:var(--accent-h);color:#fff;text-decoration:none}.cbtn svg{width:14px;height:14px}.cbtn.ghost{background:var(--surface);color:var(--text);box-shadow:var(--shadow-btn)}.cbtn.ghost:hover{background:var(--surface);color:var(--text)}.links .cbtn{height:32px;padding:0 12px;font-size:14px}
.nosend{font-size:12px;line-height:16px;color:var(--muted);background:var(--surface2);border-radius:6px;padding:6px 10px;white-space:normal}.rowact .nosend{background:none;padding:0;white-space:nowrap}.rowact.desk .cbtn{width:28px;padding:0;justify-content:center}.rowact.desk{gap:4px;box-shadow:-10px 0 8px 2px var(--surface2)}
#toast{position:fixed;left:50%;bottom:28px;transform:translate(-50%,20px);background:var(--text);color:var(--surface);padding:10px 16px;border-radius:8px;font-size:13px;font-weight:500;box-shadow:var(--shadow-pop);opacity:0;transition:opacity .18s,transform .18s;z-index:100;pointer-events:none}#toast.on{opacity:1;transform:translate(-50%,0)}
details.internal{margin:0 0 24px;border-radius:8px;padding:8px 12px;background:var(--orange-bg);color:var(--orange);font-size:12px;line-height:18px}details.internal summary{cursor:pointer;font-weight:500}details.internal p{margin:8px 0 4px}details.internal a{color:var(--orange);text-decoration:underline}
.badge{display:inline-flex;align-items:center;height:20px;padding:0 6px;border-radius:4px;font-size:12px;font-weight:500;white-space:nowrap}
.b-signed{background:var(--green-bg);color:var(--green)}.b-published{background:var(--blue-bg);color:var(--blue)}.b-draft{background:var(--gray-bg);color:var(--gray)}.b-archived{background:var(--gray-bg);color:var(--muted)}.b-test{background:var(--orange-bg);color:var(--orange);margin-left:6px}.b-warn{background:var(--red-bg);color:var(--red)}
.empty{padding:48px 24px;text-align:center;color:var(--text2);display:grid;gap:4px;justify-items:center;white-space:normal}.empty svg{color:var(--muted);margin-bottom:8px}.empty b{color:var(--text);font-size:15px;font-weight:600}.empty .btn{margin-top:12px}
.alert{display:flex;gap:12px;align-items:center;justify-content:space-between;flex-wrap:wrap;background:var(--red-bg);color:var(--red);border-radius:8px;padding:12px 16px;margin-bottom:16px;font-weight:500}.alert[hidden]{display:none}
.sk{display:block;border-radius:4px;background:linear-gradient(90deg,var(--sk1) 25%,var(--sk2) 37%,var(--sk1) 63%);background-size:400% 100%;animation:sk 1.4s ease infinite}@keyframes sk{0%{background-position:100% 50%}100%{background-position:0 50%}}
.icon{display:grid;place-items:center;width:32px;height:32px;flex:none;border:0;border-radius:6px;background:none;color:var(--text2);cursor:pointer}.icon:hover{background:var(--surface2);color:var(--text)}
.drawer{position:fixed;top:0;right:0;bottom:0;width:min(520px,100%);background:var(--surface);box-shadow:var(--shadow-pop);transform:translateX(100%);visibility:hidden;transition:transform .2s cubic-bezier(.2,.8,.2,1),visibility 0s .2s;z-index:20;overflow-y:auto;overscroll-behavior:contain}
.drawer.on{transform:none;visibility:visible;transition:transform .2s cubic-bezier(.2,.8,.2,1)}.scrim{position:fixed;inset:0;background:var(--scrim);opacity:0;pointer-events:none;transition:opacity .2s;z-index:15}.scrim.on{opacity:1;pointer-events:auto}
.dh{position:sticky;top:0;background:var(--surface);padding:20px 24px 16px;border-bottom:1px solid var(--border);display:flex;justify-content:space-between;align-items:flex-start;gap:12px;z-index:1}.dh h2{margin:0 0 8px;font-size:20px;line-height:28px;font-weight:600;letter-spacing:-.01em}
.db{padding:20px 24px 32px}
.dstats{display:grid;grid-template-columns:repeat(3,1fr);border:1px solid var(--border);border-radius:8px;margin-bottom:16px}.dstats div{padding:12px 16px;border-left:1px solid var(--border);min-width:0}.dstats div:first-child{border-left:0}.dstats span{display:block;color:var(--text2);font-size:12px;line-height:16px}.dstats b{display:block;font-size:18px;line-height:24px;font-weight:600;margin-top:2px;font-variant-numeric:tabular-nums;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.links{display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-bottom:12px}.links .nosend{order:9;flex-basis:100%}
h3.sec{margin:0 0 8px;font-size:12px;line-height:16px;font-weight:600;color:var(--muted);text-transform:uppercase;letter-spacing:.04em}.note+h3.sec{margin-top:24px}
.dl{display:grid;grid-template-columns:152px 1fr;margin:0 0 24px;border-top:1px solid var(--border)}.dl dt,.dl dd{padding:8px 0;border-bottom:1px solid var(--border);margin:0}.dl dt{color:var(--text2)}.dl dd{min-width:0;overflow-wrap:break-word}
.vlist{border:1px solid var(--border);border-radius:8px}.vrow{border-bottom:1px solid var(--border);font-size:13px}.vrow:last-child{border-bottom:0}.vrow summary{list-style:none;cursor:pointer;padding:8px 12px;display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1.3fr) 72px;gap:12px;align-items:center;font-variant-numeric:tabular-nums}.vrow summary::-webkit-details-marker{display:none}.vrow summary:hover{background:var(--hover,rgba(127,127,127,.06))}.vrow summary:focus-visible{outline:2px solid var(--c-views);outline-offset:-2px}.vrow .vt,.vrow .vm{display:flex;flex-direction:column;min-width:0}.vrow .vm span{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.vrow .vd{color:var(--muted);text-align:right;white-space:nowrap;display:flex;flex-direction:column;align-items:flex-end}.vsum{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:1px;background:var(--border);border:1px solid var(--border);border-radius:8px;overflow:hidden;margin:0 0 12px}.vsum>div{background:var(--surface);padding:8px 12px;display:flex;flex-direction:column;gap:2px;min-width:0}.vsum b{font-size:15px;font-weight:600}@media(max-width:480px){.vsum{grid-template-columns:repeat(2,minmax(0,1fr))}}.vrow[open] summary{background:var(--hover,rgba(127,127,127,.06))}.vdl{margin:0;padding:0 12px 4px;border-top:0}
.vheat{display:flex;align-items:center;gap:10px;margin:4px 12px 12px}.vdl dt:last-of-type,.vdl dd:last-of-type{border-bottom:0}.vbtn{all:unset;cursor:pointer;color:var(--c-views);font-weight:600;border-radius:4px;padding:1px 3px;margin:0 -3px}.vbtn:hover{text-decoration:underline}.vbtn:focus-visible{outline:2px solid var(--c-views)}
.hrow summary{grid-template-columns:minmax(0,1fr) auto}.hrow .vm{text-align:right;align-items:flex-end}.hrow .av{margin-right:0}.hrow .hw{display:flex;align-items:center;gap:8px;min-width:0}.hrow .hw b{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.hchg{list-style:none;margin:0;padding:4px 12px 10px;display:flex;flex-direction:column;gap:8px}.hchg li{font-size:13px;line-height:19px}.hchg .hl{font-weight:600;display:block;margin-bottom:2px}.hdel{background:rgba(223,27,65,.10);color:var(--text);text-decoration:line-through;text-decoration-color:rgba(223,27,65,.6);border-radius:3px;padding:1px 4px;display:inline-block;white-space:pre-wrap;word-break:break-word}.hadd{background:rgba(30,166,114,.14);color:var(--text);border-radius:3px;padding:1px 4px;display:inline-block;white-space:pre-wrap;word-break:break-word}.hk{font-size:11px;font-weight:600;text-transform:uppercase;letter-spacing:.04em;color:var(--muted);margin-right:6px}.hopen{display:inline-flex;margin:4px 12px 12px}#hist{margin-bottom:24px}#hist .note{margin-top:12px}
.note{font-size:12px;line-height:18px;color:var(--muted);margin:16px 0 0}
.modal{position:fixed;inset:0;background:var(--scrim);display:none;align-items:flex-start;justify-content:center;padding:48px 16px;z-index:30;overflow-y:auto}.modal.on{display:flex}
.mbox{position:relative;width:100%;max-width:640px;background:var(--surface);border-radius:12px;box-shadow:var(--shadow-pop)}
.mh{padding:20px 24px 16px;border-bottom:1px solid var(--border);display:flex;justify-content:space-between;gap:12px;align-items:flex-start}.mh h2{margin:0;font-size:20px;line-height:28px;font-weight:600;letter-spacing:-.01em}.mh p{margin:4px 0 0;color:var(--text2)}
.mb{padding:4px 24px 24px}.ms{padding:20px 0;border-bottom:1px solid var(--border)}.ms:last-child{border-bottom:0;padding-bottom:0}
.ms h3{margin:0 0 8px;font-size:14px;font-weight:600}.ms ol{margin:0;padding-left:18px;color:var(--text2)}.ms li{margin:6px 0}.ms p{margin:0 0 8px;color:var(--text2)}.ms code{font:12.5px/18px ui-monospace,SFMono-Regular,Menlo,monospace;color:var(--text)}
.cp{display:flex;align-items:flex-start;gap:8px;margin:8px 0;min-width:0}.cp code{flex:1;min-width:0;display:block;background:var(--surface2);border-radius:6px;box-shadow:inset 0 0 0 1px var(--border);padding:7px 10px;white-space:pre;overflow-x:auto}
.keys{border:1px solid var(--border);border-radius:8px;margin-top:8px}.keys div{display:flex;justify-content:space-between;align-items:center;gap:12px;padding:8px 12px;border-bottom:1px solid var(--border);font-size:13px}.keys div:last-child{border-bottom:0}
.warn,.ms p.warn{background:var(--orange-bg);color:var(--orange);border-radius:6px;padding:8px 12px;font-size:13px;margin:12px 0}.keys strong{color:var(--text)}.keys div>span{min-width:0}
@media(max-width:1100px){.kpis{grid-template-columns:repeat(3,minmax(0,1fr))}.charts{grid-template-columns:repeat(2,minmax(0,1fr))}.charts .panel:last-child{grid-column:1/-1}}
@media(max-width:1000px){#sortSel{display:block}
 table{min-width:0}thead{display:none}td.d{display:none}
 tr.row{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:2px 12px;padding:12px 16px;border-bottom:1px solid var(--border)}tbody tr.row:last-child{border-bottom:0}
 tr.row td{padding:0!important;border:0;white-space:normal}td.c-st{justify-self:end}td.m{display:block;grid-column:1/-1;color:var(--text2);font-size:13px;margin-top:4px}.rowact.mob{display:flex;position:static;transform:none;opacity:1;pointer-events:auto;background:none;box-shadow:none;padding:0;margin-top:10px}.rowact.mob .cbtn,.rowact.mob .pubbtn{height:36px;font-size:13px}.rowact.mob .cbtn{min-width:36px;justify-content:center}.rowact.mob .nosend{display:none}
 td.c-co{width:auto;max-width:none;min-width:0}.co,.cs{white-space:normal}
}
@media(max-width:720px){main{padding:20px 16px 48px}.top{padding:0 16px}.who span{display:none}h1{font-size:24px;line-height:32px}
 .kpis{grid-template-columns:repeat(2,minmax(0,1fr))}.kpi{padding:12px 16px}.kpi .v{font-size:20px;line-height:28px}.charts{grid-template-columns:minmax(0,1fr);margin-bottom:24px}
 .btn,.input{height:40px}.input{font-size:16px}.tab{padding:10px 12px 12px}.icon{width:40px;height:40px}
 .tabs{margin-right:-16px;padding-right:16px;-webkit-mask-image:linear-gradient(90deg,#000 calc(100% - 32px),transparent);mask-image:linear-gradient(90deg,#000 calc(100% - 32px),transparent)}
 .filters #q{width:100%}.filters select.input{flex:1;min-width:0}.chk{width:100%;margin-left:0;min-height:40px}.count{display:none}
 .drawer{width:100%}.dh{padding:16px 16px 12px}.db{padding:16px 16px 32px}.dl{grid-template-columns:124px 1fr}
 .modal{padding:0;align-items:flex-end}.mbox{border-radius:12px 12px 0 0;max-height:92dvh;overflow-y:auto}.mh{padding:16px 16px 12px;position:sticky;top:0;background:var(--surface);z-index:1;border-radius:12px 12px 0 0}.mb{padding:4px 16px 24px}.mh h2{font-size:18px;line-height:24px}}
</style></head><body>
<header class="top"><div class="brand">${BRAND_MARK}Proposals</div>${accountMenu(safeEmail, "dashboard")}</header>
<main>
<h1>Proposals</h1><p class="lede" id="lede">Every proposal from the generator.</p>
<div class="alert" id="err" role="alert" hidden><span>We could not load the proposals. Check your connection and try again.</span><button class="btn" id="retry" type="button">Try again</button></div>
<section class="kpis card" id="kpis" aria-label="Summary" aria-busy="true">${'<div class="kpi"><span class="sk" style="width:60%;height:14px"></span><span class="sk" style="width:40%;height:24px;margin-top:10px"></span><span class="sk" style="width:50%;height:10px;margin-top:10px"></span></div>'.repeat(6)}</section>
<section class="charts">
 <div class="panel card"><div class="phd"><h2>Proposals created</h2><select class="rsel" id="rgWeeks" aria-label="Time range"><option value="30">30 days</option><option value="90">90 days</option><option value="365">1 year</option><option value="1095">3 years</option></select></div><div class="sub" id="sbWeeks">Per day, by status today</div><div class="chart" id="chWeeks"><span class="sk" style="height:100%"></span></div><div class="legend" id="lgWeeks"></div></div>
 <div class="panel card"><div class="phd"><h2>Customer views</h2><select class="rsel" id="rgViews" aria-label="Time range"><option value="30">30 days</option><option value="90">90 days</option><option value="365">1 year</option><option value="1095">3 years</option></select></div><div class="sub" id="sbViews">Per day, last 30 days</div><div class="chart" id="chViews"><span class="sk" style="height:100%"></span></div><div class="legend" id="lgViews"></div></div>
 <div class="panel card"><h2>By owner</h2><div class="sub">Proposals per person</div><div class="chart auto" id="chOwners"><span class="sk" style="height:100%"></span></div></div>
</section>
<nav class="tabs" id="tabs" aria-label="Proposal status"></nav>
<div class="filters">
 <input class="input" id="q" type="search" placeholder="Search company, owner or signer" aria-label="Search proposals">
 <select class="input" id="owner" aria-label="Filter by owner"><option value="">All owners</option></select>
 <select class="input" id="sortSel" aria-label="Sort by"></select>
 <label class="chk"><input type="checkbox" id="tests"> Show test proposals</label>
 <span class="count" id="count" aria-live="polite"></span>
</div>
<div class="tablewrap card"><table><thead><tr id="thead"></tr></thead><tbody id="tbody">${'<tr><td style="padding:14px 20px"><span class="sk" style="width:38%;height:14px"></span><span class="sk" style="width:24%;height:10px;margin-top:8px"></span></td></tr>'.repeat(6)}</tbody></table></div>
<p class="note" id="note"></p>
</main>
<div class="modal" id="mcp" role="dialog" aria-modal="true" aria-labelledby="mcpT"><div class="mbox">
<div class="mh"><div><h2 id="mcpT">Connect your Claude or MCP client</h2><p>Use the proposal generator from your own Claude. It signs in as you: it can list every proposal, create drafts, and change your own.</p></div><button class="icon" id="mcpX" type="button" aria-label="Close">${X}</button></div>
<div class="mb">
<section class="ms"><h3>Claude on the web or desktop</h3><ol>
<li>Open <a href="https://claude.ai/settings/connectors" target="_blank" rel="noopener">Claude Settings, Connectors</a> and click <strong>Add custom connector</strong>.</li>
<li>Name it <strong>Acme Proposals</strong> and paste this URL:<div class="cp"><code id="cUrl"></code><button class="btn" type="button" data-copy="cUrl">Copy</button></div></li>
<li>Click <strong>Connect</strong>, then sign in with your work email and the Slack code.</li></ol></section>
<section class="ms"><h3>Claude Code</h3><p>Run this in your terminal:</p><div class="cp"><code id="cCode"></code><button class="btn" type="button" data-copy="cCode">Copy</button></div>
<p>Then type <code>/mcp</code> in Claude Code, pick <strong>acme-proposals</strong> and sign in with your work email.</p></section>
<section class="ms"><h3>Other MCP clients</h3><p>Any client that supports remote MCP with OAuth works with the same URL. If yours only takes a header, create a personal key.</p>
<button class="btn" id="mkKey" type="button">Create personal key</button><div id="keyOut"></div></section>
<section class="ms"><h3>Your connections</h3><div id="keyList" class="mute">Loading…</div></section>
</div></div></div>
<div class="scrim" id="scrim"></div><aside class="drawer" id="drawer" role="dialog" aria-modal="true" aria-labelledby="dT"></aside>
<script>
const $=(id)=>document.getElementById(id);
const esc=(s)=>String(s==null?"":s).replace(/[&<>"']/g,(c)=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
const XI='${X}';
const DAY=864e5,STALE=14;let D=null,tab="active",sortKey="created_at",sortDir=-1,lastRow=null;
const fmtDate=(t)=>t?new Date(t).toLocaleDateString("en-US",{month:"short",day:"numeric",year:"numeric",timeZone:"America/New_York"}):"";
const fdur=(sec)=>{sec=Math.round(Number(sec)||0);if(sec<60)return sec+"s";if(sec<3600)return Math.floor(sec/60)+"m "+String(sec%60).padStart(2,"0")+"s";return Math.floor(sec/3600)+"h "+String(Math.floor(sec%3600/60)).padStart(2,"0")+"m"};const scr=(px,v)=>{const h=Number(v.screen_px)||0;return h?(Math.round(px/h*10)/10).toLocaleString("en-US")+" screens":""};const vstat=(v)=>{const o={};if(v.seconds!=null){const idle=Math.min(Number(v.idle_seconds)||0,v.seconds);o.time=fdur(v.seconds)+(v.idle_seconds!=null?" ("+fdur(v.seconds-idle)+" active, "+fdur(idle)+" idle)":"")}if(v.open_seconds!=null&&v.open_seconds>(v.seconds||0)+5)o.open=fdur(v.open_seconds)+(v.seconds!=null?" ("+fdur(v.open_seconds-v.seconds)+" in another tab or app)":"");if(v.scroll_px!=null){const k=scr(v.scroll_px,v);o.scrolled=Number(v.scroll_px).toLocaleString("en-US")+" px"+(k?" · "+k:"")}if(v.page_px){const k=scr(v.page_px,v);o.page=Number(v.page_px).toLocaleString("en-US")+" px"+(k?" · "+k:"")}if(v.scroll_ups!=null)o.ups=v.scroll_ups?v.scroll_ups+(v.scroll_ups===1?" time":" times"):"Never";return o};const vsum=(vs)=>{const t=vs.filter((v)=>v.seconds!=null);if(!t.length)return"";const tot=t.reduce((a,v)=>a+(Number(v.seconds)||0),0);const rd=vs.filter((v)=>v.scroll_pct!=null);const avgR=rd.length?Math.round(rd.reduce((a,v)=>a+Number(v.scroll_pct),0)/rd.length):null;const full=rd.filter((v)=>v.scroll_pct>=90).length;const sc=vs.filter((v)=>v.scroll_px!=null&&v.screen_px);const scs=sc.reduce((a,v)=>a+v.scroll_px/v.screen_px,0);const items=[["Total time on page",fdur(tot)],["Average per view",fdur(tot/t.length)],["Longest view",fdur(Math.max(...t.map((v)=>Number(v.seconds)||0)))],avgR!=null?["Average read depth",avgR+"%"]:null,rd.length?["Read to the end",full+" of "+rd.length+" views"]:null,sc.length?["Total scrolled",(Math.round(scs*10)/10).toLocaleString("en-US")+" screens"]:null].filter(Boolean);return'<div class="vsum">'+items.map(([k,x])=>'<div><span class="mute sm">'+k+'</span><b class="num">'+esc(x)+'</b></div>').join("")+'</div>'};const fmtTime=(t)=>t?new Date(t).toLocaleString("en-US",{month:"short",day:"numeric",hour:"numeric",minute:"2-digit",timeZone:"America/New_York"})+" ET":"";
const ago=(t)=>{if(!t)return"";const d=(Date.now()-Date.parse(t))/1e3;if(d<3600)return Math.max(1,Math.round(d/60))+"m ago";if(d<86400)return Math.round(d/3600)+"h ago";return Math.round(d/86400)+"d ago"};
const who=(e)=>e?e.split("@")[0].replace(/^./,(c)=>c.toUpperCase()):"";
const HS=${HS};
const avKey=(n)=>String(n||"").normalize("NFD").replace(/[\u0300-\u036f]/g,"").split(" ")[0].toLowerCase();
const av=(n,c)=>{const u=HS[avKey(n)];const cl="av"+(c?" "+c:"");return u?'<img class="'+cl+'" src="'+u+'" alt="" loading="lazy" width="22" height="22">':'<span class="'+cl+'" aria-hidden="true">'+esc(String(n||"?").split(" ").map((w)=>w[0]||"").join("").slice(0,2).toUpperCase())+'</span>'};
const ownerTag=(p,c)=>'<span class="ow">'+av(ownerName(p),c)+esc(ownerName(p))+'</span>';
const ownerName=(p)=>p.owner==="agent@example.com"?(p.account_lead?p.account_lead.split(" ")[0]:"Agent service"):who(p.owner);
function daysOpen(p){const start=p.published_at||p.created_at;const end=p.accepted_at||(p.status==="archived"?p.updated_at:null)||new Date().toISOString();return Math.max(0,Math.floor((Date.parse(end)-Date.parse(start))/DAY))}
function money(t){const m=String(t||"").match(/[0-9][0-9,]*(?:[.][0-9]+)?/);return m?Number(m[0].replace(/,/g,"")):0}
function amt(t){if(!t)return "";const m=String(t).match(/[0-9][0-9,]*(?:[.][0-9]+)?/);if(!m)return esc(t);const n=Number(m[0].replace(/,/g,""));return "$"+n.toLocaleString("en-US",{minimumFractionDigits:n%1?2:0,maximumFractionDigits:2})}
const STATUS={accepted:["Signed","b-signed"],published:["Sent","b-published"],draft:["Draft","b-draft"],archived:["Archived","b-archived"]};
const DELIV={sent:["Delivered","b-signed"],pending:["Sending","b-draft"],retrying:["Retrying","b-test"],dead_letter:["Failed","b-warn"]};
const badge=(p)=>'<span class="badge '+STATUS[p.status][1]+'">'+STATUS[p.status][0]+'</span>'+(p.is_test?'<span class="badge b-test">Test</span>':"");
const TABS=[["active","Active",(p)=>p.status==="draft"||p.status==="published"],["published","Sent",(p)=>p.status==="published"],["draft","Drafts",(p)=>p.status==="draft"],["accepted","Signed",(p)=>p.status==="accepted"],["archived","Archived",(p)=>p.status==="archived"],["all","All",()=>true]];
const COLS=[["company","Company"],["status","Status"],["owner","Owner"],["total","Total","num"],["created_at","Created"],["days","Days open","num"],["edits","Edits","num"],["views","Views","num"],["last_viewed_at","Last viewed"],["accepted_at","Signed"]];
$("sortSel").innerHTML=COLS.map((c)=>'<option value="'+c[0]+'">Sort: '+c[1]+'</option>').join("");
function base(){const t=$("tests").checked,o=$("owner").value,q=$("q").value.trim().toLowerCase();return D.proposals.filter((p)=>(t||!p.is_test)&&(!o||ownerName(p)===o)&&(!q||[p.company,p.owner,p.account_lead,p.prepared_for,p.signer_name,p.signer_email,p.plan].join(" ").toLowerCase().includes(q)))}
function val(p,k){if(k==="days")return daysOpen(p);if(k==="total")return money(p.total);if(k==="owner")return ownerName(p);if(k==="company")return String(p.company).toLowerCase();return p[k]==null?"":p[k]}
const OPEN_ICON='<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M7 17L17 7"/><path d="M8 7h9v9"/></svg>';const LINK_ICON='<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10 13a5 5 0 0 0 7.07 0l3-3a5 5 0 0 0-7.07-7.07l-1.5 1.5"/><path d="M14 11a5 5 0 0 0-7.07 0l-3 3a5 5 0 0 0 7.07 7.07l1.5-1.5"/></svg>';
function custUrl(p){return p.status==='draft'||p.status==='archived'?null:p.public_url}
function canPub(p){return p.status==='draft'&&D&&D.me&&(D.me.role==='admin'||D.me.role==='service'||p.owner===D.me.email)}
const pubBtn=(p,c)=>'<button type="button" class="btn btn-primary pubbtn'+(c?' '+c:'')+'" data-pub="'+esc(p.id)+'" title="Publish so the customer can open and sign it">Publish</button>';
function rowAct(p,k){const u=custUrl(p);if(!u&&canPub(p))return '<span class="rowact '+k+'">'+pubBtn(p,'sm')+'</span>';if(!u)return '<span class="rowact '+k+'"><span class="nosend">'+(p.status==='draft'?'Not sent yet':'Archived')+'</span></span>';return '<span class="rowact '+k+'"><button type="button" class="cbtn" data-cust="'+esc(u)+'" title="Copy the customer link" aria-label="Copy customer link for '+esc(p.company)+'">'+LINK_ICON+'</button><a class="cbtn ghost" target="_blank" rel="noopener" href="'+esc(u)+'" title="View proposal" aria-label="View proposal for '+esc(p.company)+'">'+OPEN_ICON+'</a></span>'}
const daysCell=(p)=>{const d=daysOpen(p);if(p.status==="draft")return'<span class="mute">'+d+'</span>';if(p.status==="published"&&d>=STALE)return'<span class="stale" title="Sent '+d+' days ago and not signed yet">'+d+'</span>';return String(d)};
function render(){
 if(!D)return;const b=base();const f=TABS.find((t)=>t[0]===tab)[2];
 $("tabs").innerHTML=TABS.map((t)=>'<button class="tab'+(t[0]===tab?" on":"")+'" data-t="'+t[0]+'"'+(t[0]===tab?' aria-current="true"':"")+'>'+t[1]+'<span class="c">'+b.filter(t[2]).length+'</span></button>').join("");
 const rows=b.filter(f).sort((a,c)=>{const x=val(a,sortKey),y=val(c,sortKey);return (x>y?1:x<y?-1:0)*sortDir});
 const cols=COLS.filter((c)=>c[0]!=="accepted_at"||rows.some((p)=>p.accepted_at));
 $("sortSel").value=sortKey;$("count").textContent=rows.length+(rows.length===1?" proposal":" proposals");
 $("thead").innerHTML=cols.map((c)=>'<th class="'+(c[2]||"")+'"'+(sortKey===c[0]?' aria-sort="'+(sortDir>0?"ascending":"descending")+'"':"")+'><button class="sort" type="button" data-k="'+c[0]+'">'+c[1]+(sortKey===c[0]?'<span class="ar" aria-hidden="true">'+(sortDir>0?"↑":"↓")+'</span>':"")+'</button></th>').join("");
 const cell={company:(p)=>'<td class="c-co"><div class="co">'+esc(p.company)+'</div><div class="mute sm cs">'+esc(p.prepared_for||p.plan||"")+'</div></td>',status:(p)=>'<td class="c-st">'+badge(p)+'</td>',owner:(p)=>'<td class="d">'+ownerTag(p)+'</td>',total:(p)=>'<td class="d num">'+(p.total?amt(p.total):'<span class="mute">–</span>')+'</td>',created_at:(p)=>'<td class="d">'+fmtDate(p.created_at)+'</td>',days:(p)=>'<td class="d num">'+daysCell(p)+'</td>',edits:(p)=>'<td class="d num">'+(p.edits||'<span class="mute">0</span>')+'</td>',views:(p)=>'<td class="d num">'+(p.views?'<button type="button" class="vbtn" data-views="'+esc(p.id)+'" title="See every view" aria-label="See '+p.views+' views of '+esc(p.company)+'">'+p.views+(p.visitors>1?'<span class="mute sm"> · '+p.visitors+' people</span>':"")+'</button>':'<span class="mute">0</span>')+'</td>',last_viewed_at:(p)=>'<td class="d">'+(p.last_viewed_at?ago(p.last_viewed_at):'<span class="mute">Never</span>')+'</td>',accepted_at:(p)=>'<td class="d">'+(p.accepted_at?fmtDate(p.accepted_at):"")+'</td>'};
 const meta=(p)=>'<td class="m">'+[esc(ownerName(p)),p.total?amt(p.total):"",(p.status==="accepted"?"signed "+fmtDate(p.accepted_at):daysCell(p)+(daysOpen(p)===1?" day open":" days open")),p.views+(p.views===1?" view":" views")].filter(Boolean).join(" · ")+rowAct(p,"mob")+'</td>';
 $("tbody").innerHTML=rows.length?rows.map((p)=>'<tr class="row" tabindex="0" data-id="'+esc(p.id)+'" aria-label="Open '+esc(p.company)+'">'+cols.map((c,i)=>i===cols.length-1?cell[c[0]](p).replace('<td class="d','<td class="lastc d').replace('</td>',rowAct(p,"desk")+'</td>'):cell[c[0]](p)).join("")+meta(p)+'</tr>').join(""):'<tr><td colspan="'+(cols.length+1)+'"><div class="empty"><svg width="32" height="32" viewBox="0 0 32 32" fill="none" aria-hidden="true"><circle cx="14" cy="14" r="8.5" stroke="currentColor" stroke-width="1.5"/><path d="M20.5 20.5L27 27" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg><b>No proposals match</b><span>Try a different search, owner or tab.</span><button class="btn" type="button" id="clr">Clear filters</button></div></td></tr>';
 kpis(b);charts(b);
}
function kpis(b){
 const active=b.filter((p)=>p.status==="published"),signed=b.filter((p)=>p.status==="accepted"),drafts=b.filter((p)=>p.status==="draft");
 const sent=b.filter((p)=>p.published_at).length;const rate=sent?Math.round(signed.length/sent*100):0;
 const avgOpen=active.length?Math.round(active.reduce((s,p)=>s+daysOpen(p),0)/active.length):0;
 const signedVal=signed.reduce((s,p)=>s+money(p.total),0);const v=b.reduce((s,p)=>s+p.views,0);
 const k=[["Total proposals",b.length,drafts.length+" drafts"],["Awaiting signature",active.length,"avg "+avgOpen+" days open"],["Signed",signed.length,rate+"% of sent"],["Signed value",signedVal?"$"+signedVal.toLocaleString():"$0","first-year totals"],["Customer views",v,b.filter((p)=>p.views).length+" proposals viewed"],["Avg edits",b.length?(b.reduce((s,p)=>s+p.edits,0)/b.length).toFixed(1):"0","per proposal"]];
 $("kpis").removeAttribute("aria-busy");$("kpis").innerHTML=k.map((x)=>'<div class="kpi"><div class="l">'+x[0]+'</div><div class="v">'+x[1]+'</div><div class="s">'+x[2]+'</div></div>').join("");
}
function bars(el,labels,series,cls,emptyMsg){const tot=labels.map((_,i)=>series.reduce((s,ser)=>s+ser[i],0));const peak=Math.max(...tot);
 if(!peak){el.innerHTML='<div class="cempty">'+emptyMsg+'</div>';return}
 const W=Math.max(220,Math.floor(el.clientWidth)),HH=172,H=HH-20,P=24,T=6,n=labels.length;const max=Math.max(4,Math.ceil(peak/4)*4);const bw=(W-P-4)/n;const bar=Math.max(3,Math.min(28,bw*.64));
 const every=Math.max(1,Math.ceil(n/Math.max(1,Math.floor((W-P)/48))));
 let g='<svg width="'+W+'" height="'+HH+'" viewBox="0 0 '+W+' '+HH+'" role="img" aria-label="'+esc(el.dataset.label||"Chart")+'">';for(let i=0;i<=4;i++){const y=Math.round(T+(H-T)*(i/4))+.5;g+='<line class="gr" x1="'+P+'" x2="'+W+'" y1="'+y+'" y2="'+y+'"/><text class="ax" x="'+(P-6)+'" y="'+(y+4)+'" text-anchor="end">'+Math.round(max*(1-i/4))+'</text>'}
 labels.forEach((l,i)=>{let y=H;const cx=P+i*bw+bw/2;series.forEach((ser,j)=>{const hh=(H-T)*ser[i]/max;y-=hh;if(hh>0)g+='<rect class="'+cls[j]+'" x="'+(cx-bar/2)+'" y="'+(y+(hh>3?1:0))+'" width="'+bar+'" height="'+(hh>3?hh-1:hh)+'" rx="2"><title>'+esc(l)+': '+ser[i]+(series.length>1?" "+STATUS[cls[j].slice(2)][0].toLowerCase():"")+'</title></rect>'});if((n-1-i)%every===0)g+='<text class="ax" x="'+(i===n-1?W:cx)+'" y="'+(HH-4)+'" text-anchor="'+(i===n-1?"end":"middle")+'">'+esc(l)+'</text>'});
 el.innerHTML=g+'</svg>'}
const RANGES={30:"30 days",90:"90 days",365:"1 year",1095:"3 years"};
function rget(k){try{const v=localStorage.getItem("pg-range-"+k);return RANGES[v]?+v:30}catch(e){return 30}}
function rset(k,v){try{localStorage.setItem("pg-range-"+k,String(v))}catch(e){}}
// Buckets: by day for 30 and 90 days, by week for 1 year, by month for 3 years. Dates in ET.
function buckets(days){const et=(t)=>new Date(t).toLocaleDateString("en-CA",{timeZone:"America/New_York"});
 if(days<=90){const ks=[];for(let i=days-1;i>=0;i--)ks.push(et(Date.now()-i*DAY));return{unit:"day",keys:ks,key:et,lab:(k)=>new Date(k+"T12:00:00Z").toLocaleDateString("en-US",{month:"short",day:"numeric"})}}
 if(days<=365){const wk=(t)=>{const d=new Date(et(t)+"T12:00:00Z");d.setUTCDate(d.getUTCDate()-((d.getUTCDay()+6)%7));return d.toISOString().slice(0,10)};const ks=[];for(let i=51;i>=0;i--)ks.push(wk(Date.now()-i*7*DAY));return{unit:"week",keys:ks,key:wk,lab:(k)=>new Date(k+"T12:00:00Z").toLocaleDateString("en-US",{month:"short",day:"numeric"})}}
 const mo=(t)=>et(t).slice(0,7);const ks=[];const n=new Date(et(Date.now())+"T12:00:00Z");for(let i=35;i>=0;i--){const d=new Date(Date.UTC(n.getUTCFullYear(),n.getUTCMonth()-i,1));ks.push(d.toISOString().slice(0,7))}
 return{unit:"month",keys:ks,key:mo,lab:(k)=>new Date(k+"-15T12:00:00Z").toLocaleDateString("en-US",{month:"short",timeZone:"UTC"})+" '"+k.slice(2,4)}}
function charts(b){
 const sts=["accepted","published","draft","archived"];
 const rw=rget("created");$("rgWeeks").value=String(rw);const bw=buckets(rw);const iw=new Map(bw.keys.map((k,i)=>[k,i]));
 const ser=sts.map(()=>bw.keys.map(()=>0));b.forEach((p)=>{const j=sts.indexOf(p.status);const i=iw.get(bw.key(p.created_at));if(j>=0&&i!=null)ser[j][i]++});
 
 $("chWeeks").dataset.label="Proposals created per "+bw.unit+", last "+RANGES[rw];bars($("chWeeks"),bw.keys.map(bw.lab),ser,sts.map((s)=>"c-"+s),"No proposals in the last "+RANGES[rw]);
 const tc=ser.reduce((s,x)=>s+x.reduce((a,c)=>a+c,0),0);$("sbWeeks").textContent=tc+(tc===1?" proposal":" proposals")+" in "+RANGES[rw]+" · per "+bw.unit+", by status today";
 $("lgWeeks").innerHTML=sts.map((s)=>'<span><i class="c-'+s+'"></i>'+STATUS[s][0]+'</span>').join("");
 const ids=new Set(b.map((p)=>p.id));const rv=rget("views");$("rgViews").value=String(rv);const bv=buckets(rv);const ivx=new Map(bv.keys.map((k,i)=>[k,i]));
 const vc=bv.keys.map(()=>0);(D.view_times||D.views.map((v)=>[v.proposal_id,v.viewed_at])).forEach(([pid,t])=>{if(!ids.has(pid))return;const i=ivx.get(bv.key(t));if(i!=null)vc[i]++});
 $("chViews").dataset.label="Customer views per "+bv.unit+", last "+RANGES[rv];bars($("chViews"),bv.keys.map(bv.lab),[vc],["c-views"],"No customer views in the last "+RANGES[rv]);
 const tv=vc.reduce((s,x)=>s+x,0);$("sbViews").textContent=tv+(tv===1?" view":" views")+" in "+RANGES[rv]+" · per "+bv.unit;$("lgViews").innerHTML='<span><i class="c-views"></i>Customer views</span>';
 const owners={};b.forEach((p)=>{const o=ownerName(p);owners[o]=owners[o]||[0,0,0];owners[o][p.status==="accepted"?0:p.status==="published"?1:2]++});
 const os=Object.entries(owners).sort((a,c)=>(c[1][0]+c[1][1]+c[1][2])-(a[1][0]+a[1][1]+a[1][2]));const max=Math.max(1,...os.map((o)=>o[1][0]+o[1][1]+o[1][2]));
 $("chOwners").innerHTML=os.length?'<div class="owners">'+os.map((o)=>{const t=o[1][0]+o[1][1]+o[1][2];return'<div class="orow" title="'+esc(o[0])+': '+o[1][0]+' signed, '+o[1][1]+' sent, '+o[1][2]+' draft or archived"><span class="on">'+av(o[0],"s")+esc(o[0])+'</span><span class="ob">'+[["accepted",0],["published",1],["draft",2]].map(([k,j])=>o[1][j]?'<i class="c-'+k+'" style="width:'+(100*o[1][j]/max)+'%"></i>':"").join("")+'</span><span class="ot">'+t+'</span></div>'}).join("")+'</div>':'<div class="cempty">No proposals to show</div>';
}
function viewRows(vs){const asc=[...vs].sort((a,b)=>a.viewed_at<b.viewed_at?-1:1);const num=new Map();const seen=new Set();const out=asc.map((v)=>{const k=v.visitor_hash||v.id;if(!num.has(k))num.set(k,num.size+1);const returning=seen.has(k);seen.add(k);const sec=v.seconds;const dur=sec==null?"":fdur(sec);return Object.assign({},v,{who:"Person "+num.get(k),returning,dur,place:[v.city,v.region&&v.region!==v.city?v.region:"",v.country?(CN(v.country)):""].filter(Boolean).join(", "),devLabel:v.device?v.device[0].toUpperCase()+v.device.slice(1)+(v.os?" · "+v.os:""):v.os||""})});return out.reverse()}
const CN=(c)=>{try{return new Intl.DisplayNames(["en"],{type:"region"}).of(c)||c}catch(e){return c}};
function open(id,focusViews){const p=D.proposals.find((x)=>x.id===id);if(!p)return;const vs=D.views.filter((v)=>v.proposal_id===id);
 const row=(k,v)=>v?'<dt>'+k+'</dt><dd>'+v+'</dd>':"";const dv=p.accept_delivery?(DELIV[p.accept_delivery]||[p.accept_delivery,"b-warn"]):null;
 const ext=(href,label)=>'<a class="btn" target="_blank" rel="noopener" href="'+esc(href)+'">'+label+' <span aria-hidden="true">↗</span></a>';
 $("drawer").innerHTML='<div class="dh"><div><h2 id="dT">'+esc(p.company)+'</h2><div>'+badge(p)+'</div></div><button class="icon" id="x" type="button" aria-label="Close">'+XI+'</button></div><div class="db">'+
 '<div class="dstats"><div><span>Total</span><b>'+(p.total?amt(p.total):"–")+'</b></div><div><span>Days open</span><b>'+daysOpen(p)+'</b></div><div><span>Customer views</span><b>'+p.views+'</b></div></div>'+
 (custUrl(p)?'<div class="links"><button type="button" class="cbtn" data-cust="'+esc(p.public_url)+'">'+LINK_ICON+'Copy customer link</button>'+ext(p.public_url,"View proposal"):'<div class="links">'+(canPub(p)?pubBtn(p):'')+'<span class="nosend">'+(p.status==='draft'?'Not published yet. The customer link appears once it is published.':'Archived. The customer link is closed.')+'</span>')+(p.signed_url?ext(p.signed_url,"Signed copy"):"")+(p.hubspot_deal_id?ext("https://app.hubspot.com/contacts/YOUR_HUBSPOT_PORTAL_ID/record/0-3/"+p.hubspot_deal_id,"HubSpot deal"):"")+'</div>'+'<details class="internal"><summary>Internal only</summary><p>Team draft view. Never send this link to a customer. Send the customer link above.</p><a target="_blank" rel="noopener" href="'+esc(p.draft_url)+'">Open internal draft</a></details>'+
 '<h3 class="sec">Details</h3><dl class="dl">'+row("Owner",ownerTag(p)+' <span class="mute sm">'+esc(p.owner)+'</span>')+row("Account lead",esc(p.account_lead))+row("Prepared for",esc(p.prepared_for))+row("Plan",esc(p.plan))+row("Created",fmtTime(p.created_at))+row("Sent",fmtTime(p.published_at))+row("Signed",fmtTime(p.accepted_at))+row("Signed by",p.signer_name?esc(p.signer_name)+' <span class="mute sm">'+esc(p.signer_email)+'</span>':"")+row("Valid through",esc(p.valid_through))+row("Edits",String(p.edits)+' <span class="mute sm">version '+p.version+'</span>')+row("HubSpot note",p.hubspot_notes?"Logged":(p.is_test?"Skipped (test)":"Not logged"))+row("Signed-copy emails",dv?'<span class="badge '+dv[1]+'">'+esc(dv[0])+'</span>':"")+'</dl>'+
 '<h3 class="sec" id="vsec">Customer views'+(p.visitors?" · "+p.visitors+" "+(p.visitors===1?"person":"people"):"")+'</h3>'+vsum(vs)+(vs.length?'<div class="vlist">'+viewRows(vs).slice(0,100).map((v)=>'<details class="vrow"><summary><span class="vt"><b>'+fmtTime(v.viewed_at)+'</b><span class="mute sm">'+esc(v.who)+(v.kind==="signed"?" · signed copy":"")+'</span></span><span class="vm"><span>'+esc(v.place||"Location unknown")+'</span><span class="mute sm">'+esc([v.devLabel,v.browser].filter(Boolean).join(" · "))+'</span></span><span class="vd num">'+esc(v.dur)+(v.scroll_pct!=null?'<span class="mute sm">'+v.scroll_pct+'% read</span>':"")+'</span></summary><dl class="dl vdl">'+[["Time",fmtTime(v.viewed_at)],["Location",v.place],["Time zone",v.timezone],["Network",v.network],["Device",v.device?v.device[0].toUpperCase()+v.device.slice(1):""],["Operating system",v.os],["Browser",v.browser],["Language",v.language],["Time on page",vstat(v).time||""],["Tab open",vstat(v).open||""],["Read to",v.scroll_pct!=null?v.scroll_pct+"% of the page"+(v.last_section?" ("+v.last_section+")":""):""],["Scrolled",vstat(v).scrolled||""],["Page length",vstat(v).page||""],["Scrolled back up",vstat(v).ups||""],["Came from",v.referer_host?v.referer_host+(v.referer_path&&v.referer_path!=="/"?v.referer_path:""):"Direct (email, chat or typed link)"],["Page",v.kind==="signed"?"Signed copy":"Proposal"],["Visitor",v.who+(v.returning?", returning":", first visit")]].map(([k,x])=>x?'<dt>'+k+'</dt><dd>'+esc(String(x))+'</dd>':"").join("")+'</dl>'+(v.has_heat?'<p class="vheat"><a class="btn" target="_blank" rel="noopener" href="/dashboard/views/'+encodeURIComponent(v.id)+'/heatmap">Open heatmap <span aria-hidden="true">↗</span></a><span class="mute sm">Mouse, clicks and scroll</span></p>':"")+'</details>').join("")+'</div>'+(vs.length>100?'<p class="mute sm">Showing the latest 100 of '+vs.length+' views.</p>':""):'<p class="mute" style="margin:0">No customer views recorded yet.</p>')+
 '<p class="note">Views count real page loads of the customer link and signed copy. Link previews, bots and loads by signed-in team members are left out. Location is approximate (city level from the network), and IP addresses are never stored. Browser, network, time on page and scroll depth are recorded from Dec 4, 2026 on, and heatmaps from Dec 5, 2026 on, so earlier views show less.</p>'+'<h3 class="sec" id="hsec">Version history</h3><div id="hist"><span class="sk" style="height:44px;display:block"></span></div></div>';
 loadHist(id);$("drawer").classList.add("on");$("scrim").classList.add("on");$("drawer").scrollTop=0;$("x").onclick=close;$("x").focus();if(focusViews){const vsx=$("vsec");if(vsx)vsx.scrollIntoView({block:"start"});const f=document.querySelector("#drawer .vrow summary");if(f)f.focus()}}
const HTYPE={created:"Created",updated:"Edited",published:"Sent to customer",accepted:"Signed"};
function hWho(w){if(!w)return "Unknown";if(w.customer)return w.name||"Customer";if(w.email==="agent@example.com")return "The agent";return w.name||(w.email?who(w.email):"Proposal generator")}
function hChg(c){const b=c.before?'<span class="hdel">'+esc(c.before)+'</span>':"";const a=c.after?'<span class="hadd">'+esc(c.after)+'</span>':"";return '<li><span class="hl">'+esc(c.label)+' <span class="hk">'+(c.kind==="added"?"added":c.kind==="removed"?"removed":"changed")+'</span></span>'+(b&&a?b+' <span aria-hidden="true">→</span> '+a:b||a)+'</li>'}
function loadHist(id){fetch("/dashboard/api/proposals/"+encodeURIComponent(id)+"/history").then((r)=>{if(!r.ok)throw 1;return r.json()}).then((d)=>{const el=$("hist");if(!el)return;const es=d.entries||[];if(!es.length){el.innerHTML='<p class="mute" style="margin:0">No history recorded.</p>';return}
 el.innerHTML='<div class="vlist">'+es.map((e,i)=>{const nm=hWho(e.who);const ch=e.changes||[];const sub=(HTYPE[e.type]||e.type)+(e.version?" · v"+e.version:"")+(e.version===d.current_version&&(e.type==="updated"||e.type==="created")?" · current":"");const cnt=e.type==="updated"?(ch.length?ch.length+(ch.length===1?" change":" changes"):(e.parts&&e.parts.length?e.parts.length+(e.parts.length===1?" part":" parts"):"")):"";
  const body=e.type==="updated"?(ch.length?'<ul class="hchg">'+ch.slice(0,60).map(hChg).join("")+(ch.length>60?'<li class="mute">and '+(ch.length-60)+' more</li>':"")+'</ul>':(e.parts&&e.parts.length?'<p class="mute sm" style="margin:4px 12px 8px">Changed: '+esc(e.parts.join(", "))+'. The before and after text was not saved for edits made before version history started.</p>':'<p class="mute sm" style="margin:4px 12px 8px">No visible change.</p>')):e.type==="created"?'<p class="mute sm" style="margin:4px 12px 8px">First version of the proposal.</p>':e.type==="accepted"?'<p class="mute sm" style="margin:4px 12px 8px">'+esc(nm)+(e.who&&e.who.email?" ("+esc(e.who.email)+")":"")+' signed version '+e.version+'.</p>':'<p class="mute sm" style="margin:4px 12px 8px">Published version '+e.version+' to the customer link.</p>';
  const link=e.viewable?'<a class="btn hopen" target="_blank" rel="noopener" href="/dashboard/proposals/'+encodeURIComponent(id)+'/versions/'+e.version+'">Open version '+e.version+' <span aria-hidden="true">↗</span></a>':"";
  return '<details class="vrow hrow"'+(i===0&&e.type==="updated"&&ch.length?" open":"")+'><summary><span class="hw">'+av(nm,"sm")+'<span class="vt"><b>'+esc(nm)+'</b><span class="mute sm">'+esc(sub)+'</span></span></span><span class="vm"><span>'+fmtTime(e.at)+'</span><span class="mute sm">'+esc(cnt)+'</span></span></summary>'+body+link+'</details>'}).join("")+'</div>'+(d.saved_since?'<p class="note">Full before and after text is saved for every edit from '+fmtTime(d.saved_since)+' on. Earlier edits show who, when and which parts changed.</p>':"")}).catch(()=>{const el=$("hist");if(el)el.innerHTML='<p class="mute" style="margin:0">Could not load version history. <button type="button" class="vbtn" data-id="'+esc(id)+'" onclick="loadHist(this.dataset.id)">Try again</button></p>'})}
function close(){if(!$("drawer").classList.contains("on"))return;$("drawer").classList.remove("on");$("scrim").classList.remove("on");const r=lastRow&&document.querySelector('tr.row[data-id="'+lastRow+'"]');if(r)r.focus()}
$("scrim").onclick=close;document.addEventListener("keydown",(e)=>{if(e.key==="Escape")close()});
$("tabs").addEventListener("click",(e)=>{const t=e.target.closest(".tab");if(t){tab=t.dataset.t;render();const n=document.querySelector(".tab.on");if(n)n.focus()}});
$("thead").addEventListener("click",(e)=>{const t=e.target.closest(".sort");if(!t)return;const k=t.dataset.k;if(sortKey===k)sortDir=-sortDir;else{sortKey=k;sortDir=["company","owner","status"].includes(k)?1:-1}render();const n=document.querySelector('.sort[data-k="'+k+'"]');if(n)n.focus()});
$("sortSel").addEventListener("change",()=>{sortKey=$("sortSel").value;sortDir=["company","owner","status"].includes(sortKey)?1:-1;render()});
$("tbody").addEventListener("click",(e)=>{const vb=e.target.closest("[data-views]");if(vb){e.stopPropagation();lastRow=vb.dataset.views;open(vb.dataset.views,true);return}if(e.target.closest("#clr")){$("q").value="";$("owner").value="";tab="all";render();return}if(e.target.closest(".rowact"))return;const r=e.target.closest("tr.row");if(r){lastRow=r.dataset.id;open(r.dataset.id)}});
function pubConfirm(id){const p=D.proposals.find((x)=>x.id===id);if(!p||!canPub(p))return;let m=$("pubm");if(!m){m=document.createElement("div");m.id="pubm";m.className="pmodal";m.setAttribute("role","dialog");m.setAttribute("aria-modal","true");m.setAttribute("aria-labelledby","pubT");document.body.appendChild(m);m.addEventListener("click",(e)=>{if(e.target===m||e.target.closest("[data-pubx]"))m.classList.remove("on")})}
 m.innerHTML='<div class="pbox"><h2 id="pubT">Publish this proposal?</h2><dl><dt>Customer</dt><dd>'+esc(p.company)+'</dd><dt>Prepared for</dt><dd>'+esc(p.prepared_for||"Not set")+'</dd><dt>Owner</dt><dd>'+esc(ownerName(p))+'</dd><dt>Total</dt><dd>'+(p.total?amt(p.total):"–")+'</dd><dt>Customer link</dt><dd>'+esc(p.public_url)+'</dd></dl><p>This makes the customer link live, so '+esc(p.prepared_for||"the customer")+' can open and sign it. It runs the same checks as publishing in the generator. No email goes to the customer. You send the link.</p><div class="perr" id="pubErr" hidden></div><div class="pact"><button class="btn" type="button" data-pubx>Cancel</button><button class="btn btn-primary" type="button" id="pubGo">Publish</button></div></div>';
 m.classList.add("on");$("pubGo").focus();
 $("pubGo").onclick=()=>{const b=$("pubGo");b.disabled=true;b.textContent="Publishing…";fetch("/dashboard/api/proposals/"+encodeURIComponent(id)+"/publish",{method:"POST",headers:{"content-type":"application/json"},body:"{}"}).then((r)=>r.json().then((d)=>({ok:r.ok,d}))).then(({ok,d})=>{if(!ok)throw new Error(d.message||d.error||"Publish failed");m.classList.remove("on");toast("Published. The customer link is live.");p.status="published";p.published_at=new Date().toISOString();render();if($("drawer").classList.contains("on"))open(id);load()}).catch((e)=>{const er=$("pubErr");er.hidden=false;er.textContent="Not published: "+String(e.message||e).slice(0,400);b.disabled=false;b.textContent="Try again"})}}
document.addEventListener("click",(e)=>{const b=e.target.closest("[data-pub]");if(!b)return;e.preventDefault();e.stopPropagation();pubConfirm(b.dataset.pub)},true);
document.addEventListener("keydown",(e)=>{if(e.key==="Escape"){const m=$("pubm");if(m&&m.classList.contains("on")){m.classList.remove("on");e.stopPropagation()}}},true);
function toast(m){let t=document.getElementById("toast");if(!t){t=document.createElement("div");t.id="toast";t.setAttribute("role","status");document.body.appendChild(t)}t.textContent=m;t.classList.add("on");clearTimeout(toast.h);toast.h=setTimeout(()=>t.classList.remove("on"),1800)}
document.addEventListener("click",(e)=>{const b=e.target.closest("[data-cust]");if(!b)return;e.preventDefault();e.stopPropagation();navigator.clipboard.writeText(b.dataset.cust).then(()=>toast("Customer link copied"),()=>toast("Could not copy. Open the proposal and copy the address bar."))},true);
$("tbody").addEventListener("keydown",(e)=>{if(e.key!=="Enter"&&e.key!==" ")return;const r=e.target.closest("tr.row");if(r&&e.target===r){e.preventDefault();lastRow=r.dataset.id;open(r.dataset.id)}});
["q","owner","tests"].forEach((id)=>$(id).addEventListener("input",render));
$("rgWeeks").addEventListener("change",(e)=>{rset("created",e.target.value);if(D)charts(base())});$("rgViews").addEventListener("change",(e)=>{rset("views",e.target.value);if(D)charts(base())});
let rz=0;window.addEventListener("resize",()=>{clearTimeout(rz);rz=setTimeout(()=>{if(D)charts(base())},150)});
const MCP_URL=location.origin+"/mcp";$("cUrl").textContent=MCP_URL;$("cCode").textContent="claude mcp add --transport http --scope user acme-proposals "+MCP_URL;
function mcpOpen(){$("mcp").classList.add("on");loadKeys();$("mcpX").focus()}function mcpClose(){if(!$("mcp").classList.contains("on"))return;$("mcp").classList.remove("on");$("mcpBtn").focus()}
$("mcpBtn").onclick=mcpOpen;if(location.hash==="#mcp")setTimeout(mcpOpen,0);$("mcpX").onclick=mcpClose;$("mcp").addEventListener("click",(e)=>{if(e.target.id==="mcp")mcpClose()});
document.addEventListener("keydown",(e)=>{if(e.key==="Escape")mcpClose()});
$("mcp").addEventListener("click",(e)=>{const b=e.target.closest("[data-copy]");if(!b)return;navigator.clipboard.writeText($(b.dataset.copy).textContent).then(()=>{b.textContent="Copied";setTimeout(()=>{b.textContent="Copy"},1500)})});
function keyRows(ks){if(!ks.length)return'<p class="mute" style="margin:0">No connections yet.</p>';return'<div class="keys">'+ks.map((k)=>'<div><span><strong>'+esc(k.label)+'</strong> <span class="mute sm">'+esc(k.prefix)+'… · added '+fmtDate(k.created_at)+(k.last_used_at?" · used "+ago(k.last_used_at):" · not used yet")+'</span></span><button class="btn" type="button" data-revoke="'+esc(k.id)+'">Disconnect</button></div>').join("")+'</div>'}
function loadKeys(){fetch("/dashboard/api/mcp-keys").then((r)=>r.json()).then((d)=>{$("keyList").innerHTML=keyRows(d.keys||[])}).catch(()=>{$("keyList").textContent="Could not load your connections."})}
$("keyList").addEventListener("click",(e)=>{const b=e.target.closest("[data-revoke]");if(!b)return;b.disabled=true;fetch("/dashboard/api/mcp-keys/revoke",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({id:b.dataset.revoke})}).then((r)=>r.json()).then((d)=>{$("keyList").innerHTML=keyRows(d.keys||[])})});
$("mkKey").onclick=()=>{$("mkKey").disabled=true;fetch("/dashboard/api/mcp-keys",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({name:"Personal key"})}).then((r)=>r.json()).then((d)=>{$("mkKey").disabled=false;if(!d.api_key){$("keyOut").innerHTML='<p class="warn">Could not create a key.</p>';return}
 const cmd="claude mcp add --transport http --scope user acme-proposals "+d.mcp_url+' --header "Authorization: Bearer '+d.api_key+'"';
 const cfg=JSON.stringify({mcpServers:{"acme-proposals":{type:"http",url:d.mcp_url,headers:{Authorization:"Bearer "+d.api_key}}}},null,2);
 $("keyOut").innerHTML='<p class="warn">Copy this key now. It is shown only once. Anyone with it can act as you, so never share it.</p><p>Claude Code with the key:</p><div class="cp"><code id="kCmd"></code><button class="btn" type="button" data-copy="kCmd">Copy</button></div><p>JSON config for other clients:</p><div class="cp"><code id="kCfg"></code><button class="btn" type="button" data-copy="kCfg">Copy</button></div>';
 $("kCmd").textContent=cmd;$("kCfg").textContent=cfg;$("keyList").innerHTML=keyRows(d.keys||[])}).catch(()=>{$("mkKey").disabled=false})};
function load(){$("err").hidden=true;fetch("/dashboard/api/data").then((r)=>{if(r.status===401){location.reload();throw 0}if(!r.ok)throw 1;return r.json()}).then((d)=>{const first=!D;D=d;
 if(first){const owners=[...new Set(d.proposals.map(ownerName))].sort();$("owner").innerHTML+=owners.map((o)=>'<option>'+esc(o)+'</option>').join("")}
 $("lede").textContent="Every proposal from the generator. Updated "+fmtTime(d.generated_at)+".";
 $("note").textContent=d.tracking_since?"View tracking started "+fmtTime(d.tracking_since)+". Earlier views were not recorded.":"View tracking is on. No views recorded yet.";
 render()}).catch((e)=>{if(e!==0)$("err").hidden=false})}
$("retry").onclick=load;load();
</script></body></html>`;
}

// Account menu, Settings and Documentation ("make a settings tab ... Connect MCP ... a section that
// says Documentation ... move the Sign Out into that ... Make it a dropdown, move the Alex Acme user profile
// into there"). One avatar button top right opens Settings, Documentation, Connect MCP and Sign out.
function personOf(email: string): { name: string; photo: string; initials: string } {
  const first = email.split("@")[0].split(/[.+_-]/)[0].toLowerCase();
  const hit = Object.entries(TEAM_HEADSHOTS).find(([, e]) => e.name.normalize("NFD").replace(/[̀-ͯ]/g, "").split(" ")[0].toLowerCase() === first);
  const name = hit ? hit[1].name : first.charAt(0).toUpperCase() + first.slice(1);
  const initials = name.split(/\s+/).map((w) => w[0] || "").join("").slice(0, 2).toUpperCase();
  return { name, photo: hit ? `/team/${hit[0]}.jpg` : "", initials };
}
const escHtml = (v: string) => v.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c] as string));

export const ACCOUNT_CSS = `
.acct{position:relative}.acct>summary{list-style:none;display:flex;align-items:center;gap:10px;cursor:pointer;padding:4px 8px 4px 4px;border-radius:8px;color:var(--text)}
.acct>summary::-webkit-details-marker{display:none}.acct>summary:hover{background:var(--surface2)}
.acct>summary:focus-visible{outline:0;box-shadow:0 0 0 2px var(--surface),0 0 0 4px var(--focus)}
.av{width:28px;height:28px;border-radius:50%;flex:none;object-fit:cover;background:var(--accent);color:#fff;font-size:11px;font-weight:600;display:inline-flex;align-items:center;justify-content:center}
.acct>summary .av{width:28px;height:28px;margin:0;font-size:11px;background:var(--accent);color:#fff}
.an{display:flex;flex-direction:column;line-height:16px;text-align:left}.an b{font-weight:600;font-size:13px}.an span{font-size:12px;color:var(--muted)}
.chev{color:var(--muted);transition:transform .12s}.acct[open] .chev{transform:rotate(180deg)}
.amenu{position:absolute;right:0;top:calc(100% + 6px);min-width:232px;background:var(--surface);border-radius:10px;box-shadow:var(--shadow-pop);padding:6px;z-index:20}
.amenu .ahead{padding:8px 10px 10px;border-bottom:1px solid var(--border);margin-bottom:6px;font-size:12px;color:var(--muted);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.amenu a,.amenu button{display:flex;width:100%;align-items:center;gap:10px;padding:8px 10px;border-radius:6px;border:0;background:none;color:var(--text);font-size:13px;cursor:pointer;text-align:left;text-decoration:none}
.amenu a:hover,.amenu button:hover{background:var(--surface2);text-decoration:none}.amenu a[aria-current=page]{color:var(--link);font-weight:500}
.amenu hr{border:0;border-top:1px solid var(--border);margin:6px 0}.amenu svg{flex:none;color:var(--muted)}
@media(max-width:720px){.an{display:none}}
`;

const ICON = (d: string) => `<svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">${d}</svg>`;
const I_SET = ICON('<circle cx="8" cy="8" r="2.2"/><path d="M8 1.5v1.8M8 12.7v1.8M1.5 8h1.8M12.7 8h1.8M3.4 3.4l1.3 1.3M11.3 11.3l1.3 1.3M3.4 12.6l1.3-1.3M11.3 4.7l1.3-1.3"/>');
const I_DOC = ICON('<path d="M4 1.8h5.2L12.5 5v9.2H4z"/><path d="M9 1.8V5h3.5M6 8.2h4.5M6 10.8h4.5"/>');
const I_MCP = ICON('<path d="M6.5 9.5l3-3M5.2 7.6L3.8 9a2.3 2.3 0 003.2 3.2l1.4-1.4M10.8 8.4L12.2 7A2.3 2.3 0 009 3.8L7.6 5.2"/>');
const I_OUT = ICON('<path d="M6 2.5H3.2v11H6M10.5 5l3 3-3 3M13.3 8H6.5"/>');

// current: which page is open. On the dashboard, Connect MCP is a button that opens the existing modal (id mcpBtn).
export function accountMenu(email: string, current: "dashboard" | "settings" | "docs"): string {
  const p = personOf(email);
  const av = p.photo ? `<img class="av" src="${p.photo}" alt="">` : `<span class="av" aria-hidden="true">${escHtml(p.initials)}</span>`;
  const cur = (k: string) => (k === current ? ' aria-current="page"' : "");
  const mcp = current === "dashboard"
    ? `<button type="button" id="mcpBtn" aria-haspopup="dialog">${I_MCP}Connect MCP</button>`
    : `<a href="/dashboard/settings#mcp">${I_MCP}Connect MCP</a>`;
  return `<details class="acct" id="acct"><summary aria-label="Account menu for ${escHtml(p.name)}">${av}<span class="an"><b>${escHtml(p.name)}</b><span>Acme</span></span><svg class="chev" width="12" height="12" viewBox="0 0 12 12" aria-hidden="true"><path d="M3 4.5l3 3 3-3" stroke="currentColor" stroke-width="1.5" fill="none" stroke-linecap="round"/></svg></summary>
<div class="amenu" role="menu"><div class="ahead">${escHtml(email)}</div>
<a href="/dashboard"${cur("dashboard")}>${ICON('<path d="M2 2.5h5v5H2zM9 2.5h5v3H9zM9 7.5h5v6H9zM2 9.5h5v4H2z"/>')}Proposals</a>
<a href="/dashboard/settings"${cur("settings")}>${I_SET}Settings</a>
<a href="/dashboard/docs"${cur("docs")}>${I_DOC}Documentation</a>
${mcp}<hr><a href="/dashboard/logout">${I_OUT}Sign out</a></div></details>
<script>(()=>{const d=document.getElementById("acct");document.addEventListener("click",(e)=>{if(d.open&&!d.contains(e.target))d.open=false});document.addEventListener("keydown",(e)=>{if(e.key==="Escape"&&d.open){d.open=false;d.querySelector("summary").focus()}});d.querySelectorAll(".amenu a,.amenu button").forEach((x)=>x.addEventListener("click",()=>{d.open=false}))})()</script>`;
}

const SHELL_CSS = `
.top{position:sticky;top:0;z-index:5;background:var(--surface);border-bottom:1px solid var(--border);height:56px;display:flex;align-items:center;justify-content:space-between;gap:12px;padding:0 24px}
.brand{display:flex;align-items:center;gap:10px;font-weight:600;color:var(--text)}.brand:hover{text-decoration:none}
main{max-width:960px;margin:0 auto;padding:32px 24px 64px}
h1{font-size:28px;line-height:36px;font-weight:700;margin:0 0 4px;letter-spacing:-.02em}.lede{color:var(--text2);margin:0 0 24px}
.card{background:var(--surface);border-radius:8px;box-shadow:var(--shadow)}
@media(max-width:720px){main{padding:20px 16px 48px}.top{padding:0 16px}h1{font-size:24px;line-height:32px}}
`;
function shell(email: string, current: "dashboard" | "settings" | "docs", title: string, head: string, body: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow"><meta name="color-scheme" content="light dark">
<title>${title} · Proposals · Acme</title>${FAVICON_LINKS}<style>${BASE_CSS}${SHELL_CSS}${ACCOUNT_CSS}</style>${head}</head><body>
<header class="top"><a class="brand" href="/dashboard">${BRAND_MARK}Proposals</a>${accountMenu(email, current)}</header>${body}</body></html>`;
}

export function settingsPage(email: string): string {
  const p = personOf(email);
  const av = p.photo ? `<img class="av big" src="${p.photo}" alt="">` : `<span class="av big" aria-hidden="true">${escHtml(p.initials)}</span>`;
  const css = `<style>.set{display:grid;gap:16px}.set section{padding:20px 24px}.set h2{font-size:16px;line-height:24px;margin:0 0 4px;font-weight:600}.set p{margin:0 0 12px;color:var(--text2)}
.prof{display:flex;align-items:center;gap:14px}.av.big{width:48px;height:48px;font-size:16px}.prof b{display:block;font-size:15px}.prof span{color:var(--muted);font-size:13px}
.keys{margin:8px 0 0;padding:0;list-style:none;border-top:1px solid var(--border)}.keys li{display:flex;justify-content:space-between;gap:12px;align-items:center;padding:10px 0;border-bottom:1px solid var(--border);font-size:13px}.keys li:last-child{border-bottom:0;padding-bottom:0}.keys .mute{color:var(--muted);white-space:nowrap}.set h3{margin:20px 0 0;font-size:14px;line-height:20px;font-weight:600}
.row{display:flex;gap:8px;flex-wrap:wrap}code{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px;background:var(--surface2);padding:2px 6px;border-radius:4px;overflow-wrap:anywhere}
section:target{box-shadow:var(--shadow),0 0 0 2px var(--focus)}</style>`;
  const body = `<main><h1>Settings</h1><p class="lede">Your account, Connect MCP and the system documentation.</p><div class="set">
<section class="card" id="profile"><h2>Profile</h2><div class="prof">${av}<div><b>${escHtml(p.name)}</b><span>${escHtml(email)} · Acme</span></div></div></section>
<section class="card" id="mcp"><h2>Connect MCP</h2><p>Use the proposal generator from your own Claude or any MCP client. Server URL: <code>https://proposals.example.com/mcp</code></p>
<div class="row"><a class="btn btn-primary" href="/dashboard#mcp">Open setup and keys</a></div>
<h3>Your connected clients and keys</h3><ul class="keys" id="keys"><li class="mute">Loading…</li></ul></section>
<section class="card" id="docs"><h2>Documentation</h2><p>How the whole system works end to end: hosting, architecture, every workflow, n8n, emails, triggers, data and runbook, with diagrams.</p><div class="row"><a class="btn" href="/dashboard/docs">Open documentation</a><a class="btn" href="https://github.com/vp58/proposal-generator/blob/feat/loom-template-feedback-2026-11-10/docs/SYSTEM.md" target="_blank" rel="noopener">View in GitHub</a></div></section>
<section class="card" id="session"><h2>Sign out</h2><p>Ends your dashboard session on this browser. Connected MCP clients keep working until you revoke them.</p><a class="btn" href="/dashboard/logout">Sign out</a></section>
</div></main>
<script>(async()=>{const ul=document.getElementById("keys");const esc=(s)=>String(s==null?"":s).replace(/[&<>"]/g,(c)=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;"}[c]));
try{const r=await fetch("/dashboard/api/mcp-keys");const d=await r.json();const ks=(d.keys||[]);ul.innerHTML=ks.length?ks.map((k)=>'<li><span>'+esc(k.label||k.name||"Key")+'</span><span class="mute">'+esc(k.created_at?"Added "+new Date(k.created_at).toLocaleDateString("en-US",{month:"short",day:"numeric",year:"numeric",timeZone:"America/New_York"}):"")+'</span></li>').join(""):'<li class="mute">Nothing connected yet.</li>'}catch(_){ul.innerHTML='<li class="mute">Could not load your keys. Open setup and keys to manage them.</li>'}})()</script>`;
  return shell(email, "settings", "Settings", css, body);
}

// Documentation (rendered from docs/SYSTEM.md, bundled at build time so a deploy always ships matching docs).
export function docsPage(email: string, markdown: string): string {
  const md = JSON.stringify(markdown).replace(/</g, "\\u003c");
  const css = `<style>main{max-width:1180px}.dwrap{display:grid;grid-template-columns:220px minmax(0,1fr);gap:32px;align-items:start}
.toc{position:sticky;top:76px;max-height:calc(100vh - 96px);overflow:auto;font-size:13px}.toc a{display:block;padding:4px 8px;border-radius:6px;color:var(--text2)}.toc a:hover{background:var(--surface2);text-decoration:none}.toc a.on{color:var(--link);font-weight:500}
.doc{padding:32px 40px;min-width:0}.doc h1{margin-bottom:12px}.doc h2{font-size:20px;line-height:28px;margin:40px 0 12px;padding-top:16px;border-top:1px solid var(--border);scroll-margin-top:72px}.doc h3{font-size:15px;margin:24px 0 8px}
.doc p,.doc li{color:var(--text2);line-height:22px}.doc strong{color:var(--text)}.doc ul,.doc ol{padding-left:20px}
.doc table{width:100%;border-collapse:collapse;margin:12px 0 20px;font-size:13px;display:block;overflow-x:auto}.doc th,.doc td{text-align:left;padding:8px 10px;border-bottom:1px solid var(--border);vertical-align:top}.doc th{color:var(--muted);font-weight:500;background:var(--surface2)}
.doc code{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px;background:var(--surface2);padding:1px 5px;border-radius:4px}.doc pre{background:var(--surface2);padding:12px;border-radius:8px;overflow:auto}
.doc .mermaid{background:var(--surface2);border-radius:8px;padding:16px;margin:12px 0 20px;overflow-x:auto;text-align:center}
@media(max-width:900px){.dwrap{grid-template-columns:1fr}.toc{display:none}.doc{padding:20px 16px}}</style>
<script src="https://cdn.jsdelivr.net/npm/marked@12.0.2/marked.min.js"></script>`;
  const body = `<main><div class="dwrap"><nav class="toc" id="toc" aria-label="On this page"></nav><article class="doc card" id="doc"><p>Loading documentation…</p></article></div></main>
<script type="module">
const MD=${md};
const slug=(t)=>t.toLowerCase().replace(/<[^>]+>/g,"").replace(/[^a-z0-9 ,-]/g,"").trim().replace(/[ ,]+/g,"-");
const r=new marked.Renderer();
r.heading=(text,level)=>'<h'+level+' id="'+slug(text)+'">'+text+'</h'+level+'>';
r.code=(code,lang)=>lang==="mermaid"?'<div class="mermaid">'+code.replace(/&/g,"&amp;").replace(/</g,"&lt;")+'</div>':'<pre><code>'+code.replace(/&/g,"&amp;").replace(/</g,"&lt;")+'</code></pre>';
r.link=(href,title,text)=>'<a href="'+href+'"'+(/^https?:/.test(href)?' target="_blank" rel="noopener"':"")+'>'+text+'</a>';
const doc=document.getElementById("doc");doc.innerHTML=marked.parse(MD,{renderer:r});
document.getElementById("toc").innerHTML=[...doc.querySelectorAll("h2")].map((h)=>'<a href="#'+h.id+'">'+h.textContent+'</a>').join("");
if(location.hash){const t=document.getElementById(location.hash.slice(1));if(t)t.scrollIntoView()}
const dark=matchMedia("(prefers-color-scheme: dark)").matches;
const {default:mermaid}=await import("https://cdn.jsdelivr.net/npm/mermaid@10.9.1/dist/mermaid.esm.min.mjs");
mermaid.initialize({startOnLoad:false,theme:dark?"dark":"neutral",securityLevel:"strict",fontFamily:"-apple-system,BlinkMacSystemFont,Segoe UI,Roboto,sans-serif"});
await mermaid.run({querySelector:".doc .mermaid"});
</script>`;
  return shell(email, "docs", "Documentation", css, body);
}
