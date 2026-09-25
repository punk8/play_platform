'use client';

import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { useConnectModal } from '@rainbow-me/rainbowkit';
import { BaseError, ContractFunctionRevertedError, UserRejectedRequestError, type Address, type Hex } from 'viem';
import { useAccount, usePublicClient, useSwitchChain, useWriteContract } from 'wagmi';
import { usePublicConfig } from '@/components/site/providers';
import { distributorAbi } from '@/lib/platform/abi';
import { revertName } from '@/lib/platform/reverts';
import { formatAtoms, formatUtc } from '@/lib/platform/format';
import type { WalletDistributions, WalletLeaf } from '@/lib/platform/read-model';
import type { distributionsView } from '@/lib/platform/view';

type View = Extract<ReturnType<typeof distributionsView>, { state: 'ready' }>;
type TabId = View['tabs'][number]['id'];

const STATUS_LABEL: Record<WalletLeaf['status'], string> = {
  'in-review': 'In review',
  claimable: 'Claimable',
  claimed: 'Claimed',
  voided: 'Voided',
  locked: 'Locked',
  unknown: 'Unknown root',
};

const REVERT_REASON: Record<string, string> = {
  AlreadyClaimed: 'This leaf has already been claimed.',
  RootNotClaimable: 'This root is not confirmed yet.',
  TrancheLocked: 'This tranche is not unlocked yet.',
  InvalidProof: 'The proof does not match the confirmed root. The ledger may be behind the chain.',
  RootFundsExceeded: 'The root is not funded for this amount.',
};

function explain(error: unknown): string {
  if (error instanceof BaseError) {
    const revert = error.walk(candidate => candidate instanceof ContractFunctionRevertedError);
    if (revert instanceof ContractFunctionRevertedError) {
      const name = revertName(revert);
      return REVERT_REASON[name] ?? `The claim cannot be sent: ${name || revert.reason || 'the contract rejected it'}.`;
    }
    if (error.walk(candidate => candidate instanceof UserRejectedRequestError)) return 'The transaction was declined in your wallet. Nothing was sent.';
    return `The claim could not be sent: ${error.shortMessage}`;
  }
  const short = (error as { shortMessage?: unknown } | null)?.shortMessage;
  return typeof short === 'string' && short ? `The claim could not be sent: ${short}` : 'The claim could not be sent. Check your connection and try again.';
}

type Preview = Readonly<{ note: string; rows: readonly Readonly<{ epoch: string; root: string; budget: string; perSeat: string; status: string }>[] }>;
export type Previews = Readonly<{ partner: Preview; launch: Preview }> | null;

function PreviewTable({ preview }: { preview: Preview }) {
  return <div>
    <p className="lead">{preview.note}</p>
    <div className="tbl-wrap"><table className="tbl"><caption className="sr-only">Distributions</caption>
      <thead><tr><th scope="col">Epoch</th><th scope="col">Root</th><th scope="col" className="num">Budget</th><th scope="col" className="num">Per seat</th><th scope="col">Status</th></tr></thead>
      <tbody>{preview.rows.map(row => <tr key={row.root}><td>{row.epoch}</td><td className="mono">{row.root}</td><td className="num">{row.budget}</td><td className="num">{row.perSeat}</td><td>{row.status}</td></tr>)}</tbody>
    </table></div>
  </div>;
}

export function DistributionsPanel({ view, previews = null, partner = null }: { view: View; previews?: Previews; partner?: ReactNode }) {
  const [tab, setTab] = useState<TabId>('pol');
  const active = view.tabs.find(item => item.id === tab) ?? view.tabs[2];
  const preview = previews && (active.id === 'partner' ? previews.partner : active.id === 'launch' ? previews.launch : null);
  // A real operating distribution takes precedence over the preview and over the not-open note: once stage 3 is
  // configured the tab is open, whatever the stage-1 view still says about it.
  if (active.id === 'partner' && partner) {
    return <div>
      <div className="tabs" role="tablist" aria-label="Distribution types">
        {view.tabs.map(item => <button key={item.id} role="tab" aria-selected={tab === item.id} className={tab === item.id ? 'active' : undefined} onClick={() => setTab(item.id)}>{item.label}</button>)}
      </div>
      <div role="tabpanel" style={{ marginTop: 16 }}>{partner}</div>
    </div>;
  }
  return <div>
    <div className="tabs" role="tablist" aria-label="Distribution types">
      {view.tabs.map(item => <button key={item.id} role="tab" aria-selected={tab === item.id} className={tab === item.id ? 'active' : undefined} onClick={() => setTab(item.id)}>{item.label}</button>)}
    </div>
    <div role="tabpanel" style={{ marginTop: 16 }}>
      {active.open ? <PolClaims view={view} /> : preview ? <PreviewTable preview={preview} /> : <div className="notice"><span className="lbl">Not open yet</span><p>{active.note}</p></div>}
    </div>
  </div>;
}

