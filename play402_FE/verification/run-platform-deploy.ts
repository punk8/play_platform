import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { mnemonicToAccount, privateKeyToAccount } from 'viem/accounts';
import type { Account, Address, Hex } from 'viem';
import { checkParams, type PlatformParams } from '../tests/platform-rehearsal/deploy/params';
import { buildPlan, serializePlan, type Plan } from '../tests/platform-rehearsal/deploy/plan';
import { governanceBatch, safeTransactionBuilderFile } from '../tests/platform-rehearsal/deploy/timelock';
import { connect, deployAndWire, executeBatch, loadArtifacts, manifest, preflight, readState, scheduleBatch, verifyDeployment, type Proposer } from '../tests/platform-rehearsal/deploy/chain';

// The whole-system deployment, one command at a time. Keys come from the environment and are never written.
//
//   run-platform-deploy.ts <params.json> <out-dir> check
//   run-platform-deploy.ts <params.json> <out-dir> plan    --deployer 0x… [--nonce N] [--existing manifest.json]
//   run-platform-deploy.ts <params.json> <out-dir> deploy  --rpc URL [--existing manifest.json]         (DEPLOYER_KEY)
//   run-platform-deploy.ts <params.json> <out-dir> propose --rpc URL                                   (writes safe-batch.json)
//        --eoa-proposer-env NAME                            the proposer is a plain key (local chains only)
//        --safe-owners-mnemonic-env NAME --owners 1,2,3 --relayer-key-env NAME   sign with test owners (test networks only)
//   run-platform-deploy.ts <params.json> <out-dir> execute --rpc URL                                   (EXECUTOR_KEY)
//   run-platform-deploy.ts <params.json> <out-dir> verify  --rpc URL
//
// Chain 4663 (Robinhood Chain mainnet) additionally needs --mainnet on every command that sends a transaction, and
// the test-signing modes of `propose` refuse it outright: on a main network the Safe's owners sign in their wallets.
const MAINNET = 4663;
const OUT = fileURLToPath(new URL('../../x402/out', import.meta.url));

