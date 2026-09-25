import assert from 'node:assert/strict';
import test from 'node:test';
import { participationHarness } from './participation-fixtures.mjs';
import { StoredParticipationReadModel } from '../src/adapters/mock/participation-read-model.ts';
import { MemoryParticipationQuery } from '../src/adapters/mock/participation-query.ts';
import { virtualAccount } from '../src/modules/foundation/references.ts';

function harness(limits={maxSnapshots:8,maxPageSize:3}){
 const h=participationHarness(),model=new StoredParticipationReadModel(h.store,h.scope);let reads=0,offline=false;
 const source={read:async()=>{reads++;if(offline)throw Error('private database detail');return model.read();}};
 const query=new MemoryParticipationQuery(source,h.scope,limits);
 const request=(overrides={})=>({requestId:'query',scope:h.scope,viewer:virtualAccount(h.scope,'alice'),sort:'source-asc',pageSize:1,cursor:null,...overrides});
 return {...h,model,query,source,request,reads:()=>reads,offline:()=>{offline=true;}};
}
test('account entries contain only confirmed tickets belonging to the requested test account',async()=>{
 const h=harness();h.buy('a','2');h.buy('b','3','bob');h.buy('c','1');h.model.sync();
 const page=await h.query.read(h.scope,h.request());assert.equal(page.page.total,2);
 assert.equal(page.items[0].accountId,'alice');assert.equal(page.items[0].firstTicket,'1');
 const next=await h.query.read(h.scope,h.request({cursor:page.page.nextCursor}));assert.equal(next.items[0].firstTicket,'6');
 const bob=await h.query.read(h.scope,h.request({viewer:virtualAccount(h.scope,'bob')}));assert.equal(bob.page.total,1);
 assert.equal(bob.items[0].firstTicket,'3');
});
test('unsynchronized source is explicit, not a successful empty list',async()=>{
 const h=harness();await assert.rejects(h.query.read(h.scope,h.request()),{code:'SOURCE_NOT_READY'});
});
test('registered account with no tickets returns empty; unknown account does not',async()=>{
 const h=harness();h.model.sync();const empty=await h.query.read(h.scope,h.request());assert.equal(empty.page.total,0);
 await assert.rejects(h.query.read(h.scope,h.request({viewer:virtualAccount(h.scope,'missing')})),{code:'NOT_FOUND'});
});
test('fixed pagination survives additional purchases and refresh gets the new snapshot',async()=>{
 const h=harness();h.buy('a');h.buy('b');h.model.sync();
 const first=await h.query.read(h.scope,h.request());h.buy('c');h.model.sync();
 const next=await h.query.read(h.scope,h.request({cursor:first.page.nextCursor}));
 assert.equal(next.page.total,2);assert.deepEqual(next.snapshot,first.snapshot);assert.equal(h.reads(),1);
 const fresh=await h.query.read(h.scope,h.request());assert.equal(fresh.page.total,3);assert.notEqual(fresh.snapshot.snapshotId,first.snapshot.snapshotId);
});
test('same page is reproducible and source descending order is explicit',async()=>{
 const h=harness();h.buy('a');h.buy('b');h.model.sync();
 const page=await h.query.read(h.scope,h.request({sort:'source-desc'}));assert.equal(page.items[0].firstTicket,'3');
 const again=await h.query.read(h.scope,h.request({sort:'source-desc',cursor:page.page.cursor,requestId:'again'}));
 assert.deepEqual(again.items,page.items);assert.deepEqual(again.snapshot,page.snapshot);assert.equal(again.requestId,'again');
});
test('cursor cannot switch account, order, page size or scope',async()=>{
 const h=harness();h.buy();h.model.sync();const page=await h.query.read(h.scope,h.request());
 for(const change of [{viewer:virtualAccount(h.scope,'bob')},{sort:'source-desc'},{pageSize:2}])
  await assert.rejects(h.query.read(h.scope,h.request({...change,cursor:page.page.cursor})),{code:'QUERY_MISMATCH'});
 await assert.rejects(h.query.read({...h.scope,scenarioId:'other'},h.request({cursor:page.page.cursor})),{code:'CONTEXT_MISMATCH'});
});
test('cached pages remain historical during source outage; new queries fail safely',async()=>{
 const h=harness();h.buy();h.model.sync();const page=await h.query.read(h.scope,h.request());h.offline();
 assert.deepEqual((await h.query.read(h.scope,h.request({cursor:page.page.cursor}))).items,page.items);
 await assert.rejects(h.query.read(h.scope,h.request()),e=>e.code==='SOURCE_UNAVAILABLE'&&!e.message.includes('private'));
 assert.equal(page.snapshot.freshness,'not-rechecked');
});
test('explicit release removes only that read snapshot and never source data',async()=>{
 const h=harness();h.buy();h.model.sync();const before=h.store.checkpoints(h.scope),page=await h.query.read(h.scope,h.request());
 h.query.release(h.scope,h.request({cursor:page.page.cursor}));
 await assert.rejects(h.query.read(h.scope,h.request({cursor:page.page.cursor})),{code:'CURSOR_UNAVAILABLE'});
 assert.deepEqual(h.store.checkpoints(h.scope),before);
});
test('new query instance cannot resume an old in-memory cursor',async()=>{
 const h=harness();h.model.sync();const page=await h.query.read(h.scope,h.request());
 const other=new MemoryParticipationQuery(h.source,h.scope,{maxSnapshots:2,maxPageSize:2});
 await assert.rejects(other.read(h.scope,h.request({cursor:page.page.cursor})),{code:'CURSOR_UNAVAILABLE'});
});
test('capacity is explicit, includes concurrent reads, and never evicts an existing page',async()=>{
 const h=harness({maxSnapshots:1,maxPageSize:1});h.model.sync();
 const results=await Promise.allSettled([h.query.read(h.scope,h.request()),h.query.read(h.scope,h.request())]);
 assert.equal(results.filter(r=>r.status==='fulfilled').length,1);
 assert.equal(results.find(r=>r.status==='rejected').reason.code,'QUERY_CAPACITY_EXCEEDED');
 const page=results.find(r=>r.status==='fulfilled').value;assert.equal((await h.query.read(h.scope,h.request({cursor:page.page.cursor}))).page.total,0);
});
test('request is captured before asynchronous source loading',async()=>{
 const h=harness();h.buy('a');h.buy('b','2','bob');h.model.sync();let unblock;
 const query=new MemoryParticipationQuery({read:()=>new Promise(resolve=>{unblock=()=>resolve(h.model.read());})},h.scope,{maxSnapshots:2,maxPageSize:2});
 const input=structuredClone(h.request());const promise=query.read(h.scope,input);input.viewer.accountId='bob';input.pageSize=2;unblock();
 const page=await promise;assert.equal(page.query.viewer.accountId,'alice');assert.equal(page.page.total,1);
});
test('untrusted plain objects cannot be supplied as verified projection results',async()=>{
 const h=harness();h.model.sync();
 const query=new MemoryParticipationQuery({read:async()=>structuredClone(h.model.read())},h.scope,{maxSnapshots:1,maxPageSize:1});
 await assert.rejects(query.read(h.scope,h.request()),{code:'SOURCE_INVALID'});
});
test('invalid bounds, getters and unapproved query fields are rejected without invoking a source',async()=>{
 const h=harness();assert.throws(()=>new MemoryParticipationQuery(h.source,h.scope,{maxSnapshots:0,maxPageSize:1}));
 for(const change of [{pageSize:0},{pageSize:4},{sort:'rank'},{includeOtherAccounts:true}]){
  await assert.rejects(h.query.read(h.scope,h.request(change)));
 }
 let called=false;const req=h.request();Object.defineProperty(req,'cursor',{get(){called=true;return null;},enumerable:true});
 await assert.rejects(h.query.read(h.scope,req));assert.equal(called,false);assert.equal(h.reads(),0);
});
test('sync progress is captured with the page and does not claim current freshness on later reads',async()=>{
 const h=harness();h.model.sync();h.buy();const page=await h.query.read(h.scope,h.request());
 assert.equal(page.snapshot.syncAtCapture.state,'behind');assert.equal(page.page.total,0);
 h.model.sync();const retry=await h.query.read(h.scope,h.request({cursor:page.page.cursor}));
 assert.equal(retry.snapshot.syncAtCapture.state,'behind');assert.equal(retry.snapshot.freshness,'not-rechecked');
});

test('review: mismatched release cannot remove another test account snapshot',async()=>{
 const h=harness();h.buy();h.model.sync();const page=await h.query.read(h.scope,h.request());
 assert.throws(()=>h.query.release(h.scope,h.request({viewer:virtualAccount(h.scope,'bob'),cursor:page.page.cursor})),{code:'QUERY_MISMATCH'});
 assert.equal((await h.query.read(h.scope,h.request({cursor:page.page.cursor}))).page.total,1);
});
test('review: a verified source from another scenario still cannot satisfy the query',async()=>{
 const h=harness(),other=participationHarness(undefined,{...h.scope,scenarioId:'foreign'});
 const model=new StoredParticipationReadModel(other.store,other.scope);model.sync();
 const query=new MemoryParticipationQuery({read:async()=>model.read()},h.scope,{maxSnapshots:1,maxPageSize:1});
 await assert.rejects(query.read(h.scope,h.request()),{code:'CONTEXT_MISMATCH'});
});
