# Contributing

Thanks for your interest in improving Proposal Generator.

## Development

```bash
npm install
cp .dev.vars.example .dev.vars   # then fill in local values
npm run db:migrate:local
npm run dev
```

Type-check before opening a PR:

```bash
npm run typecheck
```

## Guidelines

- Keep the Worker self-contained: no external runtime dependencies beyond
  Cloudflare Workers + D1.
- Never commit secrets or real customer data. Secrets belong in `.dev.vars`
  (gitignored) or `wrangler secret put`. Use `example.com` / placeholder values
  in code, docs, and fixtures.
- Run `npm run typecheck` and confirm the sample proposal still renders.
- Open a PR with a clear description of the change and why.
