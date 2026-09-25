# Dynamic PLAY reward

Pure calculators for one genesis round's PLAY allocation, under rules revision
`playpot-v1.3-20260909`. Internal test module only.

`roundCap` gives the per-round issuance ceiling. Halving is driven only by the round number, never
by participation size, pot size or market price. Round 15 is still the first tier and round 16 is
the first halved one. Only the 90 genesis rounds are in domain: later seasons have no published
parameters.

`allocateRoundRewards` asks the reward rate for a quantity at the round's settlement price, caps it
at the round ceiling, then gives each wallet its floored proportional share. The same round total
pays the same however it is spread across wallets. There is no personal ceiling and no decreasing
weight, so one wallet may take an entire round's allowance. Per-wallet flooring leaves a remainder
that stays unallocated in the season.

The allocated quantity is not the liability. A season ledger must record the committed sum, which
is what wallets were actually assigned.

`mergeEntries` adds up one wallet's separate payments. The rules require a 6 U then 4 U top-up to
pay exactly like a single 10 U payment, and allocation refuses duplicate wallets, so this is the
supported way to satisfy that.

The reward rate and settlement price are inputs with no defaults: the rules revision lists both as
recommended but unconfirmed. This module reads no price and judges no price; validity, freshness and
failure handling belong to a separate price adapter. It decides no eligibility, writes no state,
selects no winner, and produces no display value.
