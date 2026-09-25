# Isolated source diagnostics

SA04 first slice: pure, local-only diagnostics for synthetic index-source observations. This is not a GraphQL client, a provider verifier, a business-row mapper, public authorization, fixed-page storage or a leaderboard cache. Nothing registers this module with the application or the SA03 store.

## Entry points

- `diagnoseSource(expectation, observation, limits)` checks one synthetic observation against independently supplied trusted expectations. Clean complete responses become `empty` or `nonempty`; not-ready, unavailable, query-error and partial-error remain separate. Invalid input, capacity and binding mismatch expose only bounded safe errors.
- `compareSourceObservations(leftExpectation, leftObservation, rightExpectation, rightObservation, limits)` validates both requests separately, then compares stable source/query/reference evidence. Request IDs correlate individual reads; they are not stable fixed-view identity. Results are metadata-only `compatible`, `conflict` or `insufficient-evidence`.
- `readSourceDiagnostics(expectation, read, limits)` captures trusted expectations and limits, calls one supplied in-memory reader, and diagnoses its result. Rejection is sanitized; there is no retry, timer, HTTP or database client.

The reader is **trusted executable fixture code**, not untrusted data or a sandbox. It can execute code before returning, and JavaScript promise/thenable assimilation occurs before JSON validation. The data copier's no-accessor guarantee does not apply to arbitrary callback or promise behavior. Only use a controlled in-memory callback here. Data-copy work is bounded; the module does not impose a wall-clock timeout on an unresolved callback, cancel it, or install background work.

## Input contract

Every declared field is required; missing evidence uses explicit `null` or `unknown`. Extra fields are rejected.

| Value | Required fields |
| --- | --- |
| Binding | `scope` (local-mock ScenarioScope), `sourceId`, `deploymentId`, `modelVersion`, `queryKey`, `requestId` |
| Expectation | `binding`, `reference` (Point or null), `capabilities` |
| Capabilities | `fixedReference`, `historical`: supported / unsupported / unknown |
| Point | `domainId`, nullable `branchId`, unsigned canonical integer-string `position`, nonnegative safe-integer `observedAtMs` |
| Fixed view | `domainId`, nullable `referenceId`, nullable integer-string `position`, nullable `branchId`, `state`: available / unavailable / invalidated |
| Observation | `schemaVersion:1`, `executionKind:simulated-index-source`, `binding`, `observedAtMs`, `progress` (Point or null), `fixedView` (Fixed view or null), `providerSynced` (boolean or null), `response` |
| Response | `kind`, `rows` (unique technical identifier strings or null), `errors` (query-error / indexing-error codes) |
| Limits | Explicit positive `maxBytes`, `maxNodes`, `maxDepth`, `maxRows` |

Complete responses require an array and no errors; partial-error requires an array and at least one error; query-error requires null rows and at least one error; not-ready/unavailable require null rows and no errors. Inconsistent combinations are invalid. `complete` is a synthetic fixture assertion, not proof that a real provider returned every requested field or record. Rows are technical identifiers only, never tickets or financial entries; outputs expose only a count for clean responses, not the rows themselves.

Trusted expectations own capabilities and the independent reference point. Observations cannot inject either. All source, deployment, query and branch identifiers are opaque synthetic identities. `queryKey` must come from the trusted caller's query binding; it is not authorization or a digest verified against a real query by this module.

## Evidence semantics

Progress is comparable only with two supplied points in the same domain and with matching known branch identities. Integer arithmetic is exact. Behind/aligned/ahead and distance describe the supplied observations only; timestamps are preserved without assuming simultaneous observations, elapsed-age policy or current chain head. `providerSynced` is only an assertion. Finality always remains `unknown`.

Comparison rejects source/query identity changes, known contradictory anchors, different known immutable references and explicit invalidation. Unknown/unsupported capabilities, missing references, incomplete responses and unavailable references cannot establish compatibility. Matching supported immutable references can be metadata-compatible even when technical row contents differ; this is not row equality, complete pagination, canonicality or money entitlement. Neither comparison nor diagnosis releases, refreshes or changes stored SA03 pages.

## Bounds and preservation

The copier applies UTF-8 JSON byte, node and depth budgets to the combined diagnosis/comparison input envelope. Row count is bounded per observation. The read helper separately bounds its pre-read expectation copy and then the combined post-read input. Hard representation ceilings are 65,536 bytes, 10,000 nodes, depth 16 (root depth zero) and 10,000 rows; these are ceilings, not defaults, product limits or provider guarantees. Callers must provide all limits.

Plain-data copying rejects cycles, non-JSON values, hidden/symbol/extra array properties, custom prototypes, sparse slots and ordinary property accessors without invoking those accessors or custom iterators. JavaScript proxies can run reflection traps; failures from reflection are sanitized, not claimed to be side-effect-free. Valid normalized values are deeply frozen and detached. This neither proves input authenticity nor establishes permission.

Legacy services, SA03 migrations, private configuration, retained scenarios, application routes and all financial execution are untouched. Provider schema/mapping, public error/UI policy, actual finality evidence, persistent caches, snapshot recovery policy and deployment remain separate gates. See the root `SA04-SOURCE-CONTRACT.md` for SD01–SD21 and the limited acceptance scope.
