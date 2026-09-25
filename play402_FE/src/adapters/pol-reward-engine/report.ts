/**
 * Markdown rendering of an epoch result: a summary for people, deterministic byte for byte. The JSON output of
 * the CLI is the complete record; this view truncates long leaf lists and says so.
 */
import type { EpochRewards, RewardRoot } from './index';

const MAX_LEAF_ROWS = 20;

function row(cells: readonly (string | number)[]): string {
  return `| ${cells.map(cell => String(cell)).join(' | ')} |`;
}

function table(header: readonly string[], rows: readonly (readonly (string | number)[])[]): string {
  return [row(header), row(header.map(() => '---')), ...rows.map(cells => row(cells))].join('\n');
}

function leafTable(root: RewardRoot): string {
  const shown = root.leaves.slice(0, MAX_LEAF_ROWS);
  const lines = [
    `### Root ${root.rootId} leaves (${root.bucket}, protocol ${root.protocolId})`,
    '',
    table(
      ['Allocation', 'Tranche', 'Role', 'Beneficiary', 'Amount (atoms)', 'Proof length'],
      shown.map(leaf => [leaf.allocationId, leaf.trancheId, leaf.role, leaf.beneficiary, leaf.rawAmountAtoms, leaf.proof.length]),
    ),
  ];
  if (root.leaves.length > shown.length) {
    lines.push('', `${root.leaves.length - shown.length} more leaves are in the JSON output.`);
  }
  return lines.join('\n');
}

export function renderEpochMarkdown(result: EpochRewards): string {
  const status = result.status === 'computed'
    ? `computed (binding term: ${result.bindingTerm})`
    : `paused (${result.pauseReason})`;
  const sections = [
    `# Proof of Liquidity epoch ${result.epochId} (${result.engineVersion})`,
    '',
    `- Design version: ${result.designVersion}`,
    `- Chain: ${result.chainId}, blocks ${result.blockRange.fromBlock} to ${result.blockRange.toBlock}`,
    `- Snapshot hash: ${result.snapshotHash}`,
    `- Calculation version: ${result.calculationVersion}`,
    `- Rights version: ${result.rightsVersion}`,
    `- Eligibility version: ${result.eligibilityVersion}`,
    `- Status: ${status}`,
    '',
    'All amounts are integer atoms of the asset named in the snapshot; nothing here is converted or rounded.',
    '',
    '## Epoch budget',
    '',
    table(['Item', 'Value'], [
      ['Qualified contribution C', result.contributionAtoms],
      ['Effective price p = max(market, b)', result.effectivePriceScaled ?? 'n/a'],
      ['Market term', result.marketTermAtoms],
      ['NAV term', result.navTermAtoms],
      ['E_app', result.eAppAtoms],
      ['Binding term', result.bindingTerm],
      ['Retained by the caps', result.retainedAtoms],
      ['Launch budget unused', result.launchUnusedAtoms],
    ]),
    '',
    '## dApps',
    '',
    table(
      ['Protocol', 'C_i', 'History mean', 'W_i', 'Raw share', 'Cap (bps)', 'Reward', 'Launch fill'],
      result.weights.map((weight, index) => {
        const protocol = result.protocols[index];
        return [
          weight.protocolId, weight.contributionAtoms, weight.historyMeanAtoms, weight.weightAtoms, protocol.rawShareAtoms,
          protocol.effectiveCapBps, protocol.cappedRewardAtoms, protocol.launchFillAtoms,
        ];
      }),
    ),
    '',
    '## Roots',
    '',
    table(
      ['Root', 'Protocol', 'Bucket', 'Amount', 'User pool', 'Operator', 'Dust', 'Total', 'Leaves', 'Merkle root'],
      result.roots.map(root => [
        root.rootId, root.protocolId, root.bucket, root.amountAtoms, root.userPoolAtoms, root.operatorShareAtoms, root.dustAtoms,
        root.totalAtoms, root.leafCount, root.merkleRoot,
      ]),
    ),
  ];
  for (const root of result.roots) sections.push('', leafTable(root));
  sections.push(
    '',
    '## Proposals (RewardRootManager.propose)',
    '',
    table(
      ['Root', 'Epoch', 'Protocol', 'Bucket', 'Total', 'Leaves', 'Merkle root', 'Schedule', 'Ledger version'],
      result.proposals.map(proposal => [
        proposal.rootId, proposal.epochId, proposal.protocolId, proposal.bucket, proposal.total, proposal.leafCount,
        proposal.merkleRoot, proposal.scheduleId, proposal.expectedLedgerVersion,
      ]),
    ),
    '',
  );
  return sections.join('\n');
}
