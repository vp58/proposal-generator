# Agent notes for the proposal generator

## Documentation stays current

- `docs/` is the single source for the system documentation. The dashboard Documentation page (Settings, Documentation) renders `docs/SYSTEM.md` from the deployed code, so the repo and the page never drift.
- Every change to code, routes, MCP tools, events, the database, env names, n8n workflows, emails, Slack messages or triggers updates `docs/SYSTEM.md` in the same commit, including its diagrams when the flow changes. An n8n change also re-exports the workflow JSON into `n8n/`.
- `docs/REFERENCE.md` is generated (routes, MCP tools, events, D1 tables, env names, Worker config, n8n workflows with their emails and Slack steps, npm scripts). Never edit it by hand: run `npm run docs:build` and commit it.
- The Documentation page (`/dashboard/docs`, staff sign-in only) shows `SYSTEM.md`, then `REFERENCE.md` and `CHANGELOG.md`. Env and secrets: names only, never values.
- Three automatic checks enforce this, all from `scripts/docs-reference.mjs` (`npm run docs:check`, alias `check:docs`):
  - **Pre-commit hook** (`.githooks/pre-commit`, installed by `npm install`): regenerates and stages `docs/REFERENCE.md`, refuses a commit that changes code with no docs change, and refuses one that leaves `SYSTEM.md` missing a name.
  - **GitHub Actions** (`.github/workflows/docs-check.yml`): the same checks on every pull request and every push to `main`.
  - **Deploy** (`npm run deploy:prod`): `docs:check` runs before `wrangler deploy`, so a deploy with stale docs stops. `docs:n8n-live` compares the live n8n workflows with the exports when API keys are piped in on stdin (`main=<key>` and `alt=<key>` lines, never argv or env); without keys it says "not checked" and moves on.
- A change that truly needs no docs edit (a typo fix, a refactor with no behaviour change) still adds a dated line to `docs/CHANGELOG.md`, so the docs record that someone looked.

## Proposal images

- Both image spots (cover beside the title, and the image beside How Acme fits) come from the Acme Image Generator (`generate_image`, style `photo-vector-website-illustration`, crop false).
- Floating on white, nothing cut off at any edge. One person or two people, one simple scene, one or two objects tied to the customer's company, process, workflow, department or product. No laptops, screens, charts or generic offices.
- `proposal_generate_cover` (gpt-image-2) is retired and kept unused. No OpenAI key is needed.

## Image orientation QA
Every proposal image is checked before it goes on a page: maps, documents, binders, signs, boards and screens must face the person using them. `checkImageOrientation` asks the Workers AI vision model (binding `AI`, Llama 4 Scout) literal questions about each object, and the code decides the defect: content facing the camera while the reader stands behind it, or mirrored text. Up to 3 reads, majority wins, a model error is unverified, never a pass. `proposal_create` and `proposal_update` refuse a failing hero_image or workspace_image with `image_qa_failed`, `proposal_publish` refuses failing or unverified images, and the MCP tool `proposal_check_image` lets the agent check each option and regenerate up to 3 times.

## HubSpot "Proposal generated" note

- Every non-test proposal gets one HubSpot note, about 2 minutes after `proposal_create`, associated to the customer company, the main contact (prepared_for) and the deal.
- The note lists only data that cannot change after generation: Proposal generated, customer, who generated it, time in ET, Slack channel, link to the agent conversation, draft and customer links, deal link and proposal ID.
- Never put price, plan, seats, line items, totals, term, dates, team, status or prepared-for in the note.
- The agent sets `generated_by`, `generated_by_email`, `slack_channel`, `slack_channel_id`, `agent_conversation_url`, `hubspot_deal_id`, `hubspot_company_id`, `hubspot_contact_id` and `contact_email` on create.
- Writer: The agent, with the agent's own HubSpot connection. Right after `proposal_create`, the agent calls the `proposal_hubspot_note` MCP tool (action `get`) for the exact note properties, creates the note with its HubSpot `createCrmObject` tool, then calls `proposal_hubspot_note` (action `record`) with the note id. Events: `hubspot.note_logged`, `hubspot.note_skipped`, `hubspot.note_failed`. No HubSpot key is stored in this Worker.
- Test proposals are recorded as skipped and never touch HubSpot.

## No word ever breaks across two lines

- Lines break only between words, everywhere in a proposal: web, tablet, phone, print and the signed PDF.
- Global CSS sets `overflow-wrap:normal`, `word-break:normal` and `hyphens:none`. Never add `overflow-wrap:anywhere`, `break-word` or `word-break:break-all` back.
- Hyphenated words ("12-month", "re-keyed") are wrapped in a no-wrap span by `keepWordsWhole`, so the line breaks before the word, not at its hyphen.
- The cover title sizes itself so its longest word fits on one line (`--lw` from `longestWordEm` plus a container query). A long name gets a smaller title, never a split word.
- `ndFit` in the page script is the safety net: any element whose own text is wider than its box shrinks its font until the word fits. The PDF builder runs it at Letter content width before printing.
- URLs may break only after a `/` (`wbrUrl`). The content hash breaks only between 8-character groups.
- QA: `npm run check:wrap` checks desktop, laptop, tablet, phone, small phone and Letter print widths, with six long customer names swapped in, and fails on any mid-word break or overflow. It runs automatically after `npm run deploy:prod`. Run it on any new proposal with `python3 scripts/check-word-wrap.py <url> --stress`.
- Publish gate: `proposal_publish` renders the draft in Cloudflare Browser Rendering at 1440, 1280, 768, 390, 360 and print widths (`checkLayout`, the same probe as `proposal_check_layout`) and refuses with `layout_qa_failed` on any word split across lines or cut off at the edge, or `layout_qa_unverified` if the check could not run. The agent runs `proposal_check_layout` on every draft before handing it back.

