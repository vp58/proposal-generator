# Proposal Generator

An edge-hosted proposal generator. Create branded, designed proposal pages
through an API or an MCP server, publish each one to a unique public URL,
capture the recipient's signature, and see exactly how every customer read it.
It runs as a single [Cloudflare Worker](https://developers.cloudflare.com/workers/)
backed by a [D1](https://developers.cloudflare.com/d1/) SQLite database.

Think of it as a lightweight, self-hosted alternative to hosted proposal and
quoting tools, for teams that would rather own the code. It is built to be
driven by an AI agent (Claude or any MCP client): the agent writes the
proposal, the generator enforces the design, content and QA rules.

The brand shipped in this repo is a placeholder ("Acme"). All people, customers,
case studies, logos, ratings and links are fictional sample data. Replace them
with your own before you use it.

## What it does

**Proposal pages**
- Public proposal pages at `https://your-domain/p/:slug`: sticky nav with both
  logos, split hero, CEO letter with signature, executive summary, "how it fits"
  questions, why us, business case, rollout timeline, pricing, security,
  team (with headshots), social proof with matched case studies, terms and an
  Accept button.
- Accept and sign in the page: typed signature in a script font, audit record
  (IP, user agent, content hash), a signed copy at `/p/:slug/signed` and a
  designed server-side signed PDF (Cloudflare Browser Rendering).
- Quote expiry, test-proposal handling, print and PDF layouts, phone layout,
  share (Open Graph) images and favicons generated on the edge.

**API and MCP**
- API-key based create, edit and publish, with optimistic versioning.
- An MCP server at `/mcp` with tools for create, get, update, publish, status,
  list, social proof matching, image QA, layout QA and a CRM note.
- Connect MCP: OAuth 2.1 with PKCE and dynamic client registration, so anyone
  on the team can connect Claude (web, desktop or Claude Code) or another MCP
  client with their own sign-in. Personal keys for header-only clients.

**QA gates (publish refuses until they pass)**
- Content rules: no placeholders, no vague commercial terms ("approximately",
  "TBD"), exactly three case studies with logos and fit lines, one-line summary
  bullets.
- Word-wrap and layout QA: no word ever splits across two lines, checked at
  desktop, laptop, tablet, phone and print widths.
- Image orientation QA with Workers AI (documents, maps and screens must face
  the person using them).
- Customer logo is fetched and stored automatically from the customer's site.

**Dashboard (staff only)**
- Every proposal with status, owner, days open, edits and views, filter tabs,
  sorting, search, and charts with a time range menu (30 days, 90 days, 1 year,
  3 years).
- Detail panel with Details, Customer views and Version history, in that order.
- Publish from the dashboard, copy the customer link, open the proposal.
- **Version history:** who saved each version, when, and a field-by-field diff
  (old text struck through, new text highlighted). Open any old version as a
  read-only page.
- **View tracking:** every customer view with time on page, active and idle
  time, tab open time, read depth, distance scrolled, scroll-backs, device and
  location. Team members, bots and draft links are excluded.
- **Heatmaps:** for each view, where the mouse rested, every click and tap in
  order, and seconds on screen for each part of the page, drawn over the exact
  proposal version the visitor saw, at their screen width. No keystrokes or
  typed text are recorded.
- Account menu, Settings (profile, Connect MCP, keys) and a Documentation page
  that renders `docs/` from the deployed code. Light and dark mode.
- Sign-in by email plus a 6-digit code delivered by your own webhook (the
  bundled n8n workflow sends it as a Slack DM).

**Integrations**
- Lifecycle events (`proposal.created`, `proposal.published`,
  `proposal.accepted`, and more) go through an outbox with retries and
  dead-letter handling to an n8n webhook, signed with a shared secret.
- Example n8n workflows in `n8n/`: notify the rep and celebrate in Slack on
  signature, email the signed PDF, and send the dashboard sign-in code.
- HubSpot "Proposal generated" note payload for the agent to write with its own
  HubSpot connection (no CRM key lives in the Worker).

## Quickstart

Requires a Cloudflare account and Node 18+.

```bash
git clone https://github.com/vp58/proposal-generator.git
cd proposal-generator
npm install

# 1. Create the D1 database and paste the returned id into wrangler.toml
npx wrangler d1 create proposal_generator

# 2. Local secrets
cp .dev.vars.example .dev.vars   # then fill in values

# 3. Apply the schema locally, then run the Worker
npm run db:migrate:local
npm run dev
```

Open the printed `http://localhost:8787/` to see the landing page, and
`/dashboard` for the staff dashboard.

### Configuration

- `wrangler.toml` holds non-secret config: `APP_BASE_URL`, the D1
  `database_id`, and the Workers AI (`AI`) and Browser Rendering (`BROWSER`)
  bindings.
- Secrets go in `.dev.vars` locally (copy `.dev.vars.example`) or
  `npx wrangler secret put <NAME>` in production.

| Name | Purpose |
| --- | --- |
| `ADMIN_BOOTSTRAP_TOKEN` | One-time bearer to mint the first API key. |
| `DASHBOARD_SESSION_SECRET` | Signs dashboard session cookies. |
| `DASHBOARD_ALLOWED_EMAILS` | Optional extra dashboard addresses outside your staff domain. |
| `N8N_PROPOSAL_WEBHOOK_URL` | Where outbox events are POSTed (optional). |
| `N8N_SHARED_SECRET` | HMAC secret so the receiver can verify outbox payloads. |

### Make it yours

- **Brand:** search and replace `Acme` and `example.com`. The nav logo is in
  `src/brand-logo.ts`, the CEO signature in `src/signature.ts`, the favicon mark
  in `src/og.ts` and `src/dashboard.ts`.
- **Staff domain:** `STAFF_RE` in `src/dashboard.ts` decides who can request a
  dashboard sign-in code.
- **Social proof:** `src/social-proof-library.json` (case studies, tagged by
  industry, size, region, department and workflow type) and `src/case-logos.ts`
  (their logos). Use only public, verifiable items.
- **Team:** headshots in `src/team-headshots.ts`, work addresses in
  `TEAM_EMAILS` in `src/index.ts`.
- **Image generator:** `GENERATED_IMAGE_HOSTS` in `src/index.ts` lists the hosts
  proposal images may come from.

### Deploy to production

```bash
# Set your account id, D1 id and domain in wrangler.prod.toml, then:
npx wrangler d1 migrations apply proposal_generator --remote --config wrangler.prod.toml
npx wrangler secret put ADMIN_BOOTSTRAP_TOKEN --config wrangler.prod.toml
npx wrangler secret put DASHBOARD_SESSION_SECRET --config wrangler.prod.toml
npx wrangler secret put N8N_PROPOSAL_WEBHOOK_URL --config wrangler.prod.toml
npx wrangler secret put N8N_SHARED_SECRET --config wrangler.prod.toml
npm run deploy:prod
```

`deploy:prod` runs the public link check and the docs check before
`wrangler deploy`.

## Create your first API key

Use the bootstrap token once to create a rep or service key:

```bash
curl -X POST http://localhost:8787/api/admin/api-keys \
  -H "Authorization: Bearer $ADMIN_BOOTSTRAP_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"email":"jane@example.com","name":"Jane Doe","role":"rep","label":"cli"}'
```

Store the returned `psprop_...` key securely and use it as the bearer token for
API and MCP calls.

## Try the sample proposal

A synthetic sample payload is in [`samples/sample-proposal.json`](samples/sample-proposal.json)
(fictional company, people and case studies). With the Worker running and an
API key exported as `PROPOSAL_API_KEY`:

```bash
export PROPOSAL_API_KEY=psprop_...
bash samples/create-sample.sh
```

The script creates and publishes the sample and prints its public `/p/:slug`
URL. Publishing runs the layout QA in Browser Rendering, so the first local run
downloads a headless browser.

## Documentation

- [`docs/SYSTEM.md`](docs/SYSTEM.md): the whole system end to end, with
  diagrams: hosting, architecture, lifecycle, data model, routes, MCP tools and
  auth, n8n workflows, emails, publish gates, version history, signing, view
  tracking and heatmaps, dashboard, configuration, deploy and runbook.
- [`docs/REFERENCE.md`](docs/REFERENCE.md): generated from the code (routes,
  MCP tools, events, tables, env names, n8n workflows). Run `npm run docs:build`.
- [`docs/CHANGELOG.md`](docs/CHANGELOG.md) and [`AGENTS.md`](AGENTS.md).

A pre-commit hook, a GitHub Action and the deploy script all run
`npm run docs:check`, which fails when a route, tool, table, env name or n8n
workflow is missing from the docs.

## License

MIT. See [LICENSE](LICENSE).
