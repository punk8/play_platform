'use client';

import { useCallback, useEffect, useState } from 'react';
import { useConnectModal } from '@rainbow-me/rainbowkit';
import { formatEther, type Hex } from 'viem';
import { useAccount } from 'wagmi';
import { saleAbi } from '@/lib/platform/abi';
import { usePublicConfig } from '@/components/site/providers';
import { formatUtc, shortAddress } from '@/lib/platform/format';
import type { HouseView, SaleView } from '@/lib/platform/stage2';
import { Icon } from './icons';
import { Status, Table } from './ledger-blocks';
import { useWalletAction } from './wallet-action';

type Eligibility =
  | { state: 'loading' }
  | { state: 'none-published' }
  | { state: 'not-listed'; root: string }
  | { state: 'listed'; maxSeats: number; proof: readonly string[] }
  | { state: 'error'; message: string };

const ZERO_HASH = `0x${'00'.repeat(32)}`;

/** What a wallet may still do with an allocation, given the sale's state. */
function allocationAction(sale: SaleView, allocation: HouseView['allocations'][number]): 'claim' | 'refund' | 'claimed' | 'refunded' | 'waiting' {
  if (allocation.claimed) return 'claimed';
  if (allocation.refunded) return 'refunded';
  if (sale.state === 'settled') return 'claim';
  if (sale.state === 'failed') return 'refund';
  return 'waiting';
}

/**
 * The three wallet actions of the founding sale: Subscribe, Claim and Refund. Every one is simulated against the
 * chain first and its result named in the status line. The eligibility proof comes from the published list; with
 * no list published, subscribing is closed to everyone and the panel says so rather than showing a live form.
 */