## Customer logo is always fetched

- The generator owns the logo. After every create and update, `ensureCustomerLogo` makes sure `fields.customer_logo` is an asset stored on this server (`customer-logo-<hash>.<ext>`), so the page, the PDF and the share image never depend on the customer's site answering a bot.
- If the agent set an https link, the generator downloads that file and stores it. If the logo is empty, it reads the header of `customer_website` (else the HubSpot company domain, else the `contact_email` domain) and takes the header logo image, then the schema.org Organization logo.
- Fetch order: a plain fetch with a Chrome user agent, then Cloudflare Browser Rendering when the site refuses or shows a captcha (it runs the JavaScript challenge like a person's browser).
- Checks: a real image (SVG, PNG, WebP or JPEG), no script inside an SVG, not a favicon, wider than tall (a wordmark, not a square icon), at least 100 px wide for raster files.
- `fields.customer_logo_source` records where the logo came from, or every page and file tried. A proposal with no logo gets a content warning, and publish fails until a logo is set or `customer_logo_none_reason` says the company truly has none.

## Mobile layout

- Phones (600 px and under) get one compact sticky header row: both logos left, Accept and the PDF button right. Summary and Investment links hide on phones. The header is solid white with no blur, so page content never ghosts through it.
- The Transformation Journey is a vertical rail on phones: each icon sits on one line that joins the steps, with the week, title and text beside it.
- Pricing stacks into one card per line item on phones: name and detail on top, then labelled Qty, unit price and annual subtotal rows, then the total. Each cell carries a `data-label`.
- Section padding is tighter on phones, and "Read the proposal" lines up with the button above it.
- QA: `npm run check:mobile` renders proposals at 320, 375, 390 and 768 px and fails on sideways scroll, anything past the screen edge, a phone header over 64 px, nav buttons under 36 px, text under 11 px, or a pricing header row on phones. It runs after `npm run deploy:prod`. Run it on any draft with `python3 scripts/check-mobile.py <url> --screenshots <dir>` and look at the phone screenshots.

## Connect MCP

- The dashboard header has a Connect MCP button. It shows setup for Claude web and desktop (custom connector URL `https://proposals.example.com/mcp`), Claude Code (`claude mcp add --transport http --scope user ps-proposals <url>`, then `/mcp` to sign in), and a personal key for clients that only take a header.
- Auth is per person, never a shared secret. `/mcp` answers 401 with `WWW-Authenticate: Bearer resource_metadata=...`. OAuth 2.1 lives in `src/mcp-connect.ts`: discovery at `/.well-known/oauth-protected-resource` and `/.well-known/oauth-authorization-server`, dynamic client registration at `/oauth/register`, PKCE S256 only, sign-in with the dashboard email plus Slack code, then an Allow screen. Redirects must be https or loopback http.
- The access token is a personal row in `api_keys` with label `mcp-oauth: <client>` or `mcp-key: <name>`. `requireActor` rejects any `mcp-` key whose email is no longer on the dashboard allowlist. People disconnect a client from the same modal (revokes the key).
- New people join `users` as `rep`; an existing role is never changed. Reps can list every proposal (`proposal_list`, same as the dashboard) but get, update and publish only their own.

## Dashboard design system

- One set of tokens in `BASE_CSS` (`src/dashboard.ts`) styles the dashboard, the sign-in page and the Connect MCP Allow and error pages (`AUTH_CSS`). Never add a second copy of the colors.
- Light and dark both ship. Dark follows the device setting (`prefers-color-scheme`). Every new color goes in both token blocks, and chart colors come from the `--c-*` tokens, never a hex value in the script.
- Text contrast meets WCAG AA in both schemes. Link text uses `--link`, not `--accent`.
- Every control works by keyboard with a visible focus ring: tabs, sort headers, table rows (Enter opens the detail panel, Escape closes it and returns focus).
- Phones and tablets (1000 px and under) get a card list instead of the wide table, plus a Sort menu. Phones (720 px and under) also get 40 px controls and a bottom-sheet Connect MCP window. The page never scrolls sideways.
- The desktop table always fits its card: the Company column takes the leftover width and truncates, so the hover buttons on the last column stay on screen on every tab. Never give a column a fixed width that makes the table scroll.
- Every data view has a loading skeleton, an empty state with a Clear filters button, and an error state with Try again.
- Charts draw at the real pixel width of their panel so axis text stays 11 px, and they redraw on resize.
- QA before deploy: render sign-in, dashboard, each tab, empty, loading, error, detail panel and Connect MCP at 1440 and 390 px in light and dark, and check for page errors and sideways scroll.

## Account menu and Settings

- Top right of every dashboard page is one account menu: the person's photo, name and "Acme". It opens Proposals, Settings, Documentation, Connect MCP and Sign out.
- `/dashboard/settings` holds Profile, Connect MCP (server URL, connected clients and keys, link to the setup modal at `/dashboard#mcp`), Documentation and Sign out.
