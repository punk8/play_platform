import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { decidePlayStep, PlayJobError } from '../src/adapters/platform-operator/play.ts';
import { epochWindow, runEpochStep } from '../src/adapters/platform-operator/epoch.ts';
import { acquireLock, describeError, runLoop } from '../src/adapters/platform-operator/runner.ts';
import { ContractFunctionExecutionError, ContractFunctionRevertedError, encodeErrorResult, parseAbi } from 'viem';
import { buildJobs, checkKeysDiffer, checkOperatorFile, OperatorConfigError } from '../src/adapters/platform-operator/config.ts';
import { epochDeps, isContractRefusal, publishLeavesToFile, withReadFloor } from '../src/adapters/platform-operator/chain.ts';

const round = (roundId, draw, phase, extra = {}) => ({ roundId, draw, phase, tallied: 0, purchases: 3, delivered: 0, wallets: 2, endsAt: 1_000 * roundId, priced: null, ...extra });

test('OP01 PLAY: each round is its own branch; locked is enough, and a round nobody played needs no price', () => {
  const base = { seasonOpen: true, now: 100_000, price: { kind: 'fixed', priceScaled: '50000000000000000' }, batch: 50, waiting: [] };
  assert.equal(decidePlayStep({ ...base, seasonOpen: false, rounds: [] }).kind, 'none');
  assert.equal(decidePlayStep({ ...base, rounds: [round(1, 'open', 'none')] }).why, 'round 1 is not locked yet');
  // Locked is enough: the draw is the cash branch's, and PLAY does not wait for it (v1.3 page 13, PLAY-01).
  assert.deepEqual(decidePlayStep({ ...base, rounds: [round(1, 'frozen', 'none')] }), { kind: 'tally', roundId: 1, max: 50, why: 'round 1 has 3 purchases left to tally' });
  assert.equal(decidePlayStep({ ...base, rounds: [round(1, 'frozen', 'tallying', { tallied: 3 })] }).kind, 'open');
  const unpriced = decidePlayStep({ ...base, price: { kind: 'none' }, rounds: [round(1, 'settled', 'tallying', { tallied: 3 })] });
  assert.equal(unpriced.kind, 'none');
  assert.match(unpriced.why, /none is configured/);
  assert.equal(decidePlayStep({ ...base, rounds: [round(1, 'settled', 'delivering', { tallied: 3, delivered: 1 })] }).kind, 'deliver');
  // DRAW-01: a round nobody played confirms at zero with no price at all, so its cap cannot be held by a missing one.
  const empty = decidePlayStep({ ...base, price: { kind: 'none' }, rounds: [round(1, 'empty', 'tallying', { purchases: 0, wallets: 0 })] });
  assert.deepEqual([empty.kind, empty.roundId], ['confirm-empty', 1]);
  // ISOLATE-01: an earlier round that waits holds nothing up.
  const past = decidePlayStep({ ...base, price: { kind: 'none' }, rounds: [round(1, 'settled', 'tallying', { tallied: 3 }), round(2, 'frozen', 'none')] });
  assert.deepEqual([past.kind, past.roundId], ['tally', 2]);
  // Earlier rounds still go first when both can move.
  const next = decidePlayStep({ ...base, rounds: [round(2, 'settled', 'none'), round(1, 'settled', 'delivering', { delivered: 2 })] });
  assert.deepEqual([next.kind, next.roundId], ['confirm', 1]);
  // A step a contract refused waits its retry, and the next round goes.
  const retry = decidePlayStep({ ...base, waiting: ['1:confirm'], rounds: [round(1, 'settled', 'delivering', { delivered: 2 }), round(2, 'settled', 'none')] });
  assert.deepEqual([retry.kind, retry.roundId], ['tally', 2]);
  assert.match(decidePlayStep({ ...base, waiting: ['1:confirm'], rounds: [round(1, 'settled', 'delivering', { delivered: 2 })] }).why, /waits its retry/);
  assert.equal(decidePlayStep({ ...base, rounds: [round(1, 'settled', 'confirmed')] }).why, 'every ended round of the season is confirmed');
  assert.equal(decidePlayStep({ ...base, rounds: [] }).why, 'no round of the season has ended');
  const many = decidePlayStep({ ...base, price: { kind: 'none' }, rounds: [1, 2, 3, 4, 5].map(id => round(id, 'open', 'none')) });
  assert.match(many.why, /and 2 more$/, 'a long list of waiting rounds is summarised');
  assert.throws(() => decidePlayStep({ ...base, rounds: [round(91, 'settled', 'none')] }), PlayJobError);
  assert.throws(() => decidePlayStep({ ...base, batch: 0, rounds: [] }), PlayJobError);
  assert.throws(() => decidePlayStep({ ...base, rounds: [round(1, 'settled', 'open')] }), /never sets/);
  assert.throws(() => decidePlayStep({ ...base, price: { kind: 'fixed', priceScaled: '0' }, rounds: [] }), /positive integer/);
  assert.throws(() => decidePlayStep({ ...base, price: { kind: 'pot-oracle' }, rounds: [] }), /none, fixed or adapter/);
  assert.throws(() => decidePlayStep({ ...base, now: -1, rounds: [] }), /chain time/);
  assert.throws(() => decidePlayStep({ ...base, waiting: [1], rounds: [] }), /list of names/);
  assert.throws(() => decidePlayStep({ ...base, rounds: [round(1, 'drawn', 'none')] }), /does not know/);
});

