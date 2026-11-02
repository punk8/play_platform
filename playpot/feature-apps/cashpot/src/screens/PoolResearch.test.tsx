import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PoolCandidateReadAdapter } from "../adapters/poolCandidates";
import type {
  PoolCandidateDescriptor,
  PoolCandidateObservation,
} from "../domain";
import { App } from "../App";
import { PoolResearchPage } from "./PoolResearch";

const reads = vi.hoisted(() => ({
  listCandidates: vi.fn<PoolCandidateReadAdapter["listCandidates"]>(),
  observeCandidate: vi.fn<PoolCandidateReadAdapter["observeCandidate"]>(),
}));

vi.mock("../adapters", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../adapters")>()),
  createPoolCandidateAdapter: () => reads,
}));

// Synthetic values exercise the UI, not a saved external-pool observation.
// Adapter schema/identity verification is tested independently.
const observedAt = "2026-01-15T12:00:00.000Z";
const now = Date.parse(observedAt);
const blockHash = `0x${"ab".repeat(32)}` as const;
const rawLiquidity = "340282366920938463463374607431768211455";
const rawPrice = "79228162514264337593543950337";
const disabledAction = {
  allowed: false,
  reasons: ["EXECUTION_DISABLED"],
  validUntil: null,
} as const;
const candidate: PoolCandidateDescriptor = {
  schemaVersion: "alm.pool-candidate-descriptor.v1",
  sourceKind: "qualified-reference",
  candidateId: "synthetic-ui-pool",
  configVersion: "synthetic-v1",
  classification: "existing-pool-candidate",
  chainId: "4663",
  poolManager: "0x1111111111111111111111111111111111111111",
  stateView: "0x2222222222222222222222222222222222222222",
  poolId: `0x${"cd".repeat(32)}`,
  poolKey: {
    currency0: "0x3333333333333333333333333333333333333333",
    currency1: "0x4444444444444444444444444444444444444444",
    hooks: "0x5555555555555555555555555555555555555555",
    fee: "8388608",
    tickSpacing: 60,
  },
  currencies: [
    {
      address: "0x3333333333333333333333333333333333333333",
      symbol: "SYNTH",
      decimals: "18",
      kind: "stock-token",
      admission: "unresolved",
      reasons: ["ISSUER_UNVERIFIED"],
    },
    {
      address: "0x4444444444444444444444444444444444444444",
      symbol: "TESTUSD",
      decimals: "6",
      kind: "quote-token",
      admission: "unresolved",
      reasons: ["TRANSFER_POLICY_UNVERIFIED"],
    },
  ],
  admission: { status: "unresolved", reasons: ["POOL_CANDIDATE_NOT_ADMITTED"] },
  source: {
    url: "https://example.invalid/synthetic-reference",
    observedAt: "2026-01-14T12:00:00.000Z",
    evidencePath: "ops/evidence/synthetic-ui-only.json",
  },
  executionAllowed: false,
  actions: {
    deposit: disabledAction,
    redeemInKind: disabledAction,
    zap: disabledAction,
    rebalance: disabledAction,
    claimRewards: disabledAction,
  },
};

