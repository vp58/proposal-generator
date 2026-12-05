import { CEO_SIGNATURE_DATA_URI } from "./signature";
import { TEAM_HEADSHOTS } from "./team-headshots";
import { BRAND_LOGO_DATA_URI } from "./brand-logo";
import SOCIAL_PROOF_LIBRARY from "./social-proof-library.json";
import { CASE_LOGOS, LOGO_GAPS } from "./case-logos";
import puppeteer from "@cloudflare/puppeteer";
import { SIGNATURE_FONT_WOFF2_B64 } from "./signature-font";
import { handleDashboard, recordView, recordViewPing, newViewId, isAllowedEmail } from "./dashboard";
import { handleMcpConnect, mcpUnauthorized } from "./mcp-connect";
import { ensureOgImage, faviconResponse, ogImageUrl, ogKey, pngResponse, FAVICON_LINKS, OG_WIDTH, OG_HEIGHT, type OgSource } from "./og";

const SOCIAL_PROOF_IDS: string[] = (SOCIAL_PROOF_LIBRARY.items as { id: string; public: boolean }[]).filter((it) => it.public === true).map((it) => it.id);
const SOCIAL_PROOF_INDUSTRIES: string[] = SOCIAL_PROOF_LIBRARY.industries;

export interface Env {
  DB: D1Database;
  APP_BASE_URL: string;
  ADMIN_BOOTSTRAP_TOKEN?: string;
  N8N_PROPOSAL_WEBHOOK_URL?: string;
  N8N_SHARED_SECRET?: string;
  OPENAI_API_KEY?: string;
  AI?: { run(model: string, input: Record<string, unknown>): Promise<unknown> };
  BROWSER?: Fetcher;
  DASHBOARD_SESSION_SECRET?: string;
  DASHBOARD_ALLOWED_EMAILS?: string;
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
  async scheduled(_event: ScheduledEvent, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(drainPending(env));
  },
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    try {
      if (request.method === "OPTIONS") return cors(new Response(null, { status: 204 }));
      const url = new URL(request.url);
      const path = url.pathname;

      if (path === "/health") return json({ ok: true, service: "proposal-generator" });
      if (path === "/robots.txt") return text(ROBOTS_TXT);
      if (request.method === "GET" && (path.startsWith("/favicon") || path.startsWith("/apple-touch-icon"))) {
        const icon = await faviconResponse(path);
        if (icon) return icon;
      }
      const ogMatch = path.match(/^\/og\/([A-Za-z0-9_]+)\/([a-f0-9]{16})\.png$/);
      if (ogMatch && request.method === "GET") return await getOgImage(env, ogMatch[1], ogMatch[2]);
      const fontMatch = path.match(/^\/font\/([A-Za-z0-9._-]+)$/);
      if (fontMatch && request.method === "GET") return await getFont(env, fontMatch[1]);
      const teamMatch = path.match(/^\/team\/([a-z0-9-]+)\.jpg$/);
      if (teamMatch && request.method === "GET") return getTeamHeadshot(teamMatch[1]);
      const assetMatch = path.match(/^\/p\/([^/]+)\/img\/([^/]+)$/);
      if (assetMatch && request.method === "GET") return await getAsset(env, assetMatch[1], assetMatch[2]);
      if (path === "/api/assets" && request.method === "POST") return await uploadAsset(request, env);
      if (path === "/api/fonts" && request.method === "POST") return await uploadFont(request, env);
      const signedPdfMatch = path.match(/^\/p\/([^/]+)\/signed\.pdf$/);
      if (signedPdfMatch && request.method === "GET") return await getSignedPdf(request, signedPdfMatch[1], env);
      const signedMatch = path.match(/^\/p\/([^/]+)\/signed$/);
      if (path === "/v/ping" && request.method === "POST") return await recordViewPing(request, env);
      if (signedMatch && request.method === "GET") return await getSignedCopy(signedMatch[1], env, url.searchParams.get("pdf") === "1", request, ctx);
      if (path.startsWith("/p/") && request.method === "GET") return await getPublicProposal(path.slice(3), env, request, ctx);
      if (path.startsWith("/.well-known/") || path.startsWith("/oauth/") || path.startsWith("/dashboard/api/mcp-keys")) {
        const connect = await handleMcpConnect(request, env, path);
        if (connect) return connect;
      }
      if (path.startsWith("/dashboard")) {
        const dash = await handleDashboard(request, env, path, {
          isTestProposal,
          totalOf: (sections) => { const inv = objOf(sections.investment); return s(inv.total, "") || acceptedTotal(inv); },
          publish: async (email, proposalId) => {
            const actor = await env.DB.prepare("SELECT id, email, role FROM users WHERE email = ? AND active = 1").bind(email).first<Actor>();
            if (!actor) throw httpError("You need a generator account to publish. Ask an admin.", 403);
            return publishProposalForActor(env, actor, proposalId);
          },
          renderVersionPage: (v) => `<!doctype html>${renderFullPage({ company_name: v.company_name, proposal_id: v.proposal_id, slug: "", status: "draft", data: v.data, fields: v.fields, sections: v.sections, mode: "draft" }).replace(/<body([^>]*)>/, `<body$1>${v.banner}`)}`
        });
        if (dash) return dash;
      }
      const draftMatch = path.match(/^\/app\/proposals\/([^/]+)$/);
      if (draftMatch && request.method === "GET") return await getDraftPreview(draftMatch[1], env);
      if (path === "/mcp") return await handleMcp(request, env);
      if (path === "/api/admin/api-keys" && request.method === "POST") return await createApiKey(request, env);
      if (path === "/api/outbox/drain" && request.method === "POST") return await drainOutbox(request, env);
      if (path === "/api/proposals" && request.method === "POST") return await createProposal(request, env);
      if (path === "/api/hubspot-notes/pending" && request.method === "GET") return await pendingHubspotNotes(request, env);
      if (path === "/api/logos/pending" && request.method === "GET") return await pendingLogos(request, env);

      const proposalMatch = path.match(/^\/api\/proposals\/([^/]+)(?:\/([^/]+))?$/);
      if (proposalMatch) {
        const [, proposalId, action] = proposalMatch;
        if (!action && request.method === "GET") return await getProposal(request, env, proposalId);
        if (!action && request.method === "PATCH") return await updateProposal(request, env, proposalId);
        if (action === "publish" && request.method === "POST") return await publishProposal(request, env, proposalId);
        if (action === "accept" && request.method === "POST") return await acceptProposal(request, env, proposalId, ctx);
        if (action === "events" && request.method === "GET") return await getEvents(request, env, proposalId);
        if (action === "hubspot-note" && request.method === "POST") return await recordHubspotNote(request, env, proposalId);
        if (action === "customer-logo" && request.method === "POST") return await postCustomerLogo(request, env, proposalId);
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
  await enforceImageQa(env, fields, "write");
  const sections = objectOrEmpty(body.sections);
  const data = { ...body, owner_email: ownerEmail, company_name: companyName };
  const rendered = renderProposalFragment(companyName, fields, sections);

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
  await snapshotVersion(env, proposalId, actor.id, "created");
  await enqueue(env, proposalId, "proposal.created", { proposal_id: proposalId, owner_email: ownerEmail, company_name: companyName });
  await ensureCustomerLogo(env, proposalId);
  await refreshOgImage(env, proposalId);
  const created = await proposalResponse(env, proposalId);
  // HubSpot note payload for the agent to write with its own HubSpot connection.
  const note = await hubspotNoteTool(env, actor, { proposal_id: proposalId, action: "get" });
  delete note.history;
  created.hubspot_note = note;
  return created;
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
  await enforceImageQa(env, fields, "write");
  const sections = { ...JSON.parse(proposal.sections_json), ...objectOrEmpty(body.sections) };
  const data = { ...JSON.parse(proposal.data_json), ...objectOrEmpty(body.data) };
  const now = isoNow();
  const rendered = renderProposalFragment(proposal.company_name, fields, sections);
  await env.DB.prepare(
    "UPDATE proposals SET fields_json = ?, sections_json = ?, data_json = ?, rendered_html = ?, version = version + 1, updated_at = ? WHERE id = ?"
  ).bind(JSON.stringify(fields), JSON.stringify(sections), JSON.stringify(data), rendered, now, proposalId).run();
  await addEvent(env, proposalId, actor.id, "proposal.updated", { version: proposal.version + 1, changed_fields: Object.keys(objectOrEmpty(body.fields)), changed_sections: Object.keys(objectOrEmpty(body.sections)), changed_data: Object.keys(objectOrEmpty(body.data)) });
  await snapshotVersion(env, proposalId, actor.id, "updated");
  await enqueue(env, proposalId, "proposal.updated", { proposal_id: proposalId });
  await ensureCustomerLogo(env, proposalId);
  await refreshOgImage(env, proposalId);
  return proposalResponse(env, proposalId);
}

async function publishProposal(request: Request, env: Env, proposalId: string): Promise<Response> {
  const actor = await requireActor(request, env);
  return json(await publishProposalForActor(env, actor, proposalId));
}

async function publishProposalForActor(env: Env, actor: Actor, proposalId: string): Promise<Record<string, unknown>> {
  const proposal = await requireProposal(env, proposalId);
  await authorizeProposal(actor, proposal);
  const warnings = contentWarnings(JSON.parse(proposal.sections_json || "{}"));
  if (warnings.length) throw httpError(`content_rules_failed: ${warnings.join(" | ")}`, 422);
  await ensureCustomerLogo(env, proposalId);
  const pubFields = JSON.parse((await requireProposal(env, proposalId)).fields_json || "{}") as Record<string, unknown>;
  const logoWarnings = customerLogoWarnings(pubFields);
  if (logoWarnings.length) throw httpError(`content_rules_failed: ${logoWarnings.join(" | ")}`, 422);
  const qaBefore = JSON.stringify(pubFields.image_qa || {});
  await enforceImageQa(env, pubFields, "publish");
  if (JSON.stringify(pubFields.image_qa || {}) !== qaBefore) {
    await env.DB.prepare("UPDATE proposals SET fields_json = ? WHERE id = ?").bind(JSON.stringify(pubFields), proposalId).run();
  }
  const layout = await checkLayout(env, proposal);
  await addEvent(env, proposalId, actor.id, "layout_qa.checked", { status: layout.status, problems: layout.problems.length, checked: layout.checked, at: "publish" });
  if (layout.status === "fail") throw httpError(`layout_qa_failed: a word breaks mid-word or runs off the page. ${layout.problems.slice(0, 8).map((p) => `${p.viewport}: "${p.word}" in "${p.context}" (${p.problem})`).join(" | ")}`, 422);
  if (layout.status === "unverified") throw httpError(`layout_qa_unverified: the word-wrap check could not run (${layout.reason}). Run proposal_check_layout, then publish again.`, 422);
  const now = isoNow();
  await env.DB.prepare("UPDATE proposals SET status = 'published', published_at = COALESCE(published_at, ?), updated_at = ? WHERE id = ?")
    .bind(now, now, proposalId).run();
  await addEvent(env, proposalId, actor.id, "proposal.published", {});
  await refreshOgImage(env, proposalId);
  await enqueue(env, proposalId, "proposal.published", { proposal_id: proposalId, public_url: `${env.APP_BASE_URL}/p/${proposal.slug}` });
  return proposalResponse(env, proposalId);
}

async function acceptProposal(request: Request, env: Env, proposalId: string, ctx?: ExecutionContext): Promise<Response> {
  const proposal = await requireProposal(env, proposalId);
  const signedUrl = `${env.APP_BASE_URL}/p/${proposal.slug}/signed`;
  if (proposal.status === "accepted") return json({ accepted: true, already_accepted: true, accepted_at: proposal.accepted_at, signed_url: signedUrl });
  if (proposal.status !== "published") return json({ error: "proposal_not_published", message: "This proposal is not published yet, so it cannot be accepted." }, 409);
  const body = await readJson(request);
  const signerName = requiredString(body.signer_name, "signer_name").slice(0, 200);
  const signerEmail = requiredString(body.signer_email, "signer_email").toLowerCase().slice(0, 254);
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(signerEmail)) throw httpError("signer_email is not a valid email address", 400);
  const signature = requiredString(body.signer_signature, "signer_signature").slice(0, 200);
  const consent = body.consent === true || body.consent === "on" || body.consent === "true";
  if (!consent) throw httpError("consent is required", 400);
  const fields = JSON.parse(proposal.fields_json || "{}") as Record<string, unknown>;
  const validThrough = s(fields.valid_through, "");
  if (proposalExpired(validThrough)) return json({ error: "proposal_expired", message: `This proposal expired on ${validThrough}. Contact your account lead for an updated proposal.` }, 410);
  const billingEmail = (optionalString(body.billing_email) || "").toLowerCase().slice(0, 254);
  if (billingEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(billingEmail)) throw httpError("billing_email is not a valid email address", 400);
  const now = isoNow();
  const contentSha256 = await sha256Hex(`${proposal.version}\n${proposal.fields_json}\n${proposal.sections_json}`);
  const cf = (request as unknown as { cf?: Record<string, unknown> }).cf || {};
  const audit = {
    signer_name: signerName,
    signer_title: optionalString(body.signer_title)?.slice(0, 200) || null,
    signer_email: signerEmail,
    company_legal_name: optionalString(body.company_legal_name)?.slice(0, 200) || null,
    po_number: optionalString(body.po_number)?.slice(0, 100) || null,
    billing_email: billingEmail || null,
    signer_signature: signature,
    consent: true,
    consent_text: ACCEPT_CONSENT_TEXT,
    accepted_at: now,
    ip: request.headers.get("cf-connecting-ip") || null,
    country: typeof cf.country === "string" ? cf.country : null,
    user_agent: (request.headers.get("user-agent") || "").slice(0, 400),
    proposal_version: proposal.version,
    content_sha256: contentSha256
  };
  const update = await env.DB.prepare("UPDATE proposals SET status = 'accepted', accepted_at = ?, updated_at = ? WHERE id = ? AND status = 'published'")
    .bind(now, now, proposalId).run();
  if (!update.meta || update.meta.changes === 0) return json({ accepted: true, already_accepted: true, signed_url: signedUrl });
  await addEvent(env, proposalId, null, "proposal.accepted", audit);
  const owner = await env.DB.prepare("SELECT email FROM users WHERE id = ?").bind(proposal.owner_user_id).first<{ email: string }>();
  const investment = objOf((JSON.parse(proposal.sections_json || "{}") as Record<string, unknown>).investment);
  await enqueue(env, proposalId, "proposal.accepted", {
    schema: 2,
    proposal_id: proposalId,
    company_name: proposal.company_name,
    is_test: isTestProposal(proposal.company_name, fields),
    public_url: `${env.APP_BASE_URL}/p/${proposal.slug}`,
    signed_url: signedUrl,
    signed_pdf_url: `${signedUrl}.pdf`,
    owner_email: owner?.email || null,
    account_lead: s(fields.account_lead, ""),
    account_lead_email: s(fields.account_lead_email, ""),
    hubspot_deal_id: s(fields.hubspot_deal_id, "") || null,
    total: s(investment.total, "") || acceptedTotal(investment) || null,
    // Everyone in the proposal Team section, with their @example.com address. The signed proposal email
    // goes from alex@example.com to the signer and copies all of them.
    team: acceptanceTeam(JSON.parse(proposal.sections_json || "{}") as Record<string, unknown>),
    ...await celebrationDetails(env, proposal, fields, investment),
    ...audit
  });
  if (ctx) ctx.waitUntil(drainPending(env).catch(() => undefined));
  return json({ accepted: true, accepted_at: now, signed_url: signedUrl });
}

// Celebration details ("signed proposals should also go to sales-proposals for celebration with
// some details"). n8n posts these to #sales-proposals on real acceptances and to Alex's DM on test ones.
function acceptedTotal(investment: Record<string, unknown>): string {
  const totals = Array.isArray(investment.totals) ? investment.totals.map(objOf) : [];
  const hit = totals.find((t) => /total/i.test(s(t.label))) || totals[totals.length - 1];
  return hit ? s(hit.value) : "";
}

async function celebrationDetails(env: Env, proposal: ProposalRow, fields: Record<string, unknown>, investment: Record<string, unknown>): Promise<Record<string, unknown>> {
  const sections = JSON.parse(proposal.sections_json || "{}") as Record<string, unknown>;
  const lineItems = (Array.isArray(investment.line_items) ? investment.line_items : []).map(objOf);
  const seatItems = lineItems.filter((li) => /seat|admin|builder|end ?user|member|guest|license|user/i.test(s(li.item)) && !/platform|trial|fee|service|onboarding|training|consult/i.test(s(li.item)));
  const seatParts: string[] = [];
  let seatTotal = 0;
  for (const li of seatItems) {
    const n = Number(s(li.qty).replace(/[^0-9.]/g, ""));
    if (!Number.isFinite(n) || n <= 0) continue;
    seatTotal += n;
    seatParts.push(`${n} ${s(li.item).replace(/\s*seats?$/i, "")}`);
  }
  const termText = [s(investment.plan_name), s(investment.intro), ...(Array.isArray(investment.notes) ? investment.notes.map((x) => s(x)) : [])].join(" ");
  const termMatch = termText.match(/(\d+)[- ]month term/i) || termText.match(/(\d+)[- ]year term/i);
  const term = termMatch ? termMatch[0].replace(/ term$/i, "").replace(/ /, "-") : "";
  const team = withOnboardingSpecialist(arr(sections.team));
  const specialist = team.find((m) => CS_TEAM.map(normalizeName).includes(normalizeName(s(m.name))) || /onboarding|customer success/i.test([m.role, m.department, m.title].map((x) => s(x)).join(" ")));
  const logo = s(fields.customer_logo);
  let shareImage = "";
  try { shareImage = ogImageUrl(env, proposal.id, await ogKey(env, ogSource(proposal))); } catch { shareImage = ""; }
  return {
    plan_name: s(investment.plan_name) || null,
    seats_total: seatTotal || null,
    seats_breakdown: seatParts.join(", ") || null,
    term: term || null,
    onboarding_specialist: specialist ? s(specialist.name) : null,
    onboarding_specialist_email: specialist ? (teamMemberEmail(specialist) || null) : null,
    customer_logo_url: /^https:\/\//i.test(logo) && isPublicLinkUrl(logo) ? logo : null,
    share_image_url: shareImage || null,
    app_url: `${env.APP_BASE_URL}/app/proposals/${proposal.id}`
  };
}

// Quote expiry: valid_through is a date string such as "December 10, 2026". The offer stays open through the end of
// that day in US time zones (36h after UTC midnight). An unreadable date never blocks acceptance.
function proposalExpired(validThrough: string, now = Date.now()): boolean {
  if (!validThrough) return false;
  const t = Date.parse(validThrough.includes("T") ? validThrough : `${validThrough} 00:00:00 UTC`);
  if (Number.isNaN(t)) return false;
  return now > t + 36 * 3600 * 1000;
}

const ACCEPT_CONSENT_TEXT = "I agree to the terms in this proposal, I am authorized to accept it for my organization, and I agree that my typed name is my electronic signature.";

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// Signed copy: the accepted proposal plus a signature certificate and audit trail. Print or save as PDF from the browser.
async function getSignedCopy(slug: string, env: Env, pdf = false, request?: Request, ctx?: ExecutionContext): Promise<Response> {
  const row = await env.DB.prepare("SELECT * FROM proposals WHERE slug = ? AND status = 'accepted'").bind(slug).first<ProposalRow>();
  if (!row) return html(notFoundPage(), {}, 404);
  // View tracking (2026-12-04). The server-side PDF render (?pdf=1) is our own fetch, so it never counts.
  const vid = newViewId();
  if (request && ctx && !pdf) ctx.waitUntil(recordView(request, env, row.id, "signed", vid));
  const ev = await env.DB.prepare("SELECT data_json FROM proposal_events WHERE proposal_id = ? AND event_type = 'proposal.accepted' ORDER BY created_at DESC LIMIT 1").bind(row.id).first<{ data_json: string }>();
  const a = JSON.parse(ev?.data_json || "{}") as Record<string, unknown>;
  const page = renderFullPage({
    company_name: row.company_name, proposal_id: row.id, slug: row.slug, status: row.status,
    data: JSON.parse(row.data_json || "{}"), fields: JSON.parse(row.fields_json || "{}"), sections: JSON.parse(row.sections_json || "{}"),
    mode: "signed", acceptance: a, pdf
  });
  return html(pdf ? `<!doctype html>${page}` : withViewBeacon(`<!doctype html>${page}`, vid), { "x-robots-tag": "noindex, nofollow" });
}

// Server-side PDF of the signed copy: Cloudflare Browser Rendering prints the live /signed page
// with its own print stylesheet, so the PDF matches "Save as PDF" exactly. Internal only: the n8n acceptance workflow
// fetches it with the shared webhook token (or a service key) and emails it to Acme staff.
async function getSignedPdf(request: Request, slug: string, env: Env): Promise<Response> {
  const token = request.headers.get("x-proposal-token") || "";
  const tokenOk = !!env.N8N_SHARED_SECRET && token.length > 0 && (await timingSafeEqualText(token, env.N8N_SHARED_SECRET));
  if (!tokenOk) {
    const actor = await requireActor(request, env);
    requireRole(actor, ["admin", "service", "manager", "rep"]);
  }
  if (!env.BROWSER) return json({ error: "browser_rendering_not_configured" }, 503);
  const row = await env.DB.prepare("SELECT company_name FROM proposals WHERE slug = ? AND status = 'accepted'").bind(slug).first<{ company_name: string }>();
  if (!row) return json({ error: "not_found" }, 404);
  const browser = await puppeteer.launch(env.BROWSER);
  try {
    const page = await browser.newPage();
    // Letter content width (8.5in minus the 13mm print margins) so the no-broken-words fit measures
    // the same line length the PDF prints.
    await page.setViewport({ width: 718, height: 1800 });
    await page.goto(`${env.APP_BASE_URL}/p/${encodeURIComponent(slug)}/signed?pdf=1`, { waitUntil: "networkidle0", timeout: 45000 });
    await page.emulateMediaType("print");
    // The signature must print in the same script face as the web form: wait for every web font before printing.
    await page.evaluate(`document.fonts.load("400 40px 'Proposal Signature'").then(() => document.fonts.ready).then(() => true)`);
    await page.evaluate(`(window.ndFit && window.ndFit(), true)`);
    const pdf = await page.pdf({ format: "letter", printBackground: true, preferCSSPageSize: true, displayHeaderFooter: false });
    const filename = `Signed - Acme proposal for ${row.company_name}.pdf`.replace(/[^A-Za-z0-9 ._-]/g, "");
    return new Response(pdf as unknown as BodyInit, {
      headers: {
        "content-type": "application/pdf",
        "content-disposition": `attachment; filename="${filename}"`,
        "cache-control": "no-store",
        "x-robots-tag": "noindex, nofollow"
      }
    });
  } finally {
    await browser.close();
  }
}

async function timingSafeEqualText(a: string, b: string): Promise<boolean> {
  const [ha, hb] = await Promise.all([sha256Hex(a), sha256Hex(b)]);
  let diff = 0;
  for (let i = 0; i < ha.length; i++) diff |= ha.charCodeAt(i) ^ hb.charCodeAt(i);
  return diff === 0 && ha.length === hb.length;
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
      "x-robots-tag": "noindex, nofollow",
      // Assets include customer SVG wordmarks. Opened directly, an SVG must never run script.
      "content-security-policy": "default-src 'none'; img-src data:; style-src 'unsafe-inline'; sandbox",
      "x-content-type-options": "nosniff"
    }
  });
}

