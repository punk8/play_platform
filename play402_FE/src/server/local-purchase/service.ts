import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { FoundationError, identifier, record } from '../../modules/foundation/validation';
import { clientAmount, copyParticipationJson, sameClientValue } from '../../adapters/client/participation-client-values';
import { parsePurchaseSession, type PurchaseSession, type PurchaseError } from '../../adapters/client/local-purchase-wire';
import { mockTransaction } from '../../modules/foundation/references';
import { MockStateError } from '../../adapters/mock/snapshot-store';
import { MockJournalError } from '../../adapters/mock/values';
import { LocalStorageError } from '../local-pg/errors';
import type { PersistentParticipationRuntime } from '../local-pg/participation-runtime';
import type { PersistentParticipationReadRuntime } from '../local-pg/participation-read-runtime';
export const purchaseCookieName='play402_local_purchase_session';
export class PurchaseFailure extends Error {constructor(readonly code: PurchaseError,readonly status: number){super(code);}}
export function failureReply(requestId: string|null,code: PurchaseError,status: number){return {status,body:{schemaVersion:1,requestId,ok:false,error:{code}}};}
const fail=(code:PurchaseError,status:number):never=>{throw new PurchaseFailure(code,status);};
type Grant={identity:object};
type Writer=Pick<PersistentParticipationRuntime,'inspect'|'apply'>;
type Reader=Pick<PersistentParticipationReadRuntime,'transaction'>;
/** Separate process-owned grant. Never accepts a read-view cookie as write authority. */
export class LocalPurchaseService {
 readonly #metadata:PurchaseSession;readonly #secret:Buffer;readonly #grants=new Map<string,Grant>();#closed=false;
 constructor(private readonly writer:Writer,private readonly reader:Reader,metadata:unknown,code:string){
  this.#metadata=parsePurchaseSession(metadata);
  if(!/^[a-f0-9]{64}$/.test(code))throw Error('Invalid purchase connection code.');
  this.#secret=Buffer.from(code,'hex');
 }
 close(){this.#closed=true;this.#grants.clear();this.#secret.fill(0);}
 async handle(input:unknown,cookie?:string):Promise<{status:number;body:unknown;cookie?:string}>{
  let requestId:string|null=null;
  let writing=false;
  try{
   const d=record(copyParticipationJson(input),['op','requestId','accessCode','accountId','purchaseId','ticketCount','transactionId','amountAtoms'],'purchase request');
   requestId=identifier(d.requestId,'request id');
   if(this.#closed)return fail('AUTH_REQUIRED',401);
   const found=(cookie??'').split(';').map(x=>x.trim()).filter(x=>x.startsWith(purchaseCookieName+'='));
   const token=found.length===1?found[0].slice(purchaseCookieName.length+1):'',grant=this.#grants.get(token);
   const success=(data:unknown,nextCookie?:string)=>({status:200,body:{schemaVersion:1,requestId,ok:true,data},...(nextCookie!==undefined?{cookie:nextCookie}:{})});
   if(d.op==='connect'){
    record(d,['op','requestId','accessCode'],'purchase connect');
    if(typeof d.accessCode!=='string'||!/^[a-f0-9]{64}$/.test(d.accessCode)||!timingSafeEqual(Buffer.from(d.accessCode,'hex'),this.#secret))return fail('AUTH_REQUIRED',401);
    if(!grant&&this.#grants.size>=8)return fail('CAPACITY',503);
    if(grant)this.#grants.delete(token);
    const next=randomBytes(32).toString('hex');this.#grants.set(next,{identity:{}});
    return success(this.#metadata,next);
   }
   if(!grant)return fail('AUTH_REQUIRED',401);
   const authorized=()=>{if(this.#closed||this.#grants.get(token)!==grant)fail('AUTH_REQUIRED',401);};
   if(d.op==='session'||d.op==='disconnect'){
    record(d,['op','requestId'],'purchase session');if(d.op==='disconnect')this.#grants.delete(token);
    return success(d.op==='session'?this.#metadata:null,d.op==='disconnect'?'':undefined);
   }
   const accountId=identifier(d.accountId,'account'),viewer=this.#metadata.binding.accounts.find(a=>a.accountId===accountId);
   if(!viewer)return fail('ACCESS_DENIED',403);
   const scope=this.#metadata.binding.scope;
   if(d.op==='overview'){
    record(d,['op','requestId','accountId'],'purchase overview');
    const source=await this.writer.inspect(scope);authorized();
    const balance=source.balances.find(b=>b.account.accountId===accountId&&b.asset.assetId===source.vault.asset.assetId);
    if(!balance)return fail('NOT_FOUND',404);
    const transactions=source.transactions.filter(t=>t.actor.accountId===accountId).map(t=>({id:t.ref.id,purchaseId:t.requestId,ticketCount:t.ticketCount,amountAtoms:t.amountAtoms,status:t.status})).reverse();
    if(transactions.length>100)return fail('CAPACITY',503);
    return success({viewer,round:source.vault.round,asset:source.vault.asset,sourceRevision:source.revision,clockRevision:source.clock.context.clockRevision,nowMs:source.clock.nowMs,
     balanceAtoms:balance.amountAtoms,unitPriceAtoms:source.round.unitPriceAtoms,opensAtMs:source.round.opensAtMs,closesAtMs:source.round.closesAtMs,limits:source.round.limits,status:source.round.status,totalTickets:source.round.totalTickets,
     accountTickets:source.entries.filter(e=>e.accountId===accountId).reduce((sum,e)=>sum+BigInt(e.ticketCount),BigInt(0)).toString(),transactions});
   }
   if(d.op==='transaction'){
    record(d,['op','requestId','accountId','transactionId'],'purchase transaction');
    const id=identifier(d.transactionId,'transaction'),source=await this.writer.inspect(scope);authorized();
    if(!source.transactions.some(t=>t.ref.id===id&&t.actor.accountId===accountId))return fail('NOT_FOUND',404);
    const result=await this.reader.transaction(scope,{viewer,transaction:mockTransaction(scope,id)});authorized();return success(result);
   }
   if(d.op==='draft'||d.op==='confirm'||d.op==='reject'){
    record(d,d.op==='draft'?['op','requestId','accountId','purchaseId','ticketCount']:d.op==='confirm'?['op','requestId','accountId','transactionId','amountAtoms']:['op','requestId','accountId','transactionId'],'purchase action');
    const purchaseId=d.op==='draft'?identifier(d.purchaseId,'purchase id'):null;
    if(purchaseId&&!/^web-buy-[a-f0-9-]{36}$/.test(purchaseId))return fail('INVALID_REQUEST',400);
    const ticketCount=d.op==='draft'?clientAmount(d.ticketCount,true):null;
    const amountAtoms=d.op==='confirm'?clientAmount(d.amountAtoms,true):null;
    const transactionId=d.op!=='draft'?identifier(d.transactionId,'transaction'):null;
    const source=await this.writer.inspect(scope);authorized();
    if(!sameClientValue(source.vault.round,this.#metadata.binding.round)||!sameClientValue(source.vault.asset,this.#metadata.binding.asset))return fail('CONFLICT',409);
    let tx=transactionId?source.transactions.find(t=>t.ref.id===transactionId&&t.actor.accountId===accountId):undefined;
    if(d.op==='draft'){
     writing=true;
     tx=(await this.writer.apply(scope,{type:'submit',context:source.clock.context,requestId:purchaseId,actor:viewer,round:source.vault.round,asset:source.vault.asset,ticketCount})).transaction;
     authorized();
    }else{
     if(!tx)return fail('NOT_FOUND',404);
     if(d.op==='confirm'&&tx.amountAtoms!==amountAtoms)return fail('INVALID_REQUEST',400);
     const commandSuffix=createHash('sha256').update(tx.ref.id).digest('hex');
     if(d.op==='reject'){
      if(tx.status!=='rejected'){
       if(tx.status!=='awaiting-confirmation')return fail('CONFLICT',409);
       writing=true;
       await this.writer.apply(scope,{type:'decide',context:source.clock.context,commandId:'web-decision-'+commandSuffix,actor:viewer,transaction:tx.ref,decision:'reject'});
       authorized();
      }
     }else{
      if(tx.status==='rejected')return fail('CONFLICT',409);
      if(tx.status==='awaiting-confirmation'){
       writing=true;
       tx=(await this.writer.apply(scope,{type:'decide',context:source.clock.context,commandId:'web-decision-'+commandSuffix,actor:viewer,transaction:tx.ref,decision:'approve',amountAtoms})).transaction;
       authorized();
      }
      if(tx.status==='approved'){
       // No background retry. This execution belongs to this explicitly confirmed request.
       const current=await this.writer.inspect(scope);authorized();
       writing=true;
       await this.writer.apply(scope,{type:'execute',context:current.clock.context,commandId:'web-execute-'+commandSuffix,transaction:tx.ref});
       authorized();
      }
     }
    }
    const result=await this.reader.transaction(scope,{viewer,transaction:tx!.ref});authorized();return success(result);
   }
   return fail('INVALID_REQUEST',400);
  }catch(error){
   if(error instanceof PurchaseFailure)return failureReply(requestId,error.code,error.status);
   if(error instanceof FoundationError)return failureReply(requestId,'INVALID_REQUEST',400);
   if(error instanceof MockJournalError)return failureReply(requestId,'CONFLICT',409);
   if(error instanceof LocalStorageError&&error.code==='WRITE_OUTCOME_UNKNOWN')return failureReply(requestId,'WRITE_UNKNOWN',503);
   if(error instanceof MockStateError&&error.code==='NOT_FOUND')return failureReply(requestId,'NOT_FOUND',404);
   return failureReply(requestId,writing?'WRITE_UNKNOWN':'QUERY_FAILED',503);
  }
 }
}
