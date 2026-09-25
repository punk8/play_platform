import {randomUUID} from 'node:crypto';
import {clientParticipationSetup} from './client-participation-fixtures.mjs';
import {LocalPurchaseService,purchaseCookieName} from '../src/server/local-purchase/service.ts';
import {MockStateError} from '../src/adapters/mock/snapshot-store.ts';
export const purchaseCode='b'.repeat(64);
export async function purchaseHarness(accounts=['alice','bob']){
 const h=await clientParticipationSetup(undefined,false),reads=[],writes=[];
 const writer={inspect:async()=>{reads.push('inspect');return h.ledger.read();},apply:async(_s,c)=>{writes.push(c.type);return h.ledger.apply(c);}};
 const reader={transaction:async(_s,q)=>{reads.push('transaction');const tx=h.ledger.read().transactions.find(t=>t.ref.id===q.transaction.id&&t.actor.accountId===q.viewer.accountId);if(!tx)throw new MockStateError('NOT_FOUND','private tx');return h.transactionResult(tx);}};
 const s=h.ledger.read(),metadata={capability:'simulate-purchase',binding:{scope:h.scope,accounts:s.balances.filter(b=>b.asset.assetId==='test-u'&&accounts.includes(b.account.accountId)).map(b=>b.account),round:s.vault.round,asset:s.vault.asset,pageSize:1}};
 const service=new LocalPurchaseService(writer,reader,metadata,purchaseCode);
 const body=(op,extra={})=>({op,requestId:randomUUID(),...extra});
 const login=async(target=service)=>{const r=await target.handle(body('connect',{accessCode:purchaseCode}));return purchaseCookieName+'='+r.cookie;};
 const draft=(extra={})=>body('draft',{accountId:'alice',purchaseId:'web-buy-'+randomUUID(),ticketCount:'2',...extra});
 const act=(op,tx,extra={})=>body(op,{accountId:tx.actor.accountId,transactionId:tx.ref.id,...(op==='confirm'?{amountAtoms:tx.amountAtoms}:{}),...extra});
 return {...h,writer,reader,reads,writes,metadata,service,body,login,draft,act};
}
