import type { Address } from "./types";

/** A separate local mock experiment; never a production Vault or portfolio. */
export type LocalRaw = string;
export type LocalHash = `0x${string}`;
export type LocalAmountPair = readonly [LocalRaw, LocalRaw];

export interface LocalMockAsset {
  readonly address: Address;
  readonly artifactId: string;
  readonly abiVersion: string;
  readonly runtimeSha256: LocalHash;
  readonly kind: "local-mock";
  /** Operator display metadata; not an attested ERC-20 symbol. */
  readonly symbol: string;
  readonly decimals: number;
}
export interface LocalComposedScope {
  readonly environment: "local";
  readonly runId: string;
  readonly runCommitment: LocalHash;
  readonly chainId: 31337;
  readonly genesisHash: LocalHash;
  readonly manifestVersion: string;
}
export interface LocalComposedDescriptor {
  readonly schemaVersion: "alm.local-vault-descriptor.v1";
  readonly scope: LocalComposedScope;
  readonly vaultId: string;
  readonly address: Address;
  readonly abiVersion: "experimental-pair-vault-v1";
  readonly configVersion: LocalHash;
  readonly accountingKind: "internal-nontransferable";
  readonly assets: readonly [LocalMockAsset, LocalMockAsset];
  readonly executionAllowed: false;
}
export interface LocalComposedSnapshot {
  readonly chainId: 31337;
  readonly blockNumber: LocalRaw;
  readonly blockHash: LocalHash;
  readonly parentHash: LocalHash;
  readonly blockTimestamp: string;
  readonly observedAt: string;
  readonly finality: "observed";
  readonly canonical: "verified";
  readonly freshness: "current" | "stale";
}
export interface LocalPositionIdentity {
  readonly poolKey: {
    readonly currency0: Address;
    readonly currency1: Address;
    readonly fee: number;
    readonly tickSpacing: number;
    readonly hooks: Address;
  };
  readonly poolId: LocalHash;
  readonly tickLower: number;
  readonly tickUpper: number;
  readonly salt: LocalHash;
  readonly positionOwner: Address;
  readonly beneficiary: Address;
}
export interface LocalVaultView {
  readonly schemaVersion: "alm.local-vault-view.v1";
  readonly scope: LocalComposedScope;
  readonly vault: {
    readonly vaultId: string;
    readonly address: Address;
    readonly accountingKind: "internal-nontransferable";
    readonly unitDecimals: number;
    readonly abiVersion: "experimental-pair-vault-v1";
    readonly configVersion: LocalHash;
    /** strategist(), not the Uniswap manager() getter. */
    readonly strategyManager: Address;
  };
  readonly assets: readonly [LocalMockAsset, LocalMockAsset];
  readonly venue: LocalPositionIdentity & {
    readonly adapter: Address;
    readonly poolManager: Address;
    /** Exact position liquidity, not cash, TVL, or a token amount. */
    readonly positionLiquidityRaw: LocalRaw;
  };
  readonly inventory: {
    readonly status: "settled" | "position-active" | "unavailable";
    readonly totalUnitsRaw: LocalRaw;
    readonly idleAccountedAmountsRaw: LocalAmountPair;
    readonly unaccountedSurplusRaw: LocalAmountPair | null;
    readonly entitledAmountsRaw: LocalAmountPair | null;
    /** Historical checkpoint; not current active-position entitlement. */
    readonly lastSettled: {
      readonly blockNumber: LocalRaw;
      readonly amountsRaw: LocalAmountPair;
    } | null;
    readonly reasons: readonly string[];
  };
  /** An explicit public address query establishes no ownership or authority. */
  readonly account: null | {
    readonly address: Address;
    readonly unitsRaw: LocalRaw;
    readonly walletBalancesRaw: LocalAmountPair | null;
    readonly redeemPreview: { readonly amountsRaw: LocalAmountPair } | null;
    readonly reasons: readonly string[];
  };
  readonly lifecycle: {
    readonly phase:
      | "uninitialized"
      | "idle"
      | "active"
      | "closed"
      | "recovery-locked";
    readonly entryPaused: boolean;
    readonly mockEntryGuard: "healthy" | "closed" | "stale" | "unknown";
  };
  readonly valuationUsd: null;
  readonly performance: null;
  readonly rewards: null;
  readonly executionAllowed: false;
}

export type LocalVaultReadResult =
  | {
      readonly status: "observed";
      readonly snapshot: LocalComposedSnapshot;
      readonly data: LocalVaultView;
      readonly reasons: readonly string[];
    }
  | {
      readonly status: "unavailable";
      /** Validated stale block evidence can remain visible without any amounts. */
      readonly snapshot: LocalComposedSnapshot | null;
      readonly data: null;
      readonly reasons: readonly string[];
    };
