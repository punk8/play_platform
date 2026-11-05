import { keccak_256 } from "@noble/hashes/sha3.js";
import type {
  Address,
  LocalAmountPair,
  LocalComposedDescriptor,
  LocalComposedScope,
  LocalComposedSnapshot,
  LocalHash,
  LocalMockAsset,
  LocalPositionIdentity,
  LocalVaultReadResult,
  LocalVaultView,
} from "../domain";

const ACTIONS = [
  "deposit",
  "redeemInKind",
  "zap",
  "rebalance",
  "claimRewards",
] as const;
const DISABLED = ["LOCAL_EXPERIMENT_ONLY", "EXECUTION_DISABLED"] as const;
const UINT256_MAX = (1n << 256n) - 1n;
const UINT128_MAX = (1n << 128n) - 1n;
const ZERO_ADDRESS = `0x${"0".repeat(40)}`;
const ZERO_HASH = `0x${"0".repeat(64)}`;
const MAX_RESPONSE_BYTES = 262144;
export const LOCAL_VAULT_MAX_AGE_MS = 30_000;

export class LocalVaultReadError extends Error {
  constructor(
    public readonly code: "network" | "http" | "unavailable" | "schema",
    message: string,
  ) {
    super(message);
    this.name = "LocalVaultReadError";
  }
}
function requireValue(condition: unknown): asserts condition {
  if (!condition)
    throw new LocalVaultReadError(
      "schema",
      "Local vault data did not match the expected read-only schema.",
    );
}
function object(
  value: unknown,
  keys: readonly string[],
): Record<string, unknown> {
  requireValue(
    value !== null && typeof value === "object" && !Array.isArray(value),
  );
  const result = value as Record<string, unknown>;
  requireValue(
    Object.keys(result).length === keys.length &&
      keys.every((key) => Object.hasOwn(result, key)),
  );
  return result;
}
function text(value: unknown, pattern: RegExp): string {
  requireValue(typeof value === "string" && pattern.test(value));
  return value;
}
function raw(value: unknown, max = UINT256_MAX): string {
  const result = text(value, /^(0|[1-9][0-9]{0,77})$/);
  requireValue(BigInt(result) <= max);
  return result;
}
function integer(value: unknown, min: number, max: number): number {
  requireValue(
    typeof value === "number" &&
      Number.isSafeInteger(value) &&
      value >= min &&
      value <= max,
  );
  return value;
}
function address(value: unknown): Address {
  const result = text(value, /^0x[0-9a-fA-F]{40}$/).toLowerCase();
  requireValue(result !== ZERO_ADDRESS);
  return result as Address;
}
function hash(value: unknown, nonzero = true): LocalHash {
  const result = text(value, /^0x[0-9a-fA-F]{64}$/).toLowerCase();
  requireValue(!nonzero || result !== ZERO_HASH);
  return result as LocalHash;
}
function identifier(value: unknown): string {
  return text(value, /^[a-zA-Z0-9_.:-]{1,128}$/);
}
function timestamp(value: unknown): string {
  const result = text(
    value,
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/,
  );
  requireValue(
    Number.isFinite(Date.parse(result)) &&
      new Date(result).toISOString().replace(".000Z", "Z") ===
        result.replace(".000Z", "Z"),
  );
  return result;
}
function reasons(
  value: unknown,
  required: readonly string[] = [],
): readonly string[] {
  requireValue(Array.isArray(value) && value.length <= 64);
  const result = value.map((item) => text(item, /^[A-Z][A-Z0-9_]{0,127}$/));
  requireValue(
    new Set(result).size === result.length &&
      required.every((code) => result.includes(code)),
  );
  return result;
}
function freeze<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    Object.values(value).forEach(freeze);
    Object.freeze(value);
  }
  return value;
}
function same(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}
function aborted(error: unknown, signal?: AbortSignal): boolean {
  return (
    signal?.aborted === true ||
    (error !== null &&
      typeof error === "object" &&
      "name" in error &&
      error.name === "AbortError")
  );
}
function pair(value: unknown): LocalAmountPair {
  requireValue(Array.isArray(value) && value.length === 2);
  return [raw(value[0]), raw(value[1])];
}
function scope(value: unknown): LocalComposedScope {
  const data = object(value, [
    "environment",
    "runId",
    "runCommitment",
    "chainId",
    "genesisHash",
    "manifestVersion",
  ]);
  requireValue(data.environment === "local" && data.chainId === 31337);
  return {
    environment: "local",
    runId: identifier(data.runId),
    runCommitment: hash(data.runCommitment),
    chainId: 31337,
    genesisHash: hash(data.genesisHash),
    manifestVersion: identifier(data.manifestVersion),
  };
}
function asset(value: unknown): LocalMockAsset {
  const data = object(value, [
    "address",
    "artifactId",
    "abiVersion",
    "runtimeSha256",
    "kind",
    "symbol",
    "decimals",
  ]);
  requireValue(data.kind === "local-mock");
  return {
    address: address(data.address),
    artifactId: text(
      data.artifactId,
      /^[A-Za-z0-9_@][A-Za-z0-9_.:@/+\-]{0,255}$/,
    ),
    abiVersion: identifier(data.abiVersion),
    runtimeSha256: hash(data.runtimeSha256),
    kind: "local-mock",
    symbol: text(data.symbol, /^[\x20-\x7e]{1,32}$/),
    decimals: integer(data.decimals, 0, 36),
  };
}
function assets(value: unknown): readonly [LocalMockAsset, LocalMockAsset] {
  requireValue(Array.isArray(value) && value.length === 2);
  const result: readonly [LocalMockAsset, LocalMockAsset] = [
    asset(value[0]),
    asset(value[1]),
  ];
  requireValue(BigInt(result[0].address) < BigInt(result[1].address));
  return result;
}
function descriptor(value: unknown): LocalComposedDescriptor {
  const data = object(value, [
    "schemaVersion",
    "scope",
    "vaultId",
    "address",
    "abiVersion",
    "configVersion",
    "accountingKind",
    "assets",
    "executionAllowed",
  ]);
  requireValue(
    data.schemaVersion === "alm.local-vault-descriptor.v1" &&
      data.abiVersion === "experimental-pair-vault-v1" &&
      data.accountingKind === "internal-nontransferable" &&
      data.executionAllowed === false,
  );
  const result: LocalComposedDescriptor = {
    schemaVersion: "alm.local-vault-descriptor.v1",
    scope: scope(data.scope),
    vaultId: identifier(data.vaultId),
    address: address(data.address),
    abiVersion: "experimental-pair-vault-v1",
    configVersion: hash(data.configVersion),
    accountingKind: "internal-nontransferable",
    assets: assets(data.assets),
    executionAllowed: false,
  };
  requireValue(result.assets.every((item) => item.address !== result.address));
  requireValue(result.vaultId !== "." && result.vaultId !== "..");
  return result;
}
function envelope(
  value: unknown,
): Record<string, unknown> & { reasons: readonly string[] } {
  const data = object(value, [
    "schemaVersion",
    "provenance",
    "snapshot",
    "configVersion",
    "reasons",
    "actions",
    "data",
  ]);
  requireValue(data.schemaVersion === "alm.read.v1");
  const codes = reasons(data.reasons, DISABLED),
    actions = object(data.actions, ACTIONS);
  for (const action of ACTIONS) {
    const availability = object(actions[action], [
      "allowed",
      "reasons",
      "validUntil",
    ]);
    requireValue(
      availability.allowed === false && availability.validUntil === null,
    );
    reasons(availability.reasons, codes);
  }
  return { ...data, reasons: codes };
}
export function parseLocalVaultListResponse(
  value: unknown,
): readonly LocalComposedDescriptor[] {
  const outer = envelope(value);
  requireValue(
    outer.provenance === "unavailable" &&
      outer.snapshot === null &&
      outer.configVersion === null,
  );
  const data = object(outer.data, ["vaults"]);
  requireValue(Array.isArray(data.vaults) && data.vaults.length <= 32);
  const result = data.vaults.map(descriptor);
  requireValue(
    new Set(result.map((item) => item.vaultId)).size === result.length,
  );
  requireValue(
    new Set(
      result.map(
        (item) =>
          `${item.scope.chainId}:${item.scope.genesisHash}:${item.address}`,
      ),
    ).size === result.length,
  );
  return freeze(result);
}
function snapshot(value: unknown): LocalComposedSnapshot {
  const data = object(value, [
    "chainId",
    "blockNumber",
    "blockHash",
    "parentHash",
    "blockTimestamp",
    "observedAt",
    "finality",
    "canonical",
    "freshness",
  ]);
  requireValue(
    data.chainId === 31337 &&
      data.finality === "observed" &&
      data.canonical === "verified" &&
      (data.freshness === "current" || data.freshness === "stale"),
  );
  const blockTimestamp = timestamp(data.blockTimestamp),
    observedAt = timestamp(data.observedAt);
  requireValue(Date.parse(blockTimestamp) <= Date.parse(observedAt));
  requireValue(hash(data.blockHash) !== hash(data.parentHash, false));
  if (data.freshness === "current")
    requireValue(
      Date.parse(observedAt) - Date.parse(blockTimestamp) <
        LOCAL_VAULT_MAX_AGE_MS,
    );
  return {
    chainId: 31337,
    blockNumber: raw(data.blockNumber),
    blockHash: hash(data.blockHash),
    parentHash: hash(data.parentHash, false),
    blockTimestamp,
    observedAt,
    finality: "observed",
    canonical: "verified",
    freshness: data.freshness,
  };
}
function poolIdFor(key: LocalPositionIdentity["poolKey"]): LocalHash {
  const encoded = [
    key.currency0.slice(2),
    key.currency1.slice(2),
    BigInt(key.fee).toString(16),
    BigInt(key.tickSpacing).toString(16),
    key.hooks.slice(2),
  ]
    .map((word) => word.padStart(64, "0"))
    .join("");
  const bytes = Uint8Array.from(encoded.match(/../g)!, (part) =>
    Number.parseInt(part, 16),
  );
  return `0x${Array.from(keccak_256(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}
function venue(
  value: unknown,
  expected: LocalComposedDescriptor,
): LocalVaultView["venue"] {
  const data = object(value, [
    "poolKey",
    "poolId",
    "tickLower",
    "tickUpper",
    "salt",
    "positionOwner",
    "beneficiary",
    "adapter",
    "poolManager",
    "positionLiquidityRaw",
  ]);
  const key = object(data.poolKey, [
    "currency0",
    "currency1",
    "fee",
    "tickSpacing",
    "hooks",
  ]);
  requireValue(key.hooks === ZERO_ADDRESS);
  const poolKey = {
    currency0: address(key.currency0),
    currency1: address(key.currency1),
    fee: integer(key.fee, 0, 999999),
    tickSpacing: integer(key.tickSpacing, 1, 32767),
    hooks: ZERO_ADDRESS as Address,
  };
  requireValue(
    poolKey.currency0 === expected.assets[0].address &&
      poolKey.currency1 === expected.assets[1].address,
  );
  const poolId = hash(data.poolId),
    tickLower = integer(data.tickLower, -887272, 887272),
    tickUpper = integer(data.tickUpper, -887272, 887272);
  const adapter = address(data.adapter),
    poolManager = address(data.poolManager),
    positionOwner = address(data.positionOwner),
    beneficiary = address(data.beneficiary),
    salt = hash(data.salt, false);
  requireValue(
    poolIdFor(poolKey) === poolId &&
      tickLower < tickUpper &&
      tickLower % poolKey.tickSpacing === 0 &&
      tickUpper % poolKey.tickSpacing === 0,
  );
  requireValue(
    salt === ZERO_HASH &&
      positionOwner === adapter &&
      beneficiary === expected.address,
  );
  requireValue(
    new Set([
      adapter,
      poolManager,
      expected.address,
      ...expected.assets.map((item) => item.address),
    ]).size === 5,
  );
  return {
    poolKey,
    poolId,
    tickLower,
    tickUpper,
    salt,
    positionOwner,
    beneficiary,
    adapter,
    poolManager,
    positionLiquidityRaw: raw(data.positionLiquidityRaw, UINT128_MAX),
  };
}
function view(
  value: unknown,
  expected: LocalComposedDescriptor,
  source: LocalComposedSnapshot,
  expectedAccount?: Address,
): LocalVaultView {
  const data = object(value, [
    "schemaVersion",
    "scope",
    "vault",
    "assets",
    "venue",
    "inventory",
    "account",
    "lifecycle",
    "valuationUsd",
    "performance",
    "rewards",
    "executionAllowed",
  ]);
  requireValue(
    data.schemaVersion === "alm.local-vault-view.v1" &&
      data.executionAllowed === false &&
      data.valuationUsd === null &&
      data.performance === null &&
      data.rewards === null,
  );
  const localScope = scope(data.scope),
    localAssets = assets(data.assets);
  requireValue(
    same(localScope, expected.scope) && same(localAssets, expected.assets),
  );
  const vault = object(data.vault, [
    "vaultId",
    "address",
    "accountingKind",
    "unitDecimals",
    "abiVersion",
    "configVersion",
    "strategyManager",
  ]);
  requireValue(
    vault.vaultId === expected.vaultId &&
      address(vault.address) === expected.address &&
      vault.accountingKind === expected.accountingKind &&
      vault.abiVersion === expected.abiVersion &&
      hash(vault.configVersion) === expected.configVersion,
  );
  const localVenue = venue(data.venue, expected),
    lifecycle = object(data.lifecycle, [
      "phase",
      "entryPaused",
      "mockEntryGuard",
    ]);
  requireValue(
    typeof lifecycle.phase === "string" &&
      ["uninitialized", "idle", "active", "closed", "recovery-locked"].includes(
        lifecycle.phase,
      ) &&
      typeof lifecycle.entryPaused === "boolean" &&
      typeof lifecycle.mockEntryGuard === "string" &&
      ["healthy", "closed", "stale", "unknown"].includes(
        lifecycle.mockEntryGuard,
      ),
  );
  const localLifecycle = lifecycle as unknown as LocalVaultView["lifecycle"];
  const inventory = object(data.inventory, [
    "status",
    "totalUnitsRaw",
    "idleAccountedAmountsRaw",
    "unaccountedSurplusRaw",
    "entitledAmountsRaw",
    "lastSettled",
    "reasons",
  ]);
  requireValue(
    inventory.status === "settled" ||
      inventory.status === "position-active" ||
      inventory.status === "unavailable",
  );
  const totalUnitsRaw = raw(inventory.totalUnitsRaw),
    idleAccountedAmountsRaw = pair(inventory.idleAccountedAmountsRaw);
  const unaccountedSurplusRaw =
    inventory.unaccountedSurplusRaw === null
      ? null
      : pair(inventory.unaccountedSurplusRaw);
  const entitledAmountsRaw =
    inventory.entitledAmountsRaw === null
      ? null
      : pair(inventory.entitledAmountsRaw);
  let lastSettled: LocalVaultView["inventory"]["lastSettled"] = null;
  if (inventory.lastSettled !== null) {
    const checkpoint = object(inventory.lastSettled, [
      "blockNumber",
      "amountsRaw",
    ]);
    lastSettled = {
      blockNumber: raw(checkpoint.blockNumber),
      amountsRaw: pair(checkpoint.amountsRaw),
    };
    requireValue(BigInt(lastSettled.blockNumber) <= BigInt(source.blockNumber));
  }
  const inventoryReasons = reasons(inventory.reasons),
    liquidity = BigInt(localVenue.positionLiquidityRaw);
  const custodyDeficit = inventoryReasons.includes("IDLE_CUSTODY_DEFICIT");
  const emptyBacking = inventoryReasons.includes("EMPTY_BACKING");
  const idleIsZero = idleAccountedAmountsRaw.every((amount) => amount === "0");
  // The service preserves verified ownership even when custody cannot cover
  // tracked cash or an idle vault has units but no backing. Neither state
  // supplies current entitlement or a usable payout. A deficit also cannot
  // supply custody surplus; an empty-backed vault may still have excluded surplus.
  requireValue((unaccountedSurplusRaw === null) === custodyDeficit);
  if (custodyDeficit) requireValue(!idleIsZero);
  requireValue(
    emptyBacking ===
      (lifecycle.phase === "idle" && BigInt(totalUnitsRaw) > 0n && idleIsZero),
  );
  requireValue(
    inventory.status ===
      (custodyDeficit || emptyBacking
        ? "unavailable"
        : lifecycle.phase === "idle" || lifecycle.phase === "closed"
          ? "settled"
          : lifecycle.phase === "active"
            ? "position-active"
            : "unavailable"),
  );
  if (lifecycle.phase === "idle" || lifecycle.phase === "active")
    requireValue(BigInt(totalUnitsRaw) > 0n);
  if (inventory.status === "settled") {
    requireValue(
      liquidity === 0n &&
        (lifecycle.phase === "idle" || lifecycle.phase === "closed") &&
        entitledAmountsRaw !== null &&
        unaccountedSurplusRaw !== null &&
        same(entitledAmountsRaw, idleAccountedAmountsRaw) &&
        lastSettled !== null &&
        same(lastSettled.amountsRaw, entitledAmountsRaw),
    );
  } else {
    requireValue(entitledAmountsRaw === null);
    if (inventory.status === "position-active")
      requireValue(liquidity > 0n && lifecycle.phase === "active");
    requireValue(inventoryReasons.length > 0);
  }
  if (lifecycle.phase === "active")
    requireValue(liquidity > 0n && entitledAmountsRaw === null);
  if (
    lifecycle.phase === "idle" ||
    lifecycle.phase === "closed" ||
    lifecycle.phase === "uninitialized"
  )
    requireValue(liquidity === 0n);
  if (lifecycle.phase === "closed" || lifecycle.phase === "uninitialized")
    requireValue(
      totalUnitsRaw === "0" &&
        idleAccountedAmountsRaw.every((amount) => amount === "0"),
    );
  if (lifecycle.phase === "uninitialized")
    requireValue(lastSettled === null && inventory.status === "unavailable");
  else requireValue(lastSettled !== null);
  if (lifecycle.phase === "idle" || lifecycle.phase === "closed")
    requireValue(
      lastSettled !== null &&
        same(lastSettled.amountsRaw, idleAccountedAmountsRaw),
    );
  if (lifecycle.phase === "recovery-locked")
    requireValue(
      BigInt(totalUnitsRaw) > 0n &&
        lifecycle.entryPaused &&
        inventory.status === "unavailable",
    );
  let account: LocalVaultView["account"] = null;
  if (expectedAccount === undefined) requireValue(data.account === null);
  else {
    const holder = object(data.account, [
      "address",
      "unitsRaw",
      "walletBalancesRaw",
      "redeemPreview",
      "reasons",
    ]);
    requireValue(address(holder.address) === expectedAccount);
    const unitsRaw = raw(holder.unitsRaw);
    requireValue(BigInt(unitsRaw) <= BigInt(totalUnitsRaw));
    let redeemPreview: { readonly amountsRaw: LocalAmountPair } | null = null;
    if (holder.redeemPreview !== null) {
      const preview = object(holder.redeemPreview, ["amountsRaw"]);
      requireValue(
        inventory.status === "settled" &&
          lifecycle.phase === "idle" &&
          entitledAmountsRaw !== null &&
          BigInt(unitsRaw) > 0n,
      );
      const amountsRaw = pair(preview.amountsRaw),
        units = BigInt(unitsRaw),
        supply = BigInt(totalUnitsRaw);
      requireValue(
        amountsRaw.some((amount) => BigInt(amount) > 0n) &&
          amountsRaw.every(
            (amount, index) =>
              BigInt(amount) ===
              (BigInt(entitledAmountsRaw[index]) * units) / supply,
          ),
      );
      redeemPreview = { amountsRaw };
    }
    account = {
      address: expectedAccount,
      unitsRaw,
      walletBalancesRaw:
        holder.walletBalancesRaw === null
          ? null
          : pair(holder.walletBalancesRaw),
      redeemPreview,
      reasons: reasons(holder.reasons),
    };
  }
  return {
    schemaVersion: "alm.local-vault-view.v1",
    scope: localScope,
    vault: {
      vaultId: expected.vaultId,
      address: expected.address,
      accountingKind: "internal-nontransferable",
      unitDecimals: integer(vault.unitDecimals, 0, 18),
      abiVersion: "experimental-pair-vault-v1",
      configVersion: expected.configVersion,
      strategyManager: address(vault.strategyManager),
    },
    assets: localAssets,
    venue: localVenue,
    inventory: {
      status: inventory.status,
      totalUnitsRaw,
      idleAccountedAmountsRaw,
      unaccountedSurplusRaw,
      entitledAmountsRaw,
      lastSettled,
      reasons: inventoryReasons,
    },
    account,
    lifecycle: localLifecycle,
    valuationUsd: null,
    performance: null,
    rewards: null,
    executionAllowed: false,
  };
}
export function parseLocalVaultSnapshotResponse(
  value: unknown,
  expected: LocalComposedDescriptor,
  expectedAccount?: string,
): LocalVaultReadResult {
  const selected = descriptor(expected),
    account =
      expectedAccount === undefined ? undefined : address(expectedAccount),
    outer = envelope(value);
  if (outer.data === null) {
    if (outer.provenance === "chain") {
      requireValue(
        hash(outer.configVersion) === selected.configVersion &&
          outer.reasons.includes("DATA_STALE"),
      );
      const source = snapshot(outer.snapshot);
      requireValue(source.freshness === "stale");
      return freeze({
        status: "unavailable",
        snapshot: source,
        data: null,
        reasons: outer.reasons,
      });
    }
    requireValue(
      outer.provenance === "unavailable" &&
        outer.snapshot === null &&
        outer.configVersion === null,
    );
    requireValue(
      outer.reasons.some(
        (reason) => !DISABLED.includes(reason as (typeof DISABLED)[number]),
      ),
    );
    return freeze({
      status: "unavailable",
      snapshot: null,
      data: null,
      reasons: outer.reasons,
    });
  }
  requireValue(
    outer.provenance === "chain" &&
      hash(outer.configVersion) === selected.configVersion,
  );
  const source = snapshot(outer.snapshot);
  requireValue(source.freshness === "current");
  const data = view(outer.data, selected, source, account);
  reasons(outer.reasons, data.inventory.reasons);
  return freeze({
    status: "observed",
    snapshot: source,
    data,
    reasons: outer.reasons,
  });
}

/** UI freshness only; never grants action availability or upgrades server staleness. */
export function getLocalVaultFreshness(
  value: LocalVaultReadResult,
  nowMs = Date.now(),
): "current" | "stale" | "unavailable" {
  if (value.status === "unavailable")
    return value.snapshot?.freshness === "stale" ? "stale" : "unavailable";
  const times = [value.snapshot.blockTimestamp, value.snapshot.observedAt].map(
    Date.parse,
  );
  return !Number.isFinite(nowMs) ||
    value.snapshot.freshness === "stale" ||
    times.some(
      (time) =>
        !Number.isFinite(time) ||
        nowMs < time ||
        nowMs - time >= LOCAL_VAULT_MAX_AGE_MS,
    )
    ? "stale"
    : "current";
}
export interface LocalVaultReadAdapter {
  listVaults(signal?: AbortSignal): Promise<readonly LocalComposedDescriptor[]>;
  readSnapshot(
    descriptor: LocalComposedDescriptor,
    options?: { account?: string; signal?: AbortSignal },
  ): Promise<LocalVaultReadResult>;
}
export function createLocalVaultReadAdapter({
  fetchImpl = fetch,
}: { fetchImpl?: typeof fetch } = {}): LocalVaultReadAdapter {
  async function read(
    path: string,
    signal?: AbortSignal,
  ): Promise<{ status: number; body: unknown }> {
    let response: Response;
    try {
      response = await fetchImpl(`/api/alm/v1/local/vaults${path}`, {
        method: "GET",
        headers: { Accept: "application/json" },
        credentials: "same-origin",
        cache: "no-store",
        redirect: "error",
        signal,
      });
    } catch (error) {
      if (aborted(error, signal))
        throw new DOMException("Local vault request cancelled.", "AbortError");
      throw new LocalVaultReadError(
        "network",
        "Local vault data is unavailable. The read service could not be reached.",
      );
    }
    if (response.status !== 200 && response.status !== 503)
      throw new LocalVaultReadError(
        "http",
        "The local vault request could not be completed. Reload the local vault list before retrying.",
      );
    let body: unknown;
    try {
      requireValue(
        response.headers
          .get("content-type")
          ?.toLowerCase()
          .includes("application/json"),
      );
      const declaredLength = response.headers.get("content-length");
      requireValue(
        declaredLength === null ||
          (/^[0-9]+$/.test(declaredLength) &&
            Number(declaredLength) <= MAX_RESPONSE_BYTES),
      );
      requireValue(response.body !== null);
      const reader = response.body.getReader(),
        decoder = new TextDecoder("utf-8", { fatal: true });
      let length = 0;
      const parts: string[] = [];
      try {
        while (true) {
          const chunk = await reader.read();
          if (chunk.done) break;
          length += chunk.value.byteLength;
          requireValue(length <= MAX_RESPONSE_BYTES);
          parts.push(decoder.decode(chunk.value, { stream: true }));
        }
        parts.push(decoder.decode());
        body = JSON.parse(parts.join(""));
      } catch (error) {
        await reader.cancel().catch(() => {});
        throw error;
      } finally {
        reader.releaseLock();
      }
    } catch (error) {
      if (aborted(error, signal))
        throw new DOMException("Local vault request cancelled.", "AbortError");
      throw new LocalVaultReadError(
        "schema",
        "Local vault data did not match the expected read-only schema.",
      );
    }
    return { status: response.status, body };
  }
  return {
    async listVaults(signal) {
      const result = await read("", signal);
      if (result.status === 503) {
        const outer = envelope(result.body);
        requireValue(
          outer.data === null &&
            outer.snapshot === null &&
            outer.provenance === "unavailable" &&
            outer.configVersion === null,
        );
        throw new LocalVaultReadError(
          "unavailable",
          "The local vault catalog is temporarily unavailable.",
        );
      }
      return parseLocalVaultListResponse(result.body);
    },
    async readSnapshot(selected, { account, signal } = {}) {
      const expected = descriptor(selected),
        owner = account === undefined ? undefined : address(account);
      const suffix =
        owner === undefined
          ? "/snapshot"
          : `/accounts/${encodeURIComponent(owner)}/snapshot`;
      // Validated ASCII identifier is path-safe; preserve ':' used by the service regex.
      const result = await read(`/${expected.vaultId}${suffix}`, signal);
      const parsed = parseLocalVaultSnapshotResponse(
        result.body,
        expected,
        owner,
      );
      requireValue(
        result.status === (parsed.status === "observed" ? 200 : 503),
      );
      return parsed;
    },
  };
}
