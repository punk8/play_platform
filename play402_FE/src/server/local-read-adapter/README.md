# Isolated persistent local read adapter

This SA03 adapter exercises short-lived service instances against shared local storage. It is not a public login system, a deployed service, a Supabase integration, or a replacement for the existing local pages and endpoints.

`PersistentLocalReadService` accepts an access store, a read-only participation runtime, trusted session metadata, a local operator access code, and explicit realm/capacity settings. It registers no HTTP listener and accepts no purchase, synchronization, payment, clock, reset, or execution dependency. Its cookie identity is separate from the legacy read and purchase cookies.

## Shared state and authorization

The dedicated local storage realm binds the scenario, trusted account list, round, asset, page size, access-code identity, and explicit limits. A second instance with incompatible configuration must fail closed. Bearer tokens are random; only domain-separated token hashes are stored.

Each store callback is synchronous and runs inside a bounded transaction. No source read, request-spanning transaction, background timer, default expiry, or automatic eviction is used. `close()` wipes this instance's access-code buffer and prevents its further replies; it does not revoke a grant belonging to another instance. `disconnect` and successful reconnection rotate or remove the shared grant and its views explicitly.

Authorization is checked before source access and again at the final shared-state transaction. The final check is the read operation's authorization linearization point; it cannot retract a response already authorized and sent. Results delayed across a completed revocation or replaced query generation are rejected before publication.

## Fixed snapshots

A first-page request, including one reusing the same query identifier, reserves a fresh generation before reading the source. The adapter then captures every page of that verified fixed query within explicit page and byte bounds. Source reads occur outside storage transactions. Publication checks the original grant and generation again so a late read cannot restore a released, refreshed, or revoked view.

The persisted capture is validated on restoration, including its account/configuration bindings and complete fixed-page chain. Continuation and same-page reads use saved data, not the latest source. New purchases, projection updates, or a temporarily unavailable source cannot change a saved snapshot. Returned request correlation is refreshed without changing the saved snapshot identity, rows, range, or cursors.

A failed or interrupted capture may leave a pending slot. It remains explicitly replaceable by refresh and removable by release or disconnect. Capacity failures never evict another valid view. Persisted simulated pages are display evidence only; they do not create tickets, rewards, balances, or chain finality.

## Failure and recovery boundary

The service preserves the existing local reply envelope and safe error vocabulary. Invalid client input is rejected separately from invalid stored or source data. Internal exception messages, SQL, credentials, and stack traces are never returned. Storage and ambiguous write outcomes become safe query failures, not assurances that an operation rolled back.

There is no automatic retry after an unknown write result. A caller retaining its grant can observe its session, explicitly refresh a pending view, or disconnect. A newly committed grant whose response/token is lost can continue consuming capacity because no expiry policy has been authorized. Do not invent automatic cleanup or reset behavior; any operator recovery for inaccessible grants requires a separately bounded procedure. Instance shutdown is not that procedure.

The local migration and storage tests validate only the new isolated schema and disposable fixtures. Existing scenario tables, private preview configuration, legacy endpoints, and real cloud systems are outside this adapter's scope. Production identity, public transport protections, hosted database permissions, and deployment remain separate planning gates.
