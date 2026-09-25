import assert from 'node:assert/strict';
import test from 'node:test';
import {LocalPurchaseService} from '../src/server/local-purchase/service.ts';
import {LocalStorageError} from '../src/server/local-pg/errors.ts';
import {purchaseHarness,purchaseCode} from './local-purchase-fixtures.mjs';
import {parsePurchaseOverview,parsePurchaseSession,parsePurchaseTransaction} from '../src/adapters/client/local-purchase-wire.ts';
const draft=async(h,cookie,service=h.service,extra={})=>(await service.handle(h.draft(extra),cookie)).body.data.transaction;
test('purchase grant: no unauthenticated metadata, reads or writes',async()=>{
 const h=await purchaseHarness();for(const op of ['session','overview','draft','confirm','reject','transaction'])assert.equal((await h.service.handle(h.body(op,{accountId:'alice'}))).status,401);
 assert.deepEqual(h.reads,[]);assert.deepEqual(h.writes,[]);
});
test('purchase grant: read-only credentials and read-only cookies do not grant purchase access',async()=>{
 const h=await purchaseHarness();assert.equal((await h.service.handle(h.body('connect',{accessCode:'a'.repeat(64)}))).status,401);
 assert.equal((await h.service.handle(h.draft(),'play402_local_read_session='+'a'.repeat(64))).status,401);
});
test('purchase grant: explicit account allowlist and scenario ownership are enforced before writes',async()=>{
 const h=await purchaseHarness(['alice']),cookie=await h.login();
 assert.equal((await h.service.handle(h.draft({accountId:'bob'}),cookie)).status,403);
 for(const extra of [{scope:{...h.scope,scenarioId:'foreign'}},{actor:{accountId:'bob'}},{asset:{assetId:'other'}},{amountAtoms:'1'}])assert.equal((await h.service.handle({...h.draft(),...extra},cookie)).status,400);
 assert.deepEqual(h.writes,[]);
});
test('draft saves a recoverable exact-amount intent without reserving balance or tickets',async()=>{
 const h=await purchaseHarness(),cookie=await h.login(),before=h.ledger.read(),tx=await draft(h,cookie),after=h.ledger.read();
 assert.equal(tx.status,'awaiting-confirmation');assert.equal(tx.amountAtoms,'2000000');
 assert.deepEqual(after.balances,before.balances);assert.deepEqual(after.entries,[]);
 const overview=(await h.service.handle(h.body('overview',{accountId:'alice'}),cookie)).body.data;
 assert.equal(parsePurchaseOverview(overview,parsePurchaseSession(h.metadata),'alice').transactions[0].id,tx.ref.id);
});
test('explicit exact confirmation executes once and does not sync the query projection',async()=>{
 const h=await purchaseHarness(),cookie=await h.login(),tx=await draft(h,cookie);
 const reply=await h.service.handle(h.act('confirm',tx),cookie),value=parsePurchaseTransaction(reply.body.data,parsePurchaseSession(h.metadata),'alice',tx.ref.id);
 assert.equal(value.transaction.status,'confirmed');assert.equal(value.recordSync.state,'not-synced');
 assert.equal(h.ledger.read().round.totalTickets,'2');assert.equal(h.ledger.read().balances.find(b=>b.account.accountId==='alice'&&b.asset.assetId==='test-u').amountAtoms,'8000000');assert.equal(h.model.read().data.round.totalTickets,'0');
});
test('reject is terminal and neither debits funds nor permits later confirmation',async()=>{
 const h=await purchaseHarness(),cookie=await h.login(),tx=await draft(h,cookie);
 assert.equal((await h.service.handle(h.act('reject',tx),cookie)).body.data.transaction.status,'rejected');
 assert.equal((await h.service.handle(h.act('reject',tx),cookie)).status,200);
 assert.equal((await h.service.handle(h.act('confirm',tx),cookie)).status,409);assert.equal(h.ledger.read().round.totalTickets,'0');
});
test('repeated draft and confirmed requests return the same purchase without extra history writes',async()=>{
 const h=await purchaseHarness(),cookie=await h.login(),req=h.draft(),tx=(await h.service.handle(req,cookie)).body.data.transaction;
 await h.service.handle(h.act('confirm',tx),cookie);const before=h.ledger.read();
 assert.equal((await h.service.handle(req,cookie)).body.data.transaction.ref.id,tx.ref.id);
 assert.equal((await h.service.handle(h.act('confirm',tx),cookie)).body.data.transaction.status,'confirmed');assert.deepEqual(h.ledger.read(),before);
});
test('same purchase ID with changed quantity conflicts and incorrect confirmation amount never approves',async()=>{
 const h=await purchaseHarness(),cookie=await h.login(),req=h.draft(),tx=(await h.service.handle(req,cookie)).body.data.transaction,before=h.ledger.read();
 assert.equal((await h.service.handle({...req,ticketCount:'3'},cookie)).status,409);
 assert.equal((await h.service.handle(h.act('confirm',tx,{amountAtoms:'1'}),cookie)).status,400);assert.deepEqual(h.ledger.read(),before);
});
test('cross-account known and missing transaction IDs expose the same not-found response',async()=>{
 const h=await purchaseHarness(),cookie=await h.login(),tx=await draft(h,cookie);
 for(const id of [tx.ref.id,'missing'])assert.equal((await h.service.handle(h.body('transaction',{accountId:'bob',transactionId:id}),cookie)).status,404);
 assert.equal((await h.service.handle(h.act('confirm',tx,{accountId:'bob'}),cookie)).status,404);
});
test('concurrent duplicate confirmations cannot charge or allocate twice',async()=>{
 const h=await purchaseHarness(),cookie=await h.login(),tx=await draft(h,cookie);
 const replies=await Promise.all(Array.from({length:6},()=>h.service.handle(h.act('confirm',tx),cookie)));
 assert.ok(replies.every(r=>r.status===200));assert.equal(h.ledger.read().round.totalTickets,'2');assert.equal(h.ledger.read().history.length,3);
});
test('concurrent confirm versus reject has only one permitted decision and no duplicate debit',async()=>{
 const h=await purchaseHarness(),cookie=await h.login(),tx=await draft(h,cookie);
 const replies=await Promise.all([h.service.handle(h.act('confirm',tx),cookie),h.service.handle(h.act('reject',tx),cookie)]);
 assert.equal(replies.filter(r=>r.status===409).length,1);assert.ok(['confirmed','rejected'].includes(h.ledger.read().transactions[0].status));
 assert.ok(['0','2'].includes(h.ledger.read().round.totalTickets));
});
test('execution rechecks cutoff after confirmation instead of moving a purchase to another round',async()=>{
 const h=await purchaseHarness(),cookie=await h.login(),tx=await draft(h,cookie);h.advance(2000);
 const reply=await h.service.handle(h.act('confirm',tx),cookie);assert.equal(reply.body.data.transaction.receipt.reason,'ROUND_CLOSED');assert.equal(h.ledger.read().round.totalTickets,'0');
});
test('execution checks configured limits even when a caller bypasses UI validation',async()=>{
 const h=await purchaseHarness(),cookie=await h.login(),tx=await draft(h,cookie,h.service,{ticketCount:'11'});
 assert.equal((await h.service.handle(h.act('confirm',tx),cookie)).body.data.transaction.receipt.reason,'PURCHASE_LIMIT');
 assert.equal(h.ledger.read().balances.find(b=>b.account.accountId==='alice'&&b.asset.assetId==='test-u').amountAtoms,'10000000');
});
test('lost approval acknowledgement leaves an approved record without automatically executing',async()=>{
 const h=await purchaseHarness();let lose=true;
 const service=new LocalPurchaseService({...h.writer,apply:async(s,c)=>{const r=await h.writer.apply(s,c);if(c.type==='decide'&&lose){lose=false;throw new LocalStorageError('WRITE_OUTCOME_UNKNOWN','private');}return r;}},h.reader,h.metadata,purchaseCode),cookie=await h.login(service),tx=await draft(h,cookie,service);
 assert.equal((await service.handle(h.act('confirm',tx),cookie)).body.error.code,'WRITE_UNKNOWN');assert.equal(h.ledger.read().transactions[0].status,'approved');assert.equal(h.ledger.read().round.totalTickets,'0');
 await service.handle(h.body('overview',{accountId:'alice'}),cookie);assert.equal(h.ledger.read().round.totalTickets,'0');
 assert.equal((await service.handle(h.act('confirm',tx),cookie)).body.data.transaction.status,'confirmed');
});
test('lost execution acknowledgement is recovered by read, never another purchase',async()=>{
 const h=await purchaseHarness();let lose=true;
 const service=new LocalPurchaseService({...h.writer,apply:async(s,c)=>{const r=await h.writer.apply(s,c);if(c.type==='execute'&&lose){lose=false;throw new LocalStorageError('WRITE_OUTCOME_UNKNOWN','private');}return r;}},h.reader,h.metadata,purchaseCode),cookie=await h.login(service),tx=await draft(h,cookie,service);
 assert.equal((await service.handle(h.act('confirm',tx),cookie)).body.error.code,'WRITE_UNKNOWN');const before=h.ledger.read();
 assert.equal((await service.handle(h.body('transaction',{accountId:'alice',transactionId:tx.ref.id}),cookie)).body.data.transaction.status,'confirmed');
 assert.deepEqual(h.ledger.read(),before);
});
test('revocation during a pending source read prevents a new write from beginning',async()=>{
 const h=await purchaseHarness();let release;
 const service=new LocalPurchaseService({...h.writer,inspect:()=>new Promise(r=>{release=()=>r(h.ledger.read());})},h.reader,h.metadata,purchaseCode),cookie=await h.login(service);
 const pending=service.handle(h.draft(),cookie);await service.handle(h.body('disconnect'),cookie);release();
 assert.equal((await pending).status,401);assert.deepEqual(h.writes,[]);
});
test('revocation after approval preserves approval but prevents subsequent automatic execution',async()=>{
 const h=await purchaseHarness();let release;
 const service=new LocalPurchaseService({...h.writer,apply:async(s,c)=>{const r=await h.writer.apply(s,c);if(c.type==='decide')await new Promise(resolve=>{release=resolve;});return r;}},h.reader,h.metadata,purchaseCode),cookie=await h.login(service),tx=await draft(h,cookie,service);
 const pending=service.handle(h.act('confirm',tx),cookie);while(!release)await new Promise(r=>setImmediate(r));
 await service.handle(h.body('disconnect'),cookie);release();assert.equal((await pending).status,401);
 assert.equal(h.ledger.read().transactions[0].status,'approved');assert.equal(h.ledger.read().round.totalTickets,'0');
});
test('service restart restores account records only after a new grant and never executes pending work',async()=>{
 const h=await purchaseHarness(),cookie=await h.login(),tx=await draft(h,cookie);h.service.close();
 const service=new LocalPurchaseService(h.writer,h.reader,h.metadata,purchaseCode);assert.equal((await service.handle(h.body('session'),cookie)).status,401);
 const fresh=await h.login(service),before=h.ledger.read();const data=(await service.handle(h.body('overview',{accountId:'alice'}),fresh)).body.data;
 assert.equal(data.transactions[0].id,tx.ref.id);assert.deepEqual(h.ledger.read(),before);
});
test('unknown commands and internal exceptions do not expose private diagnostics or enable unrelated writes',async()=>{
 const h=await purchaseHarness(),cookie=await h.login();
 for(const op of ['sync','initialize','advance','reset','refund','execute'])assert.equal((await h.service.handle(h.body(op,{accountId:'alice'}),cookie)).status,400);
 const service=new LocalPurchaseService({...h.writer,inspect:async()=>{throw Error('private database password');}},h.reader,h.metadata,purchaseCode),other=await h.login(service),r=await service.handle(h.body('overview',{accountId:'alice'}),other);
 assert.equal(r.body.error.code,'QUERY_FAILED');assert.equal(JSON.stringify(r).includes('private'),false);assert.deepEqual(h.writes,[]);
});
