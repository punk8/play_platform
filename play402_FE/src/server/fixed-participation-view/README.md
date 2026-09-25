# Isolated memory fixed participation views

This work-card-4 module models a finite local history capture lifecycle. It is not a database adapter, public authentication, application route, provider collector, wallet integration, or financial operation. Two instances using the same memory object are not evidence of cross-process recovery.

## Assembly and configuration

`new MemoryFixedViewStore(config)` pins one complete canonical configuration and realm for the store's entire lifetime, including after every grant is revoked. `new FixedParticipationViewService(store, config)` checks that binding on every transaction. `createFixedViewBinding(config)` returns a frozen `{ config, digest }`; invalid constructor configuration throws a fixed safe error.

Configuration requires `realmId`, nonempty unique `queries`, all six history `limits`, `maxEncodedBytes`, `maxGrants`, `maxViewsPerGrant`, and `maxStateBytes`. Each query is `{ queryId, query, source }`. Profiles share one scenario scope; their explicit accounts, rounds, assets, and sources remain fully bound. No capacity has a default. Configuration is capped at 65,536 bytes, 10,000 nodes, and depth 16; query/grant/view counts are at most 10,000, encoding at most 131,072 bytes, and whole state at most 16,777,216 bytes.

Only the trusted store assembly exposes async `issueTestGrant(accountId)`. Its `granted` reply includes a new random credential, a monotonic grant ID, and account ID. State retains only the credential digest. This does not reuse any cookie, grant, wallet identity, or authorization from the older local read service.

## Lifecycle

- `reserve(credential, { viewId, queryId }, expected)` creates `pending`; it never replaces an occupied view ID.
- `refresh(credential, oldHandle, expected)` replaces only that exact generation with a new pending generation. It does not restore old ready data after later failure.
- `publish(credential, handle, packet)` uses the independently reserved expectation and full capture codec. A ready generation accepts only exact canonical replay; a different valid packet conflicts.
- `observe(credential, handle)` returns pending or ready without rows or encoded contents.
- `read(credential, handle, pageIndex)` fully restores the saved capture, then checks the same grant, generation, expectation, and encoded value in the final transaction. Pending returns only pending and the handle.
- `release(credential, handle)` removes only that exact view; `revoke(credential)` removes only that grant and its views.
- `close()` synchronously closes one service instance without revoking shared grants.

Every handle contains `realmId`, `grantId`, `accountId`, `viewId`, `queryId`, and `generation`. Grant IDs and generations share a positive monotonic safe-integer sequence that is never reset or decreased. Every handle field is checked, preventing release/recreate and refresh ABA reuse.

Reserve and refresh copy the finite expectation before asynchronous work and match its full query/source profile and granted account. They intentionally do not claim that the remaining request, anchor, or capability semantics already form a valid history. Invalid history leaves pending until explicit refresh or release. Publish copies its finite packet before its first asynchronous boundary; it cannot replace the reserved expectation.

## Transactions, bounds, and faults

`FixedViewStore.transact(binding, operation, work)` is an internal trusted assembly port. Work receives detached mutable staged state and must be synchronous. A short promise queue serializes calls, including nested trusted calls, while each commit performs no asynchronous work. Full staged-state validation, exact JSON byte accounting, and detached frozen result copying all occur before atomic publication. Retaining state or result references cannot mutate committed state. Native promise rejections are consumed while rejecting asynchronous work; no thenable is awaited. This is not a sandbox for arbitrary executable callbacks or proxy reflection traps.

The memory state/result copier separately allows `maxStateBytes`, depth 32, and at most `maxStateBytes` nodes. It is descriptor-only and rejects accessors, custom prototypes, unsupported values, cycles, hidden properties, and symbol keys. These memory representation bounds do not widen or duplicate-charge the existing history packet limits. Each stored expectation still uses the original bounded copier, and every ready capture is fully restored against it. Whole-state accounting includes realm, binding digest, sequence, grant identities, handles, independent expected inputs, and JSON-escaped encoded strings.

`failNext(operation, mode)` retains one targeted `before-commit` or `after-commit` fault and does not affect grant issuance. A matching before-commit failure preserves all state and sequence. After commit, changed state yields `outcome-unknown`; read-only work or identical replay yields `storage-failure`. There is no automatic retry. Reserve/refresh unknown outcomes include their attempted handle for observing that exact generation; other failures do not expose it.

That observation only covers an unconfirmed commit inside the current memory invocation. It does not recover a lost response, terminated process, or missing credential. A stale handle or unauthorized credential describes current state, not an operation-history proof.

`snapshot()` is a trusted diagnostic returning detached, frozen internal state without raw credentials. It is not public history. Returned pages preserve `supplied-chain-checked` and `unverified`: canonical storage does not establish source completeness, authenticity, currentness, chain finality, authorization, or financial rights.

No migration, persistence, expiry, eviction, scheduled cleanup, source callback, network access, route, preview restart, or deployment is added here.
