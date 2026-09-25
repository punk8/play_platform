import assert from 'node:assert/strict';
import test from 'node:test';
import { parseParticipationRoundResult,parseParticipationPage,parseParticipationTransactionResult,parseParticipationRequest,participationRequestKey,parseParticipationFailure } from '../src/adapters/client/participation-view-contract.ts';
import { clientParticipationSetup,clone } from './client-participation-fixtures.mjs';
import { participationInitialization,submitCommand,approveCommand } from './participation-fixtures.mjs';
import { virtualAccount } from '../src/modules/foundation/references.ts';
import { queryFailure,MockQueryError } from '../src/adapters/mock/query-errors.ts';

test('client round representation round-trips actual query data and is independently frozen',async()=>{
 const h=await clientParticipationSetup(),raw=clone(h.roundResult()),parsed=parseParticipationRoundResult(raw);
 assert.deepEqual(parsed,h.roundResult());raw.round.totalTickets='99';assert.equal(parsed.round.totalTickets,'6');
 assert.ok(Object.isFrozen(parsed.round.limits)&&Object.isFrozen(parsed.checkpoint));
});
test('round zero values, before-open, open, closed and behind states remain distinct',async()=>{
 const input=participationInitialization();input.round.opensAtMs=1100;
 const h=await clientParticipationSetup(input,false);
 assert.equal(parseParticipationRoundResult(h.roundResult()).round.status,'not-open');
 h.advance(1100);h.model.sync();assert.equal(parseParticipationRoundResult(h.roundResult()).round.status,'open');
 h.advance(2000,'close');assert.equal(parseParticipationRoundResult(h.roundResult()).freshness.state,'behind');
 h.model.sync();assert.equal(parseParticipationRoundResult(h.roundResult()).round.status,'closed');
});
test('round money, unit precision, participation counts, caps and cutoff status cannot contradict each other',async()=>{
 const h=await clientParticipationSetup(),value=h.roundResult();
 for(const edit of [
  x=>{x.round.unitPriceAtoms='1';},x=>{x.round.participationAmountAtoms='1';},x=>{x.round.participantCount=4;},
  x=>{x.round.successfulPurchases=0;},x=>{x.round.totalTickets='100';},x=>{x.round.limits.roundTickets='1';},
  x=>{x.round.status='closed';},x=>{x.round.closesAtMs=x.round.opensAtMs;},
  x=>{x.round.asset.decimals=18;},x=>{x.round.asset.scope.scenarioId='other';},
 ]){const bad=clone(value);edit(bad);assert.throws(()=>parseParticipationRoundResult(bad));}
});
test('projection progress rejects future positions, false freshness and impossible revision counts',async()=>{
 const h=await clientParticipationSetup(),value=h.roundResult();
 for(const edit of [
  x=>{x.checkpoint.journalRevision=999;},x=>{x.freshness.state='behind';},x=>{x.projectionRevision=999;},
  x=>{x.checkpoint.sourceDigest='bad';},x=>{x.checkpoint.clockRevision=99;},x=>{x.freshness.sourceClockRevision=-1;},
 ]){const bad=clone(value);edit(bad);assert.throws(()=>parseParticipationRoundResult(bad));}
});
test('actual first, next, last, empty and descending account pages parse without changing values',async()=>{
 const h=await clientParticipationSetup();
 for(const patch of [{},{sort:'source-desc'},{viewer:virtualAccount(h.scope,'bob')},{pageSize:20}]){
  let req=h.request(patch),page;
  do {page=await h.page(req);assert.deepEqual(parseParticipationPage(clone(page),h.binding()),page);req={...req,cursor:page.page.nextCursor};}while(req.cursor!==null);
 }
 const empty=await clientParticipationSetup(undefined,false);
 assert.equal(parseParticipationPage(await empty.page(),empty.binding()).page.total,0);
});
test('ticket ownership, round, asset, price and inclusive range are all checked',async()=>{
 const h=await clientParticipationSetup(),page=await h.page();
 for(const edit of [
  x=>{x.items[0].accountId='bob';},x=>{x.items[0].roundId='other';},x=>{x.items[0].ruleVersion='wrong';},
  x=>{x.items[0].assetId='other';},x=>{x.items[0].amountAtoms='1';},x=>{x.items[0].firstTicket='0';},
  x=>{x.items[0].lastTicket='1';},x=>{x.items[0].ticketCount='0';},x=>{x.items[0].recordedAtMs=9999;},
  x=>{x.items[0].eventType='chain.paid';},
 ]){const bad=clone(page);edit(bad);assert.throws(()=>parseParticipationPage(bad,h.binding()));}
});
test('duplicate or overlapping tickets and wrong within-page order are rejected',async()=>{
 const h=await clientParticipationSetup(),page=await h.page(h.request({pageSize:2}));
 for(const edit of [
  x=>{x.items[1]={...x.items[0]};},x=>{x.items[1].eventId=x.items[0].eventId;},
  x=>{x.items[1].transactionId=x.items[0].transactionId;},x=>{x.items.reverse();},
  x=>{x.items[1].firstTicket='2';x.items[1].lastTicket='2';},
 ]){const bad=clone(page);edit(bad);assert.throws(()=>parseParticipationPage(bad,h.binding()));}
});
test('fixed snapshot metadata, paging dimensions and local-only schema are strict',async()=>{
 const h=await clientParticipationSetup(),page=await h.page();
 for(const edit of [
  x=>{x.schemaVersion=2;},x=>{x.snapshot.executionKind='no-funds-test';},x=>{x.snapshot.freshness='current';},
  x=>{x.snapshot.scope.scenarioId='other';},x=>{x.page.offset=1;},x=>{x.page.total=0;},
  x=>{x.page.nextCursor=null;},x=>{x.page.nextCursor=x.page.cursor;},x=>{x.items=[];},
  x=>{x.items[0].chainId=1;},
 ]){const bad=clone(page);edit(bad);assert.throws(()=>parseParticipationPage(bad,h.binding()));}
});
test('transaction awaiting, approved, rejected, confirmed and failed round-trip current source states',async()=>{
 const h=await clientParticipationSetup(undefined,false);
 let tx=h.ledger.apply(submitCommand(h.scope,'pending')).transaction;
 assert.deepEqual(parseParticipationTransactionResult(h.transactionResult(tx)),h.transactionResult(tx));
 h.ledger.apply(approveCommand(h.scope,tx));assert.equal(parseParticipationTransactionResult(h.transactionResult(tx)).transaction.status,'approved');
 const reject=h.ledger.apply(submitCommand(h.scope,'reject')).transaction;
 h.ledger.apply({type:'decide',context:h.clock.read().context,commandId:'reject-it',actor:reject.actor,transaction:reject.ref,decision:'reject'});
 assert.equal(parseParticipationTransactionResult(h.transactionResult(reject)).transaction.status,'rejected');
 tx=h.buy('good');assert.equal(parseParticipationTransactionResult(h.transactionResult(tx)).recordSync.state,'not-synced');
 h.model.sync();assert.equal(parseParticipationTransactionResult(h.transactionResult(tx)).recordSync.state,'synced');
 h.advance(2000);tx=h.buy('late');assert.equal(parseParticipationTransactionResult(h.transactionResult(tx)).transaction.status,'failed');
});
test('transaction approval, receipt and source observation must agree with the original intent',async()=>{
 const h=await clientParticipationSetup(),tx=h.ledger.read().transactions[0],value=h.transactionResult(tx);
 for(const edit of [
  x=>{delete x.transaction.approval;},x=>{x.transaction.approval.amountAtoms='1';},x=>{x.transaction.approval.accountId='bob';},
  x=>{x.transaction.approval.approvedAtMs=9999;},x=>{x.transaction.amountAtoms='1';},
  x=>{x.transaction.receipt.transactionId='other';},x=>{x.transaction.receipt.accountId='bob';},
  x=>{x.transaction.receipt.firstTicket='0';},x=>{x.transaction.receipt.amountAtoms='1';},
  x=>{x.transaction.receipt.outcome='failed';},x=>{x.transaction.receipt.recordedAtMs=9999;},
  x=>{x.viewer.accountId='bob';},x=>{x.observedAtMs=999;},x=>{x.sourceJournalRevision=1;},
 ]){const bad=clone(value);edit(bad);assert.throws(()=>parseParticipationTransactionResult(bad));}
});
test('successful ticket sync is not applicable to failed/pending transactions and requires a projection',async()=>{
 const h=await clientParticipationSetup(),tx=h.ledger.read().transactions[0],value=h.transactionResult(tx);
 assert.throws(()=>parseParticipationTransactionResult({...value,recordSync:{state:'synced',projectionRevision:null}}));
 assert.throws(()=>parseParticipationTransactionResult({...value,recordSync:{state:'not-applicable',projectionRevision:0}}));
 const pending=h.ledger.apply(submitCommand(h.scope,'pending')).transaction,raw=clone(h.transactionResult(pending));
 raw.recordSync.state='synced';assert.throws(()=>parseParticipationTransactionResult(raw));
 raw.recordSync.state='not-applicable';raw.transaction.receipt=value.transaction.receipt;assert.throws(()=>parseParticipationTransactionResult(raw));
});
test('failed receipts reject arbitrary reason codes and injected successful ticket fields',async()=>{
 const h=await clientParticipationSetup(undefined,false);h.advance(2000);const tx=h.buy('late'),value=h.transactionResult(tx);
 for(const edit of [x=>{x.transaction.receipt.reason='REFUNDED';},x=>{x.transaction.receipt.firstTicket='1';},x=>{x.transaction.status='confirmed';}]){
  const bad=clone(value);edit(bad);assert.throws(()=>parseParticipationTransactionResult(bad));
 }
});
test('request identity binds kind, scope, account, round, asset definition, transaction and paging',async()=>{
 const h=await clientParticipationSetup(),req=h.request(),key=participationRequestKey(req);
 assert.equal(key,participationRequestKey({...req,requestId:'another',cursor:'another'}));
 for(const patch of [{viewer:virtualAccount(h.scope,'bob')},{asset:{...req.asset,decimals:18}},{round:{...req.round,ruleVersion:'other'}},{sort:'source-desc'},{pageSize:2}]){
  assert.notEqual(participationRequestKey({...req,...patch}),key);
 }
 assert.throws(()=>parseParticipationRequest({...h.roundRequest(),cursor:null}));
 assert.throws(()=>parseParticipationRequest({...req,asset:{...req.asset,origin:'chain'}}));
});
test('input accessors, hidden fields, sparse arrays, custom iterators, cycles and oversized JSON are refused',async()=>{
 const h=await clientParticipationSetup(),page=await h.page();let touched=false;
 const getter=clone(page);Object.defineProperty(getter.items[0],'amountAtoms',{enumerable:true,get(){touched=true;return '1';}});
 const hidden=clone(page);Object.defineProperty(hidden,'secret',{value:'secret',enumerable:false});
 const iter=clone(page);Object.defineProperty(iter.items,Symbol.iterator,{value(){touched=true;return [][Symbol.iterator]();}});
 const cycle=clone(page);cycle.items[0].cycle=cycle;
 for(const bad of [getter,hidden,iter,cycle,{...page,items:Array(1)},{...page,requestId:'x'.repeat(70000)}])assert.throws(()=>parseParticipationPage(bad,h.binding()));
 assert.equal(touched,false);
});
test('large integer values and configured 0, 6 and 18 decimal assets remain exact',async()=>{
 for(const decimals of [0,6,18]){
  const initial=participationInitialization(),count='9007199254740993',amount=(BigInt(count)*10n**BigInt(decimals)).toString();
  initial.assets.assets[0].decimals=decimals;initial.assets.balances[0].amountAtoms=amount;
  initial.round.limits={perPurchaseTickets:count,perAccountTickets:count,roundTickets:count};
  const h=await clientParticipationSetup(initial,false),state=h.ledger.read();
  const tx=h.ledger.apply({...submitCommand(h.scope,'huge',count),asset:state.vault.asset}).transaction;
  h.ledger.apply(approveCommand(h.scope,tx));h.ledger.apply({type:'execute',context:h.clock.read().context,commandId:'exec-huge',transaction:tx.ref});h.model.sync();
  assert.equal(parseParticipationRoundResult(h.roundResult()).round.participationAmountAtoms,amount);
  assert.equal(parseParticipationPage(await h.page(),h.binding()).items[0].lastTicket,count);
  assert.equal(parseParticipationTransactionResult(h.transactionResult(tx)).transaction.amountAtoms,amount);
 }
});
test('known query failures expose only a safe code, never raw messages or exception fields',()=>{
 const raw=clone(queryFailure('read',new MockQueryError('SOURCE_UNAVAILABLE')));raw.error.message='test-secret-details';
 assert.deepEqual(parseParticipationFailure(raw),{requestId:'read',code:'SOURCE_UNAVAILABLE'});
 assert.throws(()=>parseParticipationFailure({...raw,error:{...raw.error,code:'PURCHASE_FAILED'}}));
 assert.throws(()=>parseParticipationFailure({...raw,stack:'private'}));
});
