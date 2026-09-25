# Isolated participation page checks

SA04 second slice, approved on 2026-09-08. `validateParticipationPages(expected, packet, limits)` is a synchronous, data-only check for a supplied finite packet of synthetic participation-history pages. It does not collect pages, grant access, save snapshots, register routes, query a provider or execute financial actions.

## Input contract

Every field listed below is required. Missing evidence is explicit null or unknown where specified; extra fields are rejected. All identities are local-mock simulation identities, not chain addresses, signatures or credentials.

| Value | Fields |
| --- | --- |
| Expected root | captureId, query, source, reference, capabilities, expectedFixedView, requests |
| Query | scope, viewer (virtual account), round (local round/rule), asset (complete simulated asset definition), resource: participation-history, sort: source-asc, pageSize |
| Source | sourceId, deploymentId, modelVersion, queryKey |
| reference / capabilities | The first diagnostic module's progress Point or null, and fixedReference/historical capability values |
| expectedFixedView | domainId, non-null referenceId, nullable canonical position and nullable branchId |
| Request plan entry | requestId, offset, cursor (null for the initial request) |
| Packet | schemaVersion: 1, executionKind: simulated-participation-history, captureId, pages |
| Page | query, observation (raw first-slice source observation), items, page |
| Page range | offset, total, cursor (non-null page identity), nextCursor (null at the end) |
| Item | sourceRecordId, transactionId, accountId, roundId, ruleVersion, assetId, ticketCount, amountAtoms, firstTicket, lastTicket, recordedAtMs |
| Limits | maxBytes, maxNodes, maxDepth, maxPages, maxRowsPerPage, maxRows |

The trusted root and request plan are independently supplied test expectations, never reconstructed from the response. Each page's source expectation is derived from that root plus its request ID. Full query equality is required even on empty pages; queryKey alone proves nothing about filtering or authorization. Request IDs may repeat across the plan, but each offset/cursor/request association must still match. The first request cursor is null while its returned page cursor is a non-null identity; later request cursors match both the returned page and the previous nextCursor.

The root expectedFixedView is checked separately on every page, including a single or empty page. It is not the diagnostic progress reference. Known root fields missing from an observation are insufficient evidence; contradictory known fields conflict. All known anchors across the packet must agree, including non-adjacent evidence separated by unknown values. Raw observations are revalidated; a caller-supplied diagnostic result cannot substitute for them.

Each page's progress is diagnosed against the root reference and preserved in its result. Subsequent metadata-only comparison omits that already-checked progress reference while retaining the full source/request binding, capabilities and raw observation. This avoids duplicating a large root progress value into the pairwise input budget; progress is not fixed-view comparison evidence.

## Participation and page semantics

This simulation profile retains a single account, round, rule and asset, ascending non-overlapping ticket ranges and one row per simulated transaction. Personal ticket ranges may have gaps occupied by other accounts. Amounts and ticket values are positive canonical integer strings; inclusive range size equals ticketCount and amountAtoms equals ticketCount times 10 to the asset's decimals, preserving the existing one-unit price. This is not a real-contract event identity rule or a newly configurable price policy.

Record timestamps are nonnegative safe integers and nondecreasing in row order. No shared clock with source observations is inferred; timestamps do not establish freshness, future-record rejection or finality. SourceRecordIds must match each observation's technical row IDs in order. That link detects structural inconsistency, not source authorship or authenticity.

All pages must be clean complete responses with supported, available and matching fixed-reference evidence. Page ranges start at offset zero, retain total and the full query, and form a non-repeating cursor chain. Each page has exactly min(pageSize, total - offset) items, only the last page terminates, and a nonempty result has no empty final page. Empty success requires one valid terminal empty page. Unique record and simulated transaction IDs, row ordering and non-overlap are checked across the entire packet. No repair by sorting, skipping, deduplication, truncation or changing total is performed.

## Results and limits

Success has status checked, completion supplied-chain-checked, sourceCoverage unverified, the bound capture/query/source/expectedFixedView, actual rowCount and immutable pages. Each returned page has query, normalized diagnostic, items and page range; raw observations are not returned. No live source is retained. All nested outputs are detached and frozen.

Failures contain only schemaVersion, executionKind, status and a safe reason; never pages, rows, input values or exception messages. Statuses distinguish invalid, capacity, binding-mismatch, source-error, conflict, insufficient-evidence, invalid-row and invalid-page-chain. Mixed-invalid inputs do not have a promised error precedence. No failure changes a stored page or transaction.

Explicit byte/node/depth budgets cover the combined {expected, packet} input envelope, not just each individual page. Row capacity is checked both per page and across the packet; the page-size and request-plan bounds are also checked. Hard representation ceilings are 65,536 bytes, 10,000 nodes, depth 16 with the root at zero, 10,000 pages, 10,000 rows per page and 10,000 rows overall. These are ceilings, not defaults, product-volume guarantees or provider limits. Supplied limits are separately bounded and validated before copying the packet.

The ordinary data copier rejects accessors, cycles, hidden/symbol properties, sparse arrays and custom prototypes without invoking property getters or custom iterators. Proxies can execute reflection traps; failures are sanitized, but this is not an arbitrary-code sandbox. No callbacks, promises, retries or timers are accepted by this module.

## What a checked packet does not prove

Matching declared totals and page links prove only that the supplied packet is structurally consistent. A response that omits a row and also changes its declared total can remain self-consistent. Independent test oracles expose that gap in fixtures; this function does not produce proof of complete provider history. Likewise, a self-consistent modification under the same IDs can pass validation without proving authenticity.

The result is not an old ParticipationPage, a WeakSet-verified projection, a stored SA03 grant or a source of financial rights. Provider mapping, complete query coverage, snapshot persistence/lifecycle, application integration, public authorization, cache behavior and deployment remain separate gates. The root SA04-PARTICIPATION-PAGES.md records HP01–HP18 and the approved scope.
