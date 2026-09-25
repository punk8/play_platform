import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { encodeAbiParameters, keccak256 } from 'viem';
import { checkGenesisTable, genesisTableHash, renderGenesisCheck, simulatorParameters } from './platform-sim/genesis-table.ts';
import { runSimulation, renderMarkdown } from './platform-sim/report.ts';

const read = name => JSON.parse(readFileSync(fileURLToPath(new URL(`../verification/${name}`, import.meta.url)), 'utf8'));
const draftA = read('pot-genesis-table.draft.json');
const draftB = read('pot-genesis-table.alternative.json');
const base = read('platform-simulator.example.json');
const POT = 10n ** 18n;
const clone = value => JSON.parse(JSON.stringify(value));

test('GT01 plan A (decided) balances to the genesis supply and passes every check with the derived figures', () => {
  const check = checkGenesisTable(draftA);
  assert.equal(check.ok, true, JSON.stringify(check.checks.filter(c => !c.ok)));
  assert.equal(check.balance, 'balanced');
  assert.equal(check.genesisAtoms, (8_000_000n * POT).toString());
  assert.equal(check.bondRoomAtoms, (2_000_000n * POT).toString());
  assert.equal(check.bondRoomOfGenesisBps, '2500');
  assert.equal(check.bondRoomOfMaxBps, '2000');
  assert.equal(check.lines.reduce((sum, line) => sum + BigInt(line.shareBps), 0n), 10000n, 'shares add up to 100%');
  assert.deepEqual(check.lines.map(line => [line.id, line.shareBps]), [['sale-principal', '1875'], ['initial-pol', '625'], ['reward-reserve', '3125'], ['team', '1875'], ['ecosystem', '1250'], ['protocol-inventory', '1250']]);
  assert.equal(check.monthlyCapAtoms, (160_000n * POT).toString());
  assert.equal(check.appBucketMonthsAtCap, '9');
  assert.equal(check.launchAppEpochsCovered, '10');
  assert.equal(check.seat.salePrincipalAtoms, (1_500_000n * POT).toString());
  assert.ok(Object.isFrozen(check) && Object.isFrozen(check.lines));
  const markdown = renderGenesisCheck(check);
  assert.match(markdown, /Genesis supply: 8,000,000 POT; max supply \(effective\): 10,000,000; bond room: 2,000,000 \(25.00% of genesis, 20.00% of the maximum\)/);
  assert.match(markdown, /\| Reward reserve \| 2,500,000 \| 31.25% \| RewardReserve/);
  assert.doesNotMatch(markdown, /\p{Script=Han}/u);
  assert.equal(renderGenesisCheck(check), markdown, 'deterministic');
});

test('GT02 draft B (the inherited ten million) also balances, with the non-circulating inventory as its own line', () => {
  const check = checkGenesisTable(draftB);
  assert.equal(check.ok, true, JSON.stringify(check.checks.filter(c => !c.ok)));
  assert.equal(check.genesisAtoms, (10_000_000n * POT).toString());
  assert.equal(check.monthlyCapAtoms, (200_000n * POT).toString());
  assert.equal(check.appBucketMonthsAtCap, '7');
  assert.equal(check.lines.at(-1).id, 'supply-discipline-inventory');
  assert.equal(check.lines.at(-1).shareBps, '2000');
});

test('GT03 broken tables fail the right check', () => {
  const failing = (mutate, name) => {
    const draft = clone(draftA);
    mutate(draft);
    const check = checkGenesisTable(draft);
    assert.equal(check.ok, false);
    const failed = check.checks.filter(c => !c.ok).map(c => c.name);
    assert.ok(failed.some(entry => entry.includes(name)), `${name}: ${failed.join(' | ')}`);
    return check;
  };
  const over = failing(d => { d.lines[5].amount = '1000001'; }, 'every minted POT has a line');
  assert.equal(over.balance, 'over-allocated');
  assert.equal(over.checks[0].ok, false, 'over-allocation also breaks the coverage inequality');
  const under = failing(d => { d.lines[5].amount = '999999'; }, 'every minted POT has a line');
  assert.equal(under.balance, 'unallocated');
  assert.equal(under.differenceAtoms, POT.toString());
  assert.equal(under.checks[0].ok, true, 'the coverage inequality still holds when under-allocated');
  failing(d => { d.lines[2].buckets.App = '1500001'; }, 'four controller buckets');
  failing(d => { d.maxSupplyEffective = '7999999'; }, 'max supply effective');
  failing(d => { d.seat.genesisSeats = 1501; }, 'covers N_genesis x K');
  failing(d => { d.lines[1].id = 'initial-liquidity'; }, 'initial LP POT is its own line');
  failing(d => { d.lines[2].buckets.App = '900000'; d.lines[2].buckets.Stake = '1100000'; }, 'App bucket lasts');
  failing(d => { d.pol.launchDeadlineEpochs = 11; }, 'LaunchApp bucket covers its deadline');
  failing(d => { d.lines[3].vesting.cliffEpochs = 0; }, 'vesting lines have a cliff');
  failing(d => { d.seat.seatCap = 1499; }, 'seat cap covers');
  failing(d => { d.pol.appPerEpoch = '160001'; }, 'App budget per epoch stays under');
});

