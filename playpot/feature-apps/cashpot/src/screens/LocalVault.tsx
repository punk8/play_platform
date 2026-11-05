import { useEffect, useState, type ReactNode } from "react";
import { Database, Info, RefreshCw, ShieldAlert } from "lucide-react";
import {
  createLocalVaultReadAdapter,
  getLocalVaultFreshness,
} from "../adapters";
import {
  formatUnits,
  type LocalComposedDescriptor,
  type LocalVaultReadResult,
  type LocalVaultView,
} from "../domain";

const localReader = createLocalVaultReadAdapter();
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const utc = (value: string) => value.replace("T", " ").replace("Z", " UTC");
const phaseLabel = {
  uninitialized: "Uninitialized",
  idle: "Idle",
  active: "Position active",
  closed: "Closed",
  "recovery-locked": "Recovery locked",
};

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div>
      <dt>{label}</dt>
      <dd>{children}</dd>
    </div>
  );
}
function ExactAmount({
  raw,
  decimals,
  unit,
}: {
  raw: string;
  decimals: number;
  unit: string;
}) {
  return (
    <span className="local-exact">
      <strong>
        {formatUnits(BigInt(raw), decimals)} <span>{unit}</span>
      </strong>
      <code>
        {raw} raw · {decimals} decimals
      </code>
    </span>
  );
}
function PairAmounts({
  amounts,
  view,
}: {
  amounts: readonly [string, string] | null;
  view: LocalVaultView;
}) {
  if (amounts === null) return <span className="muted">Unavailable</span>;
  return (
    <div className="local-pair">
      {view.assets.map((asset, index) => (
        <ExactAmount
          key={asset.address}
          raw={amounts[index]}
          decimals={asset.decimals}
          unit={asset.symbol}
        />
      ))}
    </div>
  );
}
function ReasonCodes({ reasons }: { reasons: readonly string[] }) {
  if (!reasons.length) return null;
  return (
    <details className="research-details">
      <summary>Read availability details</summary>
      <ul className="research-reasons">
        {reasons.map((reason) => (
          <li key={reason}>
            <code>{reason}</code>
          </li>
        ))}
      </ul>
    </details>
  );
}