test('OP16 PLAY with the adapter: a price is taken first, as soon as a round somebody played has ended, and opened with no key', () => {
  const base = { seasonOpen: true, now: 100_000, price: { kind: 'adapter' }, batch: 50, waiting: [] };
  const r = (id, draw, phase, extra = {}) => round(id, draw, phase, { endsAt: 90_000 + id, priced: false, ...extra });
  // Ended and not yet locked: the price is taken anyway, while the pool still remembers the window.
  assert.deepEqual(decidePlayStep({ ...base, rounds: [r(1, 'open', 'none')] }), { kind: 'record', roundId: 1, why: 'round 1 has ended: its price is taken from its own window' });
  // A price due anywhere comes before any other step.
  const first = decidePlayStep({ ...base, rounds: [r(1, 'settled', 'delivering', { priced: true, delivered: 1 }), r(2, 'frozen', 'none')] });
  assert.deepEqual([first.kind, first.roundId], ['record', 2]);
  // Not before the round has ended: its last second is still the round's.
  assert.equal(decidePlayStep({ ...base, rounds: [r(1, 'open', 'none', { endsAt: 100_000 })] }).kind, 'none');
  // A round nobody played is never priced; it tallies and confirms at zero.
  const empty = decidePlayStep({ ...base, rounds: [r(1, 'empty', 'none', { purchases: 0, wallets: 0 })] });
  assert.deepEqual([empty.kind, empty.roundId], ['tally', 1]);
  assert.equal(decidePlayStep({ ...base, rounds: [r(1, 'frozen', 'tallying', { tallied: 3, priced: true })] }).kind, 'open-priced');
  // A refused price waits its retry; the round meanwhile waits for its snapshot, and the next round goes on.
  const refused = decidePlayStep({ ...base, waiting: ['1:record'], rounds: [r(1, 'frozen', 'tallying', { tallied: 3 }), r(2, 'frozen', 'none', { priced: true })] });
  assert.deepEqual([refused.kind, refused.roundId], ['tally', 2]);
  const alone = decidePlayStep({ ...base, waiting: ['1:record'], rounds: [r(1, 'frozen', 'tallying', { tallied: 3 })] });
  assert.equal(alone.kind, 'none');
  assert.match(alone.why, /price was refused and waits its retry; round 1 is tallied and waits for its price snapshot/);
  // Whether a round is priced is known exactly when the adapter prices rounds.
  assert.throws(() => decidePlayStep({ ...base, rounds: [r(1, 'frozen', 'none', { priced: null })] }), PlayJobError);
  assert.throws(() => decidePlayStep({ ...base, price: { kind: 'none' }, rounds: [r(1, 'frozen', 'none')] }), PlayJobError);
});

/** A chain and a state directory in memory, driven the way the epoch job drives the real ones. */
function fakeEpochWorld({ proposals = 2, paused = false, contributions = true, scheduleTranches = 1 } = {}) {
  const world = {
    chainTime: 1_000 + 600 + 30, t0: 1_000, length: 600, currentEpoch: 2, checkpointed: false, scheduleTranches,
    rootCount: 4, ledgerVersion: 10, active: new Map(), records: new Map(), sent: [], leaves: null, confirmFile: null,
  };
  const facts = {
    fromBlock: 10, toBlock: 20, distributor: '0x00000000000000000000000000000000000000d1', pot: '0x00000000000000000000000000000000000000d2',
    contributions: contributions ? [{ txHash: '0x' + 'ab'.repeat(32), amountAtoms: '18000000', epochId: 1, protocolId: 1 }] : [],
    tickets: [{ roundId: 1, buyer: '0x00000000000000000000000000000000000000a1', amountAtoms: '20000000' }, { roundId: 1, buyer: '0x00000000000000000000000000000000000000a2', amountAtoms: '40000000' }],
    history: {}, appAvailableAtoms: (160_000n * 10n ** 18n).toString(), launchBudgetLeftAtoms: (200_000n * 10n ** 18n).toString(),
    get rootCount() { return world.rootCount; }, get ledgerVersion() { return world.ledgerVersion; },
  };
  const deps = {
    chainTime: async () => world.chainTime,
    calendar: async () => ({ t0: world.t0, length: world.length, currentEpoch: world.currentEpoch }),
    monthCheckpointed: async () => world.checkpointed,
    scheduleTranches: async scheduleId => (scheduleId === 1 ? world.scheduleTranches : 0),
    checkpoint: async () => { world.checkpointed = true; world.sent.push('checkpoint'); return '0xc0'; },
    facts: async () => ({ ...facts, rootCount: world.rootCount, ledgerVersion: world.ledgerVersion }),
    prices: async () => (paused ? { marketReferencePriceScaled: null, marketBlock: null, navScaled: '20000', navBlock: 20 } : { marketReferencePriceScaled: '10000', marketBlock: 20, navScaled: '20000', navBlock: 20 }),
    activeRoot: async (protocolId, epochId, bucket) => world.active.get(`${protocolId}/${epochId}/${bucket}`) ?? 0,
    live: async () => ({ rootCount: world.rootCount, ledgerVersion: world.ledgerVersion }),
    propose: async input => {
      world.rootCount += 1; world.ledgerVersion += 1;
      world.active.set(`${input.protocolId}/${input.epochId}/${input.bucket}`, input.rootId);
      world.sent.push(`propose ${input.rootId}`);
      return `0x${String(input.rootId).padStart(2, '0')}`;
    },
    publishLeaves: async leaves => { world.leaves = leaves; },
    writeConfirmFile: async (_epoch, rootIds) => { world.confirmFile = rootIds; return '/tmp/confirm.json'; },
    load: async epochId => (world.records.has(epochId) ? structuredClone(world.records.get(epochId)) : null),
    save: async record => { world.records.set(record.epochId, structuredClone(record)); },
    lastDone: async () => {
      let last = 0;
      while (['published', 'paused', 'empty'].includes(world.records.get(last + 1)?.status)) last += 1;
      return last;
    },
  };
  void proposals;
  return { world, deps };
}

