#!/usr/bin/env node
// Fails the deploy if a customer-facing link in the proposal template is not public.
// 1. Every hard-coded https URL in src/ must avoid the non-public host list in src/index.ts.
// 2. Every hard-coded link (not image hosts or fonts) must load logged out: HTTP 200,
//    no redirect to a login page and no redirect onto a non-public host.
// Skip the network step with --offline.
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

const srcDir = new URL("../src/", import.meta.url).pathname;
const files = readdirSync(srcDir).filter((f) => f.endsWith(".ts") || f.endsWith(".json"));
const source = readFileSync(join(srcDir, "index.ts"), "utf8");

const block = source.match(/const NON_PUBLIC_LINK_HOSTS: RegExp\[\] = \[([\s\S]*?)\];/);
if (!block) { console.error("check-public-links: NON_PUBLIC_LINK_HOSTS not found in src/index.ts"); process.exit(1); }
const hostRes = [...block[1].matchAll(/\/((?:\\\/|[^\/\n])+)\//g)].map((m) => new RegExp(m[1]));
const imgBlock = source.match(/const GENERATED_IMAGE_HOSTS = new Set\(\[([^\]]*)\]\)/);
const imageHosts = new Set(imgBlock ? [...imgBlock[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]) : []);

const isBlocked = (host) => hostRes.some((re) => re.test(host.toLowerCase()));
// Public review sites that answer bots with 403 but load for any logged-out person.
// Verified public in a browser search on 2026-11-10; a 403 here is the bot wall, not a login.
const BOT_WALLED_PUBLIC_HOSTS = new Set(["www.g2.com", "www.capterra.com"]);
// Customer logos and badges shown on the public example.com marketing site (its theme image
// folder, no login exists there). Verified image by image on 2026-11-10; skipped so each
// deploy does not load dozens of images from example.com.
const SITE_IMG_PREFIX = "https://www.example.com/images/";
// Server-side API endpoints the worker calls itself. They never render as links on a page.
const SERVER_API_PREFIXES = ["https://api.openai.com/v1/"];
// Links inside the internal HubSpot "Proposal generated" note (hubspotNoteTool). Only reps see that note in
// HubSpot; these never render on a customer page.
const INTERNAL_NOTE_PREFIXES = ["https://your-workspace.slack.com/archives/${channelId}", "https://app.hubspot.com/contacts/${HUBSPOT_PORTAL}/record/0-3/${dealId}"];
// Internal proposal dashboard (src/dashboard.ts, 2026-12-04): sign-in gated to the team, never a customer page.
// Connect MCP (src/mcp-connect.ts, 2026-12-04): OAuth and setup pages for the team, never a customer page.
const INTERNAL_DASHBOARD_FILES = new Set(["dashboard.ts", "mcp-connect.ts"]);
// XML namespace identifiers inside inline SVG markup. They are never fetched or shown as links.
const XML_NAMESPACES = new Set(["http://www.w3.org/2000/svg", "http://www.w3.org/1999/xlink"]);
const loginLike = /\/(login|signin|sign-in|sso|auth)(\/|\?|$)/i;

const urls = new Set();
for (const f of files) {
  if (INTERNAL_DASHBOARD_FILES.has(f)) continue;
  const text = readFileSync(join(srcDir, f), "utf8");
  for (const m of text.matchAll(/["'`](https?:\/\/[^"'`\s<>)]+)["'`]/g)) { const u = m[1].replace(/[.,]$/, ""); if (!XML_NAMESPACES.has(u)) urls.add(u); }
}

const failures = [];
const toLoad = [];
for (const u of urls) {
  let url;
  try { url = new URL(u); } catch { failures.push(`${u}: not a valid URL`); continue; }
  if (url.hostname === "schemas" || url.hostname === "json-schema.org") continue;
  if (imageHosts.has(url.hostname)) continue;
  // Placeholder links shipped with the template. Replace them with your own pages.
  if (/(^|\.)example\.com$/.test(url.hostname)) continue;
  if (u.startsWith(SITE_IMG_PREFIX)) continue;
  if (SERVER_API_PREFIXES.some((p) => u.startsWith(p))) continue;
  if (INTERNAL_NOTE_PREFIXES.includes(u)) continue;
  if (url.protocol !== "https:") { failures.push(`${u}: not https`); continue; }
  if (isBlocked(url.hostname)) { failures.push(`${u}: non-public host ${url.hostname}`); continue; }
  toLoad.push(u);
}

if (!process.argv.includes("--offline")) {
  for (const u of toLoad) {
    try {
      const res = await fetch(u, { redirect: "follow", headers: { "user-agent": "Mozilla/5.0 (proposal-generator link check)" } });
      const final = new URL(res.url);
      if (res.status === 403 && BOT_WALLED_PUBLIC_HOSTS.has(final.hostname)) console.log(`ok  ${u} (bot wall, public review site)`);
      else if (res.status !== 200) failures.push(`${u}: HTTP ${res.status}`);
      else if (loginLike.test(final.pathname)) failures.push(`${u}: redirects to a login page (${res.url})`);
      else if (isBlocked(final.hostname)) failures.push(`${u}: redirects to non-public host ${final.hostname}`);
      else console.log(`ok  ${u}`);
    } catch (e) {
      failures.push(`${u}: ${e.message}`);
    }
    await new Promise((r) => setTimeout(r, 3000));
  }
}

if (failures.length) {
  console.error("check-public-links: customer-facing proposals may only link to public assets.");
  for (const f of failures) console.error(`FAIL ${f}`);
  process.exit(1);
}
console.log(`check-public-links: ${toLoad.length} links public.`);
