import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  LocalComposedDescriptor,
  LocalVaultReadResult,
  LocalVaultView,
} from "../domain/localVault";
import type { Address } from "../domain/types";
import { parseLocalVaultSnapshotResponse } from "../adapters/localVault";
import { LocalVaultPage } from "./LocalVault";

const reads = vi.hoisted(() => ({
  listVaults:
    vi.fn<
      (signal?: AbortSignal) => Promise<readonly LocalComposedDescriptor[]>
    >(),
  readSnapshot:
    vi.fn<
      (
        descriptor: LocalComposedDescriptor,
        options?: { account?: string; signal?: AbortSignal },
      ) => Promise<LocalVaultReadResult>
    >(),
}));

vi.mock("../adapters", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../adapters")>()),
  createLocalVaultReadAdapter: () => reads,
}));

// Synthetic local-run data, never a saved observation or a live deployment.
const instant = "2026-01-15T12:00:00.000Z";
const now = Date.parse(instant);
const hash = (byte: string) => `0x${byte.repeat(32)}` as const;
const accountA: Address = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const accountB: Address = "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const idleRaw = ["9007199254740993123456789", "1234567890123456789"] as const;
const totalUnits = "9007199254740993000000000000000001";
const descriptor: LocalComposedDescriptor = {
  schemaVersion: "alm.local-vault-descriptor.v1",
  scope: {
    environment: "local",
    runId: "synthetic-run-one",
    runCommitment: hash("11"),
    chainId: 31337,
    genesisHash: hash("22"),
    manifestVersion: "synthetic-v1",
  },
  vaultId: "synthetic-vault",
  address: "0x1111111111111111111111111111111111111111",
  abiVersion: "experimental-pair-vault-v1",
  configVersion: hash("33"),
  accountingKind: "internal-nontransferable",
  assets: [
    {
      address: "0x2222222222222222222222222222222222222222",
      artifactId: "MockToken6",
      abiVersion: "mock-erc20-v1",
      runtimeSha256: hash("44"),
      kind: "local-mock",
      symbol: "SYN6",
      decimals: 6,
    },
    {
      address: "0x3333333333333333333333333333333333333333",
      artifactId: "MockToken18",
      abiVersion: "mock-erc20-v1",
      runtimeSha256: hash("55"),
      kind: "local-mock",
      symbol: "SYN18",
      decimals: 18,
    },
  ],
  executionAllowed: false,
};

type Observed = Extract<LocalVaultReadResult, { status: "observed" }>;
function observed(
  options: {
    reference?: LocalComposedDescriptor;
    account?: Address;
    accountUnits?: string;
    idle?: readonly [string, string];
    block?: string;
    blockHash?: `0x${string}`;
  } = {},
): Observed {
  const reference = options.reference ?? descriptor;
  const idle = options.idle ?? idleRaw;
  const accountUnits = options.accountUnits ?? totalUnits;
  const result: Observed = {
    status: "observed",
    snapshot: {
      chainId: 31337,
      blockNumber: options.block ?? "9007199254740993",
      blockHash: options.blockHash ?? hash("66"),
      parentHash: hash("77"),
      blockTimestamp: instant,
      observedAt: instant,
      finality: "observed",
      canonical: "verified",
      freshness: "current",
    },
    reasons: ["LOCAL_EXPERIMENT_ONLY", "EXECUTION_DISABLED"],
    data: {
      schemaVersion: "alm.local-vault-view.v1",
      scope: reference.scope,
      vault: {
        vaultId: reference.vaultId,
        address: reference.address,
        accountingKind: reference.accountingKind,
        unitDecimals: 18,
        abiVersion: reference.abiVersion,
        configVersion: reference.configVersion,
        strategyManager: "0x4444444444444444444444444444444444444444",
      },
      assets: reference.assets,
      venue: {
        poolKey: {
          currency0: reference.assets[0].address,
          currency1: reference.assets[1].address,
          fee: 3000,
          tickSpacing: 60,
          hooks: "0x0000000000000000000000000000000000000000",
        },
        poolId:
          "0xa13a2e3adb1f6523d29ab75776e5b32563d19e9fe8d771535fb8730a56c43f94",
        tickLower: -60,
        tickUpper: 60,
        salt: hash("00"),
        positionOwner: "0x5555555555555555555555555555555555555555",
        adapter: "0x5555555555555555555555555555555555555555",
        beneficiary: reference.address,
        poolManager: "0x6666666666666666666666666666666666666666",
        positionLiquidityRaw: "0",
      },
      inventory: {
        status: "settled",
        totalUnitsRaw: totalUnits,
        idleAccountedAmountsRaw: idle,
        unaccountedSurplusRaw: ["0", "0"],
        entitledAmountsRaw: idle,
        lastSettled: {
          blockNumber: options.block ?? "9007199254740993",
          amountsRaw: idle,
        },
        reasons: [],
      },
      account: options.account
        ? {
            address: options.account,
            unitsRaw: accountUnits,
            walletBalancesRaw: ["7654321", "9876543210000000001"],
            redeemPreview: accountUnits === "0" ? null : { amountsRaw: idle },
            reasons: accountUnits === "0" ? ["ZERO_ACCOUNT_UNITS"] : [],
          }
        : null,
      lifecycle: {
        phase: "idle",
        entryPaused: false,
        mockEntryGuard: "healthy",
      },
      valuationUsd: null,
      performance: null,
      rewards: null,
      executionAllowed: false,
    },
  };
  return validated(result, reference, options.account);
}

