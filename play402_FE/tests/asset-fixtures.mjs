import { parseScenarioScope } from '../src/modules/foundation/context.ts';

export const assetScope = (scenarioId = 'asset-unit', extra = {}) => parseScenarioScope({
  mode: 'local-mock', schemaVersion: 1, environmentId: 'asset-tests', scenarioId, scenarioRevision: 0, ...extra,
});
// Explicit technical vectors, not a chosen stablecoin, faucet amount or PLAY supply.
export const assetInitialization = () => ({
  initializationId: 'initial-one', initializedAtMs: 1000,
  accounts: [{ accountId: 'alice' }, { accountId: 'bob' }],
  assets: [{ assetId: 'six', symbol: 'TEST', decimals: 6 }, { assetId: 'eighteen', symbol: 'TEST', decimals: 18 }],
  balances: [
    { accountId: 'alice', assetId: 'six', amountAtoms: '1234567' },
    { accountId: 'bob', assetId: 'six', amountAtoms: '0' },
    { accountId: 'alice', assetId: 'eighteen', amountAtoms: '9007199254740993123456789' },
    { accountId: 'bob', assetId: 'eighteen', amountAtoms: '11' },
  ],
});
