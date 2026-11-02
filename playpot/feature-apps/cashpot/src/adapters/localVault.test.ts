import { keccak_256 } from "@noble/hashes/sha3.js";
import { describe, expect, it, vi } from "vitest";
import {
  createLocalVaultReadAdapter,
  getLocalVaultFreshness,
  LocalVaultReadError,
  parseLocalVaultListResponse,
  parseLocalVaultSnapshotResponse,
} from "./localVault";

// SYNTHETIC test-only data. Never exported into the app or used as a read fallback.
const addr = (digit: string) => `0x${digit.repeat(40)}`;
const hash = (digit: string) => `0x${digit.repeat(64)}`;
const NOW = "2026-10-04T04:00:10.000Z",
  BLOCK = "2026-10-04T04:00:00.000Z",
  ACCOUNT = addr("b");
const DISABLED = ["LOCAL_EXPERIMENT_ONLY", "EXECUTION_DISABLED"];
function envelope<T>(data: T, extraReasons: string[] = []) {
  const reasons = [...DISABLED, ...extraReasons];
  return {
    schemaVersion: "alm.read.v1",
    provenance: "unavailable",
    snapshot: null,
    configVersion: null,
    reasons,
    actions: Object.fromEntries(
      ["deposit", "redeemInKind", "zap", "rebalance", "claimRewards"].map(
        (action) => [
          action,
          { allowed: false, validUntil: null, reasons: [...reasons] },
        ],
      ),
    ),
    data,
  };
}
function descriptor() {
  return {
    schemaVersion: "alm.local-vault-descriptor.v1",
    scope: {
      environment: "local",
      runId: "synthetic-run-1",
      runCommitment: hash("9"),
      chainId: 31337,
      genesisHash: hash("a"),
      manifestVersion: "synthetic-manifest-v1",
    },
    vaultId: "synthetic-local-pair",
    address: addr("3"),
    abiVersion: "experimental-pair-vault-v1",
    configVersion: hash("e"),
    accountingKind: "internal-nontransferable",
    assets: [
      {
        address: addr("1"),
        artifactId: "test/MockAsset.sol:MockAsset",
        abiVersion: "synthetic-mock-v1",
        runtimeSha256: hash("1"),
        kind: "local-mock",
        symbol: "Local mock stock",
        decimals: 18,
      },
      {
        address: addr("2"),
        artifactId: "test/MockAsset.sol:MockAsset",
        abiVersion: "synthetic-mock-v1",
        runtimeSha256: hash("2"),
        kind: "local-mock",
        symbol: "Local mock quote",
        decimals: 6,
      },
    ],
    executionAllowed: false,
  };
}
function selected() {
  return parseLocalVaultListResponse(envelope({ vaults: [descriptor()] }))[0];
}
function fixture({
  active = false,
  account = false,
  zeroAccount = false,
} = {}) {
  const d = descriptor(),
    poolKey = {
      currency0: addr("1"),
      currency1: addr("2"),
      fee: 3000,
      tickSpacing: 60,
      hooks: addr("0"),
    };
  const words = Object.values(poolKey)
    .map((item) => BigInt(item).toString(16).padStart(64, "0"))
    .join("");
  const poolId = `0x${Array.from(keccak_256(Uint8Array.from(words.match(/../g)!, (part) => Number.parseInt(part, 16))), (value) => value.toString(16).padStart(2, "0")).join("")}`;
  const idle = active
      ? ["90071992547409931", "123"]
      : ["900719925474099312345", "12000000000"],
    inventoryReasons = active
      ? ["POSITION_ACTIVE_HISTORICAL_CHECKPOINT_ONLY"]
      : [];
  return {
    ...envelope(null, inventoryReasons),
    provenance: "chain",
    configVersion: d.configVersion,
    snapshot: {
      chainId: 31337,
      blockNumber: "120",
      blockHash: hash("b"),
      parentHash: hash("c"),
      blockTimestamp: BLOCK,
      observedAt: NOW,
      finality: "observed",
      canonical: "verified",
      freshness: "current",
    },
    data: {
      schemaVersion: "alm.local-vault-view.v1",
      scope: d.scope,
      vault: {
        vaultId: d.vaultId,
        address: d.address,
        accountingKind: d.accountingKind,
        unitDecimals: 18,
        abiVersion: d.abiVersion,
        configVersion: d.configVersion,
        strategyManager: addr("7"),
      },
      assets: d.assets,
      venue: {
        poolKey,
        poolId,
        tickLower: -120,
        tickUpper: 120,
        salt: hash("0"),
        positionOwner: addr("4"),
        beneficiary: addr("3"),
        adapter: addr("4"),
        poolManager: addr("5"),
        positionLiquidityRaw: active ? "12345678901234567890" : "0",
      },
      inventory: {
        status: active ? "position-active" : "settled",
        totalUnitsRaw: "20000000000000000000",
        idleAccountedAmountsRaw: idle,
        unaccountedSurplusRaw: ["17", "0"],
        entitledAmountsRaw: active ? null : [...idle],
        lastSettled: {
          blockNumber: "110",
          amountsRaw: ["900719925474099312345", "12000000000"],
        },
        reasons: inventoryReasons,
      },
      account: account
        ? {
            address: ACCOUNT,
            unitsRaw: zeroAccount ? "0" : "10000000000000000000",
            walletBalancesRaw: [
              "90071992547409931234567890",
              "9007199254740993",
            ],
            redeemPreview:
              active || zeroAccount
                ? null
                : { amountsRaw: ["450359962737049656172", "6000000000"] },
            reasons: zeroAccount
              ? ["NO_ACCOUNT_UNITS"]
              : active
                ? ["LOCAL_PREVIEW_UNAVAILABLE"]
                : [],
          }
        : null,
      lifecycle: {
        phase: active ? "active" : "idle",
        entryPaused: false,
        mockEntryGuard: "healthy",
      },
      valuationUsd: null,
      performance: null,
      rewards: null,
      executionAllowed: false,
    },
  };
}
function json(
  value: unknown,
  status = 200,
  headers: Record<string, string> = {},
) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