function observed(): Extract<PoolCandidateObservation, { status: "observed" }> {
  return {
    ...candidate,
    schemaVersion: "alm.pool-candidate.v1",
    status: "observed",
    provenance: "chain",
    reasonCodes: ["EXECUTION_DISABLED", "POOL_CANDIDATE_NOT_ADMITTED"],
    snapshot: {
      chainId: 4663,
      blockNumber: "9007199254740993",
      blockHash,
      parentHash: `0x${"ef".repeat(32)}`,
      blockTimestamp: observedAt,
      observedAt,
      sourceUpdatedAt: observedAt,
      finality: "observed",
      canonical: "verified",
      freshness: "current",
      source: "https://example.invalid/synthetic-rpc",
      verification: "single-provider-block-reread",
    },
    observation: {
      initialized: true,
      sqrtPriceX96: rawPrice,
      tick: 0,
      activeLiquidityRaw: rawLiquidity,
      readBinding: { blockHash, blockTagMethod: "eip1898-requireCanonical" },
      runtimeCodeSha256: {
        poolManager: `0x${"11".repeat(32)}`,
        stateView: `0x${"22".repeat(32)}`,
        hooks: `0x${"33".repeat(32)}`,
      },
      managerBindings: {
        stateView: candidate.poolManager,
        hooks: candidate.poolManager,
      },
      fees: {
        unit: "millionths",
        storedLpFeeRaw: "0",
        protocolFeePackedRaw: "819300",
        protocolFeeEncoding: "packed-directional-12-bit",
        dynamic: true,
        currentHookFee: {
          zeroForOne: {
            status: "observed",
            valueRaw: "150",
            percent: "0.015",
            reasonCodes: [],
          },
          oneForZero: {
            status: "observed",
            valueRaw: "12345",
            percent: "1.2345",
            reasonCodes: [],
          },
        },
        feeSource: {
          kind: "hook-currentFee",
          address: candidate.poolKey.hooks,
          signature: "currentFee(bytes32,bool)",
          unit: "millionths",
        },
        quoteType: "mutable-block-observation",
        executionFeeRaw: null,
        reasonCodes: [
          "DYNAMIC_HOOK_FEE_OVERRIDE",
          "TOTAL_EXECUTION_FEE_NOT_QUOTED",
        ],
      },
    },
  };
}

function unavailable(): PoolCandidateObservation {
  return {
    ...candidate,
    schemaVersion: "alm.pool-candidate.v1",
    status: "unavailable",
    provenance: "unavailable",
    snapshot: null,
    observation: null,
    reasonCodes: [
      "POOL_OBSERVATION_UNAVAILABLE",
      "CORE_READ_FAILED",
      "EXECUTION_DISABLED",
    ],
  };
}

function evidenceRow(label: string) {
  const term = screen.getByText(label, { selector: "dt" });
  return within(term.parentElement!);
}

beforeEach(() => {
  reads.listCandidates.mockReset().mockResolvedValue([candidate]);
  reads.observeCandidate.mockReset().mockResolvedValue(observed());
  vi.spyOn(Date, "now").mockReturnValue(now);
  window.history.replaceState(null, "", "/");
  vi.stubGlobal("scrollTo", vi.fn());
});

afterEach(() => {
  vi.useRealTimers();
});

