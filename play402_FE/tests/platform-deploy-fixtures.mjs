// Shared inputs for the whole-system deployment tests: a complete local parameter file and the genesis table.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const TABLE = JSON.parse(readFileSync(fileURLToPath(new URL('../verification/pot-genesis-table.draft.json', import.meta.url)), 'utf8'));
export const MNEMONIC = 'test test test test test test test test test test test junk';
const POT = 10n ** 18n;
const PLAY_SUPPLY = 4_020_000n * POT;

/** Anvil's well-known accounts by role. The Safe is an EOA here; the preflight is told so. */
export const ROLES = Object.freeze({ deployer: 0, safe: 1, guardian: 2, cashAllocator: 3, publisher: 4, buybackExecutor: 5, volumeReporter: 6, playPrice: 7, strategist: 8, outsider: 9 });

const h = n => `0x${n.toString(16).padStart(64, '0')}`;

/** The venue side of a local world: a V3 factory, a router and a Chainlink ETH/USD feed, or placeholders for a plan that never touches a chain. */
const PLACEHOLDER_VENUES = Object.freeze({ factory: '0x00000000000000000000000000000000000000f1', router: '0x00000000000000000000000000000000000000f2', ethUsdFeed: '0x00000000000000000000000000000000000000f3' });

export function localParams({ accounts, unit, weth, positionManager, t0, minDelaySeconds = 120, stages = ['dailypot', 'k1', 'k2', 'k3', 'k4', 'k5'], community, channel, venues = PLACEHOLDER_VENUES }) {
  const at = name => accounts[ROLES[name]].toLowerCase();
  return {
    schemaVersion: 1,
    label: 'local anvil whole-system rehearsal',
    network: { chainId: 31337 },
    stages,
    governance: { safe: at('safe'), timelock: { deploy: true, address: null, minDelaySeconds, executorsOpen: true }, guardian: at('guardian'), cashAllocator: at('cashAllocator') },
    operators: { publisher: at('publisher'), buybackExecutor: at('buybackExecutor'), volumeReporter: at('volumeReporter'), playPrice: at('playPrice'), strategist: at('strategist') },
    assets: { unit: { address: unit, decimals: 6, symbol: 'U' }, weth, positionManager },
    venues: {
      factory: venues.factory, router: venues.router, potPoolFee: 3000, cashWethFee: 100, ethUsdFeed: venues.ethUsdFeed, unitUsdFeed: 'none',
      sequencerFeed: 'none', sequencerGraceSeconds: 0, maxFeedAgeSeconds: 90000, checkpointSpacingSeconds: 3600,
      buyback: { twapWindowSeconds: 1800, maxSpotDeviationBps: 200, depthBandBps: 200 },
      bonds: { windowSeconds: 30 * 86400, validitySeconds: 3600, minDepth: '10000000000', depthBandBps: 200 },
    },
    calendar: { t0, epochLengthSeconds: 30 * 86400, seasonEpochs: 3 },
    dailypot: {
      t0, marginRounds: 1, community, channel,
      registration: { agreementHash: h(0xa1), revenueScopeHash: h(0xa2), contributionRateBps: 1500, termEnd: t0 + 3 * 365 * 86400, settlementPolicy: 0 },
    },
    play: {
      name: 'Dailypot Play', symbol: 'PLAY',
      lines: [
        { label: 'season-rewards', to: { ref: 'playSeason' }, amount: (PLAY_SUPPLY * 52n / 100n).toString() },
        { label: 'everything-else', to: at('outsider'), amount: (PLAY_SUPPLY - PLAY_SUPPLY * 52n / 100n).toString() },
      ],
      stablecoinUnit: '1000000', playUnit: (10n ** 18n).toString(), priceScale: (10n ** 18n).toString(),
    },
    pot: { genesisTable: TABLE, teamBeneficiary: at('outsider'), ecosystemBeneficiary: at('guardian') === at('outsider') ? at('safe') : at('strategist') },
    rewards: { challengePeriodSeconds: 600 },
    houses: { charterName: 'Playpot House Charter', charterSymbol: 'CHARTER', rightsManifestHash: h(0xb1) },
    seats: { potPerSeat: (1000n * POT).toString(), seatCap: 5000, minLockSeconds: 180 * 86400, exitCooldownSeconds: 30 * 86400 },
    partner: { reviewPeriodSeconds: 600 },
    nav: { challengePeriodSeconds: 600 },
  };
}
