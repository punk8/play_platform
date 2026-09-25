import type { Metadata } from 'next';
import { Meter } from '@/components/platform/charts';
import { Icon } from '@/components/platform/icons';
import { Disclosures, Fact, PageHead, Panel, StatGrid, Status, Table } from '@/components/platform/ledger-blocks';
import { PlatformShell } from '@/components/platform/platform-shell';
import { SupportPanel } from '@/components/platform/support-panel';
import { stage3Config } from '@/lib/platform/config';
import { readRound, type RoundView } from '@/lib/platform/stage3';
import { stagePreviewEnabled } from '@/lib/platform/demo';
import { SIMULATED_ROUND, simulatedSupportView } from '@/lib/platform/simulated';
import { disclosuresFor } from '@/lib/platform/view';
import { site } from '@/lib/config';

export const metadata: Metadata = { title: 'Playpot — Support dApps', description: 'Growth budget rounds, project votes and grants; opens with stage 3.' };

// Rendered on every request, like the other platform pages, so the stage preview and the demo switches apply at runtime.
export const dynamic = 'force-dynamic';

const HOW: readonly Readonly<{ label: string; text: string }>[] = [
  { label: 'Budget', text: 'The growth share of F_available, set aside at epoch close once the allocation policy is published.' },
  { label: 'Projects', text: 'Self-operated and partner dApps apply with an agreement: contribution rate, budget, milestones and related parties.' },
  { label: 'Votes', text: 'Each House splits its finalized seat time across the projects it wants funded; a later vote replaces the earlier one.' },
  { label: 'Grants', text: 'Paid by milestone through escrow, never up front; an unspent budget is carried to the next round.' },
  { label: 'Related parties', text: 'A project with a related Charter holder is disclosed and that holder abstains.' },
];

/**
 * Growth rounds. With stage 3 configured and a round opened, the real one from the chain; otherwise the
 * not-open state, or the labelled preview when it is switched on. Stage 3 is all or nothing, like stage 2: with
 * any address missing the page keeps its not-open state rather than showing half a round.
 */
