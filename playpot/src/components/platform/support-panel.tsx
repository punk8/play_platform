'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import { useConnectModal } from '@rainbow-me/rainbowkit';
import { useAccount } from 'wagmi';
import { growthAbi } from '@/lib/platform/abi';
import { usePublicConfig } from '@/components/site/providers';
import { formatAtoms, formatUtc, shortAddress } from '@/lib/platform/format';
import type { RoundView } from '@/lib/platform/stage3';
import { Meter } from './charts';
import { Icon } from './icons';
import { Status, Table } from './ledger-blocks';
import { useWalletAction } from './wallet-action';

const ROUND_LABEL: Record<RoundView['state'], string> = {
  none: 'No round',
  voting: 'Voting',
  decided: 'Decided',
  failed: 'Below quorum',
  voided: 'Voided',
};

/** How far a project's grant has been paid, and whether it was stopped. */
function grantState(project: RoundView['projects'][number]): { label: string; kind: 'live' | 'done' | 'off' | 'error' } {
  if (project.cancelled) return { label: 'Stopped', kind: 'error' };
  if (project.award === '0') return { label: 'No grant', kind: 'off' };
  const done = project.milestonesConfirmed.filter(Boolean).length;
  if (done === 0) return { label: 'Awarded', kind: 'live' };
  if (done === project.milestonesConfirmed.length) return { label: 'Paid in full', kind: 'done' };
  return { label: `In progress · ${done}/${project.milestonesConfirmed.length}`, kind: 'live' };
}

/**
 * The growth round, read from the chain, and the one action a House has: Vote. A later vote replaces the earlier
 * one entirely, which is what the contract does, so the form always shows the whole allocation rather than a
 * delta. A project this House is a related party to cannot be voted for, and the row says so.
 */
