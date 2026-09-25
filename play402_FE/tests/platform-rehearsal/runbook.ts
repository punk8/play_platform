/**
 * The deployment runbook: the whole system, in an order that works, with every role grant, every one-way act
 * and every pending input named.
 *
 * Derived, not written: the steps, their dependencies, the contracts each constructor creates, the addresses that
 * must be predicted and the role grants all come from the executable plan in
 * `tests/platform-rehearsal/deploy/plan.ts`, evaluated once against placeholder parameters. The document a person
 * follows and the program that deploys are therefore the same plan; an argument added to a constructor changes
 * both, and a runbook that describes an order nobody executes cannot exist.
 *
 * An earlier, hand-written version of this file listed seven constructor-created contracts as separate
 * deployments (deploying them would have produced orphans), granted RELEASER_ROLE to the distributor instead of
 * the root manager that actually calls the reserve, and missed six roles. Deriving it is the fix.
 */
import { readFileSync } from 'node:fs';
import { buildPlan, CONSTRUCTOR_GRANTS, type Plan, type PlanStage } from './deploy/plan';
import { FIELDS, STAGES } from './deploy/params';

export type Stage = 'prerequisite' | PlanStage;

export type Step = Readonly<{
  /** The name the rest of the plan refers to it by. */
  key: string;
  /** Its source file, so the plan can be checked against the tree. */
  contract: string;
  stage: Stage;
  /** Plan keys that must already exist. Derived from the constructor arguments. */
  needs: readonly string[];
  /** Plan keys this constructor names before they exist: their addresses are predicted from the deployer's nonce. */
  names?: readonly string[];
  /** Contracts this one creates in its own constructor; never deployed separately. */
  creates?: readonly string[];
  why: string;
}>;

export type Grant = Readonly<{ role: string; on: string; to: string; why: string }>;
export type OneWay = Readonly<{ act: string; on: string; why: string; ifWrong: string }>;
export type PendingInput = Readonly<{ name: string; neededBy: readonly string[]; decision: string }>;

const PLACEHOLDER_T0 = 1_900_000_000;
const placeholder = (n: number) => `0x${n.toString(16).padStart(40, '0')}`;
const hash = (n: number) => `0x${n.toString(16).padStart(64, '0')}`;

/** Every stage, with distinct placeholder addresses so each argument can be traced back to the key it names. */
function referencePlan(): Plan {
  // The genesis table is the decided one; the checker needs a real table to derive the lines and the hash.
  const table = JSON.parse(readFileSync(new URL('../../verification/pot-genesis-table.draft.json', import.meta.url), 'utf8'));
  const supply = BigInt(4_020_000) * BigInt(10) ** BigInt(18);
  const params = {
    schemaVersion: 1, label: 'runbook reference plan', network: { chainId: 4663 }, stages: [...STAGES],
    governance: { safe: placeholder(0x5afe), timelock: { deploy: true, address: null, minDelaySeconds: 172800, executorsOpen: true }, guardian: placeholder(0x6a4d), cashAllocator: placeholder(0xca5), },
    operators: { publisher: placeholder(0x9b), buybackExecutor: placeholder(0xbb), volumeReporter: placeholder(0x90), strategist: placeholder(0x57) },
    assets: { unit: { address: placeholder(0x00c1), decimals: 6, symbol: 'U' }, weth: placeholder(0x00c2), positionManager: placeholder(0x00c3) },
    venues: {
      factory: placeholder(0x00f1), router: placeholder(0x00f2), potPoolFee: 3000, cashWethFee: 100, ethUsdFeed: placeholder(0x00f3), unitUsdFeed: placeholder(0x00f4),
      sequencerFeed: 'none', sequencerGraceSeconds: 0, maxFeedAgeSeconds: 90000, checkpointSpacingSeconds: 3600,
      buyback: { twapWindowSeconds: 1800, maxSpotDeviationBps: 200, depthBandBps: 200 },
      bonds: { windowSeconds: 30 * 86400, validitySeconds: 3600, minDepth: '10000000000', depthBandBps: 200 },
    },
    calendar: { t0: PLACEHOLDER_T0, epochLengthSeconds: 2592000, seasonEpochs: 3 },
    dailypot: { t0: PLACEHOLDER_T0, marginRounds: 1, community: placeholder(0xc0), channel: placeholder(0xc4), registration: { agreementHash: hash(1), revenueScopeHash: hash(2), contributionRateBps: 1500, termEnd: PLACEHOLDER_T0 + 1, settlementPolicy: 0 } },
    play: { name: 'Play', symbol: 'PLAY', lines: [{ label: 'season', to: { ref: 'playSeason' }, amount: (supply / BigInt(2)).toString() }, { label: 'rest', to: placeholder(0xe5), amount: (supply / BigInt(2)).toString() }], stablecoinUnit: '1000000', playUnit: '1000000000000000000', priceScale: '1000000000000000000' },
    pot: { genesisTable: table, teamBeneficiary: placeholder(0x7ea), ecosystemBeneficiary: placeholder(0xec0) },
    rewards: { challengePeriodSeconds: 172800 },
    houses: { charterName: 'Charter', charterSymbol: 'CHARTER', rightsManifestHash: hash(3) },
    seats: { potPerSeat: '1000000000000000000000', seatCap: 5000, minLockSeconds: 180 * 86400, exitCooldownSeconds: 30 * 86400 },
    partner: { reviewPeriodSeconds: 172800 },
    nav: { challengePeriodSeconds: 172800 },
  };
  return buildPlan({ params, deployer: placeholder(0xdeb), startNonce: 0 });
}

