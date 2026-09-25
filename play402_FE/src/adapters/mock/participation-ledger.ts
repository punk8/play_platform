import { assertCurrentContext, parseScenarioScope, scenarioKey, scenarioScope, type ScenarioScope } from '../../modules/foundation/context';
import { localRound, mockTransaction, referenceKey, type MockTransactionRef, type VirtualAccountRef, type SimulatedAssetRef } from '../../modules/foundation/references';
import { FoundationError, invalid, record, revision } from '../../modules/foundation/validation';
import { StoredAssetGenesis, type AssetGenesisView } from './asset-genesis';
import { StoredVirtualClock, type ClockView } from './virtual-clock';
import { arrayValues, assertScope, captureJson, hashText, MockJournalError } from './values';
import { loadSnapshot, MockStateError, parseSnapshotKey, type SnapshotStore } from './snapshot-store';
import { parseParticipationCommand, parseParticipationRound, type ParticipationCommand, type ParticipationRound } from './participation-values';

type Failure = 'ROUND_NOT_OPEN' | 'ROUND_CLOSED' | 'PURCHASE_LIMIT' | 'ACCOUNT_LIMIT' | 'ROUND_LIMIT' | 'INSUFFICIENT_BALANCE';
type Entry = Readonly<{ transactionId: string; accountId: string; roundId: string; ruleVersion: string; assetId: string;
  ticketCount: string; amountAtoms: string; firstTicket: string; lastTicket: string; recordedAtMs: number }>;
type Receipt = Readonly<{ receiptId: string; executionKind: 'simulated-participation'; outcome: 'confirmed' } & Entry> |
  Readonly<{ receiptId: string; executionKind: 'simulated-participation'; outcome: 'failed'; transactionId: string; recordedAtMs: number; reason: Failure }>;
export type ParticipationTransaction = Readonly<{
  ref: MockTransactionRef; requestId: string; actor: VirtualAccountRef; asset: SimulatedAssetRef;
  round: ReturnType<typeof localRound>; ticketCount: string; amountAtoms: string; createdAtMs: number; updatedAtMs: number;
  status: 'awaiting-confirmation' | 'approved' | 'rejected' | 'confirmed' | 'failed';
  approval?: Readonly<{ commandId: string; accountId: string; amountAtoms: string; approvedAtMs: number }>;
  receipt?: Receipt;
}>;
type Result = Readonly<{ transactionId: string; status: ParticipationTransaction['status']; receipt?: Receipt }>;
type HistoryRow = Readonly<{ command: ParticipationCommand; atMs: number; result: Result }>;
type Balance = Readonly<{ account: VirtualAccountRef; asset: SimulatedAssetRef; initialAmountAtoms: string; amountAtoms: string }>;
type Working = {
  scope: ScenarioScope; genesis: AssetGenesisView; round: ParticipationRound; asset: SimulatedAssetRef;
  transactions: Map<string, ParticipationTransaction>; balances: Map<string, Balance>;
  entries: Entry[]; totalTickets: bigint; vault: bigint; byAccount: Map<string, bigint>;
};
const pairKey = (account: string, asset: string) => JSON.stringify([account, asset]);
function commandKey(command: ParticipationCommand) {
  return command.type === 'submit' ? JSON.stringify(['request', command.actor.accountId, command.requestId]) : JSON.stringify(['command', command.commandId]);
}
function semantic(command: ParticipationCommand) {
  // Clock changes cannot duplicate a saved operation. New actions still require the current clock.
  const { context, ...content } = command; void context;
  return captureJson(content).canonical;
}
function failure(code: 'INVALID_TRANSITION' | 'NOT_FOUND', message: string): never { throw new MockJournalError(code, message); }
function working(scope: ScenarioScope, genesis: AssetGenesisView, round: ParticipationRound): Working {
  const asset = genesis.assets.find(row => row.assetId === round.assetId);
  if (!asset) throw new MockStateError('CHECKPOINT_INVALID', 'Round asset is not initialized.');
  return { scope, genesis, round, asset, transactions: new Map(),
    balances: new Map(genesis.balances.map(b => [pairKey(b.account.accountId,b.asset.assetId), Object.freeze({ account:b.account,asset:b.asset,initialAmountAtoms:b.amountAtoms,amountAtoms:b.amountAtoms })])),
    entries: [], totalTickets: BigInt(0), vault: BigInt(0), byAccount: new Map() };
}

