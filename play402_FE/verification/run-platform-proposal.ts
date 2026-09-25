import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Address, Hex } from 'viem';
import { mnemonicToAccount, privateKeyToAccount } from 'viem/accounts';
import { buildProposal, deploymentFacts, PROPOSAL_ACTIONS } from '../tests/platform-rehearsal/deploy/proposals';
import { callsBatch, safeFile, scheduleCalldata, timelockAbi } from '../tests/platform-rehearsal/deploy/timelock';
import { connect, executeOperation, loadArtifacts, safeCall, scheduleOperation } from '../tests/platform-rehearsal/deploy/chain';

// A governance proposal for a decision made after deployment, as the file the Safe signers import.
//
//   run-platform-proposal.ts <manifest.json> <action> <input.json> <out-dir> [--rpc URL] [--delay SECONDS]
//        --simulate                      check every call against the chain as its sender before anyone signs
//        --safe-owners-mnemonic-env NAME --owners 1,2,3 --relayer-key-env NAME   sign with test owners (test networks only)
//        --execute                       execute the scheduled batch once ready (EXECUTOR_KEY or DEPLOYER_KEY)
//
// Actions: see PROPOSAL_ACTIONS in tests/platform-rehearsal/deploy/proposals.ts.
const MAINNET = 4663;
const OUT = fileURLToPath(new URL('../../x402/out', import.meta.url));

function flag(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  return index > 0 ? process.argv[index + 1] : undefined;
}

function env(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set.`);
  return value;
}

async function main(): Promise<void> {
  const [manifestFile, action, inputFile, outDir] = process.argv.slice(2);
  if (!manifestFile || !action || !inputFile || !outDir) {
    process.stderr.write(`Usage: run-platform-proposal.ts <manifest.json> <action> <input.json> <out-dir> [options]\nActions: ${PROPOSAL_ACTIONS.join(', ')}\n`);
    process.exitCode = 2;
    return;
  }
  mkdirSync(outDir, { recursive: true });
  const say = (line: string) => process.stderr.write(`${line}\n`);
  const manifest = JSON.parse(readFileSync(manifestFile, 'utf8')) as { chainId: number; addresses: Record<string, string>; plan?: Parameters<typeof deploymentFacts>[0] };
  const facts = deploymentFacts(manifest.plan);
  if (action === 'freeze-pool-terms' && facts.potPoolFee === undefined) {
    throw new Error('The manifest does not record the fee tier the oracle reads, so the pool terms cannot be checked against it.');
  }
  const proposal = buildProposal(action, manifest.addresses, JSON.parse(readFileSync(inputFile, 'utf8')), facts);
  const artifacts = loadArtifacts(OUT);
  const timelock = manifest.addresses.timelock as Address;
  const safe = manifest.addresses.safe as Address;
  const rpc = flag('rpc');
  const connection = rpc ? connect(rpc, manifest.chainId) : null;
  const batch = callsBatch(proposal.calls.map(call => ({ ...call, why: proposal.why })), proposal.salt, artifacts.abi);

  let delay: bigint | null = flag('delay') ? BigInt(flag('delay')!) : null;
  if (delay === null && connection && proposal.route === 'timelock') delay = await connection.pub.readContract({ address: timelock, abi: timelockAbi, functionName: 'getMinDelay' });
  if (proposal.route === 'timelock' && delay === null) throw new Error('A Timelock proposal needs --rpc (to read the delay) or --delay.');
  const transactions = proposal.route === 'timelock'
    ? [{ to: timelock, data: scheduleCalldata(batch, delay!) }]
    : batch.calls.map((call, index) => ({ to: call.to, data: batch.payloads[index] }));
  const file = safeFile({
    chainId: manifest.chainId, safe, createdAt: Math.floor(Date.now() / 1000),
    name: `Playpot proposal: ${action}`,
    description: proposal.route === 'timelock'
      ? `Schedules ${batch.calls.length} call(s) on the Timelock as operation ${batch.operationId}: ${proposal.why}. Executable after ${delay!.toString()} seconds.`
      : `The Safe calls directly with its own role: ${proposal.why}.`,
    transactions, review: batch.calls, payloads: batch.payloads,
  });
  writeFileSync(path.join(outDir, `${action}.safe.json`), `${JSON.stringify(file, null, 2)}\n`);
  say(`wrote ${action}.safe.json (${proposal.route}, ${batch.calls.length} call(s), operation ${batch.operationId})`);

  if (!connection) return;
  if (process.argv.includes('--simulate')) {
    // Each call as its real sender. Calls in one batch run in sequence, so a later call that depends on an earlier
    // one can fail here and still succeed in the batch; the output says which.
    const sender = proposal.route === 'timelock' ? timelock : safe;
    for (const [index, call] of batch.calls.entries()) {
      try {
        await connection.pub.call({ account: sender, to: call.to, data: batch.payloads[index] });
        say(`  simulated ${call.target}.${call.functionName} as ${proposal.route}: ok`);
      } catch (error) {
        say(`  simulated ${call.target}.${call.functionName} as ${proposal.route}: REVERTS (${error instanceof Error ? error.message.split('\n')[0] : String(error)})`);
        process.exitCode = 1;
      }
    }
  }
  const mnemonicEnv = flag('safe-owners-mnemonic-env');
  if (mnemonicEnv) {
    if (manifest.chainId === MAINNET) throw new Error('On mainnet the Safe owners sign in their own wallets: import the file into the Transaction Builder.');
    const owners = (flag('owners') ?? '').split(',').filter(Boolean).map(Number).map(index => mnemonicToAccount(env(mnemonicEnv), { addressIndex: index }));
    const relayer = privateKeyToAccount(env(flag('relayer-key-env') ?? 'DEPLOYER_KEY') as Hex);
    if (proposal.route === 'timelock') {
      const { readyAt } = await scheduleOperation(connection, { timelock, safe, batch, proposer: { kind: 'safe-owners', owners, relayer }, log: say });
      say(`scheduled; executable from ${new Date(readyAt * 1000).toISOString()}`);
    } else {
      for (const [index, call] of batch.calls.entries()) say(`${call.target}.${call.functionName}: ${await safeCall(connection, { safe, to: call.to, data: batch.payloads[index], owners, relayer })}`);
    }
  }
  if (process.argv.includes('--execute') && proposal.route === 'timelock') {
    if (manifest.chainId === MAINNET && !process.argv.includes('--mainnet')) throw new Error('Repeat with --mainnet to execute on Robinhood Chain mainnet.');
    const executor = privateKeyToAccount(env(process.env.EXECUTOR_KEY ? 'EXECUTOR_KEY' : 'DEPLOYER_KEY') as Hex);
    const done = await executeOperation(connection, { timelock, batch, executor, log: say });
    say(done ? `executed: ${done.hash}` : 'already executed');
  }
}

main().catch(error => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
