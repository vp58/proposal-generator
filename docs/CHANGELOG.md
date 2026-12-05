# Documentation changelog

One dated line per change that touched code, newest first. Required when a code change needs no other docs edit (AGENTS.md, "Documentation stays current").

- 2026-12-05: n8n exports: the sign-in gate and signed PDF email check addresses against the example.com placeholder domain, and the gate's refusal reason is `not_company_domain`.
- 2026-12-05: Proposal drawer order: Customer views now sit above Version history (Details, Customer views, Version history).
- 2026-12-05: View time and scroll length. The page beacon also records tab open time, idle time, distance scrolled, scroll-backs, page length and screen height (migration 0010). The proposal drawer shows a views summary, each view lists the new numbers, and the heatmap page has a stats strip.
- 2026-12-05: View heatmaps. The page beacon also records where the mouse rested, clicks and taps, and seconds on screen per 2% band of the page (migration 0009, `heat_json`). Each view's details have Open heatmap, a staff page with Mouse, Clicks and Scroll layers drawn over the proposal version the visitor saw, at their screen width.
- 2026-12-04: Dashboard spacing and alignment pass (CSS and markup only, no behaviour change). The table fits on every tab so hover buttons stay on screen, tablets up to 1000 px get the card list, version history and view rows share fixed columns, the publish dialog uses the shared tokens, the header avatar is one size on every page, and the chart range menus match the other dropdowns.
- 2026-12-04: "Proposals created" and "Customer views" charts each have a time range menu: 30 days (default), 90 days, 1 year, 3 years. Daily buckets up to 90 days, weekly for 1 year, monthly for 3 years, with a period total. The choice is saved per browser. The dashboard data now includes `view_times` (customer views only, last 3 years) for these charts.
- 2026-12-04: Dashboard row actions show on hover or keyboard focus only, so they no longer stay visible after closing a proposal with the mouse.
- 2026-12-04: Docs live in `docs/`. Added the generated reference (`docs/REFERENCE.md`), `npm run docs:build` and `docs:check`, the pre-commit hook, the GitHub Actions docs check, the deploy-time docs gate and the live n8n drift check.
