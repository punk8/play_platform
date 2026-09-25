import test from 'node:test';
import assert from 'node:assert/strict';
import {createState,roundStats,purchase,settle,nextRound,rankings,rename,restore,periodStart,INITIAL_TIME,ROUND_LENGTH,STORAGE_KEY} from '../src/lib/playpot/model.ts';
const now=INITIAL_TIME;
test('V8 starts at the selected reference totals, with contiguous tickets',()=>{
 const s=createState(now);assert.deepEqual(roundStats(s),{total:19200,yours:25,players:1284,prizeCents:1248000,share:25/19200*100});assert.equal(s.balanceCents,48210);assert.ok(restore(JSON.stringify(s)));assert.equal(STORAGE_KEY,'playpot.v8.demo.v1');
});
test('confirmed purchase updates balance, ticket ranges and every participation period exactly once',()=>{
 const s=createState(now), n=purchase(s,25,'test-entry',now+1);assert.equal(n.balanceCents,45710);assert.equal(roundStats(n).yours,50);assert.equal(roundStats(n).total,19225);assert.equal(n.entries.at(-1).firstTicket,19201);assert.equal(purchase(n,25,'test-entry',now+2),n);assert.equal(s.balanceCents,48210);
 for(const p of ['daily','weekly','all']) assert.equal(rankings(n,p,now+1).find(p=>p.id==='you').tickets,rankings(s,p,now+1).find(p=>p.id==='you').tickets+25);
});
test('invalid, unaffordable, disconnected and closed purchases leave the source unchanged',()=>{
 const s=createState(now);for(const q of [0,-1,1.5,1001,NaN,Infinity])assert.throws(()=>purchase(s,q,'bad',now));assert.throws(()=>purchase(s,483,'no-funds',now),/balance/);assert.throws(()=>purchase({...s,connected:false},1,'offline',now),/Connect/);assert.throws(()=>purchase(s,1,'late',s.closesAt),/closed/);assert.equal(purchase(s,1,'last',s.closesAt-1).balanceCents,48110);assert.equal(s.entries.length,1309);
});
test('selection respects first, player boundary, own and last ticket; a settled round rejects new entries',()=>{
 const s=createState(now);assert.equal(settle(s,0,now).results[0].winnerId,'moon');assert.equal(settle(s,1240/19200,now).results[0].winnerId,'green');assert.equal(settle(s,3680/19200,now).results[0].winnerId,'you');assert.equal(settle(s,.999999,now).results[0].winningTicket,19200);
 const n=settle(s,.5,now);assert.throws(()=>settle(n,.5,now),/already/);assert.throws(()=>purchase(n,1,'closed',now),/closed/);for(const random of [-1,1,NaN,Infinity])assert.throws(()=>settle(s,random,now));assert.ok(restore(JSON.stringify(n)));
});
test('new round preserves completed history and requires a ticket before its draw',()=>{
 const s=nextRound(settle(createState(now),.5,now),now+1);assert.equal(s.roundId,403);assert.equal(s.results.length,6);assert.equal(s.closesAt,now+1+ROUND_LENGTH);assert.equal(roundStats(s).total,0);assert.throws(()=>settle(s,.5,now+2),/at least one/);assert.throws(()=>nextRound(createState(now),now),/Complete/);
 const n=purchase(s,1,'new-round',now+2);assert.equal(n.entries.at(-1).firstTicket,1);assert.equal(settle(n,.8,now+3).results[0].winnerId,'you');assert.ok(restore(JSON.stringify(n)));
});
test('profile changes and corrupt saved state are validated',()=>{
 const s=createState(now);assert.equal(rename(s,' Caf\u00e9_Player ').nickname,'Caf\u00e9_Player');assert.throws(()=>rename(s,'mochi.eth'),/already/);for(const name of ['a','<script>','x'.repeat(25)])assert.throws(()=>rename(s,name));assert.equal(restore('{broken'),null);assert.equal(restore('{}'),null);assert.equal(restore(JSON.stringify({...s,balanceCents:-100})),null);assert.equal(restore(JSON.stringify({...s,entries:[...s.entries,s.entries[0]]})),null);const n=structuredClone(s);n.entries[1].firstTicket++;assert.equal(restore(JSON.stringify(n)),null);
});
test('daily and weekly cutoffs are UTC and include Monday midnight',()=>{
 const monday=Date.UTC(2026,8,7);assert.equal(periodStart('weekly',monday+1),monday);assert.equal(periodStart('daily',monday+123),monday);assert.equal(periodStart('all',monday),0);const s=createState(now);assert.equal(rankings(s,'daily',monday).find(p=>p.id==='you').tickets,0);
});