const PLAN = referencePlan();

function mentions(value: unknown, into: Set<string>): void {
  if (typeof value === 'string') into.add(value.toLowerCase());
  else if (Array.isArray(value)) value.forEach(item => mentions(item, into));
  else if (typeof value === 'object' && value !== null) Object.values(value).forEach(item => mentions(item, into));
}

const keyOf = new Map<string, string>();
for (const [key, address] of Object.entries(PLAN.addresses)) if (!keyOf.has(address)) keyOf.set(address, key);
const nonceOf = new Map(PLAN.deployments.map(d => [d.key, d.nonce]));
const childOf = new Map(PLAN.deployments.flatMap(d => d.children.map(c => [c.key, d.key] as const)));

/** Deployed by somebody else, or already on the chain. Named so the plan is not silently incomplete. */
export const PREREQUISITES: readonly Step[] = Object.freeze([
  { key: 'safe', contract: '(external)', stage: 'prerequisite', needs: [], why: 'the multisig that proposes to the Timelock and confirms roots, snapshots and distributions; D-K8' },
  { key: 'guardian', contract: '(external)', stage: 'prerequisite', needs: [], why: 'one independent key that can stop new risk and never stop an exit; D-K8' },
  { key: 'unit', contract: '(external)', stage: 'prerequisite', needs: [], why: 'the settlement asset U. An existing token on the target chain; D-K10' },
  { key: 'weth', contract: '(external)', stage: 'prerequisite', needs: [], why: 'the other side of the protocol-owned POT/WETH pool; on Robinhood Chain mainnet it is the position manager’s own WETH9' },
  { key: 'positionManager', contract: '(external)', stage: 'prerequisite', needs: [], why: 'the Uniswap V3 position manager the protocol’s liquidity is held in; verified item by item before use (K0-4)' },
]);

export const STEPS: readonly Step[] = Object.freeze(PLAN.deployments.map(d => {
  const named = new Set<string>();
  mentions(d.args, named);
  const needs: string[] = [];
  const names: string[] = [];
  for (const address of named) {
    const key = keyOf.get(address);
    if (!key || key === d.key) continue;
    const owner = childOf.get(key) ?? key;
    if (key === 'dailypotReceiver') { names.push(key); continue; }
    if (!nonceOf.has(owner)) { if (['safe', 'guardian', 'unit', 'weth', 'positionManager'].includes(key)) needs.push(key); continue; }
    if (nonceOf.get(owner)! > d.nonce) names.push(key);
    else needs.push(key);
  }
  // Outside addresses are not plan keys; they are recognised by their placeholders.
  if (named.has(placeholder(0x00c1))) needs.push('unit');
  if (named.has(placeholder(0x00c2))) needs.push('weth');
  if (named.has(placeholder(0x00c3))) needs.push('positionManager');
  return Object.freeze({
    key: d.key, contract: d.source, stage: d.stage,
    needs: Object.freeze([...new Set(needs)]),
    ...(names.length ? { names: Object.freeze([...new Set(names)]) } : {}),
    ...(d.children.length ? { creates: Object.freeze(d.children.map(child => child.source)) } : {}),
    why: d.why,
  });
}));

/**
 * Deployed only after a venue has been verified item by item, which is a human act outside this system.
 * Listed so the plan is honest about why it stops where it does.
 */