function flag(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  return index > 0 ? process.argv[index + 1] : undefined;
}

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set. Keys come from the environment, never from a file or a flag.`);
  return value;
}

function keyAccount(envName: string): Account {
  return privateKeyToAccount(required(envName) as Hex);
}

const [paramsFile, outDir, command] = process.argv.slice(2);
if (!paramsFile || !outDir || !command) {
  process.stderr.write('Usage: run-platform-deploy.ts <params.json> <out-dir> <check|plan|deploy|propose|execute|verify> [options]\n');
  process.exit(2);
}
mkdirSync(outDir, { recursive: true });
const params = JSON.parse(readFileSync(paramsFile, 'utf8')) as unknown;
const say = (line: string) => process.stderr.write(`${line}\n`);
const write = (name: string, value: unknown) => writeFileSync(path.join(outDir, name), `${JSON.stringify(value, (_k, v) => (typeof v === 'bigint' ? v.toString() : v), 2)}\n`);

function existing(): Record<string, string> | undefined {
  const file = flag('existing');
  if (!file) return undefined;
  const earlier = JSON.parse(readFileSync(file, 'utf8')) as { addresses: Record<string, string> };
  return Object.fromEntries(Object.entries(earlier.addresses).filter(([key]) => !['guardian', 'safe', 'timelock'].includes(key)));
}

/** The plan is fixed by the first `plan`/`deploy`: its deployer and start nonce are kept in plan-inputs.json. */
async function thePlan(rpc?: string): Promise<Plan> {
  const inputsFile = path.join(outDir, 'plan-inputs.json');
  if (existsSync(inputsFile)) {
    const saved = JSON.parse(readFileSync(inputsFile, 'utf8')) as { deployer: string; startNonce: number; existing?: Record<string, string> };
    return buildPlan({ params, deployer: saved.deployer, startNonce: saved.startNonce, existing: saved.existing });
  }
  let deployer = flag('deployer');
  let startNonce = flag('nonce') === undefined ? undefined : Number(flag('nonce'));
  if (!deployer && process.env.DEPLOYER_KEY) deployer = keyAccount('DEPLOYER_KEY').address;
  if (!deployer) throw new Error('The first plan needs --deployer or DEPLOYER_KEY.');
  if (startNonce === undefined) {
    if (!rpc) throw new Error('The first plan needs --nonce, or --rpc to read the deployer’s nonce.');
    const connection = connect(rpc, (params as PlatformParams).network.chainId);
    startNonce = await connection.pub.getTransactionCount({ address: deployer as Address, blockTag: 'pending' });
  }
  const plan = buildPlan({ params, deployer, startNonce, existing: existing() });
  writeFileSync(inputsFile, `${JSON.stringify({ deployer: plan.deployer, startNonce: plan.startNonce, existing: existing() ?? null }, null, 2)}\n`);
  return plan;
}

function guardMainnet(chainId: number): void {
  if (chainId === MAINNET && !process.argv.includes('--mainnet')) {
    throw new Error('This is Robinhood Chain mainnet. Repeat the command with --mainnet once the parameter file has been reviewed and signed off.');
  }
}

async function main(): Promise<void> {
  if (command === 'check') {
    const checked = checkParams(params);
    write('check.json', checked.ok ? { ok: true, missing: checked.missing } : { ok: false, errors: checked.errors, missing: checked.missing });
    for (const error of checked.errors) say(`  - ${error}`);
    say(checked.ok ? `ok: every input the stages need is present (${checked.missing.length} other inputs still pending)` : `${checked.errors.length} problems`);
    process.exitCode = checked.ok ? 0 : 1;
    return;
  }
  const rpc = flag('rpc');
  const plan = await thePlan(rpc);
  write('plan.json', serializePlan(plan));
  if (command === 'plan') {
    say(`plan for chain ${plan.chainId}: ${plan.deployments.length} deployments from ${plan.deployer} at nonce ${plan.startNonce}, ${plan.deployerCalls.length} deployer calls, ${plan.governanceCalls.length} governance calls`);
    return;
  }
  if (!rpc) throw new Error('This command needs --rpc.');
  const connection = connect(rpc, plan.chainId);
  const artifacts = loadArtifacts(OUT);
  const stateFile = path.join(outDir, 'state.json');
  const p = params as PlatformParams;

  if (command === 'deploy') {
    guardMainnet(plan.chainId);
    const unitNeeded = plan.stages.some(stage => ['dailypot', 'k1', 'k3', 'k4'].includes(stage));
    const venueNeeded = plan.stages.some(stage => ['k2', 'k3'].includes(stage));
    const problems = await preflight(plan, connection, {
      allowEoaSafe: plan.chainId === 31337,
      unit: unitNeeded ? { address: p.assets.unit.address, decimals: p.assets.unit.decimals } : null,
      outside: venueNeeded ? [{ name: 'WETH', address: p.assets.weth }, { name: 'the position manager', address: p.assets.positionManager }] : [],
    });
    if (problems.length > 0) throw new Error(`preflight refused:\n- ${problems.join('\n- ')}`);
    const state = await deployAndWire(plan, { connection, account: keyAccount('DEPLOYER_KEY'), artifacts, stateFile, log: say });
    say(`deployed ${Object.keys(state.deployments).length} contracts; the deployer made ${Object.keys(state.deployerCalls).length} calls and holds nothing`);
    return;
  }
  if (command === 'propose') {
    const batch = governanceBatch(plan, artifacts.abi);
    const delay = BigInt(p.governance.timelock.minDelaySeconds);
    write('safe-batch.json', safeTransactionBuilderFile(plan, batch, plan.addresses.timelock, plan.addresses.safe, delay, Math.floor(Date.now() / 1000)));
    say(`wrote safe-batch.json: ${batch.calls.length} calls, operation ${batch.operationId}`);
    let proposer: Proposer | null = null;
    const eoa = flag('eoa-proposer-env');
    const mnemonic = flag('safe-owners-mnemonic-env');
    if (eoa) {
      if (plan.chainId !== 31337) throw new Error('A plain-key proposer is for local chains only.');
      proposer = { kind: 'eoa', account: keyAccount(eoa) };
    } else if (mnemonic) {
      if (plan.chainId === MAINNET) throw new Error('On mainnet the Safe owners sign in their own wallets: import safe-batch.json into the Transaction Builder.');
      const owners = (flag('owners') ?? '').split(',').filter(Boolean).map(Number).map(index => mnemonicToAccount(required(mnemonic), { addressIndex: index }));
      proposer = { kind: 'safe-owners', owners, relayer: keyAccount(flag('relayer-key-env') ?? 'DEPLOYER_KEY') };
    }
    if (!proposer) {
      say('No signer given: import safe-batch.json into the Safe Transaction Builder, sign and execute it, then run `execute` after the delay.');
      return;
    }
    const { readyAt } = await scheduleBatch(plan, { connection, artifacts, proposer, stateFile, log: say });
    say(`scheduled; executable from ${new Date(readyAt * 1000).toISOString()}`);
    return;
  }
  if (command === 'execute') {
    guardMainnet(plan.chainId);
    const hash = await executeBatch(plan, { connection, artifacts, executor: keyAccount(process.env.EXECUTOR_KEY ? 'EXECUTOR_KEY' : 'DEPLOYER_KEY'), stateFile, log: say });
    say(hash ? `executed: ${hash}` : 'already executed');
    return;
  }
  if (command === 'verify') {
    const state = readState(stateFile, plan);
    if (state.firstBlock === null) throw new Error('Nothing has been deployed from this directory yet.');
    const checks = await verifyDeployment(plan, { connection, artifacts, fromBlock: state.firstBlock, batchDone: !process.argv.includes('--before-batch') });
    write('verification.json', checks);
    write('manifest.json', manifest(plan, state, checks));
    for (const check of checks.filter(c => !c.ok)) say(`FAIL ${check.check}: ${check.detail}`);
    say(`${checks.filter(c => c.ok).length} of ${checks.length} checks passed`);
    process.exitCode = checks.every(c => c.ok) ? 0 : 1;
    return;
  }
  throw new Error(`Unknown command "${command}".`);
}

main().catch(error => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