function PolClaims({ view }: { view: View }) {
  const pub = usePublicConfig();
  const { address, isConnected, chainId } = useAccount();
  const { openConnectModal } = useConnectModal();
  const { switchChainAsync } = useSwitchChain();
  const client = usePublicClient({ chainId: view.pol.chainId ?? undefined });
  const { writeContractAsync } = useWriteContract();
  // Distributions are remembered per wallet, so switching wallets needs no reset step and the effect only loads.
  const [held, setHeld] = useState<{ address: string; value: WalletDistributions | null } | null>(null);
  const current = held && address && held.address.toLowerCase() === address.toLowerCase() ? held : null;
  const data = current?.value ?? null;
  const loading = Boolean(address) && current === null;
  const [status, setStatus] = useState<{ text: string; error?: boolean; hash?: Hex }>({ text: '' });
  const [busy, setBusy] = useState<string | null>(null);
  // Leaves claimed in this session: the indexed ledger shows them as claimed only after its next run, and until then
  // the row must not offer the same claim again.
  const [claimedNow, setClaimedNow] = useState<ReadonlySet<string>>(() => new Set());

  const load = useCallback(async (wallet: string) => {
    try {
      const response = await fetch(`/api/platform/distributions/${wallet}`, { cache: 'no-store' });
      if (!response.ok) throw new Error('unavailable');
      setHeld({ address: wallet, value: await response.json() as WalletDistributions });
    } catch {
      setHeld({ address: wallet, value: null });
      setStatus({ text: 'Your distributions could not be read from the ledger. Try again in a moment.', error: true });
    }
  }, []);

  // The fetch is issued from the effect and the state is set only when the response lands (no synchronous setState).
  useEffect(() => {
    if (!address) return;
    let cancelled = false;
    fetch(`/api/platform/distributions/${address}`, { cache: 'no-store' }).then(async response => {
      if (!response.ok) throw new Error('unavailable');
      const value = await response.json() as WalletDistributions;
      if (!cancelled) setHeld({ address, value });
    }).catch(() => {
      if (cancelled) return;
      setHeld({ address, value: null });
      setStatus({ text: 'Your distributions could not be read from the ledger. Try again in a moment.', error: true });
    });
    return () => { cancelled = true; };
  }, [address]);

  async function claim(leaf: WalletLeaf) {
    if (!address || !client || !view.pol.distributor || view.pol.chainId === null) return;
    const key = leafKey(leaf);
    setBusy(key);
    setStatus({ text: 'Checking the claim against the chain…' });
    try {
      if (chainId !== view.pol.chainId) {
        setStatus({ text: 'Switching your wallet to the platform chain…' });
        await switchChainAsync({ chainId: view.pol.chainId });
      }
      const args = [BigInt(leaf.claim.rootId), BigInt(leaf.claim.allocationId), BigInt(leaf.claim.houseId), BigInt(leaf.claim.rawAmount), BigInt(leaf.claim.trancheId), leaf.claim.proof as Hex[]] as const;
      const { request } = await client.simulateContract({ address: view.pol.distributor as Address, abi: distributorAbi, functionName: 'claim', args, account: address });
      setStatus({ text: 'Confirm the claim in your wallet.' });
      const hash = await writeContractAsync(request);
      setStatus({ text: 'Sent. Waiting for the receipt…', hash });
      const receipt = await client.waitForTransactionReceipt({ hash });
      if (receipt.status !== 'success') {
        setStatus({ text: 'The transaction was mined but reverted. Nothing was paid out.', error: true, hash });
        return;
      }
      setClaimedNow(previous => new Set(previous).add(key));
      setStatus({ text: `Claimed. ${formatAtoms(leaf.rawAmountAtoms, view.pol.potDecimals)} ${view.pol.potSymbol} were sent to your wallet; the ledger shows it once the block is indexed.`, hash });
      await load(address);
    } catch (error) {
      setStatus({ text: explain(error), error: true });
    } finally {
      setBusy(null);
    }
  }

  const potAmount = (atoms: string) => `${formatAtoms(atoms, view.pol.potDecimals)} ${view.pol.potSymbol}`;
  return <div>
    <div className="sources" id="wallet" style={{ marginTop: 0 }}><span className="tag">{view.pol.source}</span></div>
    <div className="wallet-row">
      {isConnected && address ? <span className="wallet"><span className="dot live" />{address.slice(0, 6)}…{address.slice(-4)}</span>
        : <button className="btn ghost sm" onClick={() => openConnectModal?.()}>Connect a wallet to see your rewards</button>}
      {data && <span className="chip">CLAIMABLE {potAmount(data.claimableAtoms)} · CLAIMED {potAmount(data.claimedAtoms)} · AS OF BLOCK {data.asOfBlock?.toLocaleString('en-US') ?? '—'}</span>}
    </div>
    {isConnected && (loading ? <p className="empty">Reading your distributions…</p> : data && data.leaves.length === 0 ? <p className="empty">No {view.pol.potSymbol} incentives are assigned to this wallet yet. They appear here after an epoch closes and its root is confirmed.</p> : data && <div className="tbl-wrap"><table className="tbl"><caption className="sr-only">Your PoL rewards</caption>
      <thead><tr><th scope="col">Epoch</th><th scope="col">Kind</th><th scope="col">Root</th><th scope="col" className="num">Amount</th><th scope="col">Status</th><th scope="col" className="act"><span className="sr-only">Action</span></th></tr></thead>
      <tbody>{data.leaves.map(indexed => {
        const key = leafKey(indexed);
        const leaf: WalletLeaf = claimedNow.has(key) ? { ...indexed, status: 'claimed' } : indexed;
        return <tr key={key}>
          <td>{leaf.epochId === null ? '—' : `Epoch ${leaf.epochId}`}</td>
          <td>{leaf.bucket === 'LaunchApp' ? 'Launch fill' : 'PoL reward'}</td>
          <td className="mono">#{leaf.rootId} · leaf {leaf.allocationId}{leaf.trancheId > 0 ? `·${leaf.trancheId}` : ''}</td>
          <td className="num">{potAmount(leaf.rawAmountAtoms)}</td>
          <td><span className={`tag${leaf.status === 'claimable' ? ' lime' : leaf.status === 'claimed' ? '' : ' muted'}`}>{STATUS_LABEL[leaf.status]}</span>{leaf.status === 'locked' && leaf.unlockAt !== null && <span className="t-micro"> opens {formatUtc(leaf.unlockAt)}</span>}</td>
          <td className="act">{leaf.status === 'claimable' && <button className="btn sm" disabled={busy !== null} onClick={() => claim(leaf)}>{busy === key ? 'Working…' : 'Claim'}</button>}</td>
        </tr>;
      })}</tbody></table></div>)}
    <div className={`status-line${status.error ? ' error' : ''}`} role="status" hidden={!status.text}>
      {status.text}{status.hash && pub.explorerUrl && <> · <a href={`${pub.explorerUrl.replace(/\/$/, '')}/tx/${status.hash}`} target="_blank" rel="noopener noreferrer">transaction</a></>}
    </div>
    {!isConnected && <p className="foot">{summary(view)}</p>}
  </div>;
}

/** One row per claim bit: a vesting allocation is a leaf per tranche under the same allocation id. */
function leafKey(leaf: WalletLeaf): string {
  return `${leaf.rootId}:${leaf.trancheId}:${leaf.allocationId}`;
}

/** What the platform has assigned so far, for a visitor without a wallet: the confirmed roots and what they carry. */
function summary(view: View): string {
  const confirmed = view.pol.roots.filter(root => root.status === 'Confirmed');
  if (confirmed.length === 0) return 'No root has been confirmed yet; incentives appear here after an epoch closes and its root is confirmed.';
  return `${confirmed.length} confirmed root${confirmed.length === 1 ? '' : 's'} so far, one PoL root and one launch fill per epoch; the list is below. Your own leaves, their status and the exact claim show once a wallet is connected.`;
}
