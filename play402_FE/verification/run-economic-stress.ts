import { readFileSync } from 'node:fs';
import { stressReport } from '../tests/platform-sim/stress';

// The economic simulation (V0.4 page 35's fourth acceptance layer) over a parameter file.
// Usage: run-economic-stress.ts <world.json>
const [file] = process.argv.slice(2);
if (!file) {
  process.stderr.write('Usage: run-economic-stress.ts <world.json>\n');
  process.exitCode = 2;
} else {
  const report = stressReport(JSON.parse(readFileSync(file, 'utf8')));
  const whole = (atoms: string) => (BigInt(atoms) / BigInt(10) ** BigInt(18)).toLocaleString('en-US');
  /** Basis points as a percentage, from the string, with no coercion: nothing here loses a digit. */
  const percent = (bps: string | null) => {
    if (bps === null) return 'n/a';
    const value = BigInt(bps);
    return `${(value / BigInt(100)).toString()}.${(value % BigInt(100)).toString().padStart(2, '0')}%`;
  };
  const pad = (s: string, n: number) => s.padEnd(n);
  const rpad = (s: string, n: number) => s.padStart(n);

  const lines: string[] = [
    `economic simulation ${report.version}`,
    `frame: ${report.frame}`,
    '',
    `${pad('scenario', 24)} ${rpad('cover', 14)} ${rpad('obligation', 14)} ${rpad('coverage', 9)} ${rpad('shortfall', 14)} ${rpad('distribution', 13)} ${rpad('deficit', 12)}`,
    '-'.repeat(106),
  ];
  for (const row of report.scenarios) {
    lines.push([
      pad(row.scenario, 24),
      rpad(whole(row.coverAtoms), 14),
      rpad(whole(row.obligationAtoms), 14),
      rpad(percent(row.coverageBps), 9),
      rpad(row.shortfallAtoms === '0' ? '-' : whole(row.shortfallAtoms), 14),
      rpad(whole(row.operatingDistributionAtoms), 13),
      rpad(row.operatingDeficitAtoms === '0' ? '-' : whole(row.operatingDeficitAtoms), 12),
    ].join(' '));
  }
  lines.push('');
  for (const row of report.scenarios) lines.push(`  ${pad(row.scenario, 24)} ${row.what}`);
  lines.push('');
  const b = report.budget;
  lines.push(`budget: ${whole(b.requestedAtoms)} requested against ${whole(b.availableAtoms)} available`);
  lines.push(`  partner ${whole(b.partnerAtoms)} / buyback ${whole(b.buybackAtoms)} / retention ${whole(b.retentionAtoms)}`);
  lines.push(b.fits ? '  all three fit' : `  does not fit: ${b.doesNotFit.join(', ')} (over by ${whole(b.overByAtoms)})`);
  lines.push('');
  lines.push('A shortfall is a figure, not a verdict: whether one is tolerable, and which lever to move, is a');
  lines.push('business decision (D-K4, D-K6) and not an arithmetic one.');
  process.stdout.write(`${lines.join('\n')}\n`);
}
