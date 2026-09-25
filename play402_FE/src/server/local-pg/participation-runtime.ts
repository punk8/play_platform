import { parseScenarioScope, type ScenarioScope } from '../../modules/foundation/context';
import { StoredAssetGenesis, assetGenesisKey, parseAssetBalanceQuery } from '../../adapters/mock/asset-genesis';
import { StoredVirtualClock } from '../../adapters/mock/virtual-clock';
import { StoredParticipation, participationKey } from '../../adapters/mock/participation-ledger';
import { participationReadKey } from '../../adapters/mock/participation-read-model';
import { parseParticipationCommand, parseParticipationInitialization } from '../../adapters/mock/participation-values';
import { captureJson, assertScope, parseMockTransaction } from '../../adapters/mock/values';
import { MockStateError, snapshotKeyId } from '../../adapters/mock/snapshot-store';
import { FoundationError } from '../../modules/foundation/validation';
import { PgScenarioStore } from './scenario-store';
import { ScopedSnapshotSession } from './scoped-session';

export function checkParticipationSession(session: ScopedSnapshotSession, scope: ScenarioScope, allowEmpty = false) {
  const rows = session.entries();
  if (allowEmpty && rows.length === 0) return;
  const keys = new Set([assetGenesisKey(scope), {scope,namespace:'clock',recordId:'default'},participationKey(scope)].map(snapshotKeyId));
  const optionalReadKey = snapshotKeyId(participationReadKey(scope));
  const present = new Set(rows.map(row => snapshotKeyId(row.key)));
  if ([...keys].some(key => !present.has(key)) || rows.some(row => !keys.has(snapshotKeyId(row.key)) && snapshotKeyId(row.key) !== optionalReadKey)) {
    throw new MockStateError('CHECKPOINT_INVALID','Participation scenario is incomplete or belongs to another runtime.');
  }
}

/** Trusted local testing controller only. No wallet, HTTP, withdrawal or alternative payment path. */
export class PersistentParticipationRuntime {
  constructor(private readonly store: PgScenarioStore) {}

  async initialize(inputScope: ScenarioScope, input: unknown) {
    const scope=parseScenarioScope(inputScope); const initial=parseParticipationInitialization(input);
    return this.store.mutate(scope,session=>{
      checkParticipationSession(session,scope,true);
      const fresh=session.entries().length===0;
      if(!fresh) new StoredParticipation(session,scope).read(); // Never repair partial or corrupt old data implicitly.
      new StoredAssetGenesis(session,scope).initialize(initial.assets);
      if(fresh) new StoredVirtualClock(session,scope).initialize(initial.assets.initializedAtMs);
      const result=new StoredParticipation(session,scope).initialize(initial.round);
      checkParticipationSession(session,scope);return result;
    });
  }

  async inspect(inputScope: ScenarioScope) {
    const scope=parseScenarioScope(inputScope);const rows=await this.store.read(scope);
    if(!rows.length) throw new MockStateError('NOT_FOUND','Participation scenario is not initialized.');
    const session=new ScopedSnapshotSession(scope,rows);
    try {checkParticipationSession(session,scope);return new StoredParticipation(session,scope).read();}
    finally {session.close();}
  }

  async apply(inputScope: ScenarioScope,input: unknown) {
    const scope=parseScenarioScope(inputScope);const command=parseParticipationCommand(input);
    return this.store.mutate(scope,session=>{
      checkParticipationSession(session,scope);const ledger=new StoredParticipation(session,scope);
      const result=ledger.apply(command);ledger.read();return result;
    });
  }

  async advanceClock(inputScope: ScenarioScope,input: unknown) {
    const scope=parseScenarioScope(inputScope);const command=captureJson(input).value;
    return this.store.mutate(scope,session=>{
      checkParticipationSession(session,scope);const ledger=new StoredParticipation(session,scope);ledger.read();
      const clock=new StoredVirtualClock(session,scope).advance(command);ledger.read();return clock;
    });
  }

  async transaction(inputScope: ScenarioScope,input: unknown) {
    const scope=parseScenarioScope(inputScope);const transaction=parseMockTransaction(captureJson(input).value);assertScope(scope,transaction.scope);
    const saved=(await this.inspect(scope)).transactions.find(tx=>tx.ref.id===transaction.id);
    if(!saved) throw new MockStateError('NOT_FOUND','Participation transaction is missing.');return saved;
  }

  async balance(inputScope: ScenarioScope,input: unknown) {
    const scope=parseScenarioScope(inputScope);const query=parseAssetBalanceQuery(scope,input);
    const balance=(await this.inspect(scope)).balances.find(row=>row.account.accountId===query.account.accountId&&row.asset.assetId===query.asset.assetId);
    if(!balance) throw new MockStateError('NOT_FOUND','Participation account or asset is not initialized.');
    if(balance.asset.decimals!==query.asset.decimals||balance.asset.symbol!==query.asset.symbol) throw new FoundationError('ASSET_MISMATCH','Participation asset definition differs.');
    return balance;
  }
}