describe("pool research evidence boundaries", () => {
  it("shows list failure without saved data and retries the connection explicitly", async () => {
    const user = userEvent.setup();
    reads.listCandidates.mockRejectedValueOnce(
      new Error("Research service unreachable."),
    );
    render(<PoolResearchPage />);
    const alert = await screen.findByRole("alert");
    expect(
      within(alert).getByRole("heading", { name: "Pool research unavailable" }),
    ).toBeVisible();
    expect(
      within(alert).getByText(
        "No saved observations are substituted for this read.",
      ),
    ).toBeVisible();
    expect(reads.observeCandidate).not.toHaveBeenCalled();
    expect(screen.queryByText(rawLiquidity)).not.toBeInTheDocument();
    await user.click(
      within(alert).getByRole("button", { name: "Retry connection" }),
    );
    expect(await screen.findByText("Recent observation")).toBeVisible();
    expect(reads.listCandidates).toHaveBeenCalledTimes(2);
    expect(reads.observeCandidate).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("shows an empty reference list without requesting a pool or substituting examples", async () => {
    reads.listCandidates.mockResolvedValue([]);
    render(<PoolResearchPage />);
    expect(
      await screen.findByRole("heading", {
        name: "No pool candidates configured",
      }),
    ).toBeVisible();
    expect(
      screen.queryByRole("button", { name: "Refresh observation" }),
    ).not.toBeInTheDocument();
    expect(screen.queryByText("Recent observation")).not.toBeInTheDocument();
    expect(reads.observeCandidate).not.toHaveBeenCalled();
  });

  it("preserves exact raw values and block identity with directional fee context", async () => {
    const user = userEvent.setup();
    render(<PoolResearchPage />);
    expect(await screen.findByText(rawLiquidity)).toHaveTextContent(
      rawLiquidity,
      { normalizeWhitespace: false },
    );
    expect(
      evidenceRow("As-of block").getByText("9007199254740993"),
    ).toBeVisible();
    expect(evidenceRow("Block hash").getByText(blockHash)).toBeVisible();
    expect(
      evidenceRow("Observed at").getByText("2026-01-15 12:00:00.000 UTC"),
    ).toBeVisible();
    expect(
      screen.getByText(
        /This value is not token reserves, TVL, executable depth, or ownership/,
      ),
    ).toBeVisible();
    const stored = evidenceRow("Stored LP fee");
    expect(stored.getByText("0")).toBeVisible();
    expect(
      stored.getByText("Zero does not imply zero total swap fees."),
    ).toBeVisible();
    const forward = evidenceRow("Hook: currency0 → currency1");
    expect(forward.getByText("SYNTH → TESTUSD")).toBeVisible();
    expect(forward.getByText("0.015%")).toBeVisible();
    expect(forward.getByText("150")).toBeVisible();
    const reverse = evidenceRow("Hook: currency1 → currency0");
    expect(reverse.getByText("TESTUSD → SYNTH")).toBeVisible();
    expect(reverse.getByText("1.2345%")).toBeVisible();
    expect(reverse.getByText("12345")).toBeVisible();
    expect(evidenceRow("Protocol fee data").getByText("819300")).toBeVisible();
    expect(
      screen.getByText(
        "Packed directional 12-bit data, not one scalar rate or revenue.",
      ),
    ).toBeVisible();
    expect(
      evidenceRow("Total execution fee").getByText(
        "Unknown · no execution quote",
      ),
    ).toBeVisible();
    await user.click(screen.getByText("Raw pool state & read verification"));
    expect(evidenceRow("sqrtPriceX96").getByText(rawPrice)).toBeVisible();
    expect(
      evidenceRow("Read binding").getByText("eip1898-requireCanonical"),
    ).toBeVisible();
    expect(
      screen.getByText(
        /Slot0 values are pool state, not an admitted oracle price or a USD valuation/,
      ),
    ).toBeVisible();
  });

  it("ages an observed block to stale without fetching or promoting a new block", async () => {
    vi.useFakeTimers();
    let clock = now;
    vi.spyOn(Date, "now").mockImplementation(() => clock);
    render(<PoolResearchPage />);
    await act(async () => {});
    expect(screen.getByText("Recent observation")).toBeVisible();
    clock += 29_000;
    await act(async () => {
      vi.advanceTimersByTime(29_000);
    });
    expect(screen.getByText("Recent observation")).toBeVisible();
    clock += 1_000;
    await act(async () => {
      vi.advanceTimersByTime(1_000);
    });
    expect(screen.getByText("Stale observation")).toBeVisible();
    expect(
      screen.getByText(/The 30-second observation window has expired/),
    ).toBeVisible();
    expect(evidenceRow("Block hash").getByText(blockHash)).toBeVisible();
    expect(screen.getByText(rawLiquidity)).toBeVisible();
    expect(reads.listCandidates).toHaveBeenCalledTimes(1);
    expect(reads.observeCandidate).toHaveBeenCalledTimes(1);
  });

  it("retains verified core state when a directional hook fee is unavailable", async () => {
    const result = observed();
    reads.observeCandidate.mockResolvedValue({
      ...result,
      observation: {
        ...result.observation,
        fees: {
          ...result.observation.fees,
          currentHookFee: {
            ...result.observation.fees.currentHookFee,
            zeroForOne: {
              status: "unavailable",
              valueRaw: null,
              percent: null,
              reasonCodes: ["HOOK_FEE_READ_FAILED"],
            },
          },
          reasonCodes: [
            ...result.observation.fees.reasonCodes,
            "HOOK_FEE_UNAVAILABLE",
          ],
        },
      },
    });
    render(<PoolResearchPage />);
    expect(await screen.findByText(rawLiquidity)).toBeVisible();
    expect(screen.getByText("Recent observation")).toBeVisible();
    expect(
      evidenceRow("Hook: currency0 → currency1").getByText("Unavailable"),
    ).toBeVisible();
    expect(
      evidenceRow("Hook: currency0 → currency1").getByText(
        "HOOK_FEE_READ_FAILED",
      ),
    ).toBeVisible();
    expect(
      evidenceRow("Hook: currency1 → currency0").getByText("1.2345%"),
    ).toBeVisible();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("shows core read failure with reason codes and no pool state", async () => {
    reads.observeCandidate.mockResolvedValue(unavailable());
    render(<PoolResearchPage />);
    const alert = await screen.findByRole("alert");
    expect(
      within(alert).getByRole("heading", { name: "Observation unavailable" }),
    ).toBeVisible();
    expect(within(alert).getByText("CORE_READ_FAILED")).toBeVisible();
    expect(screen.queryByText(rawLiquidity)).not.toBeInTheDocument();
    expect(screen.queryByText("Stored LP fee")).not.toBeInTheDocument();
    expect(screen.queryByText("Recent observation")).not.toBeInTheDocument();
    expect(
      screen.getByRole("heading", { name: "The exact pool." }),
    ).toBeVisible();
    expect(screen.getByText("Execution disabled")).toBeVisible();
  });

  it("clears previous observed state during refresh and keeps it cleared after refresh failure", async () => {
    const user = userEvent.setup();
    render(<PoolResearchPage />);
    expect(await screen.findByText(rawLiquidity)).toBeVisible();
    let rejectRead!: (error: Error) => void;
    reads.observeCandidate.mockReturnValueOnce(
      new Promise((_, reject) => {
        rejectRead = reject;
      }),
    );
    await user.click(
      screen.getByRole("button", { name: "Refresh observation" }),
    );
    expect(
      screen.getByText("Reading the pool at one canonical block hash…"),
    ).toBeVisible();
    expect(screen.queryByText(rawLiquidity)).not.toBeInTheDocument();
    expect(screen.queryByText("Recent observation")).not.toBeInTheDocument();
    await act(async () => {
      rejectRead(new Error("Canonical block could not be verified."));
    });
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Canonical block could not be verified.",
    );
    expect(screen.queryByText(rawLiquidity)).not.toBeInTheDocument();
    expect(screen.queryByText(blockHash)).not.toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Refresh observation" }),
    ).toBeEnabled();
    expect(reads.observeCandidate).toHaveBeenCalledTimes(2);
  });

  it("offers only research controls and never requests a wallet operation", async () => {
    const request = vi.fn();
    vi.stubGlobal("ethereum", { request });
    render(<PoolResearchPage />);
    await screen.findByText("Recent observation");
    expect(
      screen.getByText(/These candidates are separate from the vault catalog/),
    ).toBeVisible();
    expect(
      screen.getByText(
        /Reading or refreshing this pool cannot enable a deposit/,
      ),
    ).toBeVisible();
    const buttons = screen.getAllByRole("button");
    expect(buttons).toHaveLength(2);
    expect(buttons[0]).toHaveAccessibleName(
      "SYNTH / TESTUSD External pool · Robinhood mainnet",
    );
    expect(buttons[1]).toHaveAccessibleName("Refresh observation");
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
    expect(request).not.toHaveBeenCalled();
  });

  it("keeps the observed candidate outside the application's illustrative vault catalog", async () => {
    const user = userEvent.setup();
    window.history.replaceState(null, "", "/#research");
    render(<App />);
    await screen.findByText("Recent observation");
    expect(
      screen.getByRole("button", { name: /SYNTH \/ TESTUSD External pool/ }),
    ).toBeVisible();
    await user.click(
      within(
        screen.getByRole("navigation", { name: "Main navigation" }),
      ).getByRole("link", { name: /Explore vaults/ }),
    );
    await screen.findByRole("textbox", { name: "Search vaults" });
    expect(
      screen.queryByRole("button", { name: /SYNTH/ }),
    ).not.toBeInTheDocument();
    expect(
      screen.getAllByRole("button", { name: /^Explore .* vault$/ }),
    ).toHaveLength(3);
    await user.type(
      screen.getByRole("textbox", { name: "Search vaults" }),
      "SYNTH",
    );
    expect(
      screen.getByRole("heading", { name: "No matching vaults" }),
    ).toBeVisible();
    expect(reads.observeCandidate).toHaveBeenCalledTimes(1);
  });
});
