import assert from 'node:assert/strict';
import test from 'node:test';
import { participationHarness, submitCommand, approveCommand } from './participation-fixtures.mjs';
import { StoredParticipationReadModel, participationReadKey } from '../src/adapters/mock/participation-read-model.ts';
import { MemorySnapshotStore } from '../src/adapters/mock/snapshot-store.ts';
import { captureJson } from '../src/adapters/mock/values.ts';

const harness=()=>{const h=participationHarness();return {...h,model:new StoredParticipationReadModel(h.store,h.scope)};};
const sourceRows=h=>h.store.checkpoints(h.scope).filter(row=>row.key.namespace!=='participation-read-model');
function resign(row){row.digest=captureJson({schemaVersion:1,key:row.key,revision:row.revision,valueDigest:captureJson(row.value).digest}).digest;return row;}

test('read model is absent until explicit sync and does not alter the three source records',()=>{
  const h=harness(),before=sourceRows(h);assert.equal(h.model.read(),null);
  const first=h.model.sync();assert.equal(first.applied,true);assert.equal(first.view.revision,0);
  assert.equal(first.view.data.round.totalTickets,'0');assert.equal(first.view.data.round.participantCount,0);
  assert.deepEqual(sourceRows(h),before);assert.equal(h.store.checkpoints(h.scope).length,4);
});
test('sync projects only successful entries and exact round totals across accounts',()=>{
  const h=harness();h.buy('a','2');h.buy('b','3','bob');h.buy('c','1');
  const before=sourceRows(h),view=h.model.sync().view;
  assert.equal(view.data.round.totalTickets,'6');assert.equal(view.data.round.participationAmountAtoms,'6000000');
  assert.equal(view.data.round.participantCount,2);assert.equal(view.data.round.successfulPurchases,3);
  assert.deepEqual(view.data.entries.map(e=>[e.accountId,e.firstTicket,e.lastTicket]),[['alice','1','2'],['bob','3','5'],['alice','6','6']]);
  assert.deepEqual(sourceRows(h),before);
});
test('identical sync is a no-op with unchanged revision and stored data',()=>{
  const h=harness();h.buy();const first=h.model.sync().view;const rows=h.store.checkpoints(h.scope);
  assert.equal(h.model.sync().applied,false);assert.deepEqual(h.model.read(),first);assert.deepEqual(h.store.checkpoints(h.scope),rows);
});
test('unsynced purchases leave the previous query data and honestly mark it behind',()=>{
  const h=harness();h.model.sync();h.buy();const view=h.model.read();
  assert.equal(view.freshness.state,'behind');assert.equal(view.checkpoint.journalRevision,0);
  assert.equal(view.freshness.sourceJournalRevision,3);assert.equal(view.data.entries.length,0);
  assert.equal(h.model.sync().view.data.entries.length,1);assert.equal(h.model.read().freshness.state,'current');
});
test('pending, approved, rejected and failed transactions remain distinct without successful tickets',()=>{
  const h=harness();const a=h.ledger.apply(submitCommand(h.scope,'pending')).transaction;
  const b=h.ledger.apply(submitCommand(h.scope,'approved')).transaction;h.ledger.apply(approveCommand(h.scope,b,'approve-b'));
  const c=h.ledger.apply(submitCommand(h.scope,'rejected')).transaction;
  h.ledger.apply({type:'decide',context:h.clock.read().context,commandId:'reject',actor:c.actor,transaction:c.ref,decision:'reject'});
  h.advance(2000);h.buy('failed');
  const view=h.model.sync().view;assert.deepEqual(view.data.transactions.map(t=>t.status),['awaiting-confirmation','approved','rejected','failed']);
  assert.equal(view.data.entries.length,0);assert.equal(view.data.transactions[0].ref.id,a.ref.id);
});
test('clock-only advancement makes old round metadata stale until explicit sync',()=>{
  const h=harness();h.model.sync();h.advance(2000);
  assert.equal(h.model.read().data.round.status,'open');assert.equal(h.model.read().freshness.state,'behind');
  const next=h.model.sync().view;assert.equal(next.data.round.status,'closed');assert.equal(next.checkpoint.clockRevision,1);
  assert.equal(next.data.round.totalTickets,'0');
});
test('checkpoint advances for approval changes even without any new successful event',()=>{
  const h=harness();const tx=h.ledger.apply(submitCommand(h.scope)).transaction;h.model.sync();
  h.ledger.apply(approveCommand(h.scope,tx));assert.equal(h.model.read().data.transactions[0].status,'awaiting-confirmation');
  assert.equal(h.model.sync().view.data.transactions[0].status,'approved');
});
test('commit interruption preserves old projection and all original funds/tickets',()=>{
  const h=harness();h.model.sync();h.buy();const rows=h.store.checkpoints(h.scope);
  h.store.interruptNextCommit();assert.throws(()=>h.model.sync(),{code:'COMMIT_INTERRUPTED'});
  assert.deepEqual(h.store.checkpoints(h.scope),rows);assert.equal(h.model.sync().applied,true);
});
test('new memory instance reopens the exact saved projection; a fresh derived store can regenerate data',()=>{
  const h=harness();h.buy();const view=h.model.sync().view;
  const reopened=new StoredParticipationReadModel(new MemorySnapshotStore(h.store.checkpoints(h.scope)),h.scope);
  assert.deepEqual(reopened.read(),view);
  const rebuilt=new StoredParticipationReadModel(new MemorySnapshotStore(sourceRows(h)),h.scope).sync().view;
  assert.deepEqual(rebuilt.data,view.data);assert.deepEqual(rebuilt.checkpoint,view.checkpoint);
});
test('format-valid changed projected amount is rejected even after checksum recomputation',()=>{
  const h=harness();h.buy();h.model.sync();const rows=structuredClone(h.store.checkpoints(h.scope));
  const row=rows.find(r=>r.key.namespace==='participation-read-model');row.value.data.round.totalTickets='999';resign(row);
  const model=new StoredParticipationReadModel(new MemorySnapshotStore(rows),h.scope);
  assert.throws(()=>model.read(),{code:'CHECKPOINT_INVALID'});assert.throws(()=>model.sync(),{code:'CHECKPOINT_INVALID'});
});
test('future, repeated and regressing projection checkpoints cannot masquerade as recovered data',()=>{
  const h=harness();h.model.sync();h.buy();h.model.sync();
  for(const edit of [
    r=>{r.value.checkpoints[1].journalRevision=999;},
    r=>{r.value.checkpoints[1]={...r.value.checkpoints[0]};},
    r=>{r.value.checkpoints.reverse();},
    r=>{r.revision=99;},
  ]){const rows=structuredClone(h.store.checkpoints(h.scope));const row=rows.find(r=>r.key.namespace==='participation-read-model');edit(row);resign(row);
    assert.throws(()=>new StoredParticipationReadModel(new MemorySnapshotStore(rows),h.scope).read());
  }
});
test('source corruption blocks sync rather than returning an empty projection',()=>{
  const h=harness();h.buy();h.model.sync();const rows=structuredClone(h.store.checkpoints(h.scope));
  const row=rows.find(r=>r.key.namespace==='participation');row.value.records[2].result.receipt.lastTicket='99';resign(row);
  assert.throws(()=>new StoredParticipationReadModel(new MemorySnapshotStore(rows),h.scope).sync(),{code:'CHECKPOINT_INVALID'});
});
test('returned read data and nested tickets cannot be mutated',()=>{
  const h=harness();h.buy();const view=h.model.sync().view;
  assert.throws(()=>{view.data.entries[0].ticketCount='99';});assert.throws(()=>view.data.transactions.pop());
  assert.equal(h.model.read().data.round.totalTickets,'2');
});
test('projection key is scoped independently and an unknown source cannot be synchronized',()=>{
  const h=harness();assert.equal(participationReadKey(h.scope).namespace,'participation-read-model');
  assert.throws(()=>new StoredParticipationReadModel(h.store,{...h.scope,scenarioId:'other'}).sync(),{code:'NOT_FOUND'});
});

