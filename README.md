# Playpot platform

Playpot is the platform. Its daily draw is a separate app in [roll_pot](https://github.com/punk8/roll_pot), branded **Rollpot**.

## Screenshots

These screenshots show the local demo environment. Balances, dates and rewards are sample chain data, not a live deployment.

**Platform overview** — dApp contributions and rewards across epochs.

![Playpot platform overview with contribution and reward charts](docs/screenshots/platform-overview.png)

**Treasury** — recorded revenue, asset balances and POT supply.

![Playpot treasury showing vault balance, reward reserve and POT supply](docs/screenshots/platform-treasury.png)

## Repository layout

- `playpot/` — Next.js platform site and public ledger API. Deploy this directory as the web project.
- `x402/` — platform Solidity contracts and tests.
- `play402_FE/` — platform operator, reward/indexing utilities, historical deployment rehearsals and the original x402 demo. This package retains legacy verification code; it is not the Rollpot web app.

## Local development

```sh
git submodule update --init --recursive
cd x402 && forge build && forge test
cd ../playpot && pnpm install --frozen-lockfile && pnpm test && pnpm build
```

Use `playpot/.env.example` for local configuration. Apply `playpot/sql/platform_ledger.sql` to the platform database. The platform indexer runs at `POST /api/platform/index` and requires `PLATFORM_INDEXER_SECRET`. The web app exposes confirmed Rollpot events at `GET /api/integrations/rollpot/events` when `NEXT_PUBLIC_ROLLPOT_ROUNDS` is set. Rollpot reads that endpoint using its server-only `PLATFORM_EVENTS_URL`; it never connects to this database.

Set `NEXT_PUBLIC_ROLLPOT_URL` to the separately deployed Rollpot website so the platform dApp tile links to it. `/rollpot` is a simple local placeholder until that URL is configured. Both apps must use the same chain ID and Rollpot round contract address.

The original mixed repository had committed environment files. This repository starts with fresh Git history and includes templates only. Create new deployment secrets; do not reuse any credential from the old repository.

`play402_FE` contains historical cross-app rehearsal and operator code. Its full legacy test suite expects root audit documents, combined contract artifacts and Node 20; it has not been migrated as a standalone release gate. The active platform web and Solidity tests are the verified split. When running a historical rehearsal, provide artifacts for both repositories and review its config before deployment.
