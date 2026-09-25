import { readFileSync, writeFileSync } from 'node:fs';
import { checkGenesisTable, renderGenesisCheck, simulatorParameters } from '../tests/platform-sim/genesis-table';

// K0-2 checker CLI: validates a genesis allocation draft, prints the Markdown check and, when asked, writes the
// K0-3 simulator parameters derived from it. Usage: check-genesis-table.ts <draft.json> [<base-parameters.json> <simulator-out.json>]
const [draftFile, baseFile, outFile] = process.argv.slice(2);
if (!draftFile || (baseFile !== undefined && outFile === undefined)) {
  process.stderr.write('Usage: check-genesis-table.ts <draft.json> [<base-parameters.json> <simulator-out.json>]\n');
  process.exitCode = 2;
} else {
  try {
    const check = checkGenesisTable(JSON.parse(readFileSync(draftFile, 'utf8')));
    process.stdout.write(renderGenesisCheck(check));
    if (baseFile && outFile) {
      const parameters = simulatorParameters(check, JSON.parse(readFileSync(baseFile, 'utf8')));
      writeFileSync(outFile, `${JSON.stringify(parameters, null, 2)}\n`);
    }
    process.exitCode = check.ok ? 0 : 1;
  } catch {
    // Never echo the draft, the thrown value or a stack.
    process.stderr.write('The draft could not be checked.\n');
    process.exitCode = 1;
  }
}
