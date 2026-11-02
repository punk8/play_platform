# CashPot feature app

Imported from the private `mikelxc/cash-pot-contracts` repository, `apps/web`, at
commit `836cf13c48929cd5d9737ea026468f525e3f59ec` (the committed `main` frontend).
This imports the frontend source, its tests, their historical pool-observation
fixture and the favicon. Contracts, services,
deployment artifacts and local unpublished changes are not part of this import.

CashPot appears on Playpot's home page and app directory at `/cashpot`. It remains
an isolated Vite document: its hash routes, wallet lifecycle and global CSS retain
their existing behavior without changing the Next.js public site's providers or
styles. The app's ecosystem link returns to `/apps` on the same site.

From `playpot/`:

```sh
pnpm install --frozen-lockfile
pnpm test:cashpot
pnpm build
pnpm dev
```

The root build and dev commands first compile CashPot into `public/cashpot/`.
That generated directory is ignored by Git. A Next.js rewrite serves its HTML
at `/cashpot`; assets use the `/cashpot/` base. App cards use a normal anchor to
load this independent document. For CashPot hot reload, run
`pnpm --filter @playpot/cashpot dev` and open `/cashpot/` on the printed Vite URL.

Public build-time configuration retains the upstream Vite names:

- `VITE_CASH_POT_RPC_URL`: explicit read RPC (no default).
- `VITE_CASH_POT_POSITION`: exact owner-position contract address.
- `VITE_CASH_POT_RUNTIME_HASH`: trusted deployed runtime fingerprint for local writes.

Pass these as public environment variables before building. Never put secrets in
Vite variables. With no configuration, the app shows its existing unavailable
state and does not invent balances or deployments. Wallet execution still needs
loopback RPC, chain 31337, the immutable owner, matching runtime/state, fresh
simulations and individual review. No live-chain execution is enabled here.

The preserved ALM preview, local-vault read view and pool research tabs remain.
Their `/api/alm` read services are not included in Playpot; without separately
configured services they show unavailable states. Vite's development proxy still
supports an explicitly started local reader at port 8787. This PR does not
configure a production backend or import later local CashPot/testnet work.

The upstream adapter and screen tests are kept alongside the source. See the
[upstream integration guide](https://github.com/mikelxc/cash-pot-contracts/blob/836cf13c48929cd5d9737ea026468f525e3f59ec/apps/web/README.md)
for the exact supported actions, receipt checks and existing limitations.