const policy = {
  chainId: 31337,
  protocols: [{ protocolId: 1, label: 'dailypot', affiliated: true, userShareBps: 7000, operator: '0x00000000000000000000000000000000000000b0' }],
  scheduleId: 1, tranchesBps: [10000], rightsVersion: 'dailypot-user-rules-v1', eligibilityVersion: 'pol-eligibility-v1',
  units: { potUnit: (10n ** 18n).toString(), stablecoinUnit: '1000000', priceScale: '1000000' },
  caps: { marketCapBps: 5000, navCapBps: 2500, singleDappCapBps: 2500, affiliatedCapBps: 2000 },
  launchApp: { protocolId: 1, perEpochAtoms: (20_000n * 10n ** 18n).toString(), deadlineEpoch: 6 },
  maxAgeBlocks: 100000, graceSeconds: 20,
};

test('OP02 an epoch goes checkpoint, build, one proposal per step, publish, confirm file — then it is done', async () => {
  const { world, deps } = fakeEpochWorld();
  const actions = [];
  for (let i = 0; i < 12; i++) {
    const step = await runEpochStep(policy, deps);
    actions.push(step.action);
    if (step.action === 'none') break;
  }
  const built = world.records.get(1);
  const roots = built.engine.proposals.length;
  assert.ok(roots >= 1, 'the fixture produces at least one root');
  assert.deepEqual(actions, ['checkpoint', 'build', ...Array(roots).fill('propose'), 'publish', 'publish', 'none']);
  assert.equal(built.status, 'published');
  assert.deepEqual(world.confirmFile, built.proposals.map(p => p.rootId));
  assert.ok(world.leaves.length > 0 && world.leaves.every(leaf => leaf.proof && leaf.rootId >= 5), 'every leaf carries its proof and a root id after the existing four');
  assert.equal(world.sent.filter(s => s.startsWith('propose')).length, roots, 'each root proposed exactly once');
});

test('OP03 a pause and an empty epoch are recorded with their reason and nothing is proposed', async () => {
  for (const [options, status, reason] of [[{ paused: true }, 'paused', /market-price-unavailable/], [{ contributions: false }, 'empty', /no contribution/]]) {
    const { world, deps } = fakeEpochWorld(options);
    await runEpochStep(policy, deps); // checkpoint
    const step = await runEpochStep(policy, deps);
    assert.equal(step.action, status);
    assert.match(world.records.get(1).reason, reason);
    assert.equal(world.sent.filter(s => s.startsWith('propose')).length, 0);
    assert.equal((await runEpochStep(policy, deps)).action, 'none', 'and the job moves past it');
  }
});

test('OP04 a crash after a proposal is sent is resumed from the chain, and a moved ledger is rebuilt only before the first root', async () => {
  const { world, deps } = fakeEpochWorld();
  await runEpochStep(policy, deps); // checkpoint
  await runEpochStep(policy, deps); // build
  const record = world.records.get(1);
  const first = record.engine.proposals[0];
  // The proposal reached the chain but the record was never saved.
  world.active.set(`${first.protocolId}/${first.epochId}/${first.bucket}`, first.rootId);
  world.rootCount += 1; world.ledgerVersion += 1;
  const resumed = await runEpochStep(policy, deps);
  assert.equal(resumed.action, 'propose');
  assert.match(resumed.line, /already on chain/);
  assert.equal(world.sent.filter(s => s.startsWith('propose')).length, 0, 'nothing was sent twice');

  const fresh = fakeEpochWorld();
  await runEpochStep(policy, fresh.deps);
  await runEpochStep(policy, fresh.deps);
  fresh.world.ledgerVersion += 3; // a cash commitment landed before any root of this epoch
  assert.match((await runEpochStep(policy, fresh.deps)).line, /ledger moved/);
  assert.equal(fresh.world.records.get(1).snapshot, null);
  assert.equal((await runEpochStep(policy, fresh.deps)).action, 'build', 'rebuilt from the ledger as it is');
  assert.equal(fresh.world.records.get(1).snapshot.ledgerVersion, 13);
});