describe("local catalog", () => {
  it("keeps local mock descriptors distinct, exact and frozen; accepts empty catalog", () => {
    expect(parseLocalVaultListResponse(envelope({ vaults: [] }))).toEqual([]);
    expect(selected().scope.chainId).toBe(31337);
    expect(selected().assets[0].symbol).toBe("Local mock stock");
    expect(Object.isFrozen(selected().assets[0])).toBe(true);
  });
  it.each([
    [
      "nonlocal chain",
      (d: ReturnType<typeof descriptor>) => {
        d.scope.chainId = 46630;
      },
    ],
    [
      "old harness",
      (d: ReturnType<typeof descriptor>) => {
        d.abiVersion = "pair-accounting-harness-v1";
      },
    ],
    [
      "nonmock asset",
      (d: ReturnType<typeof descriptor>) => {
        d.assets[0].kind = "stock-token";
      },
    ],
    [
      "token accounting",
      (d: ReturnType<typeof descriptor>) => {
        d.accountingKind = "erc20";
      },
    ],
    [
      "enabled execution",
      (d: ReturnType<typeof descriptor>) => {
        d.executionAllowed = true;
      },
    ],
    [
      "unsorted currencies",
      (d: ReturnType<typeof descriptor>) => {
        d.assets.reverse();
      },
    ],
    [
      "missing run",
      (d: ReturnType<typeof descriptor>) => {
        d.scope.runCommitment = hash("0");
      },
    ],
    [
      "path dot ID",
      (d: ReturnType<typeof descriptor>) => {
        d.vaultId = "..";
      },
    ],
  ])("rejects %s", (_, mutate) => {
    const d = descriptor();
    mutate(d);
    expect(() =>
      parseLocalVaultListResponse(envelope({ vaults: [d] })),
    ).toThrow(LocalVaultReadError);
  });
  it("rejects duplicate IDs and aliases of the same chain identity", () => {
    for (const second of [descriptor(), { ...descriptor(), vaultId: "alias" }])
      expect(() =>
        parseLocalVaultListResponse(
          envelope({ vaults: [descriptor(), second] }),
        ),
      ).toThrow(LocalVaultReadError);
  });
});
describe("snapshot integrity", () => {
  it("preserves exact amounts, account units and independent manager roles", () => {
    const result = parseLocalVaultSnapshotResponse(
      fixture({ account: true }),
      selected(),
      ACCOUNT,
    );
    expect(result.status).toBe("observed");
    expect(result.data?.account?.walletBalancesRaw?.[0]).toBe(
      "90071992547409931234567890",
    );
    expect(result.data?.inventory.idleAccountedAmountsRaw[0]).toBe(
      "900719925474099312345",
    );
    expect(result.data?.vault.strategyManager).toBe(addr("7"));
    expect(result.data?.venue.poolManager).toBe(addr("5"));
    expect(Object.isFrozen(result.data?.inventory)).toBe(true);
  });
  it("preserves zero units and never invents an unqueried account", () => {
    const result = parseLocalVaultSnapshotResponse(
      fixture({ account: true, zeroAccount: true }),
      selected(),
      ACCOUNT,
    );
    expect(result.data?.account?.unitsRaw).toBe("0");
    expect(result.data?.account?.redeemPreview).toBeNull();
    expect(
      parseLocalVaultSnapshotResponse(fixture(), selected()).data?.account,
    ).toBeNull();
  });
  it("separates active idle cash from historical inventory and unavailable payout", () => {
    const result = parseLocalVaultSnapshotResponse(
      fixture({ active: true, account: true }),
      selected(),
      ACCOUNT,
    );
    expect(result.data?.inventory.entitledAmountsRaw).toBeNull();
    expect(result.data?.inventory.idleAccountedAmountsRaw[0]).toBe(
      "90071992547409931",
    );
    expect(result.data?.inventory.lastSettled?.amountsRaw[0]).toBe(
      "900719925474099312345",
    );
    expect(result.data?.account?.redeemPreview).toBeNull();
  });
  it.each([
    [
      "run reset",
      (v: ReturnType<typeof fixture>) => {
        v.data.scope.runId = "new-run";
      },
    ],
    [
      "run commitment",
      (v: ReturnType<typeof fixture>) => {
        v.data.scope.runCommitment = hash("8");
      },
    ],
    [
      "genesis",
      (v: ReturnType<typeof fixture>) => {
        v.data.scope.genesisHash = hash("8");
      },
    ],
    [
      "vault identity",
      (v: ReturnType<typeof fixture>) => {
        v.data.vault.address = addr("8");
      },
    ],
    [
      "outer config",
      (v: ReturnType<typeof fixture>) => {
        v.configVersion = hash("8");
      },
    ],
    [
      "payload config",
      (v: ReturnType<typeof fixture>) => {
        v.data.vault.configVersion = hash("8");
      },
    ],
    [
      "asset precision",
      (v: ReturnType<typeof fixture>) => {
        v.data.assets[0].decimals = 6;
      },
    ],
    [
      "asset fingerprint",
      (v: ReturnType<typeof fixture>) => {
        v.data.assets[0].runtimeSha256 = hash("8");
      },
    ],
    [
      "pool ID",
      (v: ReturnType<typeof fixture>) => {
        v.data.venue.poolId = hash("8");
      },
    ],
    [
      "pool fee",
      (v: ReturnType<typeof fixture>) => {
        v.data.venue.poolKey.fee = 500;
      },
    ],
    [
      "dynamic fee",
      (v: ReturnType<typeof fixture>) => {
        v.data.venue.poolKey.fee = 8388608;
      },
    ],
    [
      "hooks",
      (v: ReturnType<typeof fixture>) => {
        v.data.venue.poolKey.hooks = addr("8");
      },
    ],
    [
      "position owner",
      (v: ReturnType<typeof fixture>) => {
        v.data.venue.positionOwner = addr("8");
      },
    ],
    [
      "beneficiary",
      (v: ReturnType<typeof fixture>) => {
        v.data.venue.beneficiary = addr("8");
      },
    ],
    [
      "salt",
      (v: ReturnType<typeof fixture>) => {
        v.data.venue.salt = hash("8");
      },
    ],
    [
      "unaligned ticks",
      (v: ReturnType<typeof fixture>) => {
        v.data.venue.tickUpper = 121;
      },
    ],
    [
      "noncanonical raw",
      (v: ReturnType<typeof fixture>) => {
        v.data.inventory.totalUnitsRaw = "01";
      },
    ],
    [
      "uint overflow",
      (v: ReturnType<typeof fixture>) => {
        v.data.inventory.totalUnitsRaw = (1n << 256n).toString();
      },
    ],
    [
      "fractional raw",
      (v: ReturnType<typeof fixture>) => {
        v.data.inventory.totalUnitsRaw = "1.5";
      },
    ],
    [
      "zero supply while idle",
      (v: ReturnType<typeof fixture>) => {
        v.data.inventory.totalUnitsRaw = "0";
      },
    ],
    [
      "future checkpoint",
      (v: ReturnType<typeof fixture>) => {
        v.data.inventory.lastSettled.blockNumber = "121";
      },
    ],
    [
      "entitlement mismatch",
      (v: ReturnType<typeof fixture>) => {
        v.data.inventory.entitledAmountsRaw![0] = "1";
      },
    ],
    [
      "old checkpoint as current",
      (v: ReturnType<typeof fixture>) => {
        v.data.inventory.lastSettled.amountsRaw[0] = "1";
      },
    ],
    [
      "enabled action",
      (v: ReturnType<typeof fixture>) => {
        v.actions.deposit.allowed = true;
      },
    ],
    [
      "enabled payload",
      (v: ReturnType<typeof fixture>) => {
        v.data.executionAllowed = true;
      },
    ],
    [
      "different snapshot chain",
      (v: ReturnType<typeof fixture>) => {
        v.snapshot.chainId = 46630;
      },
    ],
    [
      "unknown canonicality",
      (v: ReturnType<typeof fixture>) => {
        v.snapshot.canonical = "unknown";
      },
    ],
    [
      "impossible source time",
      (v: ReturnType<typeof fixture>) => {
        v.snapshot.blockTimestamp = "2026-10-04T04:00:11.000Z";
      },
    ],
    [
      "current old block",
      (v: ReturnType<typeof fixture>) => {
        v.snapshot.observedAt = "2026-10-04T04:00:30.000Z";
      },
    ],
  ])("rejects %s", (_, mutate) => {
    const value = fixture();
    mutate(value);
    expect(() => parseLocalVaultSnapshotResponse(value, selected())).toThrow(
      LocalVaultReadError,
    );
  });
  it("rejects schema drift, fake values and coercible lifecycle types", () => {
    for (const data of [
      { ...fixture().data, activity: [] },
      { ...fixture().data, valuationUsd: "100" },
      {
        ...fixture().data,
        lifecycle: { ...fixture().data.lifecycle, mockEntryGuard: ["healthy"] },
      },
    ])
      expect(() =>
        parseLocalVaultSnapshotResponse({ ...fixture(), data }, selected()),
      ).toThrow(LocalVaultReadError);
  });
  it("rejects account substitution, supply overflow and rounded-up redeem payout", () => {
    expect(() =>
      parseLocalVaultSnapshotResponse(fixture(), selected(), ACCOUNT),
    ).toThrow(LocalVaultReadError);
    expect(() =>
      parseLocalVaultSnapshotResponse(fixture({ account: true }), selected()),
    ).toThrow(LocalVaultReadError);
    expect(() =>
      parseLocalVaultSnapshotResponse(
        fixture({ account: true }),
        selected(),
        addr("c"),
      ),
    ).toThrow(LocalVaultReadError);
    const units = fixture({ account: true });
    units.data.account!.unitsRaw = "20000000000000000001";
    expect(() =>
      parseLocalVaultSnapshotResponse(units, selected(), ACCOUNT),
    ).toThrow(LocalVaultReadError);
    const payout = fixture({ account: true });
    payout.data.account!.redeemPreview!.amountsRaw[0] = "450359962737049656173";
    expect(() =>
      parseLocalVaultSnapshotResponse(payout, selected(), ACCOUNT),
    ).toThrow(LocalVaultReadError);
  });
  it("rejects active entitlement or payout derived from historical checkpoint", () => {
    const value = fixture({ active: true, account: true });
    value.data.inventory.entitledAmountsRaw =
      value.data.inventory.lastSettled.amountsRaw;
    expect(() =>
      parseLocalVaultSnapshotResponse(value, selected(), ACCOUNT),
    ).toThrow(LocalVaultReadError);
    value.data.inventory.entitledAmountsRaw = null;
    value.data.account!.redeemPreview = { amountsRaw: ["1", "1"] };
    expect(() =>
      parseLocalVaultSnapshotResponse(value, selected(), ACCOUNT),
    ).toThrow(LocalVaultReadError);
  });
});
describe("unavailability and source time", () => {
  function stale() {
    const value = fixture();
    return {
      ...envelope(null, ["DATA_STALE"]),
      provenance: "chain",
      configVersion: value.configVersion,
      snapshot: {
        ...value.snapshot,
        freshness: "stale",
        observedAt: "2026-10-04T04:00:30.000Z",
      },
    };
  }
  it("retains validated stale block evidence without quantities", () => {
    const result = parseLocalVaultSnapshotResponse(stale(), selected());
    expect(result.status).toBe("unavailable");
    expect(result.data).toBeNull();
    expect(result.snapshot?.blockHash).toBe(hash("b"));
    expect(getLocalVaultFreshness(result)).toBe("stale");
  });
  it("clears all current data on identity failure", () => {
    const result = parseLocalVaultSnapshotResponse(
      envelope(null, ["LOCAL_RUN_CHANGED"]),
      selected(),
    );
    expect(result).toEqual({
      status: "unavailable",
      snapshot: null,
      data: null,
      reasons: [...DISABLED, "LOCAL_RUN_CHANGED"],
    });
    expect(getLocalVaultFreshness(result)).toBe("unavailable");
  });
  it("rejects stale response with amounts, stale changed config or null chain data marked current", () => {
    for (const value of [
      { ...stale(), data: fixture().data },
      { ...stale(), configVersion: hash("8") },
      { ...stale(), snapshot: fixture().snapshot },
    ])
      expect(() => parseLocalVaultSnapshotResponse(value, selected())).toThrow(
        LocalVaultReadError,
      );
  });
  it("expires at exclusive thirty-second source age, never at fetch time", () => {
    const result = parseLocalVaultSnapshotResponse(fixture(), selected());
    expect(getLocalVaultFreshness(result, Date.parse(BLOCK) + 29999)).toBe(
      "current",
    );
    expect(getLocalVaultFreshness(result, Date.parse(BLOCK) + 30000)).toBe(
      "stale",
    );
    expect(getLocalVaultFreshness(result, Date.parse(NOW) - 1)).toBe("stale");
    expect(getLocalVaultFreshness(result, Number.NaN)).toBe("stale");
  });
});
describe("GET-only local transport", () => {
  it("uses same-origin routes, normalized account, explicit signal and no body", async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(json(envelope({ vaults: [descriptor()] })))
      .mockResolvedValueOnce(json(fixture({ account: true })));
    const adapter = createLocalVaultReadAdapter({ fetchImpl }),
      controller = new AbortController(),
      catalog = await adapter.listVaults(controller.signal);
    await adapter.readSnapshot(catalog[0], {
      account: `0x${"B".repeat(40)}`,
      signal: controller.signal,
    });
    expect(fetchImpl.mock.calls.map((call) => call[0])).toEqual([
      "/api/alm/v1/local/vaults",
      `/api/alm/v1/local/vaults/synthetic-local-pair/accounts/${ACCOUNT}/snapshot`,
    ]);
    for (const [, options] of fetchImpl.mock.calls)
      expect(options).toMatchObject({
        method: "GET",
        signal: controller.signal,
        cache: "no-store",
        credentials: "same-origin",
        redirect: "error",
      });
    expect(
      fetchImpl.mock.calls.every((call) => call[1]?.body === undefined),
    ).toBe(true);
  });
  it("preserves colon IDs required by the actual service path matcher", async () => {
    const d = { ...descriptor(), vaultId: "local:pair" },
      value = fixture();
    value.data.vault.vaultId = d.vaultId;
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(json(value));
    await createLocalVaultReadAdapter({ fetchImpl }).readSnapshot(
      parseLocalVaultListResponse(envelope({ vaults: [d] }))[0],
    );
    expect(fetchImpl.mock.calls[0][0]).toBe(
      "/api/alm/v1/local/vaults/local:pair/snapshot",
    );
  });
  it("rejects invalid account before any request", async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    await expect(
      createLocalVaultReadAdapter({ fetchImpl }).readSnapshot(selected(), {
        account: "0x123/preview",
      }),
    ).rejects.toMatchObject({ code: "schema" });
    expect(fetchImpl).not.toHaveBeenCalled();
  });
  it("accepts legitimate503 and rejects response/status contradictions", async () => {
    const adapter = createLocalVaultReadAdapter({
      fetchImpl: vi
        .fn<typeof fetch>()
        .mockResolvedValue(json(envelope(null, ["LOCAL_RUN_CHANGED"]), 503)),
    });
    expect((await adapter.readSnapshot(selected())).status).toBe("unavailable");
    for (const response of [
      json(fixture(), 503),
      json(envelope(null, ["LOCAL_READ_UNAVAILABLE"]), 200),
    ])
      await expect(
        createLocalVaultReadAdapter({
          fetchImpl: vi.fn<typeof fetch>().mockResolvedValue(response),
        }).readSnapshot(selected()),
      ).rejects.toMatchObject({ code: "schema" });
  });
  it("sanitizes network/HTTP errors without archived fallback", async () => {
    const network = createLocalVaultReadAdapter({
      fetchImpl: vi
        .fn<typeof fetch>()
        .mockRejectedValue(new Error("PRIVATE_PROVIDER_DETAIL")),
    });
    await expect(network.listVaults()).rejects.toMatchObject({
      code: "network",
    });
    await expect(network.readSnapshot(selected())).rejects.not.toThrow(
      "PRIVATE_PROVIDER_DETAIL",
    );
    await expect(
      createLocalVaultReadAdapter({
        fetchImpl: vi
          .fn<typeof fetch>()
          .mockResolvedValue(
            new Response("PRIVATE_PROVIDER_DETAIL", { status: 404 }),
          ),
      }).readSnapshot(selected()),
    ).rejects.toMatchObject({ code: "http" });
  });
  it("preserves cancellation", async () => {
    await expect(
      createLocalVaultReadAdapter({
        fetchImpl: vi
          .fn<typeof fetch>()
          .mockRejectedValue(new DOMException("cancelled", "AbortError")),
      }).listVaults(),
    ).rejects.toMatchObject({ name: "AbortError" });
  });
  it.each([
    [
      "invalid JSON",
      () =>
        new Response("not json", {
          headers: { "content-type": "application/json" },
        }),
    ],
    [
      "HTML",
      () =>
        new Response("<html>proxy failure</html>", {
          headers: { "content-type": "text/html" },
        }),
    ],
    ["declared oversize", () => json({}, 200, { "content-length": "262145" })],
    [
      "stream oversize",
      () =>
        new Response(" ".repeat(262145), {
          headers: { "content-type": "application/json" },
        }),
    ],
    [
      "invalid UTF-8",
      () =>
        new Response(new Uint8Array([255]), {
          headers: { "content-type": "application/json" },
        }),
    ],
  ])("rejects %s", async (_, response) => {
    await expect(
      createLocalVaultReadAdapter({
        fetchImpl: vi.fn<typeof fetch>().mockResolvedValue(response()),
      }).listVaults(),
    ).rejects.toMatchObject({ code: "schema" });
  });
});

