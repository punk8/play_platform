import { parseScenarioScope, type ScenarioScope } from '../../modules/foundation/context';
import { StoredAssetGenesis, assetGenesisKey, balanceFromView, parseAssetBalanceQuery, parseAssetInitialization } from '../../adapters/mock/asset-genesis';
import { MockStateError, snapshotKeyId } from '../../adapters/mock/snapshot-store';
import { PgScenarioStore } from './scenario-store';
import { ScopedSnapshotSession } from './scoped-session';

function ledger(session: ScopedSnapshotSession, scope: ScenarioScope) {
  const entries = session.entries();
  const expected = snapshotKeyId(assetGenesisKey(scope));
  if (entries.length > 1 || entries.some(row => snapshotKeyId(row.key) !== expected)) {
    throw new MockStateError('CHECKPOINT_INVALID', 'Scenario contains another runtime or unsupported asset records.');
  }
  return new StoredAssetGenesis(session, scope);
}

/** Trusted local controller. Separate scenarios from the no-funds marker runtime; no HTTP or wallet. */
export class PersistentAssetRuntime {
  constructor(private readonly store: PgScenarioStore) {}

  async initialize(inputScope: ScenarioScope, input: unknown) {
    const scope = parseScenarioScope(inputScope);
    const initial = parseAssetInitialization(input); // Detach before lock acquisition / async database work.
    return this.store.mutate(scope, session => ledger(session, scope).initialize(initial));
  }

  async inspect(inputScope: ScenarioScope) {
    const scope = parseScenarioScope(inputScope);
    const session = new ScopedSnapshotSession(scope, await this.store.read(scope));
    try { return ledger(session, scope).read(); }
    finally { session.close(); }
  }

  async balance(inputScope: ScenarioScope, input: unknown) {
    const scope = parseScenarioScope(inputScope);
    const query = parseAssetBalanceQuery(scope, input); // Detach before the read as well.
    return balanceFromView(await this.inspect(scope), query);
  }
}
