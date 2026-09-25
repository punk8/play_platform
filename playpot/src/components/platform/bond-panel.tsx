'use client';

import { useCallback, useEffect, useState } from 'react';
import { useConnectModal } from '@rainbow-me/rainbowkit';
import { parseUnits, type Address } from 'viem';
import { useAccount, usePublicClient } from 'wagmi';
import { usePublicConfig } from '@/components/site/providers';
import { bondWriteAbi, erc20Abi, issuanceAbi, issuanceMathAbi, potSupplyAbi } from '@/lib/platform/abi';
import { formatAtoms, formatUtc, shortAddress } from '@/lib/platform/format';
import { STAGE5_SCAN_LIMIT, type BondPosition, type BondProgram } from '@/lib/platform/stage5';
import { Icon } from './icons';
import { Status, Table } from './ledger-blocks';
import { useWalletAction } from './wallet-action';

const SCALE = BigInt(10) ** BigInt(18);

type Held = Readonly<{ address: string; positions: readonly BondPosition[]; truncated: boolean; failed: boolean }>;

/** The wallet's positions from the server's read. A failed read is shown as one, never as a wallet holding nothing. */
async function readHeld(wallet: string): Promise<Held> {
  try {
    const response = await fetch(`/api/platform/bond/${wallet}`, { cache: 'no-store' });
    const body = await response.json() as { positions?: readonly BondPosition[]; truncated?: boolean };
    if (!response.ok || !Array.isArray(body.positions)) return { address: wallet, positions: [], truncated: false, failed: true };
    return { address: wallet, positions: body.positions, truncated: body.truncated === true, failed: false };
  } catch {
    return { address: wallet, positions: [], truncated: false, failed: true };
  }
}
/** How far below the previewed amount a purchase may fill; the backing can move between the preview and the block. */
const SLIPPAGE_BPS = BigInt(50);

/**
 * A wallet's bond positions — what it committed, what has vested, what it can claim (P3-NAV-FULL section 3) — and,
 * when `actions` is on, buying a bond and claiming what has vested. The page ships with `actions` off: K5-3 made
 * the Bond page read-only, and turning the wallet actions on is that decision's to reverse, not this file's.
 *
 * The purchase preview uses the contract's own figures: the value of the asset at the published quote, and the bond
 * price the issuance controller's `bondFloor` gives at the backing `b` of this block. The minimum accepted is 0.5%
 * under that, so a purchase that would fill for less is refused on chain.
 */