export function SupportPanel({ round: initial }: { round: RoundView }) {
  const pub = usePublicConfig();
  const { address, isConnected } = useAccount();
  const { openConnectModal } = useConnectModal();
  // `value: null` is a failed read of this wallet's view; the anonymous round from the server stays on screen.
  const [held, setHeld] = useState<{ address: string; value: RoundView | null } | null>(null);
  const mine = held && address && held.address.toLowerCase() === address.toLowerCase() ? held : null;
  const round = mine?.value ?? initial;
  const loading = Boolean(address) && mine === null;
  const failed = mine !== null && mine.value === null;
  const seatSeconds = (value: string | bigint) => formatAtoms(value.toString(), 0, 0);
  const [weights, setWeights] = useState<Record<number, string>>({});

  const load = useCallback(async (wallet: string) => {
    try {
      const response = await fetch(`/api/platform/growth/${wallet}`, { cache: 'no-store' });
      setHeld({ address: wallet, value: response.ok ? await response.json() as RoundView : null });
    } catch {
      // The server-rendered round stays on screen; a failed refresh must not blank the page.
      setHeld({ address: wallet, value: null });
    }
  }, []);
  const reload = useCallback(() => { if (address) void load(address); }, [address, load]);
  const { status, busyKey, send } = useWalletAction(pub.chainId, reload);

  useEffect(() => {
    if (!address) return;
    let cancelled = false;
    fetch(`/api/platform/growth/${address}`, { cache: 'no-store' })
      .then(async response => { const value = response.ok ? await response.json() as RoundView : null; if (!cancelled) setHeld({ address, value }); })
      .catch(() => { if (!cancelled) setHeld({ address, value: null }); });
    return () => { cancelled = true; };
  }, [address]);

  const open = round.state === 'voting' && round.blockTimestamp >= round.votingStart && round.blockTimestamp < round.votingEnd;
  const available = BigInt(round.yourWeight);
  const chosen = useMemo(() => round.projects.reduce((sum, project) => {
    const raw = weights[project.projectId];
    if (!raw || project.relatedToYou) return sum;
    try {
      return sum + BigInt(raw);
    } catch {
      return sum;
    }
  }, BigInt(0)), [round.projects, weights]);
  const overWeight = chosen > available;
  const canVote = open && round.houseId > 0 && available > BigInt(0) && chosen > BigInt(0) && !overWeight;

  async function castVote() {
    const picked = round.projects.filter(project => !project.relatedToYou && (weights[project.projectId] ?? '') !== '' && BigInt(weights[project.projectId] || '0') > BigInt(0));
    await send('vote', {
      address: pub.addresses.growth ?? '',
      abi: growthAbi,
      functionName: 'vote',
      args: [BigInt(round.roundId), BigInt(round.houseId), picked.map(p => BigInt(p.projectId)), picked.map(p => BigInt(weights[p.projectId]))],
      confirm: `Confirm ${seatSeconds(chosen)} of your ${seatSeconds(available)} seat-seconds across ${picked.length} ${picked.length === 1 ? 'project' : 'projects'}.`,
      done: 'Your vote replaced whatever this House had cast before.',
    });
  }

  const rows = round.projects.map(project => {
    const state = grantState(project);
    return {
      project: <span className="name">#{project.projectId} {shortAddress(project.recipient)}</span>,
      votes: round.votesCast === '0' ? '—' : <Meter fraction={Number(BigInt(project.votes)) / Math.max(1, Number(BigInt(round.votesCast)))} className="inline" />,
      award: project.award === '0' ? '—' : `${formatAtoms(project.award, round.decimals, 2)} ${round.symbol}`,
      released: project.award === '0' ? '—' : `${formatAtoms(project.released, round.decimals, 2)} ${round.symbol}`,
      milestones: <span className="t-micro">{project.milestonesConfirmed.map((done, index) => `${index + 1}${done ? '✓' : '·'}`).join(' ')}</span>,
      related: project.relatedToYou ? <Status kind="error">Related · you abstain</Status> : <span className="t-micro">—</span>,
      state: <Status kind={state.kind}>{state.label}</Status>,
      yours: open && round.houseId > 0 && !project.relatedToYou
        ? <input type="number" min={0} inputMode="numeric" aria-label={`Weight for project ${project.projectId}`}
            value={weights[project.projectId] ?? ''} placeholder={project.yourVote === '0' ? '0' : project.yourVote}
            onChange={event => setWeights(current => ({ ...current, [project.projectId]: event.target.value.replace(/[^0-9]/g, '') }))} />
        : <span className="t-micro">{project.yourVote === '0' ? '—' : seatSeconds(project.yourVote)}</span>,
    };
  });

  return <div>
    <div className="wallet-row">
      <span className="chip"><span className={`dot ${open ? 'live' : 'off'}`} />ROUND #{round.roundId} · {ROUND_LABEL[round.state].toUpperCase()}</span>
      <span className="chip">BUDGET {formatAtoms(round.budget, round.decimals, 0)} {round.symbol}</span>
      {round.state === 'decided' && <span className="chip">AWARDED {formatAtoms(round.awarded, round.decimals, 0)} · RETAINED {formatAtoms(round.retained, round.decimals, 0)}</span>}
      {isConnected && address
        ? <span className="wallet"><span className="dot live" />{shortAddress(address)}</span>
        : <button type="button" className="btn ghost sm" onClick={() => openConnectModal?.()}>Connect a wallet to vote</button>}
    </div>
    <p className="lead">
      {round.state === 'voting' && !open ? `The window opens ${formatUtc(round.votingStart)} and closes ${formatUtc(round.votingEnd)}.`
        : open ? `Votes are weighted by each House's seat time in epoch ${round.weightEpochId}, which is finished — so it cannot be bought during the round. A later vote replaces the earlier one.`
        : round.state === 'failed' ? 'The round did not reach its quorum, so nothing was awarded and the whole budget stays for the next one.'
        : round.state === 'decided' ? 'The round is decided. What the project cap cut off, and what the rounding left, stays in the budget rather than going to the other projects.'
        : 'This round was dropped before it was decided; the whole budget is still unallocated.'}
    </p>
    <div className="kv"><span>Votes cast of epoch {round.weightEpochId} seat time, in seat-seconds</span><b>{seatSeconds(round.votesCast)} of {seatSeconds(round.totalWeight)}</b></div>
    <Meter fraction={Number(BigInt(round.votesCast)) / Math.max(1, Number(BigInt(round.totalWeight)))} thick />
    <div style={{ marginTop: 14 }}>
      <Table caption="Projects" empty="This round lists no project."
        columns={[{ key: 'project', label: 'Project' }, { key: 'votes', label: 'Of votes cast', width: 120 }, { key: 'award', label: 'Grant', numeric: true }, { key: 'released', label: 'Paid', numeric: true }, { key: 'milestones', label: 'Milestones' }, { key: 'related', label: 'Related parties' }, { key: 'state', label: 'State' }, { key: 'yours', label: 'Your weight', width: 130 }]}
        rows={rows} />
    </div>
    {isConnected && loading && <p className="empty">Reading your House&apos;s weight from the chain…</p>}
    {isConnected && failed && <div className="notice error" role="status" style={{ marginTop: 14 }}>
      <span className="lbl">Not read</span><p>Your House&apos;s weight could not be read just now, so voting is not offered rather than offered on a wrong figure.</p>
      <div className="wallet-row"><button type="button" className="btn ghost sm" onClick={reload}>Try again</button></div>
    </div>}
    {isConnected && !loading && !failed && round.houseId === 0 && <div className="notice" role="status" style={{ marginTop: 14 }}>
      <span className="lbl">No House for this wallet</span><p>Voting needs a House with seat time in epoch {round.weightEpochId}.</p>
    </div>}
    {open && round.houseId > 0 && <div className="wallet-row">
      <button type="button" className="btn" disabled={!canVote || busyKey !== null} onClick={castVote}>
        {busyKey === 'vote' ? 'Working…' : `Vote · ${seatSeconds(chosen)} of ${seatSeconds(available)}`}
      </button>
      <span className="t-micro">
        {available === BigInt(0) ? `This House earned no seat time in epoch ${round.weightEpochId}.`
          : overWeight ? 'That is more weight than this House has.'
          : round.yourCast !== '0' ? `This House has ${seatSeconds(round.yourCast)} seat-seconds cast; voting again replaces all of it.`
          : 'A later vote replaces this one entirely.'}
      </span>
    </div>}
    <div className={`status-line${status.error ? ' error' : ''}`} role="status" hidden={!status.text}>
      <Icon name="info" />{status.text}
      {status.hash && pub.explorerUrl && <> · <a href={`${pub.explorerUrl.replace(/\/$/, '')}/tx/${status.hash}`} target="_blank" rel="noopener noreferrer">transaction</a></>}
    </div>
    <p className="t-micro" style={{ marginTop: 10 }}>
      Read at block {round.blockNumber.toLocaleString('en-US')}. Quorum {round.quorumBps / 100}% of the epoch&apos;s seat time; no project may take more than {round.projectCapBps / 100}% of the budget. Grants are paid by milestone, never up front.
    </p>
  </div>;
}
