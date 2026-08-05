export interface Env {
  DB: D1Database;
  APP_BASE_URL: string;
  // The sending company's brand name, shown on rendered proposals. Set in
  // wrangler.toml [vars]. Defaults to "Acme Inc" if unset.
  BRAND_NAME?: string;
  ADMIN_BOOTSTRAP_TOKEN?: string;
  N8N_PROPOSAL_WEBHOOK_URL?: string;
  N8N_SHARED_SECRET?: string;
}

// Resolve the sender brand name shown across rendered proposals.
function brandName(env: Env): string {
  return env.BRAND_NAME || "Acme Inc";
}

type Role = "rep" | "manager" | "admin" | "service";

interface Actor {
  id: string;
  email: string;
  role: Role;
  isBootstrap?: boolean;
}

interface ProposalRow {
  id: string;
  owner_user_id: string;
  company_name: string;
  slug: string;
  status: "draft" | "published" | "accepted" | "archived";
  template_id: string;
  data_json: string;
  fields_json: string;
  sections_json: string;
  rendered_html: string;
  version: number;
  created_at: string;
  updated_at: string;
  published_at: string | null;
  accepted_at: string | null;
}

const jsonHeaders = {
  "content-type": "application/json; charset=utf-8",
  "cache-control": "no-store"
};

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    try {
      if (request.method === "OPTIONS") return cors(new Response(null, { status: 204 }));
      const url = new URL(request.url);
      const path = url.pathname;

      if (path === "/health") return json({ ok: true, service: "proposal-generator" });
      if (path === "/robots.txt") return text("User-agent: *\nDisallow: /\n");
      const fontMatch = path.match(/^\/font\/([A-Za-z0-9._-]+)$/);
      if (fontMatch && request.method === "GET") return getFont(env, fontMatch[1]);
      const assetMatch = path.match(/^\/p\/([^/]+)\/img\/([^/]+)$/);
      if (assetMatch && request.method === "GET") return getAsset(env, assetMatch[1], assetMatch[2]);
      if (path === "/api/assets" && request.method === "POST") return uploadAsset(request, env);
      if (path === "/api/fonts" && request.method === "POST") return uploadFont(request, env);
      if (path.startsWith("/p/") && request.method === "GET") return getPublicProposal(path.slice(3), env);
      if (path === "/mcp") return handleMcp(request, env);
      if (path === "/api/admin/api-keys" && request.method === "POST") return createApiKey(request, env);
      if (path === "/api/outbox/drain" && request.method === "POST") return drainOutbox(request, env);
      if (path === "/api/proposals" && request.method === "POST") return createProposal(request, env);

      const proposalMatch = path.match(/^\/api\/proposals\/([^/]+)(?:\/([^/]+))?$/);
      if (proposalMatch) {
        const [, proposalId, action] = proposalMatch;
        if (!action && request.method === "GET") return getProposal(request, env, proposalId);
        if (!action && request.method === "PATCH") return updateProposal(request, env, proposalId);
        if (action === "publish" && request.method === "POST") return publishProposal(request, env, proposalId);
        if (action === "accept" && request.method === "POST") return acceptProposal(request, env, proposalId);
        if (action === "events" && request.method === "GET") return getEvents(request, env, proposalId);
      }

      if (path === "/" || path === "/app") {
        return html(appShell(env), { "x-robots-tag": "noindex, nofollow" });
      }

      return json({ error: "not_found" }, 404);
    } catch (error) {
      const status = typeof error === "object" && error && "status" in error ? Number((error as { status: unknown }).status) : 500;
      const message = error instanceof Error ? error.message : String(error);
      return json({ error: status === 500 ? "internal_error" : message, message }, status);
    }
  }
};

async function createApiKey(request: Request, env: Env): Promise<Response> {
  const actor = await requireActor(request, env);
  requireRole(actor, ["admin", "service"]);
  const body = await readJson(request);
  const email = requiredString(body.email, "email").toLowerCase();
  const role = ((body.role as string) || "rep") as Role;
  if (!["rep", "manager", "admin", "service"].includes(role)) return json({ error: "invalid_role" }, 400);
  const user = await upsertUser(env, email, optionalString(body.name), role);
  const rawKey = await generateApiKey();
  const keyHash = await sha256(rawKey);
  const prefix = rawKey.slice(0, 14);
  const now = isoNow();
  await env.DB.prepare(
    "INSERT INTO api_keys (id, user_id, key_hash, prefix, label, scopes_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)"
  ).bind(id("key"), user.id, keyHash, prefix, optionalString(body.label), JSON.stringify(body.scopes || []), now).run();
  return json({ api_key: rawKey, prefix, user: { id: user.id, email, role }, warning: "Store this key now. It is shown only once." }, 201);
}

async function createProposal(request: Request, env: Env): Promise<Response> {
  const actor = await requireActor(request, env);
  const body = await readJson(request);
  return json(await createProposalFromBody(env, actor, body), 201);
}

async function createProposalFromBody(env: Env, actor: Actor, body: Record<string, unknown>): Promise<Record<string, unknown>> {
  const ownerEmail = actor.role === "admin" || actor.role === "service"
    ? (optionalString(body.owner_email) || actor.email)
    : actor.email;
  const owner = actor.email === ownerEmail ? actor : await upsertUser(env, ownerEmail.toLowerCase(), undefined, "rep");
  const companyName = companyNameFrom(body);
  if (!companyName) throw httpError("company.name or company_name is required", 400);
  assertNoPlaceholders(body);

  const now = isoNow();
  const proposalId = id("prop");
  const slug = await uniqueSlug(env, slugify(`${companyName}-proposal`));
  const fields = objectOrEmpty(body.fields);
  const sections = objectOrEmpty(body.sections);
  const data = { ...body, owner_email: ownerEmail, company_name: companyName };
  const rendered = renderProposalFragment(companyName, fields, sections, brandName(env));

  await env.DB.prepare(
    `INSERT INTO proposals
      (id, owner_user_id, company_name, slug, status, template_id, data_json, fields_json, sections_json, rendered_html, version, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'draft', ?, ?, ?, ?, ?, 1, ?, ?)`
  ).bind(
    proposalId,
    owner.id,
    companyName,
    slug,
    optionalString(body.template_id) || "enterprise_saas_v1",
    JSON.stringify(data),
    JSON.stringify(fields),
    JSON.stringify(sections),
    rendered,
    now,
    now
  ).run();

  await addEvent(env, proposalId, actor.id, "proposal.created", { owner_email: ownerEmail, company_name: companyName });
  await enqueue(env, proposalId, "proposal.created", { proposal_id: proposalId, owner_email: ownerEmail, company_name: companyName });
  return proposalResponse(env, proposalId);
}

async function getProposal(request: Request, env: Env, proposalId: string): Promise<Response> {
  const actor = await requireActor(request, env);
  const proposal = await requireProposal(env, proposalId);
  await authorizeProposal(actor, proposal);
  return json(rowToProposal(env, proposal));
}

async function updateProposal(request: Request, env: Env, proposalId: string): Promise<Response> {
  const actor = await requireActor(request, env);
  const body = await readJson(request);
  return json(await updateProposalFromBody(env, actor, proposalId, body));
}

async function updateProposalFromBody(env: Env, actor: Actor, proposalId: string, body: Record<string, unknown>): Promise<Record<string, unknown>> {
  const proposal = await requireProposal(env, proposalId);
  await authorizeProposal(actor, proposal);
  const requestedVersion = Number(body.version);
  if (!Number.isInteger(requestedVersion)) throw httpError("version is required", 400);
  if (requestedVersion !== proposal.version) {
    throw httpError(`version_conflict: current version is ${proposal.version}`, 409);
  }
  assertNoPlaceholders(body);
  const fields = { ...JSON.parse(proposal.fields_json), ...objectOrEmpty(body.fields) };
  const sections = { ...JSON.parse(proposal.sections_json), ...objectOrEmpty(body.sections) };
  const data = { ...JSON.parse(proposal.data_json), ...objectOrEmpty(body.data) };
  const now = isoNow();
  const rendered = renderProposalFragment(proposal.company_name, fields, sections, brandName(env));
  await env.DB.prepare(
    "UPDATE proposals SET fields_json = ?, sections_json = ?, data_json = ?, rendered_html = ?, version = version + 1, updated_at = ? WHERE id = ?"
  ).bind(JSON.stringify(fields), JSON.stringify(sections), JSON.stringify(data), rendered, now, proposalId).run();
  await addEvent(env, proposalId, actor.id, "proposal.updated", { changed_fields: Object.keys(objectOrEmpty(body.fields)), changed_sections: Object.keys(objectOrEmpty(body.sections)) });
  await enqueue(env, proposalId, "proposal.updated", { proposal_id: proposalId });
  return proposalResponse(env, proposalId);
}

async function publishProposal(request: Request, env: Env, proposalId: string): Promise<Response> {
  const actor = await requireActor(request, env);
  return json(await publishProposalForActor(env, actor, proposalId));
}

async function publishProposalForActor(env: Env, actor: Actor, proposalId: string): Promise<Record<string, unknown>> {
  const proposal = await requireProposal(env, proposalId);
  await authorizeProposal(actor, proposal);
  const now = isoNow();
  await env.DB.prepare("UPDATE proposals SET status = 'published', published_at = COALESCE(published_at, ?), updated_at = ? WHERE id = ?")
    .bind(now, now, proposalId).run();
  await addEvent(env, proposalId, actor.id, "proposal.published", {});
  await enqueue(env, proposalId, "proposal.published", { proposal_id: proposalId, public_url: `${env.APP_BASE_URL}/p/${proposal.slug}` });
  return proposalResponse(env, proposalId);
}

