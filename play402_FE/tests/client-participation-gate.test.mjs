import assert from 'node:assert/strict';
import test from 'node:test';
import { ParticipationResponseGate } from '../src/adapters/client/participation-response-gate.ts';
import { clientParticipationSetup,clone } from './client-participation-fixtures.mjs';
import { virtualAccount } from '../src/modules/foundation/references.ts';
import { queryFailure,MockQueryError } from '../src/adapters/mock/query-errors.ts';

test('current round, page and transaction responses are accepted once with their own resource kind',async()=>{
 const h=await clientParticipationSetup(),tx=h.ledger.read().transactions[0];
 for(const [request,response]of [[h.roundRequest(),h.roundResult()],[h.request(),await h.page()],[h.transactionRequest(tx),h.transactionResult(tx)]]){
  const gate=new ParticipationResponseGate(),ticket=gate.begin(request),result=gate.receive(ticket,clone(response));
  assert.equal(result.kind,'accepted');assert.equal(result.resource,request.kind);assert.deepEqual(result.value,response);
  assert.equal(gate.receive(ticket,response).kind,'ignored');assert.equal(gate.receiveTransportFailure(ticket).kind,'ignored');
 }
});
test('changing account discards old successes and errors without reading their payload',async()=>{
 const h=await clientParticipationSetup(),gate=new ParticipationResponseGate(),old=gate.begin(h.request());
 const req=h.request({viewer:virtualAccount(h.scope,'bob'),requestId:'bob'}),current=gate.begin(req);
 let accessed=false;const bad=new Proxy({}, {getPrototypeOf(){accessed=true;throw Error('must not inspect');}});
 assert.equal(gate.receive(old,bad).kind,'ignored');assert.equal(gate.receiveError(old,bad).kind,'ignored');assert.equal(accessed,false);
 assert.equal(gate.receive(current,await h.page(req)).kind,'accepted');
});
test('switching scope, scenario revision, environment, selected round or asset invalidates old attempts',async()=>{
 const h=await clientParticipationSetup(),req=h.request(),page=await h.page();
 for(const change of [
  {...req,round:{...req.round,ruleVersion:'other'}},{...req,asset:{...req.asset,decimals:18}},
  ...['scenarioId','environmentId','scenarioRevision'].map(key=>{const scope={...h.scope,[key]:key==='scenarioRevision'?1:'other'};return {...req,scope,viewer:virtualAccount(scope,'alice'),round:{...req.round,scope},asset:{...req.asset,scope}};}),
 ]){
  const gate=new ParticipationResponseGate(),old=gate.begin(req);gate.begin(change);assert.equal(gate.receive(old,page).kind,'ignored');
 }
});
test('same request ID or switching away and back cannot revive a prior attempt',async()=>{
 const h=await clientParticipationSetup(),page=await h.page(),gate=new ParticipationResponseGate();
 const first=gate.begin(h.request());gate.begin(h.roundRequest());const latest=gate.begin(h.request());
 assert.equal(gate.receive(first,page).kind,'ignored');assert.equal(gate.receive(latest,page).kind,'accepted');
});
test('controlled asynchronous responses cannot overwrite a later account result',async()=>{
 const h=await clientParticipationSetup(),gate=new ParticipationResponseGate();let resolve;const delayed=new Promise(r=>{resolve=r;});
 const old=gate.begin(h.request());let displayed;
 const pending=delayed.then(value=>{const accepted=gate.receive(old,value);if(accepted.kind==='accepted')displayed=accepted.value;});
 const req=h.request({viewer:virtualAccount(h.scope,'bob')}),current=gate.begin(req);
 const result=gate.receive(current,await h.page(req));displayed=result.value;resolve(await h.page());await pending;
 assert.equal(displayed.query.viewer.accountId,'bob');
});
test('discarded, cancelled and disposed tickets never update the result slot',async()=>{
 const h=await clientParticipationSetup(),page=await h.page(),gate=new ParticipationResponseGate();
 let old=gate.begin(h.request());gate.invalidate();assert.equal(gate.receive(old,page).kind,'ignored');
 old=gate.begin(h.request());const latest=gate.begin(h.request());assert.equal(gate.cancel(old),false);
 assert.equal(gate.cancel(latest),true);assert.equal(gate.receive(latest,page).kind,'ignored');
 const last=gate.begin(h.request());gate.dispose();assert.equal(gate.receive(last,page).kind,'ignored');assert.throws(()=>gate.begin(h.request()));
});
test('another gate or a copied request ticket is not the active attempt',async()=>{
 const h=await clientParticipationSetup(),page=await h.page(),a=new ParticipationResponseGate(),b=new ParticipationResponseGate(),ticket=a.begin(h.request());
 assert.equal(a.receive(b.begin(h.request()),page).kind,'ignored');assert.equal(a.receive({...ticket},page).kind,'ignored');
 assert.equal(a.receive(ticket,page).kind,'accepted');
});
test('wrong result kind or account is rejected without consuming the valid pending ticket',async()=>{
 const h=await clientParticipationSetup(),page=await h.page(),gate=new ParticipationResponseGate(),ticket=gate.begin(h.request());
 assert.equal(gate.receive(ticket,h.roundResult()).kind,'rejected');
 assert.equal(gate.receive(ticket,await h.page(h.request({viewer:virtualAccount(h.scope,'bob')}))).kind,'rejected');
 assert.equal(gate.receive(ticket,{...page,requestId:'wrong'}).kind,'rejected');assert.equal(gate.receive(ticket,page).kind,'accepted');
});
test('round scope and transaction identity, selected asset precision and rule version are bound',async()=>{
 const h=await clientParticipationSetup(),tx=h.ledger.read().transactions[0],gate=new ParticipationResponseGate();
 const round=clone(h.roundResult());round.scope.scenarioId='other';
 assert.equal(gate.receive(gate.begin(h.roundRequest()),round).kind,'rejected');
 for(const edit of [r=>{r.transaction={...r.transaction,id:'other'};},r=>{r.asset={...r.asset,decimals:18};},r=>{r.round={...r.round,ruleVersion:'other'};} ]){
  const req=clone(h.transactionRequest(tx));edit(req);assert.equal(gate.receive(gate.begin(req),h.transactionResult(tx)).kind,'rejected');
 }
});
test('next page must preserve snapshot, revisions, observed data, total, cursor and target offset',async()=>{
 const h=await clientParticipationSetup(),first=await h.page(),req=h.request({cursor:first.page.nextCursor}),next=await h.page(req);
 const gate=new ParticipationResponseGate(),ticket=gate.begin(req,first);
 for(const edit of [
  p=>{p.snapshot.snapshotId='other';},p=>{p.snapshot.checkpoint.sourceDigest='a'.repeat(64);},
  p=>{p.snapshot.checkpoint.observedAtMs++;},p=>{p.snapshot.projectionRevision++;},
  p=>{p.page.cursor='other';},p=>{p.page.total++;p.page.nextCursor='more';},p=>{p.page.offset=0;p.page.nextCursor='more';},
 ]){const bad=clone(next);edit(bad);assert.equal(gate.receive(ticket,bad).kind,'rejected');}
 assert.equal(gate.receive(ticket,next).kind,'accepted');
});
test('next pages cannot duplicate or overlap previous page ticket ranges',async()=>{
 const h=await clientParticipationSetup(),first=await h.page(),req=h.request({cursor:first.page.nextCursor}),next=await h.page(req),gate=new ParticipationResponseGate();
 const bad=clone(next);bad.items[0]={...first.items[0]};
 assert.equal(gate.receive(gate.begin(req,first),bad).kind,'rejected');
 const overlap=clone(next);overlap.items[0].firstTicket='2';overlap.items[0].lastTicket='2';
 assert.equal(gate.receive(gate.begin(req,first),overlap).kind,'rejected');
 assert.equal(gate.receive(gate.begin(req,first),next).kind,'accepted');
});
test('same-page retries must preserve contents rather than accepting changed rows under the same cursor',async()=>{
 const h=await clientParticipationSetup(),page=await h.page(),req=h.request({cursor:page.page.cursor}),gate=new ParticipationResponseGate();
 const bad=clone(page);bad.items[0].firstTicket='10';bad.items[0].lastTicket='11';
 assert.equal(gate.receive(gate.begin(req,page),bad).kind,'rejected');
 assert.equal(gate.receive(gate.begin(req,page),page).kind,'accepted');
});
test('fresh requests require first page while continuation requires matching prior evidence',async()=>{
 const h=await clientParticipationSetup(),first=await h.page(),req=h.request({cursor:first.page.nextCursor}),next=await h.page(req),gate=new ParticipationResponseGate();
 assert.throws(()=>gate.begin(req));assert.throws(()=>gate.begin(h.request(),first));
 assert.throws(()=>gate.begin({...req,cursor:'unrelated'},first));assert.throws(()=>gate.begin({...req,sort:'source-desc'},first));
 assert.equal(gate.receive(gate.begin(h.request()),next).kind,'rejected');
});
test('reverse-order continuation is checked against the previous page in the same direction',async()=>{
 const h=await clientParticipationSetup(),first=await h.page(h.request({sort:'source-desc'})),req=h.request({sort:'source-desc',cursor:first.page.nextCursor});
 const gate=new ParticipationResponseGate();assert.equal(gate.receive(gate.begin(req,first),await h.page(req)).kind,'accepted');
});
test('current query errors expose safe codes only, and transport errors never invent a purchase outcome',async()=>{
 const h=await clientParticipationSetup(),tx=h.ledger.read().transactions[0],gate=new ParticipationResponseGate(),req=h.transactionRequest(tx);
 const ticket=gate.begin(req),raw=clone(queryFailure(req.requestId,new MockQueryError('SOURCE_UNAVAILABLE')));raw.error.message='private-test-message';
 assert.deepEqual(gate.receiveError(ticket,raw),{kind:'accepted-error',requestId:req.requestId,code:'SOURCE_UNAVAILABLE'});
 const transport=gate.receiveTransportFailure(gate.begin(req));assert.deepEqual(transport,{kind:'accepted-transport-error',requestId:req.requestId});
 assert.equal(h.ledger.read().transactions[0].status,'confirmed');
});
test('malformed or unrelated current errors do not consume an active valid result',async()=>{
 const h=await clientParticipationSetup(),gate=new ParticipationResponseGate(),ticket=gate.begin(h.roundRequest());
 for(const raw of [{schemaVersion:1,requestId:'other',error:{code:'INTERNAL_ERROR',message:'test'}},{schemaVersion:1,requestId:'read',error:{code:'PURCHASE_FAILED',message:'test'}}])
  assert.equal(gate.receiveError(ticket,raw).kind,'rejected');
 assert.equal(gate.receive(ticket,h.roundResult()).kind,'accepted');
});
test('invalid new requests preserve current ticket and request/results are copied and frozen',async()=>{
 const h=await clientParticipationSetup(),raw=clone(h.request()),gate=new ParticipationResponseGate(),ticket=gate.begin(raw);
 assert.throws(()=>gate.begin({...raw,pageSize:0}));raw.viewer.accountId='bob';
 const page=clone(await h.page()),accepted=gate.receive(ticket,page);page.items[0].amountAtoms='1';
 assert.equal(ticket.request.viewer.accountId,'alice');assert.equal(accepted.value.items[0].amountAtoms,'2000000');assert.ok(Object.isFrozen(accepted.value.items[0]));
});
test('in-process reentrancy during request setup cannot resurrect an invalidated attempt',async()=>{
 const h=await clientParticipationSetup();
 for(const action of ['dispose','invalidate','begin']){
  const gate=new ParticipationResponseGate();let entered=false,latest;
  const proxy=new Proxy(h.roundRequest(),{getPrototypeOf(target){if(!entered){entered=true;if(action==='begin')latest=gate.begin(h.roundRequest());else gate[action]();}return Reflect.getPrototypeOf(target);}});
  assert.throws(()=>gate.begin(proxy));if(latest)assert.equal(gate.receive(latest,h.roundResult()).kind,'accepted');
 }
});
test('newer request begun during result validation defeats the old result',async()=>{
 const h=await clientParticipationSetup(),gate=new ParticipationResponseGate(),old=gate.begin(h.roundRequest());let latest;
 const proxy=new Proxy(h.roundResult(),{getPrototypeOf(target){if(!latest)latest=gate.begin(h.roundRequest());return Reflect.getPrototypeOf(target);}});
 assert.equal(gate.receive(old,proxy).kind,'ignored');assert.equal(gate.receive(latest,h.roundResult()).kind,'accepted');
});
test('late rejected promise cannot replace a newer successful state',async()=>{
 const h=await clientParticipationSetup(),gate=new ParticipationResponseGate(),old=gate.begin(h.roundRequest());let reject;
 const task=new Promise((_,no)=>{reject=no;}).catch(()=>gate.receiveTransportFailure(old));
 assert.equal(gate.receive(gate.begin(h.roundRequest()),h.roundResult()).kind,'accepted');
 reject(Error('private'));assert.equal((await task).kind,'ignored');
});
