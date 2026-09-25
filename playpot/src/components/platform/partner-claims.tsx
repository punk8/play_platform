'use client';

import { useCallback, useEffect, useState } from 'react';
import { useConnectModal } from '@rainbow-me/rainbowkit';
import { useAccount } from 'wagmi';
import { partnerDistributorAbi } from '@/lib/platform/abi';
import { usePublicConfig } from '@/components/site/providers';
import { formatAtoms, formatUtc, shortAddress } from '@/lib/platform/format';
import type { WalletAllocation } from '@/lib/platform/stage3';
import { Icon } from './icons';
import { Status, Table } from './ledger-blocks';
import { useWalletAction } from './wallet-action';

const STATUS_LABEL: Record<WalletAllocation['status'], string> = {
  'in-review': 'In review',
  claimable: 'Claimable',
  claimed: 'Claimed',
  locked: 'Not due yet',
  voided: 'Voided',
  unknown: 'Unknown root',
};

/**
 * The operating-distributions tab: what this wallet is owed from a period's surplus, and the one action there
 * is — Claim. Each row is simulated against the chain before the wallet is asked.
 *
 * An allocation this wallet cannot take delivery of is not an error and does not disappear: the contract lets
 * nothing expire, so the row stays, owed, and says which state it is in.
 */
type Held = Readonly<{ address: string; value: readonly WalletAllocation[] | null; published: boolean; error: string | null }>;

/**
 * This wallet's allocations. "Nothing published" (404 with `published: false`) and "could not be read" (503, a
 * network failure) are different answers: the second must never read as "nothing to claim".
 */
async function readAllocations(wallet: string): Promise<Held> {
  try {
    const response = await fetch(`/api/platform/operating/${wallet}`, { cache: 'no-store' });
    const body = await response.json() as { published?: boolean; allocations?: readonly WalletAllocation[]; error?: string };
    if (!response.ok && body.published !== false) return { address: wallet, value: null, published: true, error: body.error ?? 'Your allocations could not be read.' };
    return { address: wallet, value: body.allocations ?? null, published: body.published !== false, error: null };
  } catch {
    return { address: wallet, value: null, published: true, error: 'Your allocations could not be read. Check your connection.' };
  }
}

export function PartnerClaimsPanel({ distributor }: { distributor: string }) {
  const pub = usePublicConfig();
  const { address, isConnected } = useAccount();
  const { openConnectModal } = useConnectModal();
  // Held per wallet, so switching wallets needs no reset step and the effect only loads.
  const [held, setHeld] = useState<Held | null>(null);
  const same = held && address && held.address.toLowerCase() === address.toLowerCase();
  const rowsData = same ? held!.value : null;
  const published = same ? held!.published : true;
  const failure = same ? held!.error : null;
  const loading = Boolean(address) && !same;

  const load = useCallback(async (wallet: string) => { setHeld(await readAllocations(wallet)); }, []);
  const reload = useCallback(() => { if (address) void load(address); }, [address, load]);
  const { status, busyKey, send } = useWalletAction(pub.chainId, reload);

  useEffect(() => {
    if (!address) return;
    let cancelled = false;
    void readAllocations(address).then(value => { if (!cancelled) setHeld(value); });
    return () => { cancelled = true; };
  }, [address]);

  if (!isConnected) {
    return <div>
      <div className="notice" role="status"><span className="lbl">Connect a wallet</span><p>Your share of a period&apos;s operating surplus is read from the chain for the wallet you connect, together with the published allocation set. Nothing about you is stored here.</p></div>
      <div className="wallet-row"><button type="button" className="btn" onClick={() => openConnectModal?.()}>Connect wallet</button></div>
    </div>;
  }

  const rows = (rowsData ?? []).map(item => {
    const key = `${item.rootId}-${item.allocationId}-${item.trancheId}`;
    return {
      root: <span className="mono">#{item.rootId}</span>,
      allocation: <span className="mono">#{item.allocationId}{item.trancheId > 0 ? `·${item.trancheId}` : ''}</span>,
      amount: `${formatAtoms(item.amount, item.decimals, 2)} ${item.symbol}`,
      due: <span className="t-micro">{item.unlockAt > 0 ? formatUtc(item.unlockAt) : '—'}</span>,
      state: item.status === 'claimed' ? <Status kind="done">{STATUS_LABEL[item.status]}</Status>
        : item.status === 'claimable' ? <Status kind="live">{STATUS_LABEL[item.status]}</Status>
        : item.status === 'voided' || item.status === 'unknown' ? <Status kind="error">{STATUS_LABEL[item.status]}</Status>
        : <Status kind="off">{STATUS_LABEL[item.status]}</Status>,
      act: item.status === 'claimable'
        ? <button type="button" className="btn sm" disabled={busyKey !== null} onClick={() => send(key, {
          address: distributor,
          abi: partnerDistributorAbi,
          functionName: 'claim',
          args: [BigInt(item.rootId), BigInt(item.allocationId), BigInt(item.houseId), item.asset, BigInt(item.amount), BigInt(item.trancheId), item.proof],
          done: `Claimed ${formatAtoms(item.amount, item.decimals, 2)} ${item.symbol} from root #${item.rootId}.`,
        })}>{busyKey === key ? 'Working…' : 'Claim'}</button>
        : null,
    };
  });

  return <div>
    <div className="wallet-row">
      <span className="wallet"><span className="dot live" />{address ? shortAddress(address) : ''}</span>
      {!published && <span className="chip">NO ALLOCATION SET PUBLISHED</span>}
    </div>
    {loading && <p className="empty">Reading your allocations from the chain…</p>}
    {!loading && failure && <div className="notice error" role="status">
      <span className="lbl">Not read</span>
      <p>{failure} Nothing is listed rather than a list that may be wrong; what you are owed does not change.</p>
      <div className="wallet-row"><button type="button" className="btn ghost sm" onClick={reload}>Try again</button></div>
    </div>}
    {!loading && !failure && !published && <div className="notice" role="status">
      <span className="lbl">Nothing published yet</span>
      <p>No allocation set has been published for an operating distribution, so there is nothing to claim. A set is published once a period&apos;s root is funded.</p>
    </div>}
    {!loading && !failure && published && <Table caption="Your operating distributions" empty="This wallet has no allocation in the published set."
      columns={[{ key: 'root', label: 'Root' }, { key: 'allocation', label: 'Allocation' }, { key: 'amount', label: 'Amount', numeric: true }, { key: 'due', label: 'Due', wrap: true }, { key: 'state', label: 'State' }, { key: 'act', label: '', width: 120 }]}
      rows={rows} />}
    <div className={`status-line${status.error ? ' error' : ''}`} role="status" hidden={!status.text}>
      <Icon name="info" />{status.text}
      {status.hash && pub.explorerUrl && <> · <a href={`${pub.explorerUrl.replace(/\/$/, '')}/tx/${status.hash}`} target="_blank" rel="noopener noreferrer">transaction</a></>}
    </div>
    <p className="t-micro" style={{ marginTop: 10 }}>
      An allocation never expires. If it cannot be delivered today it stays owed here until it can be.
    </p>
  </div>;
}
