import { createHash } from 'node:crypto';

export const clone = value => structuredClone(value);
export function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}
export const digest = (value, prefix = '') => createHash('sha256').update(prefix + canonical(value), 'utf8').digest('hex');

export function roundConfig() {
  return {
    realmId: 'round-freeze-realm', executionProfile: 'freeze-only-awaiting-provider',
    scope: { mode: 'local-mock', environmentId: 'unit-tests', schemaVersion: 1,
      scenarioId: 'round-freeze-fixture', scenarioRevision: 0 },
    initialization: {
      assets: { initializationId: 'round-freeze-initial', initializedAtMs: 1000,
        accounts: [{ accountId: 'alice' }, { accountId: 'bob' }],
        assets: [{ assetId: 'test-u', symbol: 'TEST-U', decimals: 6 }],
        balances: [{ accountId: 'alice', assetId: 'test-u', amountAtoms: '100000000' },
          { accountId: 'bob', assetId: 'test-u', amountAtoms: '100000000' }] },
      round: { roundId: 'round-one', ruleVersion: 'entry-v1', assetId: 'test-u',
        opensAtMs: 1500, closesAtMs: 2000,
        limits: { perPurchaseTickets: '100', perAccountTickets: '100', roundTickets: '100' } },
    },
    limits: { maxStateBytes: 65536 },
  };
}

export function normalizedConfig(config) {
  const result = clone(config);
  const compare = (left, right) => left < right ? -1 : left > right ? 1 : 0;
  const assets = result.initialization.assets;
  assets.accounts.sort((left, right) => compare(left.accountId, right.accountId));
  assets.assets.sort((left, right) => compare(left.assetId, right.assetId));
  assets.balances.sort((left, right) => compare(left.accountId, right.accountId) || compare(left.assetId, right.assetId));
  return result;
}

export function expectedTransactionId(scope, accountId, requestId) {
  const scopeKey = JSON.stringify([scope.mode, scope.schemaVersion, scope.environmentId, scope.scenarioId, scope.scenarioRevision]);
  return `local-entry-${createHash('sha256').update(JSON.stringify([scopeKey, accountId, requestId])).digest('hex')}`;
}

export function expectedGenesisDigest(config) {
  const normalized = normalizedConfig(config);
  const key = { scope: normalized.scope, namespace: 'asset-genesis', recordId: 'initial' };
  const value = { schemaVersion: 1, scope: normalized.scope, executionKind: 'initial-balances-only',
    initialization: normalized.initialization.assets };
  return digest({ schemaVersion: 1, key, revision: 0, valueDigest: digest(value) });
}

export function roundHarness(Constructor, config = roundConfig()) {
  const fixture = new Constructor(config);
  const scope = clone(config.scope);
  const round = clone(config.initialization.round);
  const asset = { kind: 'asset', scope, origin: 'simulated',
    ...clone(config.initialization.assets.assets.find(item => item.assetId === round.assetId)) };
  const context = () => fixture.inspect().participation.clock.context;
  const account = accountId => ({ kind: 'virtual-account', scope, accountId });
  const clockCommand = (toTimeMs, commandId = `clock-${toTimeMs}`, inputContext = context()) => ({
    commandId, context: inputContext, actor: account('alice'), toTimeMs, reasonCode: 'fixture-step',
  });
  const submit = (requestId = 'one', ticketCount = '2', accountId = 'alice', inputContext = context()) => ({
    type: 'submit', context: inputContext, requestId, actor: account(accountId),
    round: { kind: 'round', scope, roundId: round.roundId, ruleVersion: round.ruleVersion }, asset, ticketCount,
  });
  const approve = (transaction, commandId = `approve-${transaction.requestId}`, inputContext = context()) => ({
    type: 'decide', context: inputContext, commandId, actor: transaction.actor,
    transaction: transaction.ref, decision: 'approve', amountAtoms: transaction.amountAtoms,
  });
  const execute = (transaction, commandId = `execute-${transaction.requestId}`, inputContext = context()) => ({
    type: 'execute', context: inputContext, commandId, transaction: transaction.ref,
  });
  const advance = (time, id) => fixture.advanceClock(clockCommand(time, id));
  const buy = (id = 'one', count = '2', owner = 'alice') => {
    const transaction = fixture.applyParticipation(submit(id, count, owner)).transaction;
    fixture.applyParticipation(approve(transaction));
    return fixture.applyParticipation(execute(transaction)).transaction;
  };
  const freezeCommand = (commandId = 'freeze-one', inputContext = context()) => ({ commandId, context: inputContext });
  return { fixture, config, scope, asset, context, account, clockCommand, submit, approve, execute, advance, buy, freezeCommand };
}

export function expectedThreeBatchRoster(scope) {
  return { unitPriceAtoms: '1000000', totalTickets: '6', totalAmountAtoms: '6000000',
    entries: [
      ['alice', 'a', '2', '2000000', '1', '2'],
      ['bob', 'b', '3', '3000000', '3', '5'],
      ['alice', 'c', '1', '1000000', '6', '6'],
    ].map(([accountId, requestId, ticketCount, amountAtoms, firstTicket, lastTicket]) => ({
      transactionId: expectedTransactionId(scope, accountId, requestId), accountId,
      roundId: 'round-one', ruleVersion: 'entry-v1', assetId: 'test-u',
      ticketCount, amountAtoms, firstTicket, lastTicket, recordedAtMs: 1500,
    })) };
}

export function threeBatchRound(Constructor, config = roundConfig()) {
  const harness = roundHarness(Constructor, config);
  harness.advance(1500); harness.buy('a', '2'); harness.buy('b', '3', 'bob'); harness.buy('c', '1'); harness.advance(2000);
  return harness;
}

export function assertDeepFrozen(assert, value) {
  if (value === null || typeof value !== 'object') return;
  assert.equal(Object.isFrozen(value), true);
  for (const child of Object.values(value)) assertDeepFrozen(assert, child);
}