// Validate fixture payloads using the production parser before the mocked
// adapter returns them, so UI tests cannot silently rely on impossible states.
function validated(
  result: Observed,
  reference = descriptor,
  account?: Address,
): Observed {
  const actions = Object.fromEntries(
    ["deposit", "redeemInKind", "zap", "rebalance", "claimRewards"].map(
      (name) => [
        name,
        { allowed: false, reasons: result.reasons, validUntil: null },
      ],
    ),
  );
  const parsed = parseLocalVaultSnapshotResponse(
    {
      schemaVersion: "alm.read.v1",
      provenance: "chain",
      snapshot: result.snapshot,
      configVersion: reference.configVersion,
      reasons: result.reasons,
      actions,
      data: result.data,
    },
    reference,
    account,
  );
  if (parsed.status !== "observed")
    throw new Error("Expected an observed synthetic fixture.");
  return parsed;
}

const unavailable: LocalVaultReadResult = {
  status: "unavailable",
  snapshot: null,
  data: null,
  reasons: [
    "LOCAL_SNAPSHOT_UNAVAILABLE",
    "LOCAL_EXPERIMENT_ONLY",
    "EXECUTION_DISABLED",
  ],
};
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}
function region(name: string) {
  return within(screen.getByRole("region", { name }));
}
function row(label: string) {
  return within(screen.getByText(label, { selector: "dt" }).parentElement!);
}
async function queryAccount(
  user: ReturnType<typeof userEvent.setup>,
  address: string,
) {
  const input = screen.getByRole("textbox", { name: "Account address" });
  await user.clear(input);
  await user.type(input, address);
  await user.click(screen.getByRole("button", { name: "Read account" }));
}

beforeEach(() => {
  reads.listVaults.mockReset().mockResolvedValue([descriptor]);
  reads.readSnapshot
    .mockReset()
    .mockImplementation(async (reference, options) =>
      observed({ reference, account: options?.account as Address | undefined }),
    );
  vi.spyOn(Date, "now").mockReturnValue(now);
});
afterEach(() => {
  vi.useRealTimers();
});

