import type { Activity, Asset, Portfolio, Vault } from "./types";

/** Synthetic product examples only. These figures do not describe an investment. */
export const DEMO_DATA_NOTICE =
  "Illustrative demo data. No live vaults, real balances, or historical investment results.";
export const DEMO_AS_OF = "2026-09-30T20:00:00.000Z";

const cash: Asset = {
  symbol: "USDG",
  name: "USDG token",
  kind: "stablecoin",
  decimals: 18,
  accountingUnit: "raw-token",
  stockEquivalentMultiplierWad: null,
  address: null,
  issuer: null,
};
const fees: Vault["fees"] = {
  managementBps: null,
  performanceBps: null,
  depositBps: null,
  withdrawalBps: null,
  note: "Fee schedule is pending verification. Unknown fees do not mean zero fees. Network costs may apply.",
};
const market: Vault["market"] = {
  state: "unknown",
  label: "Market status unavailable",
  detail:
    "Live trading sessions, holidays, halts, and price freshness are not connected. New deposits are unavailable.",
  asOf: null,
  referenceMarket: "unverified",
  priceStatus: "unavailable",
  depositStatus: "unavailable",
  withdrawalStatus: "unavailable",
};
const strategy: Vault["strategy"] = {
  label: "Adaptive liquidity",
  description:
    "A proposed strategy that manages liquidity within this asset pair. Allocations may move between verified venues; the chosen asset stays within this vault’s scope.",
  venues: ["Existing Uniswap v4 pools · pending verification"],
  depositMode: "undecided",
  withdrawalMode: "undecided",
};
const factors = [
  "Stock-token prices can fall, and liquidity positions can underperform holding the same tokens.",
  "Trading changes the mix of stock tokens and USDG; stock exposure is not fixed.",
  "Smart-contract, issuer, stablecoin, oracle, and venue failures can cause losses or delayed exits.",
  "Closed markets, halts, and corporate actions can make prices unavailable or deposits unsafe.",
] as const;

function makeVault(input: {
  id: string;
  name: string;
  symbol: string;
  category: string;
  color: string;
  description: string;
  tvlUsd: number;
  change30dPct: number;
  fees30dUsd: number;
  stockExposurePct: number;
  history: number[];
}): Vault {
  const isStock = input.symbol !== "ETH";
  return {
    id: input.id,
    name: input.name,
    symbol: input.symbol,
    category: input.category,
    color: input.color,
    description: input.description,
    accountingKind: "pending",
    manager: { name: "Playpot", status: "proposed" },
    assets: [
      {
        symbol: input.symbol,
        name: `${input.name} ${isStock ? "stock-token" : "token"} concept`,
        kind: isStock ? "stock-token" : "native",
        decimals: 18,
        accountingUnit: "raw-token",
        stockEquivalentMultiplierWad: null,
        address: null,
        issuer: null,
      },
      cash,
    ],
    risk: {
      level: "high",
      label: "High risk",
      summary:
        "Market exposure with additional liquidity-provision and protocol risks. Principal is not protected.",
      factors: isStock
        ? factors
        : [
            "ETH prices can fall, and liquidity positions can underperform holding the same tokens.",
            "Trading changes the mix of ETH and USDG; ETH exposure is not fixed.",
            "Smart-contract, stablecoin, oracle, and venue failures can cause losses or delayed exits.",
            "Price freshness and executable liquidity must be checked even when the underlying market trades continuously.",
          ],
    },
    fees,
    market,
    strategy,
    metrics: {
      tvlUsd: input.tvlUsd,
      change30dPct: input.change30dPct,
      fees30dUsd: input.fees30dUsd,
      stockExposurePct: isStock ? input.stockExposurePct : null,
      baseAssetExposurePct: input.stockExposurePct,
      history: input.history,
    },
    provenance: "demo",
    status: "preview",
    asOf: DEMO_AS_OF,
  };
}

