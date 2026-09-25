import { operatorChain, type OperatorConfig } from '../src/adapters/dailypot-operator/chain';
import { runOperatorStep } from '../src/adapters/dailypot-operator/runner';

// One step of the round operator: read, decide, do at most one thing. Point a timer at this.
// Usage: run-operator-step.ts   (everything comes from the environment; no key is written here)
//   OPERATOR_RPC_URL, OPERATOR_CHAIN_ID, OPERATOR_KEY,
//   OPERATOR_ROUNDS, OPERATOR_RANDOMNESS, OPERATOR_COLLECTOR, OPERATOR_RECEIVER, OPERATOR_ASSET,
//   OPERATOR_PROTOCOL_ID, OPERATOR_LOOK_BACK (optional, default 7)
function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set. The operator refuses to guess a deployment.`);
  return value;
}

const config: OperatorConfig = {
  chainId: Number(required('OPERATOR_CHAIN_ID')),
  rpcUrl: required('OPERATOR_RPC_URL'),
  rounds: required('OPERATOR_ROUNDS') as `0x${string}`,
  randomness: required('OPERATOR_RANDOMNESS') as `0x${string}`,
  collector: required('OPERATOR_COLLECTOR') as `0x${string}`,
  receiver: required('OPERATOR_RECEIVER') as `0x${string}`,
  asset: required('OPERATOR_ASSET') as `0x${string}`,
  protocolId: Number(required('OPERATOR_PROTOCOL_ID')),
  lookBack: Number(process.env.OPERATOR_LOOK_BACK ?? 7),
};

runOperatorStep(operatorChain(config, required('OPERATOR_KEY') as `0x${string}`), line => process.stderr.write(`${line}\n`))
  .then(result => {
    process.stdout.write(`${JSON.stringify({ action: result.action.kind, line: result.line, hash: result.hash ?? null }, null, 2)}\n`);
    process.exitCode = 0;
  })
  .catch(error => {
    // A refusal is information, not a crash: the reason is what a person needs at 3am.
    process.stderr.write(`the operator stopped: ${error instanceof Error ? error.message : 'unknown error'}\n`);
    process.exitCode = 1;
  });