export const DEFERRED: readonly Readonly<{ contract: string; why: string }>[] = Object.freeze([
  { contract: 'src/platform/StockTokenLPAdapter.sol', why: 'names a specific asset, venue and oracle. V0.4 requires each to be verified item by item before it is enabled; it is approved on the StrategyManager by a Timelock proposal once they are' },
  { contract: 'src/platform/oracles/ChainlinkStockTokenOracle.sol', why: 'one per Stock Token, with that token’s Chainlink feed and pool; deployed with its adapter once the instrument is verified' },
  { contract: 'src/platform/venues/UniswapV3StockTokenVenue.sol', why: 'one per Stock Token and adapter: the venue names its adapter and the adapter its venue, so the pair is deployed together with the adapter’s address predicted from the next nonce' },
]);

const ROLE_HOLDER: Readonly<Record<string, string>> = Object.freeze({ timelock: 'the Timelock', guardian: 'the Guardian', safe: 'the Safe' });

/** Operator keys of the reference plan, by their placeholder address. */
const OPERATORS: Readonly<Record<string, string>> = Object.freeze(Object.fromEntries(Object.entries({
  publisher: 0x9b, buybackExecutor: 0xbb, volumeReporter: 0x90, strategist: 0x57, cashAllocator: 0xca5,
}).map(([name, n]) => [placeholder(n), `the ${name} key`])));

function holderName(address: string): string {
  const lowered = address.toLowerCase();
  if (OPERATORS[lowered]) return OPERATORS[lowered];
  const key = keyOf.get(lowered);
  if (!key) return address;
  return ROLE_HOLDER[key] ?? `\`${key}\``;
}

/** Every role that ends up held, whether granted in a constructor or by the governance batch. */
export const GRANTS: readonly Grant[] = Object.freeze([
  ...PLAN.deployments.flatMap(d => (CONSTRUCTOR_GRANTS[d.artifact] ?? []).map(([role, who]) => ({ role, on: d.key, to: ROLE_HOLDER[who], why: 'granted by the constructor' }))),
  ...PLAN.deployments.filter(d => d.artifact === 'PlatformTimelock').flatMap(() => [
    { role: 'PROPOSER_ROLE / CANCELLER_ROLE', on: 'timelock', to: 'the Safe', why: 'every administrative act is proposed by the Safe and can be cancelled by it during the delay' },
    { role: 'EXECUTOR_ROLE', on: 'timelock', to: 'anyone (address zero) or the Safe, per parameters', why: 'executing a ready operation changes nothing the Safe did not already schedule' },
  ]),
  ...PLAN.governanceCalls.filter(call => call.functionName === 'grantRole').map(call => {
    const role = PLAN.roles.find(r => r.key === call.target && r.roleId === call.args[0])!.role;
    return { role, on: call.target, to: holderName(call.args[1] as string), why: call.why };
  }),
]);

/** The governance batch's other calls: configuration an administrator performs once at deployment. */
export const GOVERNANCE_WIRING: readonly Readonly<{ call: string; why: string }>[] = Object.freeze(
  PLAN.governanceCalls.filter(call => call.functionName !== 'grantRole').map(call => ({ call: `${call.target}.${call.functionName}`, why: call.why })),
);

/** What the deployer itself does after creating the contracts, and why that is all it does. */
export const DEPLOYER_ACTS: readonly Readonly<{ call: string; why: string }>[] = Object.freeze(
  PLAN.deployerCalls.map(call => ({ call: `${call.target}.${call.functionName}`, why: call.why })),
);

/** Acts that cannot be undone. Each is the reason a rehearsal exists. */
export const ONE_WAY: readonly OneWay[] = Object.freeze([
  { act: 'setIssuanceController', on: 'pot', why: 'names the single contract allowed to mint, once (in the stage-5 governance batch)', ifWrong: 'no other contract can ever mint. The token would have to be redeployed, and the genesis table with it' },
  { act: 'freezeTerms', on: 'sale', why: 'fixes the four use recipients and the eligibility root (a later Timelock proposal)', ifWrong: 'a use address that cannot receive ETH costs that share. Since K2-7 the uses are taken rather than pushed, so it no longer costs the settlement' },
  { act: 'initialiseGuard', on: 'issuance', why: 'sets b_guard after genesis assets, refund liabilities and locked uses are settled', ifWrong: 'it can only be raised afterwards. There is no function that lowers it' },
  { act: 'forward', on: 'saleLineEscrow, polLineEscrow', why: 'moves a genesis line to its contract, once (a stage-2 Timelock proposal)', ifWrong: 'a line forwarded to the wrong address is gone' },
  { act: 'setRegistry, setManager', on: 'charter, marketVault', why: 'name the Charter issuer and the liquidity vault’s manager; only the deploying account may, once', ifWrong: 'the contract has to be redeployed. Before these were restricted to the deployer, anyone watching could have named themselves first' },
  { act: 'constructor', on: 'every contract that creates another', why: 'ten contracts are created inside a constructor to resolve an address circularity', ifWrong: 'deploying the created contract separately produces a second, orphaned instance that nothing points at' },
  { act: 'burn', on: 'pot', why: 'lowers totalSupply and maxSupplyEffective together', ifWrong: 'issuance headroom is not restored, ever' },
]);

