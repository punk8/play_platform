import { identifier, invalid, record, revision } from '../../modules/foundation/validation';
import { clientAccount, clientAmount, clientBinding, clientScopeMatch, clientUnit, copyParticipationJson, sameClientValue } from './participation-client-values';
import { parseLocalSession } from './local-view-wire';
import { parseParticipationTransactionResult } from './participation-view-contract';
export const purchaseErrors = ['AUTH_REQUIRED','ACCESS_DENIED','INVALID_REQUEST','NOT_FOUND','CONFLICT','WRITE_UNKNOWN','CAPACITY','QUERY_FAILED'] as const;
export type PurchaseError = typeof purchaseErrors[number];
export const purchaseStatuses = ['awaiting-confirmation','approved','rejected','confirmed','failed'] as const;
export function parsePurchaseSession(input: unknown) {
  const raw=record(copyParticipationJson(input),['capability','binding'],'purchase session');
  if(raw.capability!=='simulate-purchase') return invalid('purchase grant');
  return Object.freeze({capability:'simulate-purchase' as const,binding:parseLocalSession(raw.binding)});
}
export type PurchaseSession = ReturnType<typeof parsePurchaseSession>;
export function parsePurchaseReply(input: unknown, expectedId: string) {
  const raw=record(copyParticipationJson(input),['schemaVersion','requestId','ok','data','error'],'purchase reply');
  if(raw.schemaVersion!==1||identifier(raw.requestId,'reply id')!==expectedId)return invalid('purchase reply identity');
  if(raw.ok===true){record(raw,['schemaVersion','requestId','ok','data'],'purchase success');if(!Object.hasOwn(raw,'data'))return invalid('purchase data');return {ok:true as const,data:raw.data};}
  if(raw.ok!==false)return invalid('purchase outcome');
  record(raw,['schemaVersion','requestId','ok','error'],'purchase failure');
  const error=record(raw.error,['code'],'purchase error');
  if(!purchaseErrors.includes(error.code as PurchaseError))return invalid('purchase error code');
  return {ok:false as const,code:error.code as PurchaseError};
}
export function parsePurchaseOverview(input: unknown, session: PurchaseSession, accountId: string) {
  const d=record(copyParticipationJson(input),['viewer','round','asset','sourceRevision','clockRevision','nowMs','balanceAtoms','unitPriceAtoms','opensAtMs','closesAtMs','limits','status','totalTickets','accountTickets','transactions'],'purchase overview');
  const viewer=clientAccount(d.viewer),binding=clientBinding({round:d.round,asset:d.asset});
  clientScopeMatch(session.binding.scope,viewer.scope);
  if(viewer.accountId!==accountId||!session.binding.accounts.some(a=>sameClientValue(a,viewer))||!sameClientValue(binding.round,session.binding.round)||!sameClientValue(binding.asset,session.binding.asset))return invalid('purchase overview account');
  const sourceRevision=revision(d.sourceRevision,'source revision'),clockRevision=revision(d.clockRevision,'clock revision'),nowMs=revision(d.nowMs,'time');
  const opensAtMs=revision(d.opensAtMs,'open'),closesAtMs=revision(d.closesAtMs,'close');
  const status=nowMs<opensAtMs?'not-open':nowMs>=closesAtMs?'closed':'open';
  const balanceAtoms=clientAmount(d.balanceAtoms),unitPriceAtoms=clientAmount(d.unitPriceAtoms,true),totalTickets=clientAmount(d.totalTickets),accountTickets=clientAmount(d.accountTickets);
  const rawLimits=record(d.limits,['perPurchaseTickets','perAccountTickets','roundTickets'],'limits');
  const limits=Object.freeze({perPurchaseTickets:clientAmount(rawLimits.perPurchaseTickets,true),perAccountTickets:clientAmount(rawLimits.perAccountTickets,true),roundTickets:clientAmount(rawLimits.roundTickets,true)});
  if(closesAtMs<=opensAtMs||d.status!==status||BigInt(unitPriceAtoms)!==clientUnit(binding.asset.decimals)||BigInt(totalTickets)>BigInt(limits.roundTickets)||BigInt(accountTickets)>BigInt(totalTickets))return invalid('purchase overview values');
  if(!Array.isArray(d.transactions)||d.transactions.length>100)return invalid('purchase history size');
  const transactions=d.transactions.map(item=>{
    const t=record(item,['id','purchaseId','ticketCount','amountAtoms','status'],'purchase summary');
    const ticketCount=clientAmount(t.ticketCount,true),amountAtoms=clientAmount(t.amountAtoms,true);
    if(!purchaseStatuses.includes(t.status as typeof purchaseStatuses[number])||BigInt(amountAtoms)!==BigInt(ticketCount)*BigInt(unitPriceAtoms))return invalid('purchase summary amount');
    return Object.freeze({id:identifier(t.id,'transaction id'),purchaseId:identifier(t.purchaseId,'purchase id'),ticketCount,amountAtoms,status:t.status as typeof purchaseStatuses[number]});
  });
  if(new Set(transactions.map(t=>t.id)).size!==transactions.length||new Set(transactions.map(t=>t.purchaseId)).size!==transactions.length)return invalid('duplicate purchase');
  return Object.freeze({viewer,...binding,sourceRevision,clockRevision,nowMs,balanceAtoms,unitPriceAtoms,opensAtMs,closesAtMs,limits,status,totalTickets,accountTickets,transactions:Object.freeze(transactions)});
}
export type PurchaseOverview = ReturnType<typeof parsePurchaseOverview>;
export function parsePurchaseTransaction(input: unknown, session: PurchaseSession, accountId: string, id?: string) {
  const value=parseParticipationTransactionResult(input);
  if(!sameClientValue(value.scope,session.binding.scope)||value.viewer.accountId!==accountId||!session.binding.accounts.some(a=>sameClientValue(a,value.viewer))||
    !sameClientValue(value.transaction.round,session.binding.round)||!sameClientValue(value.transaction.asset,session.binding.asset)||(id&&value.transaction.ref.id!==id))return invalid('purchase transaction identity');
  return value;
}
