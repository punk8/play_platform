import { readFileSync } from 'node:fs';
import { computeEpochRewards } from '../src/adapters/pol-reward-engine/index';
import { renderEpochMarkdown } from '../src/adapters/pol-reward-engine/report';

// Replay CLI: one canonical epoch snapshot in, the same roots out for anyone who runs it. No network, no
// persistence, no environment. Usage: run-pol-engine.ts <snapshot.json> [--json]
const [file, mode] = process.argv.slice(2);
if (file === undefined || (mode !== undefined && mode !== '--json')) {
  process.stderr.write('Usage: run-pol-engine.ts <snapshot.json> [--json]\n');
  process.exitCode = 2;
} else {
  try {
    const result = computeEpochRewards(JSON.parse(readFileSync(file, 'utf8')));
    process.stdout.write(mode === '--json' ? `${JSON.stringify(result, null, 2)}\n` : renderEpochMarkdown(result));
  } catch {
    // Never echo the snapshot, the thrown value or a stack.
    process.stderr.write('The epoch could not be computed from this snapshot file.\n');
    process.exitCode = 1;
  }
}
