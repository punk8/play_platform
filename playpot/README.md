# Playpot web

This Next.js app serves Playpot's prelaunch introduction, interactive mechanism, app directory and public whitepaper. The daily draw UI lives in the separate [Rollpot repository](https://github.com/punk8/roll_pot).

Use the pinned package manager (`pnpm@10.10.0`): run `pnpm install --frozen-lockfile`, `pnpm test`, then `pnpm build`. The public pages do not require a wallet connection, contracts or a database. Run `pnpm dev` for local development.

The public routes are `/`, `/apps`, `/whitepaper`, `/rollpot` and `/cashpot`. Set `NEXT_PUBLIC_ROLLPOT_URL=https://rollpot.playpot.fun/` to open the independent Rollpot site; otherwise its entry opens the local preview. X links point to [PlayPotFun](https://x.com/PlayPotFun).

The previous Kingdom dashboard, Founding, House, Distributions, Support, Treasury and Bond routes temporarily redirect to the introduction. Their implementation and the ledger APIs are retained for later integration; restoring those pages also requires restoring their wallet-provider boundary. Public pages do not load that wallet provider.

### Public whitepaper

`src/content/whitepaper.json` is the complete, standalone whitepaper. It explains the ecosystem, reserves, incentives, participation, governance and economic safeguards without referring readers to earlier drafts. The website and PDF share this content source. Whitelist applications and subscription pricing are excluded from the introduction and app-entry pages; the substantive whitepaper chapters remain available.

Regenerate `public/whitepaper/playpot-kingdom-whitepaper.pdf` with `python3 scripts/build-whitepaper.py` after editing the text (requires `reportlab` and `Pillow`). Inspect the rendered pages before publishing. Supplied source documents are not modified. The kingdom illustration comes from the supplied reference HTML and is optimized as `public/playpot/kingdom-journey.webp`.

### Retained platform services

Copy `.env.example` to `.env.local` for local settings. Configure the platform contract addresses, `DATABASE_URL`, and `PLATFORM_INDEXER_SECRET` for a connected ledger deployment. Apply `sql/platform_ledger.sql` before starting the indexer. `GET /api/integrations/rollpot/events` publishes confirmed round events to Rollpot when `NEXT_PUBLIC_ROLLPOT_ROUNDS` is configured.

### CashPot feature app

CashPot source and its existing tests live in `feature-apps/cashpot/`. Both the home
page and `/apps` link to `/cashpot`. `pnpm install --frozen-lockfile` installs both
workspaces; `pnpm build` and `pnpm dev` compile CashPot before starting Next.js.
Run `pnpm test:cashpot` for the imported wallet, adapter and screen tests. The
frontend starts unconfigured; no contracts or backend services are deployed. See
[CashPot integration notes](feature-apps/cashpot/README.md) for provenance, public
configuration, isolated development and remaining service limitations.
