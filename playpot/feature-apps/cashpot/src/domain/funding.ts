import type { Address, PositionAccountingKind, WalletSession } from "./types";

/** Display symbols are not asset identities. Native currency is never a zero-address ERC-20. */
export type FundingAssetIdentity = {
  readonly chainId: number;
  readonly decimals: number;
  readonly configVersion: string;
} & (
  | { readonly kind: "native" }
  | { readonly kind: "erc20"; readonly address: Address }
);

export interface FundingAccountIdentity {
  readonly chainId: number;
  readonly address: Address;
}

export interface FundingAmount {
  readonly asset: FundingAssetIdentity;
  readonly amountRaw: bigint;
}

export interface FundingSnapshot {
  readonly chainId: number;
  readonly blockNumber: bigint;
  readonly blockHash: `0x${string}`;
  readonly observedAt: string;
  readonly sourceUpdatedAt: string | null;
  readonly freshness: "current" | "stale" | "unknown";
}

/** Candidate verification is evidence for admission, not permission to execute. */
export type FundingRouteAdmission =
  | {
      readonly status: "unverified" | "rejected";
      readonly reasons: readonly string[];
      readonly evidenceReference: string | null;
    }
  | {
      readonly status: "verified";
      readonly evidenceReference: string;
      readonly registryVersion: string;
      readonly verifiedAt: string;
      readonly snapshot: FundingSnapshot;
    };

export type FundingActionAvailability =
  | {
      readonly status: "unknown" | "blocked";
      readonly reasons: readonly string[];
      readonly snapshot: FundingSnapshot | null;
      readonly validUntil: string | null;
    }
  | {
      readonly status: "available";
      readonly reasons: readonly [];
      readonly snapshot: FundingSnapshot;
      readonly validUntil: string;
    };

interface FundingRouteBase {
  readonly routeId: string;
  readonly routeVersion: string;
  readonly vaultId: string;
  readonly vaultAddress: Address;
  readonly sourceChainId: number;
  readonly vaultChainId: number;
  /** Current capability types require equal source/vault chains; no bridge is implied. */
  readonly settlement: "same-chain-atomic";
  readonly vaultHeldAssets: readonly [
    FundingAssetIdentity,
    FundingAssetIdentity,
  ];
  readonly admission: FundingRouteAdmission;
  readonly actionAvailability: FundingActionAvailability;
  readonly accountingKind: PositionAccountingKind;
  /** Typed candidates still have no executable adapter in this baseline. */
  readonly executionSupport: "unimplemented";
}

export type FundingRoute = FundingRouteBase &
  (
    | {
        readonly kind: "direct-pair";
        readonly inputAssets: readonly [
          FundingAssetIdentity,
          FundingAssetIdentity,
        ];
        readonly conversion: { readonly kind: "none" };
      }
    | {
        readonly kind: "routed-single-input";
        readonly inputAssets: readonly [FundingAssetIdentity];
        readonly conversion: {
          readonly kind: "swap-and-deposit";
          readonly adapterId: string;
          readonly adapterConfigVersion: string;
          readonly router: Address;
          readonly spender: Address;
        };
      }
  );

export interface FundingRouteCatalog {
  readonly vaultId: string;
  readonly status: "unavailable" | "candidates";
  readonly routes: readonly FundingRoute[];
  readonly reason: string;
}

/** Exact wallet inputs are separate from the destination vault's inventory. */
export type FundingRequest = {
  readonly routeId: string;
  readonly vaultId: string;
  readonly sourceChainId: number;
  readonly session: WalletSession;
} & (
  | {
      readonly kind: "direct-pair";
      readonly inputs: readonly [FundingAmount, FundingAmount];
    }
  | {
      readonly kind: "routed-single-input";
      readonly inputs: readonly [FundingAmount];
    }
);

export interface FundingFee {
  readonly kind: "conversion" | "protocol" | "network";
  readonly asset: FundingAssetIdentity;
  /** Null means unquoted, never free. */
  readonly amountRaw: bigint | null;
  readonly recipient: FundingAccountIdentity | null;
}

/**
 * Proposed quote schema only. It is not a validated wire format or executable
 * transaction and intentionally carries no arbitrary target/calldata fields.
 */
export interface FundingQuoteBoundary {
  readonly kind: FundingRoute["kind"];
  readonly schemaVersion: string;
  readonly quoteId: string;
  readonly routeId: string;
  readonly routeVersion: string;
  readonly registryVersion: string;
  readonly vaultId: string;
  readonly vaultConfigVersion: string;
  readonly sourceChainId: number;
  readonly vaultChainId: number;
  readonly settlement: "same-chain-atomic";
  readonly payer: FundingAccountIdentity;
  readonly beneficiary: FundingAccountIdentity;
  /** Maximum raw amounts the payer authorizes this route to consume. */
  readonly inputs: readonly FundingAmount[];
  readonly estimatedVaultAmounts: readonly [FundingAmount, FundingAmount];
  readonly minimumVaultAmounts: readonly [FundingAmount, FundingAmount];
  readonly minimumPositionUnits: bigint | null;
  readonly accountingKind: PositionAccountingKind;
  readonly conversionFees: readonly FundingFee[];
  readonly otherFees: readonly FundingFee[];
  readonly slippageBps: number;
  readonly refund: {
    readonly recipient: FundingAccountIdentity;
    readonly policy: "return-unused-input";
    readonly estimatedAmounts: readonly FundingAmount[];
  };
  readonly snapshot: FundingSnapshot;
  readonly actionAvailability: FundingActionAvailability;
  readonly createdAt: string;
  readonly expiresAt: string;
  readonly executionSupport: "unimplemented";
}