function execute(state: Working, tx: ParticipationTransaction, atMs: number): Receipt {
  const { round } = state; const count = BigInt(tx.ticketCount); const amount = BigInt(tx.amountAtoms);
  const key = pairKey(tx.actor.accountId, tx.asset.assetId); const balance = state.balances.get(key)!;
  const accountTickets = state.byAccount.get(tx.actor.accountId) ?? BigInt(0);
  let reason: Failure | undefined;
  if (atMs < round.opensAtMs) reason = 'ROUND_NOT_OPEN';
  else if (atMs >= round.closesAtMs) reason = 'ROUND_CLOSED';
  else if (count > BigInt(round.limits.perPurchaseTickets)) reason = 'PURCHASE_LIMIT';
  else if (accountTickets + count > BigInt(round.limits.perAccountTickets)) reason = 'ACCOUNT_LIMIT';
  else if (state.totalTickets + count > BigInt(round.limits.roundTickets)) reason = 'ROUND_LIMIT';
  else if (BigInt(balance.amountAtoms) < amount) reason = 'INSUFFICIENT_BALANCE';
  const receiptId = `local-receipt-${hashText(referenceKey(tx.ref))}`;
  if (reason) return Object.freeze({ receiptId, executionKind:'simulated-participation',outcome:'failed',transactionId:tx.ref.id,recordedAtMs:atMs,reason });
  const entry: Entry = Object.freeze({ transactionId:tx.ref.id,accountId:tx.actor.accountId,roundId:round.roundId,ruleVersion:round.ruleVersion,
    assetId:tx.asset.assetId,ticketCount:tx.ticketCount,amountAtoms:tx.amountAtoms,firstTicket:(state.totalTickets+BigInt(1)).toString(),lastTicket:(state.totalTickets+count).toString(),recordedAtMs:atMs });
  state.balances.set(key,Object.freeze({...balance,amountAtoms:(BigInt(balance.amountAtoms)-amount).toString()}));
  state.vault += amount; state.totalTickets += count; state.byAccount.set(tx.actor.accountId, accountTickets+count); state.entries.push(entry);
  return Object.freeze({ receiptId, executionKind:'simulated-participation',outcome:'confirmed',...entry });
}

function applyCommand(state: Working, command: ParticipationCommand, atMs: number): Result {
  if (command.type === 'submit') {
    if (!state.genesis.accounts.some(a => a.accountId === command.actor.accountId)) failure('NOT_FOUND','Account is not initialized.');
    if (referenceKey(command.round) !== referenceKey(localRound(state.scope,state.round.roundId,state.round.ruleVersion))) invalid('participation round binding');
    if (captureJson(command.asset).canonical !== captureJson(state.asset).canonical) throw new FoundationError('ASSET_MISMATCH','Participation asset differs from the configured asset.');
    const ref = mockTransaction(state.scope, `local-entry-${hashText(JSON.stringify([scenarioKey(state.scope),command.actor.accountId,command.requestId]))}`);
    if (state.transactions.has(ref.id)) throw new MockStateError('CHECKPOINT_INVALID','Duplicate participation intent in history.');
    const tx: ParticipationTransaction = Object.freeze({ ref, requestId:command.requestId,actor:command.actor,asset:state.asset,round:command.round,
      ticketCount:command.ticketCount,amountAtoms:(BigInt(command.ticketCount)*BigInt(10)**BigInt(state.asset.decimals)).toString(),
      createdAtMs:atMs,updatedAtMs:atMs,status:'awaiting-confirmation' });
    state.transactions.set(ref.id,tx); return Object.freeze({transactionId:ref.id,status:tx.status});
  }
  const current = state.transactions.get(command.transaction.id);
  if (!current) failure('NOT_FOUND','Participation intent is missing.');
  if (command.type === 'decide') {
    if (current.status !== 'awaiting-confirmation') failure('INVALID_TRANSITION','Participation already has a decision or result.');
    if (referenceKey(command.actor) !== referenceKey(current.actor)) invalid('participation approver');
    if (command.decision === 'approve' && command.amountAtoms !== current.amountAtoms) invalid('approved exact amount');
    const tx: ParticipationTransaction = Object.freeze({ ...current,updatedAtMs:atMs,status:command.decision==='approve'?'approved':'rejected',
      ...(command.decision==='approve'?{approval:Object.freeze({commandId:command.commandId,accountId:current.actor.accountId,amountAtoms:command.amountAtoms,approvedAtMs:atMs})}:{}) });
    state.transactions.set(tx.ref.id,tx); return Object.freeze({transactionId:tx.ref.id,status:tx.status});
  }
  if (current.status !== 'approved' || !current.approval) failure('INVALID_TRANSITION','Exact approval is required before one execution.');
  const receipt = execute(state,current,atMs);
  const tx: ParticipationTransaction = Object.freeze({...current,status:receipt.outcome,updatedAtMs:atMs,receipt});
  state.transactions.set(tx.ref.id,tx); return Object.freeze({transactionId:tx.ref.id,status:tx.status,receipt});
}

