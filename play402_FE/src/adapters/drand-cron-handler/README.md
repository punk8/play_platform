# drand cron handler

`handleBeaconCron({ authorization, nowSeconds }, { secret, listPending, transport, submit })` is one
tick of the beacon job, framework-free: the future Next.js route hands it the header and the clock,
and a platform job runner decides when ticks happen. Internal module; nothing in `src` consumes it yet.

- `secret` is 32–256 printable ASCII characters without spaces (`INVALID_CONFIG` otherwise); the
  header must equal `Bearer <secret>` exactly, compared through SHA-256 digests. Anything else is
  `{ ok: false, status: 'unauthorized' }` before the rest of the input is even looked at, and
  `listPending` is not called.
- `listPending()` returns at most 100 chain bindings (`{ roundKey, targetRound, fulfilled }`).
  A malformed or oversized list is `invalid-pending`; a reader that throws is `pending-failed`,
  without the error being inspected. Neither fetches nor submits.
- The first binding that is unfulfilled and due (`dueAtSeconds` from the fulfilment step) gets one
  fulfilment step: `{ ok: true, status: 'stepped', roundKey, step }`. Nothing due is
  `{ ok: true, status: 'idle', pending }`. One step per tick; the rest wait for the next tick.
- The handler keeps no memory between ticks: the chain marking a round fulfilled is what stops it
  being stepped again.

Reading environment variables, building the HTTP route and configuring the job schedule belong to
the testnet card, where the RPC and the gas key exist.
