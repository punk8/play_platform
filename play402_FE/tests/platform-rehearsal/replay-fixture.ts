/**
 * A local chain that exercises every identifier the replay tool rebuilds: a Seat position that is created,
 * activated, partly exited and withdrawn; a founding-sale allocation that is claimed; an operating distribution
 * with two assets, a remainder and a claim; and a growth round with a vote, an award, a paid milestone and a
 * stopped grant.
 *
 * It exists so K3-6's recovery procedure is demonstrated rather than described. **Loopback only**: it deploys
 * contracts and sends transactions, and refuses any RPC that is not on the local interface.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createPublicClient, createTestClient, createWalletClient, http, keccak256, stringToHex, type Abi, type Address, type Hex } from 'viem';
import { mnemonicToAccount } from 'viem/accounts';
import { foundry } from 'viem/chains';

const MNEMONIC = 'test test test test test test test test test test test junk';
const DAY = 86_400;
const POT = BigInt('1000000000000000000');

export type ReplayFixture = Readonly<{
  chainId: number;
  fromBlock: number;
  withdrawalBlock: number;
  addresses: Readonly<Record<string, Address>>;
}>;

function loadArtifact(dir: string, name: string): Readonly<{ abi: Abi; bytecode: Hex }> {
  const json = JSON.parse(readFileSync(`${dir}/${name}.sol/${name}.json`, 'utf8')) as { abi: Abi; bytecode: { object: Hex } };
  return { abi: json.abi, bytecode: json.bytecode.object };
}

export function abisFor(dir?: string) {
  const at = dir ?? fileURLToPath(new URL('../../../x402/out', import.meta.url));
  return {
    seats: loadArtifact(at, 'SeatController').abi,
    sale: loadArtifact(at, 'GenesisSale').abi,
    distributions: loadArtifact(at, 'PartnerDistributionManager').abi,
    distributor: loadArtifact(at, 'PartnerDistributor').abi,
    growth: loadArtifact(at, 'GrowthBudgetGovernor').abi,
  };
}

export async function buildReplayFixture(options: Readonly<{ rpcUrl: string; log?: (line: string) => void }>): Promise<ReplayFixture> {
  const url = new URL(options.rpcUrl);
  if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) throw new Error('The replay fixture only runs against a loopback RPC.');
  const say = options.log ?? (() => undefined);
  const dir = fileURLToPath(new URL('../../../x402/out', import.meta.url));
  const transport = http(options.rpcUrl);
  const pub = createPublicClient({ chain: foundry, transport });
  const testClient = createTestClient({ mode: 'anvil', chain: foundry, transport });
  const acc = (index: number) => mnemonicToAccount(MNEMONIC, { addressIndex: index });
  const deployer = acc(0);
  const wallet = (account: ReturnType<typeof acc>) => createWalletClient({ account, chain: foundry, transport });

  const deploy = async (name: string, args: readonly unknown[]): Promise<Address> => {
    const artifact = loadArtifact(dir, name);
    const hash = await wallet(deployer).deployContract({ abi: artifact.abi, bytecode: artifact.bytecode, args: args as unknown[], account: deployer, chain: foundry });
    const receipt = await pub.waitForTransactionReceipt({ hash });
    if (!receipt.contractAddress) throw new Error(`${name} did not deploy`);
    return receipt.contractAddress;
  };
  const abiOf = (name: string) => loadArtifact(dir, name).abi;
  const send = async (from: ReturnType<typeof acc>, address: Address, name: string, functionName: string, args: readonly unknown[], value?: bigint) => {
    const hash = await wallet(from).writeContract({ address, abi: abiOf(name), functionName, args, account: from, chain: foundry, ...(value !== undefined ? { value } : {}) });
    const receipt = await pub.waitForTransactionReceipt({ hash });
    if (receipt.status !== 'success') throw new Error(`${functionName} reverted`);
    return receipt;
  };
  const read = async <T,>(address: Address, name: string, functionName: string, args: readonly unknown[] = []) =>
    (await pub.readContract({ address, abi: abiOf(name), functionName, args })) as T;
  const now = async () => Number((await pub.getBlock()).timestamp);
  const warpTo = async (timestamp: number) => {
    await testClient.setNextBlockTimestamp({ timestamp: BigInt(timestamp) });
    await testClient.mine({ blocks: 1 });
  };

  const fromBlock = Number(await pub.getBlockNumber({ cacheTime: 0 }));
  const alice = acc(4);
  const bob = acc(5);

  // ---- the stack ----
  const pot = await deploy('MockERC20', ['Playpot', 'POT', 18]);
  const usd = await deploy('MockERC20', ['Stable', 'USD', 6]);
  const charter = await deploy('FounderCharter', ['Playpot Founder Charter', 'HOUSE']);
  const registry = await deploy('HouseRegistry', [deployer.address, acc(1).address, charter, keccak256(stringToHex('rights-v1'))]);
  await send(deployer, charter, 'FounderCharter', 'setRegistry', [registry]);
  const seats = await deploy('SeatController', [deployer.address, acc(1).address, registry, pot, BigInt(1_000) * POT, BigInt(5_000), BigInt(60), BigInt(60)]);
  const epochStart = (await now()) - 3 * DAY;
  const epochs = await deploy('EpochManager', [BigInt(epochStart), BigInt(DAY), BigInt(3)]);
  const seatPower = await deploy('SeatPowerController', [deployer.address, seats, epochs]);
  const sale = await deploy('GenesisSale', [deployer.address, registry, seats, epochs]);
  const distributions = await deploy('PartnerDistributionManager', [deployer.address, acc(1).address, epochs, BigInt(60)]);
  const growth = await deploy('GrowthBudgetGovernor', [deployer.address, acc(1).address, registry, seats, seatPower]);
  const distributor = await read<Address>(distributions, 'PartnerDistributionManager', 'DISTRIBUTOR');
  const reserve = await read<Address>(distributions, 'PartnerDistributionManager', 'RESERVE');
  const grantEscrow = await read<Address>(growth, 'GrowthBudgetGovernor', 'ESCROW');
  const saleReserve = await read<Address>(seats, 'SeatController', 'RESERVE');
  await send(deployer, pot, 'MockERC20', 'mint', [saleReserve, BigInt(2_000_000) * POT]);
  await send(deployer, pot, 'MockERC20', 'mint', [reserve, BigInt(10_000) * POT]);
  await send(deployer, usd, 'MockERC20', 'mint', [reserve, BigInt(10_000_000)]);
  await send(deployer, usd, 'MockERC20', 'mint', [grantEscrow, BigInt(1_000_000)]);
  await send(deployer, seats, 'SeatController', 'grantRole', [keccak256(stringToHex('SALE_ROLE')), sale]);
  await send(deployer, registry, 'HouseRegistry', 'grantRole', [keccak256(stringToHex('REGISTRAR_ROLE')), sale]);
  await send(deployer, seats, 'SeatController', 'setSeatPowerHook', [seatPower]);
  await send(deployer, distributions, 'PartnerDistributionManager', 'grantRole', [keccak256(stringToHex('PUBLISHER_ROLE')), deployer.address]);
  await send(deployer, distributions, 'PartnerDistributionManager', 'grantRole', [keccak256(stringToHex('CONFIRMER_ROLE')), deployer.address]);
  say('replay fixture: stack deployed');

  // ---- a sale allocation and a Seat position, all the way to a withdrawal ----
  const leaf = (who: Address, maxSeats: number) => keccak256(`0x${['000000000000000000000000' + who.slice(2), maxSeats.toString(16).padStart(64, '0')].join('')}` as Hex);
  const pair = (a: Hex, b: Hex) => keccak256((a.toLowerCase() < b.toLowerCase() ? `0x${a.slice(2)}${b.slice(2)}` : `0x${b.slice(2)}${a.slice(2)}`) as Hex);
  const aliceLeaf = leaf(alice.address, 400);
  const bobLeaf = leaf(bob.address, 200);
  const root = pair(aliceLeaf, bobLeaf);
  const saleStart = (await now()) + 10;
  const saleEnd = saleStart + 60;
  await send(deployer, sale, 'GenesisSale', 'freezeTerms', [{
    priceWeiPerSeat: BigInt(1_000), seatsForSale: BigInt(1_000), softCapSeats: BigInt(100),
    saleStart: BigInt(saleStart), saleEnd: BigInt(saleEnd), settleBy: BigInt(saleEnd + 5), activationTime: BigInt(saleEnd + 10),
    eligibilityRoot: root, termsHash: keccak256(stringToHex('replay-fixture-terms')),
    uses: [0, 1, 2, 3].map(index => ({ to: acc(6 + index).address, bps: 2_500 })),
  }]);
  await warpTo(saleStart);
  await send(alice, sale, 'GenesisSale', 'subscribe', [BigInt(400), BigInt(400), [bobLeaf]], BigInt(400_000));
  await send(bob, sale, 'GenesisSale', 'subscribe', [BigInt(200), BigInt(200), [aliceLeaf]], BigInt(200_000));
  await warpTo(saleEnd);
  await send(deployer, sale, 'GenesisSale', 'settle', []);
  await send(alice, sale, 'GenesisSale', 'claim', [BigInt(1)]);
  await warpTo(saleEnd + 10);
  await send(alice, seats, 'SeatController', 'activate', [BigInt(1)]);
  await warpTo(saleEnd + 80);
  await send(alice, seats, 'SeatController', 'requestExit', [BigInt(1), BigInt(100)]);
  await warpTo(saleEnd + 150);
  const withdrawal = await send(alice, seats, 'SeatController', 'withdraw', [BigInt(1)]);
  const withdrawalBlock = Number(withdrawal.blockNumber);
  say('replay fixture: a Seat lived its whole life');

  // ---- an operating distribution with two assets, a remainder, and one claim ----
  const distributorAddress = distributor;
  const leafHash = await read<Hex>(distributorAddress, 'PartnerDistributor', 'leafHash', [
    BigInt(1), BigInt(1), alice.address, BigInt(1), pot, BigInt(600) * POT, BigInt(0),
  ]);
  const secondLeaf = await read<Hex>(distributorAddress, 'PartnerDistributor', 'leafHash', [
    BigInt(1), BigInt(2), bob.address, BigInt(2), usd, BigInt(250_000), BigInt(0),
  ]);
  const distributionRoot = pair(leafHash, secondLeaf);
  await send(deployer, distributions, 'PartnerDistributionManager', 'propose', [{
    expectedRootId: BigInt(1), epochId: BigInt(1), merkleRoot: distributionRoot,
    snapshotHash: keccak256(stringToHex('snapshot')), calculationVersion: keccak256(stringToHex('engine-v1')),
    rightsVersion: keccak256(stringToHex('rights')), eligibilityVersion: keccak256(stringToHex('eligibility')),
    leafCount: BigInt(2), scheduleId: BigInt(1),
    assets: [pot, usd],
    declaredTotals: [BigInt(601) * POT, BigInt(251_000)],
    leafTotals: [BigInt(600) * POT, BigInt(250_000)],
    remainders: [POT, BigInt(1_000)],
  }]);
  await send(deployer, distributions, 'PartnerDistributionManager', 'fund', [BigInt(1)]);
  await warpTo((await now()) + 61);
  await send(deployer, distributions, 'PartnerDistributionManager', 'confirm', [BigInt(1)]);
  await send(alice, distributorAddress, 'PartnerDistributor', 'claim', [BigInt(1), BigInt(1), BigInt(1), pot, BigInt(600) * POT, BigInt(0), [secondLeaf]]);
  say('replay fixture: a distribution was funded, confirmed and claimed');

  // ---- a growth round: a vote, an award, a paid milestone and a stopped grant ----
  const weightEpoch = Number(await read<bigint>(epochs, 'EpochManager', 'epochAt', [BigInt(saleEnd + 20)]));
  await warpTo(Number(await read<bigint>(epochs, 'EpochManager', 'epochEnd', [BigInt(weightEpoch)])) + 1);
  const positionCount = Number(await read<bigint>(seats, 'SeatController', 'positionCount'));
  for (let id = 1; id <= positionCount; id++) await send(deployer, seatPower, 'SeatPowerController', 'poke', [BigInt(id)]);
  const votingStart = (await now()) + 5;
  await send(deployer, growth, 'GrowthBudgetGovernor', 'openRound', [{
    expectedRoundId: BigInt(1), asset: usd, budget: BigInt(1_000_000), weightEpochId: BigInt(weightEpoch),
    votingStart: BigInt(votingStart), votingEnd: BigInt(votingStart + 60),
    quorumBps: 1, projectCapBps: 6_000, termsHash: keccak256(stringToHex('round-terms')),
    projects: [
      { recipient: acc(10).address, milestoneBps: [5_000, 5_000], relatedHouses: [] },
      { recipient: acc(11).address, milestoneBps: [10_000], relatedHouses: [] },
    ],
  }]);
  await warpTo(votingStart + 1);
  const aliceHouse = Number(await read<bigint>(registry, 'HouseRegistry', 'houseIdOf', [alice.address]));
  const weight = await read<bigint>(seatPower, 'SeatPowerController', 'houseEpochPower', [BigInt(aliceHouse), BigInt(weightEpoch)]);
  await send(alice, growth, 'GrowthBudgetGovernor', 'vote', [BigInt(1), BigInt(aliceHouse), [BigInt(1), BigInt(2)], [weight / BigInt(2), weight / BigInt(4)]]);
  await warpTo(votingStart + 60);
  await send(deployer, growth, 'GrowthBudgetGovernor', 'finalise', [BigInt(1)]);
  await send(deployer, growth, 'GrowthBudgetGovernor', 'confirmMilestone', [BigInt(1), BigInt(1), BigInt(0)]);
  await send(deployer, growth, 'GrowthBudgetGovernor', 'cancelGrant', [BigInt(1), BigInt(2)]);
  say('replay fixture: a growth round was decided, paid once and stopped once');

  return Object.freeze({
    chainId: await pub.getChainId(),
    fromBlock,
    withdrawalBlock,
    addresses: Object.freeze({ pot, usd, charter, registry, seats, epochs, seatPower, sale, distributions, distributor, growth } as Record<string, Address>),
  });
}