test('GT04 the table hash is keccak256(abi.encode(Line[])), exactly what the POTToken constructor checks', () => {
  const check = checkGenesisTable(draftA);
  const addresses = {
    SalePOTReserve: '0x0000000000000000000000000000000000000a01', MarketLiquidityVault: '0x0000000000000000000000000000000000000a02', RewardReserve: '0x0000000000000000000000000000000000000a03',
    TeamVesting: '0x0000000000000000000000000000000000000a04', EcosystemVesting: '0x0000000000000000000000000000000000000a05', TreasuryVault: '0x0000000000000000000000000000000000000a06',
  };
  const table = genesisTableHash(check, addresses);
  assert.equal(table.lines.length, 6);
  assert.deepEqual(table.lines[2], { to: addresses.RewardReserve, amount: (2_500_000n * POT).toString() });
  const expected = keccak256(encodeAbiParameters([{ type: 'tuple[]', components: [{ name: 'to', type: 'address' }, { name: 'amount', type: 'uint256' }] }], [table.lines.map(line => ({ to: line.to, amount: BigInt(line.amount) }))]));
  assert.equal(table.tableHash, expected);
  assert.equal(table.lines.reduce((sum, line) => sum + BigInt(line.amount), 0n), 8_000_000n * POT);
  assert.throws(() => genesisTableHash(check, { ...addresses, TreasuryVault: undefined }), error => error.name === 'PlatformSimulatorError' && error.code === 'INVALID_SIMULATOR_INPUT');
  const other = genesisTableHash(check, { ...addresses, TeamVesting: '0x0000000000000000000000000000000000000a07' });
  assert.notEqual(other.tableHash, table.tableHash);
});

test('GT05 the draft drives the K0-3 simulator: coverage is exact for the genesis seats, the pool ETH follows the sale terms', () => {
  const check = checkGenesisTable(draftA);
  const parameters = simulatorParameters(check, base);
  assert.equal(parameters.status, 'illustrative');
  assert.equal(parameters.genesis.rewardReserve.polAtoms, (1_700_000n * POT).toString(), 'App + LaunchApp buckets');
  assert.equal(parameters.genesis.teamAllocationAtoms, (2_500_000n * POT).toString(), 'team + ecosystem');
  assert.equal(parameters.genesis.protocolInventoryAtoms, (1_000_000n * POT).toString());
  assert.equal(parameters.unlock.lpEthWei, (1485n * 10n ** 17n).toString(), '0.3 ETH x 1,500 seats x 33% = 148.5 ETH');
  assert.equal(parameters.unlock.otherUnlocks.length, 24);
  assert.equal(parameters.unlock.otherUnlocks.reduce((sum, item) => sum + BigInt(item.atoms), 0n), 1_000_000n * POT);
  assert.equal(parameters.unlock.otherUnlocks[0].epoch, 4);
  assert.deepEqual(parameters.unlock.cohorts.map(c => [c.activationEpoch, c.seats]), [[1, 1500], [4, 875]]);
  assert.equal(parameters.pol.play.playPriceScaled, '24875', 'the PLAY price is rescaled to the draft price scale');
  const report = runSimulation(parameters);
  const genesisRows = report.genesis.rows;
  assert.equal(genesisRows[0].covered, true);
  assert.equal(genesisRows[0].slackAtoms, '0', 'exactly covered at N_genesis');
  assert.equal(genesisRows[1].covered, false, 'the stress row (every capped seat at genesis) is not covered by this table');
  assert.equal(genesisRows[0].polBudgetEpochsAtCap, '10');
  assert.match(renderMarkdown(report), /^# Playpot platform economic simulation/);
  assert.deepEqual(runSimulation(parameters), report, 'deterministic');
});

test('GT06 malformed drafts are rejected without echoing them, and the CLI exits 1 on a failing table', () => {
  const secret = 'SECRET-MARKER';
  const bad = [
    d => { d.extra = secret; },
    d => { d.token.decimals = 37; },
    d => { d.lines[0].amount = '-1'; },
    d => { d.lines[0].amount = '0'; },
    d => { d.lines[2].buckets.Pool = '1'; },
    d => { d.lines[0].id = 'sale-principal'; d.lines[1].id = 'sale-principal'; },
    d => { d.sale.useOfFundsBps.lp = 3400; },
    d => { d.designVersion = 'other'; },
  ];
  for (const mutate of bad) {
    const draft = clone(draftA);
    mutate(draft);
    let caught;
    try { checkGenesisTable(draft); } catch (error) { caught = error; }
    assert.ok(caught && caught.name === 'PlatformSimulatorError', `expected rejection: ${mutate}`);
    assert.ok(!caught.message.includes(secret));
  }
  const cli = fileURLToPath(new URL('../verification/check-genesis-table.ts', import.meta.url));
  const tsx = fileURLToPath(new URL('../node_modules/.bin/tsx', import.meta.url));
  const ok = spawnSync(tsx, [cli, fileURLToPath(new URL('../verification/pot-genesis-table.draft.json', import.meta.url))], { encoding: 'utf8' });
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /every check passes/);
  const usage = spawnSync(tsx, [cli], { encoding: 'utf8' });
  assert.equal(usage.status, 2);
  const broken = spawnSync(tsx, [cli, fileURLToPath(new URL('./genesis-table.test.mjs', import.meta.url))], { encoding: 'utf8' });
  assert.equal(broken.status, 1);
  assert.equal(broken.stderr, 'The draft could not be checked.\n');
});
