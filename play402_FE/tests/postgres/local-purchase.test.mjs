import assert from 'node:assert/strict';
import test,{before,after} from 'node:test';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {createLocalPool,readLocalConfig} from '../../src/server/local-pg/config.ts';
import {PgScenarioStore} from '../../src/server/local-pg/scenario-store.ts';
import {PersistentParticipationRuntime} from '../../src/server/local-pg/participation-runtime.ts';
import {PersistentParticipationReadRuntime} from '../../src/server/local-pg/participation-read-runtime.ts';
import {LocalPurchaseService,purchaseCookieName} from '../../src/server/local-purchase/service.ts';
import {createLocalPurchaseServer} from '../../src/server/local-purchase/http.ts';
import {parsePurchaseReply,parsePurchaseTransaction,parsePurchaseOverview} from '../../src/adapters/client/local-purchase-wire.ts';
import {participationScope,participationInitialization} from '../participation-fixtures.mjs';
import {virtualAccount} from '../../src/modules/foundation/references.ts';

const run=randomUUID().slice(0,8),code='b'.repeat(64),body=(op,extra={})=>({op,requestId:randomUUID(),...extra});
let pool,store,writer,reader;
before(async()=>{pool=createLocalPool(await readLocalConfig());store=new PgScenarioStore(pool);writer=new PersistentParticipationRuntime(store);reader=new PersistentParticipationReadRuntime(store);});
after(async()=>{await pool?.end();});
async function setup(id,wrap=w=>w){
 const scope=participationScope(`b13-${run}-${id}`);await writer.initialize(scope,participationInitialization());
 const source=await writer.inspect(scope),metadata={capability:'simulate-purchase',binding:{scope,accounts:['alice','bob'].map(a=>virtualAccount(scope,a)),round:source.vault.round,asset:source.vault.asset,pageSize:1}};
 const service=new LocalPurchaseService(wrap(writer),reader,metadata,code),cookie=await login(service);
 const request=(op,extra={},target=service,grant=cookie)=>target.handle(body(op,{accountId:'alice',...extra}),grant);
 const draft=async(count='2',accountId='alice')=>{const r=await request('draft',{purchaseId:'web-buy-'+randomUUID(),ticketCount:count,accountId});assert.equal(r.status,200);return r.body.data.transaction;};
 const confirm=(tx,target=service,grant=cookie)=>request('confirm',{accountId:tx.actor.accountId,transactionId:tx.ref.id,amountAtoms:tx.amountAtoms},target,grant);
 return {scope,metadata,service,cookie,request,draft,confirm};
}
async function login(service){const r=await service.handle(body('connect',{accessCode:code}));assert.equal(r.status,200);return purchaseCookieName+'='+r.cookie;}
const balance=s=>s.balances.find(b=>b.account.accountId==='alice'&&b.asset.assetId==='test-u').amountAtoms;