function resultView(state: Working, clock: ClockView, version: number, records: readonly HistoryRow[]) {
  const balances=Object.freeze([...state.balances.values()]);
  const reconciliation=Object.freeze(state.genesis.totals.map(total=>{
    const accounts=balances.filter(b=>b.asset.assetId===total.asset.assetId).reduce((sum,b)=>sum+BigInt(b.amountAtoms),BigInt(0));
    const vault=total.asset.assetId===state.asset.assetId?state.vault:BigInt(0);
    if(accounts+vault!==BigInt(total.amountAtoms)) throw new MockStateError('CHECKPOINT_INVALID','Participation asset conservation failed.');
    return Object.freeze({asset:total.asset,initialAmountAtoms:total.amountAtoms,accountAmountAtoms:accounts.toString(),vaultAmountAtoms:vault.toString(),balanced:true});
  }));
  const status=clock.nowMs<state.round.opensAtMs?'not-open':clock.nowMs>=state.round.closesAtMs?'closed':'open';
  return Object.freeze({ mode:'local-mock' as const,executionKind:'simulated-participation' as const,scope:state.scope,revision:version,
    genesisDigest:state.genesis.recordDigest,clock,round:Object.freeze({...state.round,status,totalTickets:state.totalTickets.toString(),unitPriceAtoms:(BigInt(10)**BigInt(state.asset.decimals)).toString()}),
    balances,vault:Object.freeze({round:localRound(state.scope,state.round.roundId,state.round.ruleVersion),asset:state.asset,amountAtoms:state.vault.toString(),disposition:'held-unsettled' as const}),
    transactions:Object.freeze([...state.transactions.values()]),entries:Object.freeze([...state.entries]),
    events:Object.freeze(state.entries.map(entry=>Object.freeze({eventId:`local-entry-event-${hashText(JSON.stringify([scenarioKey(state.scope),entry.transactionId]))}`,eventType:'local.participation-recorded' as const,...entry}))),
    reconciliation,history:Object.freeze([...records]) });
}

export function participationKey(scope: ScenarioScope) { return parseSnapshotKey({scope,namespace:'participation',recordId:'default'}); }

