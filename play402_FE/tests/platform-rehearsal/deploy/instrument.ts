/**
 * One Stock Token instrument for the strategy manager (K4): its oracle, its venue and its adapter.
 *
 * The three are deployed together, in three consecutive nonces, because the venue names its adapter and the adapter
 * names its venue: the adapter's address is predicted from the deployer's nonce, exactly as the platform plan
 * predicts every address. Nothing here enables anything. The adapter is approved on the strategy manager by a
 * Timelock proposal (`approve-strategy-adapter`), after the token, its feed and its pool were verified item by item
 * (V0.4 page 23), and the proposal this builds is that one.
 *
 * Pure: the same inputs give the same plan.
 */
import { getContractAddress, keccak256, stringToHex, type Hex } from 'viem';
import type { Address } from './params';
import { buildProposal, type Proposal } from './proposals';

export type InstrumentParams = Readonly<{
  schemaVersion: 1;
  label: string;
  chainId: number;
  /** The instrument's name; its keccak256 is the underlying id every adapter on the same stock shares. */
  underlying: string;
  token: Address;
  feed: Address;
  unitUsdFeed: Address | 'none';
  sequencerFeed: Address | 'none';
  sequencerGraceSeconds: number;
  fee: number;
  maxFeedAgeSeconds: number;
  poolWindowSeconds: number;
  maxSlippageBps: number;
}>;

export type InstrumentDeployment = Readonly<{ key: 'stockOracle' | 'stockVenue' | 'stockAdapter'; artifact: string; nonce: number; address: Address; args: readonly unknown[] }>;

export type InstrumentPlan = Readonly<{
  chainId: number;
  label: string;
  underlyingId: Hex;
  deployer: Address;
  startNonce: number;
  deployments: readonly InstrumentDeployment[];
  approval: Proposal;
}>;

export class InstrumentError extends Error {}

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const ZERO = '0x0000000000000000000000000000000000000000' as Address;
const TIERS = [100, 500, 3000, 10000];
const KEYS = ['schemaVersion', 'label', 'chainId', 'underlying', 'token', 'feed', 'unitUsdFeed', 'sequencerFeed', 'sequencerGraceSeconds', 'fee', 'maxFeedAgeSeconds', 'poolWindowSeconds', 'maxSlippageBps'];

const lower = (value: string) => value.toLowerCase() as Address;

/** Checks an instrument file; every key is required and nothing else is accepted. */
export function checkInstrument(input: unknown): InstrumentParams {
  const f = input as Record<string, unknown>;
  const errors: string[] = [];
  if (!f || typeof f !== 'object' || Array.isArray(f)) throw new InstrumentError('the instrument file is not a JSON object');
  for (const key of Object.keys(f)) if (!KEYS.includes(key)) errors.push(`unknown key ${key}`);
  for (const key of KEYS) if (!(key in f) || f[key] === null) errors.push(`${key} is required`);
  if (f.schemaVersion !== 1) errors.push('schemaVersion must be 1');
  if (typeof f.underlying !== 'string' || !/^[A-Z0-9.\-]{1,16}$/.test(f.underlying)) errors.push('underlying must be the instrument’s ticker, 1 to 16 of A-Z 0-9 . -');
  for (const key of ['token', 'feed']) if (typeof f[key] !== 'string' || !ADDRESS.test(f[key] as string) || lower(f[key] as string) === ZERO) errors.push(`${key} must be a non-zero address`);
  for (const key of ['unitUsdFeed', 'sequencerFeed']) if (f[key] !== 'none' && (typeof f[key] !== 'string' || !ADDRESS.test(f[key] as string))) errors.push(`${key} must be an address or "none"`);
  if (!TIERS.includes(f.fee as number)) errors.push(`fee must be one of ${TIERS.join(', ')}`);
  for (const key of ['maxFeedAgeSeconds', 'poolWindowSeconds']) if (!Number.isSafeInteger(f[key]) || (f[key] as number) <= 0 || (f[key] as number) > 0xffffffff) errors.push(`${key} must be a positive 32-bit integer`);
  if (!Number.isSafeInteger(f.sequencerGraceSeconds) || (f.sequencerGraceSeconds as number) < 0) errors.push('sequencerGraceSeconds must be a non-negative integer');
  if (f.sequencerFeed !== 'none' && f.sequencerGraceSeconds === 0) errors.push('sequencerGraceSeconds must be positive when a sequencer feed is named');
  if (!Number.isSafeInteger(f.maxSlippageBps) || (f.maxSlippageBps as number) < 1 || (f.maxSlippageBps as number) > 10000) errors.push('maxSlippageBps must be 1 to 10000');
  if (!Number.isSafeInteger(f.chainId) || (f.chainId as number) <= 0) errors.push('chainId must be a positive integer');
  if (errors.length > 0) throw new InstrumentError(`the instrument file does not pass its check:\n- ${errors.join('\n- ')}`);
  return f as unknown as InstrumentParams;
}

