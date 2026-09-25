# drand relay transport

`createRelayTransport({ relays, timeoutMs, fetchImpl })` builds the transport the bounded beacon
tasks inject: `(targetRound) => Promise<unknown>`. It asks the configured relays in order for
`GET {relay}/v2/beacons/evmnet/rounds/{round}` and returns the first parsed JSON answer untouched;
the scene or the fulfilment step validates it. Internal module; nothing in `src` consumes it yet.

- Every relay must be exactly `https://<host>` with the host in `KNOWN_RELAY_HOSTS`
  (`api.drand.sh`, `api2.drand.sh`, `api3.drand.sh`, `drand.cloudflare.com`): no path, port,
  query, user info, uppercase or duplicates; one to four entries. Relays are not trusted, the
  on-chain verification is; the allowlist only keeps requests from going to the wrong place.
- `timeoutMs` (1000–30000) bounds each attempt through `AbortSignal.timeout`; the module uses no
  timers. `fetchImpl` is injected (production passes `globalThis.fetch`); the module never picks
  up a fetch ambiently and its source contains no `fetch(` call.
- One call makes at most `relays.length` requests: `GET`, `accept: application/json`,
  `redirect: 'error'`, its own signal. A throw, a non-2xx status, a body over 4096 bytes or a
  body that is not JSON moves to the next relay; the failure is neither inspected nor kept.
  When all relays fail the call rejects with `DrandRelayTransportError('ALL_RELAYS_FAILED')`
  carrying no details.
- The round must be a canonical positive decimal string (`INVALID_ROUND` otherwise); "latest"
  is never requested. The transport keeps its own copy of the configuration.

The beacon path `evmnet` equals the planner's `BEACON_ID`; the isolation test checks that instead
of importing the planner here.