test('OP05 the epoch job waits for the epoch to close and for the grace period, on the chain clock', async () => {
  const { world, deps } = fakeEpochWorld();
  world.currentEpoch = 1;
  assert.match((await runEpochStep(policy, deps)).line, /still running/);
  world.currentEpoch = 2;
  world.chainTime = 1_000 + 600 + 5;
  assert.match((await runEpochStep(policy, deps)).line, /waiting 20s/);
  assert.deepEqual(epochWindow(1_000, 600, 2), { start: 1_600, end: 2_200 });
  assert.throws(() => epochWindow(1_000, 600, 0));
});

test('OP06 the loop keeps going when a job fails, alerts once after three failures and once on recovery', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'operator-'));
  let calls = 0;
  const alerts = [];
  const flaky = { name: 'flaky', step: async () => { calls += 1; if (calls <= 4) throw new Error(`boom ${calls}`); return { line: 'fine', acted: false }; } };
  let acted = 0;
  const busy = { name: 'busy', step: async () => { acted += 1; return { line: `step ${acted}`, acted: acted < 3 }; } };
  let cycles = 0;
  await runLoop([flaky, busy], { stateDir: dir, intervalSeconds: 0, maxStepsPerCycle: 10, alertAfter: 3, log: () => undefined, alert: async m => { alerts.push(m); }, stopped: () => cycles >= 6, sleep: async () => { cycles += 1; } });
  assert.equal(alerts.length, 2);
  assert.match(alerts[0], /flaky has failed 3 times in a row: boom 3/);
  assert.match(alerts[1], /flaky recovered/);
  assert.ok(acted >= 3, 'a job that acts is stepped again within the cycle');
  const health = JSON.parse(readFileSync(path.join(dir, 'health.json'), 'utf8'));
  assert.equal(health.jobs.flaky.consecutiveFailures, 0);
  assert.match(health.jobs.flaky.lastError, /boom 4/);
});

test('OP07 one operator per state directory; a dead one\'s lock is taken over', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'operator-'));
  const release = acquireLock(dir);
  assert.throws(() => acquireLock(dir), /another operator/);
  release();
  const again = acquireLock(dir);
  again();
});

test('OP08 the configuration names keys, never holds them, and refuses a price nobody decided', () => {
  const file = {
    rpcUrl: 'http://127.0.0.1:8545', manifest: 'manifest.json', artifacts: '../x402/out', stateDir: 'state', intervalSeconds: 20, alertAfter: 3,
    keys: { operator: 'OPERATOR_KEY', publisher: 'PUBLISHER_KEY', playPrice: 'PLAY_PRICE_KEY' },
    jobs: {
      dailypot: { enabled: true, lookBack: 7, protocolId: 1 },
      beacon: { enabled: true, relays: ['https://api.drand.sh'], relayTimeoutMs: 10000, lookBack: 7 },
      play: { enabled: true, batch: 100, price: { kind: 'none' } },
      epochRewards: { enabled: true, logChunk: 5000, market: { kind: 'none' }, nav: { kind: 'none' }, policy: { ...policy, chainId: undefined }, publish: { kind: 'postgres', databaseUrlEnv: 'DATABASE_URL' } },
      indexer: { enabled: false, url: '', secretEnv: 'PLATFORM_INDEXER_SECRET' },
    },
    alerts: { webhookEnv: null },
  };
  assert.doesNotThrow(() => checkOperatorFile(file));
  assert.throws(() => checkOperatorFile({ ...file, keys: { ...file.keys, operator: '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80' } }), /environment variable/, 'a key pasted into the file is refused');
  assert.throws(() => checkOperatorFile({ ...file, keys: { ...file.keys, publisher: 'OPERATOR_KEY' } }), /must be different keys/);
  const fixedWithoutEvidence = { ...file, jobs: { ...file.jobs, play: { ...file.jobs.play, price: { kind: 'fixed', priceScaled: '5', evidenceHash: '0x' + '00'.repeat(32) } } } };
  assert.throws(() => checkOperatorFile(fixedWithoutEvidence), OperatorConfigError);
  assert.throws(() => checkOperatorFile({ ...file, intervalSeconds: 1 }), /at least 5/);
  // A provider's endpoint carries its key, so the file may name the variable that holds it instead.
  const { rpcUrl, ...withoutRpc } = file;
  assert.equal(rpcUrl, 'http://127.0.0.1:8545');
  assert.doesNotThrow(() => checkOperatorFile({ ...withoutRpc, rpcUrlEnv: 'MAINNET_RPC_URL' }));
  assert.throws(() => checkOperatorFile({ ...file, rpcUrlEnv: 'MAINNET_RPC_URL' }), /rpcUrl or rpcUrlEnv, not both/);
  assert.throws(() => checkOperatorFile(withoutRpc), /rpcUrl \(or rpcUrlEnv\) is required/);
  assert.throws(() => checkOperatorFile({ ...withoutRpc, rpcUrlEnv: 'https://rpc.example/key' }), /must name an environment variable/);
  // The vesting split is a decision the file states; there is no default to fall back on.
  const withSplit = split => ({ ...file, jobs: { ...file.jobs, epochRewards: { ...file.jobs.epochRewards, policy: { ...file.jobs.epochRewards.policy, tranchesBps: split } } } });
  assert.doesNotThrow(() => checkOperatorFile(withSplit([5000, 2500, 2500])));
  for (const bad of [undefined, [], [5000, 2500], [0, 10000], [5000, 2500, 2500.5], Array(17).fill(1).concat([10000 - 17])]) {
    assert.throws(() => checkOperatorFile(withSplit(bad)), /tranchesBps must be one to sixteen positive shares adding up to 10000/);
  }
});