async function getFont(env: Env, name: string): Promise<Response> {
  // The signature font ships with the Worker so the PDF renderer can never miss it.
  const row = name === "signature.woff2"
    ? { bytes_b64: SIGNATURE_FONT_WOFF2_B64 }
    : await env.DB.prepare("SELECT bytes_b64 FROM fonts WHERE name = ?").bind(name).first<{ bytes_b64: string }>();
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

// HubSpot "Proposal generated" note ("When a proposal is generated, a link to that proposal should be
// added to HubSpot as a note ... added to the company and the person"). Everything runs through the agent, so the agent writes the note
// itself with its own HubSpot connection: it calls the proposal_hubspot_note MCP tool for the exact note text, creates
// the note in HubSpot, then calls the tool again to record the note id. No HubSpot key lives in this Worker, and no
// internal job takes part. The two service endpoints below are kept read-compatible for audits only.
const HUBSPOT_NOTE_DONE = ["hubspot.note_logged", "hubspot.note_skipped"];
async function pendingHubspotNotes(request: Request, env: Env): Promise<Response> {
  const actor = await requireActor(request, env);
  requireRole(actor, ["admin", "service"]);
  const url = new URL(request.url);
  const since = url.searchParams.get("since") || new Date(Date.now() - 7 * 86400000).toISOString();
  const only = url.searchParams.get("proposal_id");
  const { results } = await env.DB.prepare(
    `SELECT p.id, p.company_name, p.slug, p.status, p.data_json, p.fields_json, p.sections_json, p.created_at, p.published_at, p.accepted_at,
            owner.email AS owner_email,
            (SELECT u.email FROM proposal_events e JOIN users u ON u.id = e.actor_user_id
               WHERE e.proposal_id = p.id AND e.event_type = 'proposal.created' ORDER BY e.created_at ASC LIMIT 1) AS creator_email
     FROM proposals p LEFT JOIN users owner ON owner.id = p.owner_user_id
     WHERE p.status != 'archived' AND (? IS NOT NULL AND p.id = ? OR ? IS NULL AND p.created_at >= ?)
       AND NOT EXISTS (SELECT 1 FROM proposal_events d WHERE d.proposal_id = p.id AND d.event_type IN (?, ?))
       AND (SELECT COUNT(*) FROM proposal_events x WHERE x.proposal_id = p.id AND x.event_type = 'hubspot.note_failed') < 3
     ORDER BY p.created_at ASC LIMIT 25`
  ).bind(only, only, only, since, HUBSPOT_NOTE_DONE[0], HUBSPOT_NOTE_DONE[1]).all<Record<string, unknown>>();
  const proposals = (results || []).map((r) => {
    const fields = JSON.parse(String(r.fields_json || "{}")) as Record<string, unknown>;
    const sections = JSON.parse(String(r.sections_json || "{}")) as Record<string, unknown>;
    const data = JSON.parse(String(r.data_json || "{}")) as Record<string, unknown>;
    return {
      id: r.id, company_name: r.company_name, status: r.status, created_at: r.created_at,
      published_at: r.published_at, accepted_at: r.accepted_at,
      owner_email: r.owner_email || data.owner_email || null, creator_email: r.creator_email || null,
      is_test: isTestProposal(String(r.company_name || ""), fields),
      draft_url: `${env.APP_BASE_URL}/app/proposals/${r.id}`, public_url: `${env.APP_BASE_URL}/p/${r.slug}`,
      fields, investment: objectOrEmpty(sections.investment), team: Array.isArray(sections.team) ? sections.team : []
    };
  });
  return json({ since, proposals });
}

async function recordHubspotNote(request: Request, env: Env, proposalId: string): Promise<Response> {
  const actor = await requireActor(request, env);
  requireRole(actor, ["admin", "service"]);
  await requireProposal(env, proposalId);
  const body = await readJson(request);
  const outcome = String(body.outcome || "");
  if (!["logged", "skipped", "failed"].includes(outcome)) throw httpError("outcome must be logged, skipped or failed", 400);
  await addEvent(env, proposalId, actor.isBootstrap ? null : actor.id, `hubspot.note_${outcome}`, {
    note_id: body.note_id ?? null, company_ids: body.company_ids ?? [], contact_ids: body.contact_ids ?? [],
    deal_ids: body.deal_ids ?? [], reason: body.reason ?? null
  });
  return json({ ok: true, proposal_id: proposalId, event_type: `hubspot.note_${outcome}` }, 201);
}


// Builds the note the agent posts to HubSpot. Only data that cannot change after generation ("don't put
// the price etc because the rep may change/tweak that after the initial generation. Just data that can't change.").
const HUBSPOT_PORTAL = "YOUR_HUBSPOT_PORTAL_ID";
function noteEsc(v: unknown): string {
  return String(v ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}
function noteLink(url: string, label: string): string { return `<a href="${noteEsc(url)}">${noteEsc(label)}</a>`; }
function noteTimeEt(iso: string): string {
  const d = new Date(iso);
  const date = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", month: "long", day: "numeric", year: "numeric" }).format(d);
  const time = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", hour: "numeric", minute: "2-digit", hour12: true }).format(d);
  return `${date} at ${time} ET`;
}
async function hubspotNoteTool(env: Env, actor: Actor, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const row = await requireProposal(env, requiredString(args.proposal_id, "proposal_id"));
  await authorizeProposal(actor, row);
  const fields = JSON.parse(row.fields_json || "{}") as Record<string, unknown>;
  const isTest = isTestProposal(row.company_name, fields);
  const { results } = await env.DB.prepare(
    "SELECT event_type, data_json, created_at FROM proposal_events WHERE proposal_id = ? AND event_type LIKE 'hubspot.note_%' ORDER BY created_at DESC"
  ).bind(row.id).all<Record<string, unknown>>();
  const history = (results || []).map((r) => ({ event_type: r.event_type, at: r.created_at, detail: safeJson(String(r.data_json || "{}")) }));
  const action = String(args.action || "get");
  if (action === "record") {
    const outcome = String(args.outcome || "");
    if (!["logged", "skipped", "failed"].includes(outcome)) throw httpError("outcome must be logged, skipped or failed", 400);
    if (outcome === "logged" && !String(args.note_id || "").trim()) throw httpError("note_id is required when outcome is logged", 400);
    await addEvent(env, row.id, actor.isBootstrap ? null : actor.id, `hubspot.note_${outcome}`, {
      note_id: args.note_id ?? null, company_ids: args.company_ids ?? [], contact_ids: args.contact_ids ?? [],
      deal_ids: args.deal_ids ?? [], reason: args.reason ?? null, written_by: "agent", actor_email: actor.email
    });
    return { ok: true, proposal_id: row.id, recorded: `hubspot.note_${outcome}` };
  }
  if (action !== "get") throw httpError("action must be get or record", 400);
  const s = (v: unknown) => String(v ?? "").trim();
  const dealId = s(args.deal_id) || s(fields.hubspot_deal_id);
  const who = s(fields.generated_by) || s(fields.account_lead) || actor.email;
  const whoEmail = s(fields.generated_by_email) || s(fields.account_lead_email) || actor.email;
  const channel = s(fields.slack_channel); const channelId = s(fields.slack_channel_id); const convo = s(fields.agent_conversation_url);
  const draftUrl = `${env.APP_BASE_URL}/app/proposals/${row.id}`; const publicUrl = `${env.APP_BASE_URL}/p/${row.slug}`;
  const rows: Array<[string, string]> = [
    ["Customer", noteEsc(row.company_name)],
    ["Generated by", `${noteEsc(who)}${whoEmail && whoEmail !== who ? ` (${noteEsc(whoEmail)})` : ""} via the agent`],
    ["Time", noteEsc(noteTimeEt(row.created_at))],
    ["Slack channel", channel && channelId ? noteLink(`https://your-workspace.slack.com/archives/${channelId}`, channel) : noteEsc(channel || channelId || "Not recorded")],
    ["Conversation with the agent", convo ? noteLink(convo, "Open the Slack thread") : "Not recorded"],
    ["Customer link (send this one)", noteLink(publicUrl, publicUrl)],
    ["Internal draft (never send to customers)", noteLink(draftUrl, "Open internal draft")]
  ];
  if (dealId) rows.push(["Deal", noteLink(`https://app.hubspot.com/contacts/${HUBSPOT_PORTAL}/record/0-3/${dealId}`, "Open the HubSpot deal")]);
  rows.push(["Proposal ID", noteEsc(row.id)]);
  const body = `<p><strong>Proposal generated</strong></p><ul>${rows.map(([k, v]) => `<li><strong>${k}:</strong> ${v}</li>`).join("")}</ul>`;
  const logged = history.find((h) => h.event_type === "hubspot.note_logged");
  return {
    proposal_id: row.id, company_name: row.company_name, is_test: isTest,
    already_logged: !!logged, logged_note: logged || null,
    write_note: !isTest && !logged,
    hubspot: {
      object_type: "notes",
      properties: { hs_timestamp: new Date(row.created_at).toISOString(), hs_note_body: body },
      association_type_ids: { company: 190, contact: 202, deal: 214 },
      known_ids: { deal_id: dealId || null, company_id: s(fields.hubspot_company_id) || null, contact_id: s(fields.hubspot_contact_id) || null,
                   contact_email: s(fields.contact_email) || null, prepared_for: s(fields.prepared_for) || null }
    },
    next: isTest ? "Test proposal: do not write to HubSpot. Call this tool with action record, outcome skipped, reason test proposal."
      : logged ? "A note is already logged. Do not write another one."
      : "Create one HubSpot note with your HubSpot connection (createCrmObject, objectType notes) using exactly these properties, associated to the company, the main contact and the deal. Then call this tool with action record, outcome logged and the new note_id plus the ids you associated.",
    history
  };
}
function safeJson(t: string): unknown { try { return JSON.parse(t); } catch { return t; } }

async function getEvents(request: Request, env: Env, proposalId: string): Promise<Response> {
  const actor = await requireActor(request, env);
  const proposal = await requireProposal(env, proposalId);
  await authorizeProposal(actor, proposal);
  const { results } = await env.DB.prepare("SELECT * FROM proposal_events WHERE proposal_id = ? ORDER BY created_at ASC").bind(proposalId).all();
  return json({ events: results });
}

async function getPublicProposal(slug: string, env: Env, request?: Request, ctx?: ExecutionContext): Promise<Response> {
  const row = await env.DB.prepare("SELECT * FROM proposals WHERE slug = ? AND status IN ('published', 'accepted')").bind(slug).first<ProposalRow>();
  if (!row) return html(notFoundPage(), {}, 404);
  const vid = newViewId();
  if (request && ctx) ctx.waitUntil(recordView(request, env, row.id, "public", vid));
  const view: ProposalView = {
    company_name: row.company_name,
    proposal_id: row.id,
    slug: row.slug,
    status: row.status,
    data: JSON.parse(row.data_json || "{}"),
    fields: JSON.parse(row.fields_json || "{}"),
    sections: JSON.parse(row.sections_json || "{}"),
    og: await shareInfo(env, row, `${env.APP_BASE_URL}/p/${row.slug}`)
  };
  const page = withViewBeacon(`<!doctype html>${renderFullPage(view)}`, vid);
  return html(page, { "x-robots-tag": "noindex, nofollow" });
}

// Time on page for the dashboard view list: counts only seconds while the tab is visible, tracks the deepest
// scroll and section heading, and reports with sendBeacon every 15 seconds and when the page is hidden.
// Heatmap: the same beacon also sends
// where the mouse rested (document pixels, sampled 4 times a second while the tab is visible, 8 px grid, repeats
// merged into a weight), clicks and taps, and seconds each 2% band of the page spent on screen. Screen width and
// height plus page height ride along so the dashboard can redraw it at the visitor's own layout. No keystrokes,
// no text, no element names.
// View time and scroll length: it also sends wall-clock open time (o), idle seconds while visible
// with no input for 30+ seconds (i), total distance scrolled up and down (sd), times they scrolled back up 300+ px to
// reread (su), page length (ph) and screen height (vh).
function withViewBeacon(page: string, vid: string): string {
  const js = `(()=>{const v=${JSON.stringify(vid)};let s=0,p=0,h=null,t=Date.now(),on=!document.hidden;const tick=()=>{if(on){s+=(Date.now()-t)/1000}t=Date.now()};const scan=()=>{const d=document.documentElement;const m=Math.max(1,d.scrollHeight-innerHeight);const q=Math.round(100*Math.min(1,scrollY/m));if(q>=p){p=q;let best=null;document.querySelectorAll("h2").forEach((e)=>{if(e.getBoundingClientRect().top<innerHeight*0.6)best=e});if(best)h=(best.textContent||"").trim().slice(0,80)}};`
    + `const B=50,dw=new Array(B).fill(0),mv=[],ck=[];let mx=-1,my=-1;const g=(n)=>Math.round(n/8)*8;const H=()=>Math.max(1,document.documentElement.scrollHeight);`
    + `const add=(a,x,y,cap)=>{const l=a[a.length-1];if(l&&l[0]===x&&l[1]===y){l[2]++;return}a.push([x,y,1]);if(a.length>cap){const b=[];for(let i=0;i<a.length;i+=2){const z=a[i].slice();if(a[i+1]){z[2]+=a[i+1][2]}b.push(z)}a.length=0;a.push(...b)}};`
    + `addEventListener("pointermove",(e)=>{if(e.pointerType==="mouse"){mx=e.clientX;my=e.clientY}},{passive:true});document.addEventListener("mouseleave",()=>{mx=-1});addEventListener("blur",()=>{mx=-1});`
    + `addEventListener("pointerdown",(e)=>{if(ck.length<400)ck.push([g(e.clientX),g(e.clientY+scrollY),e.pointerType==="touch"?1:0])},{passive:true});`
    + `setInterval(()=>{if(!on||mx<0)return;add(mv,g(mx),g(my+scrollY),2000)},250);`
    + `setInterval(()=>{if(!on)return;const hh=H(),a=Math.floor(scrollY/hh*B),b=Math.min(B-1,Math.floor((scrollY+innerHeight-1)/hh*B));for(let i=Math.max(0,a);i<=b;i++)dw[i]++},1000);`
    + `const t0=Date.now();let sd=0,su=0,ly=scrollY,top=scrollY,dir=0,la=Date.now(),idl=0;const act=()=>{la=Date.now()};["pointermove","pointerdown","keydown","touchstart","wheel"].forEach((k)=>addEventListener(k,act,{passive:true}));const sc=()=>{const y=scrollY,dy=y-ly;act();if(dy){sd+=Math.abs(dy);if(dy<0){if(dir>=0){top=ly;dir=-1}if(top-y>=300&&dir===-1){su++;dir=-2}}else{dir=1}}ly=y};addEventListener("scroll",sc,{passive:true});setInterval(()=>{if(on&&Date.now()-la>=30000)idl++},1000);const send=()=>{tick();try{navigator.sendBeacon("/v/ping",new Blob([JSON.stringify({v,s:Math.round(s),p,h,o:Math.round((Date.now()-t0)/1000),i:idl,sd:Math.round(sd),su,ph:H(),vh:innerHeight,hm:{w:innerWidth,vh:innerHeight,H:H(),m:mv,c:ck,d:dw}})],{type:"application/json"}))}catch(e){}};addEventListener("scroll",scan,{passive:true});document.addEventListener("visibilitychange",()=>{tick();on=!document.hidden;if(!on)send()});addEventListener("pagehide",send);setInterval(()=>{if(on)send()},15000);scan()})()`;
  const i = page.lastIndexOf("</body>");
  return i < 0 ? page : `${page.slice(0, i)}<script>${js}</script>${page.slice(i)}`;
}

// Draft preview behind the draft_url every proposal response returns. Access is by the unguessable proposal ID.
// Never indexed. On a draft the accept form shows as a disabled preview (acceptProposal also refuses unpublished proposals).
async function getDraftPreview(proposalId: string, env: Env): Promise<Response> {
  const row = await env.DB.prepare("SELECT * FROM proposals WHERE id = ? AND status != 'archived'").bind(proposalId).first<ProposalRow>();
  if (!row) return html(notFoundPage(), {}, 404);
  const page = renderFullPage({
    company_name: row.company_name,
    proposal_id: row.id,
    slug: row.slug,
    status: row.status,
    data: JSON.parse(row.data_json || "{}"),
    fields: JSON.parse(row.fields_json || "{}"),
    sections: JSON.parse(row.sections_json || "{}"),
    mode: row.status === "draft" ? "draft" : "public",
    og: await shareInfo(env, row, `${env.APP_BASE_URL}/app/proposals/${row.id}`)
  });
  const banner = row.status === "draft"
    ? `<div style="background:#111;color:#fff;padding:10px 16px;text-align:center;font:600 14px sans-serif">Draft preview. Not published. The customer cannot see this until it is published.</div>`
    : "";
  return html(`<!doctype html>${page.replace(/<body([^>]*)>/, `<body$1>${banner}`)}`, { "x-robots-tag": "noindex, nofollow" });
}

const CARD_LIST = { type: "array", items: { type: "object", properties: { title: { type: "string" }, desc: { type: "string" } }, required: ["title", "desc"] } };
const FIELDS_SCHEMA = {
  type: "object",
  description: "Cover page details.",
  properties: {
    proposal_date: { type: "string", description: "Shown on the cover, e.g. November 5, 2026" },
    valid_through: { type: "string", description: "Offer expiry, a plain date such as December 10, 2026. Always set it: 30 days after proposal_date unless the rep gives another date. Shown on the cover and the accept form. After this date the accept form closes and acceptance is refused." },
    prepared_for: { type: "string", description: "Cover 'Prepared for' line: the main contact's full name and company, e.g. Jane Smith, Northwind Traders. Defaults to the letter greeting plus company." },
    hero_alt: { type: "string", description: "Short alt text for the cover image." },
    workspace_alt: { type: "string", description: "Short alt text for the middle image." },
    account_lead: { type: "string" },
    account_lead_email: { type: "string" },
    hubspot_deal_id: { type: "string", description: "HubSpot deal ID. Always set it when a deal exists. Within minutes of proposal_create a 'Proposal generated' note is logged on the deal, its company and the main contact. On acceptance the rep is notified." },
    hubspot_company_id: { type: "string", description: "HubSpot company record ID of the customer. Set it whenever you know it. The 'Proposal generated' note is logged on this company." },
    hubspot_contact_id: { type: "string", description: "HubSpot contact record ID of the main contact (the person in prepared_for). The 'Proposal generated' note is logged on this person." },
    contact_email: { type: "string", description: "Email of the main contact (the person in prepared_for). Used to find them in HubSpot when hubspot_contact_id is not set." },
    generated_by: { type: "string", description: "Full name of the person who asked the agent for this proposal (the Slack user in the conversation), e.g. Casey Nguyen. Shown in the HubSpot note." },
    generated_by_email: { type: "string", description: "That person's @example.com email." },
    slack_channel: { type: "string", description: "Slack channel where the person asked for the proposal, with #, e.g. #sales-proposals. Use 'DM with the agent' for a direct message." },
    slack_channel_id: { type: "string", description: "Slack channel ID of that conversation, e.g. C0123456789." },
    agent_conversation_url: { type: "string", description: "Slack permalink to the conversation with the agent where this proposal was requested (the thread's first message). Shown in the HubSpot note so the team can read how the proposal was built." },
    is_test: { type: "boolean", description: "True for an internal test proposal. Test acceptances notify only the internal test inbox and never touch a real deal." },
    customer_website: { type: "string", description: "The customer's own website domain, e.g. northwind.example. The generator reads its header to find the official logo when customer_logo is empty. Defaults to the contact_email domain." },
    customer_logo_none_reason: { type: "string", description: "Only when the customer truly has no logo anywhere: say why. Otherwise a proposal with no customer_logo cannot publish." },
    customer_logo: { type: "string", description: "The customer's logo in the sticky top nav, beside the Acme logo. Always set customer_website too. The generator itself downloads the logo and stores it on the proposal (it uses a real browser when the site shows a captcha or blocks bots), so the page, PDF and share image never depend on the customer's site. Either set this to the direct https link of the official wordmark file on their site (for example https://www.northwind.example/assets/logo.svg), or leave it empty and the generator finds the header logo on customer_website itself. Use their full horizontal wordmark (the company name written out), never a square icon, app icon or favicon; official file only, SVG or transparent PNG, no screenshots, no AI-made or redrawn logos. Read fields.customer_logo_source in the response: it says where the logo came from or every page tried. Never tell the rep a site blocked you without letting the generator try. If it still finds nothing, the response lists a content warning and publish fails: ask the rep for the logo file and upload it, or, only if the company truly has no logo, set customer_logo_none_reason. Check it renders on the draft at desktop and phone." },
    hero_image: { type: "string", description: "Cover image beside the title above the fold. Make it with the Acme Image Generator tool generate_image (style_ref photo-vector-website-illustration, size 1536x1024, crop false) and pass the image_url it returns. It is a FLOATING image on white: every person and object fully inside the canvas with white margin on all sides, nothing cut off at any edge. Keep it simple: one person or two people, one simple scene, plus one or two objects tied to this customer's company, process, workflow, department or product (for a biotech: a vial, a small plant model, a site map, an approved dossier). Banned: people at laptops or screens, charts or graphs, generic offices, handshakes, readable text, logos. Make 3 options, check each for clipping, anatomy and brand style, and use the best. Show the core use case (for example two people reviewing candidate sites). Orientation QA: run proposal_check_image on each option and use only a PASS. Every map, document, binder, sign, board or screen faces the person using it, never its blank back toward them with the content toward the camera. On FAIL regenerate, up to 3 tries. This field is refused if the check fails." },
    workspace_image: { type: "string", description: "Second image, beside How Acme fits. Make it with the Acme Image Generator tool generate_image (style_ref photo-vector-website-illustration, size 1536x1024, crop false) and pass the image_url it returns. It is a FLOATING image on white: every person and object fully inside the canvas with white margin on all sides, nothing cut off at any edge. Keep it simple: one person or two people, one simple scene, plus one or two objects tied to this customer's company, process, workflow, department or product (for a biotech: a vial, a small plant model, a site map, an approved dossier). Banned: people at laptops or screens, charts or graphs, generic offices, handshakes, readable text, logos. Make 3 options, check each for clipping, anatomy and brand style, and use the best. Show a different moment from the cover (for example the approval or handoff step). Orientation QA: run proposal_check_image on each option and use only a PASS. Every map, document, binder, sign, board or screen faces the person using it, never its blank back toward them with the content toward the camera. On FAIL regenerate, up to 3 tries. This field is refused if the check fails." }
  }
};
const SECTIONS_SCHEMA = {
  type: "object",
  description: "Proposal content. A section with no content is left off the page. Pricing appears only through investment.line_items (or the older investment.items).",
  properties: {
    letter: { type: "object", description: "The opening memo from Alex Morgan, Cofounder and CEO. Alex was not on the calls, so this is a founder's welcome to a new partnership, not a deal recap. Keep it high level, warm and inspiring: partnership, a long-term relationship, growth and the value Acme brings over time. The page adds the Dear line, his name, title and signature, so never write a sender, sign-off or closing slogan. Write exactly 3 short paragraphs, 90 to 150 words in total, plain and sincere, like a founder writing to people he respects. Paragraph 1: say Alex looks forward to partnering with them, tied to one specific, personal touch from the deal research (what their team is trying to change, their mission, or something they shared), told at a high level. Paragraph 2: what a long-term partnership with Acme looks like, drawn only from these public, verified facts: thousands of customers use Acme; customer data is protected by an independently audited platform; we help teams standardize and improve their processes and change how they work; customers get the technology plus our people, with dedicated customer success, workflow design consulting, implementation and training, and a globally distributed team. Pick 2 or 3 of these that fit the customer and connect them to the personal touch. Paragraph 3: a warm, forward-looking close about growing together and the long-term relationship. Never name the rep, the next step, a walkthrough, a trial, a call or a meeting. Never quote the customer or restate their workflow step by step; that belongs in Current challenges. Never include prices, seat counts, terms, durations or dates. Never include internal or non-public information about Acme or the customer (deal stage, CRM notes, past accounts, revenue, headcount). Never claim round-the-clock or 24-hour support unless the deal includes Enterprise support, never call the team an AI consulting team, and make no integration, validation or compliance promise beyond the facts above. No hype words (revolutionize, seamless, cutting-edge, game-changer, unlock, empower, leverage, world-class, best-in-class, journey, synergy). No em dashes. US English. Say Acme, never our product or our tool.", properties: { greeting: { type: "string", description: "Who the Dear line addresses: the first names of the customer people we work with, e.g. Jane or Jane and Priya. Use Company team only when no person is known." }, paragraphs: { type: "array", items: { type: "string" } }, signoff_name: { type: "string" }, signoff_title: { type: "string" } } },
    executive_summary: { type: "object", properties: { paragraphs: { type: "array", items: { type: "string" } }, bullets: { type: "array", description: "Each bullet must fit on ONE line in the At a glance card: 34 characters or fewer (about 4 to 6 words), no trailing period. Example: One CAPA workflow for all 5 sites. Lead with the outcome, cut filler words, keep it specific to the customer. Longer bullets are returned in content_warnings and block proposal_publish until shortened.", items: { type: "string", maxLength: 34 } } } },
    needs: { type: "object", description: "Current challenges. Exactly 3 items. Each desc is 2 to 3 sentences built from what the customer told us on calls, in emails and in the processes they shared.", properties: { heading: { type: "string" }, subhead: { type: "string" }, items: CARD_LIST } },
    solution: { type: "object", description: "How Acme fits, as numbered questions in the customer's voice. No intro block. items[0] is always the current state of their workflow, titled from the customer's view (e.g. Where does our current workflow stand?), its desc says what the rep has already built or shown them. Each item desc answers its title in 2 to 3 sentences. subtitle is one short line under the heading; if empty the page uses: Questions you might have about how Acme fits into your organization. intro is deprecated: if sent, the page turns it into question 1.", properties: { heading: { type: "string" }, subtitle: { type: "string" }, intro: { type: "array", items: { type: "string" } }, items: CARD_LIST } },
    why: { ...CARD_LIST, description: "Why Acme. 6 items, shown as a dot list next to the heading. Each desc is 1 to 2 sentences. If fewer are sent, the page fills the rest with standard reasons." },
    why_intro: { type: "string", description: "One sentence under the Why Acme heading, specific to this customer, e.g. Six reasons Acme fits how the Operations team runs month-end close. 20 words or fewer. No prices. If empty, the page uses: Six reasons Acme fits how <company> works." },
    business_case: { type: "object", description: "Before and after table. Build every row from the customer's own calls, emails, notes and the processes they sent us. No invented savings figures; show assumptions in the footnote.", properties: { heading: { type: "string" }, subhead: { type: "string" }, columns: { type: "array", items: { type: "string" } }, rows: { type: "array", items: { type: "object", properties: { cells: { type: "array", items: { type: "string" } }, highlight: { type: "boolean" } }, required: ["cells"] } }, footnote: { type: "string" } } },
    rollout: { ...CARD_LIST, description: "Transformation journey. Write steps relative to the start (Week 1, Weeks 3 to 4). If the customer asked for a proof of concept, a longer trial or more time, lengthen the timeline to fit." },
    rollout_kicker: { type: "string", description: "Small label above the rollout heading. Default: Your rollout." },
    investment: { type: "object", description: "The pricing table, laid out like the Word proposals: line_items (Line item, Qty, optional List / unit / yr, Price / unit / yr, Annual subtotal), then totals, then notes. Use line_items for new proposals; items is the older simple list. Exact wording only: intro, notes and totals state the exact seat count by role, plan, term and start condition, matching line_items (e.g. Pricing for 10 seats: 1 Admin, 1 Builder and 8 End Users, on a 12-month term starting the day after the 14-day trial). Never write about, around, roughly, approximately, ~, initial team, some, a few, several, TBD, to be confirmed, estimated or later in investment, terms, rollout or executive_summary; up to is allowed only in terms for a legal cap. If an exact value is unknown, leave it out and tell the rep. Vague terms are returned in content_warnings and block proposal_publish.", properties: { plan_name: { type: "string" }, intro: { type: "string" }, price_column: { type: "string", description: "Header for the customer price column, e.g. Northwind / unit / yr" }, line_items: { type: "array", items: { type: "object", properties: { item: { type: "string" }, detail: { type: "string" }, qty: { type: "string" }, list_price: { type: "string" }, unit_price: { type: "string" }, subtotal: { type: "string" } }, required: ["item", "subtotal"] } }, totals: { type: "array", items: { type: "object", properties: { label: { type: "string" }, value: { type: "string" } }, required: ["label", "value"] } }, notes: { type: "array", items: { type: "string" } }, items: { type: "array", items: { type: "object", properties: { label: { type: "string" }, value: { type: "string" } }, required: ["label", "value"] } }, includes: { type: "string" }, not_included: { type: "string" } } },
    security: { type: "object", description: "Security and Compliance, its own section. The page always adds links to the Security page, security reports, Terms of Service, Privacy Policy and Cookie Policy. Only claims from the Acme Security page; reports under NDA.", properties: { heading: { type: "string" }, paragraphs: { type: "array", items: { type: "string" } }, bullets: { type: "array", items: { type: "string" } } } },
    team: { type: "array", description: "Always list these three, in this order: (1) the rep who owns the deal, (2) the customer's Onboarding Specialist from Customer Success, (3) the executive sponsor. Add others (for example Sales Operations for contracts and billing) after them. Onboarding Specialist: use the CSM named on the customer's HubSpot company (the csm field) when it is one of Avery Chen, Drew Kim, Jamie Ortiz or Robin Hayes; otherwise use Avery Chen. Each card is exactly three lines: department in caps, name, role title. Set department (Customer Success, Sales, Leadership) and title in sentence case (Onboarding specialist, Account executive, Cofounder and CEO). No description sentence: detail is not shown. If no Customer Success person is listed, the page adds Avery Chen as the Onboarding Specialist.", items: { type: "object", properties: { name: { type: "string" }, department: { type: "string", description: "Team, shown in caps on line 1: Customer Success, Sales or Leadership." }, title: { type: "string", description: "Role title in sentence case, line 3, e.g. Onboarding specialist." }, role: { type: "string", description: "Legacy. Use department and title." }, detail: { type: "string", description: "Legacy, not shown." }, email: { type: "string", description: "Optional @example.com work email. Leave empty for the listed staff: the generator fills it by full name. Everyone in Team is copied on the signed proposal email." }, photo: { type: "string", description: "Optional. Leave empty for Acme staff: the page adds the approved black-and-white headshot by matching the full name. Use the exact full name. Never generate a face." } }, required: ["name"] } },
    about: { type: "object", description: "About Acme is a social proof section, not company paragraphs. The page renders the proof itself from a verified library of public Acme sources: review ratings (G2, Capterra), thousands of customers and 5,000+ integrations, the rotating customer logo carousel from the example.com homepage (fixed, shown below the section on white), public case studies with outcome numbers and published quotes, and the SOC 2 Type II, ISO 27001, HIPAA and GDPR badges. The agent only picks: (1) intro, ONE short sentence (under 120 characters) tying the proof to this customer, no numbers or claims of its own; (2) case_studies, exactly 3 ids, each with a built-in logo, picked by calling proposal_match_social_proof with the customer's profile (industry, sub-industry, use cases, workflow types, departments, regulatory context, size, region) and taking the top matches, most relevant first; (3) case_fit, one line per picked id (under 140 characters) naming the specific customer pain from their calls or emails that this proof answers, no new numbers or claims. Every picked id needs a case_fit line and an official logo (built in, or about.case_logos), or the proposal cannot publish. logo_industry is legacy and ignored: every proposal shows the same homepage logo carousel. Never write customer counts, revenue, headcount or any figure that is not already on example.com. paragraphs is legacy and ignored.", properties: { heading: { type: "string" }, intro: { type: "string", maxLength: 160 }, case_fit: { type: "object", description: "Map of case study id to one line (under 140 characters) on the customer pain this proof answers.", additionalProperties: { type: "string", maxLength: 140 } }, case_studies: { type: "array", minItems: 3, maxItems: 3, items: { type: "string", enum: SOCIAL_PROOF_IDS } }, case_logos: { type: "object", description: "Only when proposal_match_social_proof returns has_logo false for a pick: map of case study id to an https link to that company's official wordmark file on its own website (or example.com). Never a favicon, square icon, AI image or redrawn logo. Every picked case study needs a logo, or the proposal cannot publish.", additionalProperties: { type: "string" } }, logo_industry: { type: "string", enum: ["healthcare_pharma", "financial_services", "technology", "manufacturing_industrial", "education_government", "real_estate", "services", "default"] }, paragraphs: { type: "array", items: { type: "string" } } } },
    terms: { type: "array", description: "Deal terms. The page adds links to the Terms of Service and Privacy Policy.", items: { type: "string" } }
  }
};
const MCP_TOOLS = [
  { name: "proposal_create", description: "Create a draft proposal. Send the full content in sections, including the price in sections.investment.line_items. Returns draft_url, a preview page to share internally. public_url only works after publishing. Also returns hubspot_note: when write_note is true, create that note in HubSpot with your HubSpot connection right away, then record it with proposal_status record_hubspot_note.", inputSchema: { type: "object", properties: { company_name: { type: "string", description: "Customer company name" }, owner_email: { type: "string", description: "Rep who owns the proposal" }, fields: FIELDS_SCHEMA, sections: SECTIONS_SCHEMA }, required: ["company_name"] } },
  { name: "proposal_list", description: "List proposals, newest first, with status, owner, company, dates and links. Everyone on the proposal dashboard can see every proposal here, like the dashboard. Set mine to true for only your own. Use proposal_get for the full content of one.", inputSchema: { type: "object", properties: { status: { type: "string", enum: ["draft", "published", "accepted", "archived"], description: "Only this status. published means sent to the customer and not yet signed; accepted means signed." }, query: { type: "string", description: "Match company name or owner email" }, mine: { type: "boolean", description: "Only proposals you own" }, include_tests: { type: "boolean", description: "Include test proposals (default false)" }, limit: { type: "integer", minimum: 1, maximum: 200, description: "Default 50" } } } },
  { name: "proposal_get", description: "Get a proposal by ID", inputSchema: { type: "object", properties: { proposal_id: { type: "string" } }, required: ["proposal_id"] } },
  { name: "proposal_update", description: "Change fields or sections. Each section sent replaces that whole section. version must equal the proposal's current version.", inputSchema: { type: "object", properties: { proposal_id: { type: "string" }, version: { type: "integer" }, fields: FIELDS_SCHEMA, sections: SECTIONS_SCHEMA }, required: ["proposal_id", "version"] } },
  { name: "proposal_publish", description: "Publish a proposal so the customer can open public_url and accept it. Customer-visible.", inputSchema: { type: "object", properties: { proposal_id: { type: "string" } }, required: ["proposal_id"] } },
  { name: "proposal_generate_cover", description: "RETIRED, do not use: both proposal images now come from the Acme Image Generator, see fields.hero_image. Kept only for old drafts. Generate the cover (hero) image for a proposal directly on OpenAI gpt-image-2 and store it on the proposal page. Image-to-image: pass 1 to 4 public https photos of the customer's real world (their headquarters or site, product, packaging, or their logo file) in reference_image_urls, and a prompt whose hero subject is the customer's own product, facility or the physical world of the use case. Never meeting rooms, people at laptops or screens, handshakes, generic offices or charts on screens. Returns asset_name; then call proposal_update with fields.hero_image set to it. Takes 30 to 120 seconds.", inputSchema: { type: "object", properties: { proposal_id: { type: "string" }, prompt: { type: "string", description: "Full photorealistic scene description. Follow the cover recipe in the the agent proposal skill." }, reference_image_urls: { type: "array", maxItems: 4, items: { type: "string" }, description: "Public https image URLs (jpg, png or webp, 8 MB max each) of the customer's real visual elements." } }, required: ["proposal_id", "prompt"] } },
  { name: "proposal_match_social_proof", description: "Rank the public Acme social proof library (every public case study on example.com, tagged by industry, sub-industry, size, region, department, workflow type, integrations and regulatory context) against a customer profile. Returns the top matches with a score and the reasons each was chosen, and says when no exact industry match exists and adjacent industries were used. Call it for every proposal before setting sections.about.case_studies. Read-only.", inputSchema: { type: "object", properties: { industry: { type: "string", description: "One of: " + SOCIAL_PROOF_INDUSTRIES.join(", ") + ". Pharma, biotech and life sciences are healthcare_pharma." }, sub_industry: { type: "string", description: "Free text, for example pharma, biotech, life sciences manufacturing" }, use_cases: { type: "array", items: { type: "string" }, description: "Free text use cases in the customer's words, for example CMO and supplier site selection business case" }, workflow_types: { type: "array", items: { type: "string" }, description: "Tags such as supplier_selection, supplier_onboarding, business_case_approval, approvals, procurement, compliance_audit, quality_iso, sop_documentation, client_onboarding, employee_onboarding, multi_team_pipeline, reporting" }, departments: { type: "array", items: { type: "string" } }, regulatory: { type: "array", items: { type: "string" }, description: "For example GxP, FDA, ISO 9001, SOC 2, HIPAA" }, integrations: { type: "array", items: { type: "string" } }, size: { type: "string", enum: ["smb", "mid", "enterprise"] }, region: { type: "string" }, limit: { type: "integer", minimum: 1, maximum: 10 } } } },
  { name: "proposal_check_image", description: "Orientation QA for a proposal image. Run it on every Acme Image Generator option before you set hero_image or workspace_image. FAIL means a map, document, binder, sign, board or screen faces the wrong way (its content faces the camera while the person using it stands behind it, or its text reads mirrored). On FAIL, regenerate with generate_image and check again, up to 3 tries per image; use only a PASS. proposal_update, proposal_create and proposal_publish run the same check and refuse a failing image.", inputSchema: { type: "object", properties: { image_url: { type: "string", description: "image_url returned by generate_image" } }, required: ["image_url"] } },
  { name: "proposal_check_layout", description: "Word-wrap QA. Renders the draft at desktop 1440, laptop 1280, tablet 768, phone 390 and 360 and print widths and lists every word that breaks mid-word or runs off the screen, with the text around it. Run it on every draft before handing it back, and fix anything listed (shorten the text, or report template problems). proposal_publish runs the same check and refuses a failure. Takes about 20 to 40 seconds.", inputSchema: { type: "object", properties: { proposal_id: { type: "string" } }, required: ["proposal_id"] } },
  { name: "proposal_hubspot_note", description: "HubSpot 'Proposal generated' note, written by the agent with the agent's own HubSpot connection. Right after proposal_create succeeds, call it with action get: it returns the exact note properties (hs_note_body, hs_timestamp), the association type ids and the HubSpot ids it knows. Unless write_note is false, create the note in HubSpot with createCrmObject (objectType notes), associated to the customer company, the main contact and the deal. Then call it again with action record, outcome logged, note_id and the ids you used. Test proposals: record outcome skipped and never write to HubSpot. If no company or contact matches, record outcome skipped with the reason and tell the rep. Never put price, plan, seats or dates in the note.", inputSchema: { type: "object", properties: { proposal_id: { type: "string" }, action: { type: "string", enum: ["get", "record"] }, deal_id: { type: "string", description: "HubSpot deal id, if not already in fields.hubspot_deal_id" }, outcome: { type: "string", enum: ["logged", "skipped", "failed"] }, note_id: { type: "string" }, company_ids: { type: "array", items: { type: "string" } }, contact_ids: { type: "array", items: { type: "string" } }, deal_ids: { type: "array", items: { type: "string" } }, reason: { type: "string" } }, required: ["proposal_id"] } },
  { name: "proposal_status", description: "Get proposal events and the HubSpot note state (hubspot_note). After you create the 'Proposal generated' HubSpot note from proposal_create's hubspot_note, call this with record_hubspot_note {outcome: logged, note_id, company_ids, contact_ids, deal_ids} to record it. For a test proposal or no HubSpot match, record outcome skipped with a reason.", inputSchema: { type: "object", properties: { proposal_id: { type: "string" }, record_hubspot_note: { type: "object", properties: { outcome: { type: "string", enum: ["logged", "skipped", "failed"] }, note_id: { type: "string" }, company_ids: { type: "array", items: { type: "string" } }, contact_ids: { type: "array", items: { type: "string" } }, deal_ids: { type: "array", items: { type: "string" } }, reason: { type: "string" } } } }, required: ["proposal_id"] } }
];

async function handleMcp(request: Request, env: Env): Promise<Response> {
  if (request.method === "GET") {
    if ((request.headers.get("accept") || "").includes("text/event-stream")) return json({ error: "sse_not_supported" }, 405);
    return json({ name: "proposal-generator", version: "0.1.0" });
  }
  let actor: Actor;
  try {
    actor = await requireActor(request, env);
  } catch (error) {
    // Connect MCP: tell OAuth clients (Claude, Claude Code) where to sign in.
    const status = typeof error === "object" && error && "status" in error ? Number((error as { status: unknown }).status) : 500;
    if (status === 401) return mcpUnauthorized(env, error instanceof Error ? error.message : "unauthorized");
    throw error;
  }
  const body = await readJson(request);
  if (typeof body.method === "string" && body.method.startsWith("notifications/")) return cors(new Response(null, { status: 202 }));
  if (body.method === "initialize") {
    const requested = objectOrEmpty(body.params).protocolVersion;
    return json({ jsonrpc: "2.0", id: body.id, result: {
      protocolVersion: typeof requested === "string" ? requested : "2025-03-26",
      capabilities: { tools: {} },
      serverInfo: { name: "proposal-generator", version: "0.1.0" }
    } });
  }
  if (body.method === "ping") return json({ jsonrpc: "2.0", id: body.id, result: {} });
  if (body.method === "tools/list") {
    return json({ jsonrpc: "2.0", id: body.id, result: { tools: MCP_TOOLS } });
  }
  if (body.method !== "tools/call") return json({ jsonrpc: "2.0", id: body.id, error: { code: -32601, message: "method not found" } }, 404);
  const tool = objectOrEmpty(body.params).name;
  const args = objectOrEmpty(objectOrEmpty(body.params).arguments);
  let result: unknown;
  if (tool === "proposal_create") result = await createProposalFromBody(env, actor, args);
  else if (tool === "proposal_list") result = await listProposalsTool(env, actor, args);
  else if (tool === "proposal_get") {
    const row = await requireProposal(env, requiredString(args.proposal_id, "proposal_id"));
    await authorizeProposal(actor, row);
    result = await proposalResponse(env, row.id);
  } else if (tool === "proposal_update") result = await updateProposalFromBody(env, actor, requiredString(args.proposal_id, "proposal_id"), args);
  else if (tool === "proposal_publish") result = await publishProposalForActor(env, actor, requiredString(args.proposal_id, "proposal_id"));
  else if (tool === "proposal_generate_cover") result = await generateCover(env, actor, args);
  else if (tool === "proposal_match_social_proof") result = matchSocialProof(args);
  else if (tool === "proposal_check_image") result = await checkImageOrientation(env, requiredString(args.image_url, "image_url"));
  else if (tool === "proposal_check_layout") result = await layoutCheckTool(env, actor, requiredString(args.proposal_id, "proposal_id"));
  else if (tool === "proposal_hubspot_note") result = await hubspotNoteTool(env, actor, args);
  else if (tool === "proposal_status") {
    const pid = requiredString(args.proposal_id, "proposal_id");
    const rec = objectOrEmpty(args.record_hubspot_note);
    const recorded = Object.keys(rec).length ? await hubspotNoteTool(env, actor, { ...rec, proposal_id: pid, action: "record" }) : null;
    const status = await proposalStatus(env, actor, pid);
    const note = await hubspotNoteTool(env, actor, { proposal_id: pid, action: "get" });
    result = { ...status, ...(recorded ? { hubspot_note_recorded: recorded } : {}), hubspot_note: note };
  }
  else return json({ jsonrpc: "2.0", id: body.id, error: { code: -32602, message: "unknown tool" } }, 400);
  return json({ jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] } });
}

