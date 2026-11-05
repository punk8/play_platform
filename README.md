# Playpot platform

Playpot is the platform. Its daily draw is a separate app in [roll_pot](https://github.com/punk8/roll_pot), branded **Rollpot**. The current web release is a public introduction with an app directory and whitepaper; the older platform dashboards remain in source but their routes temporarily redirect to the introduction.

## Screenshots

These screenshots show the local demo environment. Balances, dates and rewards are sample chain data, not a live deployment.

**Platform overview** — dApp contributions and rewards across epochs.

![Playpot platform overview with contribution and reward charts](docs/screenshots/platform-overview.png)

**Treasury** — recorded revenue, asset balances and POT supply.

![Playpot treasury showing vault balance, reward reserve and POT supply](docs/screenshots/platform-treasury.png)

## Repository layout

- `playpot/` — Next.js public site and retained platform ledger API. Deploy this directory as the web project.
- `x402/` — platform Solidity contracts and tests.
- `play402_FE/` — platform operator, reward/indexing utilities, historical deployment rehearsals and the original x402 demo. This package retains legacy verification code; it is not the Rollpot web app.

## Local development

```sh
git submodule update --init --recursive
cd x402 && forge build && forge test
cd ../playpot && pnpm install --frozen-lockfile && pnpm test && pnpm build
```

The public introduction (`/`, `/apps`, `/whitepaper`, `/rollpot` and `/cashpot`) needs no database, platform contracts or wallet connection. For Vercel, set the project root to `playpot/`, `NEXT_PUBLIC_SITE_URL` to the assigned site URL, `NEXT_PUBLIC_ROLLPOT_URL` to the separate Rollpot website and `NEXT_PUBLIC_PLATFORM_DEMO=off`. The web project alone does not deploy the platform Solidity contracts or operator.

The retained ledger APIs need separate setup before use: start from `playpot/.env.example`, apply `playpot/sql/platform_ledger.sql` to a platform database, configure the platform contract addresses, and set `PLATFORM_INDEXER_SECRET` for `POST /api/platform/index`. The legacy `GET /api/integrations/rollpot/events` route remains in source; the independent Rollpot app now indexes its own chain events through Goldsky and does not depend on that route.

The public Vercel deployment has no scheduled platform indexer because the platform ledger is not configured. The old ten-minute Vercel cron is incompatible with a Hobby plan. Reintroduce scheduling only when the platform database, contracts, indexer secret and a suitable job runner are ready.

Set `NEXT_PUBLIC_ROLLPOT_URL=https://rollpot.playpot.fun/` so the platform app tile opens the independent Rollpot website. `/rollpot` is a local preview until that URL is configured.

The original mixed repository had committed environment files. This repository starts with fresh Git history and includes templates only. Create new deployment secrets; do not reuse any credential from the old repository.

`play402_FE` contains historical cross-app rehearsal and operator code. Its full legacy test suite expects root audit documents, combined contract artifacts and Node 20; it has not been migrated as a standalone release gate. The active platform web and Solidity tests are the verified split. When running a historical rehearsal, provide artifacts for both repositories and review its config before deployment.

CashPot is included as an isolated frontend workspace in
`playpot/feature-apps/cashpot/` and linked from the featured apps and app directory.
The normal Playpot build includes its assets. Run `pnpm test:cashpot` inside
`playpot/` for its imported checks. See the [integration notes](playpot/feature-apps/cashpot/README.md).
