import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { privateKeyToAccount } from 'viem/accounts';
import type { Hex } from 'viem';
import { buildInstrumentPlan, checkInstrument, type InstrumentPlan } from '../tests/platform-rehearsal/deploy/instrument';
import { deployInstrument, verifyInstrument } from '../tests/platform-rehearsal/deploy/instrument-chain';
import { connect, loadArtifacts } from '../tests/platform-rehearsal/deploy/chain';

// One Stock Token instrument for the strategy manager: oracle, venue and adapter, in three consecutive nonces.
//
//   run-platform-instrument.ts <instrument.json> <platform-manifest.json> <out-dir> check
//   run-platform-instrument.ts <instrument.json> <platform-manifest.json> <out-dir> plan    --deployer 0x… --nonce N
//   run-platform-instrument.ts <instrument.json> <platform-manifest.json> <out-dir> deploy  --rpc URL   (DEPLOYER_KEY)
//   run-platform-instrument.ts <instrument.json> <platform-manifest.json> <out-dir> verify  --rpc URL
//
// `plan` also writes the input of the Timelock proposal that approves the adapter, for run-platform-proposal.ts
// (action approve-strategy-adapter). Nothing is enabled by deploying: the approval is a decision, made after the
// token, its feed and its pool were verified item by item (V0.4 page 23). Chain 4663 needs --mainnet on `deploy`.
const MAINNET = 4663;
const OUT = fileURLToPath(new URL('../../x402/out', import.meta.url));

function flag(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  return index > 0 ? process.argv[index + 1] : undefined;
}

async function main(): Promise<void> {
  const [instrumentFile, manifestFile, outDir, command] = process.argv.slice(2);
  if (!instrumentFile || !manifestFile || !outDir || !command) {
    process.stderr.write('Usage: run-platform-instrument.ts <instrument.json> <platform-manifest.json> <out-dir> <check|plan|deploy|verify> [options]\n');
    process.exitCode = 2;
    return;
  }
  mkdirSync(outDir, { recursive: true });
  const params = JSON.parse(readFileSync(instrumentFile, 'utf8')) as unknown;
  const platform = (JSON.parse(readFileSync(manifestFile, 'utf8')) as { addresses: Record<string, string> }).addresses;
  const planFile = path.join(outDir, 'instrument-plan.json');
  const write = (name: string, value: unknown) => writeFileSync(path.join(outDir, name), `${JSON.stringify(value, (_k, v) => (typeof v === 'bigint' ? v.toString() : v), 2)}\n`);
  const say = (line: string) => process.stderr.write(`${line}\n`);

  if (command === 'check') {
    const checked = checkInstrument(params);
    say(`ok: ${checked.underlying} on the ${checked.fee} tier, feed ${checked.feed}`);
    return;
  }
  if (command === 'plan') {
    const deployer = flag('deployer');
    const nonce = Number(flag('nonce'));
    if (!deployer || !Number.isSafeInteger(nonce)) throw new Error('plan needs --deployer 0x… and --nonce N');
    const plan = buildInstrumentPlan({ params, platform, deployer, startNonce: nonce });
    write('instrument-plan.json', plan);
    const adapter = plan.deployments.find(d => d.key === 'stockAdapter')!.address;
    write('approve-strategy-adapter.input.json', { adapter, underlying: plan.underlyingId });
    for (const d of plan.deployments) say(`${d.key.padEnd(12)} nonce ${d.nonce}  ${d.address}  (${d.artifact})`);
    say(`underlying id ${plan.underlyingId}`);
    say(`after verifying: run-platform-proposal.ts <manifest> approve-strategy-adapter ${path.join(outDir, 'approve-strategy-adapter.input.json')} <out-dir>`);
    return;
  }
  const plan = JSON.parse(readFileSync(planFile, 'utf8')) as InstrumentPlan;
  const rpc = flag('rpc');
  if (!rpc) throw new Error(`${command} needs --rpc URL`);
  const connection = connect(rpc, plan.chainId);
  if (command === 'deploy') {
    if (plan.chainId === MAINNET && !process.argv.includes('--mainnet')) throw new Error('chain 4663 is Robinhood Chain mainnet: pass --mainnet to deploy there');
    const key = process.env.DEPLOYER_KEY;
    if (!key) throw new Error('DEPLOYER_KEY is not set. Keys come from the environment, never from a file or a flag.');
    const sent = await deployInstrument(plan, { connection, account: privateKeyToAccount(key as Hex), artifacts: loadArtifacts(OUT), log: say });
    write('instrument-state.json', { deployed: sent });
    return;
  }
  if (command === 'verify') {
    const checks = await verifyInstrument(plan, checkInstrument(params), platform, connection);
    write('instrument-verify.json', checks);
    for (const c of checks) say(`${c.ok ? 'ok  ' : 'FAIL'} ${c.check}: ${c.detail}`);
    if (checks.some(c => !c.ok)) process.exitCode = 1;
    return;
  }
  throw new Error(`unknown command ${command}`);
}

main().catch(error => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