test('OP17 a PLAY price is none, fixed or the adapter; a POT price is refused for PLAY, and the main network refuses a fixed one', () => {
  const file = {
    rpcUrl: 'http://127.0.0.1:8545', manifest: 'manifest.json', artifacts: '../x402/out', stateDir: 'state', intervalSeconds: 20, alertAfter: 3,
    keys: { operator: 'OPERATOR_KEY', publisher: 'PUBLISHER_KEY' },
    jobs: {
      dailypot: { enabled: false, lookBack: 7, protocolId: 1 },
      beacon: { enabled: false, relays: [], relayTimeoutMs: 10000, lookBack: 7 },
      play: { enabled: true, batch: 50, price: { kind: 'adapter' }, retrySeconds: 3600 },
      epochRewards: { enabled: false, logChunk: 5000, market: { kind: 'none' }, nav: { kind: 'none' }, policy: {}, publish: { kind: 'file', path: 'x' } },
      indexer: { enabled: false, url: '', secretEnv: 'X' },
    },
    alerts: { webhookEnv: null },
  };
  const withPlay = (play, keys = file.keys) => ({ ...file, keys, jobs: { ...file.jobs, play: { ...file.jobs.play, ...play } } });
  assert.doesNotThrow(() => checkOperatorFile(file), 'the adapter needs no key: every step is open to anyone');
  assert.throws(() => checkOperatorFile(withPlay({ price: { kind: 'adapter', pool: '0x01' } })), /the adapter takes nothing else/);
  assert.throws(() => checkOperatorFile(withPlay({ price: { kind: 'pot-oracle', windowSeconds: 1800, scaleDivisor: '1' } })), /prices \$POT, not \$PLAY/);
  assert.throws(() => checkOperatorFile(withPlay({ price: { kind: 'nav-registry', maxAgeSeconds: 60, scaleDivisor: '1' } })), /prices \$POT, not \$PLAY/);
  assert.throws(() => checkOperatorFile(withPlay({ price: { kind: 'guess' } })), /must be none, fixed/);
  const fixed = { kind: 'fixed', priceScaled: '50000000000000000', evidenceHash: '0x' + '11'.repeat(32) };
  assert.throws(() => checkOperatorFile(withPlay({ price: fixed })), /keys\.playPrice must name an environment variable when the PLAY price is fixed/);
  assert.doesNotThrow(() => checkOperatorFile(withPlay({ price: fixed }, { ...file.keys, playPrice: 'PLAY_PRICE_KEY' })));
  assert.throws(() => checkOperatorFile(withPlay({}, { ...file.keys, playPrice: 'play-price' })), /keys\.playPrice must name an environment variable/);
  assert.throws(() => checkOperatorFile(withPlay({ retrySeconds: 0 })), /retrySeconds must be a positive number/);
  assert.throws(() => checkOperatorFile(withPlay({ batch: 0 })), /batch must be a positive integer/);

  // Building the jobs knows the chain: the main network refuses a fixed price, and the adapter must be deployed.
  const dir = mkdtempSync(path.join(os.tmpdir(), 'op17-'));
  const manifest = (chainId, addresses) => {
    writeFileSync(path.join(dir, `m${chainId}.json`), JSON.stringify({ chainId, addresses, firstBlock: 0 }));
    return `m${chainId}.json`;
  };
  const fixedFile = { ...withPlay({ price: fixed }, { ...file.keys, playPrice: 'PLAY_PRICE_KEY' }), manifest: manifest(4663, {}) };
  assert.throws(() => buildJobs(fixedFile, dir), /a fixed PLAY price is refused on the main network/);
  assert.doesNotThrow(() => buildJobs({ ...fixedFile, manifest: manifest(46630, {}) }, dir), 'a test network with no PLAY market may');
  assert.throws(() => buildJobs({ ...file, manifest: manifest(4663, {}) }, dir), /names no playPriceAdapter/);
  assert.doesNotThrow(() => buildJobs({ ...file, manifest: manifest(4663, { playPriceAdapter: '0x' + '0a'.repeat(20) }) }, dir));
});

