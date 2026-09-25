import assert from 'node:assert/strict';
import test from 'node:test';
import { StoredParticipation, participationKey } from '../src/adapters/mock/participation-ledger.ts';
import { parseParticipationInitialization } from '../src/adapters/mock/participation-values.ts';
import { MemorySnapshotStore } from '../src/adapters/mock/snapshot-store.ts';
import { captureJson } from '../src/adapters/mock/values.ts';
import { virtualAccount, simulatedAsset } from '../src/modules/foundation/references.ts';
import { participationHarness, participationScope, participationInitialization, submitCommand, approveCommand, executeCommand } from './participation-fixtures.mjs';

test('one participation requires exact approval and atomically debits, credits vault and records tickets', () => {
  const h = participationHarness(); const initial = h.ledger.read();
  const tx = h.ledger.apply(submitCommand(h.scope)).transaction;
  assert.equal(tx.status, 'awaiting-confirmation'); assert.equal(tx.amountAtoms, '2000000');
  assert.deepEqual(h.ledger.read().balances, initial.balances);
  assert.throws(() => h.ledger.apply(executeCommand(h.scope, tx)), { code: 'INVALID_TRANSITION' });
  assert.throws(() => h.ledger.apply({ ...approveCommand(h.scope, tx), amountAtoms: '3000000' }), { code: 'INVALID_INPUT' });
  h.ledger.apply(approveCommand(h.scope, tx));
  assert.equal(h.ledger.read().vault.amountAtoms, '0');
  const result = h.ledger.apply(executeCommand(h.scope, tx)).transaction;
  const state = h.ledger.read();
  assert.equal(result.status, 'confirmed'); assert.equal(result.receipt.firstTicket, '1'); assert.equal(result.receipt.lastTicket, '2');
  assert.equal(state.balances.find(b => b.account.accountId === 'alice' && b.asset.assetId === 'test-u').amountAtoms, '8000000');
  assert.equal(state.vault.amountAtoms, '2000000'); assert.equal(state.round.totalTickets, '2');
  assert.equal(state.entries.length, 1); assert.equal(state.events.length, 1);
  assert.equal(state.events[0].eventType, 'local.participation-recorded');
  assert.equal(state.entries[0].transactionId, tx.ref.id);
  assert.equal(state.reconciliation.every(row => row.balanced), true);
});

test('multiple accounts and additional purchases get contiguous ranges starting at one', () => {
  const h = participationHarness(); h.buy('a', '2'); h.buy('b', '3', 'bob'); h.buy('c', '1');
  const state = h.ledger.read();
  assert.deepEqual(state.entries.map(e => [e.accountId, e.firstTicket, e.lastTicket]), [['alice','1','2'],['bob','3','5'],['alice','6','6']]);
  assert.equal(state.vault.amountAtoms, '6000000'); assert.equal(state.round.totalTickets, '6');
  assert.equal(state.balances.find(b => b.account.accountId === 'alice' && b.asset.assetId === 'other').amountAtoms, '1234567890123456789');
});

test('identical request, approval and execution retries return latest transaction without another write', () => {
  const h = participationHarness(); const sub = submitCommand(h.scope);
  const tx = h.ledger.apply(sub).transaction; const approval = approveCommand(h.scope, tx); const execution = executeCommand(h.scope, tx);
  h.ledger.apply(approval); h.ledger.apply(execution); h.advance(2000);
  const before = h.store.checkpoints(h.scope);
  for (const command of [sub, approval, execution, { ...sub, context: h.clock.read().context }]) {
    const result = h.ledger.apply(command); assert.equal(result.applied, false); assert.equal(result.transaction.status, 'confirmed');
  }
  assert.deepEqual(h.store.checkpoints(h.scope), before); assert.equal(h.ledger.read().entries.length, 1);
});

test('reused request or command identifiers with changed contents conflict without mutation', () => {
  const h = participationHarness(); const tx = h.ledger.apply(submitCommand(h.scope)).transaction;
  const before = h.store.checkpoints(h.scope);
  assert.throws(() => h.ledger.apply(submitCommand(h.scope, 'buy-one', '3')), { code: 'IDEMPOTENCY_CONFLICT' });
  assert.deepEqual(h.store.checkpoints(h.scope), before);
  h.ledger.apply(approveCommand(h.scope, tx)); const approved = h.store.checkpoints(h.scope);
  assert.throws(() => h.ledger.apply({ ...approveCommand(h.scope, tx), amountAtoms: '1' }), { code: 'IDEMPOTENCY_CONFLICT' });
  assert.throws(() => h.ledger.apply(executeCommand(h.scope, tx, 'approve-one')), { code: 'IDEMPOTENCY_CONFLICT' });
  assert.deepEqual(h.store.checkpoints(h.scope), approved);
});

