import { parseScenarioScope, scenarioKey, type ScenarioScope } from './context';
import { decimals, identifier, invalid, record, text } from './validation';

export type VirtualAccountRef = Readonly<{ kind: 'virtual-account'; scope: ScenarioScope; accountId: string }>;
export type SimulatedAssetRef = Readonly<{
  kind: 'asset'; scope: ScenarioScope; assetId: string;
  symbol: string; decimals: number; origin: 'simulated';
}>;
export type LocalRoundRef = Readonly<{ kind: 'round'; scope: ScenarioScope; roundId: string; ruleVersion: string }>;
export type MockTransactionRef = Readonly<{ kind: 'mock-transaction'; scope: ScenarioScope; id: string }>;
export type LocalReference = VirtualAccountRef | SimulatedAssetRef | LocalRoundRef | MockTransactionRef;

export function virtualAccount(scope: ScenarioScope, accountId: unknown): VirtualAccountRef {
  return Object.freeze({ kind: 'virtual-account', scope: parseScenarioScope(scope), accountId: identifier(accountId, 'accountId') });
}

export function simulatedAsset(scope: ScenarioScope, definition: unknown): SimulatedAssetRef {
  const data = record(definition, ['assetId', 'symbol', 'decimals'], 'asset definition');
  return Object.freeze({
    kind: 'asset', scope: parseScenarioScope(scope), origin: 'simulated',
    assetId: identifier(data.assetId, 'assetId'), symbol: text(data.symbol, 'symbol'), decimals: decimals(data.decimals),
  });
}

export function parseSimulatedAsset(value: unknown): SimulatedAssetRef {
  const data = record(value, ['kind', 'scope', 'assetId', 'symbol', 'decimals', 'origin'], 'simulated asset');
  if (data.kind !== 'asset' || data.origin !== 'simulated') return invalid('simulated asset');
  return simulatedAsset(parseScenarioScope(data.scope), { assetId: data.assetId, symbol: data.symbol, decimals: data.decimals });
}

export function localRound(scope: ScenarioScope, roundId: unknown, ruleVersion: unknown): LocalRoundRef {
  return Object.freeze({
    kind: 'round', scope: parseScenarioScope(scope),
    roundId: identifier(roundId, 'roundId'), ruleVersion: identifier(ruleVersion, 'ruleVersion'),
  });
}

export function mockTransaction(scope: ScenarioScope, id: unknown): MockTransactionRef {
  return Object.freeze({ kind: 'mock-transaction', scope: parseScenarioScope(scope), id: identifier(id, 'transactionId') });
}

/** A storage/query identity, never a URL, verified wallet address or chain hash. */
export function referenceKey(value: LocalReference): string {
  // Revalidate at runtime: callers may be JavaScript or deserialized input.
  const data = record(value, ['kind', 'scope', 'accountId', 'assetId', 'symbol', 'decimals', 'origin', 'roundId', 'ruleVersion', 'id'], 'reference');
  const scope = parseScenarioScope(data.scope);
  const prefix = scenarioKey(scope);
  switch (data.kind) {
    case 'virtual-account':
      record(value, ['kind', 'scope', 'accountId'], 'account reference');
      return JSON.stringify([prefix, data.kind, virtualAccount(scope, data.accountId).accountId]);
    case 'asset': {
      const asset = parseSimulatedAsset(value);
      return JSON.stringify([prefix, asset.kind, asset.origin, asset.assetId]);
    }
    case 'round': {
      record(value, ['kind', 'scope', 'roundId', 'ruleVersion'], 'round reference');
      const round = localRound(scope, data.roundId, data.ruleVersion);
      return JSON.stringify([prefix, round.kind, round.roundId, round.ruleVersion]);
    }
    case 'mock-transaction':
      record(value, ['kind', 'scope', 'id'], 'transaction reference');
      return JSON.stringify([prefix, data.kind, mockTransaction(scope, data.id).id]);
    default:
      return invalid('reference kind');
  }
}