test('OP09 the split has to match the schedule on chain before a root exists; a 50/25/25 epoch publishes a leaf per tranche', async () => {
  // A split the chain's schedule cannot pay: refused before anything is read, built or saved.
  const split = { ...policy, tranchesBps: [5000, 2500, 2500] };
  const mismatch = fakeEpochWorld();
  await runEpochStep(split, mismatch.deps); // checkpoint
  await assert.rejects(runEpochStep(split, mismatch.deps), /schedule 1 has 1 tranche\(s\) on chain and the policy splits into 3/);
  await assert.rejects(runEpochStep({ ...split, scheduleId: 2 }, mismatch.deps), /schedule 2 is not registered/);
  assert.equal(mismatch.world.records.size, 0, 'no record, no snapshot, no root');

  // The same epoch on a three-tranche schedule: one allocation id, three leaves, the same total.
  const single = fakeEpochWorld();
  const vesting = fakeEpochWorld({ scheduleTranches: 3 });
  for (const [config, deps] of [[policy, single.deps], [split, vesting.deps]]) {
    for (let i = 0; i < 12; i++) if ((await runEpochStep(config, deps)).action === 'none') break;
  }
  const once = single.world.records.get(1).engine;
  const thrice = vesting.world.records.get(1).engine;
  assert.equal(vesting.world.records.get(1).snapshot.engineVersion, 'pol-engine-v2');
  assert.deepEqual(vesting.world.records.get(1).snapshot.tranchesBps, [5000, 2500, 2500]);
  assert.deepEqual(thrice.proposals.map(p => p.total), once.proposals.map(p => p.total), 'the split changes when, not how much');
  const tranchesOf = new Map();
  for (const leaf of vesting.world.leaves) {
    const key = `${leaf.rootId}/${leaf.allocationId}`;
    tranchesOf.set(key, [...(tranchesOf.get(key) ?? []), leaf.trancheId]);
  }
  assert.ok([...tranchesOf.values()].every(ids => ids.join() === '0,1,2'), 'every allocation of this epoch has all three tranches');
  assert.equal(vesting.world.leaves.length, 3 * single.world.leaves.length);
});

test('OP10 the leaves file keeps one row per claim bit: tranches of one allocation side by side, a republish replacing only its own', async () => {
  const file = path.join(mkdtempSync(path.join(os.tmpdir(), 'operator-leaves-')), 'leaves.json');
  const publish = publishLeavesToFile(file);
  const leaf = (rootId, allocationId, trancheId, rawAmountAtoms) => ({ rootId, allocationId, trancheId, rawAmountAtoms, beneficiary: '0x00000000000000000000000000000000000000a1', proof: [] });
  await publish([leaf(5, 0, 0, '50'), leaf(5, 0, 1, '25'), leaf(5, 0, 2, '25'), leaf(5, 1, 0, '7')]);
  await publish([leaf(5, 0, 2, '26'), leaf(6, 0, 0, '9')]);
  const rows = JSON.parse(readFileSync(file, 'utf8'));
  assert.deepEqual(rows.map(r => [r.rootId, r.allocationId, r.trancheId, r.rawAmountAtoms]), [
    [5, 0, 0, '50'], [5, 0, 1, '25'], [5, 0, 2, '26'], [5, 1, 0, '7'], [6, 0, 0, '9'],
  ]);
});

