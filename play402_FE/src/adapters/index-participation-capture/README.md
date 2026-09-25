# Isolated participation capture codec

This pure SA04 codec preserves the raw input needed to recheck a finite synthetic history packet. It is not persistence, an authorized session, a public API, a provider adapter, or a financial operation. It neither consumes nor modifies the existing SA03 storage format.

## Interface and format

`encodeParticipationCapture(expected, packet, limits, maxEncodedBytes)` accepts an independently trusted expectation and raw history packet. It returns a frozen result with `schemaVersion: 1`, `executionKind: simulated-participation-capture`, `status: encoded`, and `encoded` only after the complete history validator accepts the packet.

`restoreParticipationCapture(expected, encoded, limits, maxEncodedBytes)` requires a separately supplied complete expectation. Success has the same schema and execution kind, `status: restored`, and `result`, the deeply frozen result of running the complete history validator again.

The canonical JSON string has this fixed outer field order: `format: play402-participation-capture`, `schemaVersion: 1`, and `content: { expected, packet }`. The existing bounded plain-data copier orders the content properties and detaches all inputs before serialization. Raw observations and the original request plan remain available for revalidation. No duplicate checked summary, access token, connection code, private key, or signature field is added.

Restoration accepts only this canonical representation. Extra or missing fields, another format or version, duplicate keys, different property order, surrounding whitespace, and alternate JSON escapes are rejected by exact comparison with the reconstructed canonical string. This is not a general-purpose JSON import interface.

## Independent bounds and trust

All six history limits remain explicit and are checked again by the history validator. Its combined `{ expected, packet }` byte, node, depth, page, per-page row, and total-row restrictions are unchanged. The original representation ceilings remain 65,536 bytes, 10,000 nodes, depth 16, 10,000 pages, 10,000 rows per page, and 10,000 rows overall. These are not product defaults or provider performance guarantees.

`maxEncodedBytes` is independently required: a positive safe integer no larger than 131,072. Encoding counts the UTF-8 bytes of the wrapper separately from the original core. Restoration checks string type, a UTF-16 length lower bound, and actual UTF-8 bytes before parsing. The wrapper does not consume the core's node or depth budget. The independent trusted expectation is separately copied within the core representation budget; it is not charged a second time to the saved core.

Restoration compares the full independently provided expectation with the saved expectation, including query and asset details, source identity, progress reference, capabilities, fixed anchor, capture identity, and every original page request. The caller must not obtain that trusted expectation from the same untrusted encoded string. A future service must obtain it from its separately authorized, configuration-bound capture reservation. New response request correlation must not overwrite the capture's original request evidence.

The returned `completion: supplied-chain-checked` and `sourceCoverage: unverified` remain unchanged. Self-consistent record changes or omitted records with adjusted totals can still pass structural validation. Encoding, canonical formatting, and future storage checksums do not prove provider authenticity, complete history, currentness, chain finality, authorization, tickets, balances, or rewards.

## Failure and isolation

Every failure is a frozen object containing only `schemaVersion`, `executionKind`, `status`, and a fixed safe English `reason`. Status is `invalid`, `capacity`, `binding-mismatch`, or `history-rejected`; no encoded content, business rows, inputs, or internal exception messages are returned. Capacity remains distinct from other rejected history. Error precedence for simultaneously invalid fields is not promised.

Inputs and caller limits are never changed or frozen. Successful results are detached and frozen, and calls retain no capture state. Ordinary accessors, custom serialization hooks, cycles, hidden or symbol properties, and custom prototypes are rejected through the existing copier without invoking getters. Proxies may execute reflection traps; this is not an arbitrary-code sandbox, and their errors are sanitized.

The module has only pure history-validation dependencies. It registers no route, accepts no callback, accesses no storage or source, schedules no work, and adds no expiry, eviction, retry, or migration behavior. Persistent generations, authorization, lifecycle policy, database recovery, application integration, and hosted deployment remain separate work cards in `SA04-FIXED-VIEW-RECOVERY.md`.
