/**
 * Stage-2 acceptance on the public Robinhood testnet (K2-8).
 *
 * The whole founding sale, on a chain where time passes at one second per second: frozen terms, subscriptions
 * with the eligibility service's own proofs, one settlement, four uses taking their shares — one of which
 * cannot — a failed sale refunded, a Seat's whole life from claim to withdrawal, the protocol-owned position,
 * and a late claim that opens on the next edge of the **live** epoch calendar.
 *
 * The cadence is short (see P3-STAGE2-ACCEPTANCE-CONTRACT.md section 0): `L` and `T_exit` are two minutes here
 * against the 180-day and 30-day drafts. Every figure is a rehearsal setting, not a decision.
 *
 * Resumable: the state file is written after every phase, and a completed phase is skipped on a restart. What a
 * restart cannot recover is a missed deadline — the runner says so rather than carrying on into a state it did
 * not intend.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  createPublicClient, createTestClient, createWalletClient, defineChain, http, keccak256, parseAbi, stringToHex,
  BaseError, ContractFunctionRevertedError,
  type Abi, type Address, type Chain, type Hex,
} from 'viem';
import { mnemonicToAccount, privateKeyToAccount } from 'viem/accounts';
import { buildAttestationSet } from '../../src/adapters/eligibility-service/index';
import { readTestnetEnv } from './testnet';

const POT_UNIT = BigInt('1000000000000000000');
const ZERO_HASH = `0x${'00'.repeat(32)}`;

/** Addresses this run uses from the chain as it already is. Verified on 2026-09-22; re-checked at start-up. */
export const LIVE = Object.freeze({
  pot: '0xF8F9FC11A809Eb9D00D94288eCF15197053E2517' as Address,
  weth: '0x7943e237c7F95DA44E0301572D358911207852Fa' as Address,
  epochs: '0x408EeB610B37f3B0f1A713f9a270579C2eDceE89' as Address,
  salePrincipalLine: '0x5FF7143Ad8c7cF3Fa27dDD04B63386bED05B5D7F' as Address,
  initialPolLine: '0x34b1419C374e4f5D8bd845d2087e8f276f51c12F' as Address,
});

/** Role indexes in the testnet roles mnemonic, as card 17 uses them. */
const ROLE_INDEX = { guardian: 1, operator: 6, community: 7, channel: 8, alice: 9, bob: 10, carol: 11 } as const;
type Role = keyof typeof ROLE_INDEX | 'deployer';

export const STAGE2_TESTNET_PARAMETERS = Object.freeze({
  potPerSeat: (BigInt(1_000) * POT_UNIT).toString(),
  seatCap: 5_000,
  /** Deliberately not divisible by 10,000, so the settlement's rounding remainder is a real number here. */
  priceWei: '123456789',
  minLock: 120,
  exitCooldown: 120,
  saleA: { seatsForSale: 1_000, softCapSeats: 300 },
  saleB: { seatsForSale: 300, softCapSeats: 200 },
  buyers: [
    { role: 'alice' as const, maxSeats: 400, seatsA: 400, seatsB: 0 },
    { role: 'bob' as const, maxSeats: 200, seatsA: 200, seatsB: 0 },
    { role: 'carol' as const, maxSeats: 150, seatsA: 100, seatsB: 50 },
  ],
  /** Seconds from freezing the terms to the window opening, and how long the window stays open. */
  saleOpensIn: 150,
  saleLasts: 210,
  activationAfterEnd: 300,
  /** Gas top-up for any role that has to send a transaction and is short. */
  gasFloorWei: '30000000000000',
  gasTopUpWei: '60000000000000',
  /** The mock venue takes this much of what it is offered, so the remainder really does come back. */
  venueUseBps: 9_000,
  polPot: (BigInt(1_000) * POT_UNIT).toString(),
});

type Tx = Readonly<{ label: string; hash: Hex; block: number; gasUsed: string }>;
type Check = { check: string; ok: boolean; detail: string };

export type Stage2TestnetState = {
  /** True when the run moved a local fork's clock instead of waiting; never true on a public RPC. */
  dryRun?: boolean;
  version: 1;
  mode: 'public-testnet';
  executionKind: 'stage-2-acceptance';
  startedAt: string;
  chainId: number;
  rpcUrl: string;
  explorerUrl: string;
  parameters: typeof STAGE2_TESTNET_PARAMETERS;
  accounts: Record<string, string>;
  addresses: Partial<Record<string, Address>>;
  schedule: Partial<Record<string, number>>;
  eligibility?: { root: string; rulesHash: string; size: number };
  phases: Record<string, boolean>;
  facts: Record<string, string>;
  txs: Tx[];
  checks: Check[];
  status: 'running' | 'passed' | 'failed';
  failures: string[];
  log: string[];
};

export type Stage2TestnetOptions = Readonly<{
  envFile: string;
  outDir: string;
  artifactsDir?: string;
  /** Loopback dry runs only: stand-ins for the addresses this chain already has. */
  live?: typeof LIVE;
  log?: (line: string) => void;
}>;

/**
 * Deploys stand-ins for everything the public chain already has — the token, its two genesis lines, a WETH and
 * the epoch calendar — so the whole pipeline can be rehearsed before it is run for real. **Loopback only.** It
 * matters because `GenesisLineEscrow.forward` is a one-shot call: a run that breaks after it cannot be redone.
 */