test('OP11 after its own transaction, the operator never reads from a node that has not seen it', async () => {
  // A load-balanced RPC whose node answering reads is behind the one that returned the receipt.
  let head = 99n;
  let clock = 1_000;
  const reads = [];
  const fake = {
    getBlockNumber: async () => head,
    readContract: async args => { reads.push(args.blockNumber ?? 'latest'); return 'value'; },
    simulateContract: async args => { reads.push(`sim:${args.blockNumber ?? 'latest'}`); return { request: {} }; },
    waitForTransactionReceipt: async () => ({ blockNumber: 100n, status: 'success' }),
    getBlock: async () => ({ number: head }),
  };
  const pauses = [];
  const pub = withReadFloor(fake, { windowMs: 60_000, attempts: 5, pauseMs: 10, now: () => clock, sleep: async ms => { pauses.push(ms); head += 1n; } });

  await pub.readContract({ functionName: 'x' });
  assert.deepEqual(reads, ['latest'], 'before any transaction a read goes to the latest block');
  await pub.waitForTransactionReceipt({ hash: '0x01' });
  await pub.readContract({ functionName: 'x' });
  assert.equal(pauses.length, 1, 'the node was one block behind: it waited once');
  assert.equal(reads.at(-1), 100n, 'and read at the block of its own transaction');
  await pub.simulateContract({ functionName: 'y' });
  assert.equal(reads.at(-1), 'sim:100', 'a simulation is pinned the same way');
  await pub.readContract({ functionName: 'x', blockNumber: 7n });
  assert.equal(reads.at(-1), 7n, 'a read that names its block is left alone');
  assert.deepEqual(await pub.getBlock(), { number: 100n }, 'everything else passes through');

  clock += 60_001;
  await pub.readContract({ functionName: 'x' });
  assert.equal(reads.at(-1), 'latest', 'a minute on, reads go to the latest block again');

  // A node that has not reached the block answers with an error; the read is asked again, not failed.
  let refusals = 2;
  const flaky = withReadFloor({
    ...fake,
    readContract: async args => { if (refusals > 0) { refusals -= 1; throw new Error('Missing or invalid parameters.'); } return `read at ${args.blockNumber ?? 'latest'}`; },
    getLogs: async () => { if (refusals > 0) { refusals -= 1; throw new Error('header not found'); } return ['log']; },
  }, { attempts: 5, pauseMs: 1, now: () => clock, sleep: async () => {} });
  assert.equal(await flaky.readContract({ functionName: 'x' }), 'read at latest', 'two refusals, then the answer');
  refusals = 1;
  assert.deepEqual(await flaky.getLogs({ fromBlock: 1n, toBlock: 2n }), ['log'], 'log queries are asked again too');
  const reverting = withReadFloor({ ...fake, readContract: async () => { throw new Error('The contract function "x" reverted with the following reason: NotReady'); } }, { attempts: 5, pauseMs: 1, sleep: async () => { throw new Error('a revert must not be retried'); } });
  await assert.rejects(reverting.readContract({ functionName: 'x' }), /NotReady/, 'a revert is an answer, and is not asked again');

  // An RPC that never catches up is an error that says what it waited for, not a silent stale answer.
  const stuck = withReadFloor({ ...fake, getBlockNumber: async () => 5n, waitForTransactionReceipt: async () => ({ blockNumber: 9n }) }, { attempts: 3, pauseMs: 1, now: () => clock, sleep: async () => {} });
  await stuck.waitForTransactionReceipt({ hash: '0x02' });
  await assert.rejects(stuck.readContract({ functionName: 'x' }), /stayed behind block 9/);
});

test('OP12 a failure says why the contract refused, not only that it did', () => {
  const abi = parseAbi(['function propose()', 'error InvalidRange(uint64 fromBlock, uint64 toBlock)']);
  const data = encodeErrorResult({ abi, errorName: 'InvalidRange', args: [123211891n, 123221718n] });
  const reverted = new ContractFunctionRevertedError({ abi, data, functionName: 'propose' });
  const error = new ContractFunctionExecutionError(reverted, { abi, functionName: 'propose', args: [] });
  assert.equal(error.message.split('\n')[0], 'The contract function "propose" reverted.', 'what the log used to keep');
  assert.equal(describeError(error), 'The contract function "propose" reverted. InvalidRange(123211891, 123221718)');
  assert.equal(describeError(new Error('first line\nsecond line')), 'first line', 'anything else keeps its first line');
  assert.equal(describeError('plain'), 'plain');
});