/** Every undecided input, from the parameter file's own field list, grouped by the decision it waits for. */
export const PENDING: readonly PendingInput[] = Object.freeze((() => {
  const byDecision = new Map<string, { names: string[]; stages: Set<string> }>();
  for (const field of FIELDS) {
    const decision = field.decision.replace(/ \(.*\)$/, '');
    const entry = byDecision.get(decision) ?? { names: [], stages: new Set<string>() };
    entry.names.push(field.path);
    for (const stage of field.stages === 'all' ? STAGES : field.stages) entry.stages.add(stage);
    byDecision.set(decision, entry);
  }
  return [...byDecision.entries()].map(([decision, entry]) => ({ name: entry.names.map(name => `\`${name}\``).join(', '), neededBy: [...entry.stages], decision }));
})());

/**
 * Libraries whose functions are all `internal`. Solidity inlines those at compile time, so they are never
 * deployed and never linked. The test checks that from the source rather than taking this comment's word for it.
 */
export const LIBRARIES: readonly Readonly<{ contract: string; why: string }>[] = Object.freeze([
  { contract: 'src/DrandEvmnet.sol', why: 'the drand round and time arithmetic; internal functions only, so it is inlined into its callers' },
  { contract: 'src/RandomTicketMapper.sol', why: 'beacon to ticket number; internal functions only, inlined the same way' },
  { contract: 'src/platform/lib/TickPrice.sol', why: 'a V3 tick as a price; internal functions only, inlined into the oracles and venues' },
  { contract: 'src/platform/lib/PositionMath.sol', why: 'what a V3 position holds and what a sale against it returns; internal functions only' },
  { contract: 'src/platform/oracles/FeedReader.sol', why: 'a Chainlink answer or a named refusal; internal functions only' },
  { contract: 'src/platform/lib/L2Block.sol', why: 'the chain’s own block number (ArbSys on an Arbitrum chain, where block.number is the parent’s); internal functions only' },
]);

export class RunbookError extends Error {
  constructor(public readonly code: 'UNKNOWN_DEPENDENCY' | 'CYCLE' | 'DUPLICATE_KEY', detail: string) {
    super(detail);
    this.name = 'RunbookError';
  }
}

/**
 * The order to deploy in, computed from the dependencies. Called without arguments it returns the plan's own
 * order, which the test checks is one such order.
 */
export function deploymentOrder(steps: readonly Step[] = STEPS): readonly Step[] {
  const known = new Set(PREREQUISITES.map(step => step.key));
  const byKey = new Map<string, Step>();
  for (const step of steps) {
    if (byKey.has(step.key)) throw new RunbookError('DUPLICATE_KEY', `two steps are called "${step.key}"`);
    byKey.set(step.key, step);
  }
  const provided = new Set<string>([...known, ...steps.map(step => step.key)]);
  const childKeys = new Set(PLAN.deployments.flatMap(d => d.children.map(c => c.key)));
  for (const step of steps) {
    for (const need of step.needs) {
      if (!provided.has(need) && !childKeys.has(need) && !byKey.has(need)) {
        throw new RunbookError('UNKNOWN_DEPENDENCY', `"${step.key}" needs "${need}", which nothing provides`);
      }
    }
  }
  const ordered: Step[] = [];
  const done = new Set(known);
  const remaining = [...steps];
  const satisfied = (need: string) => done.has(need) || (childKeys.has(need) && done.has(childOf.get(need)!));
  while (remaining.length > 0) {
    const index = remaining.findIndex(step => step.needs.every(satisfied));
    if (index === -1) throw new RunbookError('CYCLE', `nothing left can be deployed: ${remaining.map(s => s.key).join(', ')}`);
    const [step] = remaining.splice(index, 1);
    ordered.push(step);
    done.add(step.key);
  }
  return Object.freeze(ordered);
}

/** Every contract this plan accounts for, whether deployed directly, created by another, or deferred. */
export function accountedFor(): ReadonlySet<string> {
  const set = new Set<string>();
  for (const step of STEPS) {
    if (step.contract.startsWith('src/')) set.add(step.contract);
    for (const created of step.creates ?? []) set.add(created);
  }
  for (const item of DEFERRED) set.add(item.contract);
  for (const item of LIBRARIES) set.add(item.contract);
  return set;
}

/** The reference plan the runbook was derived from, for the renderer and the tests. */
export const REFERENCE_PLAN: Plan = PLAN;