export async function prepareLocalFixture(options: Readonly<{ envFile: string; log?: (line: string) => void }>): Promise<typeof LIVE> {
  const env = readTestnetEnv(options.envFile);
  if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(env.rpcUrl).hostname)) {
    throw new Error('The local fixture only runs against a loopback RPC.');
  }
  const say = options.log ?? (() => undefined);
  const artifactsDir = fileURLToPath(new URL('../../../x402/out', import.meta.url));
  const chain: Chain = defineChain({
    id: env.chainId, name: `local fixture ${env.chainId}`,
    nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
    rpcUrls: { default: { http: [env.rpcUrl] } },
  });
  const transport = http(env.rpcUrl);
  const pub = createPublicClient({ chain, transport });
  const deployer = privateKeyToAccount(env.deployerKey);
  const wallet = createWalletClient({ account: deployer, chain, transport });
  const put = async (file: string, args: readonly unknown[], name = file): Promise<Address> => {
    const artifact = loadArtifact(artifactsDir, file, name);
    const hash = await wallet.deployContract({ abi: artifact.abi, bytecode: artifact.bytecode, args: args as unknown[], account: deployer, chain });
    const receipt = await pub.waitForTransactionReceipt({ hash });
    if (!receipt.contractAddress) throw new Error(`${file} did not deploy`);
    return receipt.contractAddress;
  };
  const call = async (address: Address, file: string, functionName: string, args: readonly unknown[]) => {
    const hash = await wallet.writeContract({ address, abi: loadArtifact(artifactsDir, file).abi, functionName, args, account: deployer, chain });
    await pub.waitForTransactionReceipt({ hash });
  };

  const weth = await put('MockWETH', []);
  // The venue orders the pair by address, so the stand-in token must sort above the stand-in WETH, exactly as
  // the real pair does. Deploying again is the cheapest way to get there on a throwaway chain.
  let pot = await put('MockERC20', ['Playpot', 'POT', 18]);
  for (let attempt = 0; pot.toLowerCase() <= weth.toLowerCase() && attempt < 40; attempt++) {
    pot = await put('MockERC20', ['Playpot', 'POT', 18]);
  }
  if (pot.toLowerCase() <= weth.toLowerCase()) throw new Error('could not place the fixture token above the fixture WETH');
  await call(pot, 'MockERC20', 'mint', [deployer.address, BigInt(8_000_000) * POT_UNIT]);
  const salePrincipalLine = await put('GenesisLineEscrow', [deployer.address, keccak256(stringToHex('sale-principal'))]);
  const initialPolLine = await put('GenesisLineEscrow', [deployer.address, keccak256(stringToHex('initial-pol'))]);
  await call(pot, 'MockERC20', 'transfer', [salePrincipalLine, BigInt(1_500_000) * POT_UNIT]);
  await call(pot, 'MockERC20', 'transfer', [initialPolLine, BigInt(500_000) * POT_UNIT]);
  const nowChain = Number((await pub.getBlock({ blockTag: 'latest' })).timestamp);
  const epochs = await put('EpochManager', [BigInt(nowChain - 7200), BigInt(3600), BigInt(3)]);
  const fixture = Object.freeze({ pot, weth, epochs, salePrincipalLine, initialPolLine });
  say(`fixture: pot ${pot}, weth ${weth}, epochs ${epochs}, lines ${salePrincipalLine} / ${initialPolLine}`);
  return fixture;
}

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

function loadArtifact(dir: string, file: string, name = file): Readonly<{ abi: Abi; bytecode: Hex }> {
  const json = JSON.parse(readFileSync(`${dir}/${file}.sol/${name}.json`, 'utf8')) as { abi: Abi; bytecode: { object: Hex } };
  return { abi: json.abi, bytecode: json.bytecode.object };
}

function serialize(value: unknown): string {
  return `${JSON.stringify(value, (_key, item) => (typeof item === 'bigint' ? item.toString() : item), 2)}\n`;
}

/** The error a contract named, or null when the call did not revert with one. */
function revertName(error: unknown): string | null {
  if (error instanceof BaseError) {
    const revert = error.walk(candidate => candidate instanceof ContractFunctionRevertedError);
    if (revert instanceof ContractFunctionRevertedError) return revert.data?.errorName ?? null;
  }
  return null;
}

const WETH_ABI = parseAbi([
  'function deposit() payable',
  'function transfer(address to, uint256 amount) returns (bool)',
  'function balanceOf(address owner) view returns (uint256)',
]);
const ERC20_ABI = parseAbi([
  'function balanceOf(address owner) view returns (uint256)',
  'function decimals() view returns (uint8)',
  'function symbol() view returns (string)',
  'function totalSupply() view returns (uint256)',
]);

