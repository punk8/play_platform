/**
 * Stage-2 rehearsal: the founding sale from frozen terms to a withdrawn seat, on a local chain.
 *
 * It exists so the sale and House pages can be checked against every state they claim to handle — not open,
 * open, settled, claimed, locked, exiting, withdrawn — without waiting the 180 days the real lock takes. The
 * eligibility list comes from the real service, so the proofs the pages serve are the ones the contract accepts.
 *
 * Local only: the runner refuses any RPC that is not on the loopback interface, and uses the public test
 * mnemonic. Nothing here is a decision; the seat, price and lock figures are the D-K4 / D-K5 drafts.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  createPublicClient, createTestClient, createWalletClient, http, keccak256, stringToHex,
  type Abi, type Address, type Hex,
} from 'viem';
import { mnemonicToAccount } from 'viem/accounts';
import { foundry } from 'viem/chains';
import { buildAttestationSet } from '../../src/adapters/eligibility-service/index';

const MNEMONIC = 'test test test test test test test test test test test junk';
const DAY = 86400;
const POT = BigInt('1000000000000000000');

export const STAGE2_PARAMETERS = Object.freeze({
  potPerSeat: BigInt(1_000) * POT,
  seatCap: 5_000,
  seatsForSale: 1_500,
  softCapSeats: 450,
  priceWei: BigInt('100000000000000000'),
  minLock: 180 * DAY,
  exitCooldown: 30 * DAY,
  epochLength: 30 * DAY,
  saleOpensIn: 1 * DAY,
  saleLasts: 14 * DAY,
  buyers: [
    { index: 4, seats: 400, maxSeats: 400 },
    { index: 5, seats: 60, maxSeats: 200 },
  ],
});

type Artifact = Readonly<{ abi: Abi; bytecode: Hex }>;

function loadArtifact(dir: string, name: string): Artifact {
  const json = JSON.parse(readFileSync(`${dir}/${name}.sol/${name}.json`, 'utf8')) as { abi: Abi; bytecode: { object: Hex } };
  return { abi: json.abi, bytecode: json.bytecode.object };
}

function localOnly(rpcUrl: string): void {
  const url = new URL(rpcUrl);
  if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) throw new Error('The stage-2 rehearsal only runs against a loopback RPC.');
}

export type Stage2Summary = Readonly<{
  mode: 'local-anvil';
  executionKind: 'no-funds-rehearsal';
  chainId: number;
  addresses: Readonly<Record<string, string>>;
  eligibility: Readonly<{ root: string; rulesHash: string; size: number }>;
  steps: readonly Readonly<{ step: string; detail: string }>[];
  checks: readonly Readonly<{ check: string; ok: boolean; detail: string }>[];
  status: 'passed' | 'failed';
}>;

/** Deploys the stage-2 stack, drives it through every state and checks the chain's answer at each one. */
export async function runStage2Rehearsal(options: Readonly<{ rpcUrl: string; outDir: string; eligibilityFile?: string; log?: (line: string) => void }>): Promise<Stage2Summary> {
  localOnly(options.rpcUrl);
  const say = options.log ?? (() => undefined);
  const artifactsDir = fileURLToPath(new URL('../../../x402/out', import.meta.url));
  const transport = http(options.rpcUrl);
  const pub = createPublicClient({ chain: foundry, transport });
  const testClient = createTestClient({ mode: 'anvil', chain: foundry, transport });
  const acc = (index: number) => mnemonicToAccount(MNEMONIC, { addressIndex: index });
  const deployer = acc(0);
  const wallet = (account: ReturnType<typeof acc>) => createWalletClient({ account, chain: foundry, transport });
  const steps: { step: string; detail: string }[] = [];
  const checks: { check: string; ok: boolean; detail: string }[] = [];
  const check = (name: string, ok: boolean, detail: string) => {
    checks.push({ check: name, ok, detail });
    say(`${ok ? 'ok  ' : 'FAIL'} ${name}: ${detail}`);
  };
  const P = STAGE2_PARAMETERS;

  async function deploy(name: string, args: readonly unknown[]): Promise<Address> {
    const artifact = loadArtifact(artifactsDir, name);
    const hash = await wallet(deployer).deployContract({ abi: artifact.abi, bytecode: artifact.bytecode, args: args as unknown[], account: deployer, chain: foundry });
    const receipt = await pub.waitForTransactionReceipt({ hash });
    if (!receipt.contractAddress || receipt.status !== 'success') throw new Error(`${name} did not deploy`);
    say(`deployed ${name} at ${receipt.contractAddress}`);
    return receipt.contractAddress;
  }
  const abiOf = (name: string) => loadArtifact(artifactsDir, name).abi;
  async function send(from: ReturnType<typeof acc>, address: Address, name: string, functionName: string, args: readonly unknown[], value?: bigint) {
    const hash = await wallet(from).writeContract({ address, abi: abiOf(name), functionName, args, account: from, chain: foundry, ...(value !== undefined ? { value } : {}) });
    const receipt = await pub.waitForTransactionReceipt({ hash });
    if (receipt.status !== 'success') throw new Error(`${functionName} reverted`);
    return receipt;
  }
  const read = async <T,>(address: Address, name: string, functionName: string, args: readonly unknown[] = []) =>
    (await pub.readContract({ address, abi: abiOf(name), functionName, args })) as T;
  const now = async () => Number((await pub.getBlock()).timestamp);
  const warpTo = async (timestamp: number) => {
    await testClient.setNextBlockTimestamp({ timestamp: BigInt(timestamp) });
    await testClient.mine({ blocks: 1 });
  };

  // ---- the stack ----
  const pot = await deploy('MockERC20', ['Playpot', 'POT', 18]);
  const charter = await deploy('FounderCharter', ['Playpot Founder Charter', 'HOUSE']);
  const registry = await deploy('HouseRegistry', [deployer.address, acc(1).address, charter, keccak256(stringToHex('rights-manifest-v1'))]);
  await send(deployer, charter, 'FounderCharter', 'setRegistry', [registry]);
  const seats = await deploy('SeatController', [deployer.address, acc(1).address, registry, pot, P.potPerSeat, BigInt(P.seatCap), BigInt(P.minLock), BigInt(P.exitCooldown)]);
  const t0 = await now();
  const epochs = await deploy('EpochManager', [BigInt(t0), BigInt(P.epochLength), BigInt(3)]);
  const seatPower = await deploy('SeatPowerController', [deployer.address, seats, epochs]);
  const sale = await deploy('GenesisSale', [deployer.address, registry, seats, epochs]);
  const reserve = await read<Address>(seats, 'SeatController', 'RESERVE');
  await send(deployer, pot, 'MockERC20', 'mint', [reserve, P.potPerSeat * BigInt(P.seatsForSale)]);
  await send(deployer, seats, 'SeatController', 'grantRole', [keccak256(stringToHex('SALE_ROLE')), sale]);
  await send(deployer, registry, 'HouseRegistry', 'grantRole', [keccak256(stringToHex('REGISTRAR_ROLE')), sale]);
  await send(deployer, seats, 'SeatController', 'setSeatPowerHook', [seatPower]);
  steps.push({ step: 'deploy', detail: 'the stage-2 stack, with the sale holding the seat and registrar roles' });

  // ---- the eligibility list, from the real service ----
  const set = buildAttestationSet(
    { rulesVersion: 'founding-sale-rehearsal-v1', kycRequired: false, purpose: 'sale' },
    P.buyers.map(buyer => ({ subjectId: acc(buyer.index).address.toLowerCase(), region: 'allow', kyc: 'not-required', maxSeats: buyer.maxSeats, assets: [] })),
  );
  writeFileSync(options.eligibilityFile ?? `${options.outDir}/eligibility.json`, `${JSON.stringify(set, null, 2)}\n`);
  check('the eligibility list has a root', set.root !== `0x${'00'.repeat(32)}`, `${set.size} subjects, root ${set.root.slice(0, 10)}…`);

  // ---- frozen terms ----
  const saleStart = (await now()) + P.saleOpensIn;
  const saleEnd = saleStart + P.saleLasts;
  const activationTime = saleEnd + DAY;
  const settleBy = saleEnd + DAY;
  await send(deployer, sale, 'GenesisSale', 'freezeTerms', [{
    priceWeiPerSeat: P.priceWei, seatsForSale: BigInt(P.seatsForSale), softCapSeats: BigInt(P.softCapSeats),
    saleStart: BigInt(saleStart), saleEnd: BigInt(saleEnd), settleBy: BigInt(settleBy), activationTime: BigInt(activationTime),
    eligibilityRoot: set.root as Hex, termsHash: keccak256(stringToHex('founding-sale-terms-rehearsal-v1')),
    uses: [
      { to: acc(6).address, bps: 4_000 }, { to: acc(7).address, bps: 3_000 },
      { to: acc(8).address, bps: 2_000 }, { to: acc(9).address, bps: 1_000 },
    ],
  }]);
  check('the sale is frozen and not yet open', (await read<number>(sale, 'GenesisSale', 'state')) === 1, 'state 1 (frozen)');
  check('the seats are set aside the moment the terms are frozen', Number(await read<bigint>(seats, 'SeatController', 'reservedOpen')) === P.seatsForSale, `${P.seatsForSale} reserved`);
  steps.push({ step: 'freeze', detail: `terms frozen; the window opens at ${saleStart}` });

  // ---- subscriptions ----
  await warpTo(saleStart);
  for (const buyer of P.buyers) {
    const account = acc(buyer.index);
    const attestation = set.attestations.find(item => item.subjectId.toLowerCase() === account.address.toLowerCase());
    if (!attestation) throw new Error('the service left a buyer out of its own list');
    await send(account, sale, 'GenesisSale', 'subscribe', [BigInt(buyer.seats), BigInt(buyer.maxSeats), attestation.proof as Hex[]], P.priceWei * BigInt(buyer.seats));
  }
  const sold = Number(await read<bigint>(sale, 'GenesisSale', 'seatsSold'));
  check('the service\'s proofs are accepted by the sale', sold === P.buyers.reduce((sum, buyer) => sum + buyer.seats, 0), `${sold} seats sold`);
  check('the soft floor is reached', sold >= P.softCapSeats, `${sold} of ${P.softCapSeats}`);
  steps.push({ step: 'subscribe', detail: `${sold} seats across ${P.buyers.length} wallets, with proofs from the eligibility service` });

  // ---- settlement ----
  await warpTo(saleEnd);
  await send(deployer, sale, 'GenesisSale', 'settle', []);
  check('the sale settled', (await read<number>(sale, 'GenesisSale', 'state')) === 3, 'state 3 (settled)');
  const escrow = await read<Address>(sale, 'GenesisSale', 'ESCROW');
  const accepted = P.priceWei * BigInt(sold);
  // The settlement assigns; it does not send. A use that cannot receive ETH must never be able to block it.
  check('the settlement assigned every accepted wei to a use', (await Promise.all([0, 1, 2, 3].map(index =>
    read<bigint>(sale, 'GenesisSale', 'useOwedOf', [BigInt(index)])))).reduce((sum, owed) => sum + owed, BigInt(0)) === accepted,
    `${accepted} wei across four uses`);
  check('and the escrow still holds all of it', (await pub.getBalance({ address: escrow })) === accepted, 'nothing moved in the settlement');
  for (const index of [0, 1, 2, 3]) {
    if ((await read<bigint>(sale, 'GenesisSale', 'useOwedOf', [BigInt(index)])) > BigInt(0)) {
      await send(deployer, sale, 'GenesisSale', 'withdrawUse', [BigInt(index)]);
    }
  }
  check('each use took its own share', (await pub.getBalance({ address: escrow })) === BigInt(0), 'the escrow is empty to the wei');
  steps.push({ step: 'settle', detail: 'the seats committed and the ETH assigned to its four uses; each use then took its own share' });

  // ---- claims, activation, exit, withdrawal ----
  const first = acc(P.buyers[0].index);
  await send(first, sale, 'GenesisSale', 'claim', [BigInt(1)]);
  const houseId = Number(await read<bigint>(registry, 'HouseRegistry', 'houseIdOf', [first.address]));
  check('a claim registered a founding House', houseId === 1, `house ${houseId}`);
  const position = await read<{ state: number; seats: bigint }>(seats, 'SeatController', 'positionOf', [BigInt(1)]);
  check('the claim opened a pending batch of the right size', position.state === 0 && Number(position.seats) === P.buyers[0].seats, `${position.seats} seats, pending`);
  steps.push({ step: 'claim', detail: `allocation 1 became house ${houseId} and a batch of ${position.seats} seats` });

  await warpTo(activationTime + 1);
  await send(first, seats, 'SeatController', 'activate', [BigInt(1)]);
  check('the batch is active and earning', (await read<bigint>(seats, 'SeatController', 'eligibleSeats', [BigInt(1)])) === BigInt(P.buyers[0].seats), 'every seat earns');
  steps.push({ step: 'open seats', detail: 'the batch is active; seat power starts from this block' });

  const minLockEnd = Number((await read<{ minLockEnd: bigint }>(seats, 'SeatController', 'positionOf', [BigInt(1)])).minLockEnd);
  await warpTo(minLockEnd + 1);
  const leaving = 100;
  await send(first, seats, 'SeatController', 'requestExit', [BigInt(1), BigInt(leaving)]);
  const earningAfter = Number(await read<bigint>(seats, 'SeatController', 'eligibleSeats', [BigInt(1)]));
  check('the seats leaving stop earning at once', earningAfter === P.buyers[0].seats - leaving, `${earningAfter} still earning`);
  const powerAfterRequest = await read<bigint>(seatPower, 'SeatPowerController', 'housePower', [BigInt(houseId)]);
  check('seat power was checkpointed before the rate changed', powerAfterRequest > BigInt(0), `${powerAfterRequest} seat-seconds`);
  steps.push({ step: 'request exit', detail: `${leaving} seats leaving; the rest keeps earning` });

  const exitReadyAt = Number((await read<{ exitReadyAt: bigint }>(seats, 'SeatController', 'positionOf', [BigInt(1)])).exitReadyAt);
  await warpTo(exitReadyAt + 1);
  const before = await read<bigint>(pot, 'MockERC20', 'balanceOf', [first.address]);
  await send(first, seats, 'SeatController', 'withdraw', [BigInt(1)]);
  const after = await read<bigint>(pot, 'MockERC20', 'balanceOf', [first.address]);
  check('the principal came back as the same number of POT', after - before === P.potPerSeat * BigInt(leaving), `${(after - before) / POT} POT`);
  steps.push({ step: 'withdraw principal', detail: `${leaving} seats' principal returned to the House` });

  const addresses = { pot, charter, registry, seats, epochs, seatPower, sale, reserve, escrow };
  return Object.freeze({
    mode: 'local-anvil', executionKind: 'no-funds-rehearsal', chainId: await pub.getChainId(),
    addresses, eligibility: { root: set.root, rulesHash: set.rulesHash, size: set.size },
    steps: Object.freeze(steps), checks: Object.freeze(checks),
    status: checks.every(item => item.ok) ? 'passed' : 'failed',
  });
}
