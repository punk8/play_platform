/**
 * Rollpot configuration: the round contract and the settlement asset on the platform chain. Read from
 * NEXT_PUBLIC_* at build time; null until the chain and the round contract are set, in which case the Rollpot
 * page keeps showing the launch (early-ticket) site.
 */
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;

function address(name: string): string | null {
  const value = process.env[name];
  return value && ADDRESS.test(value) ? value.toLowerCase() : null;
}

function integer(name: string, fallback: number): number {
  const raw = process.env[name];
  // Unset or blank is the default; `Number('')` is 0 and used to pass as a value (an unset decimals meant 0).
  if (raw === undefined || raw.trim() === '') return fallback;
  const value = Number(raw);
  return Number.isSafeInteger(value) && value >= 0 ? value : fallback;
}

export type RollpotConfig = Readonly<{
  chainId: number;
  rpcUrl: string;
  explorerUrl: string;
  rounds: string;
  unit: Readonly<{ address: string; symbol: string; decimals: number }>;
  playSymbol: string;
  /** The $PLAY season contract; null until card 16 is deployed, and the pages then say delivery has not opened. */
  playSeason: string | null;
}>;

/** What the browser needs for the buy and claim flows; every value has a safe default. */
export const rollpotPublic = Object.freeze({
  chainId: integer('NEXT_PUBLIC_PLATFORM_CHAIN_ID', 0),
  rpcUrl: process.env.NEXT_PUBLIC_PLATFORM_RPC_URL || '',
  explorerUrl: process.env.NEXT_PUBLIC_PLATFORM_EXPLORER_URL || '',
  rounds: address('NEXT_PUBLIC_ROLLPOT_ROUNDS'),
  unit: address('NEXT_PUBLIC_ROLLPOT_UNIT') ?? address('NEXT_PUBLIC_PLATFORM_UNIT'),
  unitSymbol: process.env.NEXT_PUBLIC_UNIT_SYMBOL || 'U',
  unitDecimals: integer('NEXT_PUBLIC_UNIT_DECIMALS', 6),
  playSymbol: process.env.NEXT_PUBLIC_PLAY_SYMBOL || 'PLAY',
  playSeason: address('NEXT_PUBLIC_ROLLPOT_PLAY_SEASON'),
});

export function rollpotConfig(): RollpotConfig | null {
  const { chainId, rounds, unit } = rollpotPublic;
  if (!chainId || !rounds || !unit) return null;
  return Object.freeze({
    chainId,
    rpcUrl: rollpotPublic.rpcUrl,
    explorerUrl: rollpotPublic.explorerUrl,
    rounds,
    unit: { address: unit, symbol: rollpotPublic.unitSymbol, decimals: rollpotPublic.unitDecimals },
    playSymbol: rollpotPublic.playSymbol,
    playSeason: rollpotPublic.playSeason,
  });
}

/** Explorer links, or the bare value when no explorer is configured. */
export function explorerLink(explorerUrl: string, kind: 'tx' | 'address', value: string): string | null {
  return explorerUrl ? `${explorerUrl.replace(/\/$/, '')}/${kind}/${value}` : null;
}