async function acceptProposal(request: Request, env: Env, proposalId: string): Promise<Response> {
  const proposal = await requireProposal(env, proposalId);
  if (proposal.status !== "published" && proposal.status !== "accepted") return json({ error: "proposal_not_published" }, 409);
  const body = await readJson(request);
  const signerName = requiredString(body.signer_name, "signer_name");
  const now = isoNow();
  await env.DB.prepare("UPDATE proposals SET status = 'accepted', accepted_at = COALESCE(accepted_at, ?), updated_at = ? WHERE id = ?")
    .bind(now, now, proposalId).run();
  await addEvent(env, proposalId, null, "proposal.accepted", { signer_name: signerName, signer_title: optionalString(body.signer_title), signer_email: optionalString(body.signer_email) });
  await enqueue(env, proposalId, "proposal.accepted", { proposal_id: proposalId, signer_name: signerName, accepted_at: now });
  return json({ accepted: true, proposal_id: proposalId, accepted_at: now });
}

async function uploadAsset(request: Request, env: Env): Promise<Response> {
  const actor = await requireActor(request, env);
  requireRole(actor, ["admin", "service"]);
  const body = await readJson(request);
  const slug = requiredString(body.slug, "slug");
  const name = requiredString(body.name, "name");
  const bytesB64 = requiredString(body.bytes_b64, "bytes_b64");
  const proposal = await env.DB.prepare("SELECT id FROM proposals WHERE slug = ?").bind(slug).first<{ id: string }>();
  if (!proposal) throw httpError("proposal not found for slug", 404);
  const now = isoNow();
  await env.DB.prepare(
    `INSERT INTO proposal_assets (id, proposal_id, slug, name, content_type, bytes_b64, width, height, sha256, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(slug, name) DO UPDATE SET bytes_b64 = excluded.bytes_b64, content_type = excluded.content_type,
       width = excluded.width, height = excluded.height, sha256 = excluded.sha256, created_at = excluded.created_at`
  ).bind(
    id("ast"), proposal.id, slug, name,
    optionalString(body.content_type) || "image/jpeg",
    bytesB64,
    Number(body.width) || null,
    Number(body.height) || null,
    optionalString(body.sha256) || null,
    now
  ).run();
  return json({ ok: true, slug, name, url: `${env.APP_BASE_URL}/p/${slug}/img/${name}` }, 201);
}

async function getAsset(env: Env, slug: string, name: string): Promise<Response> {
  const row = await env.DB.prepare("SELECT content_type, bytes_b64 FROM proposal_assets WHERE slug = ? AND name = ?")
    .bind(slug, name).first<{ content_type: string; bytes_b64: string }>();
  if (!row) return new Response("not found", { status: 404 });
  const binary = atob(row.bytes_b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new Response(bytes, {
    status: 200,
    headers: {
      "content-type": row.content_type || "image/jpeg",
      "cache-control": "public, max-age=86400",
      "x-robots-tag": "noindex, nofollow"
    }
  });
}

async function getFont(env: Env, name: string): Promise<Response> {
  const row = await env.DB.prepare("SELECT bytes_b64 FROM fonts WHERE name = ?").bind(name).first<{ bytes_b64: string }>();
  if (!row) return new Response("not found", { status: 404 });
  const binary = atob(row.bytes_b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new Response(bytes, {
    status: 200,
    headers: {
      "content-type": "font/woff2",
      "cache-control": "public, max-age=31536000, immutable",
      "access-control-allow-origin": "*",
      "x-robots-tag": "noindex, nofollow"
    }
  });
}

async function uploadFont(request: Request, env: Env): Promise<Response> {
  const actor = await requireActor(request, env);
  requireRole(actor, ["admin", "service"]);
  const body = await readJson(request);
  const name = requiredString(body.name, "name");
  const bytesB64 = requiredString(body.bytes_b64, "bytes_b64");
  await env.DB.prepare(
    `INSERT INTO fonts (name, bytes_b64, created_at) VALUES (?, ?, ?)
     ON CONFLICT(name) DO UPDATE SET bytes_b64 = excluded.bytes_b64, created_at = excluded.created_at`
  ).bind(name, bytesB64, isoNow()).run();
  return json({ ok: true, name, url: `${env.APP_BASE_URL}/font/${name}` }, 201);
}

async function getEvents(request: Request, env: Env, proposalId: string): Promise<Response> {
  const actor = await requireActor(request, env);
  const proposal = await requireProposal(env, proposalId);
  await authorizeProposal(actor, proposal);
  const { results } = await env.DB.prepare("SELECT * FROM proposal_events WHERE proposal_id = ? ORDER BY created_at ASC").bind(proposalId).all();
  return json({ events: results });
}

async function getPublicProposal(slug: string, env: Env): Promise<Response> {
  const row = await env.DB.prepare("SELECT * FROM proposals WHERE slug = ? AND status IN ('published', 'accepted')").bind(slug).first<ProposalRow>();
  if (!row) return html(notFoundPage(), {}, 404);
  const view: ProposalView = {
    company_name: row.company_name,
    proposal_id: row.id,
    slug: row.slug,
    status: row.status,
    brand: brandName(env),
    data: JSON.parse(row.data_json || "{}"),
    fields: JSON.parse(row.fields_json || "{}"),
    sections: JSON.parse(row.sections_json || "{}")
  };
  const page = `<!doctype html>${renderFullPage(view)}`;
  return html(page, { "x-robots-tag": "noindex, nofollow" });
}

async function handleMcp(request: Request, env: Env): Promise<Response> {
  if (request.method === "GET") return json({ name: "proposal-generator", version: "0.1.0" });
  const actor = await requireActor(request, env);
  const body = await readJson(request);
  if (body.method === "tools/list") {
    return json({ jsonrpc: "2.0", id: body.id, result: { tools: [
      { name: "proposal_create", description: "Create a draft proposal", inputSchema: { type: "object" } },
      { name: "proposal_get", description: "Get a proposal by ID", inputSchema: { type: "object", required: ["proposal_id"] } },
      { name: "proposal_update", description: "Patch fields or sections", inputSchema: { type: "object", required: ["proposal_id", "version"] } },
      { name: "proposal_publish", description: "Publish a proposal", inputSchema: { type: "object", required: ["proposal_id"] } },
      { name: "proposal_status", description: "Get proposal events", inputSchema: { type: "object", required: ["proposal_id"] } }
    ] } });
  }
  if (body.method !== "tools/call") return json({ jsonrpc: "2.0", id: body.id, error: { code: -32601, message: "method not found" } }, 404);
  const tool = objectOrEmpty(body.params).name;
  const args = objectOrEmpty(objectOrEmpty(body.params).arguments);
  let result: unknown;
  if (tool === "proposal_create") result = await createProposalFromBody(env, actor, args);
  else if (tool === "proposal_get") {
    const row = await requireProposal(env, requiredString(args.proposal_id, "proposal_id"));
    await authorizeProposal(actor, row);
    result = rowToProposal(env, row);
  } else if (tool === "proposal_update") result = await updateProposalFromBody(env, actor, requiredString(args.proposal_id, "proposal_id"), args);
  else if (tool === "proposal_publish") result = await publishProposalForActor(env, actor, requiredString(args.proposal_id, "proposal_id"));
  else if (tool === "proposal_status") result = await proposalStatus(env, actor, requiredString(args.proposal_id, "proposal_id"));
  else return json({ jsonrpc: "2.0", id: body.id, error: { code: -32602, message: "unknown tool" } }, 400);
  return json({ jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] } });
}

async function proposalStatus(env: Env, actor: Actor, proposalId: string): Promise<Record<string, unknown>> {
  const proposal = await requireProposal(env, proposalId);
  await authorizeProposal(actor, proposal);
  const { results } = await env.DB.prepare("SELECT event_type, data_json, created_at FROM proposal_events WHERE proposal_id = ? ORDER BY created_at ASC").bind(proposalId).all();
  return { proposal: rowToProposal(env, proposal), events: results };
}

async function drainOutbox(request: Request, env: Env): Promise<Response> {
  const requestId = id("req");
  let actor: Actor;
  try {
    actor = await requireActor(request, env);
    requireRole(actor, ["admin", "service"]);
  } catch (error) {
    const status = typeof error === "object" && error && "status" in error ? Number((error as { status: unknown }).status) : 500;
    const message = error instanceof Error ? error.message : String(error);
    return json({
      ok: false,
      error: status === 401 ? "unauthorized" : status === 403 ? "forbidden" : "auth_failed",
      message,
      request_id: requestId
    }, status);
  }
  const url = new URL(request.url);
  const limit = clampInt(url.searchParams.get("limit"), 1, 20, 1);
  const dryRun = url.searchParams.get("dry_run") === "true";
  const webhookUrl = env.N8N_PROPOSAL_WEBHOOK_URL || "";
  if (!webhookUrl && !dryRun) {
    return json({
      ok: false,
      error: "n8n_webhook_url_missing",
      message: "N8N_PROPOSAL_WEBHOOK_URL is not configured",
      request_id: requestId
    }, 503);
  }
  const now = isoNow();
  const { results } = await env.DB.prepare(
    "SELECT * FROM outbox_jobs WHERE status IN ('pending', 'retrying') AND next_attempt_at <= ? ORDER BY created_at ASC LIMIT ?"
  ).bind(now, limit).all<Record<string, string | number>>();
  if (dryRun) {
    return json({
      ok: true,
      dry_run: true,
      request_id: requestId,
      eligible_count: results.length,
      jobs: results.map((job) => ({
        id: job.id,
        proposal_id: job.proposal_id,
        event_type: job.event_type,
        status: job.status,
        attempts: job.attempts,
        next_attempt_at: job.next_attempt_at,
        created_at: job.created_at
      }))
    });
  }
  const drained = [];
  for (const job of results) {
    const payload = String(job.payload_json);
    try {
      const headers: Record<string, string> = { "content-type": "application/json" };
      if (env.N8N_SHARED_SECRET) headers["x-proposal-signature"] = await hmac(env.N8N_SHARED_SECRET, payload);
      const response = await fetch(webhookUrl, { method: "POST", headers, body: payload });
      if (!response.ok) throw new Error(`${response.status} ${await response.text()}`);
      await env.DB.prepare("UPDATE outbox_jobs SET status = 'sent', attempts = attempts + 1, updated_at = ? WHERE id = ?").bind(isoNow(), job.id).run();
      drained.push({ id: job.id, status: "sent" });
    } catch (error) {
      const attempts = Number(job.attempts || 0) + 1;
      const dead = attempts >= 8;
      const next = new Date(Date.now() + Math.min(60 * 60 * 1000, attempts * attempts * 60 * 1000)).toISOString();
      await env.DB.prepare("UPDATE outbox_jobs SET status = ?, attempts = ?, next_attempt_at = ?, last_error = ?, updated_at = ? WHERE id = ?")
        .bind(dead ? "dead_letter" : "retrying", attempts, next, String(error), isoNow(), job.id).run();
      drained.push({ id: job.id, status: dead ? "dead_letter" : "retrying", error: String(error) });
    }
  }
  return json({ ok: true, request_id: requestId, drained });
}

