/** Chain addresses are intentionally absent from concept fixtures. */
export type Address = `0x${string}`;
export type DataProvenance = "demo" | "live";
/** No transferable receipt token is assumed or issued by this integration. */
export type PositionAccountingKind = "pending" | "internal-nontransferable";
export type MarketState =
  | "unknown"
  | "regular"
  | "extended"
  | "closed"
  | "event"
  | "halted"
  | "corporate-action";

export interface Asset {
  readonly symbol: string;
  readonly name: string;
  readonly kind: "stock-token" | "stablecoin" | "native";
  /** Raw token precision, never a stock-equivalent share count. */
  readonly decimals: number;
  readonly accountingUnit: "raw-token";
  /** Display conversion only; never apply again to a token-denominated feed. */
  readonly stockEquivalentMultiplierWad: bigint | null;
  readonly address: Address | null;
  readonly issuer: string | null;
}

export interface Vault {
  readonly id: string;
  readonly name: string;
  readonly symbol: string;
  readonly description: string;
  readonly category: string;
  readonly color: string;
  readonly accountingKind: PositionAccountingKind;
  /** Display attribution only; this does not prove contract roles or permissions. */
  readonly manager: {
    readonly name: string;
    readonly status: "proposed" | "verified";
  };
  readonly assets: readonly [Asset, Asset];
  readonly risk: {
    readonly level: "high" | "very-high";
    readonly label: string;
    readonly summary: string;
    readonly factors: readonly string[];
  };
  readonly fees: {
    readonly managementBps: number | null;
    readonly performanceBps: number | null;
    readonly depositBps: number | null;
    readonly withdrawalBps: number | null;
    readonly note: string;
  };
  readonly market: {
    readonly state: MarketState;
    readonly label: string;
    readonly detail: string;
    readonly asOf: string | null;
    /** A closed reference exchange does not alone prohibit on-chain activity. */
    readonly referenceMarket: "unverified" | "open" | "closed" | "halted";
    readonly priceStatus: "unavailable" | "fresh" | "stale" | "paused";
    readonly depositStatus: "unavailable" | "open" | "paused";
    readonly withdrawalStatus: "unavailable" | "open" | "paused";
  };
  readonly strategy: {
    readonly label: string;
    readonly description: string;
    readonly venues: readonly string[];
    readonly depositMode: "undecided" | "proportional" | "single-asset";
    readonly withdrawalMode: "proportional" | "queued" | "undecided";
  };
  readonly metrics: {
    readonly tvlUsd: number | null;
    /** Historical example percentage points; never projected yield or APY. */
    readonly change30dPct: number | null;
    readonly fees30dUsd: number | null;
    readonly stockExposurePct: number | null;
    readonly baseAssetExposurePct: number | null;
    readonly history: readonly number[];
  };
  readonly provenance: DataProvenance;
  readonly status: "preview" | "active" | "paused";
  readonly asOf: string | null;
}

/** A beneficiary-attributed position. Participant role does not imply special terms. */
export interface PortfolioPosition {
  readonly vaultId: string;
  readonly valueUsd: number;
  readonly depositedUsd: number;
  readonly changeUsd: number;
  readonly allocationPct: number;
  readonly accountingKind: PositionAccountingKind;
  /** Accounting units, not ERC-20 shares. Null until the unit model is known. */
  readonly positionUnits: string | null;
}

/**
 * A connected beneficiary's positions, not all capital in the underlying vaults.
 * Vault-wide totals may include external users and Playpot seed/LP capital.
 * Treasury participation does not itself grant a protocol or manager fee claim.
 */
export interface Portfolio {
  readonly provenance: DataProvenance;
  readonly account: Address | null;
  readonly totalValueUsd: number | null;
  readonly depositedUsd: number | null;
  readonly changeUsd: number | null;
  readonly positions: readonly PortfolioPosition[];
  readonly history: readonly number[];
  readonly asOf: string | null;
}

export interface Activity {
  readonly id: string;
  readonly vaultId: string;
  readonly kind: "deposit" | "withdrawal" | "rebalance";
  readonly label: string;
  readonly timestamp: string;
  readonly amountUsd: number | null;
  readonly status: "example" | "pending" | "confirmed" | "failed";
  readonly transactionHash: `0x${string}` | null;
  readonly provenance: DataProvenance;
}

export interface WalletSession {
  readonly account: Address | null;
  readonly chainId: number | null;
}

export const DISCONNECTED_SESSION: WalletSession = {
  account: null,
  chainId: null,
};