test('rejecting a purchase leaves no debit, vault credit, receipt or tickets and cannot later approve', () => {
  const h = participationHarness(); const tx = h.ledger.apply(submitCommand(h.scope)).transaction;
  const reject = { type: 'decide', context: h.clock.read().context, commandId: 'reject', actor: tx.actor, transaction: tx.ref, decision: 'reject' };
  assert.equal(h.ledger.apply(reject).transaction.status, 'rejected');
  assert.throws(() => h.ledger.apply(approveCommand(h.scope, tx)), { code: 'INVALID_TRANSITION' });
  assert.throws(() => h.ledger.apply(executeCommand(h.scope, tx)), { code: 'INVALID_TRANSITION' });
  const state = h.ledger.read(); assert.equal(state.vault.amountAtoms, '0'); assert.equal(state.entries.length, 0);
  assert.equal(state.transactions[0].receipt, undefined);
});

test('one approval cannot authorize another account, transaction, amount or unlimited spending', () => {
  const h = participationHarness(); const tx = h.ledger.apply(submitCommand(h.scope)).transaction;
  assert.throws(() => h.ledger.apply({ ...approveCommand(h.scope, tx), actor: virtualAccount(h.scope, 'bob') }), { code: 'INVALID_INPUT' });
  assert.throws(() => h.ledger.apply({ ...approveCommand(h.scope, tx), amountAtoms: 'unlimited' }), { code: 'INVALID_INPUT' });
  h.ledger.apply(approveCommand(h.scope, tx));
  const other = h.ledger.apply(submitCommand(h.scope, 'other')).transaction;
  assert.throws(() => h.ledger.apply(executeCommand(h.scope, other, 'execute-other')), { code: 'INVALID_TRANSITION' });
  assert.equal(h.ledger.read().vault.amountAtoms, '0');
});

test('execution at the exact cutoff fails despite an earlier approval and never buys another round', () => {
  const h = participationHarness(); const tx = h.ledger.apply(submitCommand(h.scope)).transaction;
  h.ledger.apply(approveCommand(h.scope, tx)); h.advance(2000);
  const result = h.ledger.apply(executeCommand(h.scope, tx, 'late', 1)).transaction;
  assert.equal(result.status, 'failed'); assert.equal(result.receipt.reason, 'ROUND_CLOSED');
  assert.equal(h.ledger.read().entries.length, 0); assert.equal(h.ledger.read().vault.amountAtoms, '0');
  assert.equal(h.ledger.read().round.status, 'closed');
});

test('not-yet-open execution fails and the exact opening time is allowed with a new request', () => {
  const input = participationInitialization(); input.round.opensAtMs = 1500; const h = participationHarness(input);
  assert.equal(h.buy('early').receipt.reason, 'ROUND_NOT_OPEN'); h.advance(1500);
  assert.equal(h.buy('on-time').status, 'confirmed'); assert.equal(h.ledger.read().round.totalTickets, '2');
});

test('the last millisecond before cutoff is valid', () => {
  const h = participationHarness(); h.advance(1999); assert.equal(h.buy().status, 'confirmed');
});

test('insufficient balance fails without partial funds, tickets or an event', () => {
  const input = participationInitialization(); input.assets.balances[0].amountAtoms = '1999999';
  const h = participationHarness(input); const before = h.ledger.read().balances;
  assert.equal(h.buy().receipt.reason, 'INSUFFICIENT_BALANCE');
  const after = h.ledger.read(); assert.deepEqual(after.balances, before); assert.equal(after.vault.amountAtoms, '0');
  assert.deepEqual(after.entries, []); assert.deepEqual(after.events, []);
});

test('per-purchase, per-account and whole-round explicit limits are enforced at execution', () => {
  for (const [limit, reason] of [['perPurchaseTickets','PURCHASE_LIMIT'],['perAccountTickets','ACCOUNT_LIMIT'],['roundTickets','ROUND_LIMIT']]) {
    const input = participationInitialization(); input.round.limits[limit] = '1'; const h = participationHarness(input);
    assert.equal(h.buy().receipt.reason, reason); assert.equal(h.ledger.read().round.totalTickets, '0');
  }
  const input = participationInitialization(); input.round.limits.perAccountTickets = '3'; const h = participationHarness(input);
  h.buy('one'); assert.equal(h.buy('two').receipt.reason, 'ACCOUNT_LIMIT'); assert.equal(h.buy('three','2','bob').status, 'confirmed');
});

