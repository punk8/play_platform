import { clientParticipationSetup } from './client-participation-fixtures.mjs';
import { MemoryParticipationQuery } from '../src/adapters/mock/participation-query.ts';
import { LocalReadService, sessionCookieName } from '../src/server/local-view/service.ts';
import { buildLocalLeaderboard } from '../src/adapters/mock/local-leaderboard.ts';
export const testCode='a'.repeat(64);
export async function viewHarness(populate=true,accounts=['alice','bob']){
 const h=await clientParticipationSetup(undefined,populate),binding=h.binding(),reads=[];
 const reader={round:async()=>{reads.push('round');return h.roundResult();},
  leaderboard:async()=>{reads.push('leaderboard');return buildLocalLeaderboard(h.store,h.scope);},
  transaction:async(_scope,input)=>{reads.push('transaction');const tx=h.ledger.read().transactions.find(t=>t.ref.id===input.transaction.id&&t.actor.accountId===input.viewer.accountId);if(!tx)throw Error('private unknown transaction');return h.transactionResult(tx);},
  entries:()=>new MemoryParticipationQuery({read:async()=>{reads.push('entries');return h.model.read();}},h.scope,{maxSnapshots:1,maxPageSize:2})};
 const metadata={scope:h.scope,...binding,accounts:h.model.read().data.accounts.filter(a=>accounts.includes(a.accountId)),pageSize:2};
 const service=new LocalReadService(reader,metadata,testCode);let sequence=0;
 const body=(op,extra={})=>({op,requestId:'request-'+(++sequence),...extra});
 const login=async(target=service)=>{const r=await target.handle(body('connect',{accessCode:testCode}));return sessionCookieName+'='+r.cookie;};
 const entries=(extra={})=>body('entries',{accountId:'alice',viewId:'tab-one',queryId:'query-one',cursor:null,...extra});
 return {...h,service,metadata,reader,reads,body,login,entries};
}
