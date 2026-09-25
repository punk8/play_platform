import assert from 'node:assert/strict';
import test, { before, after } from 'node:test';
import { randomUUID } from 'node:crypto';
import { createLocalPool, readLocalConfig } from '../../src/server/local-pg/config.ts';
import { PgScenarioStore } from '../../src/server/local-pg/scenario-store.ts';
import { PersistentParticipationRuntime } from '../../src/server/local-pg/participation-runtime.ts';
import { PersistentParticipationReadRuntime } from '../../src/server/local-pg/participation-read-runtime.ts';
import { parseParticipationPage, parseParticipationRoundResult, parseParticipationTransactionResult } from '../../src/adapters/client/participation-view-contract.ts';
import { ParticipationResponseGate } from '../../src/adapters/client/participation-response-gate.ts';
import { participationScope, participationInitialization, submitCommand, approveCommand, executeCommand } from '../participation-fixtures.mjs';
import { virtualAccount } from '../../src/modules/foundation/references.ts';
import { queryFailure } from '../../src/adapters/mock/query-errors.ts';

const runId=randomUUID().slice(0,8),wire=value=>JSON.parse(JSON.stringify(value));
let pool,store,writer,reader;
before(async()=>{pool=createLocalPool(await readLocalConfig());store=new PgScenarioStore(pool);
 writer=new PersistentParticipationRuntime(store);reader=new PersistentParticipationReadRuntime(store);});
after(async()=>{await pool?.end();});
async function init(id){const scope=participationScope(`b11-${runId}-${id}`);await writer.initialize(scope,participationInitialization());return scope;}
async function buy(scope,id='one',count='2',actor='alice'){
 const rev=(await writer.inspect(scope)).clock.context.clockRevision;
 const tx=(await writer.apply(scope,submitCommand(scope,id,count,actor,rev))).transaction;
 await writer.apply(scope,approveCommand(scope,tx,`approve-${id}`,rev));
 return (await writer.apply(scope,executeCommand(scope,tx,`execute-${id}`,rev))).transaction;
}
const txQuery=tx=>({viewer:tx.actor,transaction:tx.ref});
const pageQuery=(scope,extra={})=>({requestId:'read',scope,viewer:virtualAccount(scope,'alice'),sort:'source-asc',pageSize:1,cursor:null,...extra});
const binding=round=>({round:round.round.ref,asset:round.round.asset});
const roundRequest=scope=>({kind:'round',requestId:'read',scope,viewer:virtualAccount(scope,'alice')});
const txRequest=tx=>({kind:'transaction',requestId:'read',scope:tx.ref.scope,...txQuery(tx),round:tx.round,asset:tx.asset});
const pageRequest=(query,bound)=>({kind:'entries',...query,...bound});
async function checkedTx(scope,tx,expected){
 const before=await store.read(scope),raw=await reader.transaction(scope,txQuery(tx)),parsed=parseParticipationTransactionResult(wire(raw));
 assert.deepEqual(parsed,raw);assert.equal(parsed.transaction.status,expected);
 const gate=new ParticipationResponseGate();assert.equal(gate.receive(gate.begin(txRequest(tx)),wire(raw)).kind,'accepted');
 assert.deepEqual(await store.read(scope),before);return parsed;
}

