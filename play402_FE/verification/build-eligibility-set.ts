import { readFileSync, writeFileSync } from 'node:fs';
import { buildAttestationSet, type RulesInput, type SubjectInput } from '../src/adapters/eligibility-service/index';

// Builds an attestation set from a decisions file and writes the publishable part plus the proofs.
// The decisions file stays with the operator; only the root and the rules hash go on chain.
// Usage: build-eligibility-set.ts <decisions.json> <out.json>
const [input, output] = process.argv.slice(2);
if (!input || !output) {
  process.stderr.write('Usage: build-eligibility-set.ts <decisions.json> <out.json>\n');
  process.exitCode = 2;
} else {
  try {
    const decisions = JSON.parse(readFileSync(input, 'utf8')) as { rules: RulesInput; subjects: readonly SubjectInput[] };
    const set = buildAttestationSet(decisions.rules, decisions.subjects);
    writeFileSync(output, `${JSON.stringify(set, null, 2)}\n`);
    process.stdout.write(`${JSON.stringify({ root: set.root, rulesHash: set.rulesHash, size: set.size, excluded: set.excluded.length }, null, 2)}\n`);
  } catch {
    // Never echo the decisions file or the thrown value: it carries the inputs that must not travel.
    process.stderr.write('The attestation set could not be built from this decisions file.\n');
    process.exitCode = 1;
  }
}
