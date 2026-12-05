#!/usr/bin/env node
// Keeps the system documentation in docs/ in step with the code.
//
//   node scripts/docs-reference.mjs --write          regenerate docs/REFERENCE.md from the code
//   node scripts/docs-reference.mjs --check          fail if docs/REFERENCE.md is stale, or if a route, MCP tool,
//                                                    event, D1 table, env name or n8n workflow is not named in
//                                                    docs/SYSTEM.md
//   node scripts/docs-reference.mjs --require-docs-change <base-ref>
//                                                    fail if code changed since <base-ref> but nothing in docs/ did
//   node scripts/docs-reference.mjs --staged         same rule for the staged files (pre-commit hook)
//   node scripts/docs-reference.mjs --n8n-live       compare the live n8n workflows with the exports in n8n/
//                                                    (reads N8N_MAIN_URL / N8N_ALT_URL and one API key per line on
//                                                    stdin as "main=<key>" or "alt=<key>"; never from argv)
//
// docs/REFERENCE.md is generated: never edit it by hand. It holds no secrets, only names.
import { readFileSync, writeFileSync, readdirSync, existsSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const rel = (p) => join(ROOT, p);
const read = (p) => readFileSync(rel(p), "utf8");
const ls = (d, ext) => (existsSync(rel(d)) ? readdirSync(rel(d)).filter((f) => f.endsWith(ext)).sort() : []);

// Paths whose change means the docs need a look.
export const CODE_PATHS = [/^src\//, /^n8n\//, /^migrations\//, /^wrangler[^/]*\.toml$/, /^scripts\//, /^package\.json$/];
const isCode = (f) => CODE_PATHS.some((re) => re.test(f)) && !/^scripts\/docs-reference\.mjs$/.test(f);
// A written docs change. docs/REFERENCE.md does not count: the hook regenerates it by itself.
const isDocs = (f) => (f.startsWith("docs/") && f !== "docs/REFERENCE.md") || f === "AGENTS.md" || f === "README.md";

// ---------- extraction ----------
function regexToPath(src) {
  return src
    .replace(/^\^/, "").replace(/\$$/, "")
    .replace(/\\\//g, "/").replace(/\\\./g, ".")
    .replace(/\(\?:\/\(\[\^\/\]\+\)\)\?/g, "[/:action]")
    .replace(/\(\[\^\/\]\+\)/g, ":id")
    .replace(/\(\[[^\]]*\]\{\d+\}\)/g, ":hash")
    .replace(/\(\[[^\]]*\]\+\)/g, ":name");
}

function extractRoutes() {
  const routes = new Map();
  for (const file of ls("src", ".ts")) {
    const lines = read(`src/${file}`).split("\n");
    lines.forEach((line, i) => {
      const methods = [...line.matchAll(/request\.method === "([A-Z]+)"/g)].map((m) => m[1]);
      for (const m of line.matchAll(/path === "(\/[^"]*)"/g)) add(m[1], methods, file, i + 1);
      for (const m of line.matchAll(/path\.match\(\/(\^\\\/[^ ]*?)\/\)/g)) {
        // "const fooMatch = path.match(...)" then "if (fooMatch && request.method === "GET")" a few lines later
        const v = (line.match(/const (\w+) = path\.match/) || [])[1];
        let found = methods;
        if (!found.length && v) {
          for (const l of lines.slice(i + 1, i + 12)) {
            if (new RegExp(`\\b${v}\\b`).test(l)) found = [...found, ...[...l.matchAll(/request\.method === "([A-Z]+)"/g)].map((x) => x[1])];
          }
        }
        add(regexToPath(m[1]), found, file, i + 1);
      }
      for (const m of line.matchAll(/path\.startsWith\("(\/[^"]*)"\)/g)) add(`${m[1]}*`, methods, file, i + 1);
    });
  }
  function add(p, methods, file, line) {
    const key = p;
    const r = routes.get(key) || { path: p, methods: new Set(), where: `src/${file}:${line}` };
    methods.forEach((x) => r.methods.add(x));
    routes.set(key, r);
  }
  return [...routes.values()].sort((a, b) => a.path.localeCompare(b.path));
}

function extractMcpTools() {
  const out = [];
  for (const file of ls("src", ".ts")) {
    for (const m of read(`src/${file}`).matchAll(/name: "(proposal_[a-z_]+)"/g)) if (!out.includes(m[1])) out.push(m[1]);
  }
  return out.sort();
}

function extractEvents() {
  const out = new Set();
  for (const file of ls("src", ".ts")) {
    for (const m of read(`src/${file}`).matchAll(/"((?:proposal|hubspot|logo|image|view|dashboard|outbox|mcp)\.[a-z_]+(?:\.[a-z_]+)?)"/g)) out.add(m[1]);
  }
  return [...out].sort();
}

function extractTables() {
  const tables = new Map();
  for (const file of ls("migrations", ".sql")) {
    const sql = read(`migrations/${file}`);
    for (const m of sql.matchAll(/CREATE TABLE(?: IF NOT EXISTS)?\s+([a-z_]+)/gi)) if (!tables.has(m[1])) tables.set(m[1], file);
  }
  return [...tables.entries()].map(([name, file]) => ({ name, file })).sort((a, b) => a.name.localeCompare(b.name));
}

function extractEnv() {
  const src = read("src/index.ts");
  const block = src.match(/export interface Env \{([\s\S]*?)\n\}/);
  const names = [];
  if (block) for (const m of block[1].matchAll(/^\s*([A-Z0-9_]+)(\?)?:\s*([^;]+);/gm)) names.push({ name: m[1], optional: !!m[2], type: m[3].trim() });
  // Names read elsewhere as env.X that are not on the interface.
  for (const file of ls("src", ".ts")) {
    for (const m of read(`src/${file}`).matchAll(/env\.([A-Z][A-Z0-9_]+)/g)) {
      if (!names.find((n) => n.name === m[1])) names.push({ name: m[1], optional: true, type: "read in code" });
    }
  }
  const kind = (n) => (/^(DB|AI|BROWSER)$/.test(n.name) ? "binding" : /SECRET|TOKEN|KEY/.test(n.name) ? "secret" : "variable");
  return names.map((n) => ({ ...n, kind: kind(n) })).sort((a, b) => a.name.localeCompare(b.name));
}

function extractWrangler() {
  const out = [];
  for (const file of ["wrangler.toml", "wrangler.prod.toml"]) {
    if (!existsSync(rel(file))) continue;
    const t = read(file);
    const get = (re) => (t.match(re) || [])[1] || "";
    out.push({
      file,
      name: get(/^name\s*=\s*"([^"]+)"/m),
      domain: get(/pattern\s*=\s*"([^"]+)"/),
      crons: (get(/crons\s*=\s*\[([^\]]*)\]/) || "").replace(/"/g, "").trim(),
      vars: [...(t.match(/\[vars\]([\s\S]*?)(\n\[|$)/) || ["", ""])[1].matchAll(/^([A-Z0-9_]+)\s*=/gm)].map((m) => m[1]),
      bindings: [...t.matchAll(/binding\s*=\s*"([A-Z0-9_]+)"/g)].map((m) => m[1])
    });
  }
  return out;
}

function extractN8n() {
  return ls("n8n", ".json")
    .filter((f) => !/\.before-/.test(f))
    .map((f) => {
      const d = JSON.parse(read(`n8n/${f}`));
      const instance = f.includes(".alt.") ? "your-second-instance.app.n8n.cloud" : "your-instance.app.n8n.cloud";
      const nodes = d.nodes || [];
      const trigger = nodes.find((n) => /webhook|trigger|cron|schedule/i.test(n.type));
      const emails = nodes.filter((n) => /gmail|emailSend|outlook/i.test(n.type)).map((n) => ({
        node: n.name,
        subject: typeof n.parameters?.subject === "string" ? n.parameters.subject.replace(/^=/, "").replace(/\s+/g, " ").slice(0, 160) : ""
      }));
      // Subjects are usually built in a Code node ("signerSubject = `...`"); list those templates too.
      for (const n of nodes.filter((x) => /code|function/i.test(x.type))) {
        const code = String(n.parameters?.jsCode || n.parameters?.functionCode || "");
        for (const m of code.matchAll(/(\w*[Ss]ubject)\s*[:=]\s*([^,\n;]{1,200})/g)) {
          emails.push({ node: `${n.name}: ${m[1]}`, subject: m[2].trim().replace(/\s+/g, " ") });
        }
      }
      const slack = nodes.filter((n) => /slack\.com\/api\/chat\.postMessage/.test(JSON.stringify(n.parameters || {})) || /slack/i.test(n.type)).map((n) => n.name);
      return {
        file: `n8n/${f}`, name: d.name || f, id: d.id || "", instance,
        trigger: trigger ? `${trigger.type.split(".").pop()}${trigger.parameters?.path ? ` /${trigger.parameters.path}` : ""}` : "none",
        nodes: nodes.map((n) => n.name), emails, slack
      };
    });
}

function extractScripts() {
  const pkg = JSON.parse(read("package.json"));
  return Object.entries(pkg.scripts || {}).map(([k, v]) => ({ name: k, cmd: v }));
}

export function collect() {
  return {
    routes: extractRoutes(), tools: extractMcpTools(), events: extractEvents(), tables: extractTables(),
    env: extractEnv(), wrangler: extractWrangler(), n8n: extractN8n(), scripts: extractScripts()
  };
}

// ---------- rendering ----------
const esc = (s) => String(s).replace(/\|/g, "\\|");
export function render(c) {
  const L = [];
  L.push("# Proposal Generator: generated reference");
  L.push("");
  L.push("Generated by `npm run docs:build` from the code. Do not edit by hand: change the code, run the command, commit both. `npm run docs:check` (before every deploy, in the pre-commit hook and in GitHub Actions) fails when this file is stale. The written guide is [SYSTEM.md](SYSTEM.md).");
  L.push("");
  L.push(`## Routes (${c.routes.length})`, "", "| Path | Methods | Code |", "|---|---|---|");
  for (const r of c.routes) L.push(`| \`${esc(r.path)}\` | ${[...r.methods].sort().join(", ") || "any"} | \`${r.where.replace(/:\d+$/, "")}\` |`);
  L.push("", `## MCP tools (${c.tools.length})`, "", "Served at `/mcp` (JSON-RPC over HTTP, OAuth or personal key).", "");
  for (const t of c.tools) L.push(`- \`${t}\``);
  L.push("", `## Events (${c.events.length})`, "", "Written to `proposal_events`. The outbox sends the proposal events to the n8n webhook.", "");
  for (const e of c.events) L.push(`- \`${e}\``);
  L.push("", `## Database tables, Cloudflare D1 (${c.tables.length})`, "", "| Table | Created in |", "|---|---|");
  for (const t of c.tables) L.push(`| \`${t.name}\` | \`migrations/${t.file}\` |`);
  L.push("", `## Environment names (${c.env.length})`, "", "Names only. Values live in Cloudflare (`wrangler secret put`) or `[vars]`, never in the repo.", "", "| Name | Kind | Required |", "|---|---|---|");
  for (const e of c.env) L.push(`| \`${e.name}\` | ${e.kind} | ${e.optional ? "no" : "yes"} |`);
  L.push("", "## Worker config", "", "| File | Worker | Domain | Cron | Vars | Bindings |", "|---|---|---|---|---|---|");
  for (const w of c.wrangler) L.push(`| \`${w.file}\` | ${w.name} | ${w.domain || "workers.dev"} | ${w.crons ? `\`${w.crons}\`` : "none"} | ${w.vars.join(", ") || "none"} | ${w.bindings.join(", ") || "none"} |`);
  L.push("", `## n8n workflows (${c.n8n.length})`, "", "Exports in `n8n/`. `npm run docs:n8n-live` compares them with the live instances before a deploy.", "");
  for (const w of c.n8n) {
    L.push(`### ${w.name}`, "");
    L.push(`- **Instance:** ${w.instance}${w.id ? `, workflow id \`${w.id}\` ([open](https://${w.instance}/workflow/${w.id}))` : ""}`);
    L.push(`- **Export:** \`${w.file}\``);
    L.push(`- **Trigger:** ${w.trigger}`);
    L.push(`- **Steps:** ${w.nodes.join(" → ")}`);
    if (w.emails.length) L.push(`- **Emails:** ${w.emails.map((e) => `${e.node}${e.subject ? ` (subject: ${esc(e.subject)})` : ""}`).join("; ")}`);
    if (w.slack.length) L.push(`- **Slack:** ${w.slack.join("; ")}`);
    L.push("");
  }
  L.push(`## npm scripts (${c.scripts.length})`, "", "| Script | Runs |", "|---|---|");
  for (const s of c.scripts) L.push(`| \`${s.name}\` | \`${esc(s.cmd)}\` |`);
  L.push("");
  return L.join("\n");
}