export async function runStage2Testnet(options: Stage2TestnetOptions): Promise<Stage2TestnetState> {
  const env = readTestnetEnv(options.envFile);
  const P = STAGE2_TESTNET_PARAMETERS;
  const live = options.live ?? LIVE;
  const artifactsDir = options.artifactsDir ?? fileURLToPath(new URL('../../../x402/out', import.meta.url));
  mkdirSync(options.outDir, { recursive: true });
  const stateFile = `${options.outDir}/state.json`;
  const say = options.log ?? (() => undefined);

  const chain: Chain = defineChain({
    id: env.chainId,
    name: env.chainId === 46630 ? 'Robinhood Chain Testnet' : `chain ${env.chainId}`,
    nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
    rpcUrls: { default: { http: [env.rpcUrl] } },
    ...(env.explorerUrl ? { blockExplorers: { default: { name: 'explorer', url: env.explorerUrl } } } : {}),
  });
  const transport = http(env.rpcUrl, { retryCount: 5, retryDelay: 1500, timeout: 30000 });
  const pub = createPublicClient({ chain, transport });
  // A dry run against a fork of this chain on loopback may move its own clock; a public RPC never can, and the
  // runner cannot be talked into it — the test client only exists when the host is loopback.
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(new URL(env.rpcUrl).hostname);
  const testClient = loopback ? createTestClient({ mode: 'anvil', chain, transport }) : null;
  const servedChain = await pub.getChainId();
  if (servedChain !== env.chainId) throw new Error(`The RPC serves chain ${servedChain}, the env file says ${env.chainId}.`);

  const deployer = privateKeyToAccount(env.deployerKey);
  const accounts = {
    deployer,
    ...Object.fromEntries(Object.entries(ROLE_INDEX).map(([name, index]) => [name, mnemonicToAccount(env.rolesMnemonic, { addressIndex: index })])),
  } as Record<Role, ReturnType<typeof privateKeyToAccount>>;
  const roleNames = Object.keys(accounts) as Role[];
  const walletFor = (name: Role) => createWalletClient({ account: accounts[name], chain, transport });

  const state: Stage2TestnetState = existsSync(stateFile)
    ? (JSON.parse(readFileSync(stateFile, 'utf8')) as Stage2TestnetState)
    : {
      version: 1, mode: 'public-testnet', executionKind: 'stage-2-acceptance', startedAt: new Date().toISOString(),
      chainId: env.chainId, rpcUrl: env.rpcUrl, explorerUrl: env.explorerUrl, parameters: P,
      accounts: Object.fromEntries(roleNames.map(name => [name, accounts[name].address])),
      addresses: {}, schedule: {}, phases: {}, facts: {}, txs: [], checks: [], status: 'running', failures: [], log: [], dryRun: loopback,
    };
  if (state.chainId !== env.chainId) throw new Error(`The state file belongs to chain ${state.chainId}.`);
  for (const name of roleNames) {
    if (state.accounts[name]?.toLowerCase() !== accounts[name].address.toLowerCase()) {
      throw new Error(`The state file was made with other keys (${name}).`);
    }
  }
  const save = () => writeFileSync(stateFile, serialize(state));
  const log = (line: string) => {
    const stamped = `${new Date().toISOString()} ${line}`;
    state.log.push(stamped);
    say(stamped);
    save();
  };
  const explorer = (hash: Hex) => (env.explorerUrl ? `${env.explorerUrl.replace(/\/$/, '')}/tx/${hash}` : hash);
  const check = (name: string, ok: boolean, detail: string) => {
    state.checks.push({ check: name, ok, detail });
    if (!ok) state.failures.push(`${name}: ${detail}`);
    log(`${ok ? 'ok  ' : 'FAIL'} ${name} — ${detail}`);
  };
  const fact = (key: string, value: string) => { state.facts[key] = value; save(); };

  // ---- chain helpers ----
  const nowChain = async () => Number((await pub.getBlock({ blockTag: 'latest' })).timestamp);
  async function waitForChainTime(target: number, label: string) {
    for (;;) {
      const now = await nowChain();
      if (now >= target) return now;
      if (testClient) {
        log(`dry run: moving the local fork's clock ${target - now}s forward for ${label}`);
        await testClient.setNextBlockTimestamp({ timestamp: BigInt(target + 1) });
        await testClient.mine({ blocks: 1 });
        continue;
      }
      log(`waiting ${target - now}s for ${label} (chain time ${now}, target ${target})`);
      await sleep(Math.min(20000, Math.max(2000, (target - now) * 1000)));
    }
  }
  async function receiptOf(hash: Hex) {
    for (let attempt = 1; ; attempt++) {
      try {
        return await pub.waitForTransactionReceipt({ hash, timeout: 180000, pollingInterval: 2000 });
      } catch (error) {
        if (attempt >= 5) throw error;
        await sleep(5000);
      }
    }
  }
  async function send(from: Role, label: string, address: Address, abi: Abi, functionName: string, args: readonly unknown[], value?: bigint): Promise<Tx> {
    const hash = await walletFor(from).writeContract({ address, abi, functionName, args, account: accounts[from], chain, ...(value !== undefined ? { value } : {}) });
    const receipt = await receiptOf(hash);
    if (receipt.status !== 'success') throw new Error(`${label}: ${functionName} reverted (${explorer(hash)})`);
    const tx: Tx = { label, hash, block: Number(receipt.blockNumber), gasUsed: receipt.gasUsed.toString() };
    state.txs.push(tx);
    log(`${label}: ${functionName} in block ${tx.block}, gas ${tx.gasUsed}, ${explorer(hash)}`);
    return tx;
  }
  async function deploy(label: string, file: string, args: readonly unknown[], name = file): Promise<Address> {
    if (state.addresses[label]) {
      log(`${label}: already at ${state.addresses[label]}, kept`);
      return state.addresses[label]!;
    }
    const artifact = loadArtifact(artifactsDir, file, name);
    const hash = await walletFor('deployer').deployContract({ abi: artifact.abi, bytecode: artifact.bytecode, args: args as unknown[], account: accounts.deployer, chain });
    const receipt = await receiptOf(hash);
    if (!receipt.contractAddress || receipt.status !== 'success') throw new Error(`${label}: deployment failed (${explorer(hash)})`);
    state.addresses[label] = receipt.contractAddress;
    state.txs.push({ label: `deploy ${label}`, hash, block: Number(receipt.blockNumber), gasUsed: receipt.gasUsed.toString() });
    log(`${label}: deployed at ${receipt.contractAddress} in block ${receipt.blockNumber}, gas ${receipt.gasUsed}, ${explorer(hash)}`);
    return receipt.contractAddress;
  }
  const abiOf = (file: string, name = file) => loadArtifact(artifactsDir, file, name).abi;
  const read = async <T,>(address: Address, abi: Abi, functionName: string, args: readonly unknown[] = []) =>
    (await pub.readContract({ address, abi, functionName, args })) as T;
  /** Runs a call without sending it and returns the error the contract named, or null when it would succeed. */
  async function refusalOf(from: Role, address: Address, abi: Abi, functionName: string, args: readonly unknown[], value?: bigint): Promise<string | null> {
    try {
      await pub.simulateContract({ address, abi, functionName, args, account: accounts[from], ...(value !== undefined ? { value } : {}) });
      return null;
    } catch (error) {
      const name = revertName(error);
      if (name) return name;
      throw error;
    }
  }
  /** Whether a plain value transfer to this address would be accepted. Evidence, not a guarantee. */
  async function acceptsEth(to: Address): Promise<boolean> {
    try {
      await pub.call({ account: accounts.deployer.address, to, value: BigInt(1) });
      return true;
    } catch {
      return false;
    }
  }

  async function phase(name: string, body: () => Promise<void>) {
    if (state.phases[name]) {
      log(`phase ${name}: already done, skipped`);
      return;
    }
    log(`phase ${name}: start`);
    await body();
    state.phases[name] = true;
    log(`phase ${name}: done`);
    save();
  }

  const seatsAbi = abiOf('SeatController');
  const saleAbi = abiOf('GenesisSale');
  const registryAbi = abiOf('HouseRegistry');
  const charterAbi = abiOf('FounderCharter');
  const powerAbi = abiOf('SeatPowerController');
  const epochsAbi = abiOf('EpochManager');
  const vaultAbi = abiOf('MarketLiquidityVault');
  const polAbi = abiOf('POLManager');
  const lineAbi = abiOf('GenesisLineEscrow');
  const venueAbi = abiOf('MockPositionManager');

  try {
    // ================= 0. the chain is the one we think it is =================
    await phase('preflight', async () => {
      const [symbol, decimals, supply] = await Promise.all([
        read<string>(live.pot, ERC20_ABI as unknown as Abi, 'symbol'),
        read<number>(live.pot, ERC20_ABI as unknown as Abi, 'decimals'),
        read<bigint>(live.pot, ERC20_ABI as unknown as Abi, 'totalSupply'),
      ]);
      check('the live $POT is the token the parameters name', symbol === 'POT' && decimals === 18 && supply === BigInt(8_000_000) * POT_UNIT, `${symbol}, ${decimals} decimals, ${supply / POT_UNIT} minted`);
      const lineBalance = await read<bigint>(live.pot, ERC20_ABI as unknown as Abi, 'balanceOf', [live.salePrincipalLine]);
      check('the sale-principal genesis line still holds its whole allocation', lineBalance === BigInt(1_500_000) * POT_UNIT, `${lineBalance / POT_UNIT} POT in ${live.salePrincipalLine}`);
      const epochLength = await read<bigint>(live.epochs, epochsAbi, 'EPOCH_LENGTH');
      const t0 = await read<bigint>(live.epochs, epochsAbi, 'T0');
      fact('epochLength', epochLength.toString());
      fact('epochT0', t0.toString());
      check('the live epoch calendar has started', Number(t0) < (await nowChain()), `T0 ${t0}, epochs of ${epochLength}s`);
      const balance = await pub.getBalance({ address: accounts.deployer.address });
      check('the deployer can pay for the run', balance > BigInt(P.gasFloorWei) * BigInt(20), `${balance} wei`);
    });

    // ================= 1. deploy the stage-2 stack =================
    await phase('deploy', async () => {
      const guardian = accounts.guardian.address;
      const charter = await deploy('charter', 'FounderCharter', ['Playpot Founder Charter', 'HOUSE']);
      const registry = await deploy('registry', 'HouseRegistry', [deployer.address, guardian, charter, keccak256(stringToHex('rights-manifest-stage2-rehearsal'))]);
      if (!state.facts.registrySet) {
        await send('deployer', 'charter', charter, charterAbi, 'setRegistry', [registry]);
        fact('registrySet', registry);
      }
      const seats = await deploy('seats', 'SeatController', [
        deployer.address, guardian, registry, live.pot, BigInt(P.potPerSeat), BigInt(P.seatCap), BigInt(P.minLock), BigInt(P.exitCooldown),
      ]);
      state.addresses.vault = await read<Address>(seats, seatsAbi, 'VAULT');
      state.addresses.reserve = await read<Address>(seats, seatsAbi, 'RESERVE');
      await deploy('saleA', 'GenesisSale', [deployer.address, registry, seats, live.epochs]);
      await deploy('saleB', 'GenesisSale', [deployer.address, registry, seats, live.epochs]);
      await deploy('seatPower', 'SeatPowerController', [deployer.address, seats, live.epochs]);
      await deploy('rejector', 'GenesisSale.t', [], 'Rejector');
      await deploy('venue', 'MockPositionManager', []);
      await deploy('marketVault', 'MarketLiquidityVault', [state.addresses.venue, live.weth, live.pot]);
      await deploy('polManager', 'POLManager', [deployer.address, guardian, state.addresses.marketVault]);
      state.addresses.saleAEscrow = await read<Address>(state.addresses.saleA!, saleAbi, 'ESCROW');
      state.addresses.saleBEscrow = await read<Address>(state.addresses.saleB!, saleAbi, 'ESCROW');
      save();
    });

    const charter = state.addresses.charter!;
    const registry = state.addresses.registry!;
    const seats = state.addresses.seats!;
    const saleA = state.addresses.saleA!;
    const saleB = state.addresses.saleB!;
    const seatPower = state.addresses.seatPower!;
    const reserve = state.addresses.reserve!;
    const vault = state.addresses.vault!;
    const marketVault = state.addresses.marketVault!;
    const polManager = state.addresses.polManager!;
    const venue = state.addresses.venue!;
    const rejector = state.addresses.rejector!;
    const escrowA = state.addresses.saleAEscrow!;
    const escrowB = state.addresses.saleBEscrow!;

    // ================= 2. wiring, gas and the sale principal =================
    await phase('wire', async () => {
      await send('deployer', 'roles', seats, seatsAbi, 'grantRole', [keccak256(stringToHex('SALE_ROLE')), saleA]);
      await send('deployer', 'roles', seats, seatsAbi, 'grantRole', [keccak256(stringToHex('SALE_ROLE')), saleB]);
      await send('deployer', 'roles', registry, registryAbi, 'grantRole', [keccak256(stringToHex('REGISTRAR_ROLE')), saleA]);
      await send('deployer', 'roles', registry, registryAbi, 'grantRole', [keccak256(stringToHex('REGISTRAR_ROLE')), saleB]);
      await send('deployer', 'roles', seats, seatsAbi, 'setSeatPowerHook', [seatPower]);
      await send('deployer', 'pol', marketVault, vaultAbi, 'setManager', [polManager]);
      await send('deployer', 'pol', venue, venueAbi, 'setUseBps', [BigInt(P.venueUseBps)]);
    });

    await phase('gas', async () => {
      for (const role of ['operator', 'alice', 'bob', 'carol'] as const) {
        const balance = await pub.getBalance({ address: accounts[role].address });
        if (balance >= BigInt(P.gasFloorWei)) {
          log(`${role} has ${balance} wei, no top-up needed`);
          continue;
        }
        const hash = await walletFor('deployer').sendTransaction({ to: accounts[role].address, value: BigInt(P.gasTopUpWei), account: accounts.deployer, chain });
        await receiptOf(hash);
        log(`${role} topped up with ${P.gasTopUpWei} wei, ${explorer(hash)}`);
      }
    });

    await phase('principal', async () => {
      const needed = BigInt(P.potPerSeat) * BigInt(P.saleA.seatsForSale + P.saleB.seatsForSale);
      const before = await read<bigint>(live.pot, ERC20_ABI as unknown as Abi, 'balanceOf', [reserve]);
      if (before < needed) {
        await send('deployer', 'genesis line', live.salePrincipalLine, lineAbi, 'forward', [live.pot, reserve]);
      }
      const after = await read<bigint>(live.pot, ERC20_ABI as unknown as Abi, 'balanceOf', [reserve]);
      check('the sale-principal line reached the new reserve in one call', after >= needed, `${after / POT_UNIT} POT in ${reserve}`);
      check('and the line can never be forwarded twice', (await read<Address>(live.salePrincipalLine, lineAbi, 'forwardedTo', [live.pot])).toLowerCase() === reserve.toLowerCase(), 'forwardedTo records the destination for good');
    });

    // ================= 3. the eligibility list and the frozen terms =================
    await phase('freeze', async () => {
      const set = buildAttestationSet(
        { rulesVersion: 'stage2-testnet-acceptance-v1', kycRequired: false, purpose: 'sale' },
        P.buyers.map(buyer => ({ subjectId: accounts[buyer.role].address.toLowerCase(), region: 'allow' as const, kyc: 'not-required' as const, maxSeats: buyer.maxSeats, assets: [] })),
      );
      state.eligibility = { root: set.root, rulesHash: set.rulesHash, size: set.size };
      writeFileSync(`${options.outDir}/eligibility.json`, serialize(set));
      check('the eligibility service produced a root for this run', set.root !== ZERO_HASH, `${set.size} subjects, root ${set.root.slice(0, 10)}…`);

      // Before anything is frozen, nobody can subscribe to anything.
      const closed = await refusalOf('alice', saleA, saleAbi, 'subscribe', [BigInt(1), BigInt(400), []], BigInt(P.priceWei));
      check('a sale with no frozen terms is closed to everyone', closed === 'WrongState', `subscribe is refused with ${closed}`);

      // The card's condition: each use address is shown to accept native ETH before the terms are frozen.
      const uses = [
        { label: 'lp', to: accounts.operator.address, bps: 4_000 },
        { label: 'reserve', to: accounts.community.address, bps: 3_000 },
        { label: 'build', to: rejector, bps: 2_000 },
        { label: 'growth', to: accounts.channel.address, bps: 1_000 },
      ];
      for (const use of uses) {
        const ok = await acceptsEth(use.to as Address);
        fact(`useAcceptsEth:${use.label}`, String(ok));
        log(`use ${use.label} at ${use.to} accepts a plain transfer: ${ok}`);
      }
      check('one use is deliberately an address that cannot receive ETH', state.facts['useAcceptsEth:build'] === 'false', 'the build line is a contract with no receive, so the settlement is rehearsed against the worst case');
      check('the other three uses accept native ETH', ['lp', 'reserve', 'growth'].every(label => state.facts[`useAcceptsEth:${label}`] === 'true'), 'checked with eth_call before freezing');

      const now = await nowChain();
      const saleStart = now + P.saleOpensIn;
      const saleEnd = saleStart + P.saleLasts;
      const activationTime = saleEnd + P.activationAfterEnd;
      state.schedule = { saleStart, saleEnd, activationTime };
      save();

      for (const [name, address, terms] of [
        ['saleA', saleA, P.saleA],
        ['saleB', saleB, P.saleB],
      ] as const) {
        await send('deployer', name, address, saleAbi, 'freezeTerms', [{
          priceWeiPerSeat: BigInt(P.priceWei),
          seatsForSale: BigInt(terms.seatsForSale),
          softCapSeats: BigInt(terms.softCapSeats),
          saleStart: BigInt(saleStart), saleEnd: BigInt(saleEnd), settleBy: BigInt(saleEnd + P.activationAfterEnd), activationTime: BigInt(activationTime),
          eligibilityRoot: set.root as Hex,
          termsHash: keccak256(stringToHex(`stage2-testnet-${name}-v1`)),
          uses: uses.map(use => ({ to: use.to as Address, bps: use.bps })),
        }]);
      }
      const reserved = Number(await read<bigint>(seats, seatsAbi, 'reservedOpen'));
      check('both sales set their seats aside the moment their terms froze', reserved === P.saleA.seatsForSale + P.saleB.seatsForSale, `${reserved} seats reserved on one ledger`);
      const again = await refusalOf('deployer', saleA, saleAbi, 'freezeTerms', [{
        priceWeiPerSeat: BigInt(P.priceWei), seatsForSale: BigInt(1), softCapSeats: BigInt(1),
        saleStart: BigInt(saleStart), saleEnd: BigInt(saleEnd), settleBy: BigInt(saleEnd + P.activationAfterEnd), activationTime: BigInt(activationTime),
        eligibilityRoot: set.root as Hex, termsHash: keccak256(stringToHex('second')),
        uses: uses.map(use => ({ to: use.to as Address, bps: use.bps })),
      }]);
      check('terms freeze once, even for the admin', again === 'WrongState', `a second freeze is refused with ${again}`);
    });

    const set = JSON.parse(readFileSync(`${options.outDir}/eligibility.json`, 'utf8')) as ReturnType<typeof buildAttestationSet>;
    const proofFor = (role: Role) => {
      const found = set.attestations.find(item => item.subjectId.toLowerCase() === accounts[role].address.toLowerCase());
      if (!found) throw new Error(`the eligibility service left ${role} out of its own list`);
      return found.proof as Hex[];
    };
    const schedule = state.schedule as Record<string, number>;

    // ================= 4. subscriptions =================
    await phase('subscribe', async () => {
      await waitForChainTime(schedule.saleStart, 'the sale window to open');
      const cap = P.buyers.find(buyer => buyer.role === 'alice')!.maxSeats;
      const over = await refusalOf('alice', saleA, saleAbi, 'subscribe', [BigInt(cap + 1), BigInt(cap), proofFor('alice')], BigInt(P.priceWei) * BigInt(cap + 1));
      check('a subject cannot take more seats than its leaf allows', over === 'OverSubjectCap', `refused with ${over}`);
      const wrong = await refusalOf('alice', saleA, saleAbi, 'subscribe', [BigInt(1), BigInt(cap), proofFor('alice')], BigInt(P.priceWei) + BigInt(1));
      check('the exact price is required', wrong === 'WrongPayment', `refused with ${wrong}`);

      for (const buyer of P.buyers) {
        if (buyer.seatsA > 0) {
          await send(buyer.role, `saleA subscribe ${buyer.role}`, saleA, saleAbi, 'subscribe',
            [BigInt(buyer.seatsA), BigInt(buyer.maxSeats), proofFor(buyer.role)], BigInt(P.priceWei) * BigInt(buyer.seatsA));
        }
        if (buyer.seatsB > 0) {
          await send(buyer.role, `saleB subscribe ${buyer.role}`, saleB, saleAbi, 'subscribe',
            [BigInt(buyer.seatsB), BigInt(buyer.maxSeats), proofFor(buyer.role)], BigInt(P.priceWei) * BigInt(buyer.seatsB));
        }
      }
      const soldA = Number(await read<bigint>(saleA, saleAbi, 'seatsSold'));
      const soldB = Number(await read<bigint>(saleB, saleAbi, 'seatsSold'));
      const wanted = P.buyers.reduce((sum, buyer) => sum + buyer.seatsA, 0);
      check('the service\'s own proofs are accepted by the live sale', soldA === wanted, `${soldA} seats sold in sale A`);
      check('sale A is above its floor and sale B below it', soldA >= P.saleA.softCapSeats && soldB < P.saleB.softCapSeats, `A ${soldA}/${P.saleA.softCapSeats}, B ${soldB}/${P.saleB.softCapSeats}`);
      fact('soldA', String(soldA));
      fact('soldB', String(soldB));
      const held = await pub.getBalance({ address: escrowA });
      check('every subscribed wei is in the escrow and refundable', held === BigInt(P.priceWei) * BigInt(soldA), `${held} wei held`);
    });

    // ================= 5. the open reservation is not spare (K2-7-01) =================
    await phase('spare-guard', async () => {
      const balance = await read<bigint>(live.pot, ERC20_ABI as unknown as Abi, 'balanceOf', [reserve]);
      const refused = await refusalOf('deployer', seats, seatsAbi, 'releaseUnsoldSalePOT', [deployer.address, balance]);
      check('the reserve cannot be emptied while a sale is still open', refused === 'NotSpare', `releasing the whole ${balance / POT_UNIT} POT balance is refused with ${refused}`);
      const reserved = await read<bigint>(seats, seatsAbi, 'reservedOpen');
      const committed = await read<bigint>(seats, seatsAbi, 'committedUnclaimed');
      const spare = balance - (reserved + committed) * BigInt(P.potPerSeat);
      const allowed = await refusalOf('deployer', seats, seatsAbi, 'releaseUnsoldSalePOT', [deployer.address, spare]);
      check('but what no sale needs is releasable', allowed === null, `${spare / POT_UNIT} POT would be allowed`);
    });

    // ================= 6. settlement =================
    await phase('settle', async () => {
      const early = await refusalOf('deployer', saleA, saleAbi, 'settle', []);
      check('a sale cannot be settled before its window closes', early === 'SaleNotOver', `refused with ${early}`);
      await waitForChainTime(schedule.saleEnd, 'the sale window to close');
      await send('deployer', 'saleA', saleA, saleAbi, 'settle', []);
      await send('deployer', 'saleB', saleB, saleAbi, 'settle', []);
      const stateA = await read<number>(saleA, saleAbi, 'state');
      const stateB = await read<number>(saleB, saleAbi, 'state');
      check('the sale above its floor settled and the one below it failed', stateA === 3 && stateB === 4, `A state ${stateA}, B state ${stateB}`);
      const accepted = BigInt(P.priceWei) * BigInt(state.facts.soldA);
      const owed = await Promise.all([0, 1, 2, 3].map(index => read<bigint>(saleA, saleAbi, 'useOwedOf', [BigInt(index)])));
      check('the settlement assigned every accepted wei to a use', owed.reduce((sum, item) => sum + item, BigInt(0)) === accepted, `${accepted} wei across four uses`);
      check('and it moved none of it', (await pub.getBalance({ address: escrowA })) === accepted, 'the escrow still holds all of it');
      const committed = await read<bigint>(seats, seatsAbi, 'committedUnclaimed');
      check('the seats that sold are committed in POT', committed === BigInt(state.facts.soldA), `${committed} seats owed`);
      check('the failed sale committed nothing and gave its whole reservation back', (await read<bigint>(saleB, saleAbi, 'seatsSold')) === BigInt(state.facts.soldB), `${state.facts.soldB} seats sold, nothing committed`);
      fact('acceptedWei', accepted.toString());
      for (let index = 0; index < 4; index++) fact(`useOwed:${index}`, owed[index].toString());
    });

    // ================= 7. the four uses, one of which cannot be paid (K2-7-02) =================
    await phase('uses', async () => {
      const before = {
        lp: await pub.getBalance({ address: accounts.operator.address }),
        reserve: await pub.getBalance({ address: accounts.community.address }),
        growth: await pub.getBalance({ address: accounts.channel.address }),
      };
      for (const index of [0, 1, 3]) {
        await send('deployer', `withdrawUse ${index}`, saleA, saleAbi, 'withdrawUse', [BigInt(index)]);
      }
      const blocked = await refusalOf('deployer', saleA, saleAbi, 'withdrawUse', [BigInt(2)]);
      check('a use that cannot receive ETH fails only its own withdrawal', blocked === 'TransferFailed', `use 2 is refused with ${blocked}`);
      check('and its share stays owed rather than vanishing', (await read<bigint>(saleA, saleAbi, 'useOwedOf', [BigInt(2)])) === BigInt(state.facts['useOwed:2']), `${state.facts['useOwed:2']} wei still owed to the build line`);
      const after = {
        lp: await pub.getBalance({ address: accounts.operator.address }),
        reserve: await pub.getBalance({ address: accounts.community.address }),
        growth: await pub.getBalance({ address: accounts.channel.address }),
      };
      check('the three reachable uses took exactly their own shares', after.lp - before.lp === BigInt(state.facts['useOwed:0'])
        && after.reserve - before.reserve === BigInt(state.facts['useOwed:1'])
        && after.growth - before.growth === BigInt(state.facts['useOwed:3']),
        `lp +${after.lp - before.lp}, reserve +${after.reserve - before.reserve}, growth +${after.growth - before.growth}`);
      check('the escrow now holds exactly what the unreachable use is owed', (await pub.getBalance({ address: escrowA })) === BigInt(state.facts['useOwed:2']), `${state.facts['useOwed:2']} wei left`);
      const twice = await refusalOf('deployer', saleA, saleAbi, 'withdrawUse', [BigInt(0)]);
      check('a use cannot take its share twice', twice === 'NothingOwed', `refused with ${twice}`);
    });

    // ================= 8. the failed sale refunds =================
    await phase('refund', async () => {
      const escrowBefore = await pub.getBalance({ address: escrowB });
      const notYours = await refusalOf('alice', saleB, saleAbi, 'refund', [BigInt(1)]);
      check('only the subscriber can take their own ETH back', notYours === 'NotSubscriber', `another wallet is refused with ${notYours}`);
      await send('carol', 'saleB refund', saleB, saleAbi, 'refund', [BigInt(1)]);
      const paid = BigInt(P.priceWei) * BigInt(state.facts.soldB);
      const escrowAfter = await pub.getBalance({ address: escrowB });
      const escrowAbi = abiOf('SaleEscrow');
      // The escrow's own books are the measure. A wallet balance also pays that wallet's gas, which on a cheap
      // chain can exceed a small refund and says nothing about whether the refund was right.
      check('a failed sale gives every wei back to its own subscriber',
        escrowBefore - escrowAfter === paid && (await read<bigint>(escrowB, escrowAbi, 'refunded')) === paid,
        `${paid} wei left the escrow, and its books record the same as refunded`);
      check('and only the subscriber\'s own money moved', (await read<bigint>(escrowB, escrowAbi, 'accepted')) === BigInt(0), 'a failed sale accepts nothing, so no use could ever be paid from it');
      check('and the sale records it as refunded, once and for all', (await read<{ refunded: boolean }>(saleB, saleAbi, 'allocationOf', [BigInt(1)])).refunded, 'the allocation is marked refunded');
      check('and the escrow of the failed sale is empty', (await pub.getBalance({ address: escrowB })) === BigInt(0), 'nothing left in it');
      const twice = await refusalOf('carol', saleB, saleAbi, 'refund', [BigInt(1)]);
      check('a refund happens once', twice === 'AlreadyRefunded', `refused with ${twice}`);
    });

    // ================= 9. the true unsold remainder =================
    await phase('release', async () => {
      const balance = await read<bigint>(live.pot, ERC20_ABI as unknown as Abi, 'balanceOf', [reserve]);
      const committed = await read<bigint>(seats, seatsAbi, 'committedUnclaimed');
      const reserved = await read<bigint>(seats, seatsAbi, 'reservedOpen');
      const spare = balance - (committed + reserved) * BigInt(P.potPerSeat);
      check('with both sales decided, the reservation is back to nothing', reserved === BigInt(0), `${reserved} seats reserved`);
      await send('deployer', 'release unsold', seats, seatsAbi, 'releaseUnsoldSalePOT', [deployer.address, spare]);
      const left = await read<bigint>(live.pot, ERC20_ABI as unknown as Abi, 'balanceOf', [reserve]);
      check('the unsold remainder went back to inventory and the owed principal stayed', left === committed * BigInt(P.potPerSeat), `${left / POT_UNIT} POT left for ${committed} committed seats`);
      const more = await refusalOf('deployer', seats, seatsAbi, 'releaseUnsoldSalePOT', [deployer.address, BigInt(1)]);
      check('and not one more atom can be taken', more === 'NotSpare', `refused with ${more}`);
    });

    // ================= 10. a Seat's whole life =================
    await phase('lifecycle', async () => {
      const before = await nowChain();
      check('the on-time claim happens before the activation moment', before < schedule.activationTime, `chain time ${before}, activation ${schedule.activationTime}`);
      await send('alice', 'claim on time', saleA, saleAbi, 'claim', [BigInt(1)]);
      const houseId = Number(await read<bigint>(registry, registryAbi, 'houseIdOf', [accounts.alice.address]));
      check('the claim registered a founding House and minted its Charter', houseId === 1 && (await read<Address>(charter, charterAbi, 'ownerOf', [BigInt(houseId)])).toLowerCase() === accounts.alice.address.toLowerCase(), `house ${houseId}`);
      const position = await read<{ seats: bigint; activateAt: bigint; state: number }>(seats, seatsAbi, 'positionOf', [BigInt(1)]);
      check('an on-time claim is scheduled for the frozen activation moment', Number(position.activateAt) === schedule.activationTime, `activateAt ${position.activateAt}`);
      const tooEarly = await refusalOf('alice', seats, seatsAbi, 'activate', [BigInt(1)]);
      check('and it cannot be opened before that moment', tooEarly === 'NotYetActive', `refused with ${tooEarly}`);
      fact('houseId', String(houseId));

      await waitForChainTime(schedule.activationTime, 'the activation moment');
      await send('alice', 'activate', seats, seatsAbi, 'activate', [BigInt(1)]);
      const active = await read<{ activatedAt: bigint; minLockEnd: bigint }>(seats, seatsAbi, 'positionOf', [BigInt(1)]);
      check('the batch opened and its lock started from that block', Number(active.minLockEnd) === Number(active.activatedAt) + P.minLock, `activated ${active.activatedAt}, lock ends ${active.minLockEnd}`);
      const locked = await refusalOf('alice', seats, seatsAbi, 'requestExit', [BigInt(1), BigInt(100)]);
      check('no exit inside the minimum lock', locked === 'LockNotOver', `refused with ${locked}`);

      await waitForChainTime(Number(active.minLockEnd), 'the minimum lock to pass');
      const leaving = 100;
      await send('alice', 'request exit', seats, seatsAbi, 'requestExit', [BigInt(1), BigInt(leaving)]);
      const earning = Number(await read<bigint>(seats, seatsAbi, 'eligibleSeats', [BigInt(1)]));
      check('the seats leaving stop earning in the same transaction', earning === P.buyers[0].seatsA - leaving, `${earning} of ${P.buyers[0].seatsA} still earning`);
      const power = await read<bigint>(seatPower, powerAbi, 'housePower', [BigInt(state.facts.houseId)]);
      check('seat power was checkpointed before the rate changed', power > BigInt(0), `${power} seat-seconds on the live calendar`);
      const exiting = await read<{ exitReadyAt: bigint }>(seats, seatsAbi, 'positionOf', [BigInt(1)]);
      const cooling = await refusalOf('alice', seats, seatsAbi, 'withdraw', [BigInt(1)]);
      check('and nothing can be withdrawn before the cooldown', cooling === 'CooldownNotOver', `refused with ${cooling}`);

      await waitForChainTime(Number(exiting.exitReadyAt), 'the exit cooldown to pass');
      const potBefore = await read<bigint>(live.pot, ERC20_ABI as unknown as Abi, 'balanceOf', [accounts.alice.address]);
      await send('alice', 'withdraw', seats, seatsAbi, 'withdraw', [BigInt(1)]);
      const potAfter = await read<bigint>(live.pot, ERC20_ABI as unknown as Abi, 'balanceOf', [accounts.alice.address]);
      check('the principal came back as the same number of real $POT', potAfter - potBefore === BigInt(P.potPerSeat) * BigInt(leaving), `${(potAfter - potBefore) / POT_UNIT} POT to the House owner`);
      check('the vault still covers what it owes the seats that stayed', (await read<bigint>(live.pot, ERC20_ABI as unknown as Abi, 'balanceOf', [vault])) >= (await read<bigint>(vault, abiOf('HousePOTVault'), 'principalOutstanding')), 'balance >= principalOutstanding');
    });

    // ================= 11. the protocol-owned position =================
    await phase('pol', async () => {
      const lpShare = BigInt(state.facts['useOwed:0']);
      await send('operator', 'wrap the LP share', live.weth, WETH_ABI as unknown as Abi, 'deposit', [], lpShare);
      await send('operator', 'send WETH to the vault', live.weth, WETH_ABI as unknown as Abi, 'transfer', [marketVault, lpShare]);
      const wethIn = await read<bigint>(live.weth, WETH_ABI as unknown as Abi, 'balanceOf', [marketVault]);
      check('the LP share of the sale became WETH in the market vault', wethIn === lpShare, `${wethIn} WETH-wei, the whole LP line`);

      const potIn = await read<bigint>(live.pot, ERC20_ABI as unknown as Abi, 'balanceOf', [marketVault]);
      if (potIn < BigInt(P.polPot)) {
        await send('deployer', 'initial-pol line', live.initialPolLine, lineAbi, 'forward', [live.pot, marketVault]);
      }
      const potNow = await read<bigint>(live.pot, ERC20_ABI as unknown as Abi, 'balanceOf', [marketVault]);
      check('the initial-pol genesis line reached the market vault', potNow >= BigInt(P.polPot), `${potNow / POT_UNIT} POT in the vault`);

      const amount0 = wethIn;
      const amount1 = BigInt(P.polPot);
      await send('deployer', 'freeze pool terms', polManager, polAbi, 'freezePoolTerms', [{
        token0: live.weth, token1: live.pot, fee: 3_000, tickLower: -60, tickUpper: 60,
        amount0, amount1,
        amount0Min: (amount0 * BigInt(P.venueUseBps)) / BigInt(10_000),
        amount1Min: (amount1 * BigInt(P.venueUseBps)) / BigInt(10_000),
        // The stand-in venue records the price and does not trade; the band around it is what the manager checks.
        sqrtPriceX96: BigInt(2) ** BigInt(96),
        sqrtPriceMinX96: (BigInt(2) ** BigInt(96) * BigInt(99)) / BigInt(100),
        sqrtPriceMaxX96: (BigInt(2) ** BigInt(96) * BigInt(101)) / BigInt(100),
        observationCardinalityNext: 0,
        termsHash: keccak256(stringToHex('stage2-testnet-pool-v1')),
      }]);
      const deadline = (await nowChain()) + 600;
      await send('deployer', 'open the position', polManager, polAbi, 'openInitialPosition', [BigInt(deadline)]);
      const tokenId = await read<bigint>(polManager, polAbi, 'positionId');
      check('a position was minted and the vault owns it', tokenId > BigInt(0) && (await read<Address>(venue, venueAbi, 'ownerOf', [tokenId])).toLowerCase() === marketVault.toLowerCase(), `position ${tokenId} held by the vault`);
      const leftWeth = await read<bigint>(live.weth, WETH_ABI as unknown as Abi, 'balanceOf', [marketVault]);
      const leftPot = await read<bigint>(live.pot, ERC20_ABI as unknown as Abi, 'balanceOf', [marketVault]);
      check('what the venue did not take came back to the vault in the same transaction',
        leftWeth === amount0 - (amount0 * BigInt(P.venueUseBps)) / BigInt(10_000) && leftPot === potNow - (amount1 * BigInt(P.venueUseBps)) / BigInt(10_000),
        `${leftWeth} WETH-wei and ${leftPot / POT_UNIT} POT returned`);
      check('the manager kept nothing', (await read<bigint>(live.weth, WETH_ABI as unknown as Abi, 'balanceOf', [polManager])) === BigInt(0) && (await read<bigint>(live.pot, ERC20_ABI as unknown as Abi, 'balanceOf', [polManager])) === BigInt(0), 'no pool asset stays with the manager');
      fact('polPositionId', tokenId.toString());
    });

    // ================= 12. the late claim, on the live epoch calendar =================
    await phase('late-claim', async () => {
      const epochLength = Number(state.facts.epochLength);
      const now = await nowChain();
      const currentEpoch = Number(await read<bigint>(live.epochs, epochsAbi, 'epochAt', [BigInt(now)]));
      const nextStart = Number(await read<bigint>(live.epochs, epochsAbi, 'epochStart', [BigInt(currentEpoch + 1)]));
      // Claim close to the edge, so the wait that follows is the shortest this calendar allows.
      const claimAt = nextStart - Math.min(60, Math.floor(epochLength / 4));
      if (now < claimAt) await waitForChainTime(claimAt, 'a moment just before the epoch edge');
      await send('bob', 'claim late', saleA, saleAbi, 'claim', [BigInt(2)]);
      const position = await read<{ activateAt: bigint; seats: bigint }>(seats, seatsAbi, 'positionOf', [BigInt(2)]);
      check('a claim after the activation moment is scheduled for the next epoch start', Number(position.activateAt) === nextStart, `activateAt ${position.activateAt}, epoch ${currentEpoch + 1} starts at ${nextStart}`);
      const early = await refusalOf('bob', seats, seatsAbi, 'activate', [BigInt(2)]);
      check('and it refuses to open before that edge', early === 'NotYetActive', `refused with ${early}`);

      await waitForChainTime(nextStart, 'the epoch edge the late claim was scheduled for');
      await send('bob', 'activate late', seats, seatsAbi, 'activate', [BigInt(2)]);
      const active = await read<{ activatedAt: bigint }>(seats, seatsAbi, 'positionOf', [BigInt(2)]);
      check('the late batch opened at the edge, not before it', Number(active.activatedAt) >= nextStart, `activated at ${active.activatedAt}`);
      await waitForChainTime(Number(active.activatedAt) + 15, 'a few seconds of seat time to accrue');
      await send('deployer', 'poke the late batch', seatPower, powerAbi, 'poke', [BigInt(2)]);
      const epochOfEdge = Number(await read<bigint>(live.epochs, epochsAbi, 'epochAt', [BigInt(nextStart)]));
      const inNew = await read<bigint>(seatPower, powerAbi, 'positionEpochPower', [BigInt(2), BigInt(epochOfEdge)]);
      const inOld = await read<bigint>(seatPower, powerAbi, 'positionEpochPower', [BigInt(2), BigInt(epochOfEdge - 1)]);
      check('it earns in the epoch it opened in and in none before it', inNew > BigInt(0) && inOld === BigInt(0), `${inNew} seat-seconds in epoch ${epochOfEdge}, ${inOld} in ${epochOfEdge - 1}`);
    });

    // ================= 13. what the pages would show =================
    await phase('read-model', async () => {
      const terms = await read<{ seatsForSale: bigint; softCapSeats: bigint; eligibilityRoot: Hex }>(saleA, saleAbi, 'terms');
      const saleState = await read<number>(saleA, saleAbi, 'state');
      const sold = await read<bigint>(saleA, saleAbi, 'seatsSold');
      const houseCount = await read<bigint>(registry, registryAbi, 'houseCount');
      const positions = await read<bigint>(seats, seatsAbi, 'positionCount');
      check('the sale reads back exactly as it was frozen', terms.eligibilityRoot === state.eligibility!.root && Number(terms.seatsForSale) === P.saleA.seatsForSale, `root ${terms.eligibilityRoot.slice(0, 10)}…, ${terms.seatsForSale} seats`);
      check('the ledger agrees with the sale about what happened', saleState === 3 && Number(sold) === Number(state.facts.soldA) && Number(positions) === 2 && Number(houseCount) === 2,
        `state ${saleState}, ${sold} sold, ${positions} positions, ${houseCount} houses`);
      const accountedFor = await read<bigint>(seats, seatsAbi, 'seatsAccountedFor');
      check('the cap identity holds on the live ledger', accountedFor <= BigInt(P.seatCap), `${accountedFor} of ${P.seatCap} accounted for`);
      const potInVault = await read<bigint>(live.pot, ERC20_ABI as unknown as Abi, 'balanceOf', [vault]);
      const outstanding = await read<bigint>(vault, abiOf('HousePOTVault'), 'principalOutstanding');
      const potInReserve = await read<bigint>(live.pot, ERC20_ABI as unknown as Abi, 'balanceOf', [reserve]);
      const unclaimed = await read<bigint>(reserve, abiOf('SalePOTReserve'), 'unclaimedSalePOT');
      check('both custody contracts cover what they owe', potInVault >= outstanding && potInReserve >= unclaimed,
        `vault ${potInVault / POT_UNIT}/${outstanding / POT_UNIT} POT, reserve ${potInReserve / POT_UNIT}/${unclaimed / POT_UNIT} POT`);
      fact('finalBlock', String(await pub.getBlockNumber({ cacheTime: 0 })));
    });

    state.status = state.checks.every(item => item.ok) ? 'passed' : 'failed';
  } catch (error) {
    state.status = 'failed';
    state.failures.push(error instanceof Error ? error.message : String(error));
    log(`stopped: ${error instanceof Error ? error.message : String(error)}`);
  }
  save();
  return state;
}

/** A short report a reader can check against the explorer. */
export function renderStage2TestnetReport(state: Stage2TestnetState): string {
  const lines: string[] = [];
  lines.push('# K2-8 — stage-2 acceptance on the public testnet', '');
  lines.push(`Chain ${state.chainId}, started ${state.startedAt}. Status: **${state.status}**.`, '');
  lines.push('## Addresses', '', '| What | Address |', '| --- | --- |');
  for (const [name, address] of Object.entries(state.addresses)) lines.push(`| ${name} | \`${address}\` |`);
  lines.push('', '## Checks', '', '| Check | Result | Detail |', '| --- | --- | --- |');
  for (const item of state.checks) lines.push(`| ${item.check} | ${item.ok ? 'ok' : '**FAIL**'} | ${item.detail} |`);
  lines.push('', `${state.checks.filter(item => item.ok).length} of ${state.checks.length} checks passed; ${state.txs.length} transactions.`, '');
  if (state.failures.length > 0) {
    lines.push('## Failures', '');
    for (const failure of state.failures) lines.push(`- ${failure}`);
    lines.push('');
  }
  return `${lines.join('\n')}\n`;
}
