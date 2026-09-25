import assert from 'node:assert/strict';
import test, { before, after } from 'node:test';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createLocalPool, readLocalConfig } from '../../src/server/local-pg/config.ts';
import { PgScenarioStore } from '../../src/server/local-pg/scenario-store.ts';
import { PersistentParticipationRuntime } from '../../src/server/local-pg/participation-runtime.ts';
import { PersistentParticipationReadRuntime } from '../../src/server/local-pg/participation-read-runtime.ts';
import { LocalReadService, sessionCookieName } from '../../src/server/local-view/service.ts';
import { createLocalReadServer } from '../../src/server/local-view/http.ts';
import { parseLocalReply } from '../../src/adapters/client/local-view-wire.ts';
import { parseParticipationRoundResult, parseParticipationTransactionResult } from '../../src/adapters/client/participation-view-contract.ts';
import { participationScope, participationInitialization, submitCommand, approveCommand, executeCommand } from '../participation-fixtures.mjs';
import { virtualAccount } from '../../src/modules/foundation/references.ts';

const runId=randomUUID().slice(0,8),code='a'.repeat(64);
let pool,store,writer,reader;
before(async()=>{pool=createLocalPool(await readLocalConfig());store=new PgScenarioStore(pool);
 writer=new PersistentParticipationRuntime(store);reader=new PersistentParticipationReadRuntime(store);});
after(async()=>{await pool?.end();});
async function init(id){const scope=participationScope(`b12-${runId}-${id}`);await writer.initialize(scope,participationInitialization());return scope;}
async function buy(scope,id='one',count='2',actor='alice'){
 const rev=(await writer.inspect(scope)).clock.context.clockRevision;
 const tx=(await writer.apply(scope,submitCommand(scope,id,count,actor,rev))).transaction;
 await writer.apply(scope,approveCommand(scope,tx,`approve-${id}`,rev));
 return (await writer.apply(scope,executeCommand(scope,tx,`execute-${id}`,rev))).transaction;
}
async function serviceFor(scope,accounts=['alice','bob'],sourceReader=reader){
 const source=await writer.inspect(scope);
 return new LocalReadService(sourceReader,{scope,accounts:accounts.map(id=>virtualAccount(scope,id)),
  round:source.vault.round,asset:source.vault.asset,pageSize:1},code);
}
const body=(op,extra={})=>({op,requestId:randomUUID(),...extra});
async function login(service){const reply=await service.handle(body('connect',{accessCode:code}));assert.equal(reply.status,200);return sessionCookieName+'='+reply.cookie;}
async function read(service,cookie,op,extra={}){const req=body(op,{accountId:'alice',...extra}),reply=await service.handle(req,cookie);
 return {...reply,parsed:parseLocalReply(JSON.parse(JSON.stringify(reply.body)),req.requestId)};}
const entries=(extra={})=>({viewId:'tab-one',queryId:'query-one',cursor:null,...extra});