/** Deterministic local purchase history. Uses no chain receipt types or player authentication. */
export class StoredParticipation {
  readonly #scope: ScenarioScope;
  constructor(private readonly store: SnapshotStore, scope: ScenarioScope) { this.#scope=parseScenarioScope(scope); }

  #load() {
    const genesis=new StoredAssetGenesis(this.store,this.#scope).read(); const clock=new StoredVirtualClock(this.store,this.#scope).read();
    if(genesis.initialization.initializedAtMs!==clock.initialNowMs) throw new MockStateError('CHECKPOINT_INVALID','Genesis and clock initialization differ.');
    const snapshot=loadSnapshot(this.store,participationKey(this.#scope));
    if(!snapshot) throw new MockStateError('NOT_FOUND','Participation scenario is not initialized.');
    const data=record(snapshot.value,['schemaVersion','scope','executionKind','genesisDigest','round','records'],'participation snapshot');
    assertScope(this.#scope,parseScenarioScope(data.scope));
    if(data.schemaVersion!==1||data.executionKind!=='simulated-participation'||data.genesisDigest!==genesis.recordDigest) throw new MockStateError('CHECKPOINT_INVALID','Participation initialization binding differs.');
    const round=parseParticipationRound(data.round);const state=working(this.#scope,genesis,round);const seen=new Map<string,HistoryRow>();
    let lastClockRevision=0;
    const records=arrayValues(data.records).map(raw=>{
      const row=record(raw,['command','atMs','result'],'participation history');const command=parseParticipationCommand(row.command);
      assertScope(this.#scope,scenarioScope(command.context));
      const clockRevision=command.context.clockRevision;const atMs=revision(row.atMs,'participation time');
      const expectedTime=clockRevision===0?clock.initialNowMs:clock.history[clockRevision-1]?.toTimeMs;
      if(clockRevision<lastClockRevision||expectedTime===undefined||atMs!==expectedTime||seen.has(commandKey(command))) throw new MockStateError('CHECKPOINT_INVALID','Participation history time or identity differs.');
      const result=applyCommand(state,command,atMs);
      if(captureJson(result).canonical!==captureJson(row.result).canonical||captureJson(command).canonical!==captureJson(row.command).canonical) throw new MockStateError('CHECKPOINT_INVALID','Participation evidence differs from replay.');
      const parsed=Object.freeze({command,atMs,result});seen.set(commandKey(command),parsed);lastClockRevision=clockRevision;return parsed;
    });
    if(snapshot.revision!==records.length) throw new MockStateError('CHECKPOINT_INVALID','Participation revision differs from history.');
    return {genesis,clock,round,state,records,seen,snapshot};
  }

  initialize(input: unknown) {
    const round=parseParticipationRound(input);const key=participationKey(this.#scope);
    if(loadSnapshot(this.store,key)) {
      const saved=this.#load();
      if(captureJson(saved.round).canonical!==captureJson(round).canonical) throw new MockStateError('COMMAND_CONFLICT','Participation round configuration is already fixed.');
      return Object.freeze({created:false,state:resultView(saved.state,saved.clock,saved.snapshot.revision,saved.records)});
    }
    const genesis=new StoredAssetGenesis(this.store,this.#scope).read(); const clock=new StoredVirtualClock(this.store,this.#scope).read();
    if(genesis.initialization.initializedAtMs!==clock.initialNowMs) throw new MockStateError('CHECKPOINT_INVALID','Genesis and clock initialization differ.');
    working(this.#scope,genesis,round); // Validate configured asset before a write.
    this.store.compareAndSwap(key,null,{schemaVersion:1,scope:this.#scope,executionKind:'simulated-participation',genesisDigest:genesis.recordDigest,round,records:[]});
    return Object.freeze({created:true,state:this.read()});
  }

  read() { const data=this.#load();return resultView(data.state,data.clock,data.snapshot.revision,data.records); }

  apply(input: unknown) {
    const command=parseParticipationCommand(input);assertScope(this.#scope,scenarioScope(command.context));
    const saved=this.#load();const previous=saved.seen.get(commandKey(command));
    if(previous) {
      if(semantic(previous.command)!==semantic(command)) throw new MockJournalError('IDEMPOTENCY_CONFLICT','Participation identifier has different content.');
      return Object.freeze({applied:false,transaction:saved.state.transactions.get(previous.result.transactionId)!});
    }
    assertCurrentContext(saved.clock.context,command.context);
    const result=applyCommand(saved.state,command,saved.clock.nowMs);
    const history={command,atMs:saved.clock.nowMs,result};
    this.store.compareAndSwap(participationKey(this.#scope),saved.snapshot.revision,{schemaVersion:1,scope:this.#scope,
      executionKind:'simulated-participation',genesisDigest:saved.genesis.recordDigest,round:saved.round,records:[...saved.records,history]});
    return Object.freeze({applied:true,transaction:saved.state.transactions.get(result.transactionId)!});
  }
}
