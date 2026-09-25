import { captureJson, hashText } from '../mock/values';
import { parseScenarioScope, scenarioKey, type ScenarioScope } from '../../modules/foundation/context';
import { sha256Hex } from '../../modules/foundation/digest';
import { parseAtoms, parseTicketCount } from '../../modules/foundation/money';
import { identifier, record, revision } from '../../modules/foundation/validation';
import {
  BEACON_ID, CHAIN_HASH, DrandPlannerError, planTarget, timeOf, validateBeaconResponse,
  type NormalisedBeacon, type TargetPlan,
} from '../drand-round-planner';
import { mapRandomToTicket } from '../random-ticket-mapper';

type ErrorCode =
  | 'INVALID_INPUT' | 'INVALID_STATE' | 'SOURCE_MISMATCH' | 'INVALID_FREEZE_RECORD' | 'EMPTY_ROSTER'
  | 'BEFORE_GENESIS' | 'ALREADY_BOUND' | 'NOT_BOUND' | 'ROUND_MISMATCH' | 'BEACON_CONFLICT' | 'BEACON_PENDING';

const messages: Record<ErrorCode, string> = {
  INVALID_INPUT: 'Draw rehearsal input is invalid.',
  INVALID_STATE: 'Draw rehearsal state is invalid.',
  SOURCE_MISMATCH: 'The configured beacon source does not match the planner constants.',
  INVALID_FREEZE_RECORD: 'The freeze record is not a complete, self-consistent fixture record.',
  EMPTY_ROSTER: 'An empty roster is never bound to a beacon.',
  BEFORE_GENESIS: 'The binding clock precedes the beacon chain genesis.',
  ALREADY_BOUND: 'The scene is already bound to a different freeze.',
  NOT_BOUND: 'The scene is not bound to a freeze.',
  ROUND_MISMATCH: 'The beacon round does not match the bound round.',
  BEACON_CONFLICT: 'A different beacon is already recorded for the bound round.',
  BEACON_PENDING: 'No beacon has been recorded for the bound round.',
};

export class DrandDrawRehearsalError extends Error {
  constructor(public readonly code: ErrorCode) {
    super(messages[code]);
    this.name = 'DrandDrawRehearsalError';
  }
}

export const EXECUTION_PROFILE = 'drand-bound-rehearsal-v1';
export const RULES_VERSION = 'playpot-v1.3-20260909';
const SCHEME = 'bls-bn254-unchained-on-g1';
const ALGORITHM = 'rejection-sampling-v1';
const RANDOM_WIDTH_BITS = 256;
const FAILURE_POLICY = 'unmappable-final-no-redraw';
const ASSURANCE = 'beacon-accepted-as-supplied; on-chain verification is authoritative';
const DOMAIN = 'play402-drand-draw-rehearsal-v1';
const HEX_64 = /^[a-f0-9]{64}$/;
const WORD_LIMIT = BigInt(1) << BigInt(RANDOM_WIDTH_BITS);
// The planner keeps its chain constants private; its own arithmetic exposes them exactly.
const GENESIS_TIME = BigInt(timeOf('1'));
const PERIOD = BigInt(timeOf('2')) - GENESIS_TIME;