test('pending approved requests reserve neither balance nor ticket capacity; execution rechecks both', () => {
  const input = participationInitialization(); input.assets.balances[0].amountAtoms = '3000000'; const h = participationHarness(input);
  const txs = ['a','b'].map(id => h.ledger.apply(submitCommand(h.scope,id)).transaction);
  txs.forEach((tx,i) => h.ledger.apply(approveCommand(h.scope,tx,`approve-${i}`)));
  assert.equal(h.ledger.read().round.totalTickets, '0');
  assert.equal(h.ledger.apply(executeCommand(h.scope,txs[0],'execute-a')).transaction.status, 'confirmed');
  assert.equal(h.ledger.apply(executeCommand(h.scope,txs[1],'execute-b')).transaction.receipt.reason, 'INSUFFICIENT_BALANCE');
});

test('a failed terminal request cannot be re-executed into success after time changes', () => {
  const input = participationInitialization(); input.round.opensAtMs = 1500; const h = participationHarness(input);
  const failed = h.buy('early'); h.advance(1500);
  assert.equal(h.ledger.apply(executeCommand(h.scope,failed,'execute-early',1)).transaction.status,'failed');
  assert.throws(() => h.ledger.apply(executeCommand(h.scope,failed,'new-execute',1)), { code: 'INVALID_TRANSITION' });
});

test('wrong scope, rule, round, asset identity and precision cannot become a purchase', () => {
  const h = participationHarness(); const base = submitCommand(h.scope); const before = h.store.checkpoints(h.scope);
  const inputs = [{ ...base, context: { ...base.context, scenarioId: 'foreign' } },
    { ...base, actor: virtualAccount(participationScope('foreign'),'alice') },
    { ...base, round: { ...base.round, ruleVersion: 'wrong' } }, { ...base, round: { ...base.round, roundId: 'next' } },
    { ...base, asset: simulatedAsset(h.scope,participationInitialization().assets.assets[1]) },
    { ...base, asset: { ...base.asset, decimals: 18 } }, { ...base, actor: virtualAccount(h.scope,'unknown') }];
  for (const input of inputs) assert.throws(() => h.ledger.apply(input));
  assert.deepEqual(h.store.checkpoints(h.scope), before);
});

test('stale context is rejected for a new action while a saved retry remains read-only', () => {
  const h = participationHarness(); h.buy(); h.advance(1500);
  assert.throws(() => h.ledger.apply(submitCommand(h.scope,'new')), { code: 'CONTEXT_MISMATCH' });
  assert.equal(h.ledger.read().round.totalTickets,'2');
});

test('ticket input rejects nonpositive, fractional, coerced and ambiguous quantities', () => {
  const h = participationHarness();
  for (const count of ['0','-1','1.1',1,'01','1e6','',null]) assert.throws(() => h.ledger.apply(submitCommand(h.scope,'bad',count)), { code: 'INVALID_INPUT' });
  assert.equal(h.ledger.read().transactions.length,0);
});

test('one whole configured asset unit per ticket is exact for 0, 6 and 18 decimals and huge ticket ranges', () => {
  for (const precision of [0,6,18]) {
    const input = participationInitialization(); input.assets.assets[0].decimals = precision;
    const count = '9007199254740993'; const amount = (BigInt(count) * 10n ** BigInt(precision)).toString();
    input.assets.balances[0].amountAtoms = amount;
    input.round.limits = { perPurchaseTickets: count, perAccountTickets: count, roundTickets: count };
    const h = participationHarness(input); const command = { ...submitCommand(h.scope,'big',count), asset: simulatedAsset(h.scope,input.assets.assets[0]) };
    const tx = h.ledger.apply(command).transaction; assert.equal(tx.amountAtoms,amount);
    h.ledger.apply(approveCommand(h.scope,tx)); const result = h.ledger.apply(executeCommand(h.scope,tx)).transaction;
    assert.equal(result.receipt.lastTicket,count); assert.equal(h.ledger.read().vault.amountAtoms,amount);
    assert.equal(h.ledger.read().entries.length,1);
  }
});

test('round configuration requires explicit time and limits, no price override or real-network fields', () => {
  for (const change of [x => delete x.round.limits, x => delete x.round.opensAtMs, x => x.round.closesAtMs=1000,
    x => x.round.limits.roundTickets='0', x => x.round.unitPriceAtoms='1', x => x.round.chainId=1]) {
    const input = participationInitialization(); change(input); assert.throws(() => parseParticipationInitialization(input), { code:'INVALID_INPUT' });
  }
});

test('saved outcomes are immutable, and caller mutation cannot alter intent or returned money', () => {
  const h = participationHarness(); const command=structuredClone(submitCommand(h.scope)); const tx=h.ledger.apply(command).transaction;
  command.ticketCount='9'; assert.throws(() => tx.amountAtoms='1',TypeError);
  const state=h.ledger.read(); assert.throws(() => state.balances[0].amountAtoms='1',TypeError);
  assert.equal(state.transactions[0].ticketCount,'2');
});