// Image orientation QA ("the image generated has a map on the back, it needs to run a
// qa check for screens, documents, maps that are the wrong way"). One early cover showed two people
// reading a map from behind while its printed side faced the camera. A vision model reads literal facts
// about every content-bearing object; this code, not the model, decides the defect. Up to 3 reads,
// stops at 2 that agree, majority FAIL fails. A model error is UNVERIFIED, never a pass.
const IMAGE_QA_MODEL = "@cf/meta/llama-4-scout-17b-16e-instruct";
const IMAGE_QA_PROMPT = `Look at this image. List every flat object that carries content: map, paper, document, binder, folder, clipboard, book, sign, poster, board, screen, monitor, laptop, tablet or phone.
For each object answer these literal visual questions about what the camera sees:
- object: what it is.
- content_visible_to_camera: is its printed, drawn or lit content side visible to the camera? true or false.
- reader: is a person looking down at it, reading it, pointing at it or working on it? true or false.
- reader_side: relative to the object, is the reader's face on the SAME side as the content (in front of the content, like the camera) or on the OPPOSITE side (behind the object, so the content faces away from the reader's eyes)? Answer "same", "opposite" or "none". A person standing behind a map they hold up, with the map's printed side toward the camera, is "opposite". A map, paper or document lying flat on a table or desk, printed side up, is "same" for anyone standing or sitting over it, whichever side of the table they are on.
- presenting: is the person holding it up to show it to the viewer while looking at the viewer, not at the object? true or false.
- mirrored_text: does any text or text-like marking on it look mirrored? true or false.
Reply with ONE line of JSON only: {"objects":[{"object":"...","content_visible_to_camera":true,"reader":true,"reader_side":"same","presenting":false,"mirrored_text":false}]}`;

type ImageQa = { verdict: "PASS" | "FAIL" | "ERROR"; reason: string; votes: string[]; url?: string; checked_at?: string; model?: string };

function bytesToBase64(buf: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode(...buf.subarray(i, i + 0x8000));
  return btoa(bin);
}

function judgeOrientationObjects(objects: Array<Record<string, unknown>>): { verdict: "PASS" | "FAIL"; reason: string } {
  for (const o of objects) {
    const name = String(o.object || "object");
    if (o.content_visible_to_camera === true && o.reader === true && String(o.reader_side).toLowerCase() === "opposite" && o.presenting !== true) {
      return { verdict: "FAIL", reason: `WRONG_WAY ${name}: its content faces the camera while the person using it is behind it, so they would see its blank back` };
    }
    if (o.content_visible_to_camera === true && o.mirrored_text === true) {
      return { verdict: "FAIL", reason: `MIRRORED ${name}: its text or marks read backwards` };
    }
  }
  return { verdict: "PASS", reason: objects.length ? `${objects.length} object(s) face the right way` : "no content-bearing objects" };
}

async function orientationVote(env: Env, dataUrl: string): Promise<{ verdict: "PASS" | "FAIL" | "ERROR"; reason: string }> {
  try {
    const out = await env.AI!.run(IMAGE_QA_MODEL, {
      messages: [{ role: "user", content: [{ type: "text", text: IMAGE_QA_PROMPT }, { type: "image_url", image_url: { url: dataUrl } }] }],
      max_tokens: 700,
      temperature: 0.2
    }) as Record<string, unknown>;
    const choices = (out.choices as Array<Record<string, unknown>> | undefined) || [];
    // Through the binding, Llama 4 Scout returns JSON replies already parsed into out.response.
    const raw = out.response ?? (choices[0] && (choices[0].message as Record<string, unknown>)?.content) ?? "";
    const text = typeof raw === "string" ? raw : JSON.stringify(raw);
    const m = text.match(/\{[\s\S]*"objects"[\s\S]*\}/);
    if (!m) return { verdict: "ERROR", reason: `no JSON from vision model: ${text.slice(0, 160)}` };
    const objects = (JSON.parse(m[0]).objects || []) as Array<Record<string, unknown>>;
    return judgeOrientationObjects(Array.isArray(objects) ? objects : []);
  } catch (e) {
    return { verdict: "ERROR", reason: `vision model failed: ${String((e as Error).message || e).slice(0, 160)}` };
  }
}

async function checkImageOrientation(env: Env, imageUrl: string): Promise<ImageQa> {
  const base: Pick<ImageQa, "url" | "checked_at" | "model"> = { url: imageUrl, checked_at: isoNow(), model: IMAGE_QA_MODEL };
  if (!env.AI) return { ...base, verdict: "ERROR", reason: "vision QA is not configured (AI binding missing)", votes: [] };
  if (!isGeneratedImageUrl(imageUrl)) return { ...base, verdict: "ERROR", reason: "only Acme Image Generator URLs can be checked", votes: [] };
  let dataUrl: string;
  try {
    const r = await fetch(imageUrl);
    if (!r.ok) return { ...base, verdict: "ERROR", reason: `image fetch returned HTTP ${r.status}`, votes: [] };
    dataUrl = `data:${r.headers.get("content-type") || "image/png"};base64,${bytesToBase64(new Uint8Array(await r.arrayBuffer()))}`;
  } catch (e) {
    return { ...base, verdict: "ERROR", reason: `image fetch failed: ${String(e).slice(0, 120)}`, votes: [] };
  }
  const results: Array<{ verdict: string; reason: string }> = [];
  for (let i = 0; i < 3; i++) {
    results.push(await orientationVote(env, dataUrl));
    const fails = results.filter((x) => x.verdict === "FAIL");
    const passes = results.filter((x) => x.verdict === "PASS");
    if (fails.length >= 2) return { ...base, verdict: "FAIL", reason: fails[0].reason, votes: results.map((x) => x.verdict) };
    if (passes.length >= 2) return { ...base, verdict: "PASS", reason: passes[0].reason, votes: results.map((x) => x.verdict) };
  }
  const errs = results.filter((x) => x.verdict === "ERROR");
  return { ...base, verdict: "ERROR", reason: errs[0]?.reason || "no majority", votes: results.map((x) => x.verdict) };
}

const IMAGE_QA_SLOTS = ["hero_image", "workspace_image"] as const;

// Runs on create, update and publish. A FAIL blocks the write so the agent regenerates (up to 3 tries per
// slot). An UNVERIFIED result is stored and blocks publish until a later check passes.
async function enforceImageQa(env: Env, fields: Record<string, unknown>, mode: "write" | "publish"): Promise<void> {
  const qa = objectOrEmpty(fields.image_qa) as Record<string, ImageQa>;
  for (const slot of IMAGE_QA_SLOTS) {
    const value = typeof fields[slot] === "string" ? String(fields[slot]).trim() : "";
    if (!value.includes("://")) continue;
    let result = qa[slot];
    if (!result || result.url !== value || result.verdict !== "PASS") result = await checkImageOrientation(env, value);
    qa[slot] = result;
    if (result.verdict === "FAIL") {
      throw httpError(`image_qa_failed: ${slot} ${result.reason}. Make a new image with generate_image (state in the prompt that every map, document and screen faces the person using it), check it with proposal_check_image, and set it again. Up to 3 tries per image.`, 422);
    }
    if (mode === "publish" && result.verdict !== "PASS") {
      throw httpError(`image_qa_unverified: ${slot} could not be checked (${result.reason}). Run proposal_check_image again before publishing.`, 422);
    }
  }
  fields.image_qa = qa;
}

// Word-wrap QA.
// Renders the page in Cloudflare Browser Rendering at desktop, laptop, tablet, phone and print widths and
// measures every word on the page with a DOM Range. A word whose pieces sit on two lines is a mid-word
// break; a word running past the right edge of the screen is cut off. URLs (they break only after a slash)
// and emails are not words and are skipped. Accordion answers are opened first so hidden text is checked too.
const WORD_WRAP_PROBE = `(() => {
  document.querySelectorAll('.ps-fit-item').forEach(function(i){i.classList.add('ps-open');});
  document.querySelectorAll('.ps-reveal').forEach(function(i){i.classList.add('ps-in');});
  if (typeof window.ndFit === 'function') window.ndFit();
  var EX = 'script,style,noscript,svg,title,[aria-hidden="true"],.ps-skip,.ps-marquee,.ps-logo-carousel';
  var vw = document.documentElement.clientWidth;
  var out = [];
  var w = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  var n;
  while ((n = w.nextNode())) {
    var t = n.nodeValue; if (!t || !/\\S/.test(t)) continue;
    var el = n.parentElement; if (!el || el.closest(EX)) continue;
    var cs = getComputedStyle(el); if (cs.visibility === 'hidden' || cs.display === 'none') continue;
    var clipX = false; for (var a = el; a && a !== document.body; a = a.parentElement) { var o = getComputedStyle(a).overflowX; if (o === 'auto' || o === 'scroll' || o === 'hidden' || o === 'clip') { clipX = true; break; } }
    var re = /[^\\s\\u00a0\\-\\u2010-\\u2014\\/]+/g, m;
    while ((m = re.exec(t))) {
      var word = m[0]; if (word.length < 2 || /@|:\\/\\/|^www\\./.test(word)) continue;
      var r = document.createRange(); r.setStart(n, m.index); r.setEnd(n, m.index + word.length);
      var rects = Array.prototype.filter.call(r.getClientRects(), function(x){ return x.width > 0.5 && x.height > 0.5; });
      if (!rects.length) continue;
      var tops = rects.map(function(x){ return x.top; });
      var spread = Math.max.apply(null, tops) - Math.min.apply(null, tops);
      var right = Math.max.apply(null, rects.map(function(x){ return x.right; }));
      var ctx = (t.slice(Math.max(0, m.index - 30), m.index + word.length + 30)).replace(/\\s+/g, ' ').trim();
      if (spread > rects[0].height * 0.5) out.push({ problem: 'word split across lines', word: word, context: ctx, tag: el.tagName.toLowerCase() + (el.className && typeof el.className === 'string' ? '.' + el.className.split(' ')[0] : '') });
      else if (!clipX && right > vw + 1) out.push({ problem: 'word cut off at the right edge', word: word, context: ctx, tag: el.tagName.toLowerCase() + (el.className && typeof el.className === 'string' ? '.' + el.className.split(' ')[0] : '') });
      if (out.length >= 40) return out;
    }
  }
  return out;
})()`;

const WORD_WRAP_VIEWPORTS: { name: string; width: number; height: number; print?: boolean }[] = [
  { name: "desktop", width: 1440, height: 900 },
  { name: "laptop", width: 1280, height: 800 },
  { name: "tablet", width: 768, height: 1024 },
  { name: "phone", width: 390, height: 844 },
  { name: "phone-small", width: 360, height: 740 },
  { name: "print", width: 760, height: 1000, print: true }
];

async function checkLayout(env: Env, proposal: ProposalRow): Promise<{ status: "pass" | "fail" | "unverified"; problems: Record<string, unknown>[]; checked: string[]; reason?: string }> {
  if (!env.BROWSER) return { status: "unverified", problems: [], checked: [], reason: "browser rendering not configured" };
  const url = `${env.APP_BASE_URL}/app/proposals/${encodeURIComponent(proposal.id)}`;
  const problems: Record<string, unknown>[] = [];
  const checked: string[] = [];
  let browser: Awaited<ReturnType<typeof puppeteer.launch>> | null = null;
  try {
    browser = await puppeteer.launch(env.BROWSER);
    const page = await browser.newPage();
    for (const vp of WORD_WRAP_VIEWPORTS) {
      await page.setViewport({ width: vp.width, height: vp.height });
      await page.emulateMediaType(vp.print ? "print" : "screen");
      await page.goto(url, { waitUntil: "networkidle0", timeout: 45000 });
      await page.evaluate(`document.fonts.ready.then(() => true)`);
      await page.evaluate(`(window.ndFit && window.ndFit(), true)`);
      const found = await page.evaluate(WORD_WRAP_PROBE) as Record<string, unknown>[];
      for (const f of found) problems.push({ viewport: `${vp.name} ${vp.width}px`, ...f });
      checked.push(`${vp.name} ${vp.width}px`);
    }
  } catch (e) {
    return { status: "unverified", problems, checked, reason: (e as Error).message };
  } finally {
    if (browser) await browser.close().catch(() => undefined);
  }
  return { status: problems.length ? "fail" : "pass", problems: problems.slice(0, 40), checked };
}

async function layoutCheckTool(env: Env, actor: Actor, proposalId: string): Promise<Record<string, unknown>> {
  const proposal = await requireProposal(env, proposalId);
  await authorizeProposal(actor, proposal);
  const r = await checkLayout(env, proposal);
  await addEvent(env, proposalId, actor.id, "layout_qa.checked", { status: r.status, problems: r.problems.length, checked: r.checked });
  return { ...r, next: r.status === "pass" ? "No word breaks mid-word at any width." : r.status === "fail" ? "Shorten or reword the listed text (or tell Alex if it is template text), then run proposal_check_layout again. proposal_publish refuses until this passes." : "The check could not run. Run proposal_check_layout again before publishing." };
}

// Cover image: rendered directly on OpenAI gpt-image-2 (image-to-image from the customer's public photos),
// RETIRED 2026-11-10 evening: both images now use the Acme Image Generator; this tool stays unused. Stored as a page asset so the image is
// served from this host. Native JPEG keeps it well under the D1 row limit.
const COVER_SUFFIX = " Photorealistic editorial photograph, full-frame camera, natural light. ONE coherent scene that fills the frame edge to edge: no collage, no panels, no borders, no illustration or CGI look. Every person fully inside the frame, realistic hands and faces. Screens and papers show only abstract shapes, never readable words or numbers. No invented logos. The hero subject is the customer's own world: their product, their real facility, or the physical world of the use case. Never a meeting room, people at laptops or around screens, a handshake, a generic office, or charts or maps on screens. At most one small person in proper work gear, for scale.";
async function generateCover(env: Env, actor: Actor, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const proposal = await requireProposal(env, requiredString(args.proposal_id, "proposal_id"));
  await authorizeProposal(actor, proposal);
  if (!env.OPENAI_API_KEY) throw httpError("cover generation is not configured on this server (OPENAI_API_KEY missing)", 503);
  const prompt = requiredString(args.prompt, "prompt").slice(0, 6000) + COVER_SUFFIX;
  const urls = Array.isArray(args.reference_image_urls) ? args.reference_image_urls.filter((u): u is string => typeof u === "string").slice(0, 4) : [];
  const refs: Blob[] = [];
  for (const u of urls) {
    let url: URL;
    try { url = new URL(u); } catch { throw httpError(`bad reference url: ${u}`, 400); }
    if (url.protocol !== "https:") throw httpError(`reference url must be https: ${u}`, 400);
    const r = await fetch(url.toString(), { headers: { "user-agent": "proposal-generator/1.0" }, redirect: "follow" });
    const type = (r.headers.get("content-type") || "").split(";")[0].trim();
    if (!r.ok || !/^image\/(png|jpeg|webp)$/.test(type)) throw httpError(`reference image not usable (${r.status} ${type}): ${u}`, 400);
    const buf = await r.arrayBuffer();
    if (buf.byteLength > 8 * 1024 * 1024) throw httpError(`reference image over 8 MB: ${u}`, 400);
    refs.push(new Blob([buf], { type }));
  }
  const common = { model: "gpt-image-2", size: "1792x1024", quality: "high", output_format: "jpeg", output_compression: "90", n: "1" };
  let res: Response;
  if (refs.length) {
    const form = new FormData();
    for (const [k, v] of Object.entries(common)) form.append(k, v);
    form.append("prompt", prompt);
    refs.forEach((b, i) => form.append("image[]", b, `ref-${i}.${b.type.split("/")[1]}`));
    res = await fetch("https://api.openai.com/v1/images/edits", { method: "POST", headers: { authorization: `Bearer ${env.OPENAI_API_KEY}` }, body: form });
  } else {
    res = await fetch("https://api.openai.com/v1/images/generations", { method: "POST", headers: { authorization: `Bearer ${env.OPENAI_API_KEY}`, "content-type": "application/json" }, body: JSON.stringify({ ...common, output_compression: 90, n: 1, prompt }) });
  }
  const out = await res.json() as { data?: { b64_json?: string }[]; error?: { message?: string } };
  const b64 = out.data?.[0]?.b64_json;
  if (!res.ok || !b64) throw httpError(`image generation failed: ${out.error?.message || res.status}`, 502);
  if (b64.length > 1_900_000) throw httpError("generated cover too large to store", 502);
  const name = `cover-${Date.now()}.jpg`;
  const bin = atob(b64); const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  const sha = [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))].map((x) => x.toString(16).padStart(2, "0")).join("");
  await env.DB.prepare(
    `INSERT INTO proposal_assets (id, proposal_id, slug, name, content_type, bytes_b64, width, height, sha256, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).bind(id("ast"), proposal.id, proposal.slug, name, "image/jpeg", b64, 1792, 1024, sha, isoNow()).run();
  return { ok: true, asset_name: name, preview_url: `${env.APP_BASE_URL}/p/${proposal.slug}/img/${name}`, model: "gpt-image-2", references: urls.length, next: "Call proposal_update with fields.hero_image set to asset_name, then check the draft." };
}

async function proposalStatus(env: Env, actor: Actor, proposalId: string): Promise<Record<string, unknown>> {
  const proposal = await requireProposal(env, proposalId);
  await authorizeProposal(actor, proposal);
  const { results } = await env.DB.prepare("SELECT event_type, data_json, created_at FROM proposal_events WHERE proposal_id = ? ORDER BY created_at ASC").bind(proposalId).all();
  return { proposal: rowToProposal(env, proposal), events: results };
}

async function drainOutbox(request: Request, env: Env): Promise<Response> {
  const actor = await requireActor(request, env);
  requireRole(actor, ["admin", "service"]);
  if (!env.N8N_PROPOSAL_WEBHOOK_URL) return json({ error: "N8N_PROPOSAL_WEBHOOK_URL is not configured" }, 503);
  return json({ drained: await drainPending(env) });
}

async function drainPending(env: Env): Promise<Record<string, string>[]> {
  if (!env.N8N_PROPOSAL_WEBHOOK_URL) return [];
  const now = isoNow();
  const { results } = await env.DB.prepare(
    "SELECT * FROM outbox_jobs WHERE status IN ('pending', 'retrying') AND next_attempt_at <= ? ORDER BY created_at ASC LIMIT 20"
  ).bind(now).all<Record<string, string | number>>();
  const drained: Record<string, string>[] = [];
  for (const job of results) {
    // Claim the job first so a cron tick and an accept-time drain never send it twice.
    const claim = await env.DB.prepare("UPDATE outbox_jobs SET next_attempt_at = ?, updated_at = ? WHERE id = ? AND next_attempt_at = ? AND status IN ('pending', 'retrying')")
      .bind(new Date(Date.now() + 5 * 60 * 1000).toISOString(), isoNow(), job.id, job.next_attempt_at).run();
    if (!claim.meta || claim.meta.changes === 0) continue;
    const payload = String(job.payload_json);
    try {
      const headers: Record<string, string> = { "content-type": "application/json" };
      if (env.N8N_SHARED_SECRET) {
        headers["x-proposal-signature"] = await hmac(env.N8N_SHARED_SECRET, payload);
        headers["x-proposal-token"] = env.N8N_SHARED_SECRET;
      }
      const response = await fetch(env.N8N_PROPOSAL_WEBHOOK_URL, { method: "POST", headers, body: payload });
      if (!response.ok) throw new Error(`${response.status} ${(await response.text()).slice(0, 500)}`);
      await env.DB.prepare("UPDATE outbox_jobs SET status = 'sent', attempts = attempts + 1, last_error = NULL, updated_at = ? WHERE id = ?").bind(isoNow(), job.id).run();
      drained.push({ id: String(job.id), status: "sent" });
    } catch (error) {
      const attempts = Number(job.attempts || 0) + 1;
      const dead = attempts >= 8;
      const next = new Date(Date.now() + Math.min(60 * 60 * 1000, attempts * attempts * 60 * 1000)).toISOString();
      await env.DB.prepare("UPDATE outbox_jobs SET status = ?, attempts = ?, next_attempt_at = ?, last_error = ?, updated_at = ? WHERE id = ?")
        .bind(dead ? "dead_letter" : "retrying", attempts, next, String(error), isoNow(), job.id).run();
      drained.push({ id: String(job.id), status: dead ? "dead_letter" : "retrying", error: String(error) });
    }
  }
  return drained;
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
    `SELECT users.id, users.email, users.role, api_keys.label
     FROM api_keys JOIN users ON users.id = api_keys.user_id
     WHERE api_keys.key_hash = ? AND api_keys.revoked_at IS NULL AND users.active = 1`
  ).bind(hash).first<Actor & { label: string | null }>();
  if (!row) throw httpError("invalid API key", 401);
  // Connect MCP keys (label "mcp-oauth: ..." or "mcp-key: ...") work only while the person can still sign in.
  if (String(row.label || "").startsWith("mcp-") && !(await isAllowedEmail(env, row.email))) throw httpError("this email no longer has access", 401);
  await env.DB.prepare("UPDATE api_keys SET last_used_at = ? WHERE key_hash = ?").bind(isoNow(), hash).run();
  return row;
}

// Connect MCP list: the same proposals the dashboard shows, summary fields only.
async function listProposalsTool(env: Env, actor: Actor, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const where: string[] = [];
  const binds: unknown[] = [];
  const status = optionalString(args.status);
  if (status) {
    if (!["draft", "published", "accepted", "archived"].includes(status)) throw httpError("status must be draft, published, accepted or archived", 400);
    where.push("p.status = ?"); binds.push(status);
  }
  if (args.mine === true) { where.push("p.owner_user_id = ?"); binds.push(actor.id); }
  const q = optionalString(args.query);
  if (q) { where.push("(LOWER(p.company_name) LIKE ? OR LOWER(u.email) LIKE ?)"); const like = `%${q.toLowerCase().replace(/[%_]/g, "")}%`; binds.push(like, like); }
  const limit = Math.max(1, Math.min(200, Number(args.limit) || 50));
  const { results } = await env.DB.prepare(
    `SELECT p.id, p.company_name, p.slug, p.status, p.version, p.created_at, p.updated_at, p.published_at, p.accepted_at, p.fields_json, u.email AS owner_email
     FROM proposals p JOIN users u ON u.id = p.owner_user_id ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
     ORDER BY p.created_at DESC LIMIT 400`
  ).bind(...binds).all<Record<string, unknown>>();
  const out = results.map((r) => {
    const fields = JSON.parse(String(r.fields_json || "{}")) as Record<string, unknown>;
    return {
      id: r.id, company_name: r.company_name, status: r.status, version: r.version, owner_email: r.owner_email,
      is_test: isTestProposal(String(r.company_name || ""), fields), prepared_for: typeof fields.prepared_for === "string" ? fields.prepared_for : "",
      created_at: r.created_at, updated_at: r.updated_at, published_at: r.published_at, accepted_at: r.accepted_at,
      draft_url: `${env.APP_BASE_URL}/app/proposals/${r.id}`,
      public_url: r.status === "draft" ? null : `${env.APP_BASE_URL}/p/${r.slug}`,
      can_edit: actor.role === "admin" || actor.role === "service" || r.owner_email === actor.email
    };
  }).filter((p) => args.include_tests === true || !p.is_test).slice(0, limit);
  return { count: out.length, proposals: out, dashboard_url: `${env.APP_BASE_URL}/dashboard` };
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
  const row = await requireProposal(env, proposalId);
  const out = rowToProposal(env, row);
  const warnings = [...contentWarnings(JSON.parse(row.sections_json || "{}")), ...customerLogoWarnings(JSON.parse(row.fields_json || "{}"))];
  if (warnings.length) out.content_warnings = warnings;
  // Share image: generated automatically on create, update and publish. The agent checks it here.
  out.og_image_url = ogImageUrl(env, row.id, await ogKey(env, ogSource(row)));
  return out;
}

// Executive summary bullets must fit on one line in the "At a glance" card of the
// new design template: 356px wide at 17px semibold Inter, about 325px of text after the
// dash. Measured 2026-11-10 at 1280, 1440 and 1920: 35 characters fit, 42 wrap. 34 leaves
// room for wide letters and capitals. (The old 60 was for the earlier full-width column.)
const EXEC_BULLET_MAX_CHARS = 34;

// Official logo for a Results card: the built-in library first, then a agent-supplied https link to the
// company's own official file (about.case_logos), guarded like every other public link.
function caseLogoFor(id: string, about: Record<string, unknown>): { src: string; alt: string; wide?: boolean; dark?: boolean } | null {
  if (CASE_LOGOS[id]) return CASE_LOGOS[id];
  const overrides = objectOrEmpty(about.case_logos);
  const url = typeof overrides[id] === "string" ? String(overrides[id]).trim() : "";
  if (url && /^https:\/\//i.test(url) && isPublicLinkUrl(url)) return { src: url, alt: `${CASE_STUDIES[id]?.company || id} logo` };
  return null;
}

// Precise commercial wording.
// Pricing, scope, timeline and terms state exact values: seat counts, plan, term, dates and start
// conditions. If a value is unknown, the agent flags it to the rep instead of hedging. "up to" is allowed
// only in terms, for legal caps such as a renewal price cap.
const COMMERCIAL_SECTIONS = ["investment", "terms", "rollout", "executive_summary"];
const VAGUE_TERMS: { re: RegExp; label: string; termsOk?: boolean }[] = [
  { re: /\babout\s+(?=[$~]?\d|(?:one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|fifteen|twenty|thirty|forty|fifty|hundred|half)\b|a (?:dozen|hundred|thousand|third|quarter|half|month|week|year)\b)/i, label: "about" },
  { re: /\baround\s+(?=[$~]?\d|(?:one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|fifteen|twenty|thirty|forty|fifty|hundred|half)\b|a (?:dozen|hundred|thousand|third|quarter|half|month|week|year)\b)/i, label: "around" },
  { re: /\broughly\b/i, label: "roughly" },
  { re: /\bapprox(?:\.|imately|imate)?\b/i, label: "approximately" },
  { re: /~\s*\$?\d/, label: "~" },
  { re: /\bup to\b/i, label: "up to", termsOk: true },
  { re: /\binitial (?:team|group|users?|seats?|rollout|phase|cohort)\b/i, label: "initial team" },
  { re: /\bsome\b/i, label: "some" },
  { re: /\ba few\b/i, label: "a few" },
  { re: /\bseveral\b/i, label: "several" },
  { re: /\ba number of\b/i, label: "a number of" },
  { re: /\b(?:TBD|TBC|TBA)\b/, label: "TBD" },
  { re: /\bto be (?:confirmed|determined|decided|agreed)\b/i, label: "to be confirmed" },
  { re: /\bor so\b/i, label: "or so" },
  { re: /\b\d+\s*-?ish\b|\bish\b/i, label: "-ish" },
  { re: /\bballpark\b/i, label: "ballpark" },
  { re: /\b(?:estimated|estimate)\b/i, label: "estimated" },
  { re: /\bmore or less\b/i, label: "more or less" },
  { re: /\b(?:later|soon|eventually|down the road|at some point)\b/i, label: "later / soon" },
  { re: /\b(?:etc\.?|and so on)(?=\W|$)/i, label: "etc." },
  { re: /\b(?:possibly|potentially|probably|likely)\b/i, label: "possibly" },
];

function vagueTermWarnings(sections: Record<string, unknown>): string[] {
  const out: string[] = [];
  const walk = (value: unknown, path: string, section: string) => {
    if (typeof value === "string") {
      if (/^https?:\/\//i.test(value.trim())) return;
      for (const t of VAGUE_TERMS) {
        if (t.termsOk && section === "terms") continue;
        if (t.re.test(value)) out.push(`${path} uses the vague term "${t.label}". Pricing, scope, timeline and terms must state the exact value (seat count, plan, term, date or start condition) from the HubSpot deal, its line items or the rep's notes. If the exact value is unknown, leave it out and tell the rep, never hedge: "${value.trim().slice(0, 160)}"`);
      }
    } else if (Array.isArray(value)) value.forEach((v, i) => walk(v, `${path}[${i}]`, section));
    else if (value && typeof value === "object") for (const [k, v] of Object.entries(value as Record<string, unknown>)) walk(v, `${path}.${k}`, section);
  };
  for (const key of COMMERCIAL_SECTIONS) if (key in sections) walk(sections[key], key, key);
  return out;
}