/** The id every adapter on the same stock shares, so their exposures add (P3-STRATEGY-CONTRACT section 4.1). */
export function underlyingId(ticker: string): Hex {
  return keccak256(stringToHex(`stock:${ticker}`));
}

/**
 * The three deployments, from the platform manifest's addresses (`strategy`, `unit`, `positionManager`, `v3Factory`,
 * `swapRouter`) and the deployer's next nonce.
 */
export function buildInstrumentPlan(input: Readonly<{ params: unknown; platform: Readonly<Record<string, string>>; deployer: string; startNonce: number }>): InstrumentPlan {
  const p = checkInstrument(input.params);
  const at = (key: string): Address => {
    const value = input.platform[key];
    if (typeof value !== 'string' || !ADDRESS.test(value)) throw new InstrumentError(`the platform manifest has no "${key}"`);
    return lower(value);
  };
  if (!ADDRESS.test(input.deployer)) throw new InstrumentError('the deployer is not an address');
  if (!Number.isSafeInteger(input.startNonce) || input.startNonce < 0) throw new InstrumentError('the start nonce is not a non-negative integer');
  const deployer = lower(input.deployer);
  const predict = (offset: number) => lower(getContractAddress({ from: deployer, nonce: BigInt(input.startNonce + offset) }));
  const [oracle, venue, adapter] = [predict(0), predict(1), predict(2)];
  const id = underlyingId(p.underlying);
  const none = (value: Address | 'none') => (value === 'none' ? ZERO : lower(value));
  const deployments: InstrumentDeployment[] = [
    {
      key: 'stockOracle', artifact: 'ChainlinkStockTokenOracle', nonce: input.startNonce, address: oracle,
      args: [{
        token: lower(p.token), feed: lower(p.feed), unitUsd: none(p.unitUsdFeed), sequencer: none(p.sequencerFeed), sequencerGrace: BigInt(p.sequencerGraceSeconds),
        factory: at('v3Factory'), unit: at('unit'), fee: p.fee, maxFeedAge: BigInt(p.maxFeedAgeSeconds), poolWindow: p.poolWindowSeconds,
      }],
    },
    {
      key: 'stockVenue', artifact: 'UniswapV3StockTokenVenue', nonce: input.startNonce + 1, address: venue,
      args: [{
        adapter, positionManager: at('positionManager'), router: at('swapRouter'), asset: at('unit'), stock: lower(p.token), fee: p.fee, oracle,
        maxSlippageBps: p.maxSlippageBps,
      }],
    },
    { key: 'stockAdapter', artifact: 'StockTokenLPAdapter', nonce: input.startNonce + 2, address: adapter, args: [at('strategy'), at('unit'), id, venue, oracle] },
  ];
  const approval = buildProposal('approve-strategy-adapter', Object.fromEntries(Object.entries(input.platform).map(([k, v]) => [k, lower(v)])) as Record<string, Address>, { adapter, underlying: id });
  return Object.freeze({ chainId: p.chainId, label: p.label, underlyingId: id, deployer, startNonce: input.startNonce, deployments: Object.freeze(deployments.map(d => Object.freeze(d))), approval });
}
