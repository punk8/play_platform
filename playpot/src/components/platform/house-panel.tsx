'use client';

import { useCallback, useEffect, useState } from 'react';
import { useConnectModal } from '@rainbow-me/rainbowkit';
import { useAccount } from 'wagmi';
import { seatsAbi } from '@/lib/platform/abi';
import { usePublicConfig } from '@/components/site/providers';
import { formatAtoms, formatUtc, shortAddress } from '@/lib/platform/format';
import type { HouseView, SaleView, WalletPosition } from '@/lib/platform/stage2';
import { Icon } from './icons';
import { Status, Table } from './ledger-blocks';
import { useWalletAction } from './wallet-action';

const STATE_LABEL: Record<WalletPosition['state'], string> = {
  pending: 'Waiting to open',
  active: 'Active',
  exiting: 'Exit requested',
  withdrawn: 'Active · part withdrawn',
  closed: 'Closed',
};

/** What this batch can do right now, from the chain's own figures — never from the visitor's clock alone. */
function nextAction(position: WalletPosition, now: number): 'open' | 'request' | 'withdraw' | 'locked' | 'cooling' | 'none' {
  if (position.state === 'closed') return 'none';
  if (position.state === 'pending') return now >= position.activateAt ? 'open' : 'none';
  if (position.exitingSeats > 0) return now >= position.exitReadyAt ? 'withdraw' : 'cooling';
  return now >= position.minLockEnd ? 'request' : 'locked';
}

/**
 * The three wallet actions of a House: Open seats, Request exit and Withdraw principal. Each batch keeps its own
 * dates, so each row offers only what that batch can do at this block — and says why when it can do nothing yet.
 */