// No placeholders anywhere on the page (reconciliation test: The agent left [TBD] in a fit answer and the
// before and after footnote, which only the commercial vague-term check covered). Unknowns are left out and listed to the rep.
const PLACEHOLDER_RE = /\[[^\]]*\b(?:TBD|TBC|TBA|TODO|placeholder|insert)\b[^\]]*\]|\b(?:TBD|TBC|TBA|TODO)\b|\bto be (?:confirmed|determined|decided)\b/i;
function placeholderWarnings(sections: Record<string, unknown>): string[] {
  const out: string[] = [];
  const walk = (value: unknown, path: string) => {
    if (typeof value === "string") {
      if (PLACEHOLDER_RE.test(value)) out.push(`${path} has a placeholder. Customers must never see [TBD] or similar. Leave the unknown out of the page and list it for the rep instead: "${value.trim().slice(0, 160)}"`);
    } else if (Array.isArray(value)) value.forEach((v, i) => walk(v, `${path}[${i}]`));
    else if (value && typeof value === "object") for (const [k, v] of Object.entries(value as Record<string, unknown>)) walk(v, `${path}.${k}`);
  };
  for (const [key, v] of Object.entries(sections)) if (!COMMERCIAL_SECTIONS.includes(key)) walk(v, key);
  return out;
}