const CONFIG_FIELDS = ['sceneId', 'realmId', 'scope', 'source', 'mapping', 'marginRounds', 'failurePolicy', 'rulesVersion'] as const;
const SOURCE_FIELDS = ['beaconId', 'chainHash', 'scheme', 'genesisTime', 'period'] as const;
const MAPPING_FIELDS = ['algorithm', 'randomWidthBits'] as const;
const STATE_FIELDS = [...CONFIG_FIELDS, 'schemaVersion', 'executionProfile', 'configDigest', 'phase', 'freeze', 'request', 'beacon', 'result'] as const;
const BIND_FIELDS = ['state', 'freeze', 'bindingTimestampSeconds'] as const;
const RECEIVE_FIELDS = ['state', 'response'] as const;
const FIX_FIELDS = ['state'] as const;
const FREEZE_FIELDS = [
  'schemaVersion', 'executionKind', 'authority', 'realmId', 'configDigest', 'freezeId',
  'createdByCommandId', 'frozenAtMs', 'rootRevision', 'evidence',
] as const;
const EVIDENCE_FIELDS = [
  'schemaVersion', 'executionKind', 'assurance', 'scope', 'round', 'asset', 'genesisDigest', 'source', 'roster', 'ticketSetDigest',
] as const;
const ROSTER_FIELDS = ['unitPriceAtoms', 'totalTickets', 'totalAmountAtoms', 'entries'] as const;
const ENTRY_FIELDS = [
  'transactionId', 'accountId', 'roundId', 'ruleVersion', 'assetId', 'ticketCount', 'amountAtoms', 'firstTicket', 'lastTicket', 'recordedAtMs',
] as const;
const REQUEST_FIELDS = [
  'requestId', 'freezeId', 'ticketSetDigest', 'totalTickets', 'boundAtSeconds', 'currentRound', 'targetRound', 'targetTime',
] as const;
const BEACON_FIELDS = ['round', 'sigX', 'sigY'] as const;
const RESULT_FIELDS = [
  'resultId', 'requestId', 'targetRound', 'randomness', 'mappingAlgorithm', 'randomWidthBits', 'totalTickets',
  'acceptanceLimit', 'outcome', 'ticketNumber', 'ticket', 'assurance',
] as const;
const PHASES = ['open', 'bound', 'beacon-received', 'result-fixed'] as const;

type Phase = (typeof PHASES)[number];
type Source = Readonly<{ beaconId: typeof BEACON_ID; chainHash: typeof CHAIN_HASH; scheme: typeof SCHEME; genesisTime: number; period: number }>;
type Mapping = Readonly<{ algorithm: typeof ALGORITHM; randomWidthBits: typeof RANDOM_WIDTH_BITS }>;
type RosterEntry = Readonly<{
  transactionId: string; accountId: string; roundId: string; ruleVersion: string; assetId: string;
  ticketCount: string; amountAtoms: string; firstTicket: string; lastTicket: string; recordedAtMs: number;
}>;
/** The freeze authority's record, taken as data. Only what the draw relies on is typed; the rest is copied verbatim. */
export type FreezeRecordView = Readonly<{
  schemaVersion: 1; executionKind: 'simulated-round-freeze'; authority: 'owned-memory-fixture';
  realmId: string; configDigest: string; freezeId: string; createdByCommandId: string; frozenAtMs: number; rootRevision: number;
  evidence: Readonly<{
    schemaVersion: 1; executionKind: 'simulated-closed-ticket-evidence'; assurance: 'supplied-checkpoints-only';
    scope: ScenarioScope; round: unknown; asset: unknown; genesisDigest: string; source: unknown;
    roster: Readonly<{ unitPriceAtoms: string; totalTickets: string; totalAmountAtoms: string; entries: readonly RosterEntry[] }>;
    ticketSetDigest: string;
  }>;
}>;
export type DrawRequest = Readonly<{
  requestId: string; freezeId: string; ticketSetDigest: string; totalTickets: string;
  boundAtSeconds: string; currentRound: string; targetRound: string; targetTime: string;
}>;
export type RecordedBeacon = Readonly<{ round: string; sigX: string; sigY: string }>;
export type TicketOwner = Readonly<{ accountId: string; transactionId: string; firstTicket: string; lastTicket: string }>;
export type DrawResult = Readonly<{
  resultId: string; requestId: string; targetRound: string; randomness: string;
  mappingAlgorithm: typeof ALGORITHM; randomWidthBits: typeof RANDOM_WIDTH_BITS; totalTickets: string; acceptanceLimit: string;
  outcome: 'mapped' | 'unmappable'; ticketNumber: string | null; ticket: TicketOwner | null; assurance: typeof ASSURANCE;
}>;
export type SceneConfig = Readonly<{
  sceneId: string; realmId: string; scope: ScenarioScope; source: Source; mapping: Mapping;
  marginRounds: number; failurePolicy: typeof FAILURE_POLICY; rulesVersion: typeof RULES_VERSION;
}>;
export type SceneState = SceneConfig & Readonly<{
  schemaVersion: 1; executionProfile: typeof EXECUTION_PROFILE; configDigest: string; phase: Phase;
  freeze: FreezeRecordView | null; request: DrawRequest | null; beacon: RecordedBeacon | null; result: DrawResult | null;
}>;
export type Transition = Readonly<{ applied: boolean; state: SceneState }>;
type Digested = SceneConfig & Readonly<{ configDigest: string }>;

function fail(code: ErrorCode): never {
  throw new DrandDrawRehearsalError(code);
}

