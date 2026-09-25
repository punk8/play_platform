/**
 * Reads a deployed stage-2 stack through the very code the `/founding` and `/house` pages use, so an
 * acceptance run can show what a visitor would have seen rather than only what the contracts answer.
 * Read-only: it sends nothing and holds no key.
 * Usage: read-stage2-live.ts <state.json from the K2-8 run> [wallet]
 */
import { readFileSync } from 'node:fs';
import { readHouse, readSale } from '../src/lib/platform/stage2';

const [statePath, wallet] = process.argv.slice(2);
if (!statePath) {
  process.stderr.write('Usage: read-stage2-live.ts <state.json> [wallet]\n');
  process.exit(2);
}
const state = JSON.parse(readFileSync(statePath, 'utf8')) as {
  chainId: number; rpcUrl: string; explorerUrl: string;
  addresses: Record<string, string>; accounts: Record<string, string>;
};
const config = Object.freeze({
  chainId: state.chainId,
  rpcUrl: state.rpcUrl,
  explorerUrl: state.explorerUrl,
  sale: state.addresses.saleA,
  seats: state.addresses.seats,
  houses: state.addresses.registry,
  seatPower: state.addresses.seatPower,
});
const owner = wallet ?? state.accounts.alice;
// Wrapped rather than top-level: this project's script loader emits CommonJS, where a top-level await is an error.
async function main(): Promise<void> {
  const sale = await readSale(config);
  const house = await readHouse(config, owner);
  process.stdout.write(`${JSON.stringify({ sale, house: { ...house, wallet: owner } }, (_key, value) => (typeof value === 'bigint' ? value.toString() : value), 2)}\n`);
}
main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