test('review: a checkpoint cannot place a later clock before already recorded old-clock commands',()=>{
  const h=harness();h.model.sync();h.buy();h.advance(2000);h.model.sync();
  const rows=structuredClone(h.store.checkpoints(h.scope)),row=rows.find(r=>r.key.namespace==='participation-read-model');
  row.value.checkpoints[0].clockRevision=1;resign(row);
  assert.throws(()=>new StoredParticipationReadModel(new MemorySnapshotStore(rows),h.scope).read(),{code:'CHECKPOINT_INVALID'});
});
test('review: very large ticket ranges and amounts stay exact through projection reconstruction',async()=>{
  const {participationInitialization}=await import('./participation-fixtures.mjs');
  const input=participationInitialization(),count='9007199254740993',amount=(BigInt(count)*1000000n).toString();
  input.assets.balances[0].amountAtoms=amount;input.round.limits={perPurchaseTickets:count,perAccountTickets:count,roundTickets:count};
  const h=participationHarness(input);h.buy('huge',count);
  const model=new StoredParticipationReadModel(h.store,h.scope),view=model.sync().view;
  assert.equal(view.data.round.totalTickets,count);assert.equal(view.data.round.participationAmountAtoms,amount);
  assert.equal(view.data.entries[0].lastTicket,count);assert.deepEqual(model.read(),view);
});
