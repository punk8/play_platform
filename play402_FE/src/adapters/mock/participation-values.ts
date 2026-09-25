import { parseLocalContext, parseScenarioScope, scenarioScope, type LocalContext } from '../../modules/foundation/context';
import { localRound, parseSimulatedAsset, virtualAccount, type LocalRoundRef, type MockTransactionRef, type SimulatedAssetRef, type VirtualAccountRef } from '../../modules/foundation/references';
import { parseAtoms, parseTicketCount } from '../../modules/foundation/money';
import { identifier, invalid, record, revision } from '../../modules/foundation/validation';
import { parseAssetInitialization } from './asset-genesis';
import { assertScope, captureJson, parseMockTransaction } from './values';

export type ParticipationRound = Readonly<{
  roundId: string; ruleVersion: string; assetId: string; opensAtMs: number; closesAtMs: number;
  limits: Readonly<{ perPurchaseTickets: string; perAccountTickets: string; roundTickets: string }>;
}>;
export type SubmitParticipation = Readonly<{
  type: 'submit'; context: LocalContext; requestId: string; actor: VirtualAccountRef;
  round: LocalRoundRef; asset: SimulatedAssetRef; ticketCount: string;
}>;
export type DecideParticipation = Readonly<{
  type: 'decide'; context: LocalContext; commandId: string; actor: VirtualAccountRef; transaction: MockTransactionRef;
}> & (Readonly<{ decision: 'approve'; amountAtoms: string }> | Readonly<{ decision: 'reject' }>);
export type ExecuteParticipation = Readonly<{
  type: 'execute'; context: LocalContext; commandId: string; transaction: MockTransactionRef;
}>;
export type ParticipationCommand = SubmitParticipation | DecideParticipation | ExecuteParticipation;

export function parseParticipationRound(input: unknown): ParticipationRound {
  const data = record(captureJson(input).value, ['roundId','ruleVersion','assetId','opensAtMs','closesAtMs','limits'], 'participation round');
  const limits = record(data.limits, ['perPurchaseTickets','perAccountTickets','roundTickets'], 'participation limits');
  const opensAtMs = revision(data.opensAtMs, 'opensAtMs'); const closesAtMs = revision(data.closesAtMs, 'closesAtMs');
  if (closesAtMs <= opensAtMs) invalid('round time window');
  return Object.freeze({ roundId: identifier(data.roundId,'roundId'), ruleVersion: identifier(data.ruleVersion,'ruleVersion'),
    assetId: identifier(data.assetId,'assetId'), opensAtMs, closesAtMs,
    limits: Object.freeze({ perPurchaseTickets: parseTicketCount(limits.perPurchaseTickets).toString(),
      perAccountTickets: parseTicketCount(limits.perAccountTickets).toString(), roundTickets: parseTicketCount(limits.roundTickets).toString() }) });
}

export function parseParticipationInitialization(input: unknown) {
  const data = record(captureJson(input).value, ['assets','round'], 'participation initialization');
  const assets = parseAssetInitialization(data.assets); const round = parseParticipationRound(data.round);
  if (!assets.assets.some(asset => asset.assetId === round.assetId)) invalid('round asset registration');
  return Object.freeze({ assets, round });
}

function account(input: unknown): VirtualAccountRef {
  const data = record(input, ['kind','scope','accountId'], 'participation account');
  if (data.kind !== 'virtual-account') invalid('participation account kind');
  return virtualAccount(parseScenarioScope(data.scope), data.accountId);
}

/** Captures bounded plain data before any async read. Does not authenticate a player. */
export function parseParticipationCommand(input: unknown): ParticipationCommand {
  const safe = captureJson(input).value;
  const data = record(safe, ['type','context','requestId','commandId','actor','round','asset','ticketCount','transaction','decision','amountAtoms'], 'participation command');
  const context = parseLocalContext(data.context); const scope = scenarioScope(context);
  if (data.type === 'submit') {
    record(safe, ['type','context','requestId','actor','round','asset','ticketCount'], 'submit participation');
    const actor = account(data.actor); const asset = parseSimulatedAsset(data.asset);
    const rawRound = record(data.round, ['kind','scope','roundId','ruleVersion'], 'participation round reference');
    if (rawRound.kind !== 'round') invalid('round kind');
    const round = localRound(parseScenarioScope(rawRound.scope), rawRound.roundId, rawRound.ruleVersion);
    assertScope(scope, actor.scope); assertScope(scope, asset.scope); assertScope(scope, round.scope);
    return Object.freeze({ type: 'submit', context, requestId: identifier(data.requestId,'requestId'), actor, round, asset, ticketCount: parseTicketCount(data.ticketCount).toString() });
  }
  const commandId = identifier(data.commandId,'commandId'); const transaction = parseMockTransaction(data.transaction);
  assertScope(scope, transaction.scope);
  if (data.type === 'execute') {
    record(safe, ['type','context','commandId','transaction'], 'execute participation');
    return Object.freeze({ type: 'execute', context, commandId, transaction });
  }
  if (data.type !== 'decide') invalid('participation command type');
  const actor = account(data.actor); assertScope(scope, actor.scope);
  if (data.decision === 'approve') {
    record(safe, ['type','context','commandId','actor','transaction','decision','amountAtoms'], 'approve participation');
    return Object.freeze({ type: 'decide', context, commandId, actor, transaction, decision: 'approve', amountAtoms: parseAtoms(data.amountAtoms).toString() });
  }
  if (data.decision !== 'reject') invalid('participation decision');
  record(safe, ['type','context','commandId','actor','transaction','decision'], 'reject participation');
  return Object.freeze({ type: 'decide', context, commandId, actor, transaction, decision: 'reject' });
}
