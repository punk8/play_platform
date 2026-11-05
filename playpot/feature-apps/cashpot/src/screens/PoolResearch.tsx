import { useEffect, useState } from "react";
import {
  ArrowUpRight,
  Database,
  Info,
  RefreshCw,
  ShieldAlert,
} from "lucide-react";
import {
  createPoolCandidateAdapter,
  getPoolObservationFreshness,
} from "../adapters";
import type {
  PoolCandidateDescriptor,
  PoolCandidateObservation,
} from "../domain";

const adapter = createPoolCandidateAdapter();
const pair = (candidate: PoolCandidateDescriptor) =>
  candidate.currencies.map((currency) => currency.symbol).join(" / ");
const timeLabel = (iso: string) => iso.replace("T", " ").replace("Z", " UTC");
const reasonLabel = (code: string) => code.toLowerCase().replaceAll("_", " ");

function EvidenceRow({
  label,
  children,
}: {
  label: string;
  children: React.ReactNode;
}) {
  return (
    <div>
      <dt>{label}</dt>
      <dd>{children}</dd>
    </div>
  );
}

export function PoolResearchPage() {
  const [candidates, setCandidates] = useState<
    readonly PoolCandidateDescriptor[]
  >([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [listLoading, setListLoading] = useState(true);
  const [listError, setListError] = useState<string | null>(null);
  const [listRevision, setListRevision] = useState(0);
  const [storedObservation, setObservation] =
    useState<PoolCandidateObservation | null>(null);
  const [observationLoading, setObservationLoading] = useState(false);
  const [observationError, setObservationError] = useState<string | null>(null);
  const [refreshRevision, setRefreshRevision] = useState(0);
  const [now, setNow] = useState(Date.now);
  const candidate = candidates.find((item) => item.candidateId === selectedId);
  const observation =
    storedObservation?.candidateId === candidate?.candidateId &&
    storedObservation?.configVersion === candidate?.configVersion
      ? storedObservation
      : null;

  useEffect(() => {
    const controller = new AbortController();
    setListLoading(true);
    setListError(null);
    adapter
      .listCandidates(controller.signal)
      .then((items) => {
        if (controller.signal.aborted) return;
        setCandidates(items);
        setSelectedId(items[0]?.candidateId ?? null);
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        setCandidates([]);
        setSelectedId(null);
        setListError(
          error instanceof Error
            ? error.message
            : "The pool research service could not be reached.",
        );
      })
      .finally(() => {
        if (!controller.signal.aborted) setListLoading(false);
      });
    return () => controller.abort();
  }, [listRevision]);

  useEffect(() => {
    setObservation(null);
    setObservationError(null);
    if (!candidate) return;
    const controller = new AbortController();
    setObservationLoading(true);
    adapter
      .observeCandidate(candidate, controller.signal)
      .then((result) => {
        if (controller.signal.aborted) return;
        setNow(Date.now());
        setObservation(result);
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted)
          setObservationError(
            error instanceof Error
              ? error.message
              : "The pool observation is unavailable.",
          );
      })
      .finally(() => {
        if (!controller.signal.aborted) setObservationLoading(false);
      });
    return () => controller.abort();
  }, [candidate, refreshRevision]);

  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    const update = () => setNow(Date.now());
    document.addEventListener("visibilitychange", update);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", update);
    };
  }, []);

  const freshness = observation
    ? getPoolObservationFreshness(observation, now)
    : "unavailable";
  return (
    <div className="pool-research">
      <div className="page-heading">
        <div>
          <div className="eyebrow">EXISTING EXTERNAL INFRASTRUCTURE</div>
          <h1>
            Pool <em>research.</em>
          </h1>
          <p>Inspect a pool’s identity and state at a specific block.</p>
        </div>
        <span className="research-tag">
          <Database size={15} /> Read only
        </span>
      </div>
      <div className="research-boundary">
        <ShieldAlert size={21} />
        <p>
          These candidates are separate from the vault catalog. A pool
          observation establishes no ALM deployment, owned position, asset
          admission, eligibility, or yield. Deposits and all other execution
          remain disabled.
        </p>
      </div>
      {listLoading ? (
        <p className="research-status" role="status">
          Loading pool references…
        </p>
      ) : listError ? (
        <div className="research-unavailable" role="alert">
          <h2>Pool research unavailable</h2>
          <p>{listError}</p>
          <p>No saved observations are substituted for this read.</p>
          <button
            className="button secondary"
            onClick={() => setListRevision((value) => value + 1)}
          >
            Retry connection
          </button>
        </div>
      ) : candidates.length === 0 ? (
        <div className="research-unavailable">
          <h2>No pool candidates configured</h2>
          <p>The research service has returned an empty reference list.</p>
        </div>
      ) : (
        <>
          <div className="research-candidates" aria-label="Pool candidates">
            {candidates.map((item) => (
              <button
                key={item.candidateId}
                aria-pressed={item.candidateId === selectedId}
                onClick={() => setSelectedId(item.candidateId)}
              >
                <span>{pair(item)}</span>
                <small>
                  External pool ·{" "}
                  {item.chainId === "4663"
                    ? "Robinhood mainnet"
                    : `Chain ${item.chainId}`}
                </small>
              </button>
            ))}
          </div>
          {candidate && (
            <>
              <section
                className="research-panel"
                aria-labelledby="pool-observation-heading"
              >
                <div className="research-panel-heading">
                  <div>
                    <span className="eyebrow">BLOCK OBSERVATION</span>
                    <h2 id="pool-observation-heading">{pair(candidate)}</h2>
                  </div>
                  <button
                    className="button secondary"
                    disabled={observationLoading}
                    onClick={() => setRefreshRevision((value) => value + 1)}
                  >
                    <RefreshCw size={15} />
                    {observationLoading
                      ? "Reading pool…"
                      : "Refresh observation"}
                  </button>
                </div>
                {observationLoading ? (
                  <p className="research-status" role="status">
                    Reading the pool at one canonical block hash…
                  </p>
                ) : observationError ||
                  observation?.status === "unavailable" ? (
                  <div className="research-unavailable" role="alert">
                    <h3>Observation unavailable</h3>
                    <p>
                      {observationError ??
                        "The service could not verify a complete core observation. No pool state is available."}
                    </p>
                    {observation?.status === "unavailable" && (
                      <ul className="research-reasons">
                        {observation.reasonCodes.map((reason) => (
                          <li key={reason}>
                            <code>{reason}</code>
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                ) : observation?.status === "observed" ? (
                  <>
                    <div
                      className={`research-freshness ${freshness}`}
                      role="status"
                    >
                      <span className="research-tag">
                        {freshness === "current"
                          ? "Recent observation"
                          : "Stale observation"}
                      </span>
                      <p>
                        {freshness === "current"
                          ? "Within the local 30-second age limit. State and fees may change after this block."
                          : "The 30-second observation window has expired or time could not be verified. Refresh to request a new read."}
                      </p>
                    </div>
                    <dl className="research-evidence">
                      <EvidenceRow label="Network">
                        {observation.chainId === "4663"
                          ? "Robinhood Chain mainnet"
                          : "External network"}{" "}
                        · chain {observation.chainId}
                      </EvidenceRow>
                      <EvidenceRow label="As-of block">
                        <code>{observation.snapshot.blockNumber}</code>
                      </EvidenceRow>
                      <EvidenceRow label="Block hash">
                        <code>{observation.snapshot.blockHash}</code>
                      </EvidenceRow>
                      <EvidenceRow label="Block time">
                        <time dateTime={observation.snapshot.blockTimestamp}>
                          {timeLabel(observation.snapshot.blockTimestamp)}
                        </time>
                      </EvidenceRow>
                      <EvidenceRow label="Observed at">
                        <time dateTime={observation.snapshot.observedAt}>
                          {timeLabel(observation.snapshot.observedAt)}
                        </time>
                      </EvidenceRow>
                      <EvidenceRow label="RPC source">
                        <a
                          className="research-source"
                          href={observation.snapshot.source}
                          target="_blank"
                          rel="noreferrer"
                        >
                          {observation.snapshot.source}
                        </a>
                      </EvidenceRow>
                    </dl>
                    <p className="research-caption">
                      One provider, canonical-hash reads and a closing block
                      re-read. Finality: observed. Independent consensus and
                      finalized status are unverified. This age limit is not an
                      oracle heartbeat or a trading-session policy.
                    </p>
                    <div className="research-liquidity">
                      <span className="eyebrow">
                        ACTIVE LIQUIDITY · RAW UNITS
                      </span>
                      <strong>
                        {observation.observation.activeLiquidityRaw}
                      </strong>
                      <p>
                        Uniswap v4 liquidity units. This value is not token
                        reserves, TVL, executable depth, or ownership.
                      </p>
                    </div>
                    <FeeObservations
                      observation={observation}
                      candidate={candidate}
                    />
                    <details className="research-details">
                      <summary>Raw pool state & read verification</summary>
                      <dl className="research-evidence">
                        <EvidenceRow label="Initialized">
                          {observation.observation.initialized
                            ? "Yes, at this block"
                            : "No, at this block"}
                        </EvidenceRow>
                        <EvidenceRow label="sqrtPriceX96">
                          <code>{observation.observation.sqrtPriceX96}</code>
                        </EvidenceRow>
                        <EvidenceRow label="Tick">
                          <code>{observation.observation.tick}</code>
                        </EvidenceRow>
                        <EvidenceRow label="Read binding">
                          <code>
                            {observation.observation.readBinding.blockTagMethod}
                          </code>
                        </EvidenceRow>
                        {Object.entries(
                          observation.observation.runtimeCodeSha256,
                        ).map(([name, hash]) => (
                          <EvidenceRow
                            key={name}
                            label={`${name} runtime SHA-256`}
                          >
                            <code>{hash}</code>
                          </EvidenceRow>
                        ))}
                      </dl>
                      <p className="research-caption">
                        Slot0 values are pool state, not an admitted oracle
                        price or a USD valuation. Runtime matching does not
                        prove an audit, issuer provenance, redeemability, or
                        safe exits.
                      </p>
                    </details>
                  </>
                ) : null}
              </section>
              <IdentityPanel candidate={candidate} />
              <section
                className="research-panel"
                aria-labelledby="research-admission-heading"
              >
                <div className="research-panel-heading">
                  <div>
                    <span className="eyebrow">ADMISSION UNRESOLVED</span>
                    <h2 id="research-admission-heading">
                      Research remains open.
                    </h2>
                  </div>
                  <span className="research-tag">Execution disabled</span>
                </div>
                <p className="research-caption">
                  Issuer terms, transfer controls, oracle and market-session
                  evidence, custody, safe exits, and fee attribution still
                  require review.
                </p>
                <details className="research-details">
                  <summary>View unresolved review reasons</summary>
                  <ul className="research-reasons">
                    {Array.from(
                      new Set([
                        ...candidate.admission.reasons,
                        ...candidate.currencies.flatMap(
                          (currency) => currency.reasons,
                        ),
                      ]),
                    ).map((reason) => (
                      <li key={reason}>
                        <span>{reasonLabel(reason)}</span>
                        <code>{reason}</code>
                      </li>
                    ))}
                  </ul>
                </details>
                <div className="research-limit">
                  <Info size={17} />
                  <span>
                    Reading or refreshing this pool cannot enable a deposit,
                    withdrawal, swap, rebalance, or reward claim.
                  </span>
                </div>
              </section>
            </>
          )}
        </>
      )}
    </div>
  );
}

function FeeObservations({
  observation,
  candidate,
}: {
  observation: Extract<PoolCandidateObservation, { status: "observed" }>;
  candidate: PoolCandidateDescriptor;
}) {
  const fees = observation.observation.fees;
  return (
    <section className="research-fees" aria-labelledby="research-fee-heading">
      <h3 id="research-fee-heading">Fees, with their context.</h3>
      <p className="research-caption">
        A dynamic hook can override the stored LP fee. These hook readings are
        mutable observations at the displayed block; total execution fees are
        unknown.
      </p>
      <dl className="research-evidence">
        <EvidenceRow label="Stored LP fee">
          <code>{fees.storedLpFeeRaw}</code> millionths{" "}
          <span className="research-value-note">
            Zero does not imply zero total swap fees.
          </span>
        </EvidenceRow>
        {(["zeroForOne", "oneForZero"] as const).map((direction, index) => {
          const fee = fees.currentHookFee[direction];
          return (
            <EvidenceRow
              key={direction}
              label={`Hook: currency${index} → currency${1 - index}`}
            >
              <span>
                {candidate.currencies[index].symbol} →{" "}
                {candidate.currencies[1 - index].symbol}
              </span>
              {fee.status === "observed" ? (
                <>
                  <strong className="research-fee-value">{fee.percent}%</strong>
                  <span className="research-value-note">
                    <code>{fee.valueRaw}</code> millionths · {direction}
                  </span>
                </>
              ) : (
                <>
                  <strong className="research-fee-value">Unavailable</strong>
                  <span className="research-value-note">
                    {fee.reasonCodes.join(", ")}
                  </span>
                </>
              )}
            </EvidenceRow>
          );
        })}
        <EvidenceRow label="Protocol fee data">
          <code>{fees.protocolFeePackedRaw}</code>
          <span className="research-value-note">
            Packed directional 12-bit data, not one scalar rate or revenue.
          </span>
        </EvidenceRow>
        <EvidenceRow label="Total execution fee">
          Unknown · no execution quote
        </EvidenceRow>
      </dl>
      <p className="research-caption">
        Reader: <code>{fees.feeSource.signature}</code> on the identified hook.
        Direction follows canonical currency ordering.
      </p>
    </section>
  );
}

function IdentityPanel({ candidate }: { candidate: PoolCandidateDescriptor }) {
  return (
    <section
      className="research-panel"
      aria-labelledby="research-identity-heading"
    >
      <div className="research-panel-heading">
        <div>
          <span className="eyebrow">QUALIFIED REFERENCE</span>
          <h2 id="research-identity-heading">The exact pool.</h2>
        </div>
      </div>
      <p className="research-caption">
        Identity and currency metadata come from the reference below. A fresh
        pool read does not re-attest token metadata, issuer terms, or admission.
      </p>
      <dl className="research-evidence">
        <EvidenceRow label="Pool ID">
          <code>{candidate.poolId}</code>
        </EvidenceRow>
        <EvidenceRow label="Reference source">
          <a
            className="research-source"
            href={candidate.source.url}
            target="_blank"
            rel="noreferrer"
          >
            {candidate.source.url} <ArrowUpRight size={14} />
          </a>
        </EvidenceRow>
        <EvidenceRow label="Reference observed">
          <time dateTime={candidate.source.observedAt}>
            {timeLabel(candidate.source.observedAt)}
          </time>
        </EvidenceRow>
      </dl>
      <details className="research-details">
        <summary>PoolKey, contracts & historical metadata</summary>
        <dl className="research-evidence">
          <EvidenceRow label="Candidate">
            <code>{candidate.candidateId}</code>
          </EvidenceRow>
          <EvidenceRow label="Configuration">
            <code>{candidate.configVersion}</code>
          </EvidenceRow>
          <EvidenceRow label="Chain ID">
            <code>{candidate.chainId}</code>
          </EvidenceRow>
          <EvidenceRow label="PoolManager">
            <code>{candidate.poolManager}</code>
          </EvidenceRow>
          <EvidenceRow label="StateView">
            <code>{candidate.stateView}</code>
          </EvidenceRow>
          {candidate.currencies.map((currency, index) => (
            <EvidenceRow
              key={currency.address}
              label={`Currency${index} · ${currency.symbol}`}
            >
              <code>{currency.address}</code>
              <span className="research-value-note">
                Historical decimals: {currency.decimals} · {currency.kind} ·
                admission unresolved
              </span>
            </EvidenceRow>
          ))}
          <EvidenceRow label="PoolKey fee flag">
            <code>{candidate.poolKey.fee}</code>
            <span className="research-value-note">
              Dynamic-fee marker, not a fee rate.
            </span>
          </EvidenceRow>
          <EvidenceRow label="Tick spacing">
            <code>{candidate.poolKey.tickSpacing}</code>
          </EvidenceRow>
          <EvidenceRow label="Hook">
            <code>{candidate.poolKey.hooks}</code>
          </EvidenceRow>
          <EvidenceRow label="Reference evidence">
            <code>{candidate.source.evidencePath}</code>
          </EvidenceRow>
        </dl>
      </details>
    </section>
  );
}
