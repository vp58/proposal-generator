# Proposal Generator: System Documentation

Internal only. Shown at `/dashboard/docs` behind the staff sign-in. This file is the single source: the page renders it directly, so the repo and the page never drift.

**Keeping it current:** every pull request that changes `src/`, `n8n/`, `migrations/` or a `wrangler*.toml` must update this file in the same PR. `npm run docs:check` fails the deploy, the commit and the pull request when a route, MCP tool, event, database table, environment name or n8n workflow in the code is missing here, or when the generated reference is stale (see [Keeping this document current](#keeping-this-document-current)).

## Contents

1. [What it is](#what-it-is)
2. [Where it is hosted](#where-it-is-hosted)
3. [Architecture](#architecture)
4. [Proposal lifecycle, end to end](#proposal-lifecycle-end-to-end)
5. [Data model](#data-model)
6. [Routes and triggers](#routes-and-triggers)
7. [MCP tools and auth](#mcp-tools-and-auth)
8. [n8n workflows](#n8n-workflows)
9. [Emails and Slack messages](#emails-and-slack-messages)
10. [HubSpot](#hubspot)
11. [Publish flow and QA gates](#publish-flow-and-qa-gates)
12. [Version history](#version-history)
13. [Signing and the signed copy](#signing-and-the-signed-copy)
14. [View tracking](#view-tracking)
15. [Dashboard, sign-in and Settings](#dashboard-sign-in-and-settings)
16. [Configuration and secrets](#configuration-and-secrets)
17. [Deploy](#deploy)
18. [Monitoring, failure modes and runbook](#monitoring-failure-modes-and-runbook)
19. [Ownership and links](#ownership-and-links)
20. [Keeping this document current](#keeping-this-document-current)

## What it is

The proposal generator turns a sales conversation into a branded, signable Acme proposal web page.

- **Who uses it:** Acme reps ask the agent (the Acme AI teammate) in Slack. The agent calls this app's MCP tools to create, edit and publish the proposal.
- **What the customer sees:** a public page at `proposals.example.com/p/<slug>`, with a Download PDF button and an Accept and sign form.
- **What happens on signing:** the app stores an audit record, renders a signed PDF, and tells n8n. n8n DMs the rep, celebrates in `#sales-proposals`, and emails the signed PDF.
- **What staff see:** the dashboard at [proposals.example.com/dashboard](https://proposals.example.com/dashboard), with every proposal, its status, edits and customer views.

## Where it is hosted

| Piece | Where | Link |
|---|---|---|
| Web app, API, MCP server | Cloudflare Worker `proposal-generator`, your Cloudflare account | [Workers dashboard](https://dash.cloudflare.com/REPLACE_WITH_YOUR_ACCOUNT_ID/workers/services/view/proposal-generator/production) |
| Domain | `proposals.example.com`, a Workers custom domain on the `example.com` zone (Cloudflare manages DNS and the certificate) | [Live site](https://proposals.example.com/dashboard) |
| Database | Cloudflare D1 `proposal_generator` (id from `wrangler d1 create`), binding `DB` | [D1 in Cloudflare](https://dash.cloudflare.com/REPLACE_WITH_YOUR_ACCOUNT_ID/workers/d1) |
| Images, fonts | Stored as rows in D1 (`proposal_assets`, `fonts`), served by the Worker | |
| PDF and layout QA | Cloudflare Browser Rendering, binding `BROWSER` | |
| Image QA | Workers AI vision model (Llama 4 Scout), binding `AI` | |
| Scheduled retries | Worker cron trigger `*/5 * * * *` | |
| Code | GitHub `vp58/proposal-generator`, live branch `main` | [Repo](https://github.com/vp58/proposal-generator/tree/main) |
| Acme n8n | `your-instance.app.n8n.cloud`: event router, rep DM, celebration, sign-in code DM | [n8n](https://your-instance.app.n8n.cloud) |
| Second n8n (optional) | `your-second-instance.app.n8n.cloud`: signed PDF emails through a Gmail credential (`sales@example.com` in this doc) | [n8n](https://your-second-instance.app.n8n.cloud) |
| Proposal author | Your AI agent (any MCP client), with a proposal-writing skill or prompt | n/a |


## Architecture

```mermaid
flowchart LR
  rep([Rep in Slack]) -->|asks| dash[AI agent<br/>proposal skill]
  dash -->|MCP over HTTPS<br/>OAuth or key| mcp
  staff([Staff browser]) -->|Slack code sign-in| dashb
  cust([Customer browser]) -->|/p/slug| pub

  subgraph CF[Cloudflare: Acme, Inc. account]
    subgraph W[Worker proposal-generator]
      mcp[/mcp<br/>MCP tools/]
      api[/api/*<br/>REST/]
      pub[/p/* public pages<br/>signed copy, PDF/]
      dashb[/dashboard<br/>Settings, Docs/]
      oauth[/oauth, /.well-known<br/>Connect MCP/]
      cron[[cron every 5 min<br/>drainPending]]
    end
    d1[(D1 proposal_generator)]
    br[Browser Rendering]
    ai[Workers AI]
  end

  mcp --> d1
  api --> d1
  pub --> d1
  dashb --> d1
  oauth --> d1
  mcp --> br
  mcp --> ai
  pub --> br
  cron --> d1
  cron -->|POST event + HMAC| n8nps

  subgraph N8[n8n]
    n8nps[main n8n<br/>proposal-generator-events]
    login[main n8n<br/>proposal-dashboard-login]
    mail[second n8n<br/>proposal-signed-email]
  end
  dashb -->|sign-in code, staff check| login
  n8nps -->|forward accepted| mail
  n8nps --> slack[(Slack: rep DM,<br/>#sales-proposals)]
  login --> slack
  mail --> gmail[(Gmail sales@example.com)]
  dash -->|createCrmObject note| hs[(HubSpot)]
```

**Source files**

| File | Owns |
|---|---|
| `src/index.ts` | Router, proposal API, MCP server and tools, templates and rendering, publish and accept, outbox and cron, QA (image, layout), logo fetch |
| `src/dashboard.ts` | Dashboard, sign-in, staff check, view tracking, Settings and Docs pages, design tokens |
| `src/mcp-connect.ts` | OAuth 2.1 for Connect MCP, personal MCP keys |
| `src/og.ts` | Share images (`/og/*.png`) and favicons |
| `src/team-headshots.ts`, `team-headshots.json` | Team photos for the Team section and dashboard owner avatars |
| `src/case-logos.ts`, `src/social-proof-library.json` | Case study logos and the social proof library |
| `src/signature.ts`, `src/signature-font.ts` | Signature rendering on the signed copy |
| `docs/SYSTEM.md` | This document |
| `n8n/*.json` | Exported copies of the live n8n workflows |
| `migrations/*.sql` | D1 schema |
| `scripts/` | Link, word-wrap, mobile and docs checks |

## Proposal lifecycle, end to end

```mermaid
sequenceDiagram
  autonumber
  actor Rep
  participant the agent
  participant W as Worker
  participant DB as D1
  participant HS as HubSpot
  actor Cust as Customer
  participant N as main n8n
  participant M as second n8n
  Rep->>The agent: "Make a proposal for Acme"
  The agent->>W: proposal_match_social_proof, proposal_check_image
  the agent->>W: proposal_create (fields, sections)
  W->>DB: insert proposals, event proposal.created
  W-->>The agent: draft_url, hubspot_note
  the agent->>W: proposal_hubspot_note get
  the agent->>HS: create "Proposal generated" note
  the agent->>W: proposal_hubspot_note record (note id)
  the agent->>W: proposal_check_layout
  the agent-->>Rep: draft link
  Rep->>The agent: edits
  the agent->>W: proposal_update (version check)
  Rep->>The agent: "publish"
  The agent->>W: proposal_publish
  W->>W: content, logo, image and layout QA gates
  W->>DB: status published, event, outbox proposal.published
  Rep->>Cust: sends public link
  Cust->>W: GET /p/slug (view recorded)
  Cust->>W: POST accept (name, email, signature, consent)
  W->>DB: status accepted, audit event, outbox proposal.accepted
  W->>N: POST event (HMAC signed)
  N->>N: DM rep, post #sales-proposals
  N->>M: forward accepted event
  M->>W: GET signed.pdf
  M->>M: PDF QA, Gmail internal copy + signer receipt
```

**Status values:** `draft` → `published` → `accepted`. `archived` exists in the schema. A draft can only be accepted after publish (`409 proposal_not_published`). A proposal past `valid_through` refuses acceptance (`410 proposal_expired`).

```mermaid
stateDiagram-v2
  [*] --> draft: proposal_create
  draft --> draft: proposal_update
  draft --> published: proposal_publish (QA gates pass)
  published --> published: proposal_update
  published --> accepted: customer signs
  accepted --> [*]
  draft --> archived
  published --> archived
```

## Data model

```mermaid
erDiagram
  users ||--o{ proposals : owns
  users ||--o{ api_keys : has
  proposals ||--o{ proposal_events : logs
  proposals ||--o{ outbox_jobs : queues
  proposals ||--o{ proposal_views : records
  proposals ||--o{ proposal_assets : stores
  proposals ||--o{ proposal_versions : snapshots
  oauth_clients ||--o{ oauth_codes : issues
  users { text id PK  text email  text role }
  api_keys { text id PK  text user_id FK  text key_hash  text label }
  proposals { text id PK  text owner_user_id FK  text company_name  text slug  text status  int version  text fields_json  text sections_json  text rendered_html }
  proposal_events { text id PK  text proposal_id FK  text event_type  text data_json  text created_at }
  outbox_jobs { text id PK  text proposal_id FK  text event_type  text payload_json  text status  int attempts  text next_attempt_at }
  proposal_views { text id PK  text proposal_id FK  text kind  text viewed_at  text city  text device  int seconds  int is_bot  int is_internal }
  proposal_assets { text proposal_id FK  text name  blob data }
  proposal_versions { text id PK  text proposal_id FK  int version  text actor_user_id  text reason  text sections_json }
  fonts { text name PK  blob data }
  dashboard_codes { text email PK  text code_hash  text expires_at }
  dashboard_logins { text id PK  text email  text event }
  dashboard_staff { text email PK  int active  text checked_at }
  oauth_clients { text client_id PK }
  oauth_codes { text code PK }
```

| Table | Migration | Purpose |
|---|---|---|
| `users` | 0001 | People and roles (`rep`, `manager`, `admin`, `service`) |
| `api_keys` | 0001 | Hashed bearer keys: service keys, `mcp-oauth:` and `mcp-key:` personal keys |
| `proposals` | 0001 | One row per proposal: fields, sections, rendered HTML, status, version |
| `proposal_events` | 0001 | Audit log: `proposal.created`, `proposal.updated`, `proposal.published`, `proposal.accepted`, `hubspot.note_*`, `layout_qa.checked` and more |
| `outbox_jobs` | 0001 | Events waiting for n8n: `pending`, `retrying`, `sent`, `dead_letter` |
| `proposal_assets` | 0002 | Images (hero, workspace, customer logo) |
| `fonts` | 0003 | Uploaded fonts |
| `proposal_views`, `dashboard_codes`, `dashboard_logins` | 0004 | View tracking, sign-in codes, sign-in audit |
| `dashboard_staff` | 0005 | Cached "is a current employee" answer from Slack |
| `oauth_clients`, `oauth_codes` | 0006 | Connect MCP OAuth |
| (columns on `proposal_views`) | 0007 | Region, time zone, network, OS, browser, language, seconds, scroll, last section |
| `proposal_versions` | 0008 | Append-only full snapshot of every saved version (`created`, `updated`, `backfill`). Never updated or deleted |
| (column `heat_json` on `proposal_views`) | 0009 | View heatmap: screen width and height, page height, mouse rest points, clicks and taps, seconds on screen per 2% band |
| (columns `open_seconds`, `idle_seconds`, `scroll_px`, `scroll_ups`, `page_px`, `screen_px` on `proposal_views`) | 0010 | View time and scroll length: tab open time, idle time, distance scrolled, scroll-backs, page length and screen height |

The exact columns live in [`migrations/`](https://github.com/vp58/proposal-generator/tree/main/migrations). The diagram shows the main columns only.

## Routes and triggers

**Triggers**

| Trigger | What fires it | What it does |
|---|---|---|
| Cron `*/5 * * * *` | Cloudflare schedule | `drainPending`: sends up to 20 due outbox jobs to n8n |
| Accept | Customer submits the form | Writes the audit event, queues `proposal.accepted`, drains the outbox right away |
| Publish | `proposal_publish` MCP tool or `POST /api/proposals/:id/publish` | Runs QA gates, queues `proposal.published` |
| Sign-in code | Staff enters email on `/dashboard` | Worker calls main n8n `proposal-dashboard-login`, which DMs the code in Slack |
| Staff recheck | Any signed-in request, at most once per 24 hours per person | Worker asks main n8n (`mode: check`) whether the person is still an active full Slack member |
| View | Any load of `/p/:slug` or `/p/:slug/signed` | Inserts a `proposal_views` row; the page beacon `POST /v/ping` adds seconds and scroll |

**Routes**

| Method | Path | Auth | Purpose |
|---|---|---|---|
| GET | `/health` | none | Health check |
| GET | `/robots.txt`, `/favicon*`, `/apple-touch-icon*` | none | Crawl rules, icons |
| GET | `/og/:id/:hash.png` | none | Share image |
| GET | `/font/:name` | none | Fonts |
| GET | `/team/:slug.jpg` | none | Team headshots |
| GET | `/p/:slug` | none (published only) | Customer proposal page |
| GET | `/p/:slug/img/:name` | none | Proposal images |
| GET | `/p/:slug/signed` | none (accepted only) | Signed copy |
| GET | `/p/:slug/signed.pdf` | none (accepted only) | Signed PDF from Browser Rendering |
| POST | `/v/ping` | none | View beacon (can only grow an existing row) |
| GET | `/app/proposals/:id` | link holder | Internal draft preview |
| POST | `/api/proposals` | bearer | Create |
| GET, PATCH | `/api/proposals/:id` | bearer | Read, update |
| POST | `/api/proposals/:id/publish` | bearer | Publish |
| POST | `/api/proposals/:id/accept` | none | Customer acceptance |
| GET | `/api/proposals/:id/events` | bearer | Event log |
| POST | `/api/proposals/:id/hubspot-note` | bearer | Record the HubSpot note |
| POST | `/api/proposals/:id/customer-logo` | bearer | Set the customer logo |
| POST | `/api/assets`, `/api/fonts` | bearer | Upload image or font |
| POST | `/api/admin/api-keys` | admin, service | Create an API key |
| POST | `/api/outbox/drain` | admin, service | Drain the outbox now |
| GET | `/api/hubspot-notes/pending`, `/api/logos/pending` | bearer | Audit lists |
| POST | `/mcp` | bearer (OAuth or key) | MCP server |
| GET | `/.well-known/oauth-protected-resource`, `/.well-known/oauth-authorization-server`, `/.well-known/openid-configuration`, and the `/.well-known/oauth-protected-resource/mcp` and `/.well-known/oauth-authorization-server/mcp` variants | none | OAuth discovery |
| POST | `/oauth/register` | none | Dynamic client registration |
| GET, POST | `/oauth/authorize` | dashboard session | Sign-in and Allow screen |
| POST | `/oauth/token` | PKCE | Token exchange |
| GET, POST | `/dashboard/api/mcp-keys` | session | List and create personal MCP keys |
| POST | `/dashboard/api/mcp-keys/revoke` | session | Revoke a key or connected client |
| GET | `/dashboard` | session | Dashboard |
| GET | `/dashboard/settings` | session | Settings |
| GET | `/dashboard/docs` | session | This document |
| GET | `/dashboard/api/data` | session | Dashboard data |
| POST | `/dashboard/api/proposals/:id/publish` | session (owner or admin) | Publish from the dashboard, same gates as `proposal_publish` |
| GET | `/dashboard/api/proposals/:id/history` | session | Version history: who, when, what changed |
| GET | `/dashboard/proposals/:id/versions/:n` | session | Read-only view of one past version |
| GET | `/dashboard/views/:viewId/heatmap` | session | Heatmap of one customer view: mouse, clicks, scroll |
| GET | `/dashboard/views/:viewId/heatmap/frame` | session | The proposal as it read at view time with the heat drawn on it (same-origin frame) |
| POST | `/dashboard/login`, `/dashboard/verify` | none | Sign-in code request and check |
| GET | `/dashboard/logout` | none | Sign out |

## MCP tools and auth

The MCP server is `https://proposals.example.com/mcp` (streamable HTTP, JSON-RPC).

| Tool | What it does |
|---|---|
| `proposal_create` | Create a draft. Returns `draft_url` and the HubSpot note to write |
| `proposal_list` | List proposals with status, owner and links |
| `proposal_get` | Full content of one proposal |
| `proposal_update` | Replace fields or whole sections; `version` must match |
| `proposal_publish` | Publish after QA gates. Customer-visible |
| `proposal_match_social_proof` | Rank case studies for the customer profile |
| `proposal_check_image` | Orientation QA on a generated image |
| `proposal_check_layout` | Word-wrap and overflow QA at six widths |
| `proposal_hubspot_note` | Get the note body, then record the note id |
| `proposal_status` | Events and HubSpot note state |
| `proposal_generate_cover` | Retired. Kept for old drafts only |

**Auth**

- **the agent:** a service API key.
- **People (Connect MCP):** OAuth 2.1 with PKCE S256 and dynamic client registration. Sign-in uses the same email plus Slack code as the dashboard, then an Allow screen. The token is a personal `api_keys` row labeled `mcp-oauth: <client>`. A header-only client can use a personal key (`mcp-key: <name>`).
- **Allowlist:** any `mcp-` key stops working when its email can no longer sign in to the dashboard.
- **Roles:** reps list every proposal but get, update and publish only their own. Admin and service can act on all.

## n8n workflows

| Workflow | Instance | Webhook path | Export in repo |
|---|---|---|---|
| Proposal Generator > Proposal Accepted > notify rep | main | `proposal-generator-events` | [`n8n/proposal-accepted-notify-rep.main.json`](https://github.com/vp58/proposal-generator/blob/main/n8n/proposal-accepted-notify-rep.main.json). Import it into your main n8n |
| Proposal Generator > Dashboard > sign-in code DM | main | `proposal-dashboard-login` | [`n8n/dashboard-login-code.main.json`](https://github.com/vp58/proposal-generator/blob/main/n8n/dashboard-login-code.main.json). Import it into your main n8n |
| Proposal Generator > Proposal Accepted > email signed PDF | second | `proposal-signed-email` | [`n8n/signed-pdf-email.alt.json`](https://github.com/vp58/proposal-generator/blob/main/n8n/signed-pdf-email.alt.json). Import it into your second n8n |

All calls from the Worker carry the shared secret in `x-proposal-token`, and outbox events also carry an HMAC of the body in `x-proposal-signature`.

**Accepted event: notify rep**

```mermaid
flowchart TD
  A[Webhook proposal-generator-events] --> B{event_type is<br/>proposal.accepted?}
  B -- no --> C[Ignore] --> R2[Respond: ignored]
  B -- yes --> D[Find rep in Slack by email]
  D --> E[Build DM] --> F[DM the rep] --> G[Check Slack result]
  G --> H[Forward to alt<br/>proposal-signed-email]
  H --> I[Find rep + specialist] --> J[Build celebration]
  J --> K[Post to #sales-proposals with image]
  K --> L{Image failed?}
  L -- yes --> M[Post without image] --> R1
  L -- no --> R1[Respond: delivered]
```

**Signed PDF email**

```mermaid
flowchart TD
  A[Webhook proposal-signed-email] --> B[Plan emails:<br/>validate URLs, test rules,<br/>recipients, dedupe key]
  B --> C{Proceed?}
  C -- no --> S[Skipped]
  C -- yes --> D[Fetch signed.pdf] --> E[PDF QA gate]
  E --> F{Internal copy<br/>already sent?}
  F -- no --> G[Gmail: internal copy] --> H[Mark sent]
  F -- yes --> H2[Already sent]
  H --> I{Send signer receipt?}
  H2 --> I
  I -- yes --> J[Gmail: signer receipt] --> K[Record]
  I -- no --> K
```

**Sign-in code DM**

```mermaid
flowchart TD
  A[Webhook proposal-dashboard-login] --> B[Find person in Slack by email]
  B --> C[Check: @example.com, full member,<br/>not guest, bot or deactivated]
  C --> D{mode check or<br/>not active?}
  D -- yes --> E[Answer active true or false, no DM]
  D -- no --> F[DM the 6-digit code] --> G[Answer sent true]
```

## Emails and Slack messages

```mermaid
flowchart LR
  acc((proposal.accepted)) --> dm[Slack DM to rep]
  acc --> cel[#sales-proposals celebration]
  acc --> int[Email: internal copy<br/>signed PDF attached]
  acc --> rec[Email: signer receipt<br/>signed PDF attached]
  login((sign-in request)) --> code[Slack DM: 6-digit code]
  create((proposal_create)) --> note[HubSpot note by the agent]
```

| Message | Channel | From | To | Trigger | Rules |
|---|---|---|---|---|---|
| Rep DM | Slack DM | n8n Slack bot | Proposal owner | `proposal.accepted` | |
| Celebration | Slack `#sales-proposals` | n8n Slack bot | Channel | `proposal.accepted` | Falls back to text if the image fails |
| Internal copy | Gmail | `sales@example.com` (sender name: your executive sponsor) | Rep, every Team member with an @example.com address, `sales@example.com` | `proposal.accepted` | Signed PDF attached. Sent once per proposal and acceptance time |
| Signer receipt | Gmail | `sales@example.com` | Signer, Team on CC | `proposal.accepted` | Signed PDF attached. Reply-To set by the plan step |
| Sign-in code | Slack DM | n8n Slack bot | The staff member | Dashboard sign-in | Only active full Slack members |

**Test proposals** (company name starts with "TEST CLIENT" or `is_test`): emails go to @example.com addresses only, never the rep, and Team addresses become `alex+<name>@example.com` aliases. A user@example.com signer gets no receipt. HubSpot is skipped.

## HubSpot

- **What:** one "Proposal generated" note per real proposal, on the company, main contact and deal.
- **Who writes it:** the agent, with the agent's own HubSpot connection. The Worker stores no HubSpot key.
- **How:** `proposal_hubspot_note` (`get`) returns the note body and association ids. The agent creates the note, then calls `record` with the note id.
- **Contents:** only facts that cannot change: generated, customer, who generated it, time in ET, Slack channel, the agent conversation link, draft and customer links, deal link and proposal id. Never price, plan, seats, dates or status.
- **Events:** `hubspot.note_logged`, `hubspot.note_skipped`, `hubspot.note_failed`.
- **Fields the agent sets on create:** `generated_by`, `generated_by_email`, `slack_channel`, `slack_channel_id`, `agent_conversation_url`, `hubspot_deal_id`, `hubspot_company_id`, `hubspot_contact_id`, `contact_email`.
- **Accepted event:** carries `hubspot_deal_id` for downstream use. The Worker does not change deal stages itself.

## Publish flow and QA gates

```mermaid
flowchart TD
  P[proposal_publish] --> A{Content rules pass?}
  A -- no --> X1[422 content_rules_failed]
  A -- yes --> B[ensureCustomerLogo]
  B --> C{Logo present or<br/>none reason set?}
  C -- no --> X1
  C -- yes --> D[Image orientation QA<br/>Workers AI, 3 reads]
  D -- fail or unverified --> X2[422 image_qa_failed]
  D -- pass --> E[Layout QA in Browser Rendering<br/>1440, 1280, 768, 390, 360, print]
  E -- fail --> X3[422 layout_qa_failed]
  E -- unverified --> X4[422 layout_qa_unverified]
  E -- pass --> F[status published<br/>event + share image + outbox]
```

**Publish from the dashboard:** unpublished proposals show a Publish button on row hover and in the detail panel. It calls `POST /dashboard/api/proposals/:id/publish`, which runs the same `publishProposalForActor` gates. Only the owner or an admin can publish.

## Version history

- **Storage:** every create and update writes a full snapshot to `proposal_versions` (migration 0008). Rows are append-only. The migration backfilled each proposal's current version.
- **Dashboard:** open a proposal, then Version history (the last section, below Customer views). Each entry shows who, when, and the fields and sections that changed, with a link to view that version read-only.
- **Older edits:** edits saved before snapshots existed show who, when and which parts changed (from `proposal_events`), but not the old content, which was never stored.

## Signing and the signed copy

- **Form:** signer name, title, email, typed signature, company legal name, PO number, billing email, consent checkbox.
- **Audit record (event `proposal.accepted`):** every form field, consent text, time, IP, country, user agent, proposal version and a SHA-256 of the exact content signed.
- **Race safety:** the status update only succeeds from `published`, so a double submit records once.
- **Signed copy:** `/p/:slug/signed` shows the proposal with the signature block. `/p/:slug/signed.pdf` renders it in Browser Rendering.
- **Delivery:** the outbox sends `proposal.accepted` to main n8n, which forwards to second n8n for the emails.

## View tracking

- **Recorded on every load:** time, city, region, country, time zone, network name, device, OS, browser, language, referrer host and path, and a hashed visitor id. IP addresses are never stored.
- **Excluded from counts:** bots and link previews (`is_bot`), loads by signed-in staff or clicks from the dashboard (`is_internal`), and draft previews.
- **Beacon:** `POST /v/ping` reports active seconds, deepest scroll and last section. It can only increase an existing row from the last 6 hours.
- **Heatmap (from 2026-12-05):** the same beacon sends `hm`: screen width (`w`) and height (`vh`), page height (`H`), mouse rest points `m` as `[x, y, weight]` in document pixels (sampled 4 times a second while the tab is visible and the mouse is over the page, 8 px grid, repeats merged into the weight, capped at 2,000 points by merging neighbours), clicks and taps `c` as `[x, y, touch]` (up to 400), and `d`, seconds each of 50 equal bands of the page spent on screen. It always sends the full running state, so the latest ping replaces `heat_json`. `cleanHeat` clamps every number and drops anything else. No keystrokes, text or element names are recorded.
- **View time and scroll length (from 2026-12-05):** the beacon also sends `o` (wall-clock seconds the page has been open, visible or not), `i` (visible seconds with no scroll, mouse, touch or key input for 30+ seconds), `sd` (total pixels scrolled, up and down), `su` (times the reader scrolled back up 300+ px to reread), `ph` (page height) and `vh` (screen height). `viewTimes` clamps them, and `recordViewPing` only grows the counters. `seconds` stays the visible time, so active time is `seconds - idle_seconds`. The drawer shows a per-proposal summary (total time, average per view, longest view, average read depth, views read to the end, total screens scrolled) and each view lists time on page (active and idle), tab open, scrolled, page length and scrolled back up. The heatmap page shows the same numbers plus the 2% band with the most time on screen. Screens are pixels divided by the visitor's own screen height.
- **Heatmap viewer:** in a view's details, Open heatmap goes to `/dashboard/views/:viewId/heatmap` (staff sign-in). It has three layers: Mouse (where the pointer rested, blue to red), Clicks (numbered in order, red for clicks and amber for taps) and Scroll (seconds each band was on screen, dark for never seen, with a dashed line at the deepest point). The page is drawn by `/dashboard/views/:viewId/heatmap/frame`, which renders the proposal version saved at the time of the view (latest `proposal_versions` row at or before `viewed_at`) at the visitor's screen width, with the Accept form disabled, and paints the heat on a canvas over it. The frame is same-origin only (`x-frame-options: SAMEORIGIN`). Router pattern: `/dashboard/views/(pv_[0-9a-f]{32})/heatmap(/frame)?`.
- **Dashboard:** click Views on any proposal for the full list and per-view details.

## Dashboard, sign-in and Settings

```mermaid
sequenceDiagram
  actor S as Staff
  participant W as Worker
  participant N as main n8n
  participant SL as Slack
  S->>W: POST /dashboard/login (email)
  W->>W: @example.com or extra list? rate limit 5 per hour
  W->>N: email, code, mode send
  N->>SL: users.lookupByEmail
  N->>SL: DM code (active full member only)
  N-->>W: sent true or false
  W-->>S: same generic answer either way
  S->>W: POST /dashboard/verify (code)
  W-->>S: HMAC-signed HttpOnly cookie, 14 days
```

- **Access:** every current Acme employee: an @example.com address on an active, full Slack member. Former staff drop out within 24 hours of Slack deactivation. If n8n or Slack is down, a person confirmed in the last 3 days stays signed in.
- **Codes:** 6 digits, 10 minutes, 5 tries, 5 requests per hour.
- **Account menu (top right):** your photo and name open a menu with Settings, Documentation, Connect MCP and Sign out.
- **Settings:** your profile, Connect MCP (connected clients and keys) and a link to this documentation.
- **Documentation:** this page, rendered from `docs/SYSTEM.md`.
- **Dashboard features:** KPIs, status tabs, filters and search, owner avatars, Views list with details, edits count, detail panel with links, copy customer link, light and dark mode, phone layout.

## Configuration and secrets

Names only. Values live in Cloudflare Worker secrets and are never in the repo.

| Name | Kind | Used for |
|---|---|---|
| `APP_BASE_URL` | var | Absolute links (`https://proposals.example.com`) |
| `DB` | D1 binding | Database |
| `AI` | Workers AI binding | Image QA |
| `BROWSER` | Browser Rendering binding | PDF and layout QA, logo fetch fallback |
| `ADMIN_BOOTSTRAP_TOKEN` | secret | First admin key creation |
| `N8N_PROPOSAL_WEBHOOK_URL` | secret | main n8n event webhook. The sign-in hook is derived from it (`proposal-dashboard-login`) |
| `N8N_SHARED_SECRET` | secret | `x-proposal-token` and HMAC signature to n8n |
| `DASHBOARD_SESSION_SECRET` | secret | Session cookie and code hashing (32+ characters) |
| `DASHBOARD_ALLOWED_EMAILS` | var or secret | Extra user@example.com addresses that may request a code |
| `OPENAI_API_KEY` | secret, optional | Only the retired `proposal_generate_cover` tool |

## Deploy

```mermaid
flowchart LR
  A[Branch from main] --> B[PR to main]
  B --> C[Merge] --> D[npm run deploy:prod]
  D --> E[check:links + check:docs] --> F[wrangler deploy -c wrangler.prod.toml]
  F --> G[check:wrap + check:mobile] --> H[Verify live, screenshot]
```

- **Token:** org Cloudflare token for account `REPLACE_WITH_YOUR_ACCOUNT_ID`.
- **Migrations:** `npx wrangler d1 migrations apply proposal_generator --remote --config wrangler.prod.toml`.
- **Rollback:** `npx wrangler rollback <version-id> --config wrangler.prod.toml`. Every deploy note records the rollback version.
- **Rule:** fetch and rebase first so a deploy never reverts another agent's live change.

## Monitoring, failure modes and runbook

| Symptom | Likely cause | Check | Fix |
|---|---|---|---|
| Rep got no DM or email after a signature | Outbox job `retrying` or `dead_letter` | Dashboard detail panel delivery state, `outbox_jobs` | Fix n8n, then `POST /api/outbox/drain` with an admin key. Dead jobs stop after 8 tries; reset them to `pending` |
| Retries | Exponential: attempts² minutes, max 1 hour | `outbox_jobs.last_error` | |
| Nobody can sign in | n8n login webhook down or Slack token broken | main n8n executions for the sign-in workflow | Repair the workflow. Recently confirmed staff stay in for 3 days |
| "Sign-in is not set up yet" | `N8N_PROPOSAL_WEBHOOK_URL` missing | Worker secrets | Set the secret |
| 503 `dashboard_not_configured` | `DASHBOARD_SESSION_SECRET` missing or short | Worker secrets | Set a 32+ character secret |
| Publish refused | A QA gate failed | The 422 message names the gate | Fix the content, image or logo, then publish again |
| Signed email missing | alt workflow failed or PDF QA failed | second n8n executions | Rerun the execution. The dedupe key stops double sends |
| MCP client 401 | Key revoked or person left | `api_keys`, staff check | Reconnect from Settings |
| Health | | [`/health`](https://proposals.example.com/health) | |

Errors are visible in Cloudflare Workers logs and n8n execution lists. There is no paging alert on this Worker today.

## Ownership and links

| Area | Owner |
|---|---|
| Product and decisions | Your team |
| Code and deploys | Contributors and agents, per `AGENTS.md` |
| main n8n workflows | Acme n8n |
| second n8n email workflow | the second n8n |

- [Live dashboard](https://proposals.example.com/dashboard)
- [Repository](https://github.com/vp58/proposal-generator/tree/main)
- [Agent rules (AGENTS.md)](https://github.com/vp58/proposal-generator/blob/main/AGENTS.md)
- [Pull requests](https://github.com/vp58/proposal-generator/pulls?q=is%3Apr)
- [Cloudflare Worker](https://dash.cloudflare.com/REPLACE_WITH_YOUR_ACCOUNT_ID/workers/services/view/proposal-generator/production)
- [main n8n](https://your-instance.app.n8n.cloud), [second n8n](https://your-second-instance.app.n8n.cloud)

## Keeping this document current

- **Rule:** any change to code, routes, MCP tools, events, the database, env names, n8n workflows, emails, Slack messages or triggers updates this file in the same commit, diagrams included (`AGENTS.md`, "Documentation stays current"). An n8n change also re-exports the workflow into `n8n/`.
- **Generated reference:** `docs/REFERENCE.md` lists every route, MCP tool, event, D1 table, env name, Worker setting, n8n workflow (with its emails and Slack steps) and npm script, straight from the code. `npm run docs:build` regenerates it. It shows below this guide on the Documentation page.
- **Pre-commit hook** (`.githooks/pre-commit`, installed by `npm install`): regenerates the reference, refuses a commit that changes code without a written docs change, and refuses one that leaves a name out of this file.
- **GitHub Actions** ("Docs check"): the same rules on every pull request and every push to the live branch.
- **Deploy:** `npm run deploy:prod` runs `docs:check` before `wrangler deploy`, so stale docs stop the deploy. `docs:n8n-live` compares the live n8n workflows with the exports in `n8n/` and fails on drift.
- **Changelog:** a code change that needs no other docs edit still adds a dated line to `docs/CHANGELOG.md`.
- **Rendering:** the Documentation page bundles `docs/` at build time, so a deploy always ships the matching docs.
