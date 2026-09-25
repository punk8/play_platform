/**
 * The configuration the browser receives from the server (see `publicConfig()` in config.ts). A plain type with no
 * environment access, so client components can import it without pulling server code into the bundle.
 */
export type PublicChainConfig = Readonly<{
  /** 0 when no platform chain is configured: wallet actions then stay disabled rather than guess a network. */
  chainId: number;
  rpcUrl: string;
  explorerUrl: string;
  potSymbol: string;
  addresses: Readonly<{
    distributor: string | null;
    sale: string | null;
    seats: string | null;
    houses: string | null;
    seatPower: string | null;
    distributions: string | null;
    growth: string | null;
    bonds: string | null;
    issuance: string | null;
    rounds: string | null;
  }>;
}>;
