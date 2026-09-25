# Isolated memory round freeze

Internal test fixture only. It starts a fresh, strictly pre-open configuration with the permanent `freeze-only-awaiting-provider` profile. It cannot import a checkpoint, use a live store, upgrade an opened scene, or recover a lost object.

Participation, virtual clock advancement and first freeze share one private root assignment. All three original snapshots, immutable configuration and the optional freeze are staged and replayed together. Complete root, immediate response and full inspection must fit before commit. Amounts and ticket intervals keep the original exact-integer participation semantics; all money remains held and unsettled.

`inspect`, `applyParticipation`, `advanceClock`, `freeze`, `observeFreeze` and `failNext` are synchronous fixture operations, not HTTP APIs or authenticated administration. Repeated freeze returns its original record, even after later non-entitling history. The nested evidence proves supplied-checkpoint consistency; the outer authority is only this owned memory fixture.

One explicit fault is consumed after successful matching validation, staging and admission. Before-write, committed-but-unacknowledged and unavailable observations are distinct. Observe the original object before explicitly retrying an unknown operation. There is no automatic retry or scheduler.

No random input, preset ticket, mapping, provider request, callback, winner, refund, settlement, reward, delivery or next-round behavior exists. Future random interfaces remain design-only until the supplier rules are determined. No database, old runtime, page, wallet, chain or deployment is connected.