describe("local vault snapshot boundaries", () => {
  it("renders exact 6- and 18-decimal quantities without converting raw values to Number", async () => {
    render(<LocalVaultPage />);
    await screen.findByText("Recent local observation");
    const idle = region("Current attributable idle inventory");
    expect(idle.getByText("9007199254740993123.456789")).toHaveTextContent(
      "9007199254740993123.456789 SYN6",
    );
    expect(idle.getByText("1.234567890123456789")).toHaveTextContent(
      "1.234567890123456789 SYN18",
    );
    expect(idle.getByText(`${idleRaw[0]} raw · 6 decimals`)).toBeVisible();
    expect(idle.getByText(`${idleRaw[1]} raw · 18 decimals`)).toBeVisible();
    expect(
      region("Total vault units").getByText(
        "9007199254740993.000000000000000001",
      ),
    ).toBeVisible();
    expect(row("As-of block").getByText("9007199254740993")).toBeVisible();
    expect(row("Block hash").getByText(hash("66"))).toBeVisible();
    expect(screen.getByText(/No account selected/)).toBeVisible();
    expect(screen.getByText(/Internal and nontransferable/)).toBeVisible();
  });

  it("replaces block, inventory and account together when an address snapshot arrives", async () => {
    const user = userEvent.setup();
    render(<LocalVaultPage />);
    await screen.findByText("Recent local observation");
    const next = deferred<LocalVaultReadResult>();
    reads.readSnapshot.mockReturnValueOnce(next.promise);
    await queryAccount(user, accountA);
    expect(
      screen.queryByRole("region", {
        name: "Current attributable idle inventory",
      }),
    ).not.toBeInTheDocument();
    expect(screen.queryByText(hash("66"))).not.toBeInTheDocument();
    const replacement = ["7777777123456", "8888888000000000001"] as const;
    await act(async () => {
      next.resolve(
        observed({
          account: accountA,
          idle: replacement,
          block: "9007199254740994",
          blockHash: hash("aa"),
        }),
      );
    });
    expect(
      region("Current attributable idle inventory").getByText(
        `${replacement[0]} raw · 6 decimals`,
      ),
    ).toBeVisible();
    expect(
      region("Current attributable idle inventory").getByText(
        `${replacement[1]} raw · 18 decimals`,
      ),
    ).toBeVisible();
    expect(row("As-of block").getByText("9007199254740994")).toBeVisible();
    expect(row("Block hash").getByText(hash("aa"))).toBeVisible();
    expect(region("Queried account units").getByText(accountA)).toBeVisible();
    expect(
      screen.queryByText(`${idleRaw[0]} raw · 6 decimals`),
    ).not.toBeInTheDocument();
    expect(screen.queryByText(hash("66"))).not.toBeInTheDocument();
  });

  it.each([
    "0x123",
    "0x0000000000000000000000000000000000000000",
    "0xgggggggggggggggggggggggggggggggggggggggg",
  ])("rejects invalid public address %s before a read", async (address) => {
    const user = userEvent.setup();
    render(<LocalVaultPage />);
    await screen.findByText("Recent local observation");
    await queryAccount(user, address);
    const input = screen.getByRole("textbox", { name: "Account address" });
    expect(input).toHaveAttribute("aria-invalid", "true");
    expect(input).toHaveAccessibleDescription(
      "Enter a nonzero 0x address with 40 hexadecimal characters.",
    );
    expect(reads.readSnapshot).toHaveBeenCalledTimes(1);
    expect(
      screen.queryByRole("region", { name: "Queried account units" }),
    ).not.toBeInTheDocument();
  });

  it("distinguishes an observed zero-unit account from an unavailable account snapshot", async () => {
    const user = userEvent.setup();
    render(<LocalVaultPage />);
    await screen.findByText("Recent local observation");
    reads.readSnapshot.mockResolvedValueOnce(
      observed({ account: accountA, accountUnits: "0" }),
    );
    await queryAccount(user, accountA.toUpperCase().replace("0X", "0x"));
    expect(reads.readSnapshot).toHaveBeenLastCalledWith(
      descriptor,
      expect.objectContaining({ account: accountA }),
    );
    const account = region("Queried account units");
    expect(account.getByText("0 raw · 18 decimals")).toBeVisible();
    expect(account.getByText(accountA)).toBeVisible();
    expect(account.getByText("Unavailable")).toBeVisible();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    reads.readSnapshot.mockResolvedValueOnce(unavailable);
    await user.click(screen.getByRole("button", { name: "Refresh snapshot" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Snapshot unavailable",
    );
    expect(
      screen.queryByRole("region", { name: "Queried account units" }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("region", { name: "Total vault units" }),
    ).not.toBeInTheDocument();
    await user.click(screen.getByText("Read availability details"));
    expect(screen.getByText("LOCAL_SNAPSHOT_UNAVAILABLE")).toBeVisible();
  });

  it("never presents an active position's historical checkpoint as current token payout", async () => {
    const user = userEvent.setup();
    const initial = observed({ account: accountA });
    const active: LocalVaultView = {
      ...initial.data,
      inventory: {
        ...initial.data.inventory,
        status: "position-active",
        entitledAmountsRaw: null,
        lastSettled: {
          blockNumber: "99",
          amountsRaw: ["3456789", "4567890000000000001"],
        },
        reasons: ["POSITION_ACTIVE"],
      },
      venue: {
        ...initial.data.venue,
        positionLiquidityRaw: "98765432101234567890",
      },
      lifecycle: { ...initial.data.lifecycle, phase: "active" },
      account: {
        ...initial.data.account!,
        redeemPreview: null,
        reasons: ["POSITION_ACTIVE"],
      },
    };
    render(<LocalVaultPage />);
    await screen.findByText("Recent local observation");
    reads.readSnapshot.mockResolvedValueOnce(
      validated(
        {
          ...initial,
          reasons: [...initial.reasons, "POSITION_ACTIVE"],
          data: active,
        },
        descriptor,
        accountA,
      ),
    );
    await queryAccount(user, accountA);
    const entitlement = region("Settled token inventory");
    expect(
      entitlement.getByText(/historical checkpoint is not a payout estimate/),
    ).toBeVisible();
    expect(entitlement.queryByText(/raw ·/)).not.toBeInTheDocument();
    expect(
      region("Queried account units").getByText("Unavailable"),
    ).toBeVisible();
    expect(screen.getByText("3456789 raw · 6 decimals")).not.toBeVisible();
    await user.click(
      screen.getByText("Position, roles & historical checkpoint"),
    );
    expect(
      row("Last settled checkpoint").getByText(/historical while active/),
    ).toBeVisible();
    expect(
      row("Last settled checkpoint").getByText("3456789 raw · 6 decimals"),
    ).toBeVisible();
    expect(
      row("Position liquidity").getByText("98765432101234567890"),
    ).toBeVisible();
    expect(
      screen.getByText(
        /Reference checkpoint amounts never substitute for active or unavailable current inventory/,
      ),
    ).toBeVisible();
  });

  it.each([
    { phase: "idle", reason: "IDLE_CUSTODY_DEFICIT" },
    { phase: "active", reason: "IDLE_CUSTODY_DEFICIT" },
    { phase: "idle", reason: "EMPTY_BACKING" },
  ] as const)(
    "preserves verified units but hides token claims for $phase / $reason",
    async ({ phase, reason }) => {
      const user = userEvent.setup();
      const initial = observed({ account: accountA });
      const empty = reason === "EMPTY_BACKING";
      const tracked = empty ? (["0", "0"] as const) : idleRaw;
      const checkpoint =
        phase === "active"
          ? (["3456789", "4567890000000000001"] as const)
          : tracked;
      const impaired: LocalVaultView = {
        ...initial.data,
        inventory: {
          ...initial.data.inventory,
          status: "unavailable",
          idleAccountedAmountsRaw: tracked,
          entitledAmountsRaw: null,
          unaccountedSurplusRaw: empty ? ["7", "9"] : null,
          lastSettled: { blockNumber: "99", amountsRaw: checkpoint },
          reasons: [reason],
        },
        venue: {
          ...initial.data.venue,
          positionLiquidityRaw:
            phase === "active" ? "98765432101234567890" : "0",
        },
        lifecycle: { ...initial.data.lifecycle, phase },
        account: {
          ...initial.data.account!,
          redeemPreview: null,
          reasons: [reason],
        },
      };
      render(<LocalVaultPage />);
      await screen.findByText("Recent local observation");
      reads.readSnapshot.mockResolvedValueOnce(
        validated(
          {
            ...initial,
            reasons: [...initial.reasons, reason],
            data: impaired,
          },
          descriptor,
          accountA,
        ),
      );
      await queryAccount(user, accountA);

      expect(screen.getByText("Recent local observation")).toBeVisible();
      expect(
        region("Total vault units").getByText(
          `${totalUnits} raw · 18 decimals`,
        ),
      ).toBeVisible();
      const holder = region("Queried account units");
      expect(holder.getByText(accountA)).toBeVisible();
      expect(holder.getByText(`${totalUnits} raw · 18 decimals`)).toBeVisible();
      expect(holder.getByText("Unavailable")).toBeVisible();
      expect(
        holder.queryByText(`${tracked[0]} raw · 6 decimals`),
      ).not.toBeInTheDocument();

      const idle = region("Current attributable idle inventory");
      const entitlement = region("Settled token inventory");
      expect(idle.getByText("Unavailable")).toBeVisible();
      expect(entitlement.getByText("Unavailable")).toBeVisible();
      expect(idle.queryByText(/raw ·/)).not.toBeInTheDocument();
      expect(entitlement.queryByText(/raw ·/)).not.toBeInTheDocument();
      await user.click(idle.getByText("Read availability details"));
      expect(idle.getByText(reason)).toBeVisible();

      expect(
        row("Last settled checkpoint").getByText(
          `${checkpoint[0]} raw · 6 decimals`,
        ),
      ).not.toBeVisible();
      await user.click(
        screen.getByText("Position, roles & historical checkpoint"),
      );
      expect(
        row("Last settled checkpoint").getByText(
          `${checkpoint[0]} raw · 6 decimals`,
        ),
      ).toBeVisible();
      expect(
        screen.getByText(
          /Reference checkpoint amounts never substitute for active or unavailable current inventory/,
        ),
      ).toBeVisible();
      expect(
        row("Last settled checkpoint").getByText(
          /reference checkpoint · current inventory unavailable/,
        ),
      ).toBeVisible();
      expect(idle.queryByText(/raw ·/)).not.toBeInTheDocument();
      expect(entitlement.queryByText(/raw ·/)).not.toBeInTheDocument();
      if (empty) {
        expect(
          row("Quarantined surplus").getByText("7 raw · 6 decimals"),
        ).toBeVisible();
        expect(
          row("Quarantined surplus").getByText(
            "Excluded from account claims and strategy budgets.",
          ),
        ).toBeVisible();
      } else {
        expect(
          row("Quarantined surplus").getByText("Unavailable"),
        ).toBeVisible();
      }
    },
  );

  it("hides current quantities at the 30-second stale boundary without silently re-reading", async () => {
    vi.useFakeTimers();
    let clock = now;
    vi.spyOn(Date, "now").mockImplementation(() => clock);
    render(<LocalVaultPage />);
    await act(async () => {});
    expect(
      screen.getByRole("region", { name: "Total vault units" }),
    ).toBeVisible();
    clock += 29_000;
    await act(async () => {
      vi.advanceTimersByTime(29_000);
    });
    expect(screen.getByText("Recent local observation")).toBeVisible();
    clock += 1000;
    await act(async () => {
      vi.advanceTimersByTime(1000);
    });
    expect(screen.getByText("Stale local observation")).toBeVisible();
    expect(
      screen.queryByRole("region", { name: "Total vault units" }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("region", {
        name: "Current attributable idle inventory",
      }),
    ).not.toBeInTheDocument();
    expect(row("As-of block").getByText("9007199254740993")).toBeVisible();
    expect(reads.readSnapshot).toHaveBeenCalledTimes(1);
    clock = now + 5000;
    await act(async () => {
      vi.advanceTimersByTime(1000);
    });
    expect(screen.getByText("Stale local observation")).toBeVisible();
    expect(
      screen.queryByRole("region", { name: "Total vault units" }),
    ).not.toBeInTheDocument();
    expect(reads.readSnapshot).toHaveBeenCalledTimes(1);
  });

  it("clears a previous snapshot immediately on refresh and retains no quantities after a failed read", async () => {
    const user = userEvent.setup();
    render(<LocalVaultPage />);
    await screen.findByText("Recent local observation");
    const next = deferred<LocalVaultReadResult>();
    reads.readSnapshot.mockReturnValueOnce(next.promise);
    await user.click(screen.getByRole("button", { name: "Refresh snapshot" }));
    expect(
      screen.queryByRole("region", { name: "Total vault units" }),
    ).not.toBeInTheDocument();
    expect(screen.queryByText(hash("66"))).not.toBeInTheDocument();
    await act(async () => {
      next.reject(new Error("Local custody read failed."));
    });
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Local custody read failed.",
    );
    expect(
      screen.queryByRole("region", { name: "Total vault units" }),
    ).not.toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Refresh snapshot" }),
    ).toBeEnabled();
  });

  it.each(["unavailable", "empty"])(
    "can reload an initially %s local run list without showing example state",
    async (state) => {
      const user = userEvent.setup();
      if (state === "empty") reads.listVaults.mockResolvedValueOnce([]);
      else
        reads.listVaults.mockRejectedValueOnce(
          new Error("Local service unavailable."),
        );
      render(<LocalVaultPage />);
      expect(
        await screen.findByRole("heading", { name: "Local state unavailable" }),
      ).toBeVisible();
      expect(
        screen.getByText(
          /No account balances, inventory, or completed transactions are substituted/,
        ),
      ).toBeVisible();
      expect(reads.readSnapshot).not.toHaveBeenCalled();
      await user.click(
        screen.getByRole("button", { name: "Reload local runs" }),
      );
      expect(await screen.findByText("Recent local observation")).toBeVisible();
      expect(reads.listVaults).toHaveBeenCalledTimes(2);
      expect(reads.readSnapshot).toHaveBeenCalledTimes(1);
    },
  );

  it("discards a late account response after the lookup changes", async () => {
    const user = userEvent.setup();
    render(<LocalVaultPage />);
    await screen.findByText("Recent local observation");
    const oldAccount = deferred<LocalVaultReadResult>();
    reads.readSnapshot.mockReturnValueOnce(oldAccount.promise);
    await queryAccount(user, accountA);
    const oldSignal = reads.readSnapshot.mock.calls.at(-1)![1]!.signal;
    await user.click(
      screen.getByRole("button", { name: "Clear account lookup" }),
    );
    await screen.findByText("Recent local observation");
    await queryAccount(user, accountB);
    expect(region("Queried account units").getByText(accountB)).toBeVisible();
    await act(async () => {
      oldAccount.resolve(
        observed({
          account: accountA,
          block: "555",
          blockHash: hash("ac"),
          idle: ["555000001", "6660000000000000001"],
        }),
      );
    });
    expect(oldSignal?.aborted).toBe(true);
    expect(region("Queried account units").getByText(accountB)).toBeVisible();
    expect(screen.queryByText(accountA)).not.toBeInTheDocument();
    expect(screen.queryByText(hash("ac"))).not.toBeInTheDocument();
    expect(
      screen.queryByText("555000001 raw · 6 decimals"),
    ).not.toBeInTheDocument();
  });

  it("discards a late snapshot from the previous run after reloading deployment identity", async () => {
    const user = userEvent.setup();
    render(<LocalVaultPage />);
    await screen.findByText("Recent local observation");
    const oldRun = deferred<LocalVaultReadResult>();
    reads.readSnapshot.mockReturnValueOnce(oldRun.promise);
    await user.click(screen.getByRole("button", { name: "Refresh snapshot" }));
    const oldSignal = reads.readSnapshot.mock.calls.at(-1)![1]!.signal;
    const newDescriptor: LocalComposedDescriptor = {
      ...descriptor,
      scope: {
        ...descriptor.scope,
        runId: "synthetic-run-two",
        runCommitment: hash("bb"),
      },
      configVersion: hash("bc"),
    };
    reads.listVaults.mockResolvedValueOnce([newDescriptor]);
    reads.readSnapshot.mockResolvedValueOnce(
      observed({
        reference: newDescriptor,
        idle: ["444000001", "5550000000000000001"],
        block: "12",
        blockHash: hash("bd"),
      }),
    );
    await user.click(screen.getByRole("button", { name: "Reload local runs" }));
    await screen.findByText("Recent local observation");
    expect(row("Run").getByText("synthetic-run-two")).toBeVisible();
    await act(async () => {
      oldRun.resolve(observed());
    });
    expect(oldSignal?.aborted).toBe(true);
    expect(row("Run").getByText("synthetic-run-two")).toBeVisible();
    expect(row("Block hash").getByText(hash("bd"))).toBeVisible();
    expect(screen.queryByText(hash("66"))).not.toBeInTheDocument();
    expect(
      screen.queryByText(`${idleRaw[0]} raw · 6 decimals`),
    ).not.toBeInTheDocument();
  });

  it.each(["typing", "connected address"])(
    "hides prior quantities immediately after selecting a new account by %s, before submit",
    async (method) => {
      const user = userEvent.setup();
      render(<LocalVaultPage connectedAddress={accountB} />);
      await screen.findByText("Recent local observation");
      await queryAccount(user, accountA);
      expect(region("Queried account units").getByText(accountA)).toBeVisible();
      expect(
        region("Current attributable idle inventory").getByText(
          `${idleRaw[0]} raw · 6 decimals`,
        ),
      ).toBeVisible();

      if (method === "typing") {
        const input = screen.getByRole("textbox", { name: "Account address" });
        await user.clear(input);
        await user.type(input, accountB);
      } else {
        await user.click(
          screen.getByRole("button", { name: "Use connected address" }),
        );
      }

      expect(
        screen.getByRole("textbox", { name: "Account address" }),
      ).toHaveValue(accountB);
      expect(
        screen.getByText(
          /Account input changed.*Previous quantities are hidden/,
        ),
      ).toBeVisible();
      expect(
        screen.queryByRole("region", { name: "Queried account units" }),
      ).not.toBeInTheDocument();
      expect(
        screen.queryByRole("region", { name: "Total vault units" }),
      ).not.toBeInTheDocument();
      expect(
        screen.queryByRole("region", {
          name: "Current attributable idle inventory",
        }),
      ).not.toBeInTheDocument();
      expect(screen.queryByText(hash("66"))).not.toBeInTheDocument();
      expect(reads.readSnapshot).toHaveBeenCalledTimes(2);

      await user.click(screen.getByRole("button", { name: "Read account" }));
      expect(region("Queried account units").getByText(accountB)).toBeVisible();
      expect(reads.readSnapshot).toHaveBeenCalledTimes(3);
    },
  );

  it.each(["typing", "connected address"])(
    "keeps a late response hidden while a new account chosen by %s remains unsubmitted",
    async (method) => {
      const user = userEvent.setup();
      render(<LocalVaultPage connectedAddress={accountB} />);
      await screen.findByText("Recent local observation");
      await queryAccount(user, accountA);
      const pending = deferred<LocalVaultReadResult>();
      reads.readSnapshot.mockReturnValueOnce(pending.promise);
      await user.click(
        screen.getByRole("button", { name: "Refresh snapshot" }),
      );

      if (method === "typing") {
        const input = screen.getByRole("textbox", { name: "Account address" });
        await user.clear(input);
        await user.type(input, accountB);
      } else {
        await user.click(
          screen.getByRole("button", { name: "Use connected address" }),
        );
      }

      await act(async () => {
        pending.resolve(
          observed({
            account: accountA,
            idle: ["555000001", "6660000000000000001"],
            block: "555",
            blockHash: hash("ac"),
          }),
        );
      });
      expect(
        screen.getByText(
          /Account input changed.*Previous quantities are hidden/,
        ),
      ).toBeVisible();
      expect(
        screen.queryByText("Recent local observation"),
      ).not.toBeInTheDocument();
      expect(
        screen.queryByRole("region", { name: "Queried account units" }),
      ).not.toBeInTheDocument();
      expect(
        screen.queryByRole("region", {
          name: "Current attributable idle inventory",
        }),
      ).not.toBeInTheDocument();
      expect(screen.queryByText(hash("ac"))).not.toBeInTheDocument();
      expect(
        screen.queryByText("555000001 raw · 6 decimals"),
      ).not.toBeInTheDocument();
      expect(reads.readSnapshot).toHaveBeenCalledTimes(3);

      await user.click(screen.getByRole("button", { name: "Read account" }));
      expect(region("Queried account units").getByText(accountB)).toBeVisible();
      expect(reads.readSnapshot).toHaveBeenCalledTimes(4);
    },
  );

  it("uses a connected address only as lookup input and never requests wallet signing or writes", async () => {
    const user = userEvent.setup();
    const request = vi.fn();
    vi.stubGlobal("ethereum", { request });
    render(<LocalVaultPage connectedAddress={accountA} />);
    await screen.findByText("Recent local observation");
    expect(reads.readSnapshot).toHaveBeenLastCalledWith(
      descriptor,
      expect.objectContaining({ account: undefined }),
    );
    await user.click(
      screen.getByRole("button", { name: "Use connected address" }),
    );
    expect(
      screen.getByRole("textbox", { name: "Account address" }),
    ).toHaveValue(accountA);
    expect(reads.readSnapshot).toHaveBeenCalledTimes(1);
    await user.click(screen.getByRole("button", { name: "Read account" }));
    expect(region("Queried account units").getByText(accountA)).toBeVisible();
    expect(screen.getByText(/ownership not authenticated/)).toBeVisible();
    expect(
      screen.queryByRole("button", {
        name: /deposit|withdraw|redeem|swap|claim|approve|connect wallet|sign/i,
      }),
    ).not.toBeInTheDocument();
    expect(request).not.toHaveBeenCalled();
  });
});
