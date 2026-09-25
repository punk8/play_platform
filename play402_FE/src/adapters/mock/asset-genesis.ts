import { parseScenarioScope, type ScenarioScope } from '../../modules/foundation/context';
import { parseAtoms } from '../../modules/foundation/money';
import { parseSimulatedAsset, simulatedAsset, virtualAccount, type SimulatedAssetRef, type VirtualAccountRef } from '../../modules/foundation/references';
import { decimals, FoundationError, identifier, invalid, record, revision, text } from '../../modules/foundation/validation';
import { arrayValues, assertScope, captureJson } from './values';
import { loadSnapshot, MockStateError, parseSnapshotKey, type SnapshotStore, type StoredSnapshot } from './snapshot-store';

export type AssetInitialization = Readonly<{
  initializationId: string;
  initializedAtMs: number;
  accounts: readonly Readonly<{ accountId: string }>[];
  assets: readonly Readonly<{ assetId: string; symbol: string; decimals: number }>[];
  balances: readonly Readonly<{ accountId: string; assetId: string; amountAtoms: string }>[];
}>;
export type InitialBalance = Readonly<{
  account: VirtualAccountRef; asset: SimulatedAssetRef; amountAtoms: string; sourceInitializationId: string;
}>;
export type AssetGenesisView = Readonly<{
  mode: 'local-mock'; executionKind: 'initial-balances-only'; scope: ScenarioScope; revision: 0; recordDigest: string;
  initialization: Readonly<{ initializationId: string; initializedAtMs: number; inputDigest: string }>;
  accounts: readonly VirtualAccountRef[]; assets: readonly SimulatedAssetRef[]; balances: readonly InitialBalance[];
  totals: readonly Readonly<{ asset: SimulatedAssetRef; amountAtoms: string }>[];
}>;

const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
function unique(ids: readonly string[], field: string) {
  if (new Set(ids).size !== ids.length) invalid(field);
}

/** All values are explicit fixture input. No faucet, default asset, default amount or wallet identity. */
export function parseAssetInitialization(input: unknown): AssetInitialization {
  // Capture first: bounded JSON, no getters/iterators, no caller mutation after an async boundary.
  const data = record(captureJson(input).value, ['initializationId', 'initializedAtMs', 'accounts', 'assets', 'balances'], 'asset initialization');
  const initializationId = identifier(data.initializationId, 'initializationId');
  const initializedAtMs = revision(data.initializedAtMs, 'initializedAtMs');
  const accounts = arrayValues(data.accounts).map(raw => {
    const row = record(raw, ['accountId'], 'virtual account definition');
    return Object.freeze({ accountId: identifier(row.accountId, 'accountId') });
  }).sort((a, b) => compare(a.accountId, b.accountId));
  const assets = arrayValues(data.assets).map(raw => {
    const row = record(raw, ['assetId', 'symbol', 'decimals'], 'simulated asset definition');
    return Object.freeze({ assetId: identifier(row.assetId, 'assetId'), symbol: text(row.symbol, 'symbol'), decimals: decimals(row.decimals) });
  }).sort((a, b) => compare(a.assetId, b.assetId));
  unique(accounts.map(a => a.accountId), 'duplicate account');
  unique(assets.map(a => a.assetId), 'duplicate asset');
  const accountIds = new Set(accounts.map(a => a.accountId));
  const assetIds = new Set(assets.map(a => a.assetId));
  const balances = arrayValues(data.balances).map(raw => {
    const row = record(raw, ['accountId', 'assetId', 'amountAtoms'], 'initial balance');
    const accountId = identifier(row.accountId, 'balance accountId');
    const assetId = identifier(row.assetId, 'balance assetId');
    if (!accountIds.has(accountId) || !assetIds.has(assetId)) invalid('undeclared balance identity');
    return Object.freeze({ accountId, assetId, amountAtoms: parseAtoms(row.amountAtoms).toString() });
  }).sort((a, b) => compare(a.accountId, b.accountId) || compare(a.assetId, b.assetId));
  unique(balances.map(b => JSON.stringify([b.accountId, b.assetId])), 'duplicate balance');
  // No omission-to-zero rule. Explicit zero has its own initialization evidence.
  if (balances.length !== accounts.length * assets.length) invalid('incomplete initial balances');
  return Object.freeze({ initializationId, initializedAtMs, accounts: Object.freeze(accounts), assets: Object.freeze(assets), balances: Object.freeze(balances) });
}

export function assetGenesisKey(scope: ScenarioScope) {
  return parseSnapshotKey({ scope, namespace: 'asset-genesis', recordId: 'initial' });
}

function storedValue(scope: ScenarioScope, initialization: AssetInitialization) {
  return { schemaVersion: 1, scope, executionKind: 'initial-balances-only', initialization };
}