/** Names express intended asset scope, not verified token availability or affiliation. */
export const DEMO_VAULTS: readonly Vault[] = [
  makeVault({
    id: "nvda-usdg",
    name: "NVIDIA",
    symbol: "NVDA",
    category: "Technology",
    color: "#76b900",
    description:
      "A focused liquidity strategy for the NVDA stock-token and USDG pair.",
    tvlUsd: 2840000,
    change30dPct: 4.82,
    fees30dUsd: 8412,
    stockExposurePct: 58,
    history: [
      100, 100.2, 99.9, 100.7, 100.5, 101.2, 100.9, 101.5, 102.1, 101.7, 102.4,
      102.2, 101.8, 102.6, 102.4, 103.1, 102.9, 103.5, 103.2, 104.1, 103.8,
      104.5, 104.2, 104.82,
    ],
  }),
  makeVault({
    id: "eth-usdg",
    name: "Ethereum",
    symbol: "ETH",
    category: "Crypto",
    color: "#627eea",
    description:
      "An ETH and USDG liquidity concept, with continuous-market risk controls.",
    tvlUsd: 1260000,
    change30dPct: -1.36,
    fees30dUsd: 5246,
    stockExposurePct: 47,
    history: [
      100, 100.4, 101.1, 100.7, 101.3, 100.9, 100.3, 100.8, 100.1, 99.6, 100,
      99.2, 99.7, 99.1, 98.7, 99.4, 99.1, 98.8, 99.2, 98.8, 99, 98.6, 98.9,
      98.64,
    ],
  }),
  makeVault({
    id: "spy-usdg",
    name: "S&P 500",
    symbol: "SPY",
    category: "Broad market",
    color: "#6776e8",
    description: "A broad-market ETF stock-token and USDG liquidity concept.",
    tvlUsd: 4180000,
    change30dPct: 2.14,
    fees30dUsd: 6730,
    stockExposurePct: 52,
    history: [
      100, 100.1, 100, 100.3, 100.2, 100.5, 100.4, 100.6, 100.5, 100.8, 100.9,
      100.7, 101, 101.1, 101.3, 101.1, 101.4, 101.5, 101.4, 101.7, 101.6, 101.9,
      102, 102.14,
    ],
  }),
];

/** Disconnected/unavailable is not a verified zero balance. */
export const EMPTY_PORTFOLIO: Portfolio = {
  provenance: "live",
  account: null,
  totalValueUsd: null,
  depositedUsd: null,
  changeUsd: null,
  positions: [],
  history: [],
  asOf: null,
};

/** Opt-in only; never substitute for the connected account’s unavailable data. */
export const DEMO_PORTFOLIO: Portfolio = {
  provenance: "demo",
  account: null,
  totalValueUsd: 12846.2,
  depositedUsd: 12500,
  changeUsd: 346.2,
  positions: [
    {
      vaultId: "nvda-usdg",
      valueUsd: 6289.2,
      depositedUsd: 6000,
      changeUsd: 289.2,
      allocationPct: 48.96,
      accountingKind: "pending",
      positionUnits: null,
    },
    {
      vaultId: "spy-usdg",
      valueUsd: 4085.6,
      depositedUsd: 4000,
      changeUsd: 85.6,
      allocationPct: 31.8,
      accountingKind: "pending",
      positionUnits: null,
    },
    {
      vaultId: "eth-usdg",
      valueUsd: 2471.4,
      depositedUsd: 2500,
      changeUsd: -28.6,
      allocationPct: 19.24,
      accountingKind: "pending",
      positionUnits: null,
    },
  ],
  history: [
    12500, 12528, 12506, 12560, 12542, 12585, 12612, 12600, 12630, 12614, 12665,
    12640, 12689, 12704, 12687, 12736, 12755, 12728, 12794, 12810, 12783, 12822,
    12809, 12846.2,
  ],
  asOf: DEMO_AS_OF,
};

export const DEMO_ACTIVITY: readonly Activity[] = [
  {
    id: "demo-1",
    vaultId: "nvda-usdg",
    kind: "deposit",
    label: "Example deposit",
    timestamp: "2026-09-28T14:35:00.000Z",
    amountUsd: 6000,
    status: "example",
    transactionHash: null,
    provenance: "demo",
  },
  {
    id: "demo-2",
    vaultId: "spy-usdg",
    kind: "deposit",
    label: "Example deposit",
    timestamp: "2026-09-26T16:12:00.000Z",
    amountUsd: 4000,
    status: "example",
    transactionHash: null,
    provenance: "demo",
  },
  {
    id: "demo-3",
    vaultId: "eth-usdg",
    kind: "deposit",
    label: "Example deposit",
    timestamp: "2026-09-24T15:04:00.000Z",
    amountUsd: 2500,
    status: "example",
    transactionHash: null,
    provenance: "demo",
  },
];
