import assert from 'node:assert/strict';
import test from 'node:test';
import { LocalViewController,browserLocalTransport } from '../src/adapters/client/local-view-controller.ts';
import { parseLocalReply,parseLocalSession } from '../src/adapters/client/local-view-wire.ts';
import { sessionCookieName } from '../src/server/local-view/service.ts';
import { viewHarness,testCode } from './local-view-fixtures.mjs';
const flush=()=>new Promise(resolve=>setImmediate(resolve));
async function setup(){
 const h=await viewHarness();let cookie,intercept;
 const calls=[],base=async body=>{const r=await h.service.handle(body,cookie);if(r.cookie!==undefined)cookie=sessionCookieName+'='+r.cookie;return r.body;};
 const controller=new LocalViewController(async body=>{calls.push(body.op);return intercept?intercept(body,base):base(body);});
 controller.start();await flush();await controller.connect(testCode);await flush();
 return {...h,controller,calls,intercept:fn=>{intercept=fn;},dispose:()=>{controller.stop();h.service.close();}};
}
test('local browser session and envelope parsing reject mismatched identity, missing or injected fields',async()=>{
 const h=await viewHarness();assert.deepEqual(parseLocalSession(h.metadata),h.metadata);
 assert.throws(()=>parseLocalSession({...h.metadata,accounts:[]}));assert.throws(()=>parseLocalSession({...h.metadata,scope:{...h.scope,scenarioId:'other'}}));
 assert.throws(()=>parseLocalReply({schemaVersion:1,requestId:'wrong',ok:true,data:null},'read'));
 assert.throws(()=>parseLocalReply({schemaVersion:1,requestId:'read',ok:false,error:{code:'QUERY_FAILED',message:'private'}},'read'));
});
test('controller restores an authorized connection then reads separate round and ticket results',async()=>{
 const h=await setup();try{const s=h.controller.snapshot();assert.equal(s.status,'connected');assert.equal(s.accountId,'alice');assert.equal(s.round.value.round.totalTickets,'6');assert.equal(s.entries.value.page.total,2);assert.equal(s.transaction.phase,'idle');}finally{h.dispose();}
});
test('account switch immediately removes old round, ticket and transaction values before new results arrive',async()=>{
 const h=await setup();try{await h.controller.readTransaction(h.ledger.read().transactions[0].ref.id);let release;
 h.intercept(async(body,base)=>{if(body.op==='entries'&&body.accountId==='bob')await new Promise(r=>{release=r;});return base(body);});
 h.controller.selectAccount('bob');const s=h.controller.snapshot();assert.equal(s.accountId,'bob');assert.equal(s.entries.value,null);assert.equal(s.transaction.value,null);assert.equal(s.round.value,null);
 await flush();release();await flush();assert.equal(h.controller.snapshot().entries.value.items[0].accountId,'bob');
 }finally{h.dispose();}
});
test('late success and late safe error cannot overwrite a newer account',async()=>{
 for(const error of [false,true]){const h=await setup();try{let release;
 h.intercept(async(body,base)=>{const result=await base(body);if(body.op==='entries'&&body.accountId==='alice')await new Promise(r=>{release=r;});return error&&body.accountId==='alice'?{schemaVersion:1,requestId:body.requestId,ok:false,error:{code:'QUERY_FAILED'}}:result;});
 const old=h.controller.readEntries();await flush();h.controller.selectAccount('bob');await flush();release();await old;await flush();
 const s=h.controller.snapshot();assert.equal(s.accountId,'bob');assert.equal(s.entries.phase,'ready');assert.equal(s.entries.value.query.viewer.accountId,'bob');
 }finally{h.dispose();}}
});
test('switching away and back still ignores a previous attempt for the same account',async()=>{
 const h=await setup();try{let release,held=false;
 h.intercept(async(body,base)=>{const data=await base(body);if(body.op==='round'&&!held){held=true;await new Promise(r=>{release=r;});data.data.round.totalTickets='999';}return data;});
 const old=h.controller.readRound();await flush();h.controller.selectAccount('bob');h.controller.selectAccount('alice');await flush();release();await old;
 assert.equal(h.controller.snapshot().round.value.round.totalTickets,'6');
 }finally{h.dispose();}
});
test('manual refresh creates a new query identity and no automatic retry or write command is emitted',async()=>{
 const h=await setup();try{const before=h.ledger.read();h.intercept(async body=>{throw Error(body.op+' private');});
 await h.controller.readRound();const count=h.calls.length;await flush();await flush();assert.equal(h.calls.length,count);
 assert.equal(h.controller.snapshot().round.phase,'error');assert.deepEqual(h.ledger.read(),before);
 assert.ok(h.calls.every(op=>['connect','session','round','entries','transaction','release','leaderboard'].includes(op)));
 }finally{h.dispose();}
});
test('an invalid or uncorrelated successful response is not presented as data or a zero balance',async()=>{
 const h=await setup();try{h.intercept(async(body,base)=>{const raw=await base(body);raw.requestId='unrelated';return raw;});await h.controller.readRound();
 assert.equal(h.controller.snapshot().round.phase,'error');assert.equal(h.controller.snapshot().round.value,null);
 }finally{h.dispose();}
});
test('lost session clears all account information rather than retaining a previously accepted view',async()=>{
 const h=await setup();try{h.service.close();await h.controller.readRound();const s=h.controller.snapshot();
 assert.equal(s.status,'disconnected');assert.equal(s.session,null);assert.equal(s.accountId,'');assert.equal(s.entries.value,null);
 }finally{h.dispose();}
});
test('controller stop prevents pending responses from updating observers and releases only its query slot',async()=>{
 const h=await setup();let notifications=0;const unsubscribe=h.controller.subscribe(()=>{notifications++;});let release;
 h.intercept(async(body,base)=>{const raw=await base(body);if(body.op==='round')await new Promise(r=>{release=r;});return raw;});
 const task=h.controller.readRound();await flush();h.controller.stop();const count=notifications;release();await task;await flush();
 assert.equal(notifications,count);assert.ok(h.calls.includes('release'));unsubscribe();h.dispose();
});
test('disconnect blocks reconnection until the pending disconnect response cannot clear a newer cookie',async()=>{
 const h=await setup();try{let release;
 h.intercept(async(body,base)=>{if(body.op==='disconnect')await new Promise(r=>{release=r;});return base(body);});
 const pending=h.controller.disconnect();assert.equal(h.controller.snapshot().status,'disconnecting');const count=h.calls.length;
 await h.controller.connect(testCode);assert.equal(h.calls.length,count);release();await pending;assert.equal(h.controller.snapshot().status,'disconnected');
 }finally{h.dispose();}
});
test('disconnected reads and invalid transaction input do not create unhandled requests or preserve stale results',async()=>{
 const h=await setup();try{await h.controller.readTransaction('invalid with spaces');assert.equal(h.controller.snapshot().transaction.phase,'error');
 await h.controller.disconnect();const count=h.calls.length;await h.controller.readRound();await h.controller.readEntries();await h.controller.readTransaction('a');assert.equal(h.calls.length,count);
 }finally{h.dispose();}
});
test('browser transport uses same-origin JSON, a timeout, and a bounded streaming response',async()=>{
 const original=globalThis.fetch;let captured,cancelled=false;
 try{
 globalThis.fetch=async(url,options)=>{captured={url,options};return new Response('{"ok":true}',{headers:{'content-type':'application/json'}});};
 assert.deepEqual(await browserLocalTransport({op:'session'}),{ok:true});assert.equal(captured.options.credentials,'same-origin');assert.ok(captured.options.signal);assert.equal(captured.options.method,'POST');
 globalThis.fetch=async()=>new Response(new ReadableStream({pull(controller){controller.enqueue(new Uint8Array(65537));},cancel(){cancelled=true;}}),{headers:{'content-type':'application/json'}});
 await assert.rejects(browserLocalTransport({op:'session'}));assert.equal(cancelled,true);
 }finally{globalThis.fetch=original;}
});
