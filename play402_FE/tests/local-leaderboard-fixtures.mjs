import { participationInitialization, participationHarness } from './participation-fixtures.mjs';
import { StoredParticipationReadModel } from '../src/adapters/mock/participation-read-model.ts';

export function boardInitialization() {
  const input = participationInitialization();
  for (const accountId of ['carol', 'zero']) {
    input.assets.accounts.push({ accountId });
    for (const assetId of ['test-u', 'other']) input.assets.balances.push({ accountId, assetId, amountAtoms: '10000000' });
  }
  return input;
}
export function boardHarness(populate = true, initial = boardInitialization()) {
  const h = participationHarness(initial), model = new StoredParticipationReadModel(h.store, h.scope);
  if (populate) { h.buy('bob-first', '3', 'bob'); h.buy('alice-one', '1'); h.buy('carol', '1', 'carol'); h.buy('alice-two', '2'); }
  model.sync();
  const source = h.ledger.read();
  const binding = { scope: h.scope, round: source.vault.round, asset: source.vault.asset };
  return { ...h, model, binding };
}
