import type { Address } from "./types";

/** Research-only types. None is a Vault, portfolio position, or executable quote. */
export type PoolCandidateRaw = string;
export type PoolCandidateHash = `0x${string}`;
export type PoolCandidateAction =
  | "deposit"
  | "redeemInKind"
  | "zap"
  | "rebalance"
  | "claimRewards";
export type PoolCandidateActions = Readonly<
  Record<
    PoolCandidateAction,
    {
      readonly allowed: false;
      readonly reasons: readonly string[];
      readonly validUntil: null;
    }
  >
>;

export interface PoolCandidateKey {
  readonly currency0: Address;
  readonly currency1: Address;
  /** The dynamic marker 8388608 is a PoolKey flag, not a fee percentage. */
  readonly fee: "8388608";
  readonly tickSpacing: number;
  readonly hooks: Address;
}

export interface PoolCandidateCurrency {
  readonly address: Address;
  readonly symbol: string;
  readonly decimals: PoolCandidateRaw;
  readonly kind: "stock-token" | "quote-token";
  readonly admission: "unresolved";
  readonly reasons: readonly string[];
}

export interface PoolCandidateIdentity {
  readonly candidateId: string;
  readonly configVersion: string;
  readonly classification: "existing-pool-candidate";
  readonly chainId: PoolCandidateRaw;
  readonly poolManager: Address;
  readonly stateView: Address;
  readonly poolId: PoolCandidateHash;
  readonly poolKey: PoolCandidateKey;
  readonly currencies: readonly [PoolCandidateCurrency, PoolCandidateCurrency];
  readonly admission: {
    readonly status: "unresolved";
    readonly reasons: readonly string[];
  };
  /** Historical qualification metadata; never the time of a fresh pool read. */
  readonly source: {
    readonly url: string;
    readonly observedAt: string;
    readonly evidencePath: string;
  };
  readonly executionAllowed: false;
  readonly actions: PoolCandidateActions;
}

export interface PoolCandidateDescriptor extends PoolCandidateIdentity {
  readonly schemaVersion: "alm.pool-candidate-descriptor.v1";
  readonly sourceKind: "qualified-reference";
}

export interface PoolCandidateSnapshot {
  readonly chainId: number;
  readonly blockNumber: PoolCandidateRaw;
  readonly blockHash: PoolCandidateHash;
  readonly parentHash: PoolCandidateHash;
  readonly blockTimestamp: string;
  readonly observedAt: string;
  readonly sourceUpdatedAt: string;
  readonly finality: "observed";
  readonly canonical: "verified";
  readonly freshness: "current" | "stale";
  readonly source: string;
  readonly verification: "single-provider-block-reread";
}

export type PoolHookFeeObservation =
  | {
      readonly status: "observed";
      readonly valueRaw: PoolCandidateRaw;
      readonly percent: string;
      readonly reasonCodes: readonly [];
    }
  | {
      readonly status: "unavailable";
      readonly valueRaw: null;
      readonly percent: null;
      readonly reasonCodes: readonly string[];
    };

export interface PoolCandidateObservedState {
  readonly initialized: boolean;
  readonly sqrtPriceX96: PoolCandidateRaw;
  readonly tick: number;
  /** Raw uint128 active liquidity, not reserves, TVL, ownership, or executable depth. */
  readonly activeLiquidityRaw: PoolCandidateRaw;
  readonly readBinding: {
    readonly blockHash: PoolCandidateHash;
    readonly blockTagMethod: "eip1898-requireCanonical";
  };
  readonly runtimeCodeSha256: {
    readonly poolManager: PoolCandidateHash;
    readonly stateView: PoolCandidateHash;
    readonly hooks: PoolCandidateHash;
  };
  readonly managerBindings: {
    readonly stateView: Address;
    readonly hooks: Address;
  };
  readonly fees: {
    readonly unit: "millionths";
    readonly storedLpFeeRaw: PoolCandidateRaw;
    readonly protocolFeePackedRaw: PoolCandidateRaw;
    readonly protocolFeeEncoding: "packed-directional-12-bit";
    readonly dynamic: true;
    readonly currentHookFee: {
      readonly zeroForOne: PoolHookFeeObservation;
      readonly oneForZero: PoolHookFeeObservation;
    };
    readonly feeSource: {
      readonly kind: "hook-currentFee";
      readonly address: Address;
      readonly signature: "currentFee(bytes32,bool)";
      readonly unit: "millionths";
    };
    readonly quoteType: "mutable-block-observation";
    readonly executionFeeRaw: null;
    readonly reasonCodes: readonly string[];
  };
}

export type PoolCandidateObservation = PoolCandidateIdentity & {
  readonly schemaVersion: "alm.pool-candidate.v1";
  readonly reasonCodes: readonly string[];
} & (
    | {
        readonly status: "observed";
        readonly provenance: "chain";
        readonly snapshot: PoolCandidateSnapshot;
        readonly observation: PoolCandidateObservedState;
      }
    | {
        readonly status: "unavailable";
        readonly provenance: "unavailable";
        readonly snapshot: null;
        readonly observation: null;
      }
  );
