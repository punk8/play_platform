import { participationHarness, participationInitialization } from './participation-fixtures.mjs';
import { StoredParticipationReadModel } from '../src/adapters/mock/participation-read-model.ts';
import { MemoryParticipationQuery } from '../src/adapters/mock/participation-query.ts';
import { virtualAccount } from '../src/modules/foundation/references.ts';
export const clone=value=>JSON.parse(JSON.stringify(value));
export async function clientParticipationSetup(initial=participationInitialization(),populate=true) {
 const h=participationHarness(initial),model=new StoredParticipationReadModel(h.store,h.scope);
 if(populate){h.buy('first','2');h.buy('second','3','bob');h.buy('third','1');}
 model.sync();
 const binding=()=>({round:h.ledger.read().vault.round,asset:h.ledger.read().vault.asset});
 const base=(kind,viewer='alice')=>({kind,requestId:'read',scope:h.scope,viewer:virtualAccount(h.scope,viewer)});
 const request=(extra={})=>({...base('entries'),...binding(),sort:'source-asc',pageSize:1,cursor:null,...extra});
 const roundRequest=()=>base('round');
 const transactionRequest=tx=>({...base('transaction',tx.actor.accountId),...binding(),transaction:tx.ref});
 const roundResult=()=>{const p=model.read();return {scope:h.scope,projectionRevision:p.revision,checkpoint:p.checkpoint,freshness:p.freshness,round:p.data.round};};
 const transactionResult=tx=>{const s=h.ledger.read(),p=model.read(),current=s.transactions.find(t=>t.ref.id===tx.ref.id);
  return {scope:h.scope,viewer:current.actor,sourceJournalRevision:s.revision,observedAtMs:s.clock.nowMs,transaction:current,
   recordSync:{state:current.status!=='confirmed'?'not-applicable':p?.data.entries.some(e=>e.transactionId===current.ref.id)?'synced':'not-synced',projectionRevision:p?.revision??null}};
 };
 const query=new MemoryParticipationQuery({read:async()=>model.read()},h.scope,{maxSnapshots:30,maxPageSize:20});
 const page=async(req=request())=>{const {kind,round,asset,...backend}=req;void kind;void round;void asset;return query.read(h.scope,backend);};
 return {...h,model,binding,request,roundRequest,transactionRequest,roundResult,transactionResult,query,page};
}