function contentWarnings(sections: Record<string, unknown>): string[] {
  const exec = objectOrEmpty(sections.executive_summary);
  const bullets = Array.isArray(exec.bullets) ? exec.bullets.filter((b): b is string => typeof b === "string") : [];
  const out = bullets
    .filter((b) => b.trim().length > EXEC_BULLET_MAX_CHARS)
    .map((b) => `executive_summary bullet is ${b.trim().length} characters, over the ${EXEC_BULLET_MAX_CHARS}-character one-line limit. Shorten it: "${b.trim()}"`);
  out.push(...vagueTermWarnings(sections));
  out.push(...placeholderWarnings(sections));
  // Social proof must be matched and mapped: every picked case study needs a fit line.
  const about = objectOrEmpty(sections.about);
  const picked = Array.isArray(about.case_studies) ? about.case_studies.filter((x): x is string => typeof x === "string").map((x) => x.trim().toLowerCase()) : [];
  const fit = objectOrEmpty(about.case_fit);
  // Exactly 3 testimonials, every one with its logo.
  if (Object.keys(about).length && picked.length !== 3) out.push(`about.case_studies has ${picked.length} pick${picked.length === 1 ? "" : "s"}. Every proposal shows exactly 3 case studies, each with its official logo. Take recommended_ids from proposal_match_social_proof.`);
  for (const id of picked) {
    if (!SOCIAL_PROOF_IDS.includes(id)) out.push(`about.case_studies id "${id}" is not in the public social proof library.`);
    else if (typeof fit[id] !== "string" || !String(fit[id]).trim()) out.push(`about.case_fit is missing a line for "${id}": say which customer pain this proof answers.`);
    // Every Results card shows the company's official logo. A pick with no logo fails loudly.
    if (SOCIAL_PROOF_IDS.includes(id) && !caseLogoFor(id, about)) out.push(`about.case_studies "${id}" (${CASE_STUDIES[id]?.company || id}) has no official logo. Find the company's official wordmark on its own website (or example.com), set about.case_logos.${id} to that https link, and tell the rep so it gets added to the logo library. Never draw, generate or recolour a logo.`);
  }
  return out;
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

// Version history: an append-only full copy of each saved version (migration 0008). Never updated or deleted.
async function snapshotVersion(env: Env, proposalId: string, actorUserId: string | null, reason: string): Promise<void> {
  const actorRef = actorUserId && actorUserId !== "bootstrap" ? actorUserId : null;
  try {
    await env.DB.prepare(
      `INSERT OR IGNORE INTO proposal_versions (id, proposal_id, version, actor_user_id, reason, company_name, status, data_json, fields_json, sections_json, created_at)
       SELECT ?, id, version, ?, ?, company_name, status, data_json, fields_json, sections_json, ? FROM proposals WHERE id = ?`
    ).bind(id("pver"), actorRef, reason, isoNow(), proposalId).run();
  } catch (e) {
    console.error("snapshotVersion failed", proposalId, e);
  }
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

// One definition of "test proposal" for the accept flow and the page. Marked test = fields.is_test true,
// or a company name starting "TEST CLIENT". Everything else is a real customer proposal.
const TEST_BANNER_TEXT = "TEST PROPOSAL - not for customer distribution.";
const TEST_BANNER_RE = /test proposal|not for customer distribution/i;
function isTestProposal(companyName: string, fields: Record<string, unknown>): boolean {
  return fields.is_test === true || /^TEST CLIENT/i.test(companyName || "");
}

function renderProposalFragment(companyName: string, fields: Record<string, unknown>, sections: Record<string, unknown>): string {
  const fallback = {
    intro: `<section><h2>Dear ${escapeHtml(companyName)} team,</h2><p>Acme is ready to help your team run recurring work with control, accountability, and proof.</p></section>`,
    executive_summary: "<section><h2>Executive Summary</h2><p>This proposal outlines the recommended Acme plan, implementation path, and investment.</p></section>",
    pricing: fields.amount ? `<section><h2>Investment</h2><p>${escapeHtml(String(fields.amount))}</p></section>` : ""
  };
  const merged = { ...fallback, ...sections };
  return Object.entries(merged).map(([, value]) => String(value)).join("\n");
}

interface ProposalView {
  company_name: string;
  proposal_id: string;
  slug: string;
  status: string;
  data: Record<string, unknown>;
  fields: Record<string, unknown>;
  sections: Record<string, unknown>;
  mode?: "public" | "draft" | "signed";
  acceptance?: Record<string, unknown>;
  // Designed PDF layout: the server-side signed PDF gets its own cover, running header and footer and certificate page.
  pdf?: boolean;
  // Share preview: absolute og:image URL for the current state and the URL being shared.
  og?: { image: string; page_url: string };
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

// Customer-facing proposals may only link to public assets: pages a customer can open
// without a Acme login. Internal apps, shared drives, chat, code hosts and
// staging hosts are never linked. scripts/check-public-links.mjs enforces the same rule
// on the source before deploy, and loads every hard-coded link logged out.
const NON_PUBLIC_LINK_HOSTS: RegExp[] = [
  /^app\.example\.com$/, /^security\.example\.com$/, /^proposals\.example\.com$/,
  /^docs\.google\.com$/, /^drive\.google\.com$/, /^sheets\.google\.com$/, /^slides\.google\.com$/,
  /(^|\.)slack\.com$/, /(^|\.)github\.com$/, /(^|\.)githubusercontent\.com$/,
  /(^|\.)agent\.example$/, /(^|\.)hubspot\.com$/, /(^|\.)atlassian\.net$/, /(^|\.)linear\.app$/,
  /(^|\.)notion\.so$/, /(^|\.)sharepoint\.com$/, /(^|\.)dropbox\.com$/, /(^|\.)gong\.io$/,
  /(^|\.)attio\.com$/, /(^|\.)drata\.com$/, /(^|\.)workers\.dev$/, /(^|\.)pages\.dev$/,
  /^localhost$/, /^127\./, /^10\./, /^192\.168\./, /(^|\.)staging\./, /(^|\.)internal\./
];

function isPublicLinkUrl(value: string): boolean {
  if (/['"()<>\\\s]/.test(value)) return false;
  try {
    const url = new URL(value);
    if (url.protocol !== "https:") return false;
    if (url.username || url.password) return false;
    return !NON_PUBLIC_LINK_HOSTS.some((re) => re.test(url.hostname.toLowerCase()));
  } catch {
    return false;
  }
}

// Hosts of your image generator. Only images from these hosts can be used as proposal images.
const GENERATED_IMAGE_HOSTS = new Set(["images.example.com"]);

function isGeneratedImageUrl(value: string): boolean {
  if (/['"()<>\\\s]/.test(value)) return false;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && GENERATED_IMAGE_HOSTS.has(url.hostname);
  } catch {
    return false;
  }
}

// "Acme" never breaks across two lines. Every text node in the
// rendered page gets a no-break space between the two words, including agent-written text.
// Tags, attributes, scripts and styles are left as they are.
// Customer logo waterfall. When the agent leaves
// fields.customer_logo empty, the generator finds the official wordmark itself from the customer's
// own website: (1) the site header logo image (class, id, alt or file name says logo), (2) the
// schema.org Organization logo. Favicons and square app icons are never used. The file is fetched
// and checked (an image, a sane size, wider than tall). The result and every page tried are kept
// in fields.customer_logo_source. Nothing found: the nav shows the company name, and publish fails
// until the agent sets customer_logo or customer_logo_none_reason.
const FREE_MAIL_DOMAINS = new Set(["gmail.com", "googlemail.com", "yahoo.com", "hotmail.com", "outlook.com", "live.com", "icloud.com", "me.com", "aol.com", "proton.me", "protonmail.com", "msn.com", "gmx.com", "mail.com", "example.com", "example.com"]);

function customerDomains(fields: Record<string, unknown>, data: Record<string, unknown>): string[] {
  const out: string[] = [];
  const add = (v: unknown) => {
    let x = s(v).trim().toLowerCase();
    if (!x) return;
    if (x.includes("@")) x = x.split("@").pop() || "";
    x = x.replace(/^https?:\/\//, "").replace(/\/.*$/, "").replace(/^www\./, "");
    if (/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(x) && !FREE_MAIL_DOMAINS.has(x) && !out.includes(x)) out.push(x);
  };
  const company = objectOrEmpty(data.company);
  add(fields.customer_website); add(company.domain); add(company.website); add(data.customer_website); add(fields.contact_email);
  return out;
}

function imageDims(bytes: Uint8Array, type: string): { w: number; h: number } | null {
  const u32 = (o: number) => ((bytes[o] << 24) | (bytes[o + 1] << 16) | (bytes[o + 2] << 8) | bytes[o + 3]) >>> 0;
  if (bytes.length > 24 && bytes[0] === 0x89 && bytes[1] === 0x50) return { w: u32(16), h: u32(20) };
  if (bytes.length > 30 && bytes[0] === 0x52 && bytes[8] === 0x57 && bytes[12] === 0x56 && bytes[15] === 0x58) return { w: 1 + (bytes[24] | (bytes[25] << 8) | (bytes[26] << 16)), h: 1 + (bytes[27] | (bytes[28] << 8) | (bytes[29] << 16)) };
  if (bytes[0] === 0xff && bytes[1] === 0xd8) {
    let i = 2;
    while (i + 9 < bytes.length) {
      if (bytes[i] !== 0xff) { i++; continue; }
      const m = bytes[i + 1];
      if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) return { h: (bytes[i + 5] << 8) | bytes[i + 6], w: (bytes[i + 7] << 8) | bytes[i + 8] };
      i += 2 + ((bytes[i + 2] << 8) | bytes[i + 3]);
    }
    return null;
  }
  if (/svg/.test(type) || /<svg/i.test(new TextDecoder().decode(bytes.slice(0, 2048)))) {
    const head = new TextDecoder().decode(bytes.slice(0, 4096));
    const vb = head.match(/viewBox=["']\s*[-\d.]+[\s,]+[-\d.]+[\s,]+([\d.]+)[\s,]+([\d.]+)/i);
    if (vb) return { w: parseFloat(vb[1]), h: parseFloat(vb[2]) };
    const w = head.match(/<svg[^>]*\swidth=["']([\d.]+)/i), h = head.match(/<svg[^>]*\sheight=["']([\d.]+)/i);
    if (w && h) return { w: parseFloat(w[1]), h: parseFloat(h[1]) };
  }
  return null;
}

// A real Chrome user agent: some hosts (SiteGround, Cloudflare) refuse obvious bots. When a plain fetch is
// still refused or answered with a captcha, the generator opens the page in Cloudflare Browser Rendering,
// which runs the site's JavaScript challenge like a person's browser does.
const SITE_UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
// Some firewalls refuse a client that claims to be Chrome but is not a real browser (northwind.example answers it
// with 502) while letting an honestly named client through, so the honest name goes first.
const HONEST_UA = "AcmeProposals/1.0 (+https://www.example.com)";
const CAPTCHA_RE = /sgcaptcha|captcha|cf-chl|challenge-platform|just a moment|attention required|access denied|are you a robot/i;
type LogoFile = { bytes: Uint8Array; type: string; w: number | null; h: number | null; url: string; via: string };
type Br = { browser: Awaited<ReturnType<typeof puppeteer.launch>> | null };

function sniffImageType(bytes: Uint8Array, type: string): string {
  if (bytes[0] === 0x89 && bytes[1] === 0x50) return "image/png";
  if (bytes[0] === 0xff && bytes[1] === 0xd8) return "image/jpeg";
  if (bytes[0] === 0x52 && bytes[8] === 0x57) return "image/webp";
  if (/<svg/i.test(new TextDecoder().decode(bytes.slice(0, 4096)))) return "image/svg+xml";
  return /^image\/(png|jpeg|webp|svg\+xml|gif)$/.test(type) ? type : "";
}

function judgeLogo(bytes: Uint8Array, rawType: string, url: string): { ok: boolean; reason: string; type: string; w: number | null; h: number | null } {
  const type = sniffImageType(bytes, rawType);
  if (!type) return { ok: false, reason: `not an image (${rawType || "no type"})`, type, w: null, h: null };
  if (/favicon|apple-touch|\.ico(\?|$)|site-?icon/i.test(url)) return { ok: false, reason: "favicon", type, w: null, h: null };
  if (bytes.length < 150 || bytes.length > 1_200_000) return { ok: false, reason: `odd size ${bytes.length} bytes`, type, w: null, h: null };
  if (type === "image/svg+xml" && /<script|\son[a-z]+\s*=|javascript:/i.test(new TextDecoder().decode(bytes))) return { ok: false, reason: "svg with script", type, w: null, h: null };
  const d = imageDims(bytes, type);
  if (d && d.h > 0 && d.w / d.h < 1.25) return { ok: false, reason: `square mark ${d.w}x${d.h}, not a wordmark`, type, w: d.w, h: d.h };
  if (d && type !== "image/svg+xml" && d.w < 100) return { ok: false, reason: `too small ${d.w}x${d.h}`, type, w: d.w, h: d.h };
  return { ok: true, reason: "ok", type, w: d ? Math.round(d.w) : null, h: d ? Math.round(d.h) : null };
}

async function openBrowser(env: Env, br: Br) {
  if (!env.BROWSER) throw new Error("browser rendering not configured");
  if (!br.browser) br.browser = await puppeteer.launch(env.BROWSER);
  return br.browser;
}

// Fetch a page or file from the customer's site: plain fetch first, then a real browser if blocked.
async function siteGet(env: Env, br: Br, url: string, kind: "html" | "image"): Promise<{ ok: boolean; status: string; url: string; type: string; bytes: Uint8Array; via: string }> {
  let status = "";
  for (const ua of [HONEST_UA, SITE_UA]) {
    try {
      const r = await fetch(url, { headers: { "User-Agent": ua, Accept: kind === "html" ? "text/html,application/xhtml+xml,*/*;q=0.8" : "image/svg+xml,image/png,image/webp,image/*,*/*;q=0.8", "Accept-Language": "en-US,en;q=0.9" }, redirect: "follow", signal: AbortSignal.timeout(10000) });
      const bytes = new Uint8Array(await r.arrayBuffer());
      const type = (r.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
      status += `${status ? ", " : ""}fetch HTTP ${r.status}`;
      const blocked = !r.ok || r.status === 202 || (kind === "html" ? (bytes.length < 20000 && CAPTCHA_RE.test(new TextDecoder().decode(bytes.slice(0, 20000)))) : !sniffImageType(bytes, type));
      if (!blocked) return { ok: true, status, url: r.url || url, type, bytes, via: ua === HONEST_UA ? "fetch" : "fetch-chrome-ua" };
    } catch (e) { status += `${status ? ", " : ""}fetch ${(e as Error).message}`; }
  }
  status += " (blocked or captcha)";
  try {
    const browser = await openBrowser(env, br);
    const page = await browser.newPage();
    try {
      await page.setUserAgent(SITE_UA);
      const resp = await page.goto(url, { waitUntil: "networkidle0", timeout: 30000 });
      if (kind === "html") {
        // Wait out a JavaScript challenge page (it reloads itself into the real page).
        for (let i = 0; i < 6 && CAPTCHA_RE.test(await page.title() + (await page.content()).slice(0, 3000)); i++) await new Promise((res) => setTimeout(res, 2500));
        let htmlText = await page.content();
        // Read the logo straight from the rendered DOM too (lazy-loaded or script-built headers), and append it as a plain img tag.
        const domLogos = await page.evaluate(`(() => Array.from(document.querySelectorAll('header img, [class*="logo" i] img, img[class*="logo" i], img[id*="logo" i], img[alt*="logo" i], a[rel="home"] img')).map((i) => i.currentSrc || i.src).filter(Boolean).slice(0, 6))()`) as string[];
        if (domLogos.length) htmlText = domLogos.map((u) => `<img class="dom-logo" src="${u.replace(/"/g, "&quot;")}">`).join("") + htmlText;
        const title = (await page.title()).slice(0, 80);
        return { ok: domLogos.length > 0 || (!!resp && resp.status() < 400 && !CAPTCHA_RE.test(htmlText.slice(0, 3000))), status: `${status}; browser ${resp ? resp.status() : "?"} "${title}" ${htmlText.length} bytes, ${domLogos.length} logo images`, url: page.url(), type: "text/html", bytes: new TextEncoder().encode(htmlText), via: "browser" };
      }
      let buf = resp ? new Uint8Array(await resp.buffer()) : new Uint8Array();
      if (!sniffImageType(buf, "")) {
        await new Promise((res) => setTimeout(res, 3000));
        const again = await page.goto(url, { waitUntil: "networkidle0", timeout: 30000 });
        buf = again ? new Uint8Array(await again.buffer()) : buf;
      }
      return { ok: !!sniffImageType(buf, ""), status: `${status}; browser ${resp ? resp.status() : "no response"}`, url, type: sniffImageType(buf, ""), bytes: buf, via: "browser" };
    } finally { await page.close().catch(() => undefined); }
  } catch (e) {
    return { ok: false, status: `${status}; browser ${(e as Error).message}`, url, type: "", bytes: new Uint8Array(), via: "none" };
  }
}

async function fetchLogoFile(env: Env, br: Br, url: string, tried: string[]): Promise<LogoFile | null> {
  if (!isPublicLinkUrl(url)) { tried.push(`${url} not a public https link`); return null; }
  const got = await siteGet(env, br, url, "image");
  if (!got.ok) { tried.push(`${url} ${got.status}`); return null; }
  const j = judgeLogo(got.bytes, got.type, url);
  tried.push(`${url} ${j.reason} (${got.via})`);
  return j.ok ? { bytes: got.bytes, type: j.type, w: j.w, h: j.h, url, via: got.via } : null;
}

function logoCandidates(html: string, base: string): string[] {
  const abs = (u: string) => { try { return new URL(u.replace(/&amp;/g, "&").trim(), base).toString(); } catch { return ""; } };
  const out: string[] = [];
  const push = (u: string) => { const a = abs(u); if (a && !out.includes(a)) out.push(a); };
  const headerEnd = (() => { const m = html.search(/<\/header>/i); return m > 0 ? m : Math.min(html.length, 60000); })();
  const imgs = [...html.matchAll(/<img\b[^>]*>/gi)].map((m) => ({ tag: m[0], at: m.index || 0 }));
  const srcOf = (tag: string) => (tag.match(/\s(?:data-src|src)=["']([^"']+)["']/i) || [])[1] || "";
  const isLogo = (tag: string) => /logo/i.test(tag) && !/(partner|client|award|badge|footer|certif|member|sponsor|payment|trust)/i.test(tag);
  imgs.filter((i) => i.at < headerEnd && isLogo(i.tag)).forEach((i) => push(srcOf(i.tag)));
  for (const m of html.matchAll(/"logo"\s*:\s*(?:"([^"]+)"|\{[^}]*?"(?:url|contentUrl)"\s*:\s*"([^"]+)")/gi)) push((m[1] || m[2] || "").replace(/\\\//g, "/"));
  imgs.filter((i) => i.at >= headerEnd && isLogo(i.tag)).slice(0, 3).forEach((i) => push(srcOf(i.tag)));
  return out.filter((u) => /^https:/i.test(u)).slice(0, 8);
}

// Every customer logo ends up stored on this server (asset customer-logo-<hash>.<ext>), so the page, the
// PDF and the share image never depend on the customer's site answering a bot. Runs after every create
// and update: an https link the agent set is downloaded and stored; an empty logo is looked up on the customer's
// website (customer_website, the company domain, else the contact email domain). Never changes the version.
async function storeLogoFile(env: Env, row: ProposalRow, fields: Record<string, unknown>, file: LogoFile, method: string, page: string): Promise<void> {
  let b64 = ""; for (let i = 0; i < file.bytes.length; i += 0x8000) b64 += String.fromCharCode(...file.bytes.subarray(i, i + 0x8000));
  b64 = btoa(b64);
  const sha = [...new Uint8Array(await crypto.subtle.digest("SHA-256", new Uint8Array(file.bytes)))].map((x) => x.toString(16).padStart(2, "0")).join("");
  const ext = file.type === "image/svg+xml" ? "svg" : file.type.split("/")[1].replace("jpeg", "jpg");
  const name = `customer-logo-${sha.slice(0, 12)}.${ext}`;
  await env.DB.prepare(
    `INSERT INTO proposal_assets (id, proposal_id, slug, name, content_type, bytes_b64, width, height, sha256, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(slug, name) DO UPDATE SET bytes_b64 = excluded.bytes_b64, content_type = excluded.content_type, created_at = excluded.created_at`
  ).bind(id("ast"), row.id, row.slug, name, file.type, b64, file.w, file.h, sha, isoNow()).run();
  fields.customer_logo = name;
  fields.customer_logo_source = { method, page, url: file.url, via: file.via, width: file.w, height: file.h, checked_at: isoNow() };
  await addEvent(env, row.id, null, "customer_logo.stored", fields.customer_logo_source as Record<string, unknown>);
}

// Second network path for sites that refuse Cloudflare (some hosts answer Cloudflare with 502).
// An external job (run from any other network) lists proposals still missing a logo, fetches the customer's site from
// its own network, and posts the file here. The same checks apply, and the file is stored the same way.
async function pendingLogos(request: Request, env: Env): Promise<Response> {
  const actor = await requireActor(request, env);
  requireRole(actor, ["admin", "service"]);
  const { results } = await env.DB.prepare(
    "SELECT id, company_name, status, fields_json, data_json FROM proposals WHERE status IN ('draft', 'published') AND created_at >= ? ORDER BY created_at DESC LIMIT 200"
  ).bind(new Date(Date.now() - 45 * 86400000).toISOString()).all<Record<string, unknown>>();
  const out: Record<string, unknown>[] = [];
  for (const r of results || []) {
    const f = JSON.parse(String(r.fields_json || "{}")) as Record<string, unknown>;
    if (s(f.customer_logo).trim() || s(f.customer_logo_none_reason).trim()) continue;
    const src = objectOrEmpty(f.customer_logo_source);
    if (src.method !== "none") continue;
    if (Date.now() - Date.parse(s(src.m5_checked_at) || "1970-01-01") < 6 * 3600 * 1000) continue;
    out.push({ id: r.id, company_name: r.company_name, status: r.status, domains: customerDomains(f, JSON.parse(String(r.data_json || "{}"))), tried: src.tried || [] });
  }
  return json({ proposals: out });
}

async function postCustomerLogo(request: Request, env: Env, proposalId: string): Promise<Response> {
  const actor = await requireActor(request, env);
  requireRole(actor, ["admin", "service"]);
  const body = await readJson(request);
  const row = await requireProposal(env, proposalId);
  const fields = JSON.parse(row.fields_json || "{}") as Record<string, unknown>;
  if (s(fields.customer_logo).trim() && !s(fields.customer_logo).includes("://")) return json({ ok: true, unchanged: true, customer_logo: fields.customer_logo });
  const tried = Array.isArray(body.tried) ? (body.tried as unknown[]).map((x) => s(x)).slice(0, 12) : [];
  const b64 = optionalString(body.bytes_b64) || "";
  if (!b64) {
    const src = objectOrEmpty(fields.customer_logo_source);
    fields.customer_logo_source = { ...src, method: src.method || "none", m5_checked_at: isoNow(), m5_tried: tried };
    await env.DB.prepare("UPDATE proposals SET fields_json = ? WHERE id = ?").bind(JSON.stringify(fields), row.id).run();
    await addEvent(env, row.id, actor.id, "customer_logo.not_found", { via: "external", tried });
    return json({ ok: false, recorded: "not_found" });
  }
  const bin = atob(b64); const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  const url = requiredString(body.url, "url");
  const j = judgeLogo(bytes, optionalString(body.content_type) || "", url);
  if (!j.ok) return json({ ok: false, error: `logo_rejected: ${j.reason}` }, 422);
  await storeLogoFile(env, row, fields, { bytes, type: j.type, w: j.w, h: j.h, url, via: "external" }, "auto_site_header_external", optionalString(body.page) || "");
  await env.DB.prepare("UPDATE proposals SET fields_json = ? WHERE id = ?").bind(JSON.stringify(fields), row.id).run();
  await refreshOgImage(env, row.id);
  return json({ ok: true, customer_logo: fields.customer_logo, width: j.w, height: j.h });
}

async function ensureCustomerLogo(env: Env, proposalId: string): Promise<void> {
  const row = await requireProposal(env, proposalId);
  const fields = JSON.parse(row.fields_json || "{}") as Record<string, unknown>;
  const data = JSON.parse(row.data_json || "{}") as Record<string, unknown>;
  const current = s(fields.customer_logo).trim();
  if (current && !current.includes("://")) return;
  const domains = customerDomains(fields, data);
  const prev = objectOrEmpty(fields.customer_logo_source);
  if (!current && prev.method === "none" && JSON.stringify(prev.domains || []) === JSON.stringify(domains) && Date.now() - Date.parse(s(prev.checked_at) || "0") < 6 * 3600 * 1000) return;
  const tried: string[] = [];
  const br: Br = { browser: null };
  let file: LogoFile | null = null;
  let page = "";
  try {
    if (current) {
      file = await fetchLogoFile(env, br, current, tried);
      page = "set by the agent";
    }
    if (!file && !current) {
      outer: for (const domain of domains) {
        for (const home of [domain, `www.${domain}`].map((h) => new URL("/", "https:" + "//" + h).toString())) {
          const got = await siteGet(env, br, home, "html");
          if (!got.ok) { tried.push(`${home} ${got.status}`); continue; }
          const cands = logoCandidates(new TextDecoder().decode(got.bytes).slice(0, 800000), got.url);
          if (!cands.length) tried.push(`${home} no logo image in the header (${got.via}: ${got.status})`);
          for (const cand of cands) {
            file = await fetchLogoFile(env, br, cand, tried);
            if (file) { page = got.url; break outer; }
          }
          break;
        }
      }
    }
  } finally {
    if (br.browser) await br.browser.close().catch(() => undefined);
  }
  if (file) {
    await storeLogoFile(env, row, fields, file, current ? "dash_url_stored" : "auto_site_header", page);
  } else if (current) {
    // Keep the agent's link (the visitor's browser may still load it) and record why it could not be stored.
    fields.customer_logo_source = { method: "dash_url_not_stored", url: current, tried: tried.slice(0, 12), checked_at: isoNow() };
  } else {
    fields.customer_logo_source = { method: "none", domains, tried: tried.slice(0, 12), checked_at: isoNow() };
    await addEvent(env, row.id, null, "customer_logo.not_found", { domains, tried: tried.slice(0, 12) });
  }
  await env.DB.prepare("UPDATE proposals SET fields_json = ? WHERE id = ?").bind(JSON.stringify(fields), row.id).run();
}

function customerLogoWarnings(fields: Record<string, unknown>): string[] {
  if (s(fields.customer_logo).trim() || s(fields.customer_logo_none_reason).trim()) return [];
  const src = objectOrEmpty(fields.customer_logo_source);
  const doms = Array.isArray(src.domains) && src.domains.length ? ` I checked ${(src.domains as string[]).join(", ")}.` : " No customer website or company email domain was given, so set fields.customer_website.";
  return [`fields.customer_logo is empty: the proposal has no customer logo.${doms} Find the official horizontal wordmark on the customer's own website header or brand page (SVG or transparent PNG, never a favicon, square icon or AI-made logo) and set fields.customer_logo to that https link. Only if the company truly has no logo, set fields.customer_logo_none_reason.`];
}

function keepBrandTogether(page: string): string {
  return page.replace(/(<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>|<[^>]*>)|Acme[ \t\r\n]+Inc/g, (m, skip) => skip ? m : "Acme&nbsp;Inc");
}

// A single word never wraps across two lines, anywhere in a proposal ("we
// shouldn't have a single word wrap to multiple lines ever"). Hyphenated words such as "12-month"
// or "re-keyed" are kept whole in a no-wrap span so the line breaks before the word, not at its
// hyphen. Scripts, styles, tags, the title and form controls are left as they are.
function keepWordsWhole(page: string): string {
  return page.replace(/(<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>|<title[\s\S]*?<\/title>|<textarea[\s\S]*?<\/textarea>|<option[\s\S]*?<\/option>|<[^>]*>)|[A-Za-z0-9\u00C0-\u024F]+(?:[-\u2010][A-Za-z0-9\u00C0-\u024F]+)+/g, (m, skip) => skip ? m : `<span class="nd-nw">${m}</span>`);
}

// Rough Inter Bold advance widths in em (letter-spacing -0.03em applied), used to size the cover
// title so its longest word fits on one line before any script runs (also in print and PDF).
function longestWordEm(text: string): number {
  const w = (c: string): number => {
    if ("MW".includes(c)) return 0.95;
    if ("mw".includes(c)) return 0.84;
    if ("iljI.,'!|:;".includes(c)) return 0.3;
    if ("frt".includes(c)) return 0.4;
    if (/[A-Z]/.test(c)) return 0.74;
    if (/[0-9]/.test(c)) return 0.64;
    return 0.6;
  };
  let best = 1;
  for (const word of text.split(/\s+/)) {
    let em = 0;
    for (const c of word) em += w(c) - 0.03;
    best = Math.max(best, em);
  }
  return Math.round(best * 1.08 * 100) / 100;
}

function wbrUrl(url: string): string {
  return escapeHtml(url).replace(/\//g, "/<wbr>");
}

function renderFullPage(view: ProposalView): string {
  return keepWordsWhole(keepBrandTogether(renderFullPageInner(view)));
}

function renderFullPageInner(view: ProposalView): string {
  const { company_name, proposal_id, slug, status, fields, sections } = view;
  const accepted = status === "accepted";
  const mode = view.mode || "public";
  const isDraft = mode === "draft";
  const isSigned = mode === "signed";
  let dis = isDraft ? " disabled" : "";
  const signedHref = `/p/${encodeURIComponent(slug)}/signed`;
  // A value is either the name of an uploaded asset or a URL from the Acme Image Generator.
  const img = (name: string) => {
    if (!name.includes("://")) return `/p/${encodeURIComponent(slug)}/img/${name}`;
    return isGeneratedImageUrl(name) ? name : `/p/${encodeURIComponent(slug)}/img/invalid-image-url`;
  };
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
  const expired = !accepted && !isSigned && !isDraft && proposalExpired(validThrough);
  if (expired) dis = " disabled";
  const accountLead = s(fields.account_lead, "Alex Morgan");
  const accountLeadEmail = s(fields.account_lead_email, "alex@example.com");

  // --- Social proof (all optional, fields-driven; absent -> renders nothing) ---
  const sp = objOf(fields.social_proof);
  // Dual-logo lockup: PS logo + prospect logo (or typographic wordmark fallback).
  const psLogoName = s(sp.ps_logo);
  const prospectLogoName = s(sp.prospect_logo);
  const heroLockup = psLogoName ? `
    <div class="ps-lockup">
      <img class="ps-lockup-ps" src="${img(psLogoName)}" alt="Acme" loading="eager" decoding="async">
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
          const rawUrl = s(r.url);
          const url = isPublicLinkUrl(rawUrl) ? rawUrl : "";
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
        ${wallLogos.map((l) => `<div class="ps-logo-cell"><img src="${img(l)}" alt="Acme customer" loading="lazy"></div>`).join("")}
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
  const challenges = (arr(needs.items).length ? arr(needs.items) : arr(sections.challenges)).slice(0, 3);
  const solution = objOf(sections.solution);
  const why = padWhy(arr(sections.why));
  const businessCase = objOf(sections.business_case);
  const rollout = arr(sections.rollout);
  const investment = objOf(sections.investment);
  const security = objOf(sections.security);
  const team = withOnboardingSpecialist(arr(sections.team));
  const about = objOf(sections.about);
  // Test banner guard: a "TEST PROPOSAL" line only ever shows on an internal test proposal
  // (fields.is_test true, or a company name starting "TEST CLIENT"). On a real customer proposal any such
  // line is dropped at render time, even if the agent or a rep typed it into the terms.
  const isTest = isTestProposal(company_name, fields);
  const terms = strArr(sections.terms).filter((t) => isTest || !TEST_BANNER_RE.test(t));
  if (isTest && !terms.some((t) => TEST_BANNER_RE.test(t))) terms.push(TEST_BANNER_TEXT);

  // New design template: white page, Inter only, 1040px column, split hero,
  // grey letter band, at-a-glance summary, tinted icon cards, before and after table, accept form
  // right after Investment, then team, about, security and terms. Every earlier feature is kept:
  // signature, headshots, accept form fields, expiry, social proof, logo carousel, fits accordion.
  const preparedFor = s(fields.prepared_for, s(letter.greeting) && s(letter.greeting) !== company_name ? `${s(letter.greeting)}, ${company_name}` : company_name);
  const canAccept = !(accepted || isSigned);
  // Nav: sticky as you scroll, and it shows the customer's full horizontal
  // wordmark (official logo, transparent background, SVG preferred), never their square icon.
  // fields.customer_logo is an uploaded asset name; the company name is the fallback only when no
  // wordmark exists.
  const customerLogoName = s(fields.customer_logo, prospectLogoName);
  // An https link to the logo file on the customer's own public site is used as is; anything else
  // is an uploaded asset name. A logo that fails to load falls back to the company name.
  const customerLogoSrc = /^https:\/\//i.test(customerLogoName) ? (isPublicLinkUrl(customerLogoName) ? customerLogoName : "") : customerLogoName ? img(customerLogoName) : "";
  const navBlock = `
  <nav class="nd-nav" aria-label="Proposal">
    <div class="nd-nav-in">
      <div class="nd-lockup"><img class="nd-ps-logo" src="${BRAND_LOGO_DATA_URI}" alt="Acme" width="150" height="26"><span class="nd-x" aria-hidden="true">&times;</span>${customerLogoSrc ? `<img class="nd-prospect-logo" src="${escapeHtml(customerLogoSrc)}" alt="${escapeHtml(company_name)} logo" onerror="this.style.display='none';this.nextElementSibling.hidden=false"><span class="nd-company" hidden>${escapeHtml(company_name)}</span>` : `<span class="nd-company">${escapeHtml(company_name)}</span>`}</div>
      ${isSigned ? "" : `<div class="nd-nav-links"><a href="#summary">Summary</a><a href="#investment">Investment</a>${canAccept ? `<a class="nd-nav-accept" href="#accept">Accept</a>` : ""}<button type="button" class="nd-nav-pdf" id="ps-nav-pdf" aria-label="Download PDF" title="Download PDF" data-pdf-name="Acme proposal for ${escapeHtml(company_name)}"><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M12 3v12"/><path d="M7 10l5 5 5-5"/><path d="M5 21h14"/></svg></button></div>`}
    </div>
  </nav>`;

  const heroBlock = `
  <header class="nd-hero">
    <div class="nd-hero-in">
      <div class="nd-hero-text">
        <div class="nd-kicker"><span class="nd-kicker-line" aria-hidden="true"></span>PROPOSAL FOR</div>
        <h1 class="nd-h1" style="--lw:${longestWordEm(company_name)}">${escapeHtml(company_name)}</h1>
        <p class="nd-hero-sub">Prepared by Acme, Inc.${proposalDate ? `<br>${escapeHtml(proposalDate)}` : ""}</p>
        ${canAccept ? `<div class="nd-hero-ctas"><a class="nd-btn" href="#accept">Review and accept</a><a class="nd-link-btn" href="#summary">Read the proposal <span aria-hidden="true">&darr;</span></a></div>` : ""}
      </div>
      <div class="nd-hero-media"><img class="nd-hero-img" src="${escapeHtml(img(heroName))}" alt="${escapeHtml(s(fields.hero_alt, `Proposal cover for ${company_name}`))}" width="1600" height="896" onerror="this.style.display='none'"></div>
    </div>
    <div class="nd-meta">
      <div><div class="nd-label">PREPARED FOR</div><div class="nd-meta-v">${escapeHtml(preparedFor)}</div></div>
      <div><div class="nd-label">ACCOUNT LEAD</div><div class="nd-meta-v">${escapeHtml(accountLead)} &middot; <a href="mailto:${escapeHtml(accountLeadEmail)}">${escapeHtml(accountLeadEmail)}</a></div></div>
      ${proposalDate ? `<div><div class="nd-label">DATE</div><div class="nd-meta-v">${escapeHtml(proposalDate)}</div></div>` : ""}
      ${validThrough ? `<div><div class="nd-label">VALID THROUGH</div><div class="nd-meta-v">${escapeHtml(validThrough)}</div></div>` : ""}
    </div>
  </header>`;

  const letterBlock = `
  <section class="nd-band nd-letter" aria-label="Letter from the CEO">
    <div class="nd-band-in">
      <p class="nd-letter-greet">Dear ${escapeHtml(s(letter.greeting, company_name))},</p>
      ${(Array.isArray(letter.paragraphs) ? letter.paragraphs : s(letter.paragraphs) ? [letter.paragraphs] : []).map((p) => `<p>${inlineBold(String(p))}</p>`).join("")}
      <img class="nd-signature" src="${CEO_SIGNATURE_DATA_URI}" alt="Alex Morgan signature" width="180">
      <p class="nd-sign">Alex Morgan <span>| Cofounder and CEO</span></p>
    </div>
  </section>`;

  const execParas = (Array.isArray(exec.paragraphs) ? exec.paragraphs : s(exec.paragraphs) ? [exec.paragraphs] : []).map((p) => String(p)).filter(Boolean);
  const execBullets = strArr(exec.bullets);
  const execBlock = (execParas.length || execBullets.length) ? `
  <section id="summary" class="nd-sec nd-exec">
    <div class="nd-exec-main">
      <h2 class="nd-h2">Executive Summary</h2>
      ${execParas[0] ? `<p class="nd-exec-lede">${inlineBold(execParas[0])}</p>` : ""}
      ${execParas.slice(1).map((p) => `<p class="nd-exec-rule">${inlineBold(p)}</p>`).join("")}
    </div>
    ${execBullets.length ? `<div class="nd-glance"><div class="nd-label nd-glance-label">AT A GLANCE</div><ul class="nd-glance-list">${execBullets.map((b) => `<li><span class="nd-dash" aria-hidden="true"></span><span>${escapeHtml(b)}</span></li>`).join("")}</ul></div>` : ""}
  </section>` : `<span id="summary"></span>`;

  const cards = (items: Record<string, unknown>[], set: string) => `<div class="nd-cards">${items.map((c, i) => `<div class="nd-card">${iconTile(set, i, s(c.icon))}<h3 class="nd-h3">${escapeHtml(s(c.title))}</h3><p>${escapeHtml(s(c.desc))}</p></div>`).join("")}</div>`;
  const challengesBlock = challenges.length ? `
  <section class="nd-sec">
    <h2 class="nd-h2">${escapeHtml(s(needs.heading, "Current challenges"))}</h2>
    ${s(needs.subhead) ? `<p class="nd-sub">${escapeHtml(s(needs.subhead))}</p>` : ""}
    ${cards(challenges, "challenges")}
  </section>` : "";

  // How Acme fits: no intro block, one subtitle line, question 1 is the
  // customer's current state and opens by default. In the new design the middle image sits beside it.
  const legacyIntro = (Array.isArray(solution.intro) ? solution.intro : []).map((p) => s(p)).filter(Boolean).join(" ");
  const solutionExtras = legacyIntro ? [{ title: "Where does our current workflow stand?", desc: legacyIntro }, ...arr(solution.items)] : arr(solution.items);
  const fitSubtitle = s(solution.subtitle, "Questions you might have about how Acme fits into your organization.");
  const fitIds = new Set<string>();
  const fitId = (title: string, i: number) => {
    let id = "fit-" + (title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60) || String(i + 1));
    if (fitIds.has(id)) id += "-" + (i + 1);
    fitIds.add(id);
    return id;
  };
  const middleImage = `<img class="nd-mid-img" src="${escapeHtml(img(workspaceName))}" alt="${escapeHtml(s(fields.workspace_alt, `How Acme fits at ${company_name}`))}" width="1600" height="896" onerror="this.parentNode.style.display='none'">`;
  const solutionBlock = solutionExtras.length ? `
  <section class="nd-sec nd-fit" id="fit">
    <div class="nd-fit-media">${middleImage}</div>
    <div class="nd-fit-main">
      <h2 class="nd-h2">${escapeHtml(s(solution.heading, "How Acme fits"))}</h2>
      <p class="nd-fit-sub">${escapeHtml(fitSubtitle)}</p>
      <div class="ps-fit-list">${solutionExtras.map((it, i) => {
        const id = fitId(s(it.title), i);
        const open = i === 0;
        return `<div class="ps-fit-item${open ? " ps-open" : ""}" id="${id}"><h3 class="ps-fit-q"><button type="button" class="ps-fit-toggle" aria-expanded="${open}" aria-controls="${id}-a"><span class="ps-fit-num" aria-hidden="true">${String(i + 1).padStart(2, "0")}</span><span class="ps-fit-text">${escapeHtml(s(it.title))}</span><span class="ps-fit-icon" aria-hidden="true"></span></button></h3><div class="ps-fit-panel" id="${id}-a" role="region" aria-label="${escapeHtml(s(it.title))}"><div class="ps-fit-inner"><p>${escapeHtml(s(it.desc))}</p></div></div></div>`;
      }).join("")}</div>
    </div>
  </section>` : `
  <section class="nd-sec nd-fit nd-fit-solo"><div class="nd-fit-media">${middleImage}</div></section>`;

  const whyIntro = s(sections.why_intro, `${why.length === 6 ? "Six reasons" : "Reasons"} Acme fits how ${company_name} works.`);
  const whyBlock = why.length ? `
  <section class="nd-sec">
    <h2 class="nd-h2">Why Acme</h2>
    <p class="nd-sub">${escapeHtml(whyIntro)}</p>
    ${cards(why, "why")}
  </section>` : "";

  const bcRows = arr(businessCase.rows);
  const bcCols = strArr(businessCase.columns);
  const ba = bcCols.length === 3;
  const check = `<svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="#50987C" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12l5 5 9-10"/></svg>`;
  const cross = `<svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="#AE4E5B" stroke-width="2.4" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18"/></svg>`;
  const businessCaseBlock = bcRows.length ? `
  <section class="nd-sec">
    <h2 class="nd-h2">${escapeHtml(s(businessCase.heading, "Before and after"))}</h2>
    ${s(businessCase.subhead) ? `<p class="nd-sub">${escapeHtml(s(businessCase.subhead))}</p>` : ""}
    <div class="nd-scroll"><table class="nd-table${ba ? " nd-ba" : ""}">
      <thead><tr>${bcCols.map((c, i) => ba && i === 1 ? `<th class="nd-ba-today"><span class="nd-ic">${cross}<span>${escapeHtml(c)}</span></span></th>` : ba && i === 2 ? `<th class="nd-ba-after"><span class="nd-ic">${check}<span>${escapeHtml(c)}</span></span></th>` : `<th>${escapeHtml(c)}</th>`).join("")}</tr></thead>
      <tbody>${bcRows.map((r) => `<tr${r.highlight ? ' class="nd-row-accent"' : ""}>${strArr(r.cells).map((cell, i) => ba && i === 0 ? `<td class="nd-ba-label">${escapeHtml(cell)}</td>` : ba && i === 1 ? `<td class="nd-ba-today" data-label="${escapeHtml(bcCols[1])}">${escapeHtml(cell)}</td>` : ba && i === 2 ? `<td class="nd-ba-after" data-label="${escapeHtml(bcCols[2])}"><span class="nd-ic">${check}<span>${escapeHtml(cell)}</span></span></td>` : `<td>${escapeHtml(cell)}</td>`).join("")}</tr>`).join("")}</tbody>
    </table></div>
    ${s(businessCase.footnote) ? `<p class="nd-note">${escapeHtml(s(businessCase.footnote))}</p>` : ""}
  </section>` : "";

  // Transformation Journey: "Week 1: Title" splits into a phase label and a title. A line joins
  // the steps across each row, and runs down between steps on mobile.
  const rolloutBlock = rollout.length ? `
  <section class="nd-sec">
    <h2 class="nd-h2">${escapeHtml(s(sections.rollout_heading as string, "Transformation Journey"))}</h2>
    <p class="nd-sub">${escapeHtml(s(sections.rollout_sub as string, "From first workflow to enterprise-scale transformation."))}</p>
    <ol class="nd-steps">${rollout.map((step, i) => {
      const raw = s(step.title);
      const m = raw.match(/^([^:]{1,28}):\s*(.+)$/);
      const when = s(step.when, m ? m[1] : `Step ${i + 1}`);
      const title = s(step.when) ? raw : m ? m[2] : raw;
      return `<li class="nd-step">${iconTile("rollout", i, s(step.icon), true)}<div class="nd-step-when">${escapeHtml(when)}</div><div class="nd-step-title">${escapeHtml(title)}</div><div class="nd-step-desc">${escapeHtml(s(step.desc))}</div></li>`;
    }).join("")}</ol>
  </section>` : "";

  const invItems = arr(investment.items);
  const lineItems = arr(investment.line_items);
  const invTotals = arr(investment.totals);
  const invNotes = strArr(investment.notes);
  const hasList = lineItems.some((li) => s(li.list_price));
  const pricingTable = lineItems.length ? `
    <div class="nd-scroll"><table class="nd-table nd-price"><thead><tr><th>LINE ITEM</th><th>QTY</th>${hasList ? `<th>LIST / UNIT / YR</th>` : ""}<th>${escapeHtml(s(investment.price_column, "Price / unit / yr").toUpperCase())}</th><th class="nd-r">ANNUAL SUBTOTAL</th></tr></thead>
    <tbody>${lineItems.map((li) => `<tr><td><strong>${escapeHtml(s(li.item))}</strong>${s(li.detail) ? `<br><span class="nd-muted">${escapeHtml(s(li.detail))}</span>` : ""}</td><td data-label="Qty">${escapeHtml(s(li.qty))}</td>${hasList ? `<td class="nd-muted nd-strike" data-label="List / unit / yr">${escapeHtml(s(li.list_price))}</td>` : ""}<td data-label="${escapeHtml(s(investment.price_column, "Price / unit / yr"))}">${escapeHtml(s(li.unit_price))}</td><td class="nd-r" data-label="Annual subtotal">${escapeHtml(s(li.subtotal))}</td></tr>`).join("")}</tbody>
    ${invTotals.length ? `<tfoot>${invTotals.map((tt) => `<tr><td colspan="${hasList ? 4 : 3}">${escapeHtml(s(tt.label))}</td><td class="nd-r nd-total">${escapeHtml(s(tt.value))}</td></tr>`).join("")}</tfoot>` : ""}
    </table></div>` : invItems.length ? `
    <div class="nd-scroll"><table class="nd-table nd-price"><thead><tr><th>LINE ITEM</th><th class="nd-r">ANNUAL</th></tr></thead>
    <tbody>${invItems.filter((it) => !/^total/i.test(s(it.label))).map((it) => `<tr><td><strong>${escapeHtml(s(it.label))}</strong></td><td class="nd-r" data-label="Annual">${escapeHtml(s(it.value))}</td></tr>`).join("")}</tbody>
    ${invItems.some((it) => /^total/i.test(s(it.label))) ? `<tfoot>${invItems.filter((it) => /^total/i.test(s(it.label))).map((it) => `<tr><td>${escapeHtml(s(it.label))}</td><td class="nd-r nd-total">${escapeHtml(s(it.value))}</td></tr>`).join("")}</tfoot>` : ""}
    </table></div>` : "";
  const invSub = [s(investment.plan_name), s(investment.intro)].filter(Boolean).map((t) => /[.!?]$/.test(t) ? t : t + ".").join(" ");
  const investmentBlock = pricingTable ? `
  <section id="investment" class="nd-sec">
    <h2 class="nd-h2">Investment</h2>
    ${invSub ? `<p class="nd-sub">${escapeHtml(invSub)}</p>` : ""}
    ${pricingTable}
    ${(invNotes.length || s(investment.includes) || s(investment.not_included)) ? `<div class="nd-notes">${[...invNotes, s(investment.includes), s(investment.not_included)].filter(Boolean).map((n) => `<div>${escapeHtml(n)}</div>`).join("")}</div>` : ""}
  </section>` : `<span id="investment"></span>`;

  const securityParas = (strArr(security.paragraphs).length ? strArr(security.paragraphs) : DEFAULT_SECURITY_PARAGRAPHS).join(" ");
  const securityBlock = `
  <section id="ps-security" class="nd-sec">
    <h2 class="nd-h2">${escapeHtml(s(security.heading, "Security and compliance"))}</h2>
    <p class="nd-sub">${escapeHtml(securityParas)}</p>
    ${strArr(security.bullets).length ? `<ul class="nd-dots">${strArr(security.bullets).map((b) => `<li>${escapeHtml(b)}</li>`).join("")}</ul>` : ""}
    <div class="nd-chips">${SECURITY_CHIPS.map(([a, b]) => `<a class="nd-chip" href="https://www.example.com/compliance/" target="_blank" rel="noopener noreferrer"><span class="nd-chip-a">${a}</span><span class="nd-chip-b">${b}</span></a>`).join("")}</div>
    <div class="nd-doclist"><div class="nd-label">SECURITY AND LEGAL DOCUMENTS</div>${SECURITY_LINKS.filter((l) => isPublicLinkUrl(l.url)).map((l) => `<a class="nd-doc" href="${l.url}" target="_blank" rel="noopener noreferrer"><span class="nd-doc-t">${escapeHtml(l.label)}</span><span class="nd-doc-u">${wbrUrl(l.url)}</span></a>`).join("")}<div class="nd-doc-end"></div></div>
  </section>`;

  const teamBlock = team.length ? `
  <section class="nd-sec">
    <h2 class="nd-h2">Your Team</h2>
    <div class="nd-team">
      ${team.map((m, i) => { const given = s(m.photo); const bundled = /^\/team\/[a-z0-9-]+\.jpg$/.test(given) ? given : teamHeadshotPath(s(m.name)); const photoSrc = bundled || (given ? img(given) : ""); const [bgc, fg] = TINTS[i % TINTS.length]; return `<div class="nd-member">${photoSrc ? `<img class="nd-avatar" src="${photoSrc}" alt="Headshot of ${escapeHtml(s(m.name))}" decoding="async">` : `<div class="nd-avatar nd-initials" role="img" aria-label="Headshot of ${escapeHtml(s(m.name))}" style="background:${bgc};color:${fg}">${escapeHtml(initials(s(m.name)))}</div>`}<div class="nd-label">${escapeHtml(teamCard(m).department.toUpperCase())}</div><div class="nd-member-name">${escapeHtml(s(m.name))}</div>${teamCard(m).title ? `<div class="nd-member-detail">${escapeHtml(teamCard(m).title)}</div>` : ""}</div>`; }).join("")}
    </div>
  </section>` : "";

  const aboutBlock = team.length ? renderAboutProof(about) : "";
  const carouselBlock = team.length ? renderLogoCarousel() : "";

  const termsBlock = team.length ? `
  <section class="nd-sec">
    <h2 class="nd-h2">Terms</h2>
    <div class="nd-terms">${terms.map((t) => `<div>${escapeHtml(t)}</div>`).join("")}</div>
    <p class="nd-terms-gov">This proposal is governed by the Acme Terms of Service at <a class="nd-raw-url" href="https://www.example.com/terms/" target="_blank" rel="noopener noreferrer">${wbrUrl("https://www.example.com/terms/")}</a> and the Privacy Policy at <a class="nd-raw-url" href="https://www.example.com/privacy/" target="_blank" rel="noopener noreferrer">${wbrUrl("https://www.example.com/privacy/")}</a>. Security documentation is listed in the <a href="#ps-security">Security and compliance</a> section above.</p>
  </section>` : "";

  const acceptBlock = `
  <section id="accept" class="nd-band nd-accept" aria-labelledby="accept-heading">
    <div class="nd-band-in">
      <div id="accept-form-wrap" ${accepted ? 'style="display:none"' : ""}>
        <h2 id="accept-heading" class="nd-h2">Accept this Proposal</h2>
        <p class="nd-accept-sub">Sign below and the acceptance is logged to both parties.${validThrough ? ` <span class="ps-accept-valid">${expired ? "Expired" : "Valid through"} ${escapeHtml(validThrough)}.</span>` : ""}</p>
        ${expired ? `<p class="ps-accept-preview">This proposal has expired. Contact <a href="mailto:${escapeHtml(accountLeadEmail)}">${escapeHtml(accountLead)}</a> for an updated proposal.</p>` : ""}
        ${isDraft ? `<p class="ps-accept-preview">Preview only. This form turns on when the proposal is published.</p>` : ""}
        <form id="proposal-accept-form" class="nd-form"${isDraft || expired ? ' data-preview="1"' : ""}>
          <label for="ps-name">Full name<input id="ps-name" name="signer_name" required maxlength="200" autocomplete="name"${dis}></label>
          <label for="ps-title"><span>Title <span class="nd-opt">(optional)</span></span><input id="ps-title" name="signer_title" maxlength="200" autocomplete="organization-title"${dis}></label>
          <label for="ps-email">Email<input id="ps-email" name="signer_email" type="email" required maxlength="254" autocomplete="email"${dis}></label>
          <label for="ps-po"><span>PO number <span class="nd-opt">(optional)</span></span><input id="ps-po" name="po_number" maxlength="100"${dis}></label>
          <label for="ps-legal"><span>Company legal name <span class="nd-opt">(optional)</span></span><input id="ps-legal" name="company_legal_name" maxlength="200" autocomplete="organization" placeholder="As it should appear on the invoice"${dis}></label>
          <label for="ps-billing"><span>Billing contact email <span class="nd-opt">(optional)</span></span><input id="ps-billing" name="billing_email" type="email" maxlength="254"${dis}></label>
          <label for="ps-sig" class="nd-full">Signature<input id="ps-sig" name="signer_signature" required maxlength="200" placeholder="Type your full name to sign" class="nd-sig-input"${dis}></label>
          <label class="nd-consent nd-full"><input type="checkbox" name="consent" required${dis}><span>${escapeHtml(ACCEPT_CONSENT_TEXT)}</span></label>
          <div class="nd-full"><button type="submit" id="accept-btn" class="nd-btn nd-btn-lg"${dis}>Accept proposal</button></div>
        </form>
        <p class="nd-fine">By clicking Accept, you agree to the terms in this proposal and authorize Acme, Inc. to begin the engagement.</p>
        <p class="nd-fine">Questions? Contact ${escapeHtml(accountLead)} at <a href="mailto:${escapeHtml(accountLeadEmail)}">${escapeHtml(accountLeadEmail)}</a></p>
      </div>
      <div id="accept-loading" style="display:none" class="ps-accept-state" role="status" aria-live="polite"><div class="ps-spinner"></div><p>Submitting your acceptance...</p></div>
      <div id="accept-success" style="display:none" class="ps-accept-state" role="status" aria-live="polite"><div class="ps-check">&#10003;</div><h2>Thank You</h2><p id="accept-success-msg"></p><p class="ps-accept-next">Your account lead, ${escapeHtml(accountLead)}, will reach out within one business day to schedule kickoff and confirm next steps.</p><p class="ps-accept-note"><a class="nd-btn" id="accept-signed-link" href="${signedHref}" target="_blank" rel="noopener">View and save your signed copy</a></p><p class="ps-accept-note">Your account lead has been notified. Keep the signed copy for your records.</p></div>
      <div id="accept-already" class="ps-accept-state" role="status" ${accepted ? "" : 'style="display:none"'}><div class="ps-check">&#10003;</div><h2>Proposal Accepted</h2><p id="accept-already-msg">This proposal has been accepted. We're excited to get started.</p><p class="ps-accept-next">Your account lead, ${escapeHtml(accountLead)}, will be in touch shortly to begin onboarding.</p><p class="ps-accept-note"><a href="${signedHref}" target="_blank" rel="noopener">View the signed copy</a></p><p class="ps-accept-note">If you need assistance, contact <a href="mailto:${escapeHtml(accountLeadEmail)}">${escapeHtml(accountLeadEmail)}</a>.</p></div>
    </div>
  </section>`;

  const contactBlock = `
  <section class="nd-final">
    ${canAccept ? `<a class="nd-btn nd-btn-lg" href="#accept">Accept Proposal</a>${validThrough ? `<p class="nd-fine">${expired ? "Expired" : "Valid through"} ${escapeHtml(validThrough)}</p>` : ""}` : ""}
    <p class="nd-fine">Questions? Contact ${escapeHtml(accountLead)} at <a href="mailto:${escapeHtml(accountLeadEmail)}">${escapeHtml(accountLeadEmail)}</a> &middot; Acme, Inc. &middot; <a href="https://www.example.com">www.example.com</a></p>
  </section>`;

  const script = `(function(){
    // Safety net for the no-broken-words rule: any element whose own text is wider than its box
    // (one long word) shrinks its font until the word fits on one line, down to half size.
    function ndFit(){
      var els=document.querySelectorAll('.nd-page *');
      for(var i=0;i<els.length;i++){var el=els[i];if(el.dataset.ndFit){el.style.fontSize='';delete el.dataset.ndFit;}}
      for(var j=0;j<els.length;j++){var e=els[j];
        if(!e.clientWidth||e.closest('.ps-marquee,.ps-logo-carousel,[aria-hidden="true"]'))continue;
        var own=false;for(var k=0;k<e.childNodes.length;k++){var n=e.childNodes[k];if(n.nodeType===3&&n.textContent.trim()){own=true;break;}}
        if(!own||e.scrollWidth<=e.clientWidth+1)continue;
        var start=parseFloat(getComputedStyle(e).fontSize),fs=start;
        while(e.scrollWidth>e.clientWidth+1&&fs>start*0.5){fs=fs*0.94;e.style.fontSize=fs+'px';e.dataset.ndFit='1';}
      }
    }
    window.ndFit=ndFit;
    if(document.fonts&&document.fonts.ready)document.fonts.ready.then(ndFit);else ndFit();
    var fitT;window.addEventListener('resize',function(){clearTimeout(fitT);fitT=setTimeout(ndFit,120);});
    var reduce=window.matchMedia&&window.matchMedia('(prefers-reduced-motion:reduce)').matches;
    var reveals=document.querySelectorAll('.ps-reveal');
    if(reduce||!('IntersectionObserver' in window)){reveals.forEach(function(el){el.classList.add('ps-in');});}
    else{var io=new IntersectionObserver(function(entries){entries.forEach(function(en){if(en.isIntersecting){en.target.classList.add('ps-in');io.unobserve(en.target);}});},{rootMargin:'0px 0px -8% 0px',threshold:0.08});reveals.forEach(function(el){io.observe(el);});}
    var btn=document.getElementById('accept-btn');
    var form=document.getElementById('proposal-accept-form');
    var pb=document.getElementById('ps-print');if(pb)pb.addEventListener('click',function(){window.print();});
    var np=document.getElementById('ps-nav-pdf');if(np)np.addEventListener('click',function(){var t=document.title;var n=np.getAttribute('data-pdf-name');if(n)document.title=n;var restore=function(){document.title=t;window.removeEventListener('afterprint',restore);};window.addEventListener('afterprint',restore);window.print();setTimeout(restore,1000);});
    function fitSet(item,open){item.classList.toggle('ps-open',open);var b=item.querySelector('.ps-fit-toggle');if(b)b.setAttribute('aria-expanded',open?'true':'false');}
    document.querySelectorAll('.ps-fit-toggle').forEach(function(b){b.addEventListener('click',function(){var it=b.closest('.ps-fit-item');fitSet(it,!it.classList.contains('ps-open'));});});
    function fitHash(){var h=decodeURIComponent((location.hash||'').slice(1));if(!h)return;var el=document.getElementById(h);var it=el&&el.closest('.ps-fit-item');if(!it)return;fitSet(it,true);var sec=it.closest('.ps-reveal');if(sec)sec.classList.add('ps-in');it.scrollIntoView({block:'start',behavior:reduce?'auto':'smooth'});var b=it.querySelector('.ps-fit-toggle');if(b)b.focus({preventScroll:true});}
    fitHash();window.addEventListener('hashchange',fitHash);
    window.addEventListener('beforeprint',function(){document.documentElement.classList.add('ps-printing');});window.addEventListener('afterprint',function(){document.documentElement.classList.remove('ps-printing');});
    if(!form||form.dataset.preview)return;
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
        if(r.ok&&j.already_accepted){document.getElementById('accept-already').style.display='block';}
        else if(r.ok){if(j.signed_url){document.getElementById('accept-signed-link').href=j.signed_url;}document.getElementById('accept-success').style.display='block';document.getElementById('accept-success-msg').textContent="We're excited to partner with ${escapeJs(company_name)}.";}
        else if(j.error==='proposal_not_published'||r.status===409){document.getElementById('accept-already').style.display='block';}
        else{throw new Error(j.message||j.error||'failed');}
      }catch(err){
        document.getElementById('accept-loading').style.display='none';
        document.getElementById('accept-form-wrap').style.display='block';
        btn.disabled=false;btn.textContent='Try Again';
        alert((err&&err.message&&err.message!=='failed'?err.message+' ':'')+'Please try again or contact ${escapeJs(accountLeadEmail)}.');
      }
    });
  })();`;

  const ac = view.acceptance || {};
  const acv = (k: string) => escapeHtml(ac[k] == null ? "" : String(ac[k]));
  const certBlock = isSigned ? `
  <section class="ps-section ps-cert" aria-labelledby="cert-heading">
    <div class="ps-narrow">
      ${view.pdf ? `<div class="pdf-cert-head"><div><div class="pdf-cert-kicker">Certificate of acceptance</div><h2 id="cert-heading" class="ps-h2-left">Signed acceptance</h2></div><div class="pdf-seal-round" aria-hidden="true"><span>&#10003;</span>Signed</div></div>` : `<h2 id="cert-heading" class="ps-h2-left">Signed acceptance</h2>`}
      <p class="ps-cert-sig">${acv("signer_signature")}</p>
      <p class="ps-cert-sigcap"><strong>${acv("signer_name")}</strong>${ac.signer_title ? `, ${acv("signer_title")}` : ""}<br>for ${escapeHtml(company_name)}</p>
      <table class="ps-cert-table"><tbody>
        <tr><th>Signed by</th><td>${acv("signer_name")}${ac.signer_title ? `, ${acv("signer_title")}` : ""}</td></tr>
        <tr><th>Email</th><td>${acv("signer_email")}</td></tr>
        <tr><th>Organization</th><td>${ac.company_legal_name ? acv("company_legal_name") : escapeHtml(company_name)}</td></tr>
        ${ac.po_number ? `<tr><th>PO number</th><td>${acv("po_number")}</td></tr>` : ""}
        ${ac.billing_email ? `<tr><th>Billing contact</th><td>${acv("billing_email")}</td></tr>` : ""}
        <tr><th>Provider</th><td>Acme, Inc., 123 Example Street, Suite 100, San Francisco, CA 94105</td></tr>
        <tr><th>Accepted at</th><td>${acv("accepted_at")} (UTC)</td></tr>
        <tr><th>Consent</th><td>${acv("consent_text")}</td></tr>
        <tr><th>IP address</th><td>${acv("ip")}${ac.country ? ` (${acv("country")})` : ""}</td></tr>
        <tr><th>Proposal</th><td>Version ${acv("proposal_version")}, ID <span class="ps-cert-hash">${escapeHtml(proposal_id).replace(/_/, "_<wbr>")}</span></td></tr>
        <tr><th>Content fingerprint</th><td class="ps-cert-hash">SHA-256 ${acv("content_sha256").replace(/(.{8})(?=.)/g, "$1<wbr>")}</td></tr>
      </tbody></table>
      <p class="ps-cert-note">Electronically signed under the U.S. ESIGN Act. Acme, Inc. keeps the audit record of this acceptance.</p>
    </div>
  </section>` : "";
  // Designed PDF. Only the server-side
  // signed PDF (/signed?pdf=1) uses it: a full-bleed cover, running header and footer, numbered sections
  // and a certificate page. The web page and the browser's own Save as PDF are unchanged.
  const signedOn = (() => { const t = Date.parse(String(ac.accepted_at || "")); return Number.isNaN(t) ? "" : new Date(t).toLocaleDateString("en-US", { timeZone: "America/New_York", month: "long", day: "numeric", year: "numeric" }); })();
  const signerLine = `${ac.signer_name ? String(ac.signer_name) : ""}${ac.signer_title ? `, ${String(ac.signer_title)}` : ""}`;
  const pdfCover = view.pdf ? `
  <section class="pdf-cover" aria-label="Cover">
    <div class="pdf-cover-top"><img class="pdf-ps-logo" src="${BRAND_LOGO_DATA_URI}" alt="Acme">${customerLogoSrc ? `<span class="pdf-x" aria-hidden="true">&times;</span><img class="pdf-cust-logo" src="${escapeHtml(customerLogoSrc)}" alt="${escapeHtml(company_name)} logo">` : ""}</div>
    <div class="pdf-cover-body">
      <div class="pdf-kicker">Proposal for</div>
      <h1 class="pdf-title" style="--lw:${longestWordEm(company_name)}">${escapeHtml(company_name)}</h1>
      <p class="pdf-sub">Prepared by Acme, Inc.${proposalDate ? ` &middot; ${escapeHtml(proposalDate)}` : ""}</p>
      <div class="pdf-cover-art"><img src="${escapeHtml(img(heroName))}" alt="" onerror="this.style.display='none'"></div>
    </div>
    <div class="pdf-cover-band">
      <div class="pdf-seal"><span class="pdf-seal-tick" aria-hidden="true">&#10003;</span><div><div class="pdf-seal-k">Signed${signedOn ? ` ${escapeHtml(signedOn)}` : ""}</div><div class="pdf-seal-v">${escapeHtml(signerLine)}${signerLine ? " for " : ""}${escapeHtml(company_name)}</div></div></div>
      <div class="pdf-meta">
        <div><div class="pdf-meta-k">Prepared for</div><div class="pdf-meta-v">${escapeHtml(preparedFor)}</div></div>
        <div><div class="pdf-meta-k">Account lead</div><div class="pdf-meta-v">${escapeHtml(accountLead)}<br>${escapeHtml(accountLeadEmail)}</div></div>
        ${proposalDate ? `<div><div class="pdf-meta-k">Proposal date</div><div class="pdf-meta-v">${escapeHtml(proposalDate)}</div></div>` : ""}
        <div><div class="pdf-meta-k">Proposal ID</div><div class="pdf-meta-v">${escapeHtml(proposal_id).replace(/_/, "_<wbr>")}</div></div>
      </div>
    </div>
  </section>` : "";
  const pdfStyle = view.pdf ? `<style media="print">${pdfCss(company_name, proposal_id, signedOn)}</style>` : "";
  const printBar = isSigned ? `<div class="ps-printbar"><span>Signed copy for ${escapeHtml(company_name)}</span><button type="button" id="ps-print" class="ps-btn ps-btn-sm">Save as PDF</button></div>` : "";
  // Full-width bands: each section is its own full-width band with an inner column.
  const bx = (html: string, pad: string, width: string) => html && html.trim() && !/^<span id="[a-z-]+"><\/span>$/.test(html.trim()) ? `<div class="nd-bx nd-bx-${pad.split(" ")[0]}${pad.includes("nd-bx-alt") ? " nd-bx-alt" : ""}"><div class="nd-bx-in nd-bx-${width}">${html}</div></div>` : html;
  return `<html lang="en"${view.pdf ? ` class="ps-pdf"` : ""}><head><meta charset="utf-8"><meta name="robots" content="noindex,nofollow"><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="preload" href="/font/inter.woff2" as="font" type="font/woff2" crossorigin><link rel="preload" href="/font/signature.woff2" as="font" type="font/woff2" crossorigin><title>Proposal for ${escapeHtml(company_name)}</title>${FAVICON_LINKS}${shareMeta(view)}<script>document.documentElement.classList.add('ps-js')</script><style>${css()}</style><style media="print">@page{@bottom-left{content:"Acme  |  Proposal for ${cssString(company_name)}"}}@page:first{@bottom-left{content:""}@bottom-right{content:""}}</style>${pdfStyle}</head><body>${printBar}${isSigned ? "" : `<a class="ps-skip" href="#accept">Skip to accept</a>`}<div id="ps-main" class="nd-page">${view.pdf ? pdfCover : `${navBlock}${heroBlock}`}${letterBlock}<main class="nd-main">${bx(execBlock, "p104", "w1040")}${bx(badgeStripBlock, "p48", "w1040")}${bx(challengesBlock, "p72", "w1040")}${bx(solutionBlock, "p72", "w1040")}${bx(whyBlock, "p72", "w1040")}${bx(logoWallBlock, "p48", "w1040")}${bx(testimonialBlock, "p48", "w1040")}${bx(businessCaseBlock, "p104 nd-bx-alt", "w1200")}${bx(rolloutBlock, "p104", "w1200")}${bx(investmentBlock, "p72", "w880")}</main>${isSigned ? "" : acceptBlock}<main class="nd-main nd-main-2">${bx(teamBlock, "p104", "w1040")}${bx(aboutBlock, "p104 nd-bx-alt", "w1200")}${carouselBlock}${bx(securityBlock, "p104", "w760")}${bx(termsBlock, "p48", "w760")}${isSigned ? bx(certBlock, "p48", "w760") : ""}${bx(contactBlock, "pcta", "w760")}</main></div><script>${script}</script></body></html>`;
}

// New design template icon tiles. Four soft tints, line icons. Each section
// follows the design's own icon order; an agent item can name an icon with "icon".
const TINTS: [string, string][] = [["#EBF4FB", "#3970A5"], ["#EEF9F5", "#50987C"], ["#F0ECFC", "#5238AF"], ["#FFF4E8", "#BF6E13"]];
const ICONS: Record<string, string> = {
  layers: "M12 3l9 5-9 5-9-5 9-5zM3 13l9 5 9-5",
  "doc-check": "M6 3h8l4 4v14H6zM14 3v4h4M9 14l2 2 4-4",
  sliders: "M4 7h10M18 7h2M4 17h4M12 17h8M16 5v4M10 15v4",
  branch: "M6 3v12M6 21a3 3 0 1 1 0-6 3 3 0 0 1 0 6zM18 9a3 3 0 1 1 0-6 3 3 0 0 1 0 6zM18 9c0 6-12 3-12 6",
  shield: "M12 3l7 3v6c0 4.5-3 7.5-7 9-4-1.5-7-4.5-7-9V6l7-3zM9 12l2 2 4-4",
  pencil: "M15 4l5 5L9 20H4v-5L15 4z",
  grid: "M4 4h7v7H4zM13 4h7v7h-7zM4 13h7v7H4zM13 13h7v7h-7z",
  "user-plus": "M9 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM2 21c0-4 3-6 7-6s7 2 7 6M19 8v6M16 11h6",
  lock: "M6 11h12v10H6zM8 11V7a4 4 0 0 1 8 0v4",
  board: "M3 4h18M5 4v11h14V4M12 15v5M8 20h8",
  edit: "M4 20h4L19 9l-4-4L4 16v4z",
  play: "M8 5v14l11-7z",
  clipboard: "M9 3h6v4H9zM15 5h3v16H6V5h3M9 13l2 2 4-4",
  rocket: "M5 15c-1 2-1 4-1 4s2 0 4-1M9 15l-3-3c2-6 7-9 14-9 0 7-3 12-9 14l-2-2zM15 9h.01",
  sparkle: "M12 3l2 6 6 2-6 2-2 6-2-6-6-2 6-2z"
};
const ICON_SETS: Record<string, [string, number][]> = {
  challenges: [["layers", 0], ["doc-check", 1], ["sliders", 2]],
  why: [["branch", 3], ["shield", 0], ["pencil", 1], ["grid", 2], ["user-plus", 3], ["lock", 0]],
  rollout: [["board", 0], ["edit", 1], ["play", 2], ["clipboard", 3], ["rocket", 0], ["sparkle", 1]]
};
function iconTile(set: string, i: number, named = "", small = false): string {
  const list = ICON_SETS[set] || ICON_SETS.why;
  const [name, tint] = list[i % list.length];
  const path = ICONS[named] || ICONS[name];
  const [bg, fg] = TINTS[(tint + Math.floor(i / list.length)) % TINTS.length];
  return `<div class="nd-tile${small ? " nd-tile-sm" : ""}" aria-hidden="true" style="background:${bg}"><svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="${fg}" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="${path}"/></svg></div>`;
}
// Sample badges: list only the certifications you actually hold.
const SECURITY_CHIPS: [string, string][] = [["SOC 2", "Type II"], ["ISO 27001", "2022"], ["HIPAA", "Compliant"], ["GDPR", "Compliant"]];

const STANDARD_WHY: Record<string, unknown>[] = [
  { title: "Built for repeatable processes", desc: "Acme is designed for work that has to run the same way every time. Each run follows the same steps, with an owner and a due date on every task." },
  { title: "No-code building", desc: "Your Admins and Builders change workflows themselves, without engineering help. Updates reach every new run as soon as they are published." },
  { title: "Approvals and audit trail built in", desc: "Approvals happen inside the workflow, not in email. Every task, field change and approval is time-stamped and attributed." },
  { title: "Works with your tools", desc: "Acme connects to the systems your team already uses, so work does not live in one more silo." },
  { title: "Security you can review", desc: "Acme runs a documented security program with independent audits. Reports are available under NDA." },
  { title: "A proven rollout", desc: "Operations teams run recurring work on Acme every day. Your rollout follows a plan we have run many times." }
];
function padWhy(items: Record<string, unknown>[]): Record<string, unknown>[] {
  const seen = new Set(items.map((w) => s(w.title).toLowerCase()));
  const out = [...items];
  for (const w of STANDARD_WHY) { if (out.length >= 6) break; if (!seen.has(s(w.title).toLowerCase())) out.push(w); }
  return out.slice(0, 6);
}
const DEFAULT_SECURITY_PARAGRAPHS = [
  "Acme runs a documented security program with independent audits.",
  "Reports are available under NDA on request. The documents below cover our security program, legal terms and data handling."
];
// RAW URLS: the visible text of every security and legal link is
// the full URL itself, so a printed or PDF copy shows the address. No descriptive link text.
const SECURITY_LINKS = [
  { label: "Security at Acme", url: "https://www.example.com/security/" },
  { label: "Compliance and certifications", url: "https://www.example.com/compliance/" },
  { label: "Terms of Service", url: "https://www.example.com/terms/" },
  { label: "Privacy Policy", url: "https://www.example.com/privacy/" },
  { label: "Cookie Policy", url: "https://www.example.com/cookie-policy/" }
];
// ABOUT ACME = SOCIAL PROOF.
// Every item below must be public and verifiable against its source: review ratings, customer counts,
// case studies and quotes on your own public pages. The values shipped here are fictional samples:
// replace them with your own. The agent only picks ids; it never writes proof text, so no unverified
// or non-public claim can reach a proposal.
const BRAND_SITE_IMG = "";
const ABOUT_STATS = [
  { value: "4.8/5", label: "average review rating", url: "https://www.example.com/reviews/" },
  { value: "Hundreds", label: "of teams use Acme", url: "https://www.example.com/customers/" },
  { value: "24/7", label: "support", url: "" }
];
type CaseStudy = { company: string; industry: string; stat: string; statLabel: string; summary: string; quote?: string; name?: string; title?: string; url: string };
// The social proof library lives in social-proof-library.json (read by the agent
// through proposal_match_social_proof). Public items only, each verified against its example.com page.
type ProofItem = { id: string; type: string; public: boolean; url: string; company: string; label: string; industry: string; sub_industries: string[]; size: string; region: string; departments: string[]; workflow_types: string[]; integrations: string[]; regulatory: string[]; stat: string; stat_label: string; summary: string; quote?: string; quote_name?: string; quote_title?: string };
const PROOF_ITEMS: ProofItem[] = (SOCIAL_PROOF_LIBRARY.items as ProofItem[]).filter((it) => it.public === true && isPublicLinkUrl(it.url));
const CASE_STUDIES: Record<string, CaseStudy> = Object.fromEntries(PROOF_ITEMS.map((it) => [it.id, { company: it.company, industry: it.label, stat: it.stat, statLabel: it.stat_label, summary: it.summary, quote: it.quote, name: it.quote_name, title: it.quote_title, url: it.url }]));
const ABOUT_DEFAULT_CASES = ["harborview-health", "northbeam-financial", "ridgeline-manufacturing"];
// Customer logo carousel: the sample wordmarks from case-logos.ts. Replace with your own customer logos
// as [name, image src, width in px].
const HOME_LOGO_CAROUSEL: [string, string, number][] = Object.values(CASE_LOGOS).map((l) => [l.alt.replace(/ logo$/, ""), l.src, 170]);
function renderLogoCarousel(): string {
  const group = (hidden: boolean) => `<div class="ps-marquee-group"${hidden ? ' aria-hidden="true"' : ""}>${HOME_LOGO_CAROUSEL.map(([name, file, w]) => `<div class="ps-marquee-item"><img src="${BRAND_SITE_IMG}${file}" alt="${hidden ? "" : `${escapeHtml(name)} logo`}" style="width:${w}px" loading="eager" decoding="async"></div>`).join("")}</div>`;
  return `
  <section class="ps-logo-carousel" aria-label="Customer logos">
    <p class="ps-logo-carousel-label">Trusted by teams that need their processes done right</p>
    <div class="ps-marquee">${group(false)}${group(true)}</div>
  </section>`;
}
const DEFAULT_ABOUT_INTRO = "Teams in regulated, high-stakes work rely on Acme to run processes that have to be right every time.";

// Social proof matching: "Case studies and social proof should be picked and mapped to be as
// closely aligned to the customer as we can." Rank: industry first, then use case and workflow, then department,
// regulatory, integrations, size and region. Always return 3 matches with logos. With no exact industry match, the
// closest adjacent industries are used and the result says so.
const norm = (v: unknown): string => String(v ?? "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
const words = (v: string): string[] => norm(v).split(" ").filter((w) => w.length > 3);
function matchSocialProof(args: Record<string, unknown>): Record<string, unknown> {
  const arr = (v: unknown): string[] => Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && !!x.trim()) : typeof v === "string" && v.trim() ? [v] : [];
  const industry = norm(args.industry).replace(/ /g, "_");
  const sub = norm(args.sub_industry);
  const lib = SOCIAL_PROOF_LIBRARY as unknown as { adjacent_industries: Record<string, string[]>; workflow_type_synonyms: Record<string, string[]> };
  const adjacent = lib.adjacent_industries[industry] || [];
  const coreWf = new Set<string>(arr(args.workflow_types).map((x) => norm(x).replace(/ /g, "_")));
  const wantWf = new Set<string>(coreWf);
  for (const w of coreWf) for (const syn of lib.workflow_type_synonyms[w] || []) wantWf.add(syn);
  const useWords = new Set(arr(args.use_cases).flatMap(words));
  const deps = arr(args.departments).map(norm);
  const regs = arr(args.regulatory).map(norm);
  const ints = arr(args.integrations).map(norm);
  const size = norm(args.size); const region = norm(args.region);
  const limit = Math.min(10, Math.max(1, Number(args.limit) || 5));
  const scored = PROOF_ITEMS.map((it) => {
    let score = 0; const why: string[] = [];
    const subHit = sub && it.sub_industries.some((x) => norm(x).includes(sub) || sub.includes(norm(x)));
    if (it.industry === industry) { score += 40; why.push(`same industry (${it.industry.replace(/_/g, " ")})`); }
    else if (adjacent.includes(it.industry)) { score += 18 - adjacent.indexOf(it.industry) * 2; why.push(`adjacent industry (${it.industry.replace(/_/g, " ")})`); }
    if (subHit) { score += 15; why.push("sub-industry match"); }
    const wfHits = it.workflow_types.filter((w) => wantWf.has(w));
    if (wfHits.length) { score += Math.min(36, wfHits.reduce((n, w) => n + (coreWf.has(w) ? 14 : 6), 0)); why.push(`workflow: ${wfHits.join(", ").replace(/_/g, " ")}`); }
    const text = norm([it.summary, it.label, ...it.workflow_types, ...it.sub_industries].join(" "));
    const useHits = [...useWords].filter((w) => text.includes(w));
    if (useHits.length) { score += Math.min(15, useHits.length * 5); why.push(`use case words: ${useHits.slice(0, 4).join(", ")}`); }
    const depHits = it.departments.filter((d) => deps.some((x) => x && (norm(d).includes(x) || x.includes(norm(d)))));
    if (depHits.length) { score += 6; why.push(`department: ${depHits.join(", ")}`); }
    const regHits = it.regulatory.filter((r) => regs.some((x) => x && (norm(r).includes(x) || x.includes(norm(r)))));
    if (regHits.length) { score += 8; why.push(`regulatory: ${regHits.join(", ")}`); }
    else if (regs.length && it.regulatory.length) { score += 3; why.push("regulated or audited environment"); }
    const intHits = it.integrations.filter((i) => ints.some((x) => x && norm(i).includes(x)));
    if (intHits.length) { score += 4; why.push(`integration: ${intHits.join(", ")}`); }
    if (size && it.size === size) { score += 3; why.push(`similar size (${it.size})`); }
    if (region && norm(it.region).includes(region)) { score += 2; why.push(`region (${it.region})`); }
    if (it.quote) score += 2;
    if (it.stat) score += 1;
    return { id: it.id, company: it.company, industry: it.industry, label: it.label, score, why, stat: it.stat ? `${it.stat} ${it.stat_label}` : "", summary: it.summary, url: it.url, has_quote: !!it.quote, has_logo: !!CASE_LOGOS[it.id] };
  }).filter((r) => r.score > 3).sort((a, b) => b.score - a.score);
  const top = scored.slice(0, limit);
  const exact = PROOF_ITEMS.some((it) => it.industry === industry && (!sub || it.sub_industries.some((x) => norm(x).includes(sub) || sub.includes(norm(x)))));
  return {
    matches: top,
    recommended_ids: [...scored.filter((r) => r.has_logo), ...ABOUT_DEFAULT_CASES.map((id) => ({ id, has_logo: !!CASE_LOGOS[id] }))].map((r) => r.id).filter((id, i, a) => a.indexOf(id) === i).slice(0, 3),
    logo_gaps: LOGO_GAPS,
    industry_note: exact ? "" : `No public case study matches ${sub || industry || "this industry"} exactly. These are the closest adjacent industries and use cases; say so to the rep.`,
    rule: "Always exactly 3 case studies, each with its official logo. Use recommended_ids: the 3 best matches that have a built-in logo. Pick a has_logo false item only if it is a far better fit, and then set about.case_logos to the official file on the company's own site, or the proposal cannot publish. logo_gaps lists items with no public logo. Write one case_fit line per pick naming the customer's own pain it answers. Never add numbers or claims.",
    library_size: PROOF_ITEMS.length
  };
}

function renderAboutProof(about: Record<string, unknown>): string {
  const picked = strArr(about.case_studies).map((id) => id.trim().toLowerCase()).filter((id, i, a) => CASE_STUDIES[id] && a.indexOf(id) === i).slice(0, 3);
  const caseIds = picked.length >= 3 ? picked : [...picked, ...ABOUT_DEFAULT_CASES.filter((id) => !picked.includes(id))].slice(0, 3);
  const intro = s(about.intro, DEFAULT_ABOUT_INTRO).slice(0, 200);
  const fitObj = objOf(about.case_fit);
  const fits: Record<string, string> = Object.fromEntries(Object.entries(fitObj).filter(([, v]) => typeof v === "string" && v.trim()).map(([k, v]) => [k.trim().toLowerCase(), String(v).trim().slice(0, 160)]));
  const link = (url: string, inner: string, cls: string) => url && isPublicLinkUrl(url) ? `<a class="${cls}" href="${url}" target="_blank" rel="noopener noreferrer">${inner}</a>` : `<div class="${cls}">${inner}</div>`;
  return `
  <section id="ps-about" class="nd-sec">
    <h2 class="nd-h2">${escapeHtml(s(about.heading, "About Acme"))}</h2>
    <p class="nd-sub">${escapeHtml(intro)}</p>
    <div class="nd-stats">
      ${ABOUT_STATS.map((st) => link(st.url, `<span class="nd-stat-num">${escapeHtml(st.value)}</span><span class="nd-stat-label">${escapeHtml(st.label)}</span>`, "nd-stat")).join("")}
    </div>
    <h3 class="nd-h3 nd-about-kicker">Results from teams like yours</h3>
    <div class="nd-cases">
      ${caseIds.map((id) => { const c = CASE_STUDIES[id]; const lg = caseLogoFor(id, about); const anyLogo = caseIds.some((x) => caseLogoFor(x, about)); return `<article class="nd-case">
        ${lg ? `<img class="nd-case-logo${lg.wide ? " nd-case-logo-wide" : ""}${lg.dark ? " nd-case-logo-dark" : ""}" src="${escapeHtml(lg.src)}" alt="${escapeHtml(lg.alt)}" loading="lazy" decoding="async" onerror="this.style.visibility='hidden'">` : anyLogo ? `<div class="nd-case-logo nd-case-logo-none" aria-hidden="true"></div>` : ""}
        <div class="nd-label">${escapeHtml(c.industry.toUpperCase())}</div>
        ${c.stat ? `<div class="nd-case-stat">${escapeHtml(c.stat)}</div><div class="nd-case-stat-label">${escapeHtml(c.statLabel)}</div>` : ""}
        <div class="nd-case-company">${escapeHtml(c.company)}</div>
        <p class="nd-case-summary">${escapeHtml(c.summary)}</p>
        ${fits[id] ? `<p class="nd-case-fit"><strong>Why it's relevant to you:</strong> ${escapeHtml(fits[id])}</p>` : ""}
        ${c.quote ? `<blockquote class="nd-case-quote">&ldquo;${escapeHtml(c.quote)}&rdquo;<cite>${escapeHtml(c.name || "")}${c.title ? `, ${escapeHtml(c.title)}` : ""}</cite></blockquote>` : ""}
        <a class="nd-case-link" href="${c.url}" target="_blank" rel="noopener noreferrer">Read the case study <span aria-hidden="true">&rarr;</span></a>
      </article>`; }).join("")}
    </div>
  </section>`;
}

// Customer Success team members who can be a proposal's Onboarding Specialist (sample data).
const CS_TEAM = ["Avery Chen", "Drew Kim", "Jamie Ortiz", "Robin Hayes"];
const DEFAULT_ONBOARDING_SPECIALIST = {
  name: "Avery Chen",
  department: "Customer Success",
  title: "Onboarding specialist"
};

// Team cards are exactly three lines: department in caps (CUSTOMER SUCCESS, SALES,
// LEADERSHIP), the name, then the role title in sentence case. No description sentence.
// Older drafts carry role ("Onboarding Specialist, Customer Success") and detail; derive from role only.
function sentenceCase(text: string): string {
  const words = text.trim().split(/\s+/).filter(Boolean);
  return words.map((w, i) => /^[A-Z0-9&]{2,}$/.test(w) ? w : i === 0 ? w.charAt(0).toUpperCase() + w.slice(1).toLowerCase() : w.toLowerCase()).join(" ");
}
function teamCard(m: Record<string, unknown>): { department: string; title: string } {
  const str = (v: unknown) => typeof v === "string" ? v.trim() : "";
  let department = str(m.department);
  let title = str(m.title);
  const role = str(m.role);
  if (role && (!department || !title)) {
    const comma = role.lastIndexOf(",");
    const roleTitle = comma > 0 ? role.slice(0, comma).trim() : role;
    const roleDept = comma > 0 ? role.slice(comma + 1).trim() : "";
    const guess = /onboarding|customer success|\bcsm\b/i.test(role) ? "Customer Success"
      : /executive sponsor|\bceo\b|\bcoo\b|\bcto\b|founder|president/i.test(role) ? "Leadership"
      : /sales|solutions|account|revenue/i.test(role) ? "Sales" : "";
    if (!department) department = roleDept || guess || roleTitle;
    if (!title) title = roleTitle === department ? "" : roleTitle;
  }
  return { department, title: title ? sentenceCase(title) : "" };
}

// Work addresses for people who can appear in a proposal Team section, matched by full name (sample data).
// A team member's own email field wins when it is a staff address.
const TEAM_EMAILS: Record<string, string> = {
  "alex morgan": "alex@example.com",
  "sam rivera": "sam@example.com",
  "jordan lee": "jordan@example.com",
  "casey nguyen": "casey@example.com",
  "avery chen": "avery@example.com",
  "drew kim": "drew@example.com",
  "jamie ortiz": "jamie@example.com",
  "robin hayes": "robin@example.com"
};
const STAFF_EMAIL = /^[^\s@]+@example\.com$/i;

function teamMemberEmail(m: Record<string, unknown>): string {
  const own = typeof m.email === "string" ? m.email.trim().toLowerCase() : "";
  if (STAFF_EMAIL.test(own)) return own;
  return TEAM_EMAILS[normalizeName(typeof m.name === "string" ? m.name : "")] || "";
}

// The Team section exactly as the page shows it (with the default Onboarding Specialist added when missing).
function acceptanceTeam(sections: Record<string, unknown>): { name: string; email: string | null; department: string; title: string }[] {
  const raw = Array.isArray(sections.team) ? (sections.team as unknown[]).filter((m) => m && typeof m === "object") as Record<string, unknown>[] : [];
  return withOnboardingSpecialist(raw).map((m) => ({
    name: typeof m.name === "string" ? m.name.trim() : "",
    email: teamMemberEmail(m) || null,
    ...teamCard(m)
  })).filter((m) => m.name);
}

// Every proposal's team includes a Customer Success Onboarding Specialist. If the agent left one out,
// add the default right after the rep (the first member).
function withOnboardingSpecialist(team: Record<string, unknown>[]): Record<string, unknown>[] {
  if (!team.length) return team;
  const csNames = CS_TEAM.map(normalizeName);
  const hasCs = team.some((m) => {
    const name = normalizeName(typeof m.name === "string" ? m.name : "");
    const role = [m.role, m.department, m.title].filter((x) => typeof x === "string").join(" ");
    return csNames.includes(name) || /onboarding|customer success/i.test(role);
  });
  if (hasCs) return team;
  return [team[0], { ...DEFAULT_ONBOARDING_SPECIALIST }, ...team.slice(1)];
}

function objOf(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function normalizeName(name: string): string {
  return name.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

// Returns the bundled headshot path for a Acme team member, matched by full name.
function teamHeadshotPath(name: string): string {
  const key = normalizeName(name);
  if (!key) return "";
  for (const [slug, entry] of Object.entries(TEAM_HEADSHOTS)) {
    if (normalizeName(entry.name) === key || slug.replace(/-/g, " ") === key) return `/team/${slug}.jpg`;
  }
  return "";
}

function getTeamHeadshot(slug: string): Response {
  const entry = TEAM_HEADSHOTS[slug];
  if (!entry) return new Response("not found", { status: 404 });
  const binary = atob(entry.jpg_b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new Response(bytes, {
    status: 200,
    headers: {
      "content-type": "image/jpeg",
      "cache-control": "public, max-age=86400",
      "x-robots-tag": "noindex, nofollow"
    }
  });
}

function initials(name: string): string {
  return name.split(/\s+/).filter(Boolean).slice(0, 2).map((p) => p[0]?.toUpperCase() || "").join("") || "PS";
}

function escapeJs(value: string): string {
  return value.replace(/[\\'"<>\n\r]/g, (c) => ({ "\\": "\\\\", "'": "\\'", "\"": "\\\"", "<": "\\u003c", ">": "\\u003e", "\n": "\\n", "\r": "" }[c] || c));
}

// ---- Share preview (Open Graph) image, 2026-11-10 ----

function ogSource(row: ProposalRow): OgSource {
  return { id: row.id, slug: row.slug, company_name: row.company_name, fields: JSON.parse(row.fields_json || "{}") };
}

async function shareInfo(env: Env, row: ProposalRow, pageUrl: string): Promise<{ image: string; page_url: string } | undefined> {
  try {
    return { image: ogImageUrl(env, row.id, await ogKey(env, ogSource(row))), page_url: pageUrl };
  } catch {
    return undefined;
  }
}

// Renders the share image for the proposal's current state and stores it. Never blocks the write it follows.
async function refreshOgImage(env: Env, proposalId: string): Promise<void> {
  try {
    const row = await env.DB.prepare("SELECT * FROM proposals WHERE id = ?").bind(proposalId).first<ProposalRow>();
    if (row && row.status !== "archived") await ensureOgImage(env, ogSource(row));
  } catch (error) {
    console.error("og_image_failed", proposalId, error instanceof Error ? error.message : String(error));
  }
}

async function getOgImage(env: Env, proposalId: string, key: string): Promise<Response> {
  const row = await env.DB.prepare("SELECT * FROM proposals WHERE id = ? AND status != 'archived'").bind(proposalId).first<ProposalRow>();
  if (!row) return new Response("not found", { status: 404 });
  const og = await ensureOgImage(env, ogSource(row));
  // An old key still gets the current image, but only the current key is cached for long.
  return pngResponse(og.bytes, og.key === key ? 31536000 : 300);
}

function shareMeta(view: ProposalView): string {
  if (!view.og) return "";
  const title = `Proposal for ${view.company_name}`;
  const date = s(view.fields.proposal_date, "");
  const desc = `Prepared by Acme, Inc. for ${view.company_name}${date ? `, ${date}` : ""}.`;
  const alt = `Acme proposal for ${view.company_name}`;
  const e = escapeHtml;
  return `<meta name="description" content="${e(desc)}"><meta property="og:type" content="website"><meta property="og:site_name" content="Acme"><meta property="og:title" content="${e(title)}"><meta property="og:description" content="${e(desc)}"><meta property="og:url" content="${e(view.og.page_url)}"><meta property="og:image" content="${e(view.og.image)}"><meta property="og:image:secure_url" content="${e(view.og.image)}"><meta property="og:image:type" content="image/png"><meta property="og:image:width" content="${OG_WIDTH}"><meta property="og:image:height" content="${OG_HEIGHT}"><meta property="og:image:alt" content="${e(alt)}"><meta name="twitter:card" content="summary_large_image"><meta name="twitter:title" content="${e(title)}"><meta name="twitter:description" content="${e(desc)}"><meta name="twitter:image" content="${e(view.og.image)}"><meta name="twitter:image:alt" content="${e(alt)}">`;
}

// Link preview bots (X, LinkedIn, Slack and others honor robots.txt) may read proposal pages and the share
// image so a shared link shows its card. Search engines stay blocked, and every page and image still
// carries noindex, so nothing is indexed.
const PREVIEW_BOTS = ["Twitterbot", "facebookexternalhit", "Facebot", "LinkedInBot", "Slackbot", "Slackbot-LinkExpanding", "Discordbot", "WhatsApp", "TelegramBot", "Applebot", "redditbot", "Pinterestbot", "SkypeUriPreview", "Microsoft Teams"];
const ROBOTS_TXT = `${PREVIEW_BOTS.map((b) => `User-agent: ${b}`).join("\n")}\nAllow: /p/\nAllow: /app/proposals/\nAllow: /og/\nAllow: /favicon\nAllow: /apple-touch-icon\nDisallow: /\n\nUser-agent: *\nDisallow: /\n`;

function appShell(env: Env): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="robots" content="noindex,nofollow"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Acme Proposals</title>${FAVICON_LINKS}<style>${css()}</style></head><body><main class="ps-main"><section class="ps-section"><div class="ps-narrow"><div class="ps-mark">Acme</div><h1 class="ps-h2-left" style="font-size:2.5rem">Proposal Generator API</h1><p class="ps-body">Use a teammate, Claude Code, or the MCP endpoint to create, edit, and publish branded proposals.</p><pre class="ps-pre">POST ${escapeHtml(env.APP_BASE_URL)}/api/proposals\nPATCH ${escapeHtml(env.APP_BASE_URL)}/api/proposals/:id\nPOST ${escapeHtml(env.APP_BASE_URL)}/api/proposals/:id/publish\nPOST ${escapeHtml(env.APP_BASE_URL)}/api/assets\nPOST ${escapeHtml(env.APP_BASE_URL)}/mcp</pre></div></section></main></body></html>`;
}

function notFoundPage(): string {
  return "<!doctype html><html><head><meta name=\"robots\" content=\"noindex,nofollow\"><title>Not found</title>" + FAVICON_LINKS + "</head><body style=\"font-family:Inter,Arial,sans-serif;color:#1E2B36;text-align:center;padding:80px\"><h1>Proposal not found</h1></body></html>";
}

// Safe content for a CSS string literal: no quotes, backslashes, angle brackets or line breaks.
function cssString(value: string): string {
  return value.replace(/[\\"<>\r\n]/g, " ").replace(/\s+/g, " ").trim().slice(0, 80);
}

// Inline **bold** in rep-written copy (the letter and executive summary), escaped first so nothing else becomes markup.
function inlineBold(text: string): string {
  return escapeHtml(text).replace(/\*\*([^*]+?)\*\*/g, "<strong>$1</strong>").replace(/\*\*/g, "");
}

// Print layer for the designed signed PDF. Loaded after the normal print stylesheet, so it wins.
function pdfCss(company: string, proposalId: string, signedOn: string): string {
  const c = cssString(company);
  const foot = cssString(`Proposal ID ${proposalId}${signedOn ? `  \u00B7  Signed ${signedOn}` : ""}`);
  return `
@page{size:letter;margin:20mm 16mm 17mm;
 @top-left{content:"ACME  \\D7  ${c.toUpperCase()}";font:700 7pt Inter,Arial,sans-serif;letter-spacing:.14em;color:#3970A5;vertical-align:bottom;padding-bottom:3.5mm;border-bottom:.6pt solid #C2CDD6}
 @top-center{content:"";border-bottom:.6pt solid #C2CDD6;vertical-align:bottom}
 @top-right{content:"SIGNED PROPOSAL";font:700 7pt Inter,Arial,sans-serif;letter-spacing:.14em;color:#5F7482;vertical-align:bottom;padding-bottom:3.5mm;border-bottom:.6pt solid #C2CDD6}
 @bottom-left{content:"${foot}";font:500 7pt Inter,Arial,sans-serif;color:#5F7482;vertical-align:top;padding-top:3mm}
 @bottom-center{content:""}
 @bottom-right{content:"Page " counter(page) " of " counter(pages);font:600 7pt Inter,Arial,sans-serif;color:#1E2B36;vertical-align:top;padding-top:3mm}}
@page:first{margin:0;@top-left{content:none;border:0}@top-center{content:none;border:0}@top-right{content:none;border:0}@bottom-left{content:none}@bottom-right{content:none}}
.ps-pdf body{font-size:10pt;line-height:1.5;color:#434F5C;counter-reset:pdfsec}
.pdf-cover{width:8.5in;height:11in;box-sizing:border-box;display:flex;flex-direction:column;break-after:page;page-break-after:always;overflow:hidden;position:relative;background:#fff}
.pdf-cover::before{content:"";position:absolute;left:0;top:0;bottom:0;width:7mm;background:linear-gradient(180deg,#2C98E3,#3970A5)}
.pdf-cover-top{display:flex;align-items:center;gap:12pt;padding:18mm 18mm 0 24mm}
.pdf-ps-logo{height:22pt;width:auto}
.pdf-cust-logo{height:24pt;width:auto;max-width:150pt;object-fit:contain}
.pdf-x{color:#C2CDD6;font-size:16pt;font-weight:300}
.pdf-cover-body{flex:1;display:flex;flex-direction:column;padding:22mm 18mm 0 24mm;container-type:inline-size;min-height:0}
.pdf-kicker{font:700 9pt Inter,Arial,sans-serif;letter-spacing:.2em;text-transform:uppercase;color:#2C98E3;margin-bottom:8pt;display:flex;align-items:center;gap:8pt}
.pdf-kicker::before{content:"";display:inline-block;width:28pt;height:2pt;background:#2C98E3}
.pdf-title{font:800 min(44pt,calc(100cqi / var(--lw,1))) Inter,Arial,sans-serif;line-height:1.05;letter-spacing:-.02em;color:#1E2B36;margin:0 0 10pt}
.pdf-sub{font-size:11.5pt;color:#5F7482;margin:0 0 10mm}
.pdf-cover-art{flex:1;min-height:0;display:flex;align-items:center;justify-content:center}
.pdf-cover-art img{max-width:100%;max-height:100%;object-fit:contain}
.pdf-cover-band{background:#1E2B36;color:#fff;padding:12mm 18mm 14mm 24mm;-webkit-print-color-adjust:exact;print-color-adjust:exact}
.pdf-seal{display:flex;align-items:center;gap:10pt;padding-bottom:9mm;margin-bottom:8mm;border-bottom:.6pt solid rgba(255,255,255,.22)}
.pdf-seal-tick{flex:none;width:26pt;height:26pt;border-radius:50%;background:#22A06B;color:#fff;display:flex;align-items:center;justify-content:center;font-size:14pt;font-weight:700}
.pdf-seal-k{font:700 8pt Inter,Arial,sans-serif;letter-spacing:.16em;text-transform:uppercase;color:#7FD1A8}
.pdf-seal-v{font-size:12pt;font-weight:600;color:#fff;margin-top:2pt}
.pdf-meta{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:12pt}
.pdf-meta-k{font:700 7pt Inter,Arial,sans-serif;letter-spacing:.16em;text-transform:uppercase;color:#8FB8DE;margin-bottom:4pt}
.pdf-meta-v{font-size:9pt;line-height:1.4;color:#fff}
.ps-pdf .nd-letter{break-before:auto!important}
.ps-pdf .nd-letter .nd-band-in{border-left:3pt solid #2C98E3;padding-left:16pt!important}
.ps-pdf .nd-main .nd-h2{font-size:19pt!important;color:#1E2B36;letter-spacing:-.01em;break-inside:avoid;break-after:avoid}
.ps-pdf .nd-label,.ps-pdf .nd-kicker,.ps-pdf .nd-sub{break-after:avoid}
.ps-pdf .nd-main .nd-h2::before{counter-increment:pdfsec;content:counter(pdfsec,decimal-leading-zero);display:block;width:26pt;font:700 8.5pt Inter,Arial,sans-serif;letter-spacing:.12em;color:#2C98E3;padding-bottom:4pt;margin-bottom:6pt;border-bottom:2pt solid #2C98E3}
.ps-pdf .nd-band,.ps-pdf .nd-bx{padding-top:18pt!important}
.ps-pdf .nd-exec-lede{font-size:13pt;line-height:1.45;color:#1E2B36}
.ps-pdf .nd-card,.ps-pdf .nd-case,.ps-pdf .nd-glance{border-radius:6pt}
.ps-pdf .nd-price thead th{background:#1E2B36!important;color:#fff!important}
.ps-pdf .nd-price tbody tr:nth-child(even) td{background:#F4F6F8}
.ps-pdf .ps-cert{break-before:auto!important;break-inside:avoid!important;border:.8pt solid #C2CDD6;border-top:6pt solid #3970A5;border-radius:6pt;padding:22pt 26pt 18pt!important;margin-top:4pt}
.pdf-cert-head{display:flex;justify-content:space-between;align-items:flex-start;gap:16pt;margin-bottom:6pt}
.pdf-cert-kicker{font:700 8pt Inter,Arial,sans-serif;letter-spacing:.18em;text-transform:uppercase;color:#2C98E3;margin-bottom:4pt}
.ps-pdf .ps-cert .ps-h2-left{font-size:22pt;margin:0;color:#1E2B36}
.pdf-seal-round{flex:none;width:64pt;height:64pt;border-radius:50%;border:2pt solid #22A06B;color:#22A06B;display:flex;flex-direction:column;align-items:center;justify-content:center;font:700 7.5pt Inter,Arial,sans-serif;letter-spacing:.16em;text-transform:uppercase}
.pdf-seal-round span{font-size:18pt;letter-spacing:0;line-height:1}
.ps-pdf .ps-cert-table{width:100%;border-collapse:collapse;font-size:8.5pt}
.ps-pdf .ps-cert-table th,.ps-pdf .ps-cert-table td{padding:6pt 8pt;border-bottom:.5pt solid #DEE4E8;vertical-align:top;text-align:left}
.ps-pdf .ps-cert-table th{width:30%;font-weight:600;color:#5F7482}
.ps-pdf .ps-cert-table tr:nth-child(odd) td,.ps-pdf .ps-cert-table tr:nth-child(odd) th{background:#F4F6F8}
.ps-pdf .ps-cert-note{font-size:8pt;color:#5F7482;margin-top:10pt}
`;
}

function css(): string {
  return `
@font-face{font-family:'Inter';font-style:normal;font-weight:400 700;font-display:swap;src:url('/font/inter.woff2') format('woff2')}
@font-face{font-family:'Proposal Signature';font-style:normal;font-weight:400;font-display:block;src:url('/font/signature.woff2') format('woff2')}
:root{--ink:#1E2B36;--body:#434F5C;--meta:#5F7482;--line:#DEE4E8;--line2:#C2CDD6;--grey:#F4F6F8;--blue:#3970A5;--sky:#2C98E3;--tint:#EBF4FB}
*{box-sizing:border-box}
/* A single word never wraps across two lines. Lines break only between words. */
*,*::before,*::after{overflow-wrap:normal!important;word-wrap:normal!important;word-break:normal!important;hyphens:none!important;-webkit-hyphens:none!important}
.nd-nw{white-space:nowrap}
html{scroll-behavior:smooth}
body{margin:0;background:#fff;font-family:Inter,-apple-system,BlinkMacSystemFont,Arial,sans-serif;color:var(--ink);line-height:1.6;-webkit-font-smoothing:antialiased}
input,button,select,textarea{font-family:Inter,Arial,sans-serif}
h1,h2,h3{font-family:Inter,Arial,sans-serif;color:var(--ink)}
a{color:var(--blue)}a:hover{color:var(--ink)}
a:focus-visible,button:focus-visible,input:focus-visible{outline:2px solid var(--sky);outline-offset:2px;border-radius:4px}
img{max-width:100%}
.ps-skip{position:absolute;left:-9999px;top:0;background:var(--blue);color:#fff;padding:.5rem 1rem;z-index:50;font-weight:600}
.ps-skip:focus{left:0}
/* Nav */
.nd-nav{border-bottom:1px solid #EEF0F2;padding:0 24px;position:sticky;top:0;z-index:40;background:rgba(255,255,255,.97);-webkit-backdrop-filter:saturate(1.4) blur(8px);backdrop-filter:saturate(1.4) blur(8px)}
.ps-printbar~#ps-main .nd-nav{position:static}
html{scroll-padding-top:88px}
.nd-nav-in{max-width:1040px;margin:0 auto;min-height:72px;display:flex;flex-wrap:wrap;gap:16px;align-items:center;justify-content:space-between}
.nd-lockup{display:flex;align-items:center;gap:14px}
.nd-ps-logo{width:150px;height:auto;display:block}
.nd-prospect-logo{height:28px;width:auto;max-width:180px;object-fit:contain;display:block}
.nd-x{color:#8E9EAC}
.nd-company{font-weight:700;font-size:18px}
.nd-nav-links{display:flex;flex-wrap:wrap;gap:24px;align-items:center;font-size:14px;font-weight:500}
.nd-nav-links a{color:var(--body);text-decoration:none}
.nd-nav-links a.nd-nav-accept{display:inline-flex;align-items:center;justify-content:center;background:var(--blue);color:#fff;font-weight:600;padding:0 18px;min-height:40px;border-radius:4px;line-height:1;transition:background .15s}
.nd-nav-links a.nd-nav-accept:hover{background:#2D5B88;color:#fff}
.nd-nav-links a.nd-nav-accept:focus-visible{outline:2px solid var(--sky);outline-offset:2px}
.nd-nav-pdf{display:inline-flex;align-items:center;justify-content:center;width:40px;height:40px;padding:0;border:1px solid #D5DADF;border-radius:4px;background:#fff;color:var(--body);cursor:pointer;transition:background .15s,color .15s,border-color .15s}
.nd-nav-pdf:hover{background:#F4F6F8;color:var(--blue);border-color:var(--blue)}
.nd-nav-pdf:focus-visible{outline:2px solid var(--sky);outline-offset:2px}
/* Hero */
.nd-hero{min-height:820px;padding:0 24px;display:flex;flex-direction:column;border-bottom:1px solid var(--line)}
.nd-hero-in{max-width:1040px;width:100%;margin:0 auto;flex:1 1 auto;display:flex;flex-wrap:wrap;gap:56px;align-items:center;padding:96px 0 80px}
.nd-hero-text{flex:1 1 440px;min-width:0;display:flex;flex-direction:column;gap:28px;container-type:inline-size}
.nd-hero-media{flex:1 1 440px;min-width:0}
.nd-hero-img{width:100%;height:auto;display:block;border-radius:4px}
.nd-kicker{display:flex;align-items:center;gap:14px;font-size:13px;letter-spacing:.16em;font-weight:600;color:var(--meta)}
.nd-kicker-line{display:block;width:32px;height:2px;background:var(--sky)}
.nd-h1{margin:0;font-size:min(96px,calc(100cqi / var(--lw,1)));line-height:.95;font-weight:700;letter-spacing:-.03em}
.nd-hero-sub{margin:0;color:var(--body);font-size:20px;line-height:1.5;max-width:440px}
.nd-hero-ctas{display:flex;flex-wrap:wrap;gap:16px;align-items:center;margin-top:12px}
.nd-btn{display:inline-block;background:var(--blue);color:#fff!important;text-decoration:none;font-weight:600;padding:14px 24px;border-radius:4px;border:0;font-size:16px;cursor:pointer;min-height:48px;box-sizing:border-box}
.nd-btn:hover{background:#2D5B88}
.nd-btn:disabled{background:#9FB3C0;cursor:not-allowed}
.nd-btn-lg{font-size:17px;padding:16px 32px}
.nd-link-btn{color:var(--blue);text-decoration:none;font-weight:600;padding:14px 4px}
.nd-meta{max-width:1040px;width:100%;margin:0 auto;border-top:1px solid var(--line);padding:24px 0 32px;display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:16px 32px;font-size:14px}
.nd-label{font-size:12px;letter-spacing:.1em;font-weight:600;color:var(--meta)}
.nd-meta-v{font-weight:600;margin-top:4px}
.nd-meta-v a{color:inherit;text-decoration:none}
/* Bands */
.nd-band{background:var(--grey);padding:88px 24px}
.nd-band-in{max-width:760px;margin:0 auto;display:flex;flex-direction:column;gap:16px}
.nd-letter .nd-band-in{font-size:18px;color:var(--body)}
.nd-letter p{margin:0}
.nd-letter .nd-letter-greet{font-weight:600;color:var(--ink)}
.nd-signature{display:block;width:180px;height:auto;margin:16px 0 0;mix-blend-mode:multiply}
.nd-sign{margin:0!important;font-weight:600;color:var(--ink)}
.nd-sign span{font-weight:400;color:var(--meta)}
/* Main */
.nd-main{display:block;margin:0;padding:0}
.nd-main-2{padding:0}
.nd-bx{padding:72px 24px;background:#fff}
.nd-bx-p104{padding:104px 24px}
.nd-bx-p72{padding:72px 24px}
.nd-bx-p48{padding:48px 24px}
.nd-bx-pcta{padding:48px 24px 120px}
.nd-bx-alt{background:#F9FAFB}
.nd-bx-in{margin:0 auto;width:100%}
.nd-bx-w1040{max-width:1040px}
.nd-bx-w1200{max-width:1200px}
.nd-bx-w880{max-width:880px}
.nd-bx-w760{max-width:760px}
.nd-bx-alt + .ps-logo-carousel{margin-top:0;padding-top:56px;padding-bottom:16px}
.nd-sec{display:flex;flex-direction:column;gap:28px;scroll-margin-top:24px}
.nd-h2{margin:0;font-size:34px;line-height:1.2;font-weight:700}
.nd-h3{margin:0;font-size:20px;line-height:1.3;font-weight:700}
.nd-sub{margin:0;color:var(--body);font-size:18px;max-width:780px}
.nd-muted{color:var(--meta)}
/* Executive summary */
.nd-exec{flex-direction:row;flex-wrap:wrap;gap:56px;align-items:flex-start}
.nd-exec-main{flex:1 1 480px;min-width:0;display:flex;flex-direction:column;gap:20px}
.nd-exec-lede{margin:0;color:var(--ink);font-size:24px;line-height:1.45}
.nd-exec-rule{margin:0;color:var(--body);font-size:18px;line-height:1.6;padding-left:20px;border-left:3px solid var(--sky)}
.nd-glance{flex:1 1 320px;min-width:0;background:var(--grey);border-radius:8px;padding:28px 28px 12px}
.nd-glance-label{letter-spacing:.12em;padding-bottom:8px}
.nd-glance-list{list-style:none;margin:0;padding:0}
.nd-glance-list li{display:flex;gap:14px;align-items:baseline;padding:16px 0;border-top:1px solid var(--line);font-weight:600;font-size:17px;line-height:1.45}
.nd-dash{display:block;width:16px;height:2px;background:var(--sky);flex:none;transform:translateY(-4px)}
/* Icon cards */
.nd-cards{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:40px}
.nd-card{display:flex;flex-direction:column;gap:10px;border-top:1px solid var(--line);padding-top:16px}
.nd-card p{margin:0;color:var(--body)}
.nd-tile{width:44px;height:44px;border-radius:10px;display:flex;align-items:center;justify-content:center;flex:none}
.nd-tile-sm{width:40px;height:40px}
/* How it fits */
.nd-fit{flex-direction:row;flex-wrap:wrap;gap:56px;align-items:flex-start}
.nd-fit-media{flex:1 1 360px;min-width:0}
.nd-mid-img{width:100%;height:auto;display:block;border-radius:4px}
.nd-fit-main{flex:1 1 460px;min-width:0;display:flex;flex-direction:column;gap:20px}
.nd-fit-solo .nd-fit-media{flex-basis:100%}
.nd-fit-sub{margin:0;color:var(--body)}
.ps-fit-list{border-bottom:1px solid var(--line)}
.ps-fit-item{border-top:1px solid var(--line);scroll-margin-top:24px}
.ps-fit-q{margin:0;font-size:inherit}
.ps-fit-toggle{display:flex;align-items:center;width:100%;padding:18px 0;background:none;border:0;text-align:left;font:inherit;font-weight:600;color:var(--ink);cursor:pointer}
.ps-fit-num{font-size:13px;font-weight:700;color:var(--blue);width:32px;flex:none}
.ps-fit-text{flex:1 1 auto}
.ps-fit-icon{flex:none;width:20px;text-align:center;font-size:20px;line-height:1;color:var(--line2)}
.ps-fit-icon::before{content:"+"}
.ps-open .ps-fit-icon{color:var(--meta)}
.ps-open .ps-fit-icon::before{content:"\\2212"}
.ps-fit-panel{display:grid;grid-template-rows:1fr}
.ps-fit-inner{overflow:hidden;min-height:0}
.ps-fit-inner p{margin:0;padding:0 0 20px 32px;color:var(--body)}
@media screen{.ps-js .ps-fit-panel{grid-template-rows:0fr;visibility:hidden;transition:grid-template-rows .3s ease,visibility 0s linear .3s}
.ps-js .ps-open .ps-fit-panel{grid-template-rows:1fr;visibility:visible;transition:grid-template-rows .3s ease,visibility 0s}
.ps-printing .ps-fit-panel{grid-template-rows:1fr!important;visibility:visible!important;transition:none!important}}
/* Tables */
.nd-scroll{overflow-x:auto}
.nd-table{width:100%;border-collapse:collapse;font-size:15px}
.nd-table thead tr{text-align:left;border-bottom:1px solid var(--line2)}
.nd-table th{padding:14px 16px;text-align:left}
.nd-table th:first-child,.nd-table td:first-child{padding-left:0}
.nd-table td{padding:16px;vertical-align:middle}
.nd-table tbody tr{border-bottom:1px solid var(--line)}
.nd-ba{min-width:720px}
.nd-ba th.nd-ba-today{color:var(--meta)}
.nd-ba .nd-ba-after{background:var(--tint)}
.nd-ba th.nd-ba-after{color:var(--blue)}
.nd-ba td.nd-ba-today{color:var(--meta)}
.nd-ba-label{font-weight:600}
.nd-ic{display:flex;gap:8px;align-items:flex-start}
.nd-ic svg{flex:none;margin-top:4px}
.nd-note{margin:0;color:var(--meta);font-size:14px}
.nd-price{min-width:600px}
.nd-price thead th{font-size:12px;letter-spacing:.08em;color:var(--meta)}
.nd-price th:last-child,.nd-price td:last-child{padding-right:0}
.nd-price tbody tr:last-child{border-bottom:1px solid var(--line2)}
.nd-r{text-align:right!important}
.nd-strike{text-decoration:line-through}
.nd-price tfoot td{padding:20px 16px 20px 0;font-weight:700}
.nd-price tfoot .nd-total{font-size:28px;padding-right:0;white-space:nowrap}
.nd-notes{display:flex;flex-direction:column;gap:8px;font-size:14px;color:var(--body)}
/* Journey */
.nd-steps{list-style:none;margin:0;padding:0;display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:28px}
.nd-step{position:relative;border-top:2px solid var(--sky);padding-top:14px;display:flex;flex-direction:column;gap:6px}
/* Connector: each step carries the line across the gap to the next step, so every row reads as one line. */
.nd-step::after{content:"";position:absolute;top:-2px;right:-28px;width:28px;height:2px;background:var(--sky)}
.nd-step:last-child::after,.nd-step:nth-child(3n)::after{display:none}
.nd-step-when{font-size:13px;font-weight:600;color:var(--meta);margin-top:6px}
.nd-step-title{font-weight:700}
.nd-step-desc{color:var(--body);font-size:15px}
/* Accept */
.nd-accept .nd-band-in{gap:20px}
#accept-form-wrap{display:flex;flex-direction:column;gap:20px}
.nd-accept-sub{margin:0;color:var(--body)}
.nd-form{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:20px;margin:0}
.nd-form label{display:flex;flex-direction:column;gap:6px;font-size:14px;font-weight:600}
.nd-form input[type=text],.nd-form input:not([type]),.nd-form input[type=email]{padding:12px;border:1px solid var(--line2);border-radius:4px;background:#fff;font:inherit;font-weight:400;font-size:16px;min-height:46px}
.nd-form input:disabled{background:#F9FAFB;color:var(--meta)}
.nd-sig-input{font-family:'Proposal Signature','Brush Script MT',cursive!important;font-size:24px!important}
.nd-full{grid-column:1/-1}
.nd-opt{font-weight:400;color:var(--meta)}
.nd-form label.nd-consent{flex-direction:row;gap:10px;align-items:flex-start;font-weight:400}
.nd-consent input{width:20px;height:20px;margin-top:2px;flex:none}
.nd-fine{margin:0;color:var(--meta);font-size:14px}
.ps-accept-preview{margin:0;padding:12px 16px;background:#fff;border:1px dashed var(--line2);border-radius:4px;color:var(--body);font-size:14px}
.ps-accept-state{text-align:center;padding:2.5rem 1rem}
.ps-accept-state h2{font-size:28px;margin:.6rem 0}
.ps-accept-state p{color:var(--body)}
.ps-check{width:3.6rem;height:3.6rem;border-radius:50%;background:var(--blue);color:#fff;display:inline-flex;align-items:center;justify-content:center;font-size:1.7rem;margin-bottom:.7rem}
.ps-spinner{width:38px;height:38px;border:3px solid var(--line);border-top-color:var(--blue);border-radius:50%;animation:psspin .8s linear infinite;display:inline-block}
@keyframes psspin{to{transform:rotate(360deg)}}
/* Team */
.nd-team{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:32px}
.nd-member{display:flex;flex-direction:column;gap:6px}
.nd-avatar{width:100%;max-width:160px;aspect-ratio:1/1;border-radius:50%;object-fit:cover;display:block;margin-bottom:14px;background:var(--tint)}
.nd-initials{display:flex;align-items:center;justify-content:center;font-weight:700;font-size:44px}
.nd-member .nd-label{letter-spacing:.08em}
.nd-member-name{font-weight:700;font-size:20px}
.nd-member-detail{color:var(--body);font-size:14px}
/* About */
.nd-stats{background:var(--grey);border-radius:4px;padding:32px;display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:28px}
.nd-stat{display:block;text-decoration:none;color:inherit}
.nd-stat-num{display:block;font-size:36px;font-weight:700;line-height:1.1;color:var(--ink)}
.nd-stat-label{display:block;color:var(--meta)}
.nd-about-kicker{font-size:22px;margin-top:8px}
.nd-case-logo{display:block;height:28px;width:auto;max-width:150px;object-fit:contain;object-position:left center;margin-bottom:4px}
.nd-case-logo-none{width:1px}
.nd-case-logo-wide{max-width:240px}
.nd-case-logo-dark{background:#1f2937;padding:5px 10px;border-radius:6px;height:38px;box-sizing:border-box;max-width:170px}
.nd-cases{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:32px}
.nd-case{display:flex;flex-direction:column;gap:8px;border-top:1px solid var(--line2);padding-top:14px}
.nd-case .nd-label{letter-spacing:.08em}
.nd-case-stat{font-size:36px;font-weight:700;line-height:1}
.nd-case-stat-label{font-weight:600}
.nd-case-company{font-weight:700;margin-top:6px}
.nd-case-summary{margin:0;color:var(--body);font-size:15px}
.nd-case-fit{margin:0;font-size:14px;color:var(--body)}
.nd-case-fit strong{color:var(--ink)}
.nd-case-quote{margin:4px 0 0;padding-left:14px;border-left:2px solid var(--line2);font-size:14px;color:var(--body);font-style:italic}
.nd-case-quote cite{display:block;font-style:normal;color:var(--meta);margin-top:4px;font-size:13px}
.nd-case-link{font-size:14px;font-weight:600;text-decoration:none;margin-top:auto;padding-top:4px}
/* Logo carousel (example.com homepage set) on white below About */
.ps-logo-carousel{background:#fff;padding:8px 0 0;overflow:hidden;margin-top:-56px}
.ps-logo-carousel-label{text-align:center;font-size:12px;font-weight:600;letter-spacing:.1em;text-transform:uppercase;color:var(--meta);margin:0 0 24px}
.ps-marquee{display:flex;overflow:hidden;user-select:none;filter:grayscale(1);opacity:.45}
.ps-marquee-group{flex-shrink:0;display:flex;align-items:center;justify-content:space-around;min-width:100%;animation:ps-marquee-scroll 60s linear infinite}
.ps-marquee-item{padding:.5rem 0;margin:0 1.75rem;flex:0 0 auto}
.ps-marquee-item img{display:block;height:auto;max-width:none;object-fit:contain}
@keyframes ps-marquee-scroll{0%{transform:translateX(0)}100%{transform:translateX(-100%)}}
/* Security */
.nd-chips{display:flex;flex-wrap:wrap;gap:12px}
.nd-chip{border:1px solid var(--line);border-radius:4px;padding:10px 16px;display:flex;flex-direction:column;gap:2px;min-width:120px;text-decoration:none;color:var(--ink)}
.nd-chip-a{font-weight:700;font-size:17px;line-height:1.2}
.nd-chip-b{font-size:12px;color:var(--meta)}
.nd-doclist .nd-label{padding-bottom:8px}
.nd-doc{display:flex;flex-wrap:wrap;justify-content:space-between;gap:4px 24px;padding:16px 0;border-top:1px solid var(--line);text-decoration:none;color:var(--ink)}
.nd-doc-t{font-weight:600}
.nd-doc-u{color:var(--blue);font-size:14px;flex:1 1 280px;text-align:right}
.nd-raw-url{}
.nd-doc-end{border-top:1px solid var(--line)}
.nd-dots{margin:0;padding-left:20px;color:var(--body)}
/* Terms and close */
.nd-terms{display:flex;flex-direction:column;gap:8px;color:var(--body)}
.nd-terms-gov{margin:0;color:var(--body);font-size:15px}
.nd-final{padding-top:24px;display:flex;flex-direction:column;align-items:center;gap:16px;text-align:center}
/* Legacy social proof blocks (only when a proposal still sends them) */
.ps-section{padding:0}.ps-wide,.ps-narrow{max-width:1040px;margin:0 auto}
.ps-h2-center{font-size:34px;line-height:1.2;margin:0 0 16px}
.ps-section-desc{color:var(--body);margin:0 0 24px}
.ps-proof-head,.ps-proof-badges,.ps-proof-compliance{display:flex;flex-wrap:wrap;gap:12px;align-items:center}
.ps-proof-badge{border:1px solid var(--line);border-radius:4px;padding:10px 16px;display:flex;gap:8px;text-decoration:none;color:var(--ink)}
.ps-proof-cert{height:48px}
.ps-star{color:#F5A623}.ps-star-empty{color:var(--line)}
.ps-logo-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(140px,1fr));gap:24px;align-items:center}
.ps-logo-cell img{max-height:40px;filter:grayscale(1);opacity:.6}
.ps-quote-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(280px,1fr));gap:32px}
.ps-quote-card{margin:0;border-top:1px solid var(--line2);padding-top:14px}
.ps-quote-mark{font-size:36px;color:var(--sky);line-height:1}
.ps-quote-body{margin:0 0 12px;color:var(--body)}
.ps-quote-name{font-weight:700;display:block}.ps-quote-role,.ps-quote-source{display:block;color:var(--meta);font-size:14px}
/* Signed copy */
.ps-printbar{position:sticky;top:0;z-index:50;display:flex;justify-content:space-between;align-items:center;gap:1rem;background:var(--ink);color:#fff;padding:.6rem 1.2rem;font:600 14px Inter,Arial,sans-serif}
.ps-btn{display:inline-block;background:var(--blue);color:#fff;border:0;border-radius:4px;font-weight:600;cursor:pointer;text-decoration:none}
.ps-btn-sm{padding:.55rem 1.1rem;font-size:.9rem}
.ps-cert{border-top:3px solid var(--sky);padding-top:32px}
.ps-cert-sig{font-family:'Proposal Signature','Brush Script MT',cursive;font-weight:400;font-size:2.4rem;color:var(--ink);border-bottom:1px solid var(--line);padding-bottom:.4rem;margin:1rem 0 .5rem}
.ps-cert-sigcap{font-size:.95rem;line-height:1.45;color:var(--ink);margin:0 0 1.4rem}
.ps-cert-table{width:100%;border-collapse:collapse;font-size:.9rem}
.ps-cert-table th{text-align:left;width:32%;color:var(--meta);font-weight:600;padding:.5rem .8rem .5rem 0;vertical-align:top;border-bottom:1px solid var(--line)}
.ps-cert-table td{padding:.5rem 0;border-bottom:1px solid var(--line);color:var(--ink)}
.ps-cert-hash{font-family:ui-monospace,Menlo,monospace;font-size:.75rem}
.ps-cert-note{font-size:.8rem;color:var(--meta);margin-top:1rem}
/* App shell */
.ps-main{max-width:1040px;margin:0 auto;padding:48px 24px}
.ps-mark{color:var(--sky);font-weight:700;margin-bottom:1rem}
.ps-h2-left{font-size:34px;line-height:1.2;margin:0 0 16px}
.ps-body{color:var(--body)}
.ps-pre{background:var(--grey);padding:16px;border-radius:4px;overflow:auto;font-size:13px}
/* Tablet */
@media(max-width:900px){
.nd-cards,.nd-cases{grid-template-columns:repeat(2,minmax(0,1fr))}
.nd-steps{grid-template-columns:repeat(2,minmax(0,1fr))}
.nd-step:nth-child(3n)::after{display:block}.nd-step:nth-child(2n)::after,.nd-step:last-child::after{display:none}
.nd-team{grid-template-columns:repeat(2,minmax(0,1fr))}
.nd-stats{grid-template-columns:repeat(2,minmax(0,1fr))}
.nd-h1{font-size:min(72px,calc(100cqi / var(--lw,1)))}
}
/* Mobile */
@media(max-width:600px){
/* Phone nav: one compact row (logos left, Accept and PDF right), solid white so nothing ghosts through it. */
.nd-nav{padding:0 16px;background:#fff;-webkit-backdrop-filter:none;backdrop-filter:none}
.nd-nav-in{min-height:56px;padding:8px 0;flex-wrap:nowrap;gap:10px}
.nd-lockup{gap:8px;min-width:0;flex:1 1 auto}
.nd-ps-logo{width:104px;flex:none}
.nd-prospect-logo{height:22px;max-width:100px;min-width:0}
.nd-company{font-size:13px;line-height:1.15;min-width:0}
.nd-nav-links{gap:8px;font-size:14px;flex:none;flex-wrap:nowrap}
.nd-nav-links a:not(.nd-nav-accept){display:none}
.nd-nav-links a.nd-nav-accept{padding:0 14px;min-height:36px}
.nd-nav-pdf{width:36px;height:36px}
html{scroll-padding-top:72px}
.nd-hero{min-height:0}
.nd-hero-in{padding:48px 0 40px;gap:32px}
.nd-hero-text{gap:20px}
.nd-hero-ctas{gap:8px 20px}
.nd-link-btn{padding:12px 0}
.nd-h1{font-size:min(56px,calc(100cqi / var(--lw,1)))}
.nd-hero-sub{font-size:18px}
.nd-band{padding:56px 20px}
.nd-letter .nd-band-in{font-size:17px}
.nd-bx-p104{padding:52px 20px}
.nd-bx-p72{padding:44px 20px}
.nd-bx-p48{padding:36px 20px}
.nd-bx-pcta{padding:36px 20px 80px}
.nd-bx-alt + .ps-logo-carousel{padding-top:40px}
.nd-h2{font-size:28px}
.nd-sec{gap:22px}
.nd-sub{font-size:17px}
.nd-exec-lede{font-size:20px}
.nd-exec,.nd-fit{gap:32px}
.nd-cards,.nd-cases,.nd-steps,.nd-team,.nd-form{grid-template-columns:1fr}
.ps-cert-table th,.ps-cert-table td{display:block;width:auto}
.ps-cert-table th{border-bottom:0;padding-bottom:0}
.nd-cards{gap:28px}
/* Phone timeline: one vertical rail through the icons, text beside each icon. */
.nd-steps{gap:24px}
.nd-step{display:grid;grid-template-columns:40px minmax(0,1fr);column-gap:16px;row-gap:2px;align-content:start;border-top:0;padding-top:0}
.nd-step>.nd-tile{grid-row:1/span 3;position:relative;z-index:1}
.nd-step>:not(.nd-tile){grid-column:2}
.nd-step-when{margin-top:0;line-height:1.4}
.nd-step-title{line-height:1.35}
.nd-step-desc{line-height:1.55}
.nd-step::after,.nd-step:nth-child(3n)::after,.nd-step:nth-child(2n)::after{display:block;top:46px;bottom:-22px;left:19px;right:auto;width:2px;height:auto}
.nd-step:last-child::after{display:none}
.nd-team{grid-template-columns:repeat(2,minmax(0,1fr));gap:24px}
.nd-member-name{font-size:17px}
.nd-stats{padding:20px;gap:20px}
.nd-stat-num{font-size:28px}
.nd-doc-u{text-align:left}
.ps-marquee-item{margin:0 1.1rem}
.ps-logo-carousel-label{padding:0 20px;margin-bottom:16px}
.ps-logo-carousel{margin-top:-32px}
/* Before and after stacks into one card per row */
.nd-ba{min-width:0}
.nd-ba thead{display:none}
.nd-ba,.nd-ba tbody,.nd-ba tr,.nd-ba td{display:block;width:100%}
.nd-ba tr{padding:14px 0}
.nd-ba td{padding:6px 0!important}
.nd-ba td.nd-ba-after{padding:10px 12px!important;border-radius:4px}
.nd-ba td[data-label]::before{content:attr(data-label);display:block;font-size:12px;letter-spacing:.08em;text-transform:uppercase;font-weight:600;color:var(--meta)}
.nd-ba td.nd-ba-after::before{color:var(--blue)}
/* Pricing stacks into one card per line item: name and detail on top, then labelled rows. */
.nd-price{min-width:0;font-size:15px}
.nd-price thead{display:none}
.nd-price,.nd-price tbody,.nd-price tfoot{display:block;width:100%}
.nd-price tbody tr{display:block;padding:16px 0}
.nd-price tbody td{display:flex;justify-content:space-between;align-items:baseline;gap:16px;padding:4px 0!important;text-align:right}
.nd-price tbody td:first-child{display:block;text-align:left;padding:0 0 8px!important}
.nd-price tbody td[data-label]::before{content:attr(data-label);font-size:12px;letter-spacing:.06em;text-transform:uppercase;font-weight:600;color:var(--meta);text-align:left;flex:0 1 auto}
.nd-price tbody td.nd-strike::before{text-decoration:none;display:inline-block}
.nd-price tfoot tr{display:flex;justify-content:space-between;align-items:baseline;gap:16px;padding:18px 0}
.nd-price tfoot td{display:block;padding:0!important}
.nd-price tfoot .nd-total{font-size:24px}
}
@media(max-width:360px){
.nd-nav{padding:0 12px}
.nd-nav-in{gap:8px}
.nd-lockup{gap:6px}
.nd-ps-logo{width:88px}
.nd-prospect-logo{height:18px;max-width:80px}
.nd-nav-links a.nd-nav-accept{padding:0 10px}
}
@media(prefers-reduced-motion:reduce){html{scroll-behavior:auto}.ps-js .ps-fit-panel,.ps-js .ps-open .ps-fit-panel{transition:none}.ps-marquee-group{animation:none;flex-wrap:wrap;justify-content:center;row-gap:1rem;min-width:0;width:100%;flex-shrink:1}.ps-marquee-group[aria-hidden]{display:none}.ps-spinner{animation:none}}
@media print{
@page{margin:16mm 15mm 18mm;@top-left{content:""}@top-center{content:""}@top-right{content:""}@bottom-center{content:""}@bottom-left{content:"Acme";font:500 8pt Inter,Arial,sans-serif;color:#6B7280}@bottom-right{content:"Page " counter(page) " of " counter(pages);font:500 8pt Inter,Arial,sans-serif;color:#6B7280}}
@page:first{@bottom-left{content:""}@bottom-right{content:""}}
html,body{background:#fff!important}
body{-webkit-print-color-adjust:exact;print-color-adjust:exact;font-size:10.5pt}
*,*::before,*::after{animation:none!important;transition:none!important}
.nd-nav{position:static!important;backdrop-filter:none;-webkit-backdrop-filter:none;background:#fff;box-shadow:none;border:0}
.nd-nav-in{padding:0 0 14px}
.ps-printbar,.ps-skip,.nd-nav-links,.nd-hero-ctas,.nd-final .nd-btn,.nd-test-banner,.nd-bx-pcta{display:none!important}
.nd-hero{min-height:0}.nd-hero-in{padding:20px 0 0;gap:32px}
.nd-hero-img{max-height:92mm;width:100%;object-fit:cover;break-inside:avoid}
img{max-width:100%;break-inside:avoid}
.nd-bx,.nd-band{padding:0!important;margin:0!important}
.nd-bx-in,.nd-band-in{max-width:none!important;padding:0!important}
.nd-band,.nd-bx{break-before:page}
.nd-bx-p48,.nd-bx-pcta,.nd-final,.nd-bx:has(.nd-team),.nd-bx:has(#ps-security){break-before:auto!important;padding-top:28px!important}
.nd-bx-alt,.nd-accept{background:#fff!important}
.nd-letter{break-inside:avoid}
.nd-h2,h2,h3,.nd-label,.nd-kicker{break-after:avoid}
.nd-h2{font-size:24pt}
.ps-js .ps-fit-panel,.ps-fit-panel{grid-template-rows:1fr!important;visibility:visible!important;transition:none!important}
.ps-fit-icon{display:none}
.ps-fit-item,.nd-card,.nd-step,.nd-case,.nd-member,.nd-glance,.nd-exec-main,.nd-stats,.nd-stat,.nd-chips,.nd-team,tr,thead,tfoot,.nd-total,.ps-logo-carousel,blockquote,figure{break-inside:avoid}
p{orphans:3;widows:3}
.nd-cards{grid-template-columns:repeat(2,minmax(0,1fr))!important;gap:20px 28px!important}
.nd-cases{grid-template-columns:repeat(3,minmax(0,1fr))!important;gap:20px!important}
.nd-case-stat{font-size:26px}
.nd-team{grid-template-columns:repeat(4,minmax(0,1fr))!important;gap:20px!important}
.nd-avatar{max-width:110px}
.nd-member-name{font-size:15px}
.nd-stats{grid-template-columns:repeat(4,minmax(0,1fr))!important;padding:20px!important}
.nd-stat-num{font-size:26px}
.ps-marquee-group{animation:none!important;flex-wrap:wrap;justify-content:center;row-gap:1rem;min-width:0;width:100%;flex-shrink:1}.ps-marquee-group[aria-hidden]{display:none}
.ps-logo-carousel{margin:28px 0 0!important;padding:0!important}
.nd-scroll{overflow:visible!important}.nd-ba,.nd-price{min-width:0!important;width:100%}
#proposal-accept-form,.ps-accept-preview,.nd-accept .nd-fine:first-of-type{display:none!important}
a{color:inherit}
.nd-bx:has(#ps-security) .nd-sec{break-inside:avoid}
.nd-ba th,.nd-ba td{padding:8px 10px!important}
.nd-meta{break-inside:avoid;margin-top:16px}
/* Compact print. Sections flow; only the cover stands alone. */
@page{margin:11mm 13mm 13mm}
body{font-size:9.5pt;line-height:1.45}
.nd-band,.nd-bx{break-before:auto!important;padding-top:14px!important}
.nd-letter{break-before:page!important;padding-top:0!important}
.nd-price,.nd-scroll:has(.nd-price){break-inside:avoid!important;break-before:avoid}
.nd-steps{break-before:avoid!important}
.nd-fit-media img,.nd-mid-img{max-height:48mm!important;width:auto!important;max-width:60%!important}
.ps-marquee-item img,.ps-marquee img{max-height:26px!important;width:auto!important}
.ps-marquee-group{row-gap:10px!important;column-gap:22px!important}
/* Full-page print cover. */
.nd-hero{min-height:222mm!important;display:flex!important;flex-direction:column;border-bottom:0!important}
.nd-hero-in{flex-direction:column!important;flex-wrap:nowrap!important;align-items:stretch!important;justify-content:center;flex:1 1 auto!important;padding:6mm 0 0!important;gap:9mm!important}
.nd-hero-text,.nd-hero-media{flex:0 0 auto!important}
.nd-hero-text h1{font-size:34pt!important;line-height:1.1}
.nd-hero-sub{font-size:13pt!important;max-width:none}
.nd-hero-img{max-height:92mm!important;width:100%!important;object-fit:cover}
.nd-hero .nd-meta{margin-top:auto!important;display:grid!important;grid-template-columns:repeat(4,minmax(0,1fr))!important;gap:6mm!important}
.nd-sec{margin-bottom:6px!important}
.nd-accept{break-before:auto!important}
.nd-accept .nd-band-in{break-inside:avoid}
.nd-h2{font-size:18pt!important;margin-bottom:6px}
.nd-h3{font-size:12pt!important}
.nd-label,.nd-kicker{margin-bottom:4px!important}
.nd-hero-in{padding:4px 0 0!important;gap:16px!important}
.nd-hero-img{max-height:78mm!important}
.nd-h1{font-size:min(28pt,calc(100cqi / var(--lw,1)))!important}
.nd-meta{margin-top:8px!important}
.nd-cards{gap:12px 18px!important}
.nd-card{padding:14px!important}
.nd-cases,.nd-team{gap:12px!important}
.nd-avatar{max-width:80px!important}
.nd-stats{padding:12px!important}
.nd-steps{row-gap:14px!important}
.ps-logo-carousel{margin:14px 0 0!important}
p{margin-top:0;margin-bottom:.55em}
.nd-sub{break-inside:avoid}
#investment .nd-sub{break-after:avoid}
}}
`;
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
  headers.set("access-control-allow-headers", "authorization,content-type,mcp-protocol-version,mcp-session-id");
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}
