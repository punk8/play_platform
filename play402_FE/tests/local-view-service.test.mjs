import assert from 'node:assert/strict';
import test from 'node:test';
import { LocalReadService,sessionCookieName } from '../src/server/local-view/service.ts';
import { viewHarness,testCode } from './local-view-fixtures.mjs';

test('local view service requires a valid connection before revealing any metadata or records',async()=>{
 const h=await viewHarness();for(const op of ['session','round','entries','transaction']){const r=await h.service.handle(h.body(op));assert.equal(r.status,401);}
 assert.deepEqual(h.reads,[]);const bad=await h.service.handle(h.body('connect',{accessCode:'b'.repeat(64)}));assert.equal(bad.status,401);
});
test('connection metadata is limited to explicitly authorized virtual accounts and never includes the secret',async()=>{
 const h=await viewHarness(true,['alice']),reply=await h.service.handle(h.body('connect',{accessCode:testCode}));
 assert.equal(reply.status,200);assert.equal(reply.body.data.accounts.length,1);assert.equal(JSON.stringify(reply.body).includes(testCode),false);
 const cookie=sessionCookieName+'='+reply.cookie;
 assert.equal((await h.service.handle(h.body('round',{accountId:'bob'}),cookie)).status,403);assert.deepEqual(h.reads,[]);
});
test('client cannot inject another scenario, schema, account ref or write operation into a query',async()=>{
 const h=await viewHarness(),cookie=await h.login();
 for(const extra of [{scope:{...h.scope,scenarioId:'foreign'}},{viewer:{accountId:'bob'}},{schemaVersion:2},{amountAtoms:'1'}]){
  assert.equal((await h.service.handle({...h.body('round',{accountId:'alice'}),...extra},cookie)).status,400);
 }
 for(const op of ['buy','sync','execute','reset'])assert.equal((await h.service.handle(h.body(op,{accountId:'alice'}),cookie)).status,400);
 assert.deepEqual(h.reads,[]);
});
test('fresh round and page responses echo query IDs while preserving unchanged batch-10 data',async()=>{
 const h=await viewHarness(),cookie=await h.login(),req=h.body('round',{accountId:'alice'}),before=h.ledger.read();
 const reply=await h.service.handle(req,cookie);assert.equal(reply.body.requestId,req.requestId);assert.deepEqual(reply.body.data,h.roundResult());
 const page=await h.service.handle(h.entries(),cookie);assert.equal(page.body.data.items.length,2);assert.deepEqual(h.ledger.read(),before);
});
test('fixed pages do not change after new purchases and sync, until explicit refresh',async()=>{
 const h=await viewHarness(),cookie=await h.login();const first=await h.service.handle(h.entries(),cookie);
 h.buy('fourth','1');h.model.sync();const retry=await h.service.handle(h.entries({cursor:first.body.data.page.cursor}),cookie);
 assert.deepEqual(retry.body.data.items,first.body.data.items);assert.deepEqual(retry.body.data.snapshot,first.body.data.snapshot);
 const fresh=await h.service.handle(h.entries({queryId:'query-new'}),cookie);assert.equal(fresh.body.data.page.total,3);
 assert.equal((await h.service.handle(h.entries({cursor:first.body.data.page.cursor}),cookie)).status,409);
});
test('cursor ownership binds connection, account, tab and query generation',async()=>{
 const h=await viewHarness(),cookie=await h.login(),other=await h.login(),first=await h.service.handle(h.entries(),cookie),cursor=first.body.data.page.cursor;
 for(const [patch,grant]of [[{},other],[{accountId:'bob'},cookie],[{viewId:'tab-other'},cookie],[{queryId:'query-other'},cookie]]){
  assert.equal((await h.service.handle(h.entries({cursor,...patch}),grant)).status,409);
 }
});
test('refreshing or releasing one tab does not invalidate another tab snapshot',async()=>{
 const h=await viewHarness(),cookie=await h.login(),a=await h.service.handle(h.entries(),cookie),b=await h.service.handle(h.entries({viewId:'tab-two'}),cookie);
 await h.service.handle(h.entries({queryId:'new-query'}),cookie);
 await h.service.handle(h.body('release',{accountId:'alice',viewId:'tab-one',queryId:'query-one'}),cookie);
 const second=await h.service.handle(h.entries({viewId:'tab-two',cursor:b.body.data.page.cursor}),cookie);assert.equal(second.status,200);
 assert.notEqual(a.body.data.snapshot.snapshotId,second.body.data.snapshot.snapshotId);
});
test('query and connection capacities are bounded and disconnect releases the connection',async()=>{
 const h=await viewHarness(),cookie=await h.login();
 for(let i=0;i<8;i++)assert.equal((await h.service.handle(h.entries({viewId:'tab-'+i}),cookie)).status,200);
 assert.equal((await h.service.handle(h.entries({viewId:'overflow'}),cookie)).status,503);
 for(let i=0;i<7;i++)await h.login();
 assert.equal((await h.service.handle(h.body('connect',{accessCode:testCode}))).status,503);
 await h.service.handle(h.body('disconnect'),cookie);assert.equal((await h.service.handle(h.body('connect',{accessCode:testCode}))).status,200);
});
test('disconnect and runtime restart invalidate old cookies and reject duplicated cookie identity',async()=>{
 const h=await viewHarness(),cookie=await h.login();
 assert.equal((await h.service.handle(h.body('session'),cookie+'; '+cookie)).status,401);
 await h.service.handle(h.body('disconnect'),cookie);assert.equal((await h.service.handle(h.body('session'),cookie)).status,401);
 const cookie2=await h.login(),reopened=new LocalReadService(h.reader,h.metadata,testCode);
 assert.equal((await reopened.handle(h.body('session'),cookie2)).status,401);h.service.close();
 assert.equal((await h.service.handle(h.body('connect',{accessCode:testCode}))).status,401);
});
test('disconnect while database read is pending suppresses the previously authorized result',async()=>{
 const h=await viewHarness();let resolve;
 const service=new LocalReadService({...h.reader,round:()=>new Promise(r=>{resolve=r;})},h.metadata,testCode),cookie=await h.login(service);
 const pending=service.handle(h.body('round',{accountId:'alice'}),cookie);
 await service.handle(h.body('disconnect'),cookie);resolve(h.roundResult());assert.equal((await pending).status,401);
});
test('an obsolete initial page read cannot revive a tab snapshot replaced by a newer refresh',async()=>{
 const h=await viewHarness();let resolve,first=true;
 const service=new LocalReadService({...h.reader,entries:()=>{const query=h.reader.entries();return {read:async(...args)=>{if(first){first=false;await new Promise(r=>{resolve=r;});}return query.read(...args);}};}},h.metadata,testCode);
 const cookie=await h.login(service),old=service.handle(h.entries(),cookie),current=await service.handle(h.entries({queryId:'new-query'}),cookie);
 resolve();assert.equal(current.status,200);assert.equal((await old).status,409);
});
test('backend exceptions and malformed requests never leak private messages or become purchase failures',async()=>{
 const h=await viewHarness(),service=new LocalReadService({...h.reader,round:async()=>{throw Error('private database password');}},h.metadata,testCode),cookie=await h.login(service);
 const reply=await service.handle(h.body('round',{accountId:'alice'}),cookie);assert.equal(reply.status,503);assert.equal(JSON.stringify(reply).includes('private'),false);
 let touched=false;const input=h.body('round',{accountId:'alice'});Object.defineProperty(input,'secret',{enumerable:true,get(){touched=true;return testCode;}});
 assert.equal((await service.handle(input,cookie)).status,400);assert.equal(touched,false);
});