export function FoundingPanel({ sale }: { sale: SaleView }) {
  const pub = usePublicConfig();
  const { address, isConnected } = useAccount();
  const { openConnectModal } = useConnectModal();
  // Both are held per wallet, so the effect only ever loads and never resets.
  const [heldHouse, setHeldHouse] = useState<{ address: string; value: HouseView | null } | null>(null);
  const [heldEligibility, setHeldEligibility] = useState<{ address: string; value: Eligibility } | null>(null);
  const sameWallet = (held: { address: string } | null) => Boolean(held && address && held.address.toLowerCase() === address.toLowerCase());
  const house = sameWallet(heldHouse) ? heldHouse!.value : null;
  // Until this wallet's allocations are read, and when that read fails, the table says so instead of "not subscribed".
  const allocationsLoading = Boolean(address) && !sameWallet(heldHouse);
  const allocationsFailed = sameWallet(heldHouse) && heldHouse!.value === null;
  const eligibility: Eligibility = sameWallet(heldEligibility) ? heldEligibility!.value : { state: 'loading' };
  const [seats, setSeats] = useState(1);
  const reload = useCallback(() => {
    if (!address) return;
    fetch(`/api/platform/house/${address}`, { cache: 'no-store' })
      .then(async response => { setHeldHouse({ address, value: response.ok ? await response.json() as HouseView : null }); })
      .catch(() => setHeldHouse({ address, value: null }));
  }, [address]);
  const { status, busyKey, send } = useWalletAction(pub.chainId, reload);

  useEffect(() => {
    if (!address) return;
    let cancelled = false;
    fetch(`/api/platform/house/${address}`, { cache: 'no-store' }).then(async response => {
      const value = response.ok ? await response.json() as HouseView : null;
      if (!cancelled) setHeldHouse({ address, value });
    }).catch(() => { if (!cancelled) setHeldHouse({ address, value: null }); });
    // Ask for the set the sale froze, so a later list can never be mistaken for the one the contract checks against.
    const frozenRoot = sale.terms && sale.terms.eligibilityRoot !== ZERO_HASH ? `?root=${sale.terms.eligibilityRoot}` : '';
    fetch(`/api/platform/eligibility/${address}${frozenRoot}`, { cache: 'no-store' }).then(async response => {
      const body = await response.json() as { published?: boolean; root?: string; maxSeats?: number; proof?: string[] };
      if (cancelled) return;
      // A server or chain failure is not "no list published": only an explicit answer says that.
      const value: Eligibility = response.ok && body.proof
        ? { state: 'listed', maxSeats: body.maxSeats ?? 0, proof: body.proof }
        : response.status >= 500 ? { state: 'error', message: 'The eligibility list could not be read.' }
        : body.published ? { state: 'not-listed', root: body.root ?? '' } : { state: 'none-published' };
      setHeldEligibility({ address, value });
    }).catch(() => { if (!cancelled) setHeldEligibility({ address, value: { state: 'error', message: 'The eligibility list could not be read.' } }); });
    return () => { cancelled = true; };
  }, [address, sale.terms]);

  const terms = sale.terms;
  const price = terms ? BigInt(terms.priceWeiPerSeat) : BigInt(0);
  const left = terms ? terms.seatsForSale - sale.seatsSold : 0;
  const cap = eligibility.state === 'listed' ? eligibility.maxSeats : 0;
  const taken = house?.seatsSubscribed ?? 0;
  const room = Math.max(0, Math.min(cap - taken, left));
  const cost = price * BigInt(Math.max(0, seats));
  const noList = terms !== null && terms.eligibilityRoot === ZERO_HASH;
  const canSubscribe = sale.open && !noList && eligibility.state === 'listed' && room > 0 && seats > 0 && seats <= room;

  async function subscribe() {
    if (eligibility.state !== 'listed') return;
    await send('subscribe', {
      address: pub.addresses.sale ?? '',
      abi: saleAbi,
      functionName: 'subscribe',
      args: [BigInt(seats), BigInt(eligibility.maxSeats), eligibility.proof as Hex[]],
      value: cost,
      confirm: `Confirm ${seats} ${seats === 1 ? 'seat' : 'seats'} for ${formatEther(cost)} ETH in your wallet.`,
      done: `Subscribed for ${seats} ${seats === 1 ? 'seat' : 'seats'}. Claim it once the sale settles.`,
    });
  }

  const rows = (house?.allocations ?? []).map(allocation => {
    const action = allocationAction(sale, allocation);
    const key = `allocation-${allocation.allocationId}`;
    return {
      id: <span className="mono">#{allocation.allocationId}</span>,
      seats: allocation.seats.toLocaleString('en-US'),
      paid: `${formatEther(BigInt(allocation.paidWei))} ETH`,
      state: action === 'claimed' ? <Status kind="done">Claimed</Status>
        : action === 'refunded' ? <Status kind="done">Refunded</Status>
        : action === 'claim' ? <Status kind="live">Claimable</Status>
        : action === 'refund' ? <Status kind="error">Refundable</Status>
        : <Status kind="off">In the sale</Status>,
      act: action === 'claim'
        ? <button type="button" className="btn sm" disabled={busyKey !== null} onClick={() => send(key, { address: pub.addresses.sale ?? '', abi: saleAbi, functionName: 'claim', args: [BigInt(allocation.allocationId)], done: `Claimed: allocation #${allocation.allocationId} is now a batch of seats in your House.` })}>{busyKey === key ? 'Working…' : 'Claim'}</button>
        : action === 'refund'
        ? <button type="button" className="btn sm" disabled={busyKey !== null} onClick={() => send(key, { address: pub.addresses.sale ?? '', abi: saleAbi, functionName: 'refund', args: [BigInt(allocation.allocationId)], done: `Refunded ${formatEther(BigInt(allocation.paidWei))} ETH to your wallet.` })}>{busyKey === key ? 'Working…' : 'Refund'}</button>
        : null,
    };
  });

  return <div>
    <p className="lead">
      {noList ? 'No eligibility list has been published, so nobody can subscribe yet — not even an administrator. Subscribing opens when the list is published.'
        : sale.state === 'draft' ? 'The terms are not frozen yet. Nothing can be subscribed, and no figure here is final.'
        : sale.open ? 'Whole seats, at the frozen price, from a wallet in the published list. Each write is checked against the chain first, then confirmed in your wallet.'
        : sale.state === 'settled' ? 'The sale has settled. Claim turns each allocation into a batch of seats and a Charter.'
        : sale.state === 'failed' ? 'The sale did not reach its floor. Every subscriber takes their own ETH back; nothing else can happen to it.'
        : sale.terms && sale.blockTimestamp < sale.terms.saleStart ? `The terms are frozen. The window opens ${formatUtc(sale.terms.saleStart)}; nothing can be subscribed before then.`
        : 'The window is closed. One settlement decides whether the seats are claimed or the ETH goes back.'}
    </p>
    <div className="wallet-row">
      {isConnected && address
        ? <span className="wallet"><span className="dot live" />{shortAddress(address)}</span>
        : <button type="button" className="btn ghost sm" onClick={() => openConnectModal?.()}>Connect a wallet to subscribe</button>}
      {isConnected && <span className="chip">
        {eligibility.state === 'listed' ? `ELIGIBLE · ${eligibility.maxSeats.toLocaleString('en-US')} SEATS MAX · ${taken.toLocaleString('en-US')} TAKEN`
          : eligibility.state === 'not-listed' ? 'NOT IN THE PUBLISHED LIST'
          : eligibility.state === 'none-published' ? 'NO LIST PUBLISHED'
          : eligibility.state === 'error' ? 'LIST UNAVAILABLE'
          : 'CHECKING…'}
      </span>}
    </div>
    {sale.open && eligibility.state === 'listed' && <div className="row c2" style={{ marginTop: 0 }}>
      <div className="field">
        <label id="seat-count-label">Seats to subscribe</label>
        <div className="stepper" role="group" aria-labelledby="seat-count-label" aria-describedby="seat-count">
          <button type="button" aria-label="Fewer" disabled={seats <= 1 || busyKey !== null} onClick={() => setSeats(value => Math.max(1, value - 1))}><Icon name="minus" /></button>
          <span className="val">{seats}</span>
          <button type="button" aria-label="More" disabled={seats >= room || busyKey !== null} onClick={() => setSeats(value => Math.min(room, value + 1))}><Icon name="plus" /></button>
        </div>
        <span className="help" id="seat-count">{room.toLocaleString('en-US')} left for this wallet · {left.toLocaleString('en-US')} left in the sale</span>
      </div>
      <div className="field">
        <label>Cost in ETH</label>
        <div className="input"><span>{formatEther(cost)}</span><span className="unit">ETH · {formatEther(price)} per seat</span></div>
        <span className="help">Refunded in full if the sale does not reach {terms?.softCapSeats.toLocaleString('en-US')} seats</span>
      </div>
    </div>}
    <div className="wallet-row">
      <button type="button" className="btn" disabled={!canSubscribe || busyKey !== null} onClick={subscribe}>
        {busyKey === 'subscribe' ? 'Working…' : sale.open ? `Subscribe · ${seats} ${seats === 1 ? 'seat' : 'seats'} · ${formatEther(cost)} ETH` : 'Subscribe'}
      </button>
      <span className="t-micro">{sale.state === 'settled' || sale.state === 'failed' ? 'Claim and Refund are on each allocation below.' : 'Claim and Refund open after the settlement.'}</span>
    </div>
    {isConnected && allocationsLoading && <p className="empty">Reading your allocations from the chain…</p>}
    {isConnected && allocationsFailed && <div className="notice error" role="status" style={{ marginTop: 16 }}>
      <span className="lbl">Not read</span><p>Your allocations could not be read just now. Nothing is listed rather than a list that may be wrong.</p>
      <div className="wallet-row"><button type="button" className="btn ghost sm" onClick={reload}>Try again</button></div>
    </div>}
    {isConnected && !allocationsLoading && !allocationsFailed && <div style={{ marginTop: 16 }}>
      <Table caption="Your allocations" empty={sale.state === 'draft' ? 'Nothing to show before the terms are frozen.' : 'This wallet has not subscribed.'}
        columns={[{ key: 'id', label: 'Allocation' }, { key: 'seats', label: 'Seats', numeric: true }, { key: 'paid', label: 'Paid', numeric: true }, { key: 'state', label: 'State' }, { key: 'act', label: '', width: 120 }]}
        rows={rows} />
      {house?.truncated && <p className="t-micro">The sale has more allocations than this page reads at once; the list above may be partial.</p>}
    </div>}
    <div className={`status-line${status.error ? ' error' : ''}`} role="status" hidden={!status.text}>
      <Icon name="info" />{status.text}
      {status.hash && pub.explorerUrl && <> · <a href={`${pub.explorerUrl.replace(/\/$/, '')}/tx/${status.hash}`} target="_blank" rel="noopener noreferrer">transaction</a></>}
    </div>
    <p className="t-micro" style={{ marginTop: 10 }}>
      Read at block {sale.blockNumber.toLocaleString('en-US')}. Principal comes back as the same number of {pub.potSymbol} after the lock and the cooldown, never as ETH.
    </p>
  </div>;
}