test('PG local view: source-only data reports NOT_READY without creating a projection or losing a pending transaction',async()=>{
 const scope=await init('source-only'),tx=(await writer.apply(scope,submitCommand(scope))).transaction;
 const service=await serviceFor(scope),cookie=await login(service),before=await store.read(scope);
 for(const op of ['round','entries']){const reply=await read(service,cookie,op,op==='entries'?entries():{});assert.equal(reply.status,409);assert.equal(reply.parsed.code,'NOT_READY');}
 const reply=await read(service,cookie,'transaction',{transactionId:tx.ref.id});
 assert.equal(reply.status,200);assert.equal(parseParticipationTransactionResult(reply.parsed.data).transaction.status,'awaiting-confirmation');
 assert.equal(await reader.inspect(scope),null);assert.deepEqual(await store.read(scope),before);service.close();
});
test('PG local view: all five transaction states and sync freshness survive the actual service JSON boundary without writes',async()=>{
 const scope=await init('states'),service=await serviceFor(scope),cookie=await login(service);
 async function checked(tx,status,sync){const before=await store.read(scope),reply=await read(service,cookie,'transaction',{transactionId:tx.ref.id});
  assert.equal(reply.status,200);const result=parseParticipationTransactionResult(reply.parsed.data);
  assert.equal(result.transaction.status,status);assert.equal(result.recordSync.state,sync);assert.deepEqual(await store.read(scope),before);}
 let tx=(await writer.apply(scope,submitCommand(scope,'pending'))).transaction;
 await checked(tx,'awaiting-confirmation','not-applicable');await writer.apply(scope,approveCommand(scope,tx));
 await checked(tx,'approved','not-applicable');tx=(await writer.apply(scope,executeCommand(scope,tx))).transaction;
 await checked(tx,'confirmed','not-synced');await reader.sync(scope);await checked(tx,'confirmed','synced');
 const rejected=(await writer.apply(scope,submitCommand(scope,'reject'))).transaction;
 await writer.apply(scope,{type:'decide',context:{...scope,clockRevision:0},commandId:'reject',actor:rejected.actor,transaction:rejected.ref,decision:'reject'});
 await checked(rejected,'rejected','not-applicable');
 await writer.advanceClock(scope,{commandId:'close',context:{...scope,clockRevision:0},actor:tx.actor,toTimeMs:2000,reasonCode:'test'});
 await checked(await buy(scope,'late'),'failed','not-applicable');service.close();
});
test('PG local view: unauthorized accounts, foreign scenario injection and cross-account transaction IDs reveal no personal records',async()=>{
 const scope=await init('grants'),alice=await buy(scope),bob=await buy(scope,'bob','1','bob');await reader.sync(scope);
 const service=await serviceFor(scope,['alice']),cookie=await login(service),before=await store.read(scope);
 assert.equal((await read(service,cookie,'round',{accountId:'bob'})).status,403);
 const injected=await service.handle(body('round',{accountId:'alice',scope:{...scope,scenarioId:'foreign'}}),cookie);
 assert.equal(injected.status,400);assert.equal(injected.body.error.code,'INVALID_REQUEST');
 const foreign=await read(service,cookie,'transaction',{transactionId:bob.ref.id}),missing=await read(service,cookie,'transaction',{transactionId:'does-not-exist'});
 assert.equal(foreign.status,404);assert.equal(missing.status,404);assert.equal(foreign.parsed.code,missing.parsed.code);
 assert.equal((await read(service,cookie,'transaction',{transactionId:alice.ref.id})).status,200);
 assert.deepEqual(await store.read(scope),before);service.close();
});
test('PG local view: personal fixed pages stay isolated across accounts and fresh explicit projection updates',async()=>{
 const scope=await init('pages');await buy(scope,'one');await buy(scope,'bob','3','bob');await buy(scope,'two','1');await reader.sync(scope);
 const service=await serviceFor(scope),cookie=await login(service),first=await read(service,cookie,'entries',entries());
 assert.equal(first.parsed.data.page.total,2);const nextCursor=first.parsed.data.page.nextCursor;
 await buy(scope,'three','1');await reader.sync(scope);const before=await store.read(scope);
 const next=await read(service,cookie,'entries',entries({cursor:nextCursor}));assert.equal(next.parsed.data.page.total,2);assert.equal(next.parsed.data.items[0].firstTicket,'6');
 assert.equal((await read(service,cookie,'entries',entries({cursor:nextCursor,accountId:'bob'}))).status,409);
 const fresh=await read(service,cookie,'entries',entries({queryId:'fresh'}));assert.equal(fresh.parsed.data.page.total,3);
 const bob=await read(service,cookie,'entries',entries({accountId:'bob',queryId:'bob'}));assert.equal(bob.parsed.data.page.total,1);assert.equal(bob.parsed.data.items[0].firstTicket,'3');
 assert.deepEqual(await store.read(scope),before);service.close();
});
test('PG local view: lag and empty tickets remain legitimate data and reads never repair or sync them',async()=>{
 const scope=await init('lag');await reader.sync(scope);const tx=await buy(scope);
 const service=await serviceFor(scope),cookie=await login(service),before=await store.read(scope);
 const round=parseParticipationRoundResult((await read(service,cookie,'round')).parsed.data);
 assert.equal(round.freshness.state,'behind');assert.equal(round.round.totalTickets,'0');
 const page=(await read(service,cookie,'entries',entries())).parsed.data;assert.equal(page.page.total,0);assert.deepEqual(page.items,[]);
 assert.equal(parseParticipationTransactionResult((await read(service,cookie,'transaction',{transactionId:tx.ref.id})).parsed.data).recordSync.state,'not-synced');
 assert.deepEqual(await store.read(scope),before);service.close();
});
test('PG local view: closed database pool produces a safe error without changing a confirmed purchase',async()=>{
 const scope=await init('offline'),tx=await buy(scope);await reader.sync(scope);const before=await store.read(scope);
 const offlinePool=createLocalPool(await readLocalConfig());await offlinePool.end();
 const service=await serviceFor(scope,['alice'],new PersistentParticipationReadRuntime(new PgScenarioStore(offlinePool))),cookie=await login(service);
 const reply=await read(service,cookie,'transaction',{transactionId:tx.ref.id});
 assert.equal(reply.status,503);assert.equal(reply.parsed.code,'QUERY_FAILED');assert.deepEqual(Object.keys(reply.body.error),['code']);
 assert.equal((await reader.transaction(scope,{viewer:tx.actor,transaction:tx.ref})).transaction.status,'confirmed');assert.deepEqual(await store.read(scope),before);service.close();
});
test('PG local view: restarted service rejects previous cookies while an explicit new grant reads unchanged existing records',async()=>{
 const scope=await init('restart');await buy(scope);await reader.sync(scope);const service=await serviceFor(scope),cookie=await login(service),before=await store.read(scope);
 const first=await read(service,cookie,'round');service.close();const otherPool=createLocalPool(await readLocalConfig());
 try{const replacement=await serviceFor(scope,['alice'],new PersistentParticipationReadRuntime(new PgScenarioStore(otherPool)));
  assert.equal((await read(replacement,cookie,'round')).status,401);
  const fresh=await login(replacement);assert.deepEqual((await read(replacement,fresh,'round')).parsed.data,first.parsed.data);
  assert.deepEqual(await store.read(scope),before);replacement.close();
 }finally{await otherPool.end();}
});
test('PG local view: loopback HTTP, server cookie and PostgreSQL work together with a read-only authenticated boundary',async()=>{
 const scope=await init('http');await buy(scope);await reader.sync(scope);const service=await serviceFor(scope),server=createLocalReadServer(service,0);
 server.listen(0,'127.0.0.1');await once(server,'listening');const origin='http://127.0.0.1:'+server.address().port,before=await store.read(scope);
 async function post(payload,cookie){return fetch(origin+'/local-sim/api',{method:'POST',headers:{'Content-Type':'application/json','X-Local-View':'1',Origin:origin,...(cookie?{Cookie:cookie}:{})},body:JSON.stringify(payload)});}
 try{
  assert.equal((await post(body('round',{accountId:'alice'}))).status,401);
  const connection=await post(body('connect',{accessCode:code})),cookie=connection.headers.get('set-cookie').split(';')[0];assert.equal(connection.status,200);
  const req=body('round',{accountId:'alice'}),reply=await post(req,cookie);assert.equal(reply.status,200);assert.equal(reply.headers.get('cache-control'),'no-store');
  assert.equal(parseParticipationRoundResult(parseLocalReply(await reply.json(),req.requestId).data).round.totalTickets,'2');
  assert.equal((await post(body('buy',{accountId:'alice'}),cookie)).status,400);
  assert.equal((await post(body('disconnect'),cookie)).status,200);assert.equal((await post(req,cookie)).status,401);assert.deepEqual(await store.read(scope),before);
 }finally{service.close();server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}
});