export function LocalVaultPage({
  connectedAddress = null,
}: {
  connectedAddress?: string | null;
}) {
  const [vaults, setVaults] = useState<readonly LocalComposedDescriptor[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [listRevision, setListRevision] = useState(0);
  const [listBusy, setListBusy] = useState(true);
  const [listError, setListError] = useState<string | null>(null);
  const [draftAddress, setDraftAddress] = useState("");
  const [account, setAccount] = useState<string | null>(null);
  const [accountError, setAccountError] = useState<string | null>(null);
  const [readRevision, setReadRevision] = useState(0);
  const [readBusy, setReadBusy] = useState(false);
  const [readError, setReadError] = useState<string | null>(null);
  const [storedResult, setResult] = useState<LocalVaultReadResult | null>(null);
  const [now, setNow] = useState(Date.now);
  const descriptor = vaults.find((vault) => vault.vaultId === selectedId);
  const accountDraftChanged =
    draftAddress.trim().toLowerCase() !== (account ?? "");
  const result =
    accountDraftChanged ||
    (storedResult?.status === "observed" &&
      (storedResult.data.scope.runCommitment !==
        descriptor?.scope.runCommitment ||
        storedResult.data.vault.configVersion !== descriptor?.configVersion ||
        storedResult.data.vault.address !== descriptor?.address ||
        storedResult.data.vault.vaultId !== descriptor?.vaultId ||
        (storedResult.data.account?.address ?? null) !== account))
      ? null
      : storedResult;
  const fresh = result ? getLocalVaultFreshness(result, now) : "unavailable";
  const view =
    result?.status === "observed" && fresh === "current" ? result.data : null;

  useEffect(() => {
    const controller = new AbortController();
    setListBusy(true);
    setListError(null);
    setVaults([]);
    setSelectedId(null);
    setResult(null);
    localReader
      .listVaults(controller.signal)
      .then((items) => {
        if (controller.signal.aborted) return;
        setVaults(items);
        setSelectedId(items[0]?.vaultId ?? null);
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted)
          setListError(
            error instanceof Error
              ? error.message
              : "The local read service is unavailable.",
          );
      })
      .finally(() => {
        if (!controller.signal.aborted) setListBusy(false);
      });
    return () => controller.abort();
  }, [listRevision]);

  useEffect(() => {
    setResult(null);
    setReadError(null);
    if (!descriptor) return;
    const controller = new AbortController();
    setReadBusy(true);
    localReader
      .readSnapshot(descriptor, {
        account: account ?? undefined,
        signal: controller.signal,
      })
      .then((next) => {
        if (controller.signal.aborted) return;
        setNow(Date.now());
        setResult(next);
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted)
          setReadError(
            error instanceof Error
              ? error.message
              : "The local snapshot could not be verified.",
          );
      })
      .finally(() => {
        if (!controller.signal.aborted) setReadBusy(false);
      });
    return () => controller.abort();
  }, [descriptor, account, readRevision]);

  useEffect(() => {
    const update = () => setNow((previous) => Math.max(previous, Date.now()));
    const timer = window.setInterval(update, 1000);
    document.addEventListener("visibilitychange", update);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", update);
    };
  }, []);

  return (
    <div className="pool-research local-vault">
      <div className="page-heading">
        <div>
          <div className="eyebrow">LOCAL DEVELOPMENT ONLY</div>
          <h1>
            Local <em>vault.</em>
          </h1>
          <p>One local run. Exact units, inventory, and position state.</p>
        </div>
        <span className="research-tag">
          <Database size={15} /> Read only
        </span>
      </div>
      <div className="research-boundary">
        <ShieldAlert size={21} />
        <p>
          Experimental local controller with mock assets and provisional
          nontransferable account units. Independent security qualification is
          incomplete. All app execution remains disabled.
        </p>
      </div>
      {listBusy ? (
        <p className="research-status" role="status">
          Loading local run references…
        </p>
      ) : listError || !vaults.length ? (
        <section
          className="research-panel"
          aria-labelledby="local-vault-heading"
        >
          <h2 id="local-vault-heading">Local state unavailable</h2>
          <p className="research-caption">
            {listError ??
              "No local vault is registered with the read service. A verified deployment manifest and compatible reader are required."}
          </p>
          <p className="research-caption">
            No account balances, inventory, or completed transactions are
            substituted from examples or archives.
          </p>
          <button
            className="button secondary"
            onClick={() => setListRevision((value) => value + 1)}
          >
            Reload local runs
          </button>
        </section>
      ) : (
        <>
          <div className="research-candidates" aria-label="Local vaults">
            {vaults.map((item) => (
              <button
                key={`${item.scope.runId}:${item.vaultId}`}
                aria-pressed={selectedId === item.vaultId}
                onClick={() => {
                  if (selectedId !== item.vaultId) {
                    setResult(null);
                    setSelectedId(item.vaultId);
                  }
                }}
              >
                <span>
                  {item.assets.map((asset) => asset.symbol).join(" / ")}
                </span>
                <small>Local mocks · chain {item.scope.chainId}</small>
              </button>
            ))}
          </div>
          {descriptor && (
            <>
              <section
                className="research-panel"
                aria-labelledby="local-account-heading"
              >
                <div className="research-panel-heading">
                  <div>
                    <span className="eyebrow">PUBLIC ACCOUNT LOOKUP</span>
                    <h2 id="local-account-heading">Inspect an account.</h2>
                  </div>
                </div>
                <p className="research-caption">
                  Read an address on this local run. This does not authenticate
                  ownership, request a signature, or change your wallet’s
                  network.
                </p>
                <form
                  className="local-account-form"
                  onSubmit={(event) => {
                    event.preventDefault();
                    const next = draftAddress.trim();
                    if (!ADDRESS.test(next) || /^0x0{40}$/i.test(next)) {
                      setAccountError(
                        "Enter a nonzero 0x address with 40 hexadecimal characters.",
                      );
                      return;
                    }
                    setAccountError(null);
                    setResult(null);
                    setAccount(next.toLowerCase());
                    setReadRevision((value) => value + 1);
                  }}
                >
                  <label htmlFor="local-account-address">Account address</label>
                  <div className="local-account-input">
                    <input
                      id="local-account-address"
                      autoComplete="off"
                      spellCheck={false}
                      placeholder="0x…"
                      value={draftAddress}
                      aria-invalid={Boolean(accountError)}
                      aria-describedby={
                        accountError ? "local-account-error" : undefined
                      }
                      onChange={(event) => {
                        setDraftAddress(event.target.value);
                        setResult(null);
                        setAccountError(null);
                      }}
                    />
                    <button
                      className="button primary"
                      type="submit"
                      disabled={readBusy}
                    >
                      Read account
                    </button>
                  </div>
                  {accountError && (
                    <p
                      id="local-account-error"
                      role="alert"
                      className="input-error"
                    >
                      {accountError}
                    </p>
                  )}
                  <div className="local-account-actions">
                    {connectedAddress && (
                      <button
                        type="button"
                        className="button secondary"
                        onClick={() => {
                          setDraftAddress(connectedAddress);
                          setResult(null);
                          setAccountError(null);
                        }}
                      >
                        Use connected address
                      </button>
                    )}
                    {account && (
                      <button
                        type="button"
                        className="button secondary"
                        onClick={() => {
                          setResult(null);
                          setAccount(null);
                          setDraftAddress("");
                          setAccountError(null);
                        }}
                      >
                        Clear account lookup
                      </button>
                    )}
                  </div>
                </form>
              </section>
              <section
                className="research-panel"
                aria-labelledby="local-snapshot-heading"
              >
                <div className="research-panel-heading">
                  <div>
                    <span className="eyebrow">LOCAL BLOCK OBSERVATION</span>
                    <h2 id="local-snapshot-heading">
                      {view
                        ? phaseLabel[view.lifecycle.phase]
                        : "Local snapshot"}
                    </h2>
                  </div>
                  <div className="local-read-actions">
                    <button
                      className="button secondary"
                      disabled={readBusy}
                      onClick={() => {
                        setResult(null);
                        setReadRevision((value) => value + 1);
                      }}
                    >
                      <RefreshCw size={15} />
                      {readBusy ? "Reading local state…" : "Refresh snapshot"}
                    </button>
                    <button
                      className="button secondary"
                      disabled={listBusy}
                      onClick={() => setListRevision((value) => value + 1)}
                    >
                      Reload local runs
                    </button>
                  </div>
                </div>
                {accountDraftChanged ? (
                  <p className="research-status" role="status">
                    Account input changed. Select Read account to request a new
                    snapshot. Previous quantities are hidden.
                  </p>
                ) : readBusy ? (
                  <p className="research-status" role="status">
                    Verifying run, account, custody and position at one block
                    hash…
                  </p>
                ) : readError || result?.status === "unavailable" ? (
                  <div className="research-unavailable" role="alert">
                    <h3>
                      {fresh === "stale"
                        ? "Stale local observation"
                        : "Snapshot unavailable"}
                    </h3>
                    <p>
                      {readError ??
                        (fresh === "stale"
                          ? "The service returned an expired local block. Current quantities are unavailable; refresh after the local chain mines a new block."
                          : "The service could not verify the local snapshot. Current quantities are unavailable.")}
                    </p>
                    {result?.status === "unavailable" && result.snapshot && (
                      <dl className="research-evidence">
                        <Row label="Expired block">
                          <code>{result.snapshot.blockNumber}</code>
                        </Row>
                        <Row label="Block hash">
                          <code>{result.snapshot.blockHash}</code>
                        </Row>
                        <Row label="Block time">
                          <time dateTime={result.snapshot.blockTimestamp}>
                            {utc(result.snapshot.blockTimestamp)}
                          </time>
                        </Row>
                      </dl>
                    )}
                    {result?.status === "unavailable" && (
                      <ReasonCodes reasons={result.reasons} />
                    )}
                  </div>
                ) : result?.status === "observed" ? (
                  <>
                    <div
                      className={`research-freshness ${fresh}`}
                      role="status"
                    >
                      <span className="research-tag">
                        {fresh === "current"
                          ? "Recent local observation"
                          : "Stale local observation"}
                      </span>
                      <p>
                        {fresh === "current"
                          ? "Within the local 30-second observation window. Execution remains disabled."
                          : "Current quantities are hidden. Refresh for a new verified block; an idle local chain can become stale."}
                      </p>
                    </div>
                    <dl className="research-evidence">
                      <Row label="Run">
                        <code>{result.data.scope.runId}</code>
                      </Row>
                      <Row label="Network">
                        Local EVM · chain {result.snapshot.chainId} · mock
                        assets
                      </Row>
                      <Row label="As-of block">
                        <code>{result.snapshot.blockNumber}</code>
                      </Row>
                      <Row label="Block hash">
                        <code>{result.snapshot.blockHash}</code>
                      </Row>
                      <Row label="Block time">
                        <time dateTime={result.snapshot.blockTimestamp}>
                          {utc(result.snapshot.blockTimestamp)}
                        </time>
                      </Row>
                      <Row label="Observed at">
                        <time dateTime={result.snapshot.observedAt}>
                          {utc(result.snapshot.observedAt)}
                        </time>
                      </Row>
                    </dl>
                    <p className="research-caption">
                      Canonical-hash reads from one local provider with a
                      closing block re-read. Finality is observed. Freshness is
                      an observation-age limit, not an oracle or real
                      market-session policy.
                    </p>
                    {view && <LocalState view={view} />}
                  </>
                ) : null}
              </section>
              <section
                className="research-panel"
                aria-labelledby="local-identity-heading"
              >
                <div className="research-panel-heading">
                  <div>
                    <span className="eyebrow">LOCAL RUN REFERENCE</span>
                    <h2 id="local-identity-heading">Deployment identity.</h2>
                  </div>
                </div>
                <p className="research-caption">
                  Reference metadata is separate from the current snapshot.
                  Reload local runs after a reset or redeployment.
                </p>
                <dl className="research-evidence">
                  <Row label="Vault">
                    <code>{descriptor.address}</code>
                  </Row>
                  <Row label="Run ID">
                    <code>{descriptor.scope.runId}</code>
                  </Row>
                  <Row label="Run commitment">
                    <code>{descriptor.scope.runCommitment}</code>
                  </Row>
                  <Row label="Configuration">
                    <code>{descriptor.configVersion}</code>
                  </Row>
                </dl>
                <details className="research-details">
                  <summary>ABI, genesis & mock assets</summary>
                  <dl className="research-evidence">
                    <Row label="ABI version">
                      <code>{descriptor.abiVersion}</code>
                    </Row>
                    <Row label="Manifest version">
                      <code>{descriptor.scope.manifestVersion}</code>
                    </Row>
                    <Row label="Genesis hash">
                      <code>{descriptor.scope.genesisHash}</code>
                    </Row>
                    {descriptor.assets.map((asset, index) => (
                      <Row
                        key={asset.address}
                        label={`Currency${index} · ${asset.symbol}`}
                      >
                        <code>{asset.address}</code>
                        <span className="research-value-note">
                          Local mock · {asset.decimals} decimals
                        </span>
                        <span className="research-value-note">
                          Runtime SHA-256: <code>{asset.runtimeSha256}</code>
                        </span>
                      </Row>
                    ))}
                  </dl>
                </details>
              </section>
            </>
          )}
        </>
      )}
    </div>
  );
}