/** Runs a parser; any failure inside collapses to one code without inspecting or echoing the cause. */
function parsed<T>(code: ErrorCode, operation: () => T): T {
  try {
    return operation();
  } catch (error) {
    if (error instanceof DrandDrawRehearsalError) throw error;
    return fail(code);
  }
}

function args(input: unknown, fields: readonly string[], label: string): Record<string, unknown> {
  return parsed('INVALID_INPUT', () => {
    const data = record(captureJson(input).value, fields, label);
    if (Reflect.ownKeys(data).length !== fields.length) fail('INVALID_INPUT');
    return data;
  });
}

function exact(value: unknown, fields: readonly string[], label: string, code: ErrorCode): Record<string, unknown> {
  const data = parsed(code, () => record(value, fields, label));
  if (Reflect.ownKeys(data).length !== fields.length) fail(code);
  return data;
}

function hex64(value: unknown, code: ErrorCode): string {
  if (typeof value !== 'string' || !HEX_64.test(value)) fail(code);
  return value as string;
}

function safeInteger(value: unknown, code: ErrorCode): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) fail(code);
  return value as number;
}

function unsigned(value: unknown, code: ErrorCode): bigint {
  return parsed(code, () => parseAtoms(value));
}

function frozen<T>(value: T): T {
  return captureJson(value).value as unknown as T;
}

function digest(kind: string, identity: unknown): string {
  return hashText(`${DOMAIN}:${kind}:${captureJson(identity).canonical}`);
}

/** Every field of the scene's configuration is checked against a fixed shape; the source is checked against the planner. */
function readConfig(data: Record<string, unknown>, code: ErrorCode): SceneConfig {
  const sceneId = parsed(code, () => identifier(data.sceneId, 'sceneId'));
  const realmId = parsed(code, () => identifier(data.realmId, 'realmId'));
  const scope = parsed(code, () => parseScenarioScope(data.scope));
  const source = exact(data.source, SOURCE_FIELDS, 'beacon source', code);
  const genesisTime = safeInteger(source.genesisTime, code);
  const period = safeInteger(source.period, code);
  if (source.beaconId !== BEACON_ID || source.chainHash !== CHAIN_HASH || source.scheme !== SCHEME ||
      BigInt(genesisTime) !== GENESIS_TIME || BigInt(period) !== PERIOD) {
    fail(code === 'INVALID_INPUT' ? 'SOURCE_MISMATCH' : code);
  }
  const mapping = exact(data.mapping, MAPPING_FIELDS, 'mapping', code);
  if (mapping.algorithm !== ALGORITHM || mapping.randomWidthBits !== RANDOM_WIDTH_BITS) fail(code);
  const marginRounds = safeInteger(data.marginRounds, code);
  if (marginRounds < 1) fail(code);
  if (data.failurePolicy !== FAILURE_POLICY || data.rulesVersion !== RULES_VERSION) fail(code);
  return {
    sceneId, realmId, scope,
    source: { beaconId: BEACON_ID, chainHash: CHAIN_HASH, scheme: SCHEME, genesisTime, period },
    mapping: { algorithm: ALGORITHM, randomWidthBits: RANDOM_WIDTH_BITS },
    marginRounds, failurePolicy: FAILURE_POLICY, rulesVersion: RULES_VERSION,
  };
}

/**
 * A freeze record is validated, not trusted: complete shape, the fixture's authority, the scene's realm
 * and scope, and a roster whose batches tile 1...totalTickets with amounts that agree with the unit price.
 * The digest is the freeze authority's statement and is checked for form only.
 */