async function requireActor(request: Request, env: Env): Promise<Actor> {
  const auth = request.headers.get("authorization") || "";
  const token = auth.toLowerCase().startsWith("bearer ") ? auth.slice(7).trim() : "";
  if (!token) throw httpError("missing bearer token", 401);
  if (env.ADMIN_BOOTSTRAP_TOKEN && token === env.ADMIN_BOOTSTRAP_TOKEN) {
    return { id: "bootstrap", email: "bootstrap@example.com", role: "admin", isBootstrap: true };
  }
  const hash = await sha256(token);
  const row = await env.DB.prepare(
    `SELECT users.id, users.email, users.role
     FROM api_keys JOIN users ON users.id = api_keys.user_id
     WHERE api_keys.key_hash = ? AND api_keys.revoked_at IS NULL AND users.active = 1`
  ).bind(hash).first<Actor>();
  if (!row) throw httpError("invalid API key", 401);
  await env.DB.prepare("UPDATE api_keys SET last_used_at = ? WHERE key_hash = ?").bind(isoNow(), hash).run();
  return row;
}

function requireRole(actor: Actor, roles: Role[]): void {
  if (!roles.includes(actor.role)) throw httpError("forbidden", 403);
}

async function authorizeProposal(actor: Actor, proposal: ProposalRow): Promise<void> {
  if (actor.role === "admin" || actor.role === "service") return;
  if (proposal.owner_user_id !== actor.id) throw httpError("forbidden", 403);
}

async function upsertUser(env: Env, email: string, name: string | undefined, role: Role): Promise<Actor> {
  const now = isoNow();
  await env.DB.prepare(
    `INSERT INTO users (id, email, name, role, active, created_at)
     VALUES (?, ?, ?, ?, 1, ?)
     ON CONFLICT(email) DO UPDATE SET name = COALESCE(excluded.name, users.name), role = excluded.role, active = 1`
  ).bind(id("usr"), email, name || null, role, now).run();
  const user = await env.DB.prepare("SELECT id, email, role FROM users WHERE email = ?").bind(email).first<Actor>();
  if (!user) throw new Error("failed to upsert user");
  return user;
}

async function requireProposal(env: Env, proposalId: string): Promise<ProposalRow> {
  const row = await env.DB.prepare("SELECT * FROM proposals WHERE id = ?").bind(proposalId).first<ProposalRow>();
  if (!row) throw httpError("proposal not found", 404);
  return row;
}

async function proposalResponse(env: Env, proposalId: string): Promise<Record<string, unknown>> {
  return rowToProposal(env, await requireProposal(env, proposalId));
}

function rowToProposal(env: Env, row: ProposalRow): Record<string, unknown> {
  return {
    id: row.id,
    owner_user_id: row.owner_user_id,
    company_name: row.company_name,
    slug: row.slug,
    status: row.status,
    template_id: row.template_id,
    data: JSON.parse(row.data_json || "{}"),
    fields: JSON.parse(row.fields_json || "{}"),
    sections: JSON.parse(row.sections_json || "{}"),
    version: row.version,
    draft_url: `${env.APP_BASE_URL}/app/proposals/${row.id}`,
    public_url: `${env.APP_BASE_URL}/p/${row.slug}`,
    created_at: row.created_at,
    updated_at: row.updated_at,
    published_at: row.published_at,
    accepted_at: row.accepted_at
  };
}

async function addEvent(env: Env, proposalId: string, actorUserId: string | null, eventType: string, data: unknown): Promise<void> {
  // actor_user_id has a FK to users(id). The synthetic "bootstrap" admin actor
  // has no users row, so persist it as NULL to avoid a FK violation (the event
  // type/data still records what happened).
  const actorRef = actorUserId && actorUserId !== "bootstrap" ? actorUserId : null;
  await env.DB.prepare("INSERT INTO proposal_events (id, proposal_id, actor_user_id, event_type, data_json, created_at) VALUES (?, ?, ?, ?, ?, ?)")
    .bind(id("evt"), proposalId, actorRef, eventType, JSON.stringify(data || {}), isoNow()).run();
}

async function enqueue(env: Env, proposalId: string, eventType: string, payload: unknown): Promise<void> {
  const now = isoNow();
  await env.DB.prepare("INSERT INTO outbox_jobs (id, proposal_id, event_type, payload_json, status, next_attempt_at, created_at, updated_at) VALUES (?, ?, ?, ?, 'pending', ?, ?, ?)")
    .bind(id("job"), proposalId, eventType, JSON.stringify({ event_type: eventType, ...objectOrEmpty(payload) }), now, now, now).run();
}

async function uniqueSlug(env: Env, base: string): Promise<string> {
  let candidate = base;
  for (let i = 0; i < 10; i++) {
    const found = await env.DB.prepare("SELECT id FROM proposals WHERE slug = ?").bind(candidate).first();
    if (!found) return candidate;
    candidate = `${base}-${Math.random().toString(36).slice(2, 8)}`;
  }
  return `${base}-${Date.now()}`;
}

function renderProposalFragment(companyName: string, fields: Record<string, unknown>, sections: Record<string, unknown>, brand: string): string {
  const fallback = {
    intro: `<section><h2>Dear ${escapeHtml(companyName)} team,</h2><p>${escapeHtml(brand)} is ready to help your team run recurring work with control, accountability, and proof.</p></section>`,
    executive_summary: `<section><h2>Executive Summary</h2><p>This proposal outlines the recommended ${escapeHtml(brand)} plan, implementation path, and investment.</p></section>`,
    pricing: `<section><h2>Investment</h2><p>${escapeHtml(String(fields.amount || "Pricing to be confirmed"))}</p></section>`
  };
  const merged = { ...fallback, ...sections };
  return Object.entries(merged).map(([, value]) => String(value)).join("\n");
}

interface ProposalView {
  company_name: string;
  proposal_id: string;
  slug: string;
  status: string;
  brand: string;
  data: Record<string, unknown>;
  fields: Record<string, unknown>;
  sections: Record<string, unknown>;
}

function s(v: unknown, fallback = ""): string {
  return typeof v === "string" && v.trim() ? v : fallback;
}
function arr(v: unknown): Record<string, unknown>[] {
  return Array.isArray(v) ? v.filter((x) => x && typeof x === "object") as Record<string, unknown>[] : [];
}
function strArr(v: unknown): string[] {
  return Array.isArray(v) ? v.map((x) => String(x)) : [];
}
function paras(v: unknown): string {
  const list = Array.isArray(v) ? v.map((x) => String(x)) : s(v) ? [s(v)] : [];
  return list.map((p) => `<p class="ps-body">${escapeHtml(p)}</p>`).join("");
}
function parasLede(v: unknown): string {
  const list = Array.isArray(v) ? v.map((x) => String(x)) : s(v) ? [s(v)] : [];
  return list.map((p, i) => `<p class="ps-body${i === 0 ? " ps-lede" : ""}">${escapeHtml(p)}</p>`).join("");
}

