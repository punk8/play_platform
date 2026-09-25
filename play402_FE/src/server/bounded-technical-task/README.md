# Bounded technical task: isolated memory experiment

This module implements one reviewed SA05 experiment: `record-fixture-receipt-v1`. A trusted local fixture produces one immutable synthetic receipt in an effect store. A separate checkpoint store records confirmation of that receipt. Nothing in the application, routes, scripts, database, financial modules or default startup imports this experiment.

## Entry points

- `createTechnicalTaskBinding(config)` validates the complete explicit configuration and returns frozen configuration, fixture/intent digests and a stable work ID.
- `MemoryTechnicalTaskEffectStore(config)` offers asynchronous `observe(binding)` and atomic `ensureReceipt(binding)`.
- `MemoryTechnicalTaskCheckpointStore(config)` offers asynchronous `read(binding)` and atomic `recordCompletion(binding, receipt)`.
- `BoundedTechnicalTaskRunner(checkpointStore, effectStore, config, monotonicClock)` offers `invoke(context, request)` and read-only `observe(context, request)`.
- Each memory store has a synchronous, detached `snapshot()` and a trusted-test `failNext(operation, phase)` control. These are not public queries or administrative APIs.

Configuration has no defaults: a local-mock scenario scope/revision, realm, caller, task kind, fixture ID/content and explicit port-call, application, elapsed-time, input-byte and state-byte limits. Exact interfaces and bounds are in the root `SA05-BOUNDED-TASK-CONTRACT.md`.

The binding pins the entire normalized configuration, not just a checksum. The stable work ID includes the configured intent but not request/delivery correlation or per-call budgets. A changed configuration cannot reuse an existing store. Neither request nor delivery IDs allocate history or create more work. Stored cells are bounded independently and never evicted or reset to make room.

## Finite execution and evidence

One invocation reads the checkpoint, observes the effect, optionally ensures the one receipt, then optionally records completion. The maximum is four port calls and one effect-application attempt; each attempted call consumes its budget even on failure. No loop, timer, scan, implicit retry, lease or scheduled continuation is created. Each store uses a short synchronous operation before its asynchronous method returns; there is no cross-store lock or transaction.

The result distinguishes `completed`, `recoverable`, `unknown` and `needs-attention`, with explicit per-call evidence and usage. A checkpoint alone never proves the effect occurred. An unavailable observation is not absence. If an effect write is uncertain, earlier absence evidence is invalidated; the next explicit invocation observes the original work before any application. If completion recording fails, an independently confirmed effect remains confirmed.

Concurrent calls may both observe absence. The effect destination's atomic insert-or-replay prevents duplicate receipt creation; the runner's observations alone do not. The checkpoint independently records-or-replays the same expected receipt. Both stores validate and detach complete state/results before assignment.

Known pre-write failure and unknown acknowledgment are different. Targeted one-shot faults cannot overwrite an already pending fault, survive unrelated/invalid calls, and are consumed by the next matching validated operation. After-commit faults on real assignments report unknown; a no-write replay reports unavailable evidence, not an invented unknown write. Capacity failures preserve the previous cell without partial assignment.

## Clock and trust boundary

The supplied clock is trusted synchronous code returning nonnegative safe-integer milliseconds. It never changes the game's clock. The elapsed deadline is cooperative: equality with the limit prevents the next operation, but cannot cancel an already awaited port. Settled operation evidence is classified before a subsequent clock check; clock failure cannot erase a committed or uncertain write. Invalid input calls neither ports nor clock.

Accidentally returned ordinary native Promises are rejected as clock values and their rejections are consumed without awaiting them. Handler attachment may itself invoke Promise constructor/species hooks. Caller-tampered Promise internals remain invalid, but their independently created rejection cannot be guaranteed handled without prohibited object/global changes. The clock and ports are trusted executable test facilities, not an untrusted-code sandbox. Arbitrary thrown diagnostics are never exposed.

The context is a structurally checked trusted test context, not authentication. No credential, signer, administrator endpoint, network call, provider, financial callback or real authority is introduced. Plain-data snapshots and independent expected receipts are fully checked; checksums do not create identity, money or rights.

## Recovery limits

Recovery tests retain the original two memory stores and create new runner instances. Losing the authoritative effect store ends this guarantee, even if an empty checkpoint and the same work/configuration remain. A new effect store is a new isolated experiment, not recovery. The completed-checkpoint/absent-effect check detects only one subset of lost-store inconsistencies.

`recoverable` means a safe stop with retained evidence, not a guarantee that an unchanged retry can finish. Fixed configuration ceilings can intentionally be insufficient; no caller may raise them or reset the store to bypass a capacity failure. No process durability, task table, Supabase adapter, hosted timeout, scheduler, real round/result/reward operation or deployment is claimed.

## Local verification

Run only these non-database tests from the frontend directory:

```sh
node --import tsx --test --test-concurrency=1 tests/bounded-technical-task*.test.mjs
```

The functional suite, independent boundary vectors and closure/consumer guard cover the reviewed contract. The fixed `abc` hash and canonical identity/state expectations are computed independently of runtime helpers. Full regression, counts, review findings and excluded environments are recorded separately in the project's development ledger.
