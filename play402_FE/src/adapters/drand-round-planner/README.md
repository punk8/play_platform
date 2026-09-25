# drand round planner

Pure helpers for binding a frozen round to a future League of Entropy `evmnet` beacon and for
checking a beacon response before it is submitted on chain. Internal test module only; nothing in
`src`, `scripts` or `public` consumes it.

`roundAt` and `timeOf` implement the chain's own arithmetic (genesis `1727521075`, period 3 s) with
BigInt, identical to the Solidity `DrandEvmnet` library; both are checked against the same
independently generated vector file `tests/drand-round-vectors.json`.

`planTarget` takes the freeze timestamp and a lead in rounds and returns the beacon round to bind.
The lead has no default: it is deployment configuration that must cover sequencing delay and clock
skew so the target beacon does not yet exist when the on-chain binding lands. The function reads no
clock; the timestamp is an input, and the contract re-checks the lead against `block.timestamp`.

`validateBeaconResponse` checks a drand v2 `{ round, signature }` object against the bound round
and splits the 64-byte signature into the two field elements the contract takes. It performs no
cryptography: the signature is verified on chain, which is the point of the design, so a wrong
beacon costs the submitter a reverted transaction and nothing else.

This module does not fetch anything, does not sign, does not verify, does not decide what happens
after an unmappable value, and bakes in no endpoint. Beacon retrieval is a bounded task concern
that injects its own transport.