function readFreeze(value: unknown, config: SceneConfig, code: ErrorCode): FreezeRecordView {
  const data = exact(value, FREEZE_FIELDS, 'freeze record', code);
  if (data.schemaVersion !== 1 || data.executionKind !== 'simulated-round-freeze' || data.authority !== 'owned-memory-fixture') fail(code);
  if (data.realmId !== config.realmId) fail(code);
  hex64(data.configDigest, code);
  if (typeof data.freezeId !== 'string' || !/^mock-freeze-[a-f0-9]{64}$/.test(data.freezeId)) fail(code);
  parsed(code, () => identifier(data.createdByCommandId, 'createdByCommandId'));
  parsed(code, () => revision(data.frozenAtMs, 'frozenAtMs'));
  parsed(code, () => revision(data.rootRevision, 'rootRevision'));
  const evidence = exact(data.evidence, EVIDENCE_FIELDS, 'closed ticket evidence', code);
  if (evidence.schemaVersion !== 1 || evidence.executionKind !== 'simulated-closed-ticket-evidence' ||
      evidence.assurance !== 'supplied-checkpoints-only') fail(code);
  const scope = parsed(code, () => parseScenarioScope(evidence.scope));
  if (scenarioKey(scope) !== scenarioKey(config.scope)) fail(code);
  hex64(evidence.genesisDigest, code);
  hex64(evidence.ticketSetDigest, code);
  const roster = exact(evidence.roster, ROSTER_FIELDS, 'roster', code);
  const unitPrice = unsigned(roster.unitPriceAtoms, code);
  const totalTickets = unsigned(roster.totalTickets, code);
  const totalAmount = unsigned(roster.totalAmountAtoms, code);
  if (!Array.isArray(roster.entries)) fail(code);
  let tickets = BigInt(0);
  let amount = BigInt(0);
  for (const item of roster.entries as readonly unknown[]) {
    const entry = exact(item, ENTRY_FIELDS, 'roster entry', code);
    parsed(code, () => identifier(entry.accountId, 'accountId'));
    parsed(code, () => identifier(entry.transactionId, 'transactionId'));
    parsed(code, () => identifier(entry.roundId, 'roundId'));
    parsed(code, () => identifier(entry.ruleVersion, 'ruleVersion'));
    parsed(code, () => identifier(entry.assetId, 'assetId'));
    parsed(code, () => revision(entry.recordedAtMs, 'recordedAtMs'));
    const count = parsed(code, () => parseTicketCount(entry.ticketCount));
    if (unsigned(entry.firstTicket, code) !== tickets + BigInt(1) || unsigned(entry.lastTicket, code) !== tickets + count ||
        unsigned(entry.amountAtoms, code) !== count * unitPrice) fail(code);
    tickets += count;
    amount += count * unitPrice;
  }
  if (tickets !== totalTickets || amount !== totalAmount) fail(code);
  return data as unknown as FreezeRecordView;
}

function planned(boundAtSeconds: string, marginRounds: number): TargetPlan {
  try {
    return planTarget({ freezeTimestampSeconds: boundAtSeconds, marginRounds });
  } catch (error) {
    return fail(error instanceof DrandPlannerError && error.code === 'BEFORE_GENESIS' ? 'BEFORE_GENESIS' : 'INVALID_INPUT');
  }
}

function normalised(response: unknown, targetRound: string): NormalisedBeacon {
  try {
    return validateBeaconResponse(response, targetRound);
  } catch (error) {
    return fail(error instanceof DrandPlannerError && error.code === 'ROUND_MISMATCH' ? 'ROUND_MISMATCH' : 'INVALID_INPUT');
  }
}

function buildRequest(state: Digested, freeze: FreezeRecordView, plan: TargetPlan): DrawRequest {
  const ticketSetDigest = freeze.evidence.ticketSetDigest;
  const identity = { sceneId: state.sceneId, configDigest: state.configDigest, freezeId: freeze.freezeId, ticketSetDigest, targetRound: plan.targetRound };
  return {
    requestId: `mock-request-${hashText(`${DOMAIN}:${captureJson(identity).canonical}`)}`,
    freezeId: freeze.freezeId, ticketSetDigest, totalTickets: freeze.evidence.roster.totalTickets,
    boundAtSeconds: plan.freezeTimestampSeconds, currentRound: plan.currentRound, targetRound: plan.targetRound, targetTime: plan.targetTime,
  };
}

function readRequest(value: unknown, state: Digested, freeze: FreezeRecordView): DrawRequest {
  const code: ErrorCode = 'INVALID_STATE';
  const data = exact(value, REQUEST_FIELDS, 'draw request', code);
  const boundAt = unsigned(data.boundAtSeconds, code);
  const plan = parsed(code, () => planTarget({ freezeTimestampSeconds: boundAt.toString(), marginRounds: state.marginRounds }));
  const request = buildRequest(state, freeze, plan);
  if (captureJson(data).canonical !== captureJson(request).canonical) fail(code);
  return request;
}