test('OP13 the market price can be the POT oracle\'s at the epoch\'s last block; a refusal pauses the epoch, a network error only fails the step', async () => {
  const file = {
    rpcUrl: 'http://127.0.0.1:8545', manifest: 'manifest.json', artifacts: '../x402/out', stateDir: 'state', intervalSeconds: 20, alertAfter: 3,
    keys: { operator: 'OPERATOR_KEY', publisher: 'PUBLISHER_KEY', playPrice: 'PLAY_PRICE_KEY' },
    jobs: {
      dailypot: { enabled: false, lookBack: 7, protocolId: 1 },
      beacon: { enabled: false, relays: ['https://api.drand.sh'], relayTimeoutMs: 10000, lookBack: 7 },
      play: { enabled: false, batch: 100, price: { kind: 'none' } },
      epochRewards: { enabled: false, logChunk: 5000, market: { kind: 'none' }, nav: { kind: 'none' }, policy: {}, publish: { kind: 'postgres', databaseUrlEnv: 'DATABASE_URL' } },
      indexer: { enabled: false, url: '', secretEnv: 'PLATFORM_INDEXER_SECRET' },
    },
    alerts: { webhookEnv: null },
  };
  const withMarket = market => ({ ...file, jobs: { ...file.jobs, epochRewards: { ...file.jobs.epochRewards, market } } });
  assert.doesNotThrow(() => checkOperatorFile(withMarket({ kind: 'pot-oracle', windowSeconds: 2592000, scaleDivisor: '1' })));
  for (const bad of [{ windowSeconds: 0, scaleDivisor: '1' }, { windowSeconds: 2 ** 32, scaleDivisor: '1' }, { windowSeconds: 3600, scaleDivisor: '0' }, { windowSeconds: 3600 }]) {
    assert.throws(() => checkOperatorFile(withMarket({ kind: 'pot-oracle', ...bad })), OperatorConfigError);
  }

  const refusal = () => Object.assign(new Error('The contract function reverted.'), { name: 'ContractFunctionExecutionError', cause: { name: 'ContractFunctionRevertedError' } });
  assert.equal(isContractRefusal(refusal()), true);
  assert.equal(isContractRefusal(new Error('fetch failed')), false);
  let behaviour = 'answer';
  const calls = [];
  const pub = {
    readContract: async args => {
      calls.push(args);
      if (behaviour === 'refuse') throw refusal();
      if (behaviour === 'network') throw new Error('fetch failed');
      if (args.functionName === 'price') return { unitPerPot: 803424n };
      if (args.functionName === 'latestValid') return { backingPerPot: 64n, toBlock: 12000n };
      throw new Error(`unexpected read ${args.functionName}`);
    },
  };
  const c = { chain: { id: 4663 }, pub, rpcUrl: 'http://127.0.0.1:1', abi: () => [], at: key => `0x${key === 'potOracle' ? 'aa' : 'bb'}${'00'.repeat(19)}` };
  const deps = epochDeps(c, {}, {}, {
    stateDir: mkdtempSync(path.join(os.tmpdir(), 'op13-')), firstBlock: 1, unit: `0x${'cc'.repeat(20)}`, dailypotProtocolId: 1, logChunk: 1000,
    market: { kind: 'pot-oracle', windowSeconds: 2592000, scaleDivisor: '1' }, nav: { kind: 'nav-registry', maxAgeSeconds: 3024000, scaleDivisor: '1' },
    publish: async () => undefined,
  });
  assert.deepEqual(await deps.prices(12345), { marketReferencePriceScaled: '803424', marketBlock: 12345, navScaled: '64', navBlock: 12000 },
    'the NAV is stamped with the last block its snapshot describes, so maxAgeBlocks measures its age');
  const read = calls.find(call => call.functionName === 'price');
  assert.equal(read.address, `0xaa${'00'.repeat(19)}`, 'the platform\'s own oracle');
  assert.deepEqual(read.args, [2592000]);
  assert.equal(read.blockNumber, 12345n, 'as of the epoch\'s last block, so a replay reads the same figure');
  behaviour = 'refuse';
  assert.deepEqual(await deps.prices(12345), { marketReferencePriceScaled: null, marketBlock: null, navScaled: null, navBlock: null }, 'no price the contracts stand behind: the engine pauses');
  behaviour = 'network';
  await assert.rejects(deps.prices(12345), /fetch failed/, 'a network error fails the step and the next cycle asks again, for the market and the NAV alike');
  const navOnly = epochDeps(c, {}, {}, {
    stateDir: mkdtempSync(path.join(os.tmpdir(), 'op13-')), firstBlock: 1, unit: `0x${'cc'.repeat(20)}`, dailypotProtocolId: 1, logChunk: 1000,
    market: { kind: 'fixed', priceScaled: '803424', evidenceHash: `0x${'11'.repeat(32)}` }, nav: { kind: 'nav-registry', maxAgeSeconds: 3024000, scaleDivisor: '1' },
    publish: async () => undefined,
  });
  await assert.rejects(navOnly.prices(12345), /fetch failed/, 'before, a network error while reading the NAV paused the epoch for good');
});

test('OP14 two names holding one key are one key: the operator refuses to start with them', () => {
  const file = {
    keys: { operator: 'OPERATOR_KEY', publisher: 'PUBLISHER_KEY', playPrice: 'PLAY_PRICE_KEY', volumeReporter: 'VOLUME_KEY', buybackExecutor: 'BUYBACK_KEY' },
    jobs: { volume: { enabled: true }, buyback: { enabled: true } },
  };
  const one = `0x${'11'.repeat(32)}`;
  const two = `0x${'22'.repeat(32)}`;
  const three = `0x${'33'.repeat(32)}`;
  const env = values => name => values[name];
  assert.doesNotThrow(() => checkKeysDiffer(file, env({ OPERATOR_KEY: one, PUBLISHER_KEY: two, VOLUME_KEY: one, BUYBACK_KEY: three })), 'the operator may double as the reporter');
  assert.throws(() => checkKeysDiffer(file, env({ OPERATOR_KEY: one, PUBLISHER_KEY: one })), /OPERATOR_KEY and PUBLISHER_KEY hold the same key/);
  assert.throws(() => checkKeysDiffer(file, env({ OPERATOR_KEY: one, PUBLISHER_KEY: two, VOLUME_KEY: three, BUYBACK_KEY: three })), /VOLUME_KEY and BUYBACK_KEY hold the same key/);
  assert.doesNotThrow(() => checkKeysDiffer({ ...file, jobs: { volume: { enabled: true }, buyback: { enabled: false } } }, env({ OPERATOR_KEY: one, PUBLISHER_KEY: two, VOLUME_KEY: three, BUYBACK_KEY: three })),
    'with the buyback job off, the executor key is never loaded');
  assert.doesNotThrow(() => checkKeysDiffer(file, env({ OPERATOR_KEY: one })), 'a key that is not set is not compared; the job that needs it refuses by name');
});
