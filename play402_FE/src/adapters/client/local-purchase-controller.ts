import { clientAmount, sameClientValue } from './participation-client-values';
import { parsePurchaseOverview, parsePurchaseReply, parsePurchaseSession, parsePurchaseTransaction, type PurchaseOverview, type PurchaseSession, type PurchaseError } from './local-purchase-wire';
import type { ParticipationTransactionResult } from './participation-view-contract';
export type PurchaseTransport=(body:Readonly<Record<string,unknown>>)=>Promise<unknown>;
type Phase='idle'|'loading'|'ready'|'error';
export type PurchaseState=Readonly<{status:'checking'|'disconnected'|'connecting'|'connected'|'disconnecting';session:PurchaseSession|null;accountId:string;
 overview:PurchaseOverview|null;overviewPhase:Phase;transaction:ParticipationTransactionResult|null;transactionPhase:Phase;
 action:'idle'|'draft'|'confirm'|'reject'|'unknown';notice:string|null}>;
const initial=():PurchaseState=>Object.freeze({status:'checking',session:null,accountId:'',overview:null,overviewPhase:'idle',transaction:null,transactionPhase:'idle',action:'idle',notice:null});
const errorText:Record<PurchaseError,string>={AUTH_REQUIRED:'The purchase connection has expired. Please reconnect.',ACCESS_DENIED:'This connection cannot purchase for that account.',INVALID_REQUEST:'Invalid parameters. Check this transaction.',NOT_FOUND:'This transaction was not found under the current account.',CONFLICT:'The record has changed. Look up the original transaction again.',WRITE_UNKNOWN:'The outcome is unconfirmed. Look up the original transaction again.',CAPACITY:'Local test capacity has been reached. Ask the local developer to check.',QUERY_FAILED:'Queries are temporarily unavailable. Retry manually.'};
export function purchaseInputError(input:string,overview:PurchaseOverview|null){
 if(!overview)return 'Load the current account and round first.';
 let count:bigint;try{count=BigInt(clientAmount(input,true));}catch{return 'Enter a valid positive whole number of tickets.';}
 if(overview.status!=='open')return 'The current round is not open or has closed.';
 if(count>BigInt(overview.limits.perPurchaseTickets))return 'This exceeds the per-purchase ticket limit for this scenario.';
 if(count+BigInt(overview.accountTickets)>BigInt(overview.limits.perAccountTickets))return 'This exceeds the account ticket limit for this round.';
 if(count+BigInt(overview.totalTickets)>BigInt(overview.limits.roundTickets))return 'This exceeds the remaining tickets for this round.';
 if(count*BigInt(overview.unitPriceAtoms)>BigInt(overview.balanceAtoms))return 'The simulated balance is insufficient.';
 return null;
}
export class LocalPurchaseController {
 #state=initial();#active=false;#listeners=new Set<()=>void>();#epoch={};#overviewAttempt={};#transactionAttempt={};#selected='';#pendingPurchase='';
 constructor(private readonly transport:PurchaseTransport){}
 snapshot=()=>this.#state;
 subscribe=(listener:()=>void)=>{this.#listeners.add(listener);return()=>{this.#listeners.delete(listener);};};
 #set(patch:Partial<PurchaseState>){if(!this.#active)return;this.#state=Object.freeze({...this.#state,...patch});this.#listeners.forEach(fn=>fn());}
 #invalidate(){this.#epoch={};this.#overviewAttempt={};this.#transactionAttempt={};}
 #clear(notice:string|null=null){this.#invalidate();this.#selected='';this.#pendingPurchase='';this.#set({...initial(),status:'disconnected',notice});}
 #id(){return 'request-'+crypto.randomUUID();}
 #busy(){return ['draft','confirm','reject'].includes(this.#state.action);}
 async #call(body:Record<string,unknown>){const requestId=this.#id();return parsePurchaseReply(await this.transport({...body,requestId}),requestId);}
 start(){this.#active=true;void this.restore();}
 stop(){this.#invalidate();this.#active=false;}
 async restore(){
  if(!this.#active||this.#state.status==='disconnecting')return;
  this.#clear();this.#set({status:'checking'});const epoch=this.#epoch;
  try{const reply=await this.#call({op:'session'});if(!this.#active||epoch!==this.#epoch)return;
   if(!reply.ok){this.#clear(reply.code==='AUTH_REQUIRED'?null:errorText[reply.code]);return;}
   this.#connected(parsePurchaseSession(reply.data));
  }catch{if(this.#active&&epoch===this.#epoch)this.#clear('Start the local purchase test service, then enter its purchase access code.');}
 }
 async connect(accessCode:string){
  if(!this.#active||['connecting','disconnecting'].includes(this.#state.status))return;
  this.#clear();this.#set({status:'connecting'});const epoch=this.#epoch;
  try{const reply=await this.#call({op:'connect',accessCode});if(!this.#active||epoch!==this.#epoch)return;
   if(!reply.ok){this.#clear(errorText[reply.code]);return;}this.#connected(parsePurchaseSession(reply.data));
  }catch{if(this.#active&&epoch===this.#epoch)this.#clear('The connection could not be confirmed. Please reconnect.');}
 }
 #connected(session:PurchaseSession){this.#set({status:'connected',session});this.selectAccount(session.binding.accounts[0].accountId);}
 selectAccount(accountId:string){
  if(this.#busy()||!this.#state.session?.binding.accounts.some(a=>a.accountId===accountId))return;
  this.#invalidate();this.#selected='';this.#pendingPurchase='';
  this.#set({accountId,overview:null,overviewPhase:'idle',transaction:null,transactionPhase:'idle',action:'idle',notice:null});
  void this.refresh();
 }
 async refresh(){
  if(!this.#active||!this.#state.session||this.#busy())return;
  const epoch=this.#epoch,attempt={};this.#overviewAttempt=attempt;
  const {session,accountId}=this.#state;
  this.#set({overview:null,overviewPhase:'loading',notice:null});
  try{
   const reply=await this.#call({op:'overview',accountId});
   if(!this.#active||epoch!==this.#epoch||attempt!==this.#overviewAttempt)return;
   if(!reply.ok){if(reply.code==='AUTH_REQUIRED'){this.#clear(errorText[reply.code]);return;}throw Error(errorText[reply.code]);}
   const overview=parsePurchaseOverview(reply.data,session,accountId);this.#set({overview,overviewPhase:'ready'});
   if(this.#pendingPurchase){
    const found=overview.transactions.find(t=>t.purchaseId===this.#pendingPurchase);
    if(!found){this.#set({action:'unknown',notice:'The original submission has not been found yet. Check again later. A missing query result does not mean a failed purchase.'});return;}
    this.#selected=found.id;this.#pendingPurchase='';
   }
   const selected=this.#selected||overview.transactions.find(t=>['awaiting-confirmation','approved'].includes(t.status))?.id||overview.transactions[0]?.id;
   if(selected)await this.readTransaction(selected);
   else this.#set({action:'idle',transaction:null,transactionPhase:'idle'});
  }catch{if(this.#active&&epoch===this.#epoch&&attempt===this.#overviewAttempt)this.#set({overviewPhase:'error',notice:'The current account could not be loaded. Query it again manually. No purchase will run automatically.'});}
 }
 async readTransaction(id:string){
  if(!this.#active||!this.#state.session||this.#busy())return;
  const {session,accountId}=this.#state,epoch=this.#epoch,attempt={};this.#transactionAttempt=attempt;this.#selected=id;
  this.#set({transaction:null,transactionPhase:'loading'});
  try{
   const reply=await this.#call({op:'transaction',accountId,transactionId:id});
   if(!this.#active||epoch!==this.#epoch||attempt!==this.#transactionAttempt)return;
   if(!reply.ok){if(reply.code==='AUTH_REQUIRED'){this.#clear(errorText[reply.code]);return;}throw Error('Unavailable transaction');}
   const transaction=parsePurchaseTransaction(reply.data,session,accountId,id);
   this.#set({transaction,transactionPhase:'ready',action:'idle',notice:null});
  }catch{if(this.#active&&epoch===this.#epoch&&attempt===this.#transactionAttempt)this.#set({transactionPhase:'error',notice:'The original transaction cannot be verified yet. Keep checking. A failed query does not mean a failed purchase.'});}
 }
 async draft(ticketCount:string){
  if(!this.#active||!this.#state.session||this.#busy()||this.#state.action==='unknown'||this.#state.overviewPhase!=='ready'||this.#state.transactionPhase==='loading')return;
  if(this.#state.transaction&&['awaiting-confirmation','approved'].includes(this.#state.transaction.transaction.status))return;
  const issue=purchaseInputError(ticketCount,this.#state.overview);
  if(issue){this.#set({notice:issue});return;}
  const purchaseId='web-buy-'+crypto.randomUUID();this.#pendingPurchase=purchaseId;
  await this.#write('draft',{purchaseId,ticketCount});
 }
 async decide(decision:'confirm'|'reject'){
  if(!this.#active||!this.#state.session||this.#busy()||this.#state.action==='unknown')return;
  const tx=this.#state.transaction?.transaction;
  if(!tx||!['awaiting-confirmation','approved'].includes(tx.status)||(decision==='reject'&&tx.status!=='awaiting-confirmation'))return;
  await this.#write(decision,{transactionId:tx.ref.id,...(decision==='confirm'?{amountAtoms:tx.amountAtoms}:{})});
 }
 async #write(op:'draft'|'confirm'|'reject',body:Record<string,unknown>){
  const {session,accountId}=this.#state,epoch=this.#epoch,previous=this.#state.transaction;
  this.#overviewAttempt={};this.#transactionAttempt={};
  this.#set({action:op,transaction:null,transactionPhase:'loading',overview:null,overviewPhase:'idle',notice:null});
  try{
   const reply=await this.#call({op,accountId,...body});
   if(!this.#active||epoch!==this.#epoch)return;
   if(!reply.ok){if(reply.code==='AUTH_REQUIRED'){this.#clear(errorText[reply.code]);return;}throw Error(reply.code);}
   const transaction=parsePurchaseTransaction(reply.data,session!,accountId,typeof body.transactionId==='string'?body.transactionId:undefined);
   const tx=transaction.transaction;
   if(op==='draft'&&(tx.requestId!==body.purchaseId||tx.ticketCount!==body.ticketCount))throw Error('Uncorrelated draft');
   if(previous&&op!=='draft'&&(transaction.sourceJournalRevision<previous.sourceJournalRevision||!sameClientValue(tx.asset,previous.transaction.asset)||tx.amountAtoms!==previous.transaction.amountAtoms))throw Error('Obsolete purchase');
   if(op==='confirm'&&!['confirmed','failed'].includes(tx.status)||op==='reject'&&tx.status!=='rejected')throw Error('Incomplete result');
   this.#selected=tx.ref.id;this.#pendingPurchase='';
   this.#set({action:'idle',transaction,transactionPhase:'ready'});
   // Read-only reconciliation. It never performs a sync or another write.
   await this.refresh();
  }catch{
   if(this.#active&&epoch===this.#epoch)this.#set({action:'unknown',transaction:null,transactionPhase:'error',notice:'The outcome is unconfirmed. Look up the original transaction again. No purchase will be retried automatically.'});
  }
 }
 async disconnect(){
  if(!this.#active||this.#state.status==='disconnecting')return;
  this.#clear();this.#set({status:'disconnecting'});const epoch=this.#epoch;
  try{const reply=await this.#call({op:'disconnect'});if(!this.#active||epoch!==this.#epoch)return;
   this.#set({status:'disconnected',notice:reply.ok||reply.code==='AUTH_REQUIRED'?null:'Disconnection could not be confirmed. Please disconnect again.'});
  }catch{if(this.#active&&epoch===this.#epoch)this.#set({status:'disconnected',notice:'Disconnection could not be confirmed. Please disconnect again.'});}
 }
}
export const purchaseBrowserTransport:PurchaseTransport=async body=>{
 const response=await fetch('/local-buy/api',{method:'POST',credentials:'same-origin',cache:'no-store',headers:{'Content-Type':'application/json','X-Local-Purchase':'1'},body:JSON.stringify(body),signal:AbortSignal.timeout(15000)});
 if(!response.headers.get('content-type')?.startsWith('application/json')||!response.body)throw Error('Invalid purchase response.');
 const reader=response.body.getReader(),parts:Uint8Array[]=[];let size=0;
 try{for(;;){const {done,value}=await reader.read();if(done)break;size+=value.byteLength;if(size>65536){await reader.cancel();throw Error('Response limit.');}parts.push(value);}}finally{reader.releaseLock();}
 const bytes=new Uint8Array(size);let offset=0;for(const p of parts){bytes.set(p,offset);offset+=p.length;}
 return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes));
};
