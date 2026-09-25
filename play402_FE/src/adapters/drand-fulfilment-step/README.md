# drand fulfilment step

The production-shaped bounded step for option A, where the chain is the state:
`RoundRandomness.bindings[roundKey]` holds the target round and `outcomes[roundKey].fulfilled`
says whether the beacon has been delivered. `runFulfilmentStep({ binding, nowSeconds }, { transport, submit })`
does at most one fetch and at most one submission for one bound round and remembers nothing.
Internal module; only the cron handler consumes it.

- `binding` is what the caller read from the chain: `{ roundKey: 0x + 64 hex, targetRound, fulfilled }`.
  `nowSeconds` is the clock as a canonical decimal string. Both dependencies must be functions.
- Due time is the planner's `timeOf(targetRound)` (exported here as `dueAtSeconds`).
- Outcomes, each a frozen `{ status, reason, fetches, submits, txHash }`:
  `done / already-fulfilled`; `not-due / target-not-due`; `failed / transport-failed`;
  `failed / invalid-response` (the planner's `validateBeaconResponse` refused the answer or its
  round); `failed / submit-failed`; `failed / invalid-receipt` (not a `0x` + 64 hex transaction
  hash); `submitted / fulfilment-submitted` with the hash.
- `submit` receives exactly `{ roundKey, targetRound, signature: [sigX, sigY] }` as decimal
  strings, the arguments of `RoundRandomness.fulfill`. Key, gas and nonce live in the submitter.
- Whatever the transport or the submitter throws is reported, never inspected. A duplicate
  submission reverts on chain with `AlreadyFulfilled`, so no deduplication happens here.

`readBinding` is exported so the cron handler validates pending lists the same way.
