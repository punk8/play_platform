# drand draw rehearsal scene

An isolated scene that binds a completed freeze to one future League of Entropy `evmnet` beacon,
records that beacon once, and fixes one result by mapping the beacon's randomness onto the frozen
roster. It is the first reviewed consumer of the drand round planner and the random ticket mapper.
Internal test module only; nothing in `src` consumes it except the bounded beacon task.

The scene is opened with its source, mapping algorithm, lead in rounds and failure policy already
fixed (`executionProfile: 'drand-bound-rehearsal-v1'`). The existing `freeze-only-awaiting-provider`
scene is never upgraded; this scene consumes its `FreezeRecord` as data and never imports the
freeze fixture or the evidence module.

Operations take plain data and return `{ applied, state }`; states are frozen plain data that
survive JSON round-trips and are re-derived on every read, so a stored request, beacon or result
that is not exactly what this module would produce is rejected as `INVALID_STATE`.

- `openDrawScene(config)` requires exactly `sceneId`, `realmId`, `scope`, `source`, `mapping`,
  `marginRounds` (no default), `failurePolicy: 'unmappable-final-no-redraw'` and
  `rulesVersion: 'playpot-v1.3-20260909'`; a source that disagrees with the planner's chain
  constants is `SOURCE_MISMATCH`.
- `bindFreeze({ state, freeze, bindingTimestampSeconds })` validates the whole freeze record
  (fixture authority, realm and scope, digests, a roster whose batches tile `1...totalTickets`),
  refuses an empty roster (`EMPTY_ROSTER`), plans the target round with the planner and derives
  one `requestId` from the scene, its configuration digest, the freeze, the ticket set digest and
  the target round. Rebinding the same freeze is idempotent; any other freeze is `ALREADY_BOUND`.
  The binding clock is an input because the fixture's virtual clock is not a wall clock.
- `receiveBeacon({ state, response })` accepts a drand v2 `{ round, signature }` for the bound
  round only (`ROUND_MISMATCH` otherwise); the same signature again is a no-op and a different one
  is `BEACON_CONFLICT`. Nothing is ever overwritten.
- `fixResult({ state })` computes `sha256(sigX || sigY)` exactly as drand and the Solidity library
  do, maps it with the mapper at width 256, and locates the ticket owner in the frozen roster.
  An unmappable value is a final result with `ticketNumber: null`; there is no redraw.

Every result carries `assurance: 'beacon-accepted-as-supplied; on-chain verification is
authoritative'`: the rehearsal proves the flow and the arithmetic, not the beacon's authenticity,
which `DrandEvmnet.verify` establishes on chain. The beacon-to-ticket chain is checked against
`tests/drand-draw-vectors.json`, produced independently in Python and read by the forge suite as
well.

This module does not fetch, verify, pay, refund, persist, decide what happens after an unmappable
value, or make drand the approved provider.