test('getters, hidden fields and client-supplied success evidence cannot execute or alter state', () => {
  const h=participationHarness(); let calls=0; const input=submitCommand(h.scope);
  Object.defineProperty(input,'ticketCount',{get(){calls++;return '1';},enumerable:true});
  assert.throws(() => h.ledger.apply(input)); assert.equal(calls,0);
  assert.throws(() => h.ledger.apply({...submitCommand(h.scope),receipt:{outcome:'confirmed'}}));
  assert.equal(h.ledger.read().transactions.length,0);
});

test('interrupted execution commit leaves the approved intent and all balances unchanged', () => {
  const h=participationHarness(); const tx=h.ledger.apply(submitCommand(h.scope)).transaction; h.ledger.apply(approveCommand(h.scope,tx));
  const before=h.store.checkpoints(h.scope); h.store.interruptNextCommit();
  assert.throws(() => h.ledger.apply(executeCommand(h.scope,tx)),{code:'COMMIT_INTERRUPTED'});
  assert.deepEqual(h.store.checkpoints(h.scope),before);
  assert.equal(h.ledger.apply(executeCommand(h.scope,tx)).transaction.status,'confirmed');
});

test('new memory instance reconstructs original approval, receipt, ranges, balances and reconciliation', () => {
  const h=participationHarness();h.buy();h.advance(2000);const before=h.ledger.read();
  const restored=new StoredParticipation(new MemorySnapshotStore(JSON.parse(JSON.stringify(h.store.checkpoints(h.scope)))),h.scope);
  assert.deepEqual(restored.read(),before); assert.equal(restored.initialize(participationInitialization().round).created,false);
});

test('changed stored receipt, history time, revision or genesis binding is rejected despite valid checksum', () => {
  for(const change of [x=>x.value.records[2].result.receipt.amountAtoms='1',x=>x.value.records[2].atMs=999,
    x=>x.revision=2,x=>x.value.genesisDigest='wrong',x=>x.value.records[2].result.receipt.firstTicket='2']) {
    const h=participationHarness();h.buy();const checkpoints=structuredClone(h.store.checkpoints(h.scope));
    const raw=checkpoints.find(x=>x.key.namespace==='participation');change(raw);
    raw.digest=captureJson({schemaVersion:1,key:raw.key,revision:raw.revision,valueDigest:captureJson(raw.value).digest}).digest;
    const restored=new StoredParticipation(new MemorySnapshotStore(checkpoints),h.scope);assert.throws(()=>restored.read());
  }
  assert.equal(participationKey(participationScope()).recordId,'default');
});

test('review: exact limits and exact remaining balance succeed, and the next purchase cannot consume beyond them',()=>{
  const input=participationInitialization();input.round.limits={perPurchaseTickets:'10',perAccountTickets:'10',roundTickets:'10'};
  const h=participationHarness(input);assert.equal(h.buy('all','10').status,'confirmed');
  const state=h.ledger.read();assert.equal(state.round.totalTickets,'10');assert.equal(state.vault.amountAtoms,'10000000');
  assert.equal(state.balances.find(b=>b.account.accountId==='alice'&&b.asset.assetId==='test-u').amountAtoms,'0');
  assert.equal(h.buy('extra','1','bob').receipt.reason,'ROUND_LIMIT');
});

test('review: repeated initialization after purchases and clock advancement cannot reset anything',()=>{
  const h=participationHarness();h.buy();h.advance(2000);const before=h.store.checkpoints(h.scope);
  assert.equal(h.ledger.initialize(participationInitialization().round).created,false);
  assert.deepEqual(h.store.checkpoints(h.scope),before);
  assert.throws(()=>h.ledger.initialize({...participationInitialization().round,closesAtMs:3000}),{code:'COMMAND_CONFLICT'});
});

test('review: duplicate execution history and approval by another account are rejected on replay',()=>{
  for(const change of [raw=>{raw.value.records.push(structuredClone(raw.value.records[2]));raw.revision++;},raw=>{raw.value.records[1].command.actor.accountId='bob';}]){
    const h=participationHarness();h.buy();const saved=structuredClone(h.store.checkpoints(h.scope));const raw=saved.find(r=>r.key.namespace==='participation');change(raw);
    raw.digest=captureJson({schemaVersion:1,key:raw.key,revision:raw.revision,valueDigest:captureJson(raw.value).digest}).digest;
    assert.throws(()=>new StoredParticipation(new MemorySnapshotStore(saved),h.scope).read());
  }
});