export default async function SupportPage() {
  const stage3 = stage3Config();
  let round: RoundView | null = null;
  let roundError = false;
  if (stage3) {
    try {
      round = await readRound(stage3);
    } catch {
      roundError = true;
    }
  }
  const preview = !round && stagePreviewEnabled() ? simulatedSupportView(process.env.NEXT_PUBLIC_UNIT_SYMBOL || 'U') : null;
  if (round) {
    return <PlatformShell current="/support" status={<span className="chip"><span className="dot live" />Round {round.roundId} · {round.state}</span>}>
      <PageHead title="Support dApps" line="Houses vote their seat time on grants, paid by milestone." facts={<Fact dot="live">Read at block {round.blockNumber.toLocaleString('en-US')}</Fact>} />
      <div className="row c1"><Panel index="01" icon="support" title="The round" right={<span className="more">Budget, projects, milestones, related parties and your vote</span>}>
        <SupportPanel round={round} />
      </Panel></div>
      <div className="row c1"><Panel index="02" icon="shield" title="How a round works">
        <div className="defs">{HOW.map(item => <div className="r" key={item.label}><span>{item.label}</span><span className="v">{item.text}</span></div>)}</div>
      </Panel></div>
      <Disclosures items={[disclosuresFor(site.tokens.pot)[0], disclosuresFor(site.tokens.pot)[1]]} />
    </PlatformShell>;
  }
  if (roundError) {
    return <PlatformShell current="/support" status={<span className="chip"><span className="dot error" />Stage 3 · unreadable</span>}>
      <PageHead title="Support dApps" line="Houses vote their seat time on grants, paid by milestone." />
      <div className="row c1"><Panel index="01" icon="support" title="The round">
        <div className="notice" role="status"><span className="lbl">The chain could not be read</span><p>This page reads the growth round from the chain on every request. It shows nothing rather than a figure that may be stale.</p></div>
      </Panel></div>
      <Disclosures items={[disclosuresFor(site.tokens.pot)[0], disclosuresFor(site.tokens.pot)[1]]} />
    </PlatformShell>;
  }
  // Stage 3 configured but no round yet is not the same as stage 3 not open: the words follow the configuration.
  const live = stage3 !== null;
  return <PlatformShell current="/support" status={<span className="chip"><span className={`dot ${preview ? 'live' : 'off'}`} />{preview ? `Stage 3 · Round ${SIMULATED_ROUND.round} open` : live ? 'Stage 3 · No round yet' : 'Stage 3 · Not open'}</span>}>
    <PageHead title="Support dApps" line="Houses vote their seat time on grants, paid by milestone." facts={<Fact dot="off">{preview ? `Growth round ${SIMULATED_ROUND.round} · Voting open` : live ? 'No growth round yet' : 'No growth round yet · opens with stage 3'}</Fact>} />
    {preview ? <>
      <div className="row c1"><Panel index="01" icon="support" title="The round" right={<span className="more">Budget, grants, votes and what your House can cast</span>}>
        <StatGrid items={preview.stats.map(item => ({ label: item.label, value: item.value, note: item.note }))} />
        <div className="kv" style={{ marginTop: 16 }}><span>Votes cast of the finalized seat time</span><b>{SIMULATED_ROUND.votesCast.toLocaleString('en-US')} of {SIMULATED_ROUND.votesTotal.toLocaleString('en-US')}</b></div><Meter fraction={SIMULATED_ROUND.votesCast / SIMULATED_ROUND.votesTotal} thick />
      </Panel></div>
      <div className="row c1"><Panel index="02" icon="users" title="Projects" right={<span className="more">Agreement, budget, milestones, votes, related parties</span>}>
        <Table caption="Projects" empty="" columns={[{ key: 'name', label: 'Project' }, { key: 'kind', label: 'Kind' }, { key: 'budget', label: 'Budget', numeric: true }, { key: 'contributionRate', label: 'Contribution rate', numeric: true }, { key: 'milestones', label: 'Milestones' }, { key: 'votes', label: 'Votes', numeric: true }, { key: 'share', label: 'Of votes cast', width: 120 }, { key: 'outcome', label: 'Grant' }, { key: 'related', label: 'Related parties', wrap: true }]} rows={preview.projects.map((project, index) => ({ ...project, name: <span className="name">{project.name}</span>, share: <Meter fraction={SIMULATED_ROUND.projects[index].votes / SIMULATED_ROUND.votesCast} className="inline" /> }))} />
      </Panel></div>
      <div className="row c2" style={{ alignItems: 'start' }}>
        <Panel index="03" icon="vote" title="Your vote" right={<span className="tag muted">Preview</span>}>
          <p className="lead">A House splits its finalized seat time across the projects it wants funded; a later vote replaces the earlier one.</p>
          {SIMULATED_ROUND.projects.map(project => <div className="row c2" key={project.name} style={{ marginTop: 10, alignItems: 'center' }}><div><div className="lbl">{project.name}</div><div className="t-micro">{project.related}</div></div><div className="stepper" aria-label={`Votes for ${project.name}`}><button type="button" disabled aria-label="Fewer"><Icon name="minus" /></button><span className="val">0</span><button type="button" disabled aria-label="More"><Icon name="plus" /></button></div></div>)}
          <div className="wallet-row"><button type="button" className="btn" disabled>Vote · 0 of {SIMULATED_ROUND.houseVotes} votes</button><span className="t-micro">A related Charter holder is disclosed and abstains</span></div>
          <div className="status-line" role="status"><Status kind="live">Round {SIMULATED_ROUND.round} · voting open</Status></div>
        </Panel>
        <Panel index="04" icon="shield" title="Rules">
          <ul style={{ margin: 0, paddingLeft: 18, fontSize: 13.5, lineHeight: 1.65, color: 'var(--text-2)' }}>{preview.rules.map(rule => <li key={rule}>{rule}</li>)}</ul>
        </Panel>
      </div>
    </> : <>
      <div className="row c21" style={{ alignItems: 'start' }}>
        <Panel index="01" icon="support" title="The round" right={<span className="tag muted">{live ? 'No round yet' : 'Not open'}</span>}>
          <div className="notice" role="status"><span className="lbl">{live ? 'No growth round yet' : 'No growth round before stage 3'}</span><p>{live ? 'Growth governance is live. A round opens once a growth budget is set aside at an epoch close; it then lists its budget, the projects, their agreements and the votes cast, here.' : 'Growth rounds start once the allocation policy is published and the first growth budget is set aside at an epoch close. Each round then lists its budget, the projects, their agreements and the votes cast, here.'}</p></div>
          <div className="wallet-row"><button type="button" className="btn" disabled>Vote</button><span className="t-micro">Voting needs a House with finalized seat time · {live ? 'opens with the first round' : 'opens with stage 3'}</span></div>
        </Panel>
        <Panel index="02" icon="shield" title="How a round works">
          <div className="defs">{HOW.map(item => <div className="r" key={item.label}><span>{item.label}</span><span className="v">{item.text}</span></div>)}</div>
        </Panel>
      </div>
    </>}
    <Disclosures items={[disclosuresFor(site.tokens.pot)[0], disclosuresFor(site.tokens.pot)[1]]} />
  </PlatformShell>;
}
