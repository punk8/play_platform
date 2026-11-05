import { useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowDownLeft,
  Layers3,
  RefreshCw,
  ShieldCheck,
  Wallet,
} from "lucide-react";
import { Modal } from "../components/Modal";
import {
  configuredCashPot,
  createCashPotExecutor,
  createCashPotReader,
  localWriteBlock,
  type CashPotAction,
  type CashPotConfig,
  type CashPotReader,
  type CashPotSnapshot,
  type ReviewedIntent,
} from "../adapters/cashPot";
import type { Eip1193Provider } from "../adapters/wallet";
import type { WalletSession } from "../domain";

const defaultConfig = configuredCashPot();
export function CashPotPage({
  session,
  provider,
  config = defaultConfig,
  reader: injectedReader,
}: {
  session: WalletSession;
  provider?: Eip1193Provider;
  config?: CashPotConfig | null;
  reader?: CashPotReader;
}) {
  const reader = useMemo(() => {
    if (injectedReader) return injectedReader;
    if (!config) return null;
    try {
      return createCashPotReader(config);
    } catch {
      return null;
    }
  }, [config, injectedReader]);
  const executor = useMemo(
    () => (reader && provider ? createCashPotExecutor(reader, provider) : null),
    [reader, provider],
  );
  const [state, setState] = useState<CashPotSnapshot | null>(null);
  const [busy, setBusy] = useState(false);
  const [stale, setStale] = useState(false);
  const [pendingHash, setPendingHash] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [review, setReview] = useState<ReviewedIntent | null>(null);
  const [amounts, setAmounts] = useState(["0", "0"]);
  const [minima, setMinima] = useState(["", "", "", ""]);
  const [exitAcknowledged, setExitAcknowledged] = useState(false);
  const [revision, setRevision] = useState(0);
  const request = useRef(0);
  const refresh = () => {
    setNotice(null);
    executor?.invalidate();
    setReview(null);
    setState(null);
    setRevision((r) => r + 1);
  };
  useEffect(() => () => executor?.dispose(), [executor]);
  useEffect(() => {
    executor?.invalidate();
    setReview(null);
    setState(null);
    setError(null);
    setStale(false);
    const version = ++request.current;
    if (!reader) return;
    setBusy(true);
    void reader
      .read(session.account)
      .then((value) => {
        if (version === request.current) setState(value);
      })
      .catch((e) => {
        if (version === request.current)
          setError(
            e instanceof Error ? e.message : "Position read unavailable.",
          );
      })
      .finally(() => {
        if (version === request.current) setBusy(false);
      });
    return () => {
      request.current++;
    };
  }, [reader, session.account, session.chainId, revision, executor]);
  useEffect(() => {
    if (!review) return;
    const timeout = window.setTimeout(
      () => {
        executor?.invalidate();
        setReview(null);
        setNotice("Review expired. Refresh and review the exact action again.");
      },
      Math.max(0, 30_000 - (Date.now() - review.createdAt)),
    );
    return () => window.clearTimeout(timeout);
  }, [review, executor]);
  useEffect(() => {
    if (!state) return;
    const timeout = window.setTimeout(
      () => {
        setStale(true);
        executor?.invalidate();
        setReview(null);
      },
      Math.max(0, 30_000 - (Date.now() - state.observedAt)),
    );
    return () => window.clearTimeout(timeout);
  }, [state, executor]);
  const block = pendingHash
    ? "A submitted transaction needs receipt verification before another action."
    : stale
      ? "Position observation is stale. Refresh before reviewing another action."
      : state && reader
        ? localWriteBlock(
            reader.config,
            state,
            session.account,
            session.chainId,
          )
        : "Configure and refresh a current owner position.";
  const invalidateDraft = () => {
    executor?.invalidate();
    setReview(null);
  };
  const prepare = async (action: CashPotAction) => {
    if (!executor || busy) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    setReview(null);
    const version = request.current;
    try {
      const result = await executor.review(action);
      if (version === request.current) setReview(result);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Simulation failed.");
    } finally {
      setBusy(false);
    }
  };
  const submit = async () => {
    if (!executor || !review || busy) return;
    setBusy(true);
    setError(null);
    const intent = review;
    setReview(null);
    try {
      const hash = await executor.submit(intent);
      setNotice(
        `Verified local receipt: ${hash}. Refresh before the next action. Approvals require a separate fresh funding review.`,
      );
      setState(null);
      setRevision((r) => r + 1);
    } catch (e) {
      setError(
        e instanceof Error
          ? e.message
          : "Wallet request rejected or execution unavailable. Review again.",
      );
      setState(null);
    } finally {
      setPendingHash(executor.pendingHash());
      setBusy(false);
    }
  };
  const recover = async () => {
    if (!executor || busy) return;
    setBusy(true);
    setError(null);
    try {
      const hash = await executor.recoverPending();
      if (hash) {
        setNotice(
          `Verified recovered local receipt: ${hash}. Refresh current position before another action.`,
        );
        setState(null);
        setRevision((r) => r + 1);
      } else
        setNotice(
          "Receipt still pending. No new transaction is authorized; verify again after it is mined.",
        );
    } catch (e) {
      setError(
        e instanceof Error ? e.message : "Receipt recovery unavailable.",
      );
    } finally {
      setPendingHash(executor.pendingHash());
      setBusy(false);
    }
  };
  return (
    <div className="cash-pot-page">
      <div className="page-heading">
        <div>
          <div className="eyebrow">YOUR OWNER POSITION</div>
          <h1>Cash Pot</h1>
          <p>
            Keep your pair in one owner position. Review every local action,
            with an independent path to exit.
          </p>
        </div>
        <span className="research-tag">
          <ShieldCheck size={14} /> Local experiment
        </span>
      </div>
      <div className="cash-pot-layout">
        <section
          className="research-panel cash-pot-summary"
          aria-label="Current Cash Pot position"
        >
          <div className="research-panel-heading">
            <div>
              <h2>
                <Layers3 size={20} /> Current position
              </h2>
              <p>Current CashPotPosition contract · individual owner custody</p>
            </div>
            <button
              className="button secondary"
              disabled={!reader || busy}
              onClick={refresh}
            >
              <RefreshCw size={15} /> Refresh position
            </button>
          </div>
          {!reader ? (
            <div className="cash-pot-empty">
              <Wallet size={30} />
              <h3>No owner position configured</h3>
              <p>
                Set the public RPC URL and position address to read your current
                contract. No deployment or example balances are assumed.
              </p>
              <code>
                VITE_CASH_POT_RPC_URL
                <br />
                VITE_CASH_POT_POSITION
              </code>
            </div>
          ) : !state ? (
            <p role="status">
              {busy
                ? "Reading position at one canonical block…"
                : "Position data unavailable. Refresh to retry."}
            </p>
          ) : (
            <>
              <p className="research-caption">
                {stale
                  ? "Stale observation · refresh required"
                  : "Observed locally"}{" "}
                · block {BigInt(state.block).toString()} ·{" "}
                {new Date(state.observedAt).toISOString()}
              </p>
              <div className="cash-pot-balances">
                {state.tokens.map((token, i) => (
                  <div key={token}>
                    <span>Token {i} · idle in position</span>
                    <strong>
                      {state.balances[i].toString()} <small>raw</small>
                    </strong>
                    <code>{token}</code>
                    <span>
                      Wallet:{" "}
                      {session.account
                        ? `${state.walletBalances[i]} raw`
                        : "Connect to read"}
                    </span>
                  </div>
                ))}
              </div>
              <p className="research-caption">
                Idle balances exclude active liquidity principal and uncollected
                venue fees. USD value, APY, rewards and fee estimates are
                unspecified.
              </p>
              <dl className="research-evidence">
                <div>
                  <dt>Owner / exit receiver</dt>
                  <dd>
                    <code>{state.owner}</code>
                  </dd>
                </div>
                <div>
                  <dt>Position</dt>
                  <dd>
                    <code>{state.position}</code>
                  </dd>
                </div>
                <div>
                  <dt>Active adapter</dt>
                  <dd>
                    <code>{state.adapter}</code>
                  </dd>
                </div>
                <div>
                  <dt>Active range</dt>
                  <dd>
                    {state.lower.toString()} → {state.upper.toString()} ·{" "}
                    {state.liquidity.toString()} raw liquidity
                  </dd>
                </div>
                <div>
                  <dt>Entry availability</dt>
                  <dd>
                    {state.entryAvailable
                      ? "Admitted · entry guard passed"
                      : "Blocked · paused or admission/policy unavailable"}
                  </dd>
                </div>
                <div>
                  <dt>Admission / revision</dt>
                  <dd>
                    {state.admission ? "Enabled" : "Disabled"} ·{" "}
                    {state.revision.toString()}
                  </dd>
                </div>
                <div>
                  <dt>Entry pause</dt>
                  <dd>{state.entryPaused ? "Paused" : "Unpaused"}</dd>
                </div>
                <div>
                  <dt>Owner exit</dt>
                  <dd>
                    Independent of entry pause, admission and keeper. Exact
                    simulation and token/venue transfer availability still
                    apply.
                  </dd>
                </div>
                <div>
                  <dt>Operator fees</dt>
                  <dd>0 performance fee · 0 keeper bounty</dd>
                </div>
                <div>
                  <dt>Keeper / expiry</dt>
                  <dd>
                    <code>{state.keeper}</code> ·{" "}
                    {state.keeperExpiresAt.toString()} Unix seconds
                  </dd>
                </div>
                <div>
                  <dt>Pending plan</dt>
                  <dd>
                    {
                      ["None", "Reinvestment", "Range"][
                        Number(state.pendingPlanKind)
                      ]
                    }
                    <code>{state.pendingPlanHash}</code>
                  </dd>
                </div>
              </dl>
              <details className="research-details">
                <summary>Configuration & read evidence</summary>
                <dl className="research-evidence">
                  {[
                    [
                      "Chain / block",
                      `${state.chainId} / ${BigInt(state.block)}`,
                    ],
                    ["Block hash", state.blockHash],
                    ["Original config", state.configId],
                    ["Active config", state.activeConfigId],
                    ["Registry", state.registry],
                    ["Runtime hash", state.runtimeHash],
                    [
                      "Runtime verification",
                      state.verifiedRuntime
                        ? "Matches explicitly trusted local runtime"
                        : "Read only · trusted runtime hash missing/mismatched",
                    ],
                    ["State commitment", state.stateHash],
                  ].map(([label, value]) => (
                    <div key={label}>
                      <dt>{label}</dt>
                      <dd>
                        <code>{value}</code>
                      </dd>
                    </div>
                  ))}
                </dl>
              </details>
            </>
          )}
        </section>
        <aside
          className="research-panel cash-pot-actions"
          aria-label="Owner actions"
        >
          <h2>Manage Cash Pot</h2>
          <p>
            Local chain 31337 only. Every button prepares an exact simulation
            before any wallet request.
          </p>
          {block && <p className="research-limit">{block}</p>}
          {!provider && (
            <p className="research-caption">
              Connect a browser wallet from the top bar to review owner actions.
            </p>
          )}
          <fieldset disabled={!!block || !executor || busy}>
            <legend>Fund idle balances</legend>
            <p>
              No liquidity is added. Approvals target only this position and the
              exact raw amount; existing allowances are reset first.
            </p>
            {amounts.map((v, i) => (
              <label key={i}>
                Token {i} raw amount
                <input
                  inputMode="numeric"
                  value={v}
                  onChange={(e) => {
                    invalidateDraft();
                    setAmounts((a) =>
                      a.map((old, j) => (j === i ? e.target.value : old)),
                    );
                  }}
                />
              </label>
            ))}
            <button
              className="button primary"
              disabled={!state?.entryAvailable}
              onClick={() =>
                void prepare({
                  kind: "fundIdle",
                  amount0: amounts[0],
                  amount1: amounts[1],
                })
              }
            >
              Review idle funding
            </button>
          </fieldset>
          <div className="cash-pot-action-row">
            <button
              className="button secondary"
              disabled={!!block || !executor || busy}
              onClick={() => void prepare({ kind: "collectFees" })}
            >
              Review fee collection
            </button>
            <button
              className="button secondary"
              disabled={!!block || !executor || busy}
              onClick={() =>
                void prepare({ kind: "pause", paused: !state?.entryPaused })
              }
            >
              Review {state?.entryPaused ? "resume" : "entry pause"}
            </button>
            <button
              className="button secondary"
              disabled={!!block || !executor || busy}
              onClick={() => void prepare({ kind: "revokeKeeper" })}
            >
              Review keeper revocation
            </button>
          </div>
          <fieldset disabled={!!block || !executor || busy}>
            <legend>
              <ArrowDownLeft size={16} /> Exit all to owner
            </legend>
            <p>
              Enter exact minimum outputs in raw units. Zero means you accept no
              minimum for that bound. Exit sends both tokens to the immutable
              owner.
            </p>
            {[
              "Token 0 principal minimum",
              "Token 1 principal minimum",
              "Token 0 total minimum",
              "Token 1 total minimum",
            ].map((label, i) => (
              <label key={label}>
                {label}
                <input
                  inputMode="numeric"
                  placeholder="Enter raw minimum"
                  value={minima[i]}
                  onChange={(e) => {
                    invalidateDraft();
                    setMinima((a) =>
                      a.map((old, j) => (i === j ? e.target.value : old)),
                    );
                  }}
                />
              </label>
            ))}
            <label className="cash-pot-check">
              <input
                type="checkbox"
                checked={exitAcknowledged}
                onChange={(e) => {
                  invalidateDraft();
                  setExitAcknowledged(e.target.checked);
                }}
              />{" "}
              I reviewed the minima and owner receiver.
            </label>
            <button
              className="button secondary"
              disabled={!exitAcknowledged || minima.some((x) => !x)}
              onClick={() =>
                void prepare({
                  kind: "exitAll",
                  minPrincipal0: minima[0],
                  minPrincipal1: minima[1],
                  minTotal0: minima[2],
                  minTotal1: minima[3],
                })
              }
            >
              Review full exit
            </button>
          </fieldset>
        </aside>
      </div>
      {pendingHash && (
        <section
          className="research-panel"
          aria-label="Pending transaction recovery"
        >
          <h2>Receipt verification pending</h2>
          <code>{pendingHash}</code>
          <p>
            Refresh does not clear a pending transaction. Verify its exact
            receipt independently before another action.
          </p>
          <button
            className="button secondary"
            disabled={busy}
            onClick={() => void recover()}
          >
            Verify pending receipt
          </button>
        </section>
      )}
      {error && (
        <p className="cash-pot-message" role="alert">
          {error}
        </p>
      )}
      {notice && (
        <p className="cash-pot-message" role="status">
          {notice}
        </p>
      )}
      <section
        className="research-panel cash-pot-blocked"
        aria-label="Blocked proposals"
      >
        <h2>Existing NFT positions & next moves</h2>
        <p>
          Managing a wallet-owned V4 NFT is the intended product direction.
          Current CashPotPosition contracts do not import or rebalance an
          existing NFT, and no live venue has been admitted here.
        </p>
        <div className="cash-pot-proposals">
          {[
            [
              "Existing NFT rebalance",
              "Blocked · unsupported contract custody and no admitted live venue.",
            ],
            [
              "Pair liquidity / USDG funding",
              "Blocked · requires a qualified exact liquidity or conversion quote.",
            ],
            [
              "Same-range reinvestment",
              "Blocked · requires exact removal/addition bounds, fresh state and an owner plan.",
            ],
            [
              "Move to another range",
              "Blocked · requires a separately admitted compatible range and qualified exact plan.",
            ],
          ].map(([title, reason]) => (
            <div key={title}>
              <h3>{title}</h3>
              <p>{reason}</p>
              <button className="button secondary" disabled>
                Unavailable
              </button>
            </div>
          ))}
        </div>
      </section>
      {review && (
        <Modal
          title="Review local transaction"
          onClose={() => {
            executor?.invalidate();
            setReview(null);
          }}
          wide
        >
          <p>{review.label}</p>
          <dl className="research-evidence">
            {[
              ["Chain", "31337 · loopback RPC only"],
              ["From", review.transaction.from],
              ["To", review.transaction.to],
              ["Native value", "0"],
              ["Gas limit", BigInt(review.transaction.gas).toString()],
              ["Gas price", `${BigInt(review.transaction.gasPrice)} wei`],
              [
                "Maximum native gas cost",
                `${BigInt(review.transaction.gas) * BigInt(review.transaction.gasPrice)} wei`,
              ],
              ["Owner receiver", review.state.owner],
              ["Calldata", review.transaction.data],
              [
                "Simulation block",
                `${BigInt(review.state.block)} · ${review.state.blockHash}`,
              ],
              ["Deadline", `${review.deadline} Unix seconds`],
            ].map(([label, value]) => (
              <div key={label}>
                <dt>{label}</dt>
                <dd>
                  <code>{value}</code>
                </dd>
              </div>
            ))}
          </dl>
          <p>
            Fresh state, wallet identity and simulation are checked again before
            sending. This review expires in 30 seconds. Every owner mutation
            invalidates a pending keeper plan.
          </p>
          <button
            className="button primary"
            disabled={busy}
            onClick={() => void submit()}
          >
            Confirm exact local transaction
          </button>
        </Modal>
      )}
    </div>
  );
}
