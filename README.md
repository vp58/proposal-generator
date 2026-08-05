# Proposal Generator

An edge-hosted proposal generator. Create branded, designed proposal pages
through an API (or an MCP endpoint), publish each one to a unique public URL,
and capture the recipient's Accept/sign event. It runs as a single
[Cloudflare Worker](https://developers.cloudflare.com/workers/) backed by a
[D1](https://developers.cloudflare.com/d1/) SQLite database, so there is nothing
to host but the Worker itself.

Think of it as a lightweight, self-hosted alternative to hosted proposal and
quoting tools, for teams that would rather own the code.

## What it does

- Public proposal pages at `https://your-domain/p/:slug` (full designed layout:
  hero, cover letter, executive summary, business case, pricing, testimonials,
  social proof, and an Accept button).
- API-key based create / edit / publish, plus an MCP-style `/mcp` endpoint for
  AI tool calls.
- One-time admin bootstrap to mint the first API key.
- D1-backed ownership, versioning, a lifecycle event log, and an outbox for
  webhook writebacks.
- Outbox drain with retries and dead-letter handling, to push events
  (`proposal.accepted`, etc.) to n8n / a CRM / Slack.
- Images and fonts are stored in D1 and served by the Worker, so a published
  proposal is fully self-contained.

## Quickstart

Requires a Cloudflare account and Node 18+.

```bash
git clone https://github.com/vp58/proposal-generator.git
cd proposal-generator
npm install

# 1. Create the D1 database and paste the returned id into wrangler.toml
npx wrangler d1 create proposal_generator

# 2. Apply the schema locally, then run the Worker
npm run db:migrate:local
npm run dev
```

Open the printed `http://localhost:8787/` to see the API landing page.

### Configuration

- `wrangler.toml` holds non-secret config: `APP_BASE_URL`, `BRAND_NAME` (the
  sending company's brand shown on proposals), and the D1 `database_id`.
- Secrets go in `.dev.vars` locally (copy `.dev.vars.example`) or via
  `npx wrangler secret put <NAME>` in production. See below.

| Name | Purpose |
| --- | --- |
| `ADMIN_BOOTSTRAP_TOKEN` | One-time bearer to mint the first API key. |
| `N8N_PROPOSAL_WEBHOOK_URL` | Where outbox jobs are POSTed on drain (optional). |
| `N8N_SHARED_SECRET` | HMAC secret so the receiver can verify outbox payloads. |

### Deploy to production

```bash
# Set your account id and domain in wrangler.prod.toml, then:
npx wrangler d1 migrations apply proposal_generator --remote --config wrangler.prod.toml
npx wrangler secret put ADMIN_BOOTSTRAP_TOKEN --config wrangler.prod.toml
npx wrangler secret put N8N_PROPOSAL_WEBHOOK_URL --config wrangler.prod.toml
npx wrangler secret put N8N_SHARED_SECRET --config wrangler.prod.toml
npx wrangler deploy --config wrangler.prod.toml
```

## Create your first API key

Use the bootstrap token once to create a rep or service key:

```bash
curl -X POST http://localhost:8787/api/admin/api-keys \
  -H "Authorization: Bearer $ADMIN_BOOTSTRAP_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"email":"jane@example.com","name":"Jane Doe","role":"rep","label":"cli"}'
```

Store the returned `psprop_...` key securely and use it as the bearer token for
all subsequent API and MCP calls.

## Try the sample proposal

A synthetic sample payload is in [`samples/sample-proposal.json`](samples/sample-proposal.json)
(fictional company and testimonials). With the Worker running and an API key
exported as `PROPOSAL_API_KEY`:

```bash
export PROPOSAL_API_KEY=psprop_...
bash samples/create-sample.sh
```

The script creates and publishes the sample and prints its public
`/p/:slug` URL so you can see a fully rendered proposal immediately.

## API surface

- `POST /api/proposals` create a draft
- `PATCH /api/proposals/:id` update fields/sections (optimistic `version`)
- `POST /api/proposals/:id/publish` publish
- `POST /api/assets` upload a proposal image
- `POST /api/fonts` upload a brand font (woff2)
- `GET  /p/:slug` public rendered proposal
- `POST /mcp` MCP tool calls (`proposal_create`, `proposal_get`,
  `proposal_update`, `proposal_publish`, `proposal_status`)
- `POST /api/outbox/drain` send queued webhook jobs (admin/service key)

## Webhook writebacks

The app enqueues an outbox job on create, update, publish, and accept. It does
not call your webhook live; instead you drain the outbox on a schedule:

```bash
# Dry run first (lists eligible jobs, sends nothing):
curl -X POST "https://your-domain/api/outbox/drain?dry_run=true&limit=1" \
  -H "Authorization: Bearer $SERVICE_API_KEY"

# Then send:
curl -X POST "https://your-domain/api/outbox/drain?limit=1" \
  -H "Authorization: Bearer $SERVICE_API_KEY"
```

Run the drain from n8n on a timer or a Cloudflare Cron Trigger. Each payload is
signed with `N8N_SHARED_SECRET` so the receiver can verify authenticity.
Failures retry with backoff and land in `dead_letter` after too many attempts.

## License

MIT. See [LICENSE](LICENSE).