function view(scope: ScenarioScope, snapshot: StoredSnapshot, initial: AssetInitialization): AssetGenesisView {
  const accounts = initial.accounts.map(a => virtualAccount(scope, a.accountId));
  const assets = initial.assets.map(a => simulatedAsset(scope, a));
  const accountMap = new Map(accounts.map(a => [a.accountId, a]));
  const assetMap = new Map(assets.map(a => [a.assetId, a]));
  const totals = new Map(assets.map(a => [a.assetId, BigInt(0)]));
  const balances = initial.balances.map(b => {
    totals.set(b.assetId, totals.get(b.assetId)! + BigInt(b.amountAtoms));
    return Object.freeze({ account: accountMap.get(b.accountId)!, asset: assetMap.get(b.assetId)!,
      amountAtoms: b.amountAtoms, sourceInitializationId: initial.initializationId });
  });
  return Object.freeze({ mode: 'local-mock', executionKind: 'initial-balances-only', scope, revision: 0,
    recordDigest: snapshot.digest,
    initialization: Object.freeze({ initializationId: initial.initializationId, initializedAtMs: initial.initializedAtMs, inputDigest: captureJson(initial).digest }),
    accounts: Object.freeze(accounts), assets: Object.freeze(assets), balances: Object.freeze(balances),
    totals: Object.freeze(assets.map(asset => Object.freeze({ asset, amountAtoms: totals.get(asset.assetId)!.toString() }))) });
}

/** Immutable genesis only. This is not a general balance ledger or a transfer/issuance service. */
export class StoredAssetGenesis {
  readonly #scope: ScenarioScope;
  constructor(private readonly store: SnapshotStore, scope: ScenarioScope) { this.#scope = parseScenarioScope(scope); }

  #decode(snapshot: StoredSnapshot) {
    const data = record(snapshot.value, ['schemaVersion', 'scope', 'executionKind', 'initialization'], 'asset genesis snapshot');
    if (data.schemaVersion !== 1 || data.executionKind !== 'initial-balances-only' || snapshot.revision !== 0) {
      throw new MockStateError('CHECKPOINT_INVALID', 'Unsupported asset initialization record.');
    }
    assertScope(this.#scope, parseScenarioScope(data.scope));
    const initial = parseAssetInitialization(data.initialization);
    if (captureJson(storedValue(this.#scope, initial)).canonical !== captureJson(snapshot.value).canonical) {
      throw new MockStateError('CHECKPOINT_INVALID', 'Asset initialization is not canonical.');
    }
    return { initial, state: view(this.#scope, snapshot, initial) };
  }

  initialize(input: unknown): Readonly<{ created: boolean; state: AssetGenesisView }> {
    const initial = parseAssetInitialization(input);
    const key = assetGenesisKey(this.#scope);
    const saved = loadSnapshot(this.store, key);
    if (saved) {
      const existing = this.#decode(saved);
      if (captureJson(initial).canonical !== captureJson(existing.initial).canonical) {
        throw new MockStateError('COMMAND_CONFLICT', 'Scenario has a different asset initialization.');
      }
      return Object.freeze({ created: false, state: existing.state });
    }
    // A single immutable record is the authority; balances/totals are derived, never separately editable.
    const committed = this.store.compareAndSwap(key, null, storedValue(this.#scope, initial));
    return Object.freeze({ created: true, state: this.#decode(committed).state });
  }

  read(): AssetGenesisView {
    const saved = loadSnapshot(this.store, assetGenesisKey(this.#scope));
    if (!saved) throw new MockStateError('NOT_FOUND', 'Asset scenario has not been initialized.');
    return this.#decode(saved).state;
  }
}

export function parseAssetBalanceQuery(scope: ScenarioScope, input: unknown) {
  const data = record(captureJson(input).value, ['account', 'asset'], 'asset balance query');
  const rawAccount = record(data.account, ['kind', 'scope', 'accountId'], 'balance account');
  if (rawAccount.kind !== 'virtual-account') invalid('balance account kind');
  const account = virtualAccount(parseScenarioScope(rawAccount.scope), rawAccount.accountId);
  const asset = parseSimulatedAsset(data.asset);
  assertScope(scope, account.scope); assertScope(scope, asset.scope);
  return Object.freeze({ account, asset });
}

/** View must come from the trusted decoder above, not an arbitrary browser-provided balance. */
export function balanceFromView(state: AssetGenesisView, input: unknown): InitialBalance {
  const query = parseAssetBalanceQuery(state.scope, input);
  const asset = state.assets.find(a => a.assetId === query.asset.assetId);
  if (!asset || !state.accounts.some(a => a.accountId === query.account.accountId)) {
    throw new MockStateError('NOT_FOUND', 'Account or asset is not registered in this scenario.');
  }
  if (asset.decimals !== query.asset.decimals || asset.symbol !== query.asset.symbol) {
    throw new FoundationError('ASSET_MISMATCH', 'Asset definition differs from the registered asset.');
  }
  const balance = state.balances.find(b => b.account.accountId === query.account.accountId && b.asset.assetId === query.asset.assetId);
  if (!balance) throw new MockStateError('CHECKPOINT_INVALID', 'Registered balance is missing.');
  return balance;
}
