# Playpot web

This Next.js app serves the Playpot platform pages and public ledger. The daily draw UI lives in the separate [Rollpot repository](https://github.com/punk8/roll_pot).

Run `pnpm install --frozen-lockfile`, `pnpm test`, then `pnpm build`. Copy `.env.example` to `.env.local` for local settings. Configure the platform contract addresses, `DATABASE_URL`, and `PLATFORM_INDEXER_SECRET` for a connected deployment. Apply `sql/platform_ledger.sql` before starting the indexer.

`GET /api/integrations/rollpot/events` publishes confirmed round events to Rollpot when `NEXT_PUBLIC_ROLLPOT_ROUNDS` is configured. Set `NEXT_PUBLIC_ROLLPOT_URL` so the app tile opens the separate Rollpot site.