/** Actual readable-but-impaired wire states, still synthetic test data. */
function impairedFixture({
  active = false,
  empty = false,
  recovery = false,
} = {}) {
  const value = fixture({ active, account: true });
  const codes = [
    ...(recovery ? ["RECOVERY_LOCKED"] : active ? ["POSITION_ACTIVE"] : []),
    empty ? "EMPTY_BACKING" : "IDLE_CUSTODY_DEFICIT",
  ];
  const idle = empty
    ? ["0", "0"]
    : value.data.inventory.idleAccountedAmountsRaw;
  return {
    ...value,
    reasons: [...DISABLED, ...codes],
    actions: envelope(null, codes).actions,
    data: {
      ...value.data,
      lifecycle: {
        ...value.data.lifecycle,
        phase: recovery ? "recovery-locked" : value.data.lifecycle.phase,
        entryPaused: recovery,
      },
      inventory: {
        ...value.data.inventory,
        status: "unavailable",
        idleAccountedAmountsRaw: idle,
        unaccountedSurplusRaw: empty ? ["17", "0"] : null,
        entitledAmountsRaw: null as string[] | null,
        lastSettled: {
          ...value.data.inventory.lastSettled,
          amountsRaw: empty
            ? ["0", "0"]
            : value.data.inventory.lastSettled.amountsRaw,
        },
        reasons: codes,
      },
      account: {
        ...value.data.account!,
        redeemPreview: null as { amountsRaw: string[] } | null,
        reasons: [
          recovery
            ? "RECOVERY_LOCKED"
            : empty
              ? "EMPTY_BACKING"
              : "IDLE_CUSTODY_DEFICIT",
        ],
      },
    },
  };
}

