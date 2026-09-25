# drand beacon task

One bounded step over a drand draw rehearsal scene: `runBeaconTask({ state, nowSeconds }, transport)`
performs at most one transport call and at most one scene transition, then returns
`{ status, reason, fetches, state }`. Internal test module only; nothing in `src` consumes it.

| Scene | Result | Fetches |
| --- | --- | --- |
| open | `idle / scene-not-bound` | 0 |
| bound, clock before the target time | `not-due / target-not-due` | 0 |
| bound and due | transport called with the decimal target round, beacon recorded: `recorded / beacon-recorded` | 1 |
| transport threw or rejected | `failed / transport-failed`, scene unchanged | 1 |
| response invalid or for another round | `failed / invalid-response`, scene unchanged | 1 |
| beacon recorded | result fixed: `fixed / result-fixed` | 0 |
| result fixed | `done / result-already-fixed` | 0 |

The clock is an input as a canonical decimal string of seconds, and the transport is injected by the
caller; the task knows no URL, never asks for "latest", never waits, repeats or defers, and never
inspects or echoes what a failing transport threw. When to call again is the caller's decision, the
same way the existing bounded technical task leaves scheduling outside itself.

The task validates nothing about beacons itself: the scene's `receiveBeacon` does, and an invalid
response leaves the scene exactly as it was.