function readBeacon(value: unknown, request: DrawRequest): RecordedBeacon {
  const code: ErrorCode = 'INVALID_STATE';
  const data = exact(value, BEACON_FIELDS, 'recorded beacon', code);
  if (data.round !== request.targetRound) fail(code);
  const sigX = unsigned(data.sigX, code);
  const sigY = unsigned(data.sigY, code);
  if (sigX >= WORD_LIMIT || sigY >= WORD_LIMIT) fail(code);
  return { round: request.targetRound, sigX: sigX.toString(), sigY: sigY.toString() };
}

/** drand's randomness: sha256 over the 64-byte signature, x then y, each a 32-byte big-endian word. */
function randomnessOf(beacon: RecordedBeacon): string {
  const word = (value: string) => BigInt(value).toString(16).padStart(64, '0');
  return sha256Hex(Buffer.from(`${word(beacon.sigX)}${word(beacon.sigY)}`, 'hex'));
}

function ownerOf(entries: readonly RosterEntry[], ticketNumber: string): TicketOwner {
  const ticket = BigInt(ticketNumber);
  let left = 0;
  let right = entries.length - 1;
  while (left <= right) {
    const middle = (left + right) >>> 1;
    const entry = entries[middle];
    if (ticket < BigInt(entry.firstTicket)) right = middle - 1;
    else if (ticket > BigInt(entry.lastTicket)) left = middle + 1;
    else return { accountId: entry.accountId, transactionId: entry.transactionId, firstTicket: entry.firstTicket, lastTicket: entry.lastTicket };
  }
  return fail('INVALID_STATE');
}

function buildResult(request: DrawRequest, beacon: RecordedBeacon, freeze: FreezeRecordView): DrawResult {
  const randomness = randomnessOf(beacon);
  const mapping = mapRandomToTicket({
    randomWidthBits: RANDOM_WIDTH_BITS, randomValue: BigInt(`0x${randomness}`).toString(), totalTickets: request.totalTickets,
  });
  const ticketNumber = mapping.outcome === 'mapped' ? mapping.ticketNumber : null;
  const ticket = ticketNumber === null ? null : ownerOf(freeze.evidence.roster.entries, ticketNumber);
  const identity = { requestId: request.requestId, randomness, outcome: mapping.outcome, ticketNumber };
  return {
    resultId: `mock-result-${hashText(`${DOMAIN}:${captureJson(identity).canonical}`)}`,
    requestId: request.requestId, targetRound: request.targetRound, randomness,
    mappingAlgorithm: ALGORITHM, randomWidthBits: RANDOM_WIDTH_BITS, totalTickets: request.totalTickets,
    acceptanceLimit: mapping.acceptanceLimit, outcome: mapping.outcome, ticketNumber, ticket, assurance: ASSURANCE,
  };
}

function readResult(value: unknown, request: DrawRequest, beacon: RecordedBeacon, freeze: FreezeRecordView): DrawResult {
  exact(value, RESULT_FIELDS, 'draw result', 'INVALID_STATE');
  const result = buildResult(request, beacon, freeze);
  if (captureJson(value).canonical !== captureJson(result).canonical) fail('INVALID_STATE');
  return result;
}

function assemble(config: SceneConfig, configDigest: string, phase: Phase, freeze: FreezeRecordView | null,
  request: DrawRequest | null, beacon: RecordedBeacon | null, result: DrawResult | null): SceneState {
  const state: SceneState = {
    sceneId: config.sceneId, realmId: config.realmId, scope: config.scope, source: config.source, mapping: config.mapping,
    marginRounds: config.marginRounds, failurePolicy: config.failurePolicy, rulesVersion: config.rulesVersion,
    schemaVersion: 1, executionProfile: EXECUTION_PROFILE, configDigest, phase, freeze, request, beacon, result,
  };
  return frozen(state);
}

/**
 * States are plain data and are re-derived on every read: the request, beacon and result must be
 * exactly what this module would produce from the freeze and the beacon they claim to come from.
 */
