import { readFileSync } from 'node:fs';
import { renderMarkdown, runSimulation } from '../tests/platform-sim/report';

// Explicit local CLI only: reads one parameter file, writes the report to stdout. No network, no persistence,
// no environment setup. Usage: run-platform-simulator.ts <parameters.json> [--json]
const [file, mode] = process.argv.slice(2);
if (file === undefined || (mode !== undefined && mode !== '--json')) {
  process.stderr.write('Usage: run-platform-simulator.ts <parameters.json> [--json]\n');
  process.exitCode = 2;
} else {
  try {
    const report = runSimulation(JSON.parse(readFileSync(file, 'utf8')));
    process.stdout.write(mode === '--json' ? `${JSON.stringify(report, null, 2)}\n` : renderMarkdown(report));
  } catch {
    // Never echo the parameter file, the thrown value or a stack.
    process.stderr.write('The simulation could not be run from this parameter file.\n');
    process.exitCode = 1;
  }
}
