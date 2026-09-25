'use client';
import Image from 'next/image';
import { useEffect,useState,useSyncExternalStore,type FormEvent } from 'react';
import { LocalPurchaseController,purchaseBrowserTransport,purchaseInputError } from '@/adapters/client/local-purchase-controller';
import { atomsToDecimal } from '@/modules/foundation/money';
import '../local-view/read-view.css';
import './purchase-view.css';
const labels={'awaiting-confirmation':'Awaiting your confirmation',approved:'Approved, awaiting execution',rejected:'Rejected',confirmed:'Participation confirmed',failed:'Simulation failed'};
const reasons={ROUND_NOT_OPEN:'Round not open',ROUND_CLOSED:'Round closed',PURCHASE_LIMIT:'Per-purchase limit exceeded',ACCOUNT_LIMIT:'Account round limit exceeded',ROUND_LIMIT:'Round ticket limit exceeded',INSUFFICIENT_BALANCE:'Insufficient simulated balance'};
export default function LocalPurchaseView(){
 const [controller]=useState(()=>new LocalPurchaseController(purchaseBrowserTransport));
 const state=useSyncExternalStore(controller.subscribe,controller.snapshot,controller.snapshot);
 const [code,setCode]=useState(''),[count,setCount]=useState('');
 useEffect(()=>{controller.start();return()=>controller.stop();},[controller]);
 const overview=state.overview,tx=state.transaction?.transaction,connected=state.status==='connected';
 const busy=['draft','confirm','reject'].includes(state.action),connecting=['checking','connecting','disconnecting'].includes(state.status);
 const pending=tx&&['awaiting-confirmation','approved'].includes(tx.status);
 const issue=purchaseInputError(count,overview);
 const disabled=busy||state.action==='unknown'||!!pending||state.transactionPhase==='loading'||!overview;
 const amount=(value:string)=>state.session?atomsToDecimal(value,state.session.binding.asset.decimals)+' '+state.session.binding.asset.symbol:'';
 function connect(e:FormEvent){e.preventDefault();const value=code.trim();setCode('');void controller.connect(value);}
 function draft(e:FormEvent){e.preventDefault();void controller.draft(count.trim());}
 return <div className="local-read-view local-purchase-view" lang="en">
  <a className="lr-skip" href="#purchase-content">Skip to simulated purchase</a>
  <header className="lr-header"><div className="lr-brand"><Image src="/playpot/brand-icon.png" width={157} height={160} alt="" unoptimized/><Image src="/playpot/brand-wordmark.png" width={431} height={116} alt="Playpot" unoptimized/></div><span className="lr-label">Local simulation · Confirm each purchase</span></header>
  <main id="purchase-content" className="lr-main"><div className="lr-intro"><div><p className="lr-eyebrow">LOCAL PARTICIPATION</p><h1>Simulated purchase</h1><p>Each purchase runs only after its amount is reviewed and confirmed. Only simulated assets are used; the read-only page stays independent.</p></div>{connected&&<button className="lr-secondary" onClick={()=>void controller.disconnect()}>Disconnect purchase session</button>}</div>
   {state.notice&&<p className="lr-alert" role="alert">{state.notice}</p>}
   {!connected?<section className="lr-connect"><div><span className="lr-step">01</span><h2>Connect purchase test account</h2><p>Purchase access is granted separately by the local service. A read-only code cannot purchase here.</p><p className="lr-note">Connect account → Enter tickets → Review amount → Confirm or reject</p></div>
    <form onSubmit={connect}><label htmlFor="purchase-code">Purchase access code</label><input id="purchase-code" type="password" value={code} onChange={e=>setCode(e.target.value)} autoComplete="off" maxLength={64} disabled={connecting} required/>
     <button className="lr-primary" disabled={connecting||!code.trim()}>{state.status==='checking'?'Checking connection…':state.status==='connecting'?'Connecting…':state.status==='disconnecting'?'Disconnecting…':'Connect purchase test account'}</button>
     {state.notice?.startsWith('Disconnection')&&<button type="button" className="lr-secondary" onClick={()=>void controller.disconnect()}>Try disconnecting again</button>}
    </form></section>:<>
    <section className="lr-toolbar"><label>Current purchase account<select value={state.accountId} disabled={busy} onChange={e=>{setCount('');controller.selectAccount(e.target.value);}}>{state.session!.binding.accounts.map(a=><option key={a.accountId}>{a.accountId}</option>)}</select></label><p>Independent test scenario<strong>{state.session!.binding.scope.scenarioId}</strong></p><button className="lr-secondary" disabled={busy} onClick={()=>void controller.refresh()}>Reload account and original transaction</button></section>
    {state.overviewPhase==='loading'&&<p className="lr-state" role="status">Loading account balance and original transactions…</p>}
    {overview&&<section className="lr-round lp-summary"><div className="lr-section-title"><h2>Current account</h2><span className="lr-status">{overview.status==='open'?'Round open':overview.status==='closed'?'Round closed':'Round not open'}</span></div>
     <div className="lr-stats"><div><span>Available simulated balance</span><strong>{atomsToDecimal(overview.balanceAtoms,overview.asset.decimals)} <small>{overview.asset.symbol}</small></strong></div><div><span>Your valid tickets</span><strong>{overview.accountTickets}</strong></div><div><span>Total round tickets</span><strong>{overview.totalTickets}</strong></div></div>
     <p className="lr-note">{overview.round.roundId} · {overview.round.ruleVersion} · Per ticket: {amount(overview.unitPriceAtoms)}. Per-purchase limit: {overview.limits.perPurchaseTickets} tickets; account round limit: {overview.limits.perAccountTickets} tickets; round limit: {overview.limits.roundTickets} tickets. These are test settings, not final product limits.</p></section>}
    <div className="lr-detail-grid">
     <section className="lr-tickets"><p className="lr-eyebrow">01 / ENTER</p><h2>This purchase</h2><form className="lp-form" onSubmit={draft}><label htmlFor="ticket-count">Ticket quantity</label><input id="ticket-count" inputMode="numeric" autoComplete="off" pattern="[1-9][0-9]*" maxLength={78} value={count} disabled={disabled} onChange={e=>setCount(e.target.value)} placeholder="Enter a positive whole number" required aria-describedby="purchase-hint"/>
      <p id="purchase-hint" className="lr-note">{count&&overview?issue??('Estimated amount: '+amount((BigInt(count)*BigInt(overview.unitPriceAtoms)).toString())):'Review the ticket quantity and amount again in the next step.'}</p>
      <button className="lr-primary" disabled={disabled||!!issue}>Review this amount</button></form>
      <p className="lr-note">This step only saves a pending record. It does not debit assets or reserve tickets. Each confirmation applies only to this amount.</p></section>
     <section className="lr-transaction" aria-busy={busy||state.transactionPhase==='loading'}><p className="lr-eyebrow">02 / CONFIRM</p><h2>{pending?'Review and confirm':'Transaction details'}</h2>
      {busy?<p className="lr-state" role="status">{state.action==='draft'?'Saving the pending record…':state.action==='confirm'?'Confirming and executing this purchase…':'Recording the rejection…'}</p>:state.transactionPhase==='loading'?<p className="lr-state" role="status">Looking up the original transaction…</p>:!tx?<p className="lr-state">{state.action==='unknown'?'The outcome is not verified. Look up the original transaction again.':'Enter a ticket quantity or select an original transaction below.'}</p>:<>
       <span className={'lr-status '+(['rejected','failed'].includes(tx.status)?'lp-warning':'')}>{labels[tx.status]}</span>
       <dl className="lp-confirm"><dt>Purchase account</dt><dd>{tx.actor.accountId}</dd><dt>Ticket quantity</dt><dd>{tx.ticketCount} tickets</dd><dt>Exact amount</dt><dd><strong>{amount(tx.amountAtoms)}</strong></dd><dt>Round</dt><dd>{tx.round.roundId}</dd></dl>
       {pending&&<div className="lp-actions"><button className="lr-primary" onClick={()=>void controller.decide('confirm')}>{tx.status==='approved'?'Continue original transaction':'Confirm amount and execute'}</button>{tx.status==='awaiting-confirmation'&&<button className="lr-secondary" onClick={()=>void controller.decide('reject')}>Reject this purchase</button>}</div>}
       {tx.status==='approved'&&<p className="lr-alert">Approval is saved, but execution is incomplete. Continuing processes this transaction only; it does not create another purchase.</p>}
       {tx.status==='confirmed'&&<><p className={state.transaction!.recordSync.state==='synced'?'lr-note':'lr-alert'}>{state.transaction!.recordSync.state==='synced'?'Tickets are synced.':'Participation is confirmed; tickets are awaiting sync. Explicitly sync with local tools, then query again.'}</p>{tx.receipt?.outcome==='confirmed'&&<p className="lr-note">Ticket range: {tx.receipt.firstTicket} — {tx.receipt.lastTicket}</p>}</>}
       {tx.status==='failed'&&tx.receipt?.outcome==='failed'&&<p className="lr-alert">{reasons[tx.receipt.reason]}. No assets were debited and no valid tickets were created.</p>}
       {tx.status==='rejected'&&<p className="lr-note">You rejected this purchase. No assets were debited and no tickets were added.</p>}
       <p className="lr-id">{tx.ref.id}</p>
      </>}
     </section>
    </div>
    <section className="lr-round lp-history"><p className="lr-eyebrow">RECOVERY / RECORDS</p><h2>{state.accountId} — original transactions</h2><p className="lr-note">After refreshing or reconnecting, select the original account to query saved records. Selecting a record only reads it; it does not execute a purchase.</p>
     {overview?.transactions.length===0&&<p className="lr-state">The current account has no submissions yet.</p>}
     {overview&&<ul className="lp-records">{overview.transactions.map(row=><li key={row.id}><div><strong>{row.ticketCount} tickets · {amount(row.amountAtoms)}</strong><p>{labels[row.status]}</p><p className="lr-id">{row.id}</p></div><button className="lr-secondary" disabled={busy} onClick={()=>void controller.readTransaction(row.id)} aria-label={'View original transaction '+row.id}>View original transaction</button></li>)}</ul>}
    </section>
   </>}
   <footer className="lr-footer"><span>LOCAL ONLY</span><p>Disconnecting does not cancel submitted or executing transactions. If the outcome is unclear, query the original record; purchases are not retried automatically. This page does not automatically sync, draw, refund or deploy.</p></footer>
  </main></div>;
}