test('PG purchase: draft reserves nothing; confirmation atomically debits and allocates, sync remains explicit',async()=>{
 const h=await setup('atomic'),before=await writer.inspect(h.scope),tx=await h.draft();
 assert.equal(balance(await writer.inspect(h.scope)),balance(before));assert.equal((await writer.inspect(h.scope)).entries.length,0);
 const reply=await h.confirm(tx),value=parsePurchaseTransaction(parsePurchaseReply(JSON.parse(JSON.stringify(reply.body)),reply.body.requestId).data,h.metadata,'alice',tx.ref.id);
 assert.equal(value.transaction.status,'confirmed');assert.equal(value.recordSync.state,'not-synced');
 const source=await writer.inspect(h.scope);assert.equal(balance(source),'8000000');assert.equal(source.round.totalTickets,'2');assert.equal(source.entries.length,1);
 assert.equal(await reader.inspect(h.scope),null);assert.equal((await store.read(h.scope)).length,3);
 await reader.sync(h.scope);assert.equal((await h.request('transaction',{transactionId:tx.ref.id})).body.data.recordSync.state,'synced');h.service.close();
});
test('PG purchase: wrong amount, changed request, foreign ownership and unknown commands cannot mutate snapshots',async()=>{
 const h=await setup('guards'),req=body('draft',{accountId:'alice',purchaseId:'web-buy-'+randomUUID(),ticketCount:'2'}),tx=(await h.service.handle(req,h.cookie)).body.data.transaction,before=await store.read(h.scope);
 assert.equal((await h.request('confirm',{transactionId:tx.ref.id,amountAtoms:'1'})).status,400);
 assert.equal((await h.service.handle({...req,ticketCount:'3'},h.cookie)).status,409);
 for(const id of [tx.ref.id,'missing'])assert.equal((await h.request('transaction',{accountId:'bob',transactionId:id})).status,404);
 for(const op of ['sync','reset','initialize','execute','refund'])assert.equal((await h.request(op)).status,400);
 assert.deepEqual(await store.read(h.scope),before);h.service.close();
});
test('PG purchase: independent connections concurrently confirming the same record charge only once',async()=>{
 const h=await setup('duplicate'),tx=await h.draft(),otherPool=createLocalPool(await readLocalConfig()),otherStore=new PgScenarioStore(otherPool);
 const other=new LocalPurchaseService(new PersistentParticipationRuntime(otherStore),new PersistentParticipationReadRuntime(otherStore),h.metadata,code),cookie=await login(other);
 try{const replies=await Promise.all(Array.from({length:8},(_,i)=>h.confirm(tx,i%2?other:h.service,i%2?cookie:h.cookie)));
  assert.ok(replies.every(r=>r.status===200));const s=await writer.inspect(h.scope);assert.equal(balance(s),'8000000');assert.equal(s.round.totalTickets,'2');assert.equal(s.history.length,3);
  const before=await store.read(h.scope);await h.confirm(tx);assert.deepEqual(await store.read(h.scope),before);
 }finally{other.close();h.service.close();await otherPool.end();}
});
test('PG purchase: conflicting confirmation and rejection have exactly one winning decision',async()=>{
 const h=await setup('decision-race'),tx=await h.draft();
 const r=await Promise.all([h.confirm(tx),h.request('reject',{transactionId:tx.ref.id})]);assert.equal(r.filter(x=>x.status===409).length,1);
 const s=await writer.inspect(h.scope),confirmed=s.transactions[0].status==='confirmed';assert.equal(balance(s),confirmed?'8000000':'10000000');assert.equal(s.round.totalTickets,confirmed?'2':'0');h.service.close();
});
for(const phase of ['decide','execute'])test(`PG purchase: lost ${phase} acknowledgement after real persistence requires explicit recovery`,async()=>{
 let lose=true;const h=await setup('lost-'+phase,w=>({inspect:s=>w.inspect(s),apply:async(s,c)=>{const r=await w.apply(s,c);if(c.type===phase&&lose){lose=false;throw Error('Injected acknowledgement loss after persistence');}return r;}})),tx=await h.draft();
 assert.equal((await h.confirm(tx)).body.error.code,'WRITE_UNKNOWN');const before=await store.read(h.scope);
 const read=(await h.request('transaction',{transactionId:tx.ref.id})).body.data;assert.equal(read.transaction.status,phase==='decide'?'approved':'confirmed');
 await h.request('overview');assert.deepEqual(await store.read(h.scope),before);
 if(phase==='decide')assert.equal(balance(await writer.inspect(h.scope)),'10000000');
 assert.equal((await h.confirm(tx)).body.data.transaction.status,'confirmed');assert.equal(balance(await writer.inspect(h.scope)),'8000000');assert.equal((await writer.inspect(h.scope)).history.length,3);h.service.close();
});
test('PG purchase: fresh service and connection recover pending work without approving it',async()=>{
 const h=await setup('restart'),tx=await h.draft(),before=await store.read(h.scope);h.service.close();
 const otherPool=createLocalPool(await readLocalConfig()),otherStore=new PgScenarioStore(otherPool),other=new LocalPurchaseService(new PersistentParticipationRuntime(otherStore),new PersistentParticipationReadRuntime(otherStore),h.metadata,code);
 try{assert.equal((await other.handle(body('session'),h.cookie)).status,401);const cookie=await login(other),r=await h.request('overview',{},other,cookie);
  assert.equal(parsePurchaseOverview(r.body.data,h.metadata,'alice').transactions[0].id,tx.ref.id);assert.deepEqual(await store.read(h.scope),before);
 }finally{other.close();await otherPool.end();}
});
test('PG purchase: execution rechecks balance and virtual cutoff after drafts are saved',async()=>{
 const h=await setup('constraints'),a=await h.draft('6'),b=await h.draft('6');
 const r=await Promise.all([h.confirm(a),h.confirm(b)]);assert.equal(r.filter(x=>x.body.data.transaction.status==='confirmed').length,1);assert.equal(r.find(x=>x.body.data.transaction.status==='failed').body.data.transaction.receipt.reason,'INSUFFICIENT_BALANCE');
 assert.equal(balance(await writer.inspect(h.scope)),'4000000');const late=await h.draft('1');
 await writer.advanceClock(h.scope,{commandId:'close',context:{...h.scope,clockRevision:0},actor:late.actor,toTimeMs:2000,reasonCode:'test'});
 assert.equal((await h.confirm(late)).body.data.transaction.receipt.reason,'ROUND_CLOSED');assert.equal((await writer.inspect(h.scope)).round.totalTickets,'6');h.service.close();
});
test('PG purchase: loopback HTTP cookie and database complete only the explicitly confirmed purchase',async()=>{
 const h=await setup('http'),server=createLocalPurchaseServer(h.service,0);server.listen(0,'127.0.0.1');await once(server,'listening');const origin='http://127.0.0.1:'+server.address().port;
 const post=(d,cookie)=>fetch(origin+'/local-buy/api',{method:'POST',headers:{'Content-Type':'application/json','X-Local-Purchase':'1',Origin:origin,...(cookie?{Cookie:cookie}:{})},body:JSON.stringify(d)});
 try{assert.equal((await post(body('overview',{accountId:'alice'}))).status,401);const connection=await post(body('connect',{accessCode:code})),cookie=connection.headers.get('set-cookie').split(';')[0];
  assert.match(connection.headers.get('set-cookie'),/HttpOnly/);assert.match(connection.headers.get('set-cookie'),/Path=\/local-buy/);
  const tx=(await (await post(body('draft',{accountId:'alice',purchaseId:'web-buy-'+randomUUID(),ticketCount:'2'}),cookie)).json()).data.transaction;assert.equal(balance(await writer.inspect(h.scope)),'10000000');
  const response=await post(body('confirm',{accountId:'alice',transactionId:tx.ref.id,amountAtoms:tx.amountAtoms}),cookie);assert.equal((await response.json()).data.transaction.status,'confirmed');assert.equal(response.headers.get('cache-control'),'no-store');
  assert.equal((await fetch(origin+'/local-sim/api')).status,404);assert.equal((await post(body('disconnect'),cookie)).status,200);assert.equal((await post(body('session'),cookie)).status,401);assert.equal(balance(await writer.inspect(h.scope)),'8000000');
 }finally{h.service.close();server.closeAllConnections();await new Promise(r=>server.close(r));}
});