export function HousePanel({ sale, potSymbol }: { sale: SaleView; potSymbol: string }) {
  const pub = usePublicConfig();
  const { address, isConnected } = useAccount();
  const { openConnectModal } = useConnectModal();
  // Held per wallet, so switching wallets needs no reset step and the effect only loads.
  // `value: null` means the read failed; it is never shown as "no House".
  const [held, setHeld] = useState<{ address: string; value: HouseView | null } | null>(null);
  const mine = held && address && held.address.toLowerCase() === address.toLowerCase() ? held : null;
  const house = mine ? mine.value : null;
  const loading = Boolean(address) && mine === null;
  const failed = mine !== null && mine.value === null;
  const [exitSeats, setExitSeats] = useState<Record<number, number>>({});
  const load = useCallback(async (wallet: string) => {
    try {
      const response = await fetch(`/api/platform/house/${wallet}`, { cache: 'no-store' });
      setHeld({ address: wallet, value: response.ok ? await response.json() as HouseView : null });
    } catch {
      setHeld({ address: wallet, value: null });
    }
  }, []);
  const reload = useCallback(() => { if (address) void load(address); }, [address, load]);
  const { status, busyKey, send } = useWalletAction(pub.chainId, reload);

  useEffect(() => {
    if (!address) return;
    let cancelled = false;
    fetch(`/api/platform/house/${address}`, { cache: 'no-store' }).then(async response => {
      const value = response.ok ? await response.json() as HouseView : null;
      if (!cancelled) setHeld({ address, value });
    }).catch(() => { if (!cancelled) setHeld({ address, value: null }); });
    return () => { cancelled = true; };
  }, [address]);

  const now = house?.blockTimestamp ?? sale.blockTimestamp;
  const decimals = 18;
  const seatsAddress = pub.addresses.seats ?? '';
  const rows = (house?.positions ?? []).map(position => {
    const action = nextAction(position, now);
    const key = `position-${position.positionId}`;
    const requested = exitSeats[position.positionId] ?? position.unwithdrawnSeats;
    return {
      batch: <span className="name">#{position.positionId}</span>,
      seats: `${position.unwithdrawnSeats.toLocaleString('en-US')} of ${position.seats.toLocaleString('en-US')}`,
      principal: `${formatAtoms(position.principal, decimals, 0)} ${potSymbol}`,
      earning: position.eligibleSeats.toLocaleString('en-US'),
      dates: <span className="t-micro">{position.activatedAt ? `Opened ${formatUtc(position.activatedAt)}` : `Opens ${formatUtc(position.activateAt)}`}{position.minLockEnd ? ` · lock ends ${formatUtc(position.minLockEnd)}` : ''}{position.exitingSeats > 0 ? ` · ${position.exitingSeats} leaving, ready ${formatUtc(position.exitReadyAt)}` : ''}</span>,
      state: position.state === 'closed' ? <Status kind="done">{STATE_LABEL[position.state]}</Status>
        : position.state === 'exiting' ? <Status kind="error">{STATE_LABEL[position.state]}</Status>
        : position.state === 'pending' ? <Status kind="off">{STATE_LABEL[position.state]}</Status>
        : <Status kind="live">{STATE_LABEL[position.state]}</Status>,
      act: action === 'open'
        ? <button type="button" className="btn sm" disabled={busyKey !== null} onClick={() => send(key, { address: seatsAddress, abi: seatsAbi, functionName: 'activate', args: [BigInt(position.positionId)], done: `Batch #${position.positionId} is open: its seats start earning from this block.` })}>{busyKey === key ? 'Working…' : 'Open seats'}</button>
        : action === 'request'
        ? <span className="wallet-row" style={{ margin: 0 }}>
            <input type="number" min={1} max={position.unwithdrawnSeats} value={requested} aria-label={`Seats to exit from batch ${position.positionId}`}
              onChange={event => setExitSeats(current => ({ ...current, [position.positionId]: Math.max(1, Math.min(position.unwithdrawnSeats, Number(event.target.value) || 1)) }))} />
            <button type="button" className="btn sm" disabled={busyKey !== null} onClick={() => send(key, { address: seatsAddress, abi: seatsAbi, functionName: 'requestExit', args: [BigInt(position.positionId), BigInt(requested)], done: `Exit requested for ${requested} ${requested === 1 ? 'seat' : 'seats'}: they stop earning now, and the principal can be withdrawn after the cooldown.` })}>{busyKey === key ? 'Working…' : 'Request exit'}</button>
          </span>
        : action === 'withdraw'
        ? <button type="button" className="btn sm" disabled={busyKey !== null} onClick={() => send(key, { address: seatsAddress, abi: seatsAbi, functionName: 'withdraw', args: [BigInt(position.positionId)], done: `Withdrawn: the principal of ${position.exitingSeats} ${position.exitingSeats === 1 ? 'seat' : 'seats'} is back in your wallet as ${potSymbol}.` })}>{busyKey === key ? 'Working…' : 'Withdraw principal'}</button>
        : <span className="t-micro">{action === 'locked' ? 'Inside the minimum lock' : action === 'cooling' ? 'Cooling down' : position.state === 'closed' ? '—' : 'Not open yet'}</span>,
    };
  });

  if (!isConnected) {
    return <div>
      <div className="notice" role="status"><span className="lbl">Connect a wallet</span><p>Your Charter, each batch of seats, the locked principal and the activation and exit dates are read from the chain for the wallet you connect. Nothing about you is stored here.</p></div>
      <div className="wallet-row"><button type="button" className="btn" onClick={() => openConnectModal?.()}>Connect wallet</button></div>
    </div>;
  }

  return <div>
    <div className="wallet-row">
      <span className="wallet"><span className="dot live" />{address ? shortAddress(address) : ''}</span>
      {house && house.houseId > 0
        ? <span className="chip">HOUSE #{house.houseId}{house.founding ? ' · FOUNDING' : ''} · SEAT POWER {formatAtoms(house.seatPower, 0, 0)} SEAT-SECONDS</span>
        : house ? <span className="chip">NO HOUSE YET</span> : null}
    </div>
    {loading && <p className="empty">Reading your House from the chain…</p>}
    {failed && <div className="notice error" role="status">
      <span className="lbl">Not read</span>
      <p>Your House could not be read from the chain just now. Nothing is shown rather than a figure that may be wrong.</p>
      <div className="wallet-row"><button type="button" className="btn ghost sm" onClick={reload}>Try again</button></div>
    </div>}
    {house && house.houseId === 0 && <div className="notice" role="status">
      <span className="lbl">No House for this wallet</span>
      <p>A House is created when an allocation of the founding sale is claimed. {house.allocations.length > 0 ? `This wallet holds ${house.allocations.length} allocation${house.allocations.length === 1 ? '' : 's'}: claim ${house.allocations.length === 1 ? 'it' : 'them'} on the founding sale page.` : 'This wallet has no allocation to claim.'}</p>
    </div>}
    {house && house.houseId > 0 && <div style={{ marginTop: 14 }}>
      <Table caption="Seat batches" empty="This House holds no batch of seats."
        columns={[{ key: 'batch', label: 'Batch' }, { key: 'seats', label: 'Seats', numeric: true }, { key: 'principal', label: 'Principal', numeric: true }, { key: 'earning', label: 'Earning', numeric: true }, { key: 'dates', label: 'Dates', wrap: true }, { key: 'state', label: 'State' }, { key: 'act', label: '', width: 190 }]}
        rows={rows} />
      {house.truncated && <p className="t-micro">The ledger holds more positions than this page reads at once; the list above may be partial.</p>}
    </div>}
    <div className={`status-line${status.error ? ' error' : ''}`} role="status" hidden={!status.text}>
      <Icon name="info" />{status.text}
      {status.hash && pub.explorerUrl && <> · <a href={`${pub.explorerUrl.replace(/\/$/, '')}/tx/${status.hash}`} target="_blank" rel="noopener noreferrer">transaction</a></>}
    </div>
    {house && <p className="t-micro" style={{ marginTop: 10 }}>
      Read at block {house.blockNumber.toLocaleString('en-US')}. Requesting an exit stops those seats earning at once; the principal comes back as the same number of {potSymbol} after the cooldown, never as ETH.
    </p>}
  </div>;
}