describe("readable impaired inventory", () => {
  it.each([
    ["idle custody deficit", {}],
    ["active custody deficit", { active: true }],
    ["recovery custody deficit", { recovery: true }],
    ["idle empty backing", { empty: true }],
  ])(
    "preserves verified ownership for %s without fabricating payouts",
    (_, options) => {
      const source = impairedFixture(options);
      const result = parseLocalVaultSnapshotResponse(
        source,
        selected(),
        ACCOUNT,
      );
      expect(result.status).toBe("observed");
      expect(result.data?.inventory.status).toBe("unavailable");
      expect(result.data?.inventory.totalUnitsRaw).toBe("20000000000000000000");
      expect(result.data?.account?.unitsRaw).toBe("10000000000000000000");
      expect(result.data?.inventory.entitledAmountsRaw).toBeNull();
      expect(result.data?.account?.redeemPreview).toBeNull();
      expect(result.data?.inventory.unaccountedSurplusRaw).toEqual(
        "empty" in options && options.empty ? ["17", "0"] : null,
      );
      expect(result.data?.inventory.idleAccountedAmountsRaw).toEqual(
        source.data.inventory.idleAccountedAmountsRaw,
      );
      expect(getLocalVaultFreshness(result, Date.parse(NOW))).toBe("current");
    },
  );
  it("does not mistake historical active amounts or a zero idle leg for empty backing", () => {
    const value = fixture({ active: true, account: true });
    value.data.inventory.idleAccountedAmountsRaw = ["0", "123"];
    value.data.inventory.lastSettled.amountsRaw = ["0", "0"];
    const result = parseLocalVaultSnapshotResponse(value, selected(), ACCOUNT);
    expect(result.data?.inventory.status).toBe("position-active");
    expect(result.data?.inventory.entitledAmountsRaw).toBeNull();
  });
  it.each([
    [
      "reported surplus during deficit",
      (v: ReturnType<typeof impairedFixture>) => {
        v.data.inventory.unaccountedSurplusRaw = ["0", "0"];
      },
    ],
    [
      "entitlement during deficit",
      (v: ReturnType<typeof impairedFixture>) => {
        v.data.inventory.entitledAmountsRaw = [
          ...v.data.inventory.idleAccountedAmountsRaw,
        ];
      },
    ],
    [
      "payout during deficit",
      (v: ReturnType<typeof impairedFixture>) => {
        v.data.account.redeemPreview = { amountsRaw: ["1", "1"] };
      },
    ],
    [
      "healthy status during deficit",
      (v: ReturnType<typeof impairedFixture>) => {
        v.data.inventory.status = "settled";
      },
    ],
    [
      "omitted deficit reason",
      (v: ReturnType<typeof impairedFixture>) => {
        v.data.inventory.reasons = ["UNEXPLAINED_UNAVAILABLE"];
      },
    ],
    [
      "unexplained outer reason",
      (v: ReturnType<typeof impairedFixture>) => {
        v.reasons = [...DISABLED];
        v.actions = envelope(null).actions;
      },
    ],
    [
      "historical idle mismatch",
      (v: ReturnType<typeof impairedFixture>) => {
        v.data.inventory.lastSettled.amountsRaw = ["1", "2"];
      },
    ],
    [
      "zero tracked cash claimed deficient",
      (v: ReturnType<typeof impairedFixture>) => {
        v.data.inventory.idleAccountedAmountsRaw = ["0", "0"];
        v.data.inventory.lastSettled.amountsRaw = ["0", "0"];
      },
    ],
  ])("rejects %s", (_, mutate) => {
    const value = impairedFixture();
    mutate(value);
    expect(() =>
      parseLocalVaultSnapshotResponse(value, selected(), ACCOUNT),
    ).toThrow(LocalVaultReadError);
  });
  it.each([
    [
      "payout",
      (v: ReturnType<typeof impairedFixture>) => {
        v.data.account.redeemPreview = { amountsRaw: ["1", "1"] };
      },
    ],
    [
      "zero entitlement presented as current",
      (v: ReturnType<typeof impairedFixture>) => {
        v.data.inventory.entitledAmountsRaw = ["0", "0"];
      },
    ],
    [
      "nonempty backing",
      (v: ReturnType<typeof impairedFixture>) => {
        v.data.inventory.idleAccountedAmountsRaw = ["1", "0"];
        v.data.inventory.lastSettled.amountsRaw = ["1", "0"];
      },
    ],
    [
      "missing reason",
      (v: ReturnType<typeof impairedFixture>) => {
        v.data.inventory.reasons = ["UNEXPLAINED_UNAVAILABLE"];
      },
    ],
    [
      "missing surplus without a deficit",
      (v: ReturnType<typeof impairedFixture>) => {
        v.data.inventory.unaccountedSurplusRaw = null;
      },
    ],
  ])("rejects empty-backing contradiction: %s", (_, mutate) => {
    const value = impairedFixture({ empty: true });
    mutate(value);
    expect(() =>
      parseLocalVaultSnapshotResponse(value, selected(), ACCOUNT),
    ).toThrow(LocalVaultReadError);
  });
  it("rejects EMPTY_BACKING as a claim about an active historical checkpoint", () => {
    const value = impairedFixture({ active: true });
    value.data.inventory.reasons.push("EMPTY_BACKING");
    expect(() =>
      parseLocalVaultSnapshotResponse(value, selected(), ACCOUNT),
    ).toThrow(LocalVaultReadError);
  });
});
