import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { encodeFunctionData, parseAbi, type Address, type Hex } from 'viem';
import { rehearseTimelockOperation } from '../tests/platform-rehearsal/governance';

// The first governance operation on a test network: the Safe signs, the Timelock schedules, and after the delay
// anyone executes. The default operation lowers the Timelock's own delay, which only the Timelock may do — so it
// can only happen through the Safe and the delay, which is exactly what is being rehearsed.
// Usage: run-timelock-operation.ts <env-file> <governance-dir> [newDelaySeconds] [--execute]
const [envFile, dir, delayArg, ...flags] = process.argv.slice(2);
if (!envFile || !dir) {
  process.stderr.write('Usage: run-timelock-operation.ts <env-file> <governance-dir> [newDelaySeconds] [--execute]\n');
  process.exitCode = 2;
} else {
  const governance = JSON.parse(readFileSync(join(dir, 'governance.json'), 'utf8')) as { safe: Address; timelock: Address };
  const newDelay = BigInt(delayArg && /^\d+$/.test(delayArg) ? delayArg : '1800');
  const data = encodeFunctionData({ abi: parseAbi(['function updateDelay(uint256 newDelay)']), functionName: 'updateDelay', args: [newDelay] });
  const salt = `0x${'00'.repeat(24)}${newDelay.toString(16).padStart(16, '0')}` as Hex;
  rehearseTimelockOperation({
    envFile, safe: governance.safe, timelock: governance.timelock, target: governance.timelock, data, salt,
    execute: flags.includes('--execute'), log: line => process.stderr.write(`${line}\n`),
  }).then(result => {
    // The execution is a second run: it must not erase what the first one recorded, such as the schedule's hash.
    const file = join(dir, 'timelock-operation.json');
    let earlier: Record<string, unknown> = {};
    try { earlier = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>; } catch { earlier = {}; }
    const known = Object.fromEntries(Object.entries(result).filter(([, value]) => value !== null));
    writeFileSync(file, `${JSON.stringify({ ...earlier, newDelay: newDelay.toString(), ...known }, null, 2)}\n`);
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  }).catch(error => {
    process.stderr.write(`The operation stopped: ${error instanceof Error ? error.message : 'unknown error'}\n`);
    process.exitCode = 1;
  });
}