function renderFullPage(view: ProposalView): string {
  const { company_name, proposal_id, slug, status, brand, fields, sections } = view;
  const accepted = status === "accepted";
  const img = (name: string) => `/p/${encodeURIComponent(slug)}/img/${name}`;
  // Parallax section background helper (brand-v4 theme images, optional per section).
  // Returns the class + inline style only if the named asset is configured, so proposals
  // without background art render unchanged.
  const bgImages = objOf(fields.bg_images);
  const bg = (key: string) => {
    const name = s(bgImages[key]);
    return name ? ` ps-bg" style="--ps-bg-img:url('${img(name)}')` : "";
  };
  const heroName = s(fields.hero_image, "hero.jpg");
  const workspaceName = s(fields.workspace_image, "workspace.jpg");
  const proposalDate = s(fields.proposal_date, "");
  const validThrough = s(fields.valid_through, "");
  const accountLead = s(fields.account_lead, "Jane Doe");
  const accountLeadEmail = s(fields.account_lead_email, "jane@example.com");

  // --- Social proof (all optional, fields-driven; absent -> renders nothing) ---
  const sp = objOf(fields.social_proof);
  // Dual-logo lockup: PS logo + prospect logo (or typographic wordmark fallback).
  const psLogoName = s(sp.ps_logo);
  const prospectLogoName = s(sp.prospect_logo);
  const heroLockup = psLogoName ? `
    <div class="ps-lockup">
      <img class="ps-lockup-ps" src="${img(psLogoName)}" alt="${escapeHtml(brand)}" loading="eager" decoding="async">
      <span class="ps-lockup-x" aria-hidden="true">&times;</span>
      ${prospectLogoName
        ? `<img class="ps-lockup-prospect" src="${img(prospectLogoName)}" alt="${escapeHtml(company_name)}" loading="eager" decoding="async">`
        : `<span class="ps-lockup-word">${escapeHtml(company_name)}</span>`}
    </div>` : "";
  // Review badge / star strip (global-ish config carried per proposal in fields.social_proof.reviews).
  const reviews = objOf(sp.reviews);
  const reviewSites = arr(reviews.sites);
  const aggregateLine = s(reviews.aggregate_line);
  const avgRating = Number(reviews.avg_rating) || 0;
  function starRow(rating: number): string {
    const full = Math.floor(rating);
    const half = rating - full >= 0.25 && rating - full < 0.85;
    let out = "";
    for (let i = 0; i < 5; i++) {
      if (i < full) out += `<span class="ps-star ps-star-full">&#9733;</span>`;
      else if (i === full && half) out += `<span class="ps-star ps-star-half"><span>&#9733;</span>&#9733;</span>`;
      else out += `<span class="ps-star ps-star-empty">&#9733;</span>`;
    }
    return `<span class="ps-stars" role="img" aria-label="${rating} out of 5 stars">${out}</span>`;
  }
  const complianceBadges = strArr(reviews.compliance_badges);
  const badgeStripBlock = (reviewSites.length || aggregateLine) ? `
  <section class="ps-section ps-proof-strip ps-reveal">
    <div class="ps-wide">
      <div class="ps-proof-head">
        ${avgRating ? `${starRow(avgRating)}<span class="ps-proof-rating">${escapeHtml(s(reviews.avg_rating_label, avgRating.toFixed(1)))} / 5 average</span>` : ""}
        ${aggregateLine ? `<p class="ps-proof-agg">${escapeHtml(aggregateLine)}</p>` : ""}
      </div>
      ${reviewSites.length ? `<div class="ps-proof-badges">
        ${reviewSites.map((r) => {
          const site = s(r.site);
          const rating = Number(r.rating) || 0;
          const count = s(r.count);
          const url = s(r.url);
          const cls = `ps-proof-badge ps-proof-${site.toLowerCase().replace(/[^a-z0-9]/g, "")}`;
          const inner = `<span class="ps-proof-badge-site">${escapeHtml(site)}</span>${rating ? `<span class="ps-proof-badge-rating">${rating.toFixed(1)} &#9733;</span>` : ""}${count ? `<span class="ps-proof-badge-count">${escapeHtml(count)} reviews</span>` : ""}`;
          return url ? `<a class="${cls}" href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer">${inner}</a>` : `<span class="${cls}">${inner}</span>`;
        }).join("")}
      </div>` : ""}
      ${complianceBadges.length ? `<div class="ps-proof-compliance">${complianceBadges.map((b) => `<img class="ps-proof-cert" src="${img(b)}" alt="Compliance certification" loading="lazy">`).join("")}</div>` : ""}
    </div>
  </section>` : "";
  // Customer logo wall.
  const wall = objOf(sp.logo_wall);
  const wallLogos = strArr(wall.logos);
  const logoWallBlock = wallLogos.length ? `
  <section class="ps-section ps-fill ps-logowall ps-reveal">
    <div class="ps-wide">
      <h2 class="ps-h2-center">${escapeHtml(s(wall.heading, "Trusted by operations teams that can't afford to miss a step"))}</h2>
      ${s(wall.subhead) ? `<p class="ps-section-desc">${escapeHtml(s(wall.subhead))}</p>` : ""}
      <div class="ps-logo-grid">
        ${wallLogos.map((l) => `<div class="ps-logo-cell"><img src="${img(l)}" alt="${escapeHtml(brand)} customer" loading="lazy"></div>`).join("")}
      </div>
    </div>
  </section>` : "";
  // Testimonial cards.
  const testimonials = arr(sp.testimonials);
  const testimonialBlock = testimonials.length ? `
  <section class="ps-section ps-testimonials ps-reveal">
    <div class="ps-wide">
      ${s(sp.testimonials_heading) ? `<h2 class="ps-h2-center">${escapeHtml(s(sp.testimonials_heading))}</h2>` : ""}
      <div class="ps-quote-grid">
        ${testimonials.map((t) => `<figure class="ps-quote-card">
          <div class="ps-quote-mark" aria-hidden="true">&ldquo;</div>
          <blockquote class="ps-quote-body">${escapeHtml(s(t.quote))}</blockquote>
          <figcaption class="ps-quote-cite">
            <span class="ps-quote-name">${escapeHtml(s(t.name))}</span>
            ${s(t.title) || s(t.company) ? `<span class="ps-quote-role">${escapeHtml([s(t.title), s(t.company)].filter(Boolean).join(", "))}</span>` : ""}
            ${s(t.source) ? `<span class="ps-quote-source">${escapeHtml(s(t.source))}</span>` : ""}
          </figcaption>
        </figure>`).join("")}
      </div>
    </div>
  </section>` : "";

  const letter = objOf(sections.letter);
  const exec = objOf(sections.executive_summary);
  const needs = objOf(sections.needs);
  const challenges = arr(needs.items).length ? arr(needs.items) : arr(sections.challenges);
  const solution = objOf(sections.solution);
  const why = arr(sections.why);
  const businessCase = objOf(sections.business_case);
  const rollout = arr(sections.rollout);
  const investment = objOf(sections.investment);
  const security = objOf(sections.security);
  const team = arr(sections.team);
  const about = objOf(sections.about);
  const terms = strArr(sections.terms);

  const heroBlock = `
  <section class="ps-hero">
    <div class="ps-hero-img-wrap"><img class="ps-hero-img" src="${img(heroName)}" alt="${escapeHtml(brand)} and ${escapeHtml(company_name)}" width="1600" height="896"><div class="ps-hero-scrim"></div></div>
    <div class="ps-hero-card-wrap"><div class="ps-hero-card">
      ${heroLockup || `<div class="ps-mark">${escapeHtml(brand)}</div>`}
      <h1 class="ps-hero-heading"><span class="ps-hero-prefix">Proposal for</span><span class="ps-recipient">${escapeHtml(company_name)}</span></h1>
      ${proposalDate ? `<p class="ps-hero-meta">Prepared by ${escapeHtml(brand)} &middot; ${escapeHtml(proposalDate)}</p>` : ""}
      <p class="ps-hero-meta">Account Lead: ${escapeHtml(accountLead)} &middot; ${escapeHtml(accountLeadEmail)}</p>
      ${validThrough ? `<p class="ps-hero-valid">Valid through ${escapeHtml(validThrough)}</p>` : ""}
      ${accepted ? "" : `<a class="ps-hero-cta" href="#accept-form-wrap">Review and accept</a>`}
    </div></div>
  </section>`;

  const letterBlock = `
  <section class="ps-section ps-letter ps-reveal${bg("letter")}">
    <div class="ps-narrow">
      <p class="ps-body">Dear ${escapeHtml(s(letter.greeting, company_name))},</p>
      ${parasLede(letter.paragraphs)}
      <p class="ps-body">Every workflow we deploy for customers, we have already built and tested for ourselves. Let's get to work.</p>
      <p class="ps-sign">${escapeHtml(s(letter.signoff_name, accountLead))} | ${escapeHtml(s(letter.signoff_title, "Cofounder and CEO"))}</p>
    </div>
  </section>`;

  const execBullets = strArr(exec.bullets);
  const execBlock = (paras(exec.paragraphs) || execBullets.length) ? `
  <section class="ps-section ps-tight-top ps-reveal${bg("exec")}">
    <div class="ps-narrow">
      <h2 class="ps-h2-left">Executive Summary</h2>
      ${parasLede(exec.paragraphs)}
      ${execBullets.length ? `<ul class="ps-bullets">${execBullets.map((b) => `<li>${escapeHtml(b)}</li>`).join("")}</ul>` : ""}
    </div>
  </section>` : "";

  const challengesBlock = challenges.length ? `
  <section class="ps-section ps-fill ps-reveal${bg("needs")}">
    <div class="ps-wide">
      <h2 class="ps-h2-center">${escapeHtml(s(needs.heading, "Understanding Your Needs"))}</h2>
      ${s(needs.subhead) ? `<p class="ps-section-desc">${escapeHtml(s(needs.subhead))}</p>` : ""}
      <div class="ps-grid-3">
        ${challenges.map((c) => `<div class="ps-card"><h3 class="ps-card-title">${escapeHtml(s(c.title))}</h3><p class="ps-card-desc">${escapeHtml(s(c.desc))}</p></div>`).join("")}
      </div>
    </div>
  </section>` : "";

  const workspaceBlock = `
  <section class="ps-image-break ps-reveal"><div class="ps-image-wrap"><img class="ps-editorial-img" src="${img(workspaceName)}" alt="${escapeHtml(brand)} operations" width="1600" height="896"></div></section>`;

  const solutionExtras = arr(solution.items);
  const solutionBlock = (paras(solution.intro) || solutionExtras.length) ? `
  <section class="ps-section ps-tight-top ps-reveal${bg("solution")}">
    <div class="ps-narrow">
      <h2 class="ps-h2-left">${escapeHtml(s(solution.heading, "The Solution"))}</h2>
      ${parasLede(solution.intro)}
      ${solutionExtras.map((it) => `<h3 class="ps-h3">${escapeHtml(s(it.title))}</h3><p class="ps-body">${escapeHtml(s(it.desc))}</p>`).join("")}
    </div>
  </section>` : "";

  const whyBlock = why.length ? `
  <section class="ps-section ps-roles ps-reveal${bg("why")}">
    <div class="ps-wide">
      <h2 class="ps-h2-center">Why ${escapeHtml(brand)}</h2>
      <div class="ps-grid-3 ps-roles-grid">
        ${why.map((w) => `<div class="ps-role-card"><h3 class="ps-role-title">${escapeHtml(s(w.title))}</h3><p class="ps-role-desc">${escapeHtml(s(w.desc))}</p></div>`).join("")}
      </div>
    </div>
  </section>` : "";

  const bcRows = arr(businessCase.rows);
  const businessCaseBlock = bcRows.length ? `
  <section class="ps-section ps-reveal">
    <div class="ps-wide">
      <h2 class="ps-h2-center">${escapeHtml(s(businessCase.heading, "Business Case"))}</h2>
      ${s(businessCase.subhead) ? `<p class="ps-section-desc">${escapeHtml(s(businessCase.subhead))}</p>` : ""}
      <div class="ps-table-scroll"><table class="ps-table"><thead><tr>${strArr(businessCase.columns).map((c) => `<th>${escapeHtml(c)}</th>`).join("")}</tr></thead>
      <tbody>${bcRows.map((r) => {
        const cells = strArr(r.cells);
        const cls = r.highlight ? ' class="ps-row-accent"' : "";
        return `<tr${cls}>${cells.map((cell) => `<td>${escapeHtml(cell)}</td>`).join("")}</tr>`;
      }).join("")}</tbody></table></div>
      ${s(businessCase.footnote) ? `<p class="ps-footnote">${escapeHtml(s(businessCase.footnote))}</p>` : ""}
    </div>
  </section>` : "";

  const rolloutBlock = rollout.length ? `
  <section class="ps-rollout ps-reveal">
    <div class="ps-wide">
      <span class="ps-rollout-kicker">After you sign</span>
      <h2 class="ps-rollout-heading">${escapeHtml(s(sections.rollout_heading as string, "Transformation Journey"))}</h2>
      <p class="ps-rollout-sub">${escapeHtml(s(sections.rollout_sub as string, "From first workflow to enterprise-scale transformation."))}</p>
      <div class="ps-steps-grid">
        ${rollout.map((step, i) => `<div class="ps-step-card"><div class="ps-step-num">${i + 1}</div><h3 class="ps-step-title">${escapeHtml(s(step.title))}</h3><p class="ps-step-desc">${escapeHtml(s(step.desc))}</p></div>`).join("")}
      </div>
    </div>
  </section>` : "";

  const invItems = arr(investment.items);
  const investmentBlock = invItems.length ? `
  <section class="ps-section ps-investment ps-reveal${bg("investment")}">
    <div class="ps-narrow">
      <h2 class="ps-h2-left">Investment</h2>
      <div class="ps-invest-card">
        <div class="ps-invest-accent"></div>
        <div class="ps-invest-inner">
          ${s(investment.plan_name) ? `<h3 class="ps-invest-plan">${escapeHtml(s(investment.plan_name))}</h3>` : ""}
          <div class="ps-invest-grid">
            ${invItems.map((it) => `<div><p class="ps-invest-label">${escapeHtml(s(it.label))}</p><p class="ps-invest-value">${escapeHtml(s(it.value))}</p></div>`).join("")}
          </div>
          ${s(investment.includes) ? `<div class="ps-invest-includes"><p>${escapeHtml(s(investment.includes))}</p></div>` : ""}
        </div>
      </div>
      ${s(investment.not_included) ? `<p class="ps-footnote-left">${escapeHtml(s(investment.not_included))}</p>` : ""}
    </div>
  </section>` : "";

  const securityBlock = paras(security.paragraphs) ? `
  <section class="ps-section ps-fill ps-reveal">
    <div class="ps-narrow">
      <h2 class="ps-h2-left">${escapeHtml(s(security.heading, "Security Approach"))}</h2>
      ${parasLede(security.paragraphs)}
    </div>
  </section>` : "";

  const teamBlock = team.length ? `
  <section class="ps-section ps-reveal">
    <div class="ps-narrow">
      <h2 class="ps-h2-left">Your Team</h2>
      <div class="ps-team-grid">
        ${team.map((m) => { const photo = s(m.photo); return `<div class="ps-team-card"><div class="ps-team-avatar">${photo ? `<img src="${img(photo)}" alt="${escapeHtml(s(m.name))}" loading="lazy">` : escapeHtml(initials(s(m.name)))}</div><p class="ps-team-role">${escapeHtml(s(m.role))}</p><p class="ps-team-name">${escapeHtml(s(m.name))}</p><p class="ps-team-detail">${escapeHtml(s(m.detail))}</p></div>`; }).join("")}
      </div>
      ${about.heading || paras(about.paragraphs) ? `<h2 class="ps-h2-left">${escapeHtml(s(about.heading, `About ${brand}`))}</h2>${paras(about.paragraphs)}` : ""}
      ${terms.length ? `<h2 class="ps-h2-left">Terms</h2><div class="ps-terms">${terms.map((t) => `<p>${escapeHtml(t)}</p>`).join("")}</div>` : ""}
    </div>
  </section>` : "";

  const acceptBlock = `
  <section class="ps-section ps-accept-section ps-reveal${bg("accept")}" aria-labelledby="accept-heading">
    <div class="ps-form-narrow">
      <div class="ps-accept-card">
        <div id="accept-form-wrap" ${accepted ? 'style="display:none"' : ""}>
          <h2 id="accept-heading" class="ps-accept-title">Accept this Proposal</h2>
          <p class="ps-accept-sub">Sign below and the acceptance is logged to both parties.</p>
          ${validThrough ? `<p class="ps-accept-valid">Valid through ${escapeHtml(validThrough)}</p>` : ""}
          <form id="proposal-accept-form" class="ps-accept-form">
            <div><label for="ps-name">Full Name</label><input id="ps-name" name="signer_name" required maxlength="200" autocomplete="name" placeholder="Your full name"></div>
            <div><label for="ps-email">Email</label><input id="ps-email" name="signer_email" type="email" required maxlength="254" autocomplete="email" placeholder="you@example.com"></div>
            <div><label for="ps-title">Title <span class="ps-opt">(optional)</span></label><input id="ps-title" name="signer_title" maxlength="200" autocomplete="organization-title" placeholder="Your role"></div>
            <div><label for="ps-sig">Signature</label><div class="ps-sig-field"><input id="ps-sig" name="signer_signature" required maxlength="200" placeholder="Type your full name to sign" class="ps-sig-input"></div></div>
            <button type="submit" id="accept-btn" class="ps-btn">Accept Proposal</button>
            <p class="ps-accept-legal">By clicking Accept, you agree to the terms in this proposal and authorize ${escapeHtml(brand)} to begin the engagement.</p>
          </form>
        </div>
        <div id="accept-loading" style="display:none" class="ps-accept-state" role="status" aria-live="polite"><div class="ps-spinner"></div><p>Submitting your acceptance...</p></div>
        <div id="accept-success" style="display:none" class="ps-accept-state" role="status" aria-live="polite"><div class="ps-check">&#10003;</div><h2>Thank You</h2><p id="accept-success-msg"></p><p class="ps-accept-next">Your account lead, ${escapeHtml(accountLead)}, will reach out within one business day to schedule kickoff and confirm next steps.</p><p class="ps-accept-note">A signed confirmation will be sent to both parties.</p></div>
        <div id="accept-already" class="ps-accept-state" role="status" ${accepted ? "" : 'style="display:none"'}><div class="ps-check">&#10003;</div><h2>Proposal Accepted</h2><p id="accept-already-msg">This proposal has been accepted. We're excited to get started.</p><p class="ps-accept-next">Your account lead, ${escapeHtml(accountLead)}, will be in touch shortly to begin onboarding.</p><p class="ps-accept-note">If you need assistance, contact <a href="mailto:${escapeHtml(accountLeadEmail)}">${escapeHtml(accountLeadEmail)}</a>.</p></div>
      </div>
    </div>
  </section>`;

  const contactBlock = `
  <section class="ps-final">
    <div class="ps-narrow ps-center">
      <h2 class="ps-final-heading">Questions?</h2>
      <p class="ps-final-sub">Contact ${escapeHtml(accountLead)} at <a href="mailto:${escapeHtml(accountLeadEmail)}">${escapeHtml(accountLeadEmail)}</a></p>
      <p class="ps-final-foot">${escapeHtml(brand)}</p>
    </div>
  </section>`;

  const script = `(function(){
    var reduce=window.matchMedia&&window.matchMedia('(prefers-reduced-motion:reduce)').matches;
    var reveals=document.querySelectorAll('.ps-reveal');
    if(reduce||!('IntersectionObserver' in window)){reveals.forEach(function(el){el.classList.add('ps-in');});}
    else{var io=new IntersectionObserver(function(entries){entries.forEach(function(en){if(en.isIntersecting){en.target.classList.add('ps-in');io.unobserve(en.target);}});},{rootMargin:'0px 0px -8% 0px',threshold:0.08});reveals.forEach(function(el){io.observe(el);});}
    var btn=document.getElementById('accept-btn');
    var form=document.getElementById('proposal-accept-form');
    if(!form)return;
    form.addEventListener('submit',async function(e){
      e.preventDefault();
      if(btn.disabled)return; btn.disabled=true;
      var data=Object.fromEntries(new FormData(form).entries());
      document.getElementById('accept-form-wrap').style.display='none';
      document.getElementById('accept-loading').style.display='block';
      try{
        var r=await fetch('/api/proposals/${proposal_id}/accept',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(data)});
        var j=await r.json();
        document.getElementById('accept-loading').style.display='none';
        if(r.ok){document.getElementById('accept-success').style.display='block';document.getElementById('accept-success-msg').textContent="We're excited to partner with ${escapeJs(company_name)}.";}
        else if(j.error==='proposal_not_published'||r.status===409){document.getElementById('accept-already').style.display='block';}
        else{throw new Error(j.message||'failed');}
      }catch(err){
        document.getElementById('accept-loading').style.display='none';
        document.getElementById('accept-form-wrap').style.display='block';
        btn.disabled=false;btn.textContent='Try Again';
        alert('Something went wrong. Please try again or contact ${escapeJs(accountLeadEmail)}.');
      }
    });
  })();`;

  return `<html lang="en"><head><meta charset="utf-8"><meta name="robots" content="noindex,nofollow"><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="preload" href="/font/inter.woff2" as="font" type="font/woff2" crossorigin><link rel="preload" href="/font/cabin.woff2" as="font" type="font/woff2" crossorigin><title>Proposal for ${escapeHtml(company_name)}</title><style>${css()}</style></head><body><a class="ps-skip" href="#accept-form-wrap">Skip to accept</a><main id="ps-main" class="ps-main">${heroBlock}${letterBlock}${execBlock}${badgeStripBlock}${challengesBlock}${workspaceBlock}${solutionBlock}${whyBlock}${logoWallBlock}${testimonialBlock}${businessCaseBlock}${rolloutBlock}${investmentBlock}${securityBlock}${teamBlock}${acceptBlock}${contactBlock}</main><script>${script}</script></body></html>`;
}

