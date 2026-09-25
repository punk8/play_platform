# Closed ticket evidence

This isolated synchronous utility replays supplied genesis, clock and participation checkpoints and locates a ticket in their confirmed purchase ranges. It is not a live freeze, random-number generator, winner selection, payment, authentication or durable recovery service.

The exact internal contract and acceptance expectations are in [P3 normal-round design](../../../../P3-NORMAL-ROUND-DESIGN.md), section 6. Tests import this module directly; application routes, pages, old runtime and scripts do not consume it.

- `inspectClosedTicketEvidence(source)` verifies exactly three original checkpoints, complete expected bindings and cutoff evidence. It returns detached immutable ranges, source positions and a stable ticket-set digest.
- `locateClosedTicket({ source, ticketNumber })` revalidates that source and locates a canonical positive integer ticket using exact comparisons over batches. A requested ticket is an inspection parameter, not an authorized winner.
- `ClosedTicketEvidenceError` exposes fixed English codes and messages without original exceptions or evidence.

Each complete input and output has the existing ordinary-data copier's independent 65,536-byte, 10,000-node and depth-16 limits. The lookup wrapper counts toward its input limit. These are local representation limits, not business ticket or provider-word limits. No individual ticket array is expanded.

Only successful original purchases supply rights. Later failures, approvals and clock advances can change source positions without changing the ticket-set digest. Empty and single-wallet sources are valid evidence, not decisions about special-round execution. Funds remain held and unsettled.

Every success is labeled `supplied-checkpoints-only`. A self-consistent older prefix or consistently reconstructed history can pass. Neither replay nor a checksum proves live completeness, authenticity or whether a retained result should still be authoritative. The caller does not supply a store or callback; the utility reads only a newly constructed isolated memory store. It never initializes a scenario, advances time, writes a snapshot, accesses a database or creates a task.

Random mapping, pre-open source-policy binding, coherent live freeze, authenticated callbacks, immutable business result, money settlement and all provider/deployment work remain separate. No production configuration is inferred from this module.
