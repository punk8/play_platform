import assert from 'node:assert/strict';
import test from 'node:test';
import { parseParticipationPage, parseParticipationRoundResult, parseParticipationTransactionResult } from '../src/adapters/client/participation-view-contract.ts';
import { copyParticipationJson } from '../src/adapters/client/participation-client-values.ts';
import { ParticipationResponseGate } from '../src/adapters/client/participation-response-gate.ts';
import { clientParticipationSetup, clone } from './client-participation-fixtures.mjs';

test('review: every required top-level field in successful representations is required at runtime',async()=>{
 const h=await clientParticipationSetup(),tx=h.ledger.read().transactions[0];
 for(const [value,parse] of [[h.roundResult(),parseParticipationRoundResult],[h.transactionResult(tx),parseParticipationTransactionResult],[await h.page(),value=>parseParticipationPage(value,h.binding())]]){
  for(const key of Object.keys(value)){const bad=clone(value);delete bad[key];assert.throws(()=>parse(bad),key);}
 }
});
test('review: JSON byte/depth bounds and exact integer representation cannot be bypassed',async()=>{
 assert.equal(copyParticipationJson('a'.repeat(65534)).length,65534);
 assert.throws(()=>copyParticipationJson('a'.repeat(65535)));
 assert.throws(()=>copyParticipationJson(String.fromCodePoint(0x20ac).repeat(22000)));
 let deep=null;for(let i=0;i<18;i++)deep={nested:deep};assert.throws(()=>copyParticipationJson(deep));
 const h=await clientParticipationSetup(),page=await h.page();
 for(const amount of [2000000,'02000000','2e6','2000000.0','-1','9'.repeat(65537)]){
  const bad=clone(page);bad.items[0].amountAtoms=amount;assert.throws(()=>parseParticipationPage(bad,h.binding()));
 }
 const event=clone(page);event.items[0].eventId='external-event';assert.throws(()=>parseParticipationPage(event,h.binding()));
});
test('review: empty pages have no independent round or asset definition evidence',async()=>{
 const h=await clientParticipationSetup(undefined,false),page=await h.page(),bound=h.binding();
 // Existing batch-10 schema has only per-row round/asset identifiers. Do not invent
 // extra backend evidence or describe this parser as authentication.
 const selected={round:{...bound.round,roundId:'selected-other'},asset:{...bound.asset,decimals:18}};
 assert.equal(parseParticipationPage(page,selected).items.length,0);
 const foreign={...selected,round:{...selected.round,scope:{...h.scope,scenarioId:'foreign'}},asset:{...selected.asset,scope:{...h.scope,scenarioId:'foreign'}}};
 assert.throws(()=>parseParticipationPage(page,foreign));
});
test('review: raw round and transaction responses use the captured attempt, not a fabricated echoed query ID',async()=>{
 const h=await clientParticipationSetup(),tx=h.ledger.read().transactions[0],gate=new ParticipationResponseGate();
 for(const [req,raw]of [[h.roundRequest(),h.roundResult()],[h.transactionRequest(tx),h.transactionResult(tx)]]){
  assert.equal(Object.hasOwn(raw,'requestId'),false);
  const old=gate.begin({...req,requestId:'old-read'}),current=gate.begin({...req,requestId:'new-read'});
  assert.equal(gate.receive(old,raw).kind,'ignored');assert.equal(gate.receive(current,raw).kind,'accepted');
 }
});
test('review: error accessors and reentrant invalidation cannot consume a newer attempt',async()=>{
 const h=await clientParticipationSetup(),raw={schemaVersion:1,requestId:'read',error:{code:'INTERNAL_ERROR',message:'private'}};
 const gate=new ParticipationResponseGate(),old=gate.begin(h.roundRequest());let current;
 const proxy=new Proxy(raw,{getPrototypeOf(target){if(!current)current=gate.begin(h.roundRequest());return Reflect.getPrototypeOf(target);}});
 assert.equal(gate.receiveError(old,proxy).kind,'ignored');
 let touched=false;const bad=clone(raw);Object.defineProperty(bad.error,'code',{enumerable:true,get(){touched=true;return 'INTERNAL_ERROR';}});
 assert.equal(gate.receiveError(current,bad).kind,'rejected');assert.equal(touched,false);
 assert.equal(gate.receive(current,h.roundResult()).kind,'accepted');
});
test('review: retrying the same page cannot replace its next-page cursor',async()=>{
 const h=await clientParticipationSetup(),first=await h.page(),req=h.request({cursor:first.page.cursor}),gate=new ParticipationResponseGate();
 const ticket=gate.begin(req,first),bad=clone(first);bad.page.nextCursor='participation-page-altered';
 assert.deepEqual(parseParticipationPage(bad,h.binding()).items,first.items); // Individually valid, but contradicts captured same-page evidence.
 assert.equal(gate.receive(ticket,bad).kind,'rejected');assert.equal(gate.receive(ticket,first).kind,'accepted');
});