// ---------- checks ----------
function namesMissingFromSystem(c) {
  if (!existsSync(rel("docs/SYSTEM.md"))) return [];
  const doc = read("docs/SYSTEM.md");
  const missing = [];
  const has = (s) => doc.includes(s);
  const pathStem = (p) => p.split("/:")[0].replace(/\[.*$/, "").replace(/\*$/, "") || p;
  for (const r of c.routes) if (!has(pathStem(r.path))) missing.push(`route ${r.path}`);
  for (const t of c.tools) if (!has(t)) missing.push(`MCP tool ${t}`);
  for (const e of c.events) if (!has(e)) missing.push(`event ${e}`);
  for (const t of c.tables) if (!has(t.name)) missing.push(`D1 table ${t.name}`);
  for (const e of c.env) if (!has(e.name)) missing.push(`env name ${e.name}`);
  for (const w of c.n8n) if (!has(w.id || w.name) && !has(w.name)) missing.push(`n8n workflow ${w.name}`);
  for (const w of c.n8n) if (!has(w.file.replace(/^n8n\//, ""))) missing.push(`n8n export ${w.file}`);
  for (const w of c.n8n) { const hook = (w.trigger.match(/ \/(.+)$/) || [])[1]; if (hook && !has(hook)) missing.push(`n8n webhook ${hook}`); }
  return missing;
}

function git(args) {
  return execFileSync("git", args, { cwd: ROOT, encoding: "utf8" }).split("\n").filter(Boolean);
}

function requireDocsChange(files, label) {
  const code = files.filter(isCode);
  const docs = files.filter(isDocs);
  if (code.length && !docs.length) {
    console.error(`docs check FAILED (${label}): code changed but nothing in docs/ did.`);
    console.error(`Changed code: ${code.join(", ")}`);
    console.error("Update docs/SYSTEM.md (or add a dated line to docs/CHANGELOG.md) in the same commit. AGENTS.md: Documentation stays current.");
    process.exit(1);
  }
  console.log(`docs check ok (${label}): ${code.length} code file(s), ${docs.length} docs file(s) changed.`);
}

async function n8nLive(c) {
  let input = "";
  if (!process.stdin.isTTY) for await (const chunk of process.stdin) input += chunk;
  const keys = Object.fromEntries(input.split("\n").map((l) => l.trim()).filter(Boolean).map((l) => [l.split("=")[0], l.slice(l.indexOf("=") + 1)]));
  const bases = { "your-instance.app.n8n.cloud": ["ps", process.env.N8N_MAIN_URL || "https://your-instance.app.n8n.cloud"], "your-second-instance.app.n8n.cloud": ["alt", process.env.N8N_ALT_URL || "https://your-second-instance.app.n8n.cloud"] };
  let bad = 0, checked = 0;
  for (const [instance, [k, base]] of Object.entries(bases)) {
    if (!keys[k]) { console.log(`n8n live: ${instance} not checked (no key on stdin).`); continue; }
    const res = await fetch(`${base}/api/v1/workflows?limit=250`, { headers: { "X-N8N-API-KEY": keys[k], accept: "application/json" } });
    if (!res.ok) { console.error(`n8n live: ${instance} HTTP ${res.status}`); bad++; continue; }
    const live = ((await res.json()).data || []).filter((w) => /Proposal Generator/i.test(w.name));
    const exported = c.n8n.filter((w) => w.instance === instance);
    for (const w of live) {
      checked++;
      const ex = exported.find((e) => e.id === w.id || e.name === w.name);
      if (!ex) { console.error(`n8n live: "${w.name}" (${w.id}) is live on ${instance} but has no export in n8n/. Export it and document it.`); bad++; continue; }
      const liveNodes = (w.nodes || []).map((n) => n.name).sort().join("|");
      const exNodes = [...ex.nodes].sort().join("|");
      if (liveNodes !== exNodes) { console.error(`n8n live: "${w.name}" steps differ from ${ex.file}. Re-export it and update the docs.`); bad++; }
      else console.log(`n8n live: "${w.name}" matches ${ex.file} (${w.active ? "active" : "inactive"}).`);
    }
    for (const e of exported) if (!live.find((w) => w.id === e.id || w.name === e.name)) { console.error(`n8n live: ${e.file} has no live workflow on ${instance}.`); bad++; }
  }
  if (bad) process.exit(1);
  console.log(`n8n live: ${checked} workflow(s) checked, no drift.`);
}

// ---------- main ----------
const args = process.argv.slice(2);
const c = collect();
const out = render(c);
const target = rel("docs/REFERENCE.md");

if (args.includes("--write")) {
  writeFileSync(target, out);
  console.log(`docs/REFERENCE.md written: ${c.routes.length} routes, ${c.tools.length} MCP tools, ${c.events.length} events, ${c.tables.length} tables, ${c.env.length} env names, ${c.n8n.length} n8n workflows.`);
} else if (args.includes("--check")) {
  let fail = false;
  const current = existsSync(target) ? readFileSync(target, "utf8") : "";
  if (current !== out) { console.error("docs check FAILED: docs/REFERENCE.md is stale. Run `npm run docs:build` and commit it."); fail = true; }
  const missing = namesMissingFromSystem(c);
  if (missing.length) { console.error(`docs check FAILED: docs/SYSTEM.md does not mention:\n  - ${missing.join("\n  - ")}`); fail = true; }
  if (fail) process.exit(1);
  console.log("docs check ok: REFERENCE.md is current and SYSTEM.md names every route, tool, event, table, env name and n8n workflow.");
} else if (args.includes("--require-docs-change")) {
  const base = args[args.indexOf("--require-docs-change") + 1];
  requireDocsChange(git(["diff", "--name-only", `${base}...HEAD`]), `since ${base}`);
} else if (args.includes("--staged")) {
  requireDocsChange(git(["diff", "--cached", "--name-only"]), "staged");
} else if (args.includes("--n8n-live")) {
  await n8nLive(c);
} else {
  process.stdout.write(out);
}
