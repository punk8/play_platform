import assert from 'node:assert/strict';
import test from 'node:test';
import {createRequire} from 'node:module';
import vm from 'node:vm';
import {LocalPurchaseController,purchaseInputError,purchaseBrowserTransport} from '../src/adapters/client/local-purchase-controller.ts';
import {parsePurchaseSession,parsePurchaseOverview,parsePurchaseReply} from '../src/adapters/client/local-purchase-wire.ts';
import {purchaseHarness,purchaseCode} from './local-purchase-fixtures.mjs';
const flush=async()=>{for(let i=0;i<25;i++)await new Promise(r=>setImmediate(r));};
async function setup(){
 const h=await purchaseHarness();let cookie;const calls=[];
 const transport=async body=>{calls.push(body);const r=await h.service.handle(body,cookie);if(r.cookie!==undefined)cookie='play402_local_purchase_session='+r.cookie;return r.body;};
 const c=new LocalPurchaseController(transport);c.start();await flush();await c.connect(purchaseCode);await flush();
 return {...h,c,calls,transport};
}
test('client enforces a purchase-specific grant, strict request echo and identity-bound live overview',async()=>{
 const h=await purchaseHarness(),cookie=await h.login(),session=parsePurchaseSession(h.metadata),raw=(await h.service.handle(h.body('overview',{accountId:'alice'}),cookie)).body.data;
 assert.throws(()=>parsePurchaseSession(h.metadata.binding));assert.throws(()=>parsePurchaseReply({schemaVersion:1,requestId:'wrong',ok:true,data:null},'right'));
 assert.throws(()=>parsePurchaseOverview({...raw,viewer:{...raw.viewer,accountId:'bob'}},session,'alice'));
 assert.throws(()=>parsePurchaseOverview({...raw,balanceAtoms:'-1'},session,'alice'));
 assert.throws(()=>parsePurchaseOverview({...raw,unitPriceAtoms:'1'},session,'alice'));
});
test('input hints use source-configured integer, cutoff, balance and ticket limits',async()=>{
 const h=await setup(),o=h.c.snapshot().overview;
 assert.equal(purchaseInputError('2',o),null);
 for(const input of ['','0','-1','1.5','1e2',' 2','11'])assert.equal(typeof purchaseInputError(input,o),'string');
 assert.equal(typeof purchaseInputError('1',{...o,status:'closed'}),'string');
 assert.equal(typeof purchaseInputError('2',{...o,balanceAtoms:'1'}),'string');h.c.stop();
});
test('client starts read-only and drafts before an explicit separate exact confirmation',async()=>{
 const h=await setup();assert.deepEqual(h.writes,[]);await h.c.draft('2');
 assert.equal(h.c.snapshot().transaction.transaction.status,'awaiting-confirmation');assert.deepEqual(h.writes,['submit']);
 await h.c.decide('confirm');assert.equal(h.c.snapshot().transaction.transaction.status,'confirmed');assert.equal(h.ledger.read().round.totalTickets,'2');
 assert.equal(h.calls.find(x=>x.op==='confirm').amountAtoms,'2000000');assert.ok(!h.calls.some(x=>['sync','initialize','execute'].includes(x.op)));h.c.stop();
});
test('client suppresses duplicate submit and confirmation clicks while requests are pending',async()=>{
 const h=await setup();await Promise.all([h.c.draft('2'),h.c.draft('2')]);assert.equal(h.calls.filter(x=>x.op==='draft').length,1);
 await Promise.all([h.c.decide('confirm'),h.c.decide('confirm')]);assert.equal(h.calls.filter(x=>x.op==='confirm').length,1);assert.equal(h.ledger.read().round.totalTickets,'2');h.c.stop();
});
test('client rejects a purchase without approving or executing it',async()=>{
 const h=await setup();await h.c.draft('2');await h.c.decide('reject');assert.equal(h.c.snapshot().transaction.transaction.status,'rejected');
 assert.equal(h.ledger.read().round.totalTickets,'0');assert.deepEqual(h.writes,['submit','decide']);h.c.stop();
});
test('account switch clears displayed private values immediately and ignores delayed previous account results',async()=>{
 const h=await setup();await h.c.draft('2');h.c.stop();let release;
 const c=new LocalPurchaseController(async b=>{const r=await h.transport(b);if(b.op==='overview'&&b.accountId==='alice')await new Promise(resolve=>{release=resolve;});return r;});
 c.start();while(!release)await flush();c.selectAccount('bob');
 assert.equal(c.snapshot().transaction,null);assert.equal(c.snapshot().overview,null);
 await flush();release();await flush();assert.equal(c.snapshot().accountId,'bob');assert.equal(c.snapshot().overview.viewer.accountId,'bob');assert.equal(c.snapshot().transaction,null);c.stop();
});
test('lost draft response is recovered from durable account records without resubmitting',async()=>{
 const h=await setup();h.c.stop();let lost=true;
 const c=new LocalPurchaseController(async b=>{const r=await h.transport(b);if(b.op==='draft'&&lost){lost=false;throw Error('offline');}return r;});
 c.start();await flush();await c.draft('2');assert.equal(c.snapshot().action,'unknown');assert.equal(c.snapshot().transaction,null);
 const count=h.writes.length;await c.refresh();assert.equal(c.snapshot().transaction.transaction.status,'awaiting-confirmation');assert.equal(h.writes.length,count);c.stop();
});
test('lost confirmation response cannot auto-buy and read recovery shows the existing confirmed purchase',async()=>{
 const h=await setup();await h.c.draft('2');h.c.stop();let lost=true;
 const c=new LocalPurchaseController(async b=>{const r=await h.transport(b);if(b.op==='confirm'&&lost){lost=false;throw Error('offline');}return r;});
 c.start();await flush();await c.decide('confirm');assert.equal(c.snapshot().action,'unknown');
 const before=h.ledger.read();await c.refresh();assert.equal(c.snapshot().transaction.transaction.status,'confirmed');assert.deepEqual(h.ledger.read(),before);c.stop();
});
test('reload restores a pending original transaction with no automatic approval',async()=>{
 const h=await setup();await h.c.draft('2');const id=h.c.snapshot().transaction.transaction.ref.id,before=h.ledger.read();h.c.stop();
 const c=new LocalPurchaseController(h.transport);c.start();await flush();assert.equal(c.snapshot().transaction.transaction.ref.id,id);assert.deepEqual(h.ledger.read(),before);c.stop();
});
test('wrong successful response echo fails closed and does not create a fake confirmation',async()=>{
 const h=await setup();await h.c.draft('2');h.c.stop();
 const c=new LocalPurchaseController(async b=>{const r=await h.transport(b);return b.op==='confirm'?{...r,requestId:'wrong'}:r;});
 c.start();await flush();await c.decide('confirm');assert.equal(c.snapshot().transaction,null);assert.equal(c.snapshot().action,'unknown');c.stop();
});
test('disconnect clears identity, blocks reconnect until completion and does not cancel persisted purchases',async()=>{
 const h=await setup();await h.c.draft('2');h.c.stop();let release;
 const c=new LocalPurchaseController(async b=>{if(b.op==='disconnect')await new Promise(r=>{release=r;});return h.transport(b);});
 c.start();await flush();const pending=c.disconnect();assert.equal(c.snapshot().transaction,null);assert.equal(c.snapshot().status,'disconnecting');
 const count=h.calls.filter(x=>x.op==='connect').length;await c.connect(purchaseCode);assert.equal(h.calls.filter(x=>x.op==='connect').length,count);
 release();await pending;assert.equal(c.snapshot().status,'disconnected');assert.equal(h.ledger.read().transactions[0].status,'awaiting-confirmation');c.stop();
});
test('client stop ignores a pending write reply and leaves persisted result recoverable',async()=>{
 const h=await setup();h.c.stop();let release;
 const c=new LocalPurchaseController(async b=>{const r=await h.transport(b);if(b.op==='draft')await new Promise(resolve=>{release=resolve;});return r;});
 c.start();await flush();const work=c.draft('2');while(!release)await flush();c.stop();const state=c.snapshot();release();await work;
 assert.equal(c.snapshot(),state);assert.equal(h.ledger.read().transactions.length,1);
});
test('purchase browser transport uses only its own same-origin endpoint and rejects oversized responses',async()=>{
 const original=globalThis.fetch;let calls=0;
 try{globalThis.fetch=async(url,options)=>{calls++;assert.equal(url,'/local-buy/api');assert.equal(options.credentials,'same-origin');assert.equal(options.headers['X-Local-Purchase'],'1');assert.ok(options.signal);return new Response('x'.repeat(65537),{headers:{'Content-Type':'application/json'}});};
  await assert.rejects(purchaseBrowserTransport({op:'overview'}));assert.equal(calls,1);
 }finally{globalThis.fetch=original;}
});
test('purchase browser bundle has no server, PostgreSQL, wallet or Node runtime dependency',async()=>{
 const {build}=createRequire(import.meta.resolve('tsx/package.json'))('esbuild');
 const result=await build({entryPoints:['src/adapters/client/local-purchase-controller.ts'],bundle:true,platform:'browser',format:'iife',globalName:'Purchase',write:false,metafile:true,logLevel:'silent'});
 assert.ok(Object.keys(result.metafile.inputs).every(p=>p.startsWith('src/adapters/client/')||p.startsWith('src/modules/foundation/')));
 const context=vm.createContext({TextEncoder,TextDecoder});vm.runInContext(result.outputFiles[0].text,context);
 assert.equal(vm.runInContext('typeof Purchase.LocalPurchaseController',context),'function');
 assert.equal(vm.runInContext('typeof process+typeof Buffer+typeof require',context),'undefinedundefinedundefined');
});