function LocalState({ view }: { view: LocalVaultView }) {
  const { inventory, account } = view;
  const inventoryAvailable = inventory.status !== "unavailable";
  return (
    <>
      <div className="local-state-grid">
        <section
          className="local-state-card"
          aria-labelledby="local-units-heading"
        >
          <span className="eyebrow">PROVISIONAL ACCOUNTING</span>
          <h3 id="local-units-heading">Total vault units</h3>
          <ExactAmount
            raw={inventory.totalUnitsRaw}
            decimals={view.vault.unitDecimals}
            unit="units"
          />
          <p>
            Internal and nontransferable. No USD value or project-token
            ownership is implied.
          </p>
        </section>
        <section
          className="local-state-card"
          aria-labelledby="local-entry-heading"
        >
          <span className="eyebrow">SIMULATED ENTRY POLICY</span>
          <h3 id="local-entry-heading">
            {view.lifecycle.entryPaused ? "Entry paused" : "Entry flag open"}
          </h3>
          <p>
            Mock guard: <strong>{view.lifecycle.mockEntryGuard}</strong>. This
            is simulated data, not a real market or oracle feed.
          </p>
          <p>
            All app actions remain disabled. Entry health does not establish
            exit availability.
          </p>
        </section>
      </div>
      <section className="local-inventory" aria-labelledby="local-idle-heading">
        <h3 id="local-idle-heading">Current attributable idle inventory</h3>
        <p className="research-caption">
          Tracked token cash in the vault, separate from position liquidity and
          quarantined surplus.
        </p>
        <PairAmounts
          amounts={
            inventoryAvailable ? inventory.idleAccountedAmountsRaw : null
          }
          view={view}
        />
        <ReasonCodes reasons={inventory.reasons} />
      </section>
      <section
        className="local-inventory"
        aria-labelledby="local-entitlement-heading"
      >
        <h3 id="local-entitlement-heading">Settled token inventory</h3>
        {inventory.status === "position-active" ? (
          <p className="research-caption">
            Token payout preview available after position settlement. The active
            position’s current total token amounts are unavailable; its
            historical checkpoint is not a payout estimate.
          </p>
        ) : (
          <>
            <p className="research-caption">
              Current total attributable token quantities are shown only when
              the reader reports settled inventory.
            </p>
            <PairAmounts amounts={inventory.entitledAmountsRaw} view={view} />
          </>
        )}
      </section>
      {account ? (
        <section
          className="local-inventory"
          aria-labelledby="local-owned-units-heading"
        >
          <h3 id="local-owned-units-heading">Queried account units</h3>
          <p className="research-caption">
            <code>{account.address}</code> · public read, ownership not
            authenticated
          </p>
          <ExactAmount
            raw={account.unitsRaw}
            decimals={view.vault.unitDecimals}
            unit="units"
          />
          <h4>Account token payout preview</h4>
          <PairAmounts
            amounts={account.redeemPreview?.amountsRaw ?? null}
            view={view}
          />
          <p className="research-caption">
            An idle contract-view preview is not a transaction quote, approval,
            or guaranteed future payout. Active redemption in the experimental
            controller fully unwinds the shared position first; this app submits
            no transactions.
          </p>
          <details className="research-details">
            <summary>Local mock wallet balances</summary>
            <PairAmounts amounts={account.walletBalancesRaw} view={view} />
          </details>
          <ReasonCodes reasons={account.reasons} />
        </section>
      ) : (
        <div className="research-limit">
          <Info size={17} />
          <span>
            No account selected. Use the public account lookup to inspect exact
            units at the same block as inventory.
          </span>
        </div>
      )}
      <details className="research-details">
        <summary>Position, roles & historical checkpoint</summary>
        <dl className="research-evidence">
          <Row label="Strategy manager">
            <code>{view.vault.strategyManager}</code>
            <span className="research-value-note">
              Verified local strategist role; separate from PoolManager.
            </span>
          </Row>
          <Row label="PoolManager">
            <code>{view.venue.poolManager}</code>
          </Row>
          <Row label="Adapter / position owner">
            <code>{view.venue.positionOwner}</code>
          </Row>
          <Row label="Cash beneficiary">
            <code>{view.venue.beneficiary}</code>
          </Row>
          <Row label="Position liquidity">
            <code>{view.venue.positionLiquidityRaw}</code>
            <span className="research-value-note">
              Raw owned-position liquidity units, not pool-wide liquidity, token
              reserves, TVL, or USD.
            </span>
          </Row>
          <Row label="Pool ID">
            <code>{view.venue.poolId}</code>
          </Row>
          <Row label="Fixed tick range">
            <code>
              {view.venue.tickLower} → {view.venue.tickUpper}
            </code>
          </Row>
          <Row label="PoolKey fee / spacing">
            <code>{view.venue.poolKey.fee}</code> millionths /{" "}
            <code>{view.venue.poolKey.tickSpacing}</code>
          </Row>
          <Row label="Hook">
            <code>{view.venue.poolKey.hooks}</code>
            <span className="research-value-note">No-hook local profile.</span>
          </Row>
          <Row label="Position salt">
            <code>{view.venue.salt}</code>
          </Row>
          <Row label="Quarantined surplus">
            <PairAmounts
              amounts={inventory.unaccountedSurplusRaw}
              view={view}
            />
            <span className="research-value-note">
              Excluded from account claims and strategy budgets.
            </span>
          </Row>
          <Row label="Last settled checkpoint">
            {inventory.lastSettled ? (
              <>
                <span>
                  Block <code>{inventory.lastSettled.blockNumber}</code>
                  {inventory.status === "unavailable"
                    ? " · reference checkpoint · current inventory unavailable"
                    : inventory.status === "position-active"
                      ? " · historical while active"
                      : " · recorded checkpoint"}
                </span>
                <PairAmounts
                  amounts={inventory.lastSettled.amountsRaw}
                  view={view}
                />
              </>
            ) : (
              "Unavailable"
            )}
          </Row>
        </dl>
        <p className="research-caption">
          Reference checkpoint amounts never substitute for active or
          unavailable current inventory. Recovery lock preserves claims but
          provides no implemented recovery payout. USD valuation, performance
          and rewards are not established; no activity history is inferred.
        </p>
      </details>
    </>
  );
}