test('PG client: existing three-snapshot source is read without implicit projection creation',async()=>{
 const scope=await init('source-only'),tx=(await writer.apply(scope,submitCommand(scope))).transaction,before=await store.read(scope);
 assert.equal(before.length,3);await assert.rejects(reader.round(scope),{code:'SOURCE_NOT_READY'});
 const value=await checkedTx(scope,tx,'awaiting-confirmation');assert.equal(value.recordSync.projectionRevision,null);
 assert.equal(await reader.inspect(scope),null);assert.deepEqual(await store.read(scope),before);
});
test('PG client: serialized actual transaction results support all five source states without writes',async()=>{
 const scope=await init('states');let tx=(await writer.apply(scope,submitCommand(scope,'pending'))).transaction;
 await checkedTx(scope,tx,'awaiting-confirmation');await writer.apply(scope,approveCommand(scope,tx));await checkedTx(scope,tx,'approved');
 tx=(await writer.apply(scope,executeCommand(scope,tx))).transaction;assert.equal((await checkedTx(scope,tx,'confirmed')).recordSync.state,'not-synced');
 await reader.sync(scope);assert.equal((await checkedTx(scope,tx,'confirmed')).recordSync.state,'synced');
 const reject=(await writer.apply(scope,submitCommand(scope,'reject'))).transaction;
 await writer.apply(scope,{type:'decide',context:{...scope,clockRevision:0},commandId:'reject',actor:reject.actor,transaction:reject.ref,decision:'reject'});
 assert.equal((await checkedTx(scope,reject,'rejected')).recordSync.state,'not-applicable');
 await writer.advanceClock(scope,{commandId:'close',context:{...scope,clockRevision:0},actor:tx.actor,toTimeMs:2000,reasonCode:'test'});
 const failed=await buy(scope,'late');assert.equal((await checkedTx(scope,failed,'failed')).transaction.receipt.reason,'ROUND_CLOSED');
});
test('PG client: behind round stays open at projected time while live transaction is confirmed',async()=>{
 const scope=await init('lag');await reader.sync(scope);const tx=await buy(scope);
 await writer.advanceClock(scope,{commandId:'close',context:{...scope,clockRevision:0},actor:tx.actor,toTimeMs:2000,reasonCode:'test'});
 const before=await store.read(scope),round=parseParticipationRoundResult(wire(await reader.round(scope))),gate=new ParticipationResponseGate();
 assert.equal(gate.receive(gate.begin(roundRequest(scope)),wire(round)).kind,'accepted');
 assert.equal(round.freshness.state,'behind');assert.equal(round.round.status,'open');assert.equal(round.round.totalTickets,'0');
 assert.equal((await checkedTx(scope,tx,'confirmed')).recordSync.state,'not-synced');assert.deepEqual(await store.read(scope),before);
 await reader.sync(scope);const synced=parseParticipationRoundResult(wire(await reader.round(scope)));
 assert.equal(synced.round.status,'closed');assert.equal(synced.round.totalTickets,'2');assert.equal(synced.freshness.state,'current');
});
test('PG client: fixed account pages remain consistent across newer source writes and projection sync',async()=>{
 const scope=await init('pages');await buy(scope,'first');await buy(scope,'bob','3','bob');await buy(scope,'second','1');await reader.sync(scope);
 const bound=binding(parseParticipationRoundResult(wire(await reader.round(scope)))),query=reader.entries(scope,{maxSnapshots:4,maxPageSize:2}),req=pageQuery(scope);
 const original=await store.read(scope),first=parseParticipationPage(wire(await query.read(scope,req)),bound);
 assert.deepEqual(await store.read(scope),original);await buy(scope,'third','1');await reader.sync(scope);const before=await store.read(scope);
 const gate=new ParticipationResponseGate(),nextReq={...req,cursor:first.page.nextCursor},next=wire(await query.read(scope,nextReq));
 assert.equal(gate.receive(gate.begin(pageRequest(nextReq,bound),first),next).kind,'accepted');assert.equal(next.page.total,2);assert.equal(next.items[0].firstTicket,'6');
 const fresh=parseParticipationPage(wire(await query.read(scope,req)),bound);assert.equal(fresh.page.total,3);
 const bobReq=pageQuery(scope,{viewer:virtualAccount(scope,'bob')}),bob=parseParticipationPage(wire(await query.read(scope,bobReq)),bound);
 assert.equal(bob.page.total,1);assert.equal(bob.items[0].firstTicket,'3');assert.deepEqual(await store.read(scope),before);
});
test('PG client: a reopened connection returns the same data and late account results are ignored',async()=>{
 const scope=await init('reopen');await buy(scope);await buy(scope,'bob','1','bob');await reader.sync(scope);const before=await store.read(scope);
 const otherPool=createLocalPool(await readLocalConfig());
 try{
  const other=new PersistentParticipationReadRuntime(new PgScenarioStore(otherPool)),round=await reader.round(scope),bound=binding(round);
  assert.deepEqual(parseParticipationRoundResult(wire(await other.round(scope))),round);
  const query=other.entries(scope,{maxSnapshots:2,maxPageSize:2}),oldReq=pageQuery(scope),newReq=pageQuery(scope,{viewer:virtualAccount(scope,'bob')});
  const gate=new ParticipationResponseGate(),old=gate.begin(pageRequest(oldReq,bound)),current=gate.begin(pageRequest(newReq,bound));
  assert.equal(gate.receive(old,wire(await query.read(scope,oldReq))).kind,'ignored');
  const accepted=gate.receive(current,wire(await query.read(scope,newReq)));assert.equal(accepted.kind,'accepted');assert.equal(accepted.value.query.viewer.accountId,'bob');
  assert.deepEqual(await store.read(scope),before);
 }finally{await otherPool.end();}
});
test('PG client: expired memory cursor is a safe query failure, never a failed purchase',async()=>{
 const scope=await init('cursor'),tx=await buy(scope);await reader.sync(scope);const bound=binding(await reader.round(scope));
 const q=reader.entries(scope,{maxSnapshots:1,maxPageSize:1}),first=await q.read(scope,pageQuery(scope));
 const req=pageQuery(scope,{cursor:first.page.cursor}),gate=new ParticipationResponseGate(),ticket=gate.begin(pageRequest(req,bound),first),before=await store.read(scope);
 const replacement=reader.entries(scope,{maxSnapshots:1,maxPageSize:1});let failure;
 try{await replacement.read(scope,req);assert.fail('old memory cursor must be unavailable');}catch(error){assert.equal(error.code,'CURSOR_UNAVAILABLE');failure=queryFailure(req.requestId,error);}
 // The existing wrapper trusts its own module-local error registry. This mixed ESM/CJS
 // fixture deliberately retains the safe fallback, rather than trusting arbitrary codes.
 assert.equal(failure.error.code,'INTERNAL_ERROR');
 assert.deepEqual(gate.receiveError(ticket,wire(failure)),{kind:'accepted-error',requestId:'read',code:'INTERNAL_ERROR'});
 assert.equal((await checkedTx(scope,tx,'confirmed')).recordSync.state,'synced');assert.deepEqual(await store.read(scope),before);
});
test('PG client: unavailable database query cannot resubmit or mutate a confirmed purchase',async()=>{
 const scope=await init('offline'),tx=await buy(scope);await reader.sync(scope);const before=await store.read(scope);
 const offlinePool=createLocalPool(await readLocalConfig());await offlinePool.end();
 const offline=new PersistentParticipationReadRuntime(new PgScenarioStore(offlinePool)),gate=new ParticipationResponseGate(),ticket=gate.begin(txRequest(tx));
 await assert.rejects(offline.transaction(scope,txQuery(tx)),{code:'STORAGE_FAILURE'});
 assert.deepEqual(gate.receiveTransportFailure(ticket),{kind:'accepted-transport-error',requestId:'read'});
 assert.equal(gate.receiveTransportFailure(ticket).kind,'ignored');await checkedTx(scope,tx,'confirmed');assert.deepEqual(await store.read(scope),before);
});
test('PG client: altered wire identity or amount is rejected without consuming the valid result',async()=>{
 const scope=await init('altered'),tx=await buy(scope);await reader.sync(scope);const before=await store.read(scope),raw=await reader.transaction(scope,txQuery(tx));
 const gate=new ParticipationResponseGate(),ticket=gate.begin(txRequest(tx));
 for(const edit of [x=>{x.viewer.accountId='bob';},x=>{x.transaction.amountAtoms='1';},x=>{x.transaction.asset.decimals=18;},x=>{x.scope.scenarioId='other';}]){
  const bad=wire(raw);edit(bad);assert.equal(gate.receive(ticket,bad).kind,'rejected');
 }
 assert.equal(gate.receive(ticket,wire(raw)).kind,'accepted');assert.deepEqual(await store.read(scope),before);
});