export function readSceneState(value: unknown): SceneState {
  const code: ErrorCode = 'INVALID_STATE';
  const safe = parsed(code, () => captureJson(value).value);
  const data = exact(safe, STATE_FIELDS, 'scene state', code);
  if (data.schemaVersion !== 1 || data.executionProfile !== EXECUTION_PROFILE) fail(code);
  const config = readConfig(data, code);
  const configDigest = digest('config', config);
  if (data.configDigest !== configDigest) fail(code);
  const stage = PHASES.indexOf(data.phase as Phase);
  if (stage < 0) fail(code);
  const present = [data.freeze, data.request, data.beacon, data.result].map((item) => item !== null);
  if (present[0] !== (stage >= 1) || present[1] !== (stage >= 1) || present[2] !== (stage >= 2) || present[3] !== (stage >= 3)) fail(code);
  if (stage === 0) return assemble(config, configDigest, 'open', null, null, null, null);
  const freeze = readFreeze(data.freeze, config, code);
  if (BigInt(freeze.evidence.roster.totalTickets) === BigInt(0)) fail(code);
  const request = readRequest(data.request, { ...config, configDigest }, freeze);
  if (stage === 1) return assemble(config, configDigest, 'bound', freeze, request, null, null);
  const beacon = readBeacon(data.beacon, request);
  if (stage === 2) return assemble(config, configDigest, 'beacon-received', freeze, request, beacon, null);
  const result = readResult(data.result, request, beacon, freeze);
  return assemble(config, configDigest, 'result-fixed', freeze, request, beacon, result);
}

/** Opens a scene whose source, mapping and failure policy are fixed before any freeze is bound. */
export function openDrawScene(input: unknown): SceneState {
  const config = readConfig(args(input, CONFIG_FIELDS, 'draw scene'), 'INVALID_INPUT');
  return assemble(config, digest('config', config), 'open', null, null, null, null);
}

/**
 * Binds a completed freeze to one future beacon round. The binding clock is the caller's authority
 * (block.timestamp in production); the fixture's virtual clock is not a wall clock, so it is recorded
 * as supplied rather than derived. Rebinding the same freeze is idempotent; any other freeze conflicts.
 */
export function bindFreeze(input: unknown): Transition {
  const data = args(input, BIND_FIELDS, 'bind freeze');
  const state = readSceneState(data.state);
  const boundAt = unsigned(data.bindingTimestampSeconds, 'INVALID_INPUT');
  const freeze = readFreeze(data.freeze, state, 'INVALID_FREEZE_RECORD');
  if (state.phase !== 'open') {
    if (state.request!.freezeId === freeze.freezeId && state.request!.ticketSetDigest === freeze.evidence.ticketSetDigest) {
      return { applied: false, state };
    }
    fail('ALREADY_BOUND');
  }
  if (BigInt(freeze.evidence.roster.totalTickets) === BigInt(0)) fail('EMPTY_ROSTER');
  const request = buildRequest(state, freeze, planned(boundAt.toString(), state.marginRounds));
  return { applied: true, state: assemble(state, state.configDigest, 'bound', freeze, request, null, null) };
}

/** Records the beacon for the bound round once. A second, different beacon is refused, never substituted. */
export function receiveBeacon(input: unknown): Transition {
  const data = args(input, RECEIVE_FIELDS, 'receive beacon');
  const state = readSceneState(data.state);
  if (state.phase === 'open') fail('NOT_BOUND');
  const supplied = normalised(data.response, state.request!.targetRound);
  const beacon: RecordedBeacon = { round: supplied.round, sigX: supplied.sigX, sigY: supplied.sigY };
  if (state.beacon !== null) {
    if (state.beacon.sigX === beacon.sigX && state.beacon.sigY === beacon.sigY) return { applied: false, state };
    fail('BEACON_CONFLICT');
  }
  return { applied: true, state: assemble(state, state.configDigest, 'beacon-received', state.freeze, state.request, beacon, null) };
}

/**
 * Fixes the one result: the beacon's randomness mapped onto the frozen roster. An unmappable value is
 * as final as a mapped one; nothing here draws again. The beacon is accepted as supplied, so the
 * result carries an assurance saying that fairness rests on the on-chain verification, not on this.
 */
export function fixResult(input: unknown): Transition {
  const data = args(input, FIX_FIELDS, 'fix result');
  const state = readSceneState(data.state);
  if (state.phase === 'open') fail('NOT_BOUND');
  if (state.phase === 'bound') fail('BEACON_PENDING');
  if (state.result !== null) return { applied: false, state };
  const result = buildResult(state.request!, state.beacon!, state.freeze!);
  return { applied: true, state: assemble(state, state.configDigest, 'result-fixed', state.freeze, state.request, state.beacon, result) };
}
