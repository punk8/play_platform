# Season budget ledger

Pure state machine for one PLAY season's budget, under rules revision `playpot-v1.3-20260909`.
Internal test module only. Every operation takes a state and returns a new frozen state; the module
holds no mutable state and performs no I/O.

Tracked amounts follow the rules revision: `B` pre-funded stock, `C` everything confirmed to wallets,
`A` delivered, `M` still outstanding, `P` caps of rounds not yet confirmed, and `F` cumulative
foundation transfers.

Three invariants are checked after every operation: `C = A + M`, `C + P + F <= B`, and every
component non-negative. `custodySufficient` additionally checks that held stock still covers what is
owed plus every reserved round.

Confirming a round grows `C` and `M` by what was committed and releases that round's whole cap from
`P`. Confirming the same round twice is refused rather than repeated. A reserve too small to cover
the cap is a fault to recover from, never a reason to pay users less.

Delivery moves value from `M` to `A` and never touches `C`, `P` or `F`. A failed delivery changes
nothing, so a caller cannot quietly drop a wallet from the owed list to make a batch look complete.

Nothing is available to the foundation before the season ends. After it ends the available amount is
`B - C - P - F`; rounds still awaiting confirmation keep their caps reserved, and confirming one
later releases exactly its cap minus what it committed.

States are plain data so they survive storage and transport, and are re-validated on every read.
This module transfers nothing, connects to nothing, does not decide whether a season has ended, and
models no later season, weekly rebate account, community reserve or buyback ledger; the rules
revision keeps those as separate accounts that must not be merged.