export function BondPanel({ programs, now, actions = false }: { programs: readonly BondProgram[]; now: number; actions?: boolean }) {
  const pub = usePublicConfig();
  const client = usePublicClient({ chainId: pub.chainId || undefined });
  const { address, isConnected } = useAccount();
  const { openConnectModal } = useConnectModal();
  const open = actions ? programs.filter(p => !p.closed && p.quote && !p.quote.expired && now >= p.opensAt && now < p.closesAt) : [];
  const [programId, setProgramId] = useState<number>(open[0]?.programId ?? 0);
  const [amount, setAmount] = useState('');
  const [preview, setPreview] = useState<{ key: string; potOut: bigint } | null>(null);
  const [held, setHeld] = useState<Held | null>(null);
  const mine = held && address && held.address.toLowerCase() === address.toLowerCase() ? held : null;
  const positions = mine ? mine.positions : null;
  const load = useCallback(async (wallet: string) => setHeld(await readHeld(wallet)), []);
  const reload = useCallback(() => { if (address) void load(address); }, [address, load]);
  const { status, busyKey, send } = useWalletAction(pub.chainId, reload);
  useEffect(() => {
    if (!address) return;
    let cancelled = false;
    void readHeld(address).then(next => { if (!cancelled) setHeld(next); });
    return () => { cancelled = true; };
  }, [address]);

  const program = open.find(p => p.programId === programId) ?? null;
  let atoms: bigint | null = null;
  try { atoms = program && /^\d+(\.\d+)?$/.test(amount) ? parseUnits(amount, program.assetDecimals) : null; } catch { atoms = null; }
  const previewKey = `${programId}/${atoms ?? ''}`;

  useEffect(() => {
    if (!client || !program?.quote || !atoms || atoms === BigInt(0) || !pub.addresses.issuance) return;
    let cancelled = false;
    (async () => {
      const issuance = pub.addresses.issuance as Address;
      const pot = await client.readContract({ address: issuance, abi: issuanceAbi, functionName: 'POT' });
      const [base, supply] = await Promise.all([
        client.readContract({ address: issuance, abi: issuanceAbi, functionName: 'base' }),
        client.readContract({ address: pot, abi: potSupplyAbi, functionName: 'completeSupply' }),
      ]);
      const b = await client.readContract({ address: issuance, abi: issuanceMathAbi, functionName: 'backing', args: [base, supply] });
      const price = await client.readContract({ address: issuance, abi: issuanceAbi, functionName: 'bondFloor', args: [BigInt(program.quote!.referencePrice), program.discountBps, b] });
      const valueIn = (atoms * BigInt(program.quote!.assetPrice)) / BigInt(10) ** BigInt(program.assetDecimals);
      if (!cancelled) setPreview({ key: previewKey, potOut: price === BigInt(0) ? BigInt(0) : (valueIn * SCALE) / price });
    })().catch(() => { if (!cancelled) setPreview({ key: previewKey, potOut: BigInt(0) }); });
    return () => { cancelled = true; };
  }, [client, program, atoms, previewKey, pub.addresses.issuance]);

  const potOut = preview && preview.key === previewKey ? preview.potOut : null;

  async function buy() {
    if (!program || !atoms || !potOut || !pub.addresses.bonds || !address || !client) return;
    const bonds = pub.addresses.bonds as Address;
    const allowance = await client.readContract({ address: program.asset as Address, abi: erc20Abi, functionName: 'allowance', args: [address, bonds] });
    if (allowance < atoms) {
      const approved = await send('approve', { address: program.asset, abi: erc20Abi, functionName: 'approve', args: [bonds, atoms], checking: `Step 1 of 2: checking the approval of ${amount} ${program.assetSymbol}…`, confirm: `Step 1 of 2: approve exactly ${amount} ${program.assetSymbol} for the bond depository.`, done: 'Approved. Now the purchase.' });
      if (!approved) return;
    }
    const minPotOut = potOut - (potOut * SLIPPAGE_BPS) / BigInt(10_000);
    await send('buy', { address: bonds, abi: bondWriteAbi, functionName: 'purchase', args: [BigInt(program.programId), atoms, minPotOut], confirm: 'Confirm the purchase in your wallet.', done: `Bought: about ${formatAtoms(potOut.toString(), 18, 2)} ${pub.potSymbol}, vesting over ${Math.round(program.vestingSeconds / 86_400)} days.` });
  }

  if (!isConnected) {
    return <div>
      <div className="notice" role="status"><span className="lbl">Connect a wallet</span><p>Your bond positions, what has vested and what you can claim are read from the chain for the wallet you connect.</p></div>
      <div className="wallet-row"><button type="button" className="btn" onClick={() => openConnectModal?.()}>Connect wallet</button></div>
    </div>;
  }

  const rows = (positions ?? []).map(p => {
    const key = `claim-${p.positionId}`;
    return {
      position: `#${p.positionId} · program ${p.programId}`,
      committed: formatAtoms(p.potCommitted, 18, 2),
      vested: formatAtoms(p.vested, 18, 2),
      claimed: formatAtoms(p.claimed, 18, 2),
      ends: formatUtc(p.end),
      state: BigInt(p.claimable) > BigInt(0) ? <Status kind="live">Claimable</Status> : BigInt(p.claimed) === BigInt(p.potCommitted) ? <Status kind="done">Fully claimed</Status> : <Status kind="off">Vesting</Status>,
      act: actions && BigInt(p.claimable) > BigInt(0)
        ? <button type="button" className="btn sm" disabled={busyKey !== null} onClick={() => send(key, { address: pub.addresses.bonds ?? '', abi: bondWriteAbi, functionName: 'claim', args: [BigInt(p.positionId)], done: `Claimed ${formatAtoms(p.claimable, 18, 2)} ${pub.potSymbol}.` })}>{busyKey === key ? 'Working…' : 'Claim'}</button>
        : null,
    };
  });

  return <div>
    <div className="wallet-row"><span className="wallet"><span className="dot live" />{address ? shortAddress(address) : ''}</span></div>
    {!actions ? null : open.length === 0
      ? <div className="notice" role="status"><span className="lbl">Nothing to buy now</span><p>No program is open with a current quote at this block. A program needs its window open and a quote that has not expired.</p></div>
      : <div className="form-row" style={{ marginTop: 12 }}>
        <label className="field"><span>Program</span><select value={programId} onChange={e => setProgramId(Number(e.target.value))}>{open.map(p => <option key={p.programId} value={p.programId}>#{p.programId} · {p.assetSymbol} · {(p.discountBps / 100).toFixed(2)}% discount</option>)}</select></label>
        <label className="field"><span>Amount of {program?.assetSymbol ?? 'the asset'}</span><input inputMode="decimal" value={amount} onChange={e => setAmount(e.target.value.trim())} placeholder="0.00" /></label>
        <div className="field"><span>You receive, vesting</span><b>{potOut === null ? '—' : `${formatAtoms(potOut.toString(), 18, 2)} ${pub.potSymbol}`}</b><small>At least {potOut === null ? '—' : formatAtoms((potOut - (potOut * SLIPPAGE_BPS) / BigInt(10_000)).toString(), 18, 2)}, or the purchase is refused</small></div>
        <button type="button" className="btn" disabled={busyKey !== null || !potOut || potOut === BigInt(0)} onClick={() => void buy()}>{busyKey === 'approve' || busyKey === 'buy' ? 'Working…' : 'Buy'}</button>
      </div>}
    <div style={{ marginTop: 16 }}>
      {mine?.failed && <div className="notice" role="status"><span className="lbl">Not read</span><p>Your positions could not be read from the chain just now. Nothing below means you hold none; try again shortly.</p></div>}
      {mine?.truncated && <div className="notice" role="status"><span className="lbl">Newest positions only</span><p>Only the most recent {STAGE5_SCAN_LIMIT} positions on the depository were read, rather than claiming to show them all. An older position of yours may not be listed here; it is still yours and still claimable on chain.</p></div>}
      <Table caption="Your bond positions" empty={positions === null ? 'Reading your positions from the chain…' : mine?.failed ? 'Not read.' : 'This wallet holds no bond position.'}
        columns={[{ key: 'position', label: 'Position' }, { key: 'committed', label: `${pub.potSymbol} committed`, numeric: true }, { key: 'vested', label: 'Vested', numeric: true }, { key: 'claimed', label: 'Claimed', numeric: true }, { key: 'ends', label: 'Vesting ends' }, { key: 'state', label: 'State' }, { key: 'act', label: '', width: 120 }]}
        rows={rows} />
    </div>
    <div className={`status-line${status.error ? ' error' : ''}`} role="status" hidden={!status.text}>
      <Icon name="info" />{status.text}
      {status.hash && pub.explorerUrl && <> · <a href={`${pub.explorerUrl.replace(/\/$/, '')}/tx/${status.hash}`} target="_blank" rel="noopener noreferrer">transaction</a></>}
    </div>
  </div>;
}