function objOf(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function initials(name: string): string {
  return name.split(/\s+/).filter(Boolean).slice(0, 2).map((p) => p[0]?.toUpperCase() || "").join("") || "";
}

function escapeJs(value: string): string {
  return value.replace(/[\\'"<>\n\r]/g, (c) => ({ "\\": "\\\\", "'": "\\'", "\"": "\\\"", "<": "\\u003c", ">": "\\u003e", "\n": "\\n", "\r": "" }[c] || c));
}

function appShell(env: Env): string {
  const brand = brandName(env);
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="robots" content="noindex,nofollow"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escapeHtml(brand)} Proposals</title><style>${css()}</style></head><body><main class="ps-main"><section class="ps-section"><div class="ps-narrow"><div class="ps-mark">${escapeHtml(brand)}</div><h1 class="ps-h2-left" style="font-size:2.5rem">Proposal Generator API</h1><p class="ps-body">Use the API or the MCP endpoint to create, edit, and publish branded proposals.</p><pre class="ps-pre">POST ${escapeHtml(env.APP_BASE_URL)}/api/proposals\nPATCH ${escapeHtml(env.APP_BASE_URL)}/api/proposals/:id\nPOST ${escapeHtml(env.APP_BASE_URL)}/api/proposals/:id/publish\nPOST ${escapeHtml(env.APP_BASE_URL)}/api/assets\nPOST ${escapeHtml(env.APP_BASE_URL)}/mcp</pre></div></section></main></body></html>`;
}

function notFoundPage(): string {
  return "<!doctype html><html><head><meta name=\"robots\" content=\"noindex,nofollow\"><title>Not found</title></head><body style=\"font-family:Inter,Arial,sans-serif;color:#1E2B36;text-align:center;padding:80px\"><h1>Proposal not found</h1></body></html>";
}

function css(): string {
  return `
@font-face{font-family:'Inter';font-style:normal;font-weight:400 700;font-display:swap;src:url('/font/inter.woff2') format('woff2')}
@font-face{font-family:'Cabin';font-style:normal;font-weight:700;font-display:swap;src:url('/font/cabin.woff2') format('woff2')}
:root{
--blue:#2C98E3;--blue-d:#1F7CC0;--ink:#1E2B36;--body:#3A4A57;--slate:#4A5C68;--meta:#5F7482;
--line:#DEE4E8;--surface:#F4F7FA;--surface-2:#EAF0F5;
--sp1:0.5rem;--sp2:1rem;--sp3:1.5rem;--sp4:2rem;--sp5:3rem;--sp6:4rem
}
*{box-sizing:border-box}
body{font-family:Inter,-apple-system,BlinkMacSystemFont,Arial,sans-serif;color:var(--ink);background:#fff;margin:0;line-height:1.6;-webkit-font-smoothing:antialiased}
h1,h2,h3{font-family:Cabin,Inter,Arial,sans-serif;color:var(--ink)}
a{color:var(--blue)}
a:focus-visible,button:focus-visible,input:focus-visible{outline:2px solid var(--blue);outline-offset:2px;border-radius:6px}
.ps-skip{position:absolute;left:-9999px;top:0;background:var(--blue);color:#fff;padding:var(--sp1) var(--sp2);border-radius:0 0 8px 0;z-index:50;font-weight:600}
.ps-skip:focus{left:0}
.ps-mark{color:var(--blue);font-weight:700;letter-spacing:-0.01em;font-size:1.05rem;margin-bottom:var(--sp2)}
.ps-narrow{max-width:660px;margin:0 auto;padding:0 24px}
.ps-wide{max-width:980px;margin:0 auto;padding:0 24px}
.ps-form-narrow{max-width:620px;margin:0 auto;padding:0 24px}
.ps-image-wrap{max-width:1040px;margin:0 auto;padding:0 24px}
.ps-section{padding:var(--sp5) 0}
.ps-fill{background:var(--surface)}
.ps-tight-top{padding-top:var(--sp3)}
.ps-tight-bottom{padding-bottom:var(--sp3)}
.ps-body{font-size:1.0625rem;color:var(--body);line-height:1.8;margin:0 0 1.2rem}
.ps-lede::first-line{font-weight:600;color:var(--ink)}
.ps-sign{font-size:1.0625rem;color:var(--ink);font-weight:600;margin-top:var(--sp3)}
.ps-h2-left{font-size:2rem;line-height:1.15;margin:0 0 var(--sp3);text-align:left}
.ps-h2-center{font-size:2.1rem;line-height:1.18;margin:0 0 var(--sp1);text-align:center}
.ps-h3{font-size:1.2rem;line-height:1.25;color:var(--ink);margin:1.8rem 0 0.6rem}
.ps-section-desc{text-align:center;color:var(--slate);font-size:1.0625rem;margin:0 auto var(--sp5);max-width:640px}
.ps-bullets{list-style:none;padding:0;margin:var(--sp1) 0 0;display:flex;flex-direction:column;gap:0.6rem}
.ps-bullets li{position:relative;padding-left:1.7rem;color:var(--body);font-size:1.0625rem;line-height:1.6}
.ps-bullets li:before{content:"";position:absolute;left:0;top:0.28em;width:1.1rem;height:0.65rem;border-left:2.5px solid var(--blue);border-bottom:2.5px solid var(--blue);transform:rotate(-45deg)}
/* HERO */
.ps-hero{position:relative;min-height:560px;display:flex;align-items:flex-end}
.ps-hero-img-wrap{position:absolute;inset:0;overflow:hidden;background:var(--surface-2)}
.ps-hero-img{width:100%;height:100%;object-fit:cover}
.ps-hero-scrim{position:absolute;inset:0;background:linear-gradient(180deg,rgba(255,255,255,0.10) 0%,rgba(255,255,255,0.0) 32%,rgba(30,43,54,0.16) 100%)}
.ps-hero-card-wrap{position:relative;z-index:1;width:100%;max-width:980px;margin:0 auto;padding:0 24px;transform:translateY(42%);display:flex;justify-content:center}
.ps-hero-card{background:#fff;border-radius:16px;padding:var(--sp4) 3rem;box-shadow:0 18px 50px rgba(30,43,54,0.18);border:1px solid var(--line);width:100%;text-align:center}
.ps-hero-heading{font-size:clamp(2rem,5vw,2.9rem);font-weight:700;line-height:1.08;margin:0 0 0.9rem;letter-spacing:-0.01em}
.ps-hero-prefix{display:block;font-size:0.62em;font-weight:600;color:var(--meta);text-transform:uppercase;letter-spacing:0.08em;margin-bottom:0.4rem}
.ps-recipient{display:inline-block;color:var(--blue)}
.ps-hero-meta{font-size:0.95rem;font-weight:600;color:var(--slate);margin:0.15rem 0}
.ps-hero-valid{display:block;margin-top:0.7rem;font-size:0.82rem;font-weight:600;color:var(--meta);letter-spacing:0.02em}
.ps-hero-cta{display:inline-block;margin-top:1.2rem;padding:0.7rem 1.6rem;background:var(--blue);color:#fff;border-radius:999px;font-weight:600;font-size:0.95rem;text-decoration:none;transition:background 0.15s ease}
.ps-hero-cta:hover{background:var(--blue-d)}
.ps-letter{padding-top:clamp(9rem,15vw,13rem)}
/* CARDS */
.ps-grid-3{display:grid;grid-template-columns:repeat(3,1fr);gap:1.2rem}
.ps-card{background:#fff;border:1px solid var(--line);border-radius:12px;padding:1.6rem}
.ps-fill .ps-card{background:#fff}
.ps-card-title{color:var(--blue);font-size:1.1rem;margin:0 0 0.6rem}
.ps-card-desc{color:var(--body);font-size:1rem;line-height:1.62;margin:0}
.ps-image-break{padding:var(--sp4) 0}
.ps-editorial-img{width:100%;height:auto;border-radius:16px}
.ps-roles{background:var(--surface)}
.ps-role-card{background:#fff;border:1px solid var(--line);border-radius:12px;padding:1.6rem}
.ps-role-title{font-size:1.1rem;margin:0 0 0.55rem}
.ps-role-desc{color:var(--body);font-size:1rem;line-height:1.62;margin:0}
/* TABLE */
.ps-table-scroll{overflow-x:auto}
.ps-table{width:100%;border-collapse:separate;border-spacing:0;border:1px solid var(--line);border-radius:12px;overflow:hidden;font-size:0.97rem;background:#fff}
.ps-table th{padding:0.95rem 1.2rem;text-align:left;font-weight:700;color:var(--ink);border-bottom:1px solid var(--line);background:var(--surface)}
.ps-table td{padding:0.95rem 1.2rem;color:var(--body);border-bottom:1px solid var(--line)}
.ps-table tr:last-child td{border-bottom:0}
.ps-row-accent td{color:var(--ink);font-weight:700;background:rgba(44,152,227,0.08)}
.ps-row-accent td:first-child{box-shadow:inset 4px 0 0 var(--blue)}
.ps-footnote{text-align:center;font-style:italic;color:var(--meta);margin-top:1.4rem;font-size:0.95rem}
.ps-footnote-left{color:var(--body);font-size:0.92rem;line-height:1.6;margin-top:0.8rem}
/* ROLLOUT (the single dramatic dark beat) */
.ps-rollout{background:var(--ink);color:#fff;padding:var(--sp6) 0}
.ps-rollout-kicker{display:block;text-align:center;color:var(--blue);font-weight:600;text-transform:uppercase;letter-spacing:0.12em;font-size:0.78rem;margin:0 0 0.6rem}
.ps-rollout-heading{color:#fff;text-align:center;font-size:2.1rem;line-height:1.15;margin:0 0 0.5rem}
.ps-rollout-sub{text-align:center;color:rgba(255,255,255,0.74);margin:0 auto var(--sp5);max-width:620px}
.ps-steps-grid{display:grid;grid-template-columns:repeat(4,1fr);gap:1rem;position:relative}
.ps-steps-grid:before{content:"";position:absolute;top:2rem;left:8%;right:8%;height:2px;background:linear-gradient(90deg,rgba(44,152,227,0.0),rgba(44,152,227,0.55) 12%,rgba(44,152,227,0.55) 88%,rgba(44,152,227,0.0));z-index:0}
.ps-step-card{background:rgba(255,255,255,0.05);border:1px solid rgba(255,255,255,0.14);border-radius:12px;padding:1.5rem;position:relative;z-index:1}
.ps-step-num{width:2.4rem;height:2.4rem;border-radius:50%;background:var(--blue);color:#fff;font-weight:700;display:flex;align-items:center;justify-content:center;margin-bottom:0.9rem;box-shadow:0 0 0 5px var(--ink)}
.ps-step-title{color:#fff;font-size:1.05rem;margin:0 0 0.4rem}
.ps-step-desc{color:rgba(255,255,255,0.82);font-size:0.92rem;line-height:1.6;margin:0}
/* INVESTMENT (visual climax) */
.ps-investment{background:var(--surface)}
.ps-invest-card{background:#fff;border:1px solid var(--line);border-radius:16px;padding:0;margin-bottom:1rem;overflow:hidden;box-shadow:0 14px 40px rgba(30,43,54,0.08)}
.ps-invest-accent{height:5px;background:var(--blue)}
.ps-invest-inner{padding:2.2rem}
.ps-invest-plan{color:var(--blue);font-family:Cabin,Inter,Arial,sans-serif;font-size:1.7rem;font-weight:700;line-height:1.12;margin:0 0 1.5rem}
.ps-invest-grid{display:grid;grid-template-columns:1fr 1fr;gap:1.3rem 1.1rem}
.ps-invest-label{font-size:0.74rem;color:var(--slate);font-weight:600;text-transform:uppercase;letter-spacing:0.06em;margin:0 0 0.3rem}
.ps-invest-value{font-family:Cabin,Inter,Arial,sans-serif;font-size:1.5rem;color:var(--ink);font-weight:700;line-height:1.15;margin:0}
.ps-invest-includes{margin-top:1.5rem;padding-top:1.3rem;border-top:1px solid var(--line)}
.ps-invest-includes p{font-size:0.95rem;color:var(--body);line-height:1.7;margin:0}
/* TEAM */
.ps-team-grid{display:grid;grid-template-columns:repeat(3,1fr);gap:1rem;margin-bottom:2.6rem}
.ps-team-card{background:#fff;border:1px solid var(--line);border-radius:12px;padding:1.4rem;text-align:center}
.ps-team-avatar{width:3.4rem;height:3.4rem;border-radius:50%;background:var(--blue);color:#fff;font-weight:700;display:flex;align-items:center;justify-content:center;margin:0 auto 0.7rem;font-size:1.1rem;overflow:hidden}
.ps-team-avatar img{width:100%;height:100%;object-fit:cover}
.ps-team-role{font-size:0.74rem;color:var(--slate);font-weight:600;text-transform:uppercase;letter-spacing:0.06em;margin:0 0 0.4rem}
.ps-team-name{font-size:1rem;font-weight:700;color:var(--ink);margin:0}
.ps-team-detail{font-size:0.88rem;color:var(--body);margin:0.2rem 0 0}
.ps-terms p{font-size:0.93rem;color:var(--body);line-height:1.7;margin:0 0 0.6rem;padding-left:1rem;position:relative}
.ps-terms p:before{content:"";position:absolute;left:0;top:0.7em;width:5px;height:5px;border-radius:50%;background:var(--blue)}
/* ACCEPT */
.ps-accept-section{padding:var(--sp5) 0 var(--sp6);background:var(--surface)}
.ps-accept-card{background:#fff;border:1px solid var(--line);border-top:5px solid var(--blue);border-radius:14px;padding:2.4rem;box-shadow:0 18px 48px rgba(44,152,227,0.14)}
.ps-accept-title{text-align:center;font-size:1.7rem;margin:0 0 0.4rem}
.ps-accept-sub{text-align:center;color:var(--slate);font-size:0.95rem;margin:0 0 0.5rem}
.ps-accept-valid{text-align:center;color:var(--meta);font-size:0.85rem;font-weight:600;margin:0 0 1.7rem}
.ps-accept-form{display:flex;flex-direction:column;gap:1rem}
.ps-accept-form label{display:block;font-size:0.85rem;font-weight:600;margin-bottom:0.35rem;color:var(--ink)}
.ps-accept-form .ps-opt{color:var(--meta);font-weight:500}
.ps-accept-form input{width:100%;padding:0.8rem 1rem;border:1px solid var(--line);border-radius:8px;font-size:1rem;font-family:inherit;color:var(--ink);transition:border-color 0.15s ease}
.ps-accept-form input:focus{border-color:var(--blue)}
.ps-sig-field{border:1px solid var(--line);border-radius:8px;padding:0.4rem 0.6rem 0.2rem;background:var(--surface)}
.ps-sig-input{font-style:italic;font-size:1.25rem;border:0!important;border-bottom:2px solid var(--line)!important;border-radius:0!important;background:transparent;padding:0.4rem 0.2rem!important}
.ps-sig-input:focus{border-bottom-color:var(--blue)!important}
.ps-btn{width:100%;background:var(--blue);color:#fff;border:0;border-radius:10px;padding:1rem 1.5rem;font-weight:700;font-size:1.05rem;cursor:pointer;margin-top:0.6rem;min-height:52px;transition:background 0.15s ease,transform 0.05s ease}
.ps-btn:hover{background:var(--blue-d)}
.ps-btn:active{transform:translateY(1px)}
.ps-btn:disabled{background:#9FB3C0;cursor:not-allowed;transform:none}
.ps-accept-legal{font-size:0.74rem;color:var(--meta);text-align:center;line-height:1.5;margin:0.3rem 0 0}
.ps-accept-state{text-align:center;padding:2.5rem 1rem}
.ps-accept-state h2{font-size:1.6rem;margin:0.6rem 0 0.6rem}
.ps-accept-state p{color:var(--body)}
.ps-accept-next{color:var(--slate);font-size:1rem;max-width:420px;margin:0.4rem auto 0;line-height:1.6}
.ps-accept-note{font-size:0.85rem;color:var(--meta);margin-top:1rem}
.ps-check{width:3.6rem;height:3.6rem;border-radius:50%;background:var(--blue);color:#fff;display:inline-flex;align-items:center;justify-content:center;font-size:1.7rem;margin-bottom:0.7rem;box-shadow:0 8px 22px rgba(44,152,227,0.3)}
.ps-spinner{width:38px;height:38px;border:3px solid var(--line);border-top-color:var(--blue);border-radius:50%;animation:psspin 0.8s linear infinite;display:inline-block}
@keyframes psspin{to{transform:rotate(360deg)}}
.ps-final{background:var(--ink);color:#fff;padding:var(--sp5) 0}
.ps-center{text-align:center}
.ps-final-heading{color:#fff;font-size:1.8rem;margin:0 0 0.5rem}
.ps-final-sub{color:rgba(255,255,255,0.82);font-size:1.05rem;margin:0 0 0.5rem}
.ps-final-sub a{color:#7CC2F0}
.ps-final-foot{font-size:0.9rem;color:rgba(255,255,255,0.6)}
.ps-final-foot a{color:rgba(255,255,255,0.78)}
.ps-pre{background:var(--surface);padding:1rem;border-radius:8px;overflow:auto;font-size:0.85rem}
/* HERO DUAL-LOGO LOCKUP */
.ps-lockup{display:flex;align-items:center;justify-content:center;gap:1.1rem;margin-bottom:var(--sp2);flex-wrap:wrap}
.ps-lockup-ps{height:30px;width:auto;display:block}
.ps-lockup-prospect{height:36px;width:auto;display:block;object-fit:contain}
.ps-lockup-x{color:var(--line);font-size:1.4rem;font-weight:300;line-height:1}
.ps-lockup-word{font-family:Cabin,Inter,Arial,sans-serif;font-weight:700;font-size:1.25rem;color:var(--ink);letter-spacing:-0.01em;line-height:1.05;max-width:14ch;text-align:left}
/* REVIEW BADGE / STAR STRIP */
.ps-proof-strip{padding:var(--sp4) 0;border-top:1px solid var(--line);border-bottom:1px solid var(--line);background:#fff}
.ps-proof-head{text-align:center;margin-bottom:var(--sp3)}
.ps-stars{display:inline-flex;gap:2px;vertical-align:middle}
.ps-star{font-size:1.35rem;line-height:1}
.ps-star-full{color:#FFBE00}
.ps-star-empty{color:var(--line)}
.ps-star-half{position:relative;color:var(--line);display:inline-block;width:1em}
.ps-star-half>span{position:absolute;left:0;top:0;width:50%;overflow:hidden;color:#FFBE00}
.ps-proof-rating{margin-left:0.6rem;font-weight:700;color:var(--ink);font-size:1.05rem;vertical-align:middle}
.ps-proof-agg{margin:0.7rem 0 0;color:var(--slate);font-size:1.05rem;font-weight:600}
.ps-proof-badges{display:flex;flex-wrap:wrap;gap:0.8rem;justify-content:center;align-items:stretch}
.ps-proof-badge{display:flex;flex-direction:column;align-items:center;gap:0.15rem;text-decoration:none;border:1px solid var(--line);border-radius:12px;padding:0.7rem 1.3rem;background:#fff;min-width:124px;transition:transform 0.12s ease,box-shadow 0.12s ease}
.ps-proof-badge:hover{transform:translateY(-2px);box-shadow:0 8px 22px rgba(30,43,54,0.10)}
.ps-proof-badge-site{font-family:Cabin,Inter,Arial,sans-serif;font-weight:700;font-size:1.05rem;color:var(--ink)}
.ps-proof-badge-rating{font-weight:700;color:#FFBE00;font-size:0.95rem}
.ps-proof-badge-count{font-size:0.78rem;color:var(--meta);font-weight:600}
.ps-proof-g2{border-top:3px solid #FF492C}
.ps-proof-g2 .ps-proof-badge-site{color:#FF492C}
.ps-proof-capterra{border-top:3px solid #FF9D28}
.ps-proof-capterra .ps-proof-badge-site{color:#044D80}
.ps-proof-getapp{border-top:3px solid #FF5C35}
.ps-proof-getapp .ps-proof-badge-site{color:#2D3748}
.ps-proof-compliance{display:flex;flex-wrap:wrap;gap:1.2rem;justify-content:center;align-items:center;margin-top:var(--sp3)}
.ps-proof-cert{height:54px;width:auto;opacity:0.9}
/* CUSTOMER LOGO WALL */
.ps-logowall .ps-h2-center{margin-bottom:var(--sp4)}
.ps-logo-grid{display:grid;grid-template-columns:repeat(4,1fr);gap:1.4rem 1.8rem;align-items:center;max-width:880px;margin:0 auto}
.ps-logo-cell{display:flex;align-items:center;justify-content:center;height:62px}
.ps-logo-cell img{max-height:38px;max-width:100%;width:auto;object-fit:contain;filter:grayscale(1);opacity:0.62;transition:filter 0.2s ease,opacity 0.2s ease}
.ps-logo-cell:hover img{filter:grayscale(0);opacity:1}
/* TESTIMONIAL CARDS */
.ps-testimonials{padding:var(--sp5) 0;background:#fff}
.ps-quote-grid{display:grid;grid-template-columns:repeat(3,1fr);gap:1.5rem;max-width:1040px;margin:0 auto;align-items:stretch}
.ps-quote-card{margin:0;background:#fff;border:1px solid var(--line);border-radius:16px;padding:2.1rem 1.9rem 1.7rem;position:relative;display:flex;flex-direction:column;box-shadow:0 12px 32px rgba(30,43,54,0.07);transition:box-shadow .2s ease,transform .2s ease}
.ps-quote-card:hover{box-shadow:0 16px 40px rgba(44,152,227,0.12);transform:translateY(-2px)}
.ps-quote-card::after{content:"";position:absolute;left:0;top:0;height:100%;width:4px;border-radius:16px 0 0 16px;background:linear-gradient(180deg,var(--blue),var(--green))}
.ps-quote-mark{font-family:Cabin,Inter,Georgia,serif;color:var(--blue);font-size:3.6rem;line-height:0.5;height:1.4rem;margin-bottom:0.3rem;font-weight:700;opacity:0.9}
.ps-quote-body{font-size:1.06rem;line-height:1.62;color:var(--ink);margin:0.6rem 0 1.4rem;font-weight:500;flex:1}
.ps-quote-cite{display:flex;flex-direction:column;gap:0.15rem;border-top:1px solid var(--line);padding-top:1.05rem;margin-top:auto}
.ps-quote-name{font-weight:700;color:var(--ink);font-size:1rem;letter-spacing:-0.01em}
.ps-quote-role{color:var(--slate);font-size:0.875rem;line-height:1.35}
.ps-quote-source{display:inline-flex;align-self:flex-start;color:var(--blue);background:rgba(44,152,227,0.08);border-radius:999px;padding:0.18rem 0.6rem;font-size:0.7rem;font-weight:600;text-transform:uppercase;letter-spacing:0.045em;margin-top:0.55rem}
/* PARALLAX SECTION BACKGROUNDS (brand-v4 theme: B&W photoreal cutout + flat brand shapes, left third clear) */
.ps-bg{position:relative;isolation:isolate;overflow:hidden}
.ps-bg:before{content:"";position:absolute;top:0;right:0;bottom:0;width:46%;z-index:-1;background-image:var(--ps-bg-img);background-repeat:no-repeat;background-position:right center;background-size:contain;background-attachment:scroll;opacity:0.08;-webkit-mask-image:linear-gradient(to right,transparent 0%,rgba(0,0,0,1) 55%);mask-image:linear-gradient(to right,transparent 0%,rgba(0,0,0,1) 55%);pointer-events:none}
.ps-bg .ps-narrow,.ps-bg .ps-wide,.ps-bg .ps-form-narrow{position:relative;z-index:1}
.ps-rollout.ps-bg:before,.ps-final.ps-bg:before{opacity:0.12;mix-blend-mode:screen}
.ps-fill.ps-bg:before{opacity:0.09}
/* SCROLL REVEAL */
.ps-reveal{opacity:0;transform:translateY(18px);transition:opacity 0.6s ease,transform 0.6s ease}
.ps-reveal.ps-in{opacity:1;transform:none}
@media(max-width:768px){
.ps-hero{min-height:380px}
.ps-hero-card{padding:1.8rem 1.4rem}
.ps-hero-card-wrap{transform:translateY(30%)}
.ps-letter{padding-top:clamp(11rem,32vw,15rem)}
.ps-recipient{white-space:normal}
.ps-grid-3,.ps-steps-grid,.ps-team-grid,.ps-invest-grid{grid-template-columns:1fr}
.ps-steps-grid:before{display:none}
.ps-rollout-heading{font-size:1.7rem}
.ps-accept-card{padding:1.7rem 1.3rem}
.ps-invest-inner{padding:1.6rem}
.ps-bg:before{width:60%;background-size:contain;opacity:0.06}
.ps-rollout.ps-bg:before,.ps-final.ps-bg:before{opacity:0.1}
.ps-logo-grid{grid-template-columns:repeat(2,1fr);gap:1.1rem 1.2rem}
.ps-logo-cell{height:52px}
.ps-logo-cell img{max-height:32px;opacity:0.7}
.ps-proof-badges{gap:0.6rem}
.ps-proof-badge{min-width:0;flex:1 1 40%;padding:0.6rem 0.8rem}
.ps-proof-cert{height:44px}
.ps-quote-grid{grid-template-columns:1fr}
.ps-lockup-ps{height:24px}
.ps-lockup-prospect{height:28px}
.ps-lockup-word{font-size:1.05rem}
}
@media(prefers-reduced-motion:reduce){
.ps-reveal{opacity:1!important;transform:none!important;transition:none}
.ps-spinner{animation:none}
}`;
}

async function readJson(request: Request): Promise<Record<string, unknown>> {
  try {
    const value = await request.json();
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("body must be an object");
    return value as Record<string, unknown>;
  } catch {
    throw httpError("invalid JSON body", 400);
  }
}

function requiredString(value: unknown, name: string): string {
  if (typeof value !== "string" || value.trim() === "") throw httpError(`${name} is required`, 400);
  return value.trim();
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function clampInt(value: string | null, min: number, max: number, fallback: number): number {
  if (!value) return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed)) return fallback;
  return Math.max(min, Math.min(max, parsed));
}

function objectOrEmpty(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function companyNameFrom(body: Record<string, unknown>): string {
  const company = objectOrEmpty(body.company);
  return optionalString(company.name) || optionalString(body.company_name) || "";
}

function assertNoPlaceholders(value: unknown): void {
  if (containsPlaceholder(value)) throw httpError("unresolved placeholder token", 400);
}

function containsPlaceholder(value: unknown): boolean {
  if (typeof value === "string") return value.includes("{{") || value.includes("}}");
  if (Array.isArray(value)) return value.some(containsPlaceholder);
  if (value && typeof value === "object") return Object.values(value).some(containsPlaceholder);
  return false;
}

function slugify(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "proposal";
}

function id(prefix: string): string {
  return `${prefix}_${crypto.randomUUID().replace(/-/g, "")}`;
}

function isoNow(): string {
  return new Date().toISOString();
}

async function generateApiKey(): Promise<string> {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return `psprop_${base64url(bytes)}`;
}

function base64url(bytes: Uint8Array): string {
  let text = "";
  for (const byte of bytes) text += String.fromCharCode(byte);
  return btoa(text).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

async function sha256(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function hmac(secret: string, payload: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(payload));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;" }[char] || char));
}

function httpError(message: string, status: number): Error {
  const error = new Error(message) as Error & { status?: number };
  error.status = status;
  return error;
}

function json(data: unknown, status = 200): Response {
  return cors(new Response(JSON.stringify(data, null, 2), { status, headers: jsonHeaders }));
}

function text(data: string, status = 200): Response {
  return cors(new Response(data, { status, headers: { "content-type": "text/plain; charset=utf-8" } }));
}

function html(data: string, headers: Record<string, string> = {}, status = 200): Response {
  return cors(new Response(data, { status, headers: { "content-type": "text/html; charset=utf-8", ...headers } }));
}

function cors(response: Response): Response {
  const headers = new Headers(response.headers);
  headers.set("access-control-allow-origin", "*");
  headers.set("access-control-allow-methods", "GET,POST,PATCH,OPTIONS");
  headers.set("access-control-allow-headers", "authorization,content-type");
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}
