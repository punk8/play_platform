/**
 * The operator's configuration file, and the jobs it turns into. The file names environment variables for keys and
 * secrets, never their values; every policy value the reward engine needs is in it explicitly, because none of them
 * has a default the operator could fall back on.
 */
import path from 'node:path';
import { privateKeyToAccount } from 'viem/accounts';
import type { Account, Address, Hex } from 'viem';
import { operatorChain } from '../dailypot-operator/chain';
import { runOperatorStep } from '../dailypot-operator/runner';
import { beaconStep, clients, epochDeps, indexerTick, playRead, playSend, publishLeavesToFile, publishLeavesToPostgres, readManifest, readPlayPending, writePlayPending, type PriceSource } from './chain';
import { runEpochStep, type EpochJobConfig } from './epoch';
import { decidePlayStep, renderPlayAction, type PlayPrice } from './play';
import { buybackStep, errorAbi, explainRevert, oracleStep, quoteStep, volumeStep } from './market-chain';
import { DESTINATIONS, type BuyRule } from './market';
import { navStep } from './nav-chain';
import { checkNavConfig, type NavJobConfig } from './nav';
import { partnerStep } from './partner-chain';
import { checkPartnerConfig, type PartnerJobConfig } from './partner';
import type { Job } from './runner';

export type OperatorFile = Readonly<{
  /** The RPC endpoint, or the environment variable holding it: a provider's endpoint carries its key. */
  rpcUrl?: string;
  rpcUrlEnv?: string;
  manifest: string;
  artifacts: string;
  stateDir: string;
  intervalSeconds: number;
  alertAfter: number;
  /**
   * Environment variable names, never values. `volumeReporter` and `buybackExecutor` are needed only by the jobs
   * that use them, and are different keys: the reporter's figure bounds the executor's buying. `playPrice` is needed
   * only for a fixed PLAY price, which a test network with no PLAY market uses and the main network refuses.
   */
  keys: Readonly<{ operator: string; publisher: string; playPrice?: string; volumeReporter?: string; buybackExecutor?: string }>;
  jobs: Readonly<{
    dailypot: Readonly<{ enabled: boolean; lookBack: number; protocolId: number }>;
    beacon: Readonly<{ enabled: boolean; relays: readonly string[]; relayTimeoutMs: number; lookBack: number }>;
    /** `retrySeconds`: how long a round step a contract refused waits before it is tried again (default an hour). */
    play: Readonly<{ enabled: boolean; batch: number; price: PlayPriceSource; retrySeconds?: number }>;
    epochRewards: Readonly<{
      enabled: boolean;
      logChunk: number;
      market: PriceSource;
      nav: PriceSource;
      policy: Omit<EpochJobConfig, 'chainId'>;
      publish: Readonly<{ kind: 'postgres'; databaseUrlEnv: string } | { kind: 'file'; path: string }>;
    }>;
    indexer: Readonly<{ enabled: boolean; url: string; secretEnv: string }>;
    /** Stage 3 and 5 jobs; absent means off. */
    oracle?: Readonly<{ enabled: boolean }>;
    bondQuotes?: Readonly<{ enabled: boolean; refreshBeforeSeconds: number; leadSeconds: number }>;
    volume?: Readonly<{ enabled: boolean; logChunk: number; maxBlocksPerStep: number; minReportIntervalSeconds: number }>;
    buyback?: Readonly<{ enabled: boolean; rules: readonly BuyRule[] }>;
    /** The NAV publisher (K3-4): one snapshot per closed epoch, proposed with the publisher key. */
    nav?: NavJobConfig & Readonly<{ enabled: boolean }>;
    /** The partner distribution publisher (K3-1): one root per closed epoch, proposed and funded with the publisher key. */
    partner?: PartnerJobConfig & Readonly<{ enabled: boolean }>;
  }>;
  alerts: Readonly<{ webhookEnv: string | null }>;
}>;

export class OperatorConfigError extends Error {}

/** Where a PLAY round's price comes from. `fixed` needs `keys.playPrice` and is refused on the main network. */
export type PlayPriceSource = Readonly<{ kind: 'none' } | { kind: 'fixed'; priceScaled: string; evidenceHash: string } | { kind: 'adapter' }>;

/** The chain a PLAY price is never typed in on (v1.3 page 8): Robinhood Chain mainnet. */
export const MAIN_NETWORK_CHAIN_ID = 4663;

function fail(what: string): never {
  throw new OperatorConfigError(`operator config: ${what}`);
}

function price(value: unknown, where: string): PriceSource {
  const v = value as Record<string, unknown> | null;
  if (!v || typeof v !== 'object') fail(`${where} must be a price source`);
  if (v.kind === 'none') return { kind: 'none' };
  if (v.kind === 'fixed') {
    if (typeof v.priceScaled !== 'string' || !/^[1-9][0-9]*$/.test(v.priceScaled)) fail(`${where}.priceScaled must be a positive integer string`);
    if (typeof v.evidenceHash !== 'string' || !/^0x[0-9a-f]{64}$/i.test(v.evidenceHash) || /^0x0{64}$/.test(v.evidenceHash)) {
      fail(`${where}.evidenceHash must name the decision behind a fixed price (a keccak256 of the signed-off record)`);
    }
    return { kind: 'fixed', priceScaled: v.priceScaled, evidenceHash: v.evidenceHash };
  }
  if (v.kind === 'nav-registry') {
    if (!Number.isSafeInteger(v.maxAgeSeconds) || (v.maxAgeSeconds as number) <= 0) fail(`${where}.maxAgeSeconds must be positive`);
    if (typeof v.scaleDivisor !== 'string' || !/^[1-9][0-9]*$/.test(v.scaleDivisor)) fail(`${where}.scaleDivisor must be a positive integer string`);
    return { kind: 'nav-registry', maxAgeSeconds: v.maxAgeSeconds as number, scaleDivisor: v.scaleDivisor };
  }
  if (v.kind === 'pot-oracle') {
    if (!Number.isSafeInteger(v.windowSeconds) || (v.windowSeconds as number) <= 0 || (v.windowSeconds as number) > 0xffffffff) fail(`${where}.windowSeconds must be a positive number of seconds that fits in 32 bits`);
    if (typeof v.scaleDivisor !== 'string' || !/^[1-9][0-9]*$/.test(v.scaleDivisor)) fail(`${where}.scaleDivisor must be a positive integer string`);
    return { kind: 'pot-oracle', windowSeconds: v.windowSeconds as number, scaleDivisor: v.scaleDivisor };
  }
  return fail(`${where}.kind must be none, fixed, nav-registry or pot-oracle`);
}

/** A PLAY price source. The POT sources are refused by name: a POT price would be a PLAY reward nobody decided. */
function playPriceSource(value: unknown, where: string): PlayPriceSource {
  const v = value as Record<string, unknown> | null;
  if (v && typeof v === 'object' && v.kind === 'adapter') {
    if (Object.keys(v).length !== 1) fail(`${where}: the adapter takes nothing else; its source is set on chain by the Timelock`);
    return { kind: 'adapter' };
  }
  if (v && typeof v === 'object' && (v.kind === 'nav-registry' || v.kind === 'pot-oracle')) fail(`${where}.kind ${String(v.kind)} prices $POT, not $PLAY`);
  const source = price(value, where);
  if (source.kind === 'fixed') return source;
  if (source.kind === 'none') return source;
  return fail(`${where}.kind must be none, fixed or adapter`);
}

/** Checks the file. The same shape in, or a named refusal. */
export function checkOperatorFile(input: unknown): OperatorFile {
  const f = input as OperatorFile;
  if (!f || typeof f !== 'object') fail('not an object');
  for (const key of ['manifest', 'artifacts', 'stateDir']) if (typeof (f as Record<string, unknown>)[key] !== 'string') fail(`${key} is required`);
  if (f.rpcUrlEnv !== undefined) {
    if (typeof f.rpcUrlEnv !== 'string' || !/^[A-Z][A-Z0-9_]*$/.test(f.rpcUrlEnv)) fail('rpcUrlEnv must name an environment variable');
    if (f.rpcUrl !== undefined) fail('name the RPC once: rpcUrl or rpcUrlEnv, not both');
  } else if (typeof f.rpcUrl !== 'string') fail('rpcUrl (or rpcUrlEnv) is required');
  if (!Number.isSafeInteger(f.intervalSeconds) || f.intervalSeconds < 5) fail('intervalSeconds must be at least 5');
  if (!Number.isSafeInteger(f.alertAfter) || f.alertAfter < 1) fail('alertAfter must be at least 1');
  for (const role of ['operator', 'publisher'] as const) {
    if (typeof f.keys?.[role] !== 'string' || !/^[A-Z][A-Z0-9_]*$/.test(f.keys[role])) fail(`keys.${role} must name an environment variable`);
  }
  if (f.keys.operator === f.keys.publisher) fail('the operator key and the publisher key must be different keys: the publisher proposes reward roots, the operator only moves rounds');
  const jobs = f.jobs;
  if (!jobs || typeof jobs !== 'object') fail('jobs is required');
  const playPrice = playPriceSource(jobs.play?.price, 'jobs.play.price');
  if (jobs.play?.enabled) {
    if (!Number.isSafeInteger(jobs.play.batch) || jobs.play.batch < 1) fail('jobs.play.batch must be a positive integer');
    if (jobs.play.retrySeconds !== undefined && (!Number.isSafeInteger(jobs.play.retrySeconds) || jobs.play.retrySeconds < 1)) fail('jobs.play.retrySeconds must be a positive number of seconds');
  }
  if (f.keys.playPrice !== undefined && (typeof f.keys.playPrice !== 'string' || !/^[A-Z][A-Z0-9_]*$/.test(f.keys.playPrice))) fail('keys.playPrice must name an environment variable');
  if (jobs.play?.enabled && playPrice.kind === 'fixed' && f.keys.playPrice === undefined) fail('keys.playPrice must name an environment variable when the PLAY price is fixed');
  price(jobs.epochRewards?.market, 'jobs.epochRewards.market');
  price(jobs.epochRewards?.nav, 'jobs.epochRewards.nav');
  const policy = jobs.epochRewards?.policy;
  if (jobs.epochRewards?.enabled) {
    if (!policy || !Array.isArray(policy.protocols) || policy.protocols.length === 0) fail('jobs.epochRewards.policy.protocols must list the registered dApps');
    for (const key of ['scheduleId', 'maxAgeBlocks', 'graceSeconds'] as const) if (!Number.isSafeInteger(policy[key])) fail(`jobs.epochRewards.policy.${key} is required`);
    const split = policy.tranchesBps;
    if (!Array.isArray(split) || split.length === 0 || split.length > 16 || split.some(b => !Number.isSafeInteger(b) || b <= 0) || split.reduce((sum, b) => sum + b, 0) !== 10_000) {
      fail('jobs.epochRewards.policy.tranchesBps must be one to sixteen positive shares adding up to 10000: the vesting split is stated, never defaulted (V0.4 p21)');
    }
    for (const key of ['marketCapBps', 'navCapBps', 'singleDappCapBps', 'affiliatedCapBps'] as const) {
      if (!Number.isSafeInteger(policy.caps?.[key]) || policy.caps[key] < 0 || policy.caps[key] > 10000) fail(`jobs.epochRewards.policy.caps.${key} must be 0 to 10000`);
    }
    const publish = jobs.epochRewards.publish;
    if (!publish || (publish.kind !== 'postgres' && publish.kind !== 'file')) fail('jobs.epochRewards.publish must be postgres or file');
  }
  if (jobs.beacon?.enabled && (!Array.isArray(jobs.beacon.relays) || jobs.beacon.relays.length === 0)) fail('jobs.beacon.relays is required');
  const envName = (value: unknown) => typeof value === 'string' && /^[A-Z][A-Z0-9_]*$/.test(value);
  if (jobs.bondQuotes?.enabled) {
    if (!Number.isSafeInteger(jobs.bondQuotes.refreshBeforeSeconds) || jobs.bondQuotes.refreshBeforeSeconds <= 0) fail('jobs.bondQuotes.refreshBeforeSeconds must be positive');
    if (!Number.isSafeInteger(jobs.bondQuotes.leadSeconds) || jobs.bondQuotes.leadSeconds < 0) fail('jobs.bondQuotes.leadSeconds must be zero or more');
  }
  if (jobs.volume?.enabled) {
    if (!envName(f.keys.volumeReporter)) fail('keys.volumeReporter must name an environment variable when the volume job is on');
    for (const key of ['logChunk', 'maxBlocksPerStep'] as const) if (!Number.isSafeInteger(jobs.volume[key]) || jobs.volume[key] <= 0) fail(`jobs.volume.${key} must be positive`);
    if (!Number.isSafeInteger(jobs.volume.minReportIntervalSeconds) || jobs.volume.minReportIntervalSeconds < 0) fail('jobs.volume.minReportIntervalSeconds must be zero or more');
  }
  if (jobs.buyback?.enabled) {
    if (!envName(f.keys.buybackExecutor)) fail('keys.buybackExecutor must name an environment variable when the buyback job is on');
    if (!Array.isArray(jobs.buyback.rules) || jobs.buyback.rules.length === 0) fail('jobs.buyback.rules must list at least one rule');
    jobs.buyback.rules.forEach((rule, i) => {
      if (!DESTINATIONS.includes(rule.destination)) fail(`jobs.buyback.rules[${i}].destination must be one of ${DESTINATIONS.join(', ')}`);
      if (typeof rule.maxSpendAtoms !== 'string' || !/^[1-9][0-9]*$/.test(rule.maxSpendAtoms)) fail(`jobs.buyback.rules[${i}].maxSpendAtoms must be a positive integer string`);
      if (!Number.isSafeInteger(rule.minIntervalSeconds) || rule.minIntervalSeconds < 0) fail(`jobs.buyback.rules[${i}].minIntervalSeconds must be zero or more`);
      if (!Number.isSafeInteger(rule.slippageBps) || rule.slippageBps < 0 || rule.slippageBps > 10000) fail(`jobs.buyback.rules[${i}].slippageBps must be 0 to 10000`);
    });
  }
  if (jobs.nav?.enabled) checkNavConfig(jobs.nav);
  if (jobs.partner?.enabled) checkPartnerConfig(jobs.partner);
  if (jobs.volume?.enabled && jobs.buyback?.enabled && f.keys.volumeReporter === f.keys.buybackExecutor) {
    fail('the volume reporter and the buyback executor must be different keys: the reported volume is what bounds the buying');
  }
  return f;
}

function env(name: string): string {
  const value = process.env[name];
  if (!value) throw new OperatorConfigError(`${name} is not set; the operator never reads a key from a file`);
  return value;
}

function account(name: string): Account {
  return privateKeyToAccount(env(name) as Hex);
}

/**
 * The file check compares the names of the keys; this compares the keys. Two environment variables can hold one
 * private key, and then the publisher that proposes a root and the operator that moves rounds, or the reporter whose
 * volume bounds the buying and the executor that buys, are one key after all. A key no enabled job loads is not read.
 */
export function checkKeysDiffer(file: OperatorFile, lookup: (name: string) => string | undefined = name => process.env[name]): void {
  const pairs: [keyof OperatorFile['keys'], keyof OperatorFile['keys'], string][] = [
    ['operator', 'publisher', 'the publisher proposes reward roots, the operator only moves rounds'],
  ];
  if (file.jobs.volume?.enabled && file.jobs.buyback?.enabled) pairs.push(['volumeReporter', 'buybackExecutor', 'the reported volume is what bounds the buying']);
  for (const [a, b, why] of pairs) {
    const [nameA, nameB] = [file.keys[a], file.keys[b]];
    const [keyA, keyB] = [nameA ? lookup(nameA) : undefined, nameB ? lookup(nameB) : undefined];
    if (!keyA || !keyB) continue;
    if (privateKeyToAccount(keyA as Hex).address === privateKeyToAccount(keyB as Hex).address) {
      throw new OperatorConfigError(`operator config: ${nameA} and ${nameB} hold the same key; they must be different keys: ${why}`);
    }
  }
}

/** The enabled jobs, each a bounded step over the deployment the manifest names. */
export function buildJobs(file: OperatorFile, baseDir: string): readonly Job[] {
  checkKeysDiffer(file);
  const resolve = (p: string) => (path.isAbsolute(p) ? p : path.join(baseDir, p));
  const manifest = readManifest(resolve(file.manifest));
  const rpcUrl = file.rpcUrlEnv ? env(file.rpcUrlEnv) : file.rpcUrl!;
  const c = clients(rpcUrl, manifest, resolve(file.artifacts));
  const jobs: Job[] = [];
  const operatorKey = () => account(file.keys.operator);

  if (file.jobs.beacon.enabled) {
    jobs.push({ name: 'beacon', step: async () => {
      const result = await beaconStep(c, operatorKey(), file.jobs.beacon);
      return { line: result.line, acted: Boolean(result.tx), ...(result.tx ? { tx: result.tx } : {}) };
    } });
  }
  if (file.jobs.dailypot.enabled) {
    const key = env(file.keys.operator) as Hex;
    const chain = operatorChain({
      chainId: manifest.chainId, rpcUrl, rounds: c.at('rounds'), randomness: c.at('randomness'), collector: c.at('collector'),
      receiver: c.at('dailypotReceiver'), asset: c.at('unit'), protocolId: file.jobs.dailypot.protocolId, lookBack: file.jobs.dailypot.lookBack,
    }, key);
    jobs.push({ name: 'dailypot', step: async () => {
      const result = await runOperatorStep(chain);
      // The round operator returns once its transaction is sent. Waiting here for the receipt is what lets the
      // runner step again at once and read the round as it now is, rather than send the same action twice.
      if (result.hash) {
        const receipt = await c.pub.waitForTransactionReceipt({ hash: result.hash as Hex, timeout: 300_000 });
        if (receipt.status !== 'success') throw new Error(`${result.action.kind} reverted after mining (${result.hash})`);
      }
      return { line: result.line, acted: result.action.kind !== 'none', ...(result.hash ? { tx: result.hash } : {}) };
    } });
  }
  if (file.jobs.play.enabled) {
    const play = file.jobs.play;
    if (play.price.kind === 'fixed' && manifest.chainId === MAIN_NETWORK_CHAIN_ID) {
      throw new OperatorConfigError('operator config: a fixed PLAY price is refused on the main network; a round is priced from the market by the adapter, never typed in (v1.3 page 8)');
    }
    if (play.price.kind === 'adapter' && !manifest.addresses.playPriceAdapter) {
      throw new OperatorConfigError('operator config: the PLAY price is the adapter, and the manifest names no playPriceAdapter');
    }
    const price: PlayPrice = play.price.kind === 'fixed' ? { kind: 'fixed', priceScaled: play.price.priceScaled } : { kind: play.price.kind };
    const retrySeconds = play.retrySeconds ?? 3600;
    const pendingFile = path.join(resolve(file.stateDir), 'play', 'pending.json');
    let from = 1;
    jobs.push({ name: 'play', step: async () => {
      const pending = readPlayPending(pendingFile);
      const wall = Math.floor(Date.now() / 1000);
      const waiting = Object.entries(pending).filter(([, entry]) => entry.retryAt > wall).map(([key]) => key);
      const read = await playRead(c, price, play.batch, waiting, from);
      // Rounds before the first unconfirmed one are done for ever; the next read starts there.
      const firstOpen = read.rounds.find(round => round.phase !== 'confirmed');
      if (firstOpen) from = firstOpen.roundId;
      else if (read.rounds.length > 0) from = read.rounds[read.rounds.length - 1].roundId + 1;
      const action = decidePlayStep(read);
      if (action.kind === 'none') return { line: renderPlayAction(action), acted: false };
      const key = `${action.roundId}:${action.kind}`;
      try {
        const tx = await playSend(c, { ...(file.keys.playPrice ? { price: account(file.keys.playPrice) } : {}), anyone: operatorKey() }, action);
        if (pending[key]) {
          delete pending[key];
          writePlayPending(pendingFile, pending);
        }
        return { line: renderPlayAction(action), acted: tx !== null, ...(tx ? { tx } : {}) };
      } catch (error) {
        const why = explainRevert(error, [errorAbi(c, ['PlayPriceAdapter', 'PlayPriceReader', 'PlaySeason'])]);
        // A key without its role is the operator's own misconfiguration, not the round's: that fails the job.
        if (!why || why.name === 'AccessControlUnauthorizedAccount') throw error;
        // Recorded against the round's own step, never the season's (ISOLATE-01): this step waits, the others go on.
        pending[key] = {
          roundId: action.roundId, step: action.kind, reason: why.text,
          firstSeen: pending[key]?.firstSeen ?? wall, lastSeen: wall, retryAt: wall + retrySeconds,
        };
        writePlayPending(pendingFile, pending);
        return { line: `round ${action.roundId}: ${action.kind} refused, ${why.text}; it waits ${retrySeconds}s and the other rounds go on`, acted: false };
      }
    } });
  }
  if (file.jobs.epochRewards.enabled) {
    const e = file.jobs.epochRewards;
    const publish = e.publish.kind === 'postgres'
      ? (leaves: readonly Readonly<Record<string, unknown>>[]) => publishLeavesToPostgres(env((e.publish as { databaseUrlEnv: string }).databaseUrlEnv), manifest.chainId, leaves)
      : publishLeavesToFile(resolve((e.publish as { path: string }).path));
    const deps = epochDeps(c, account(file.keys.publisher), operatorKey(), {
      stateDir: path.join(resolve(file.stateDir), 'epochs'), firstBlock: manifest.firstBlock ?? 0, unit: c.at('unit') as Address,
      dailypotProtocolId: file.jobs.dailypot.protocolId, logChunk: e.logChunk, market: e.market, nav: e.nav, publish,
    });
    jobs.push({ name: 'epochRewards', step: async () => {
      const step = await runEpochStep({ ...e.policy, chainId: manifest.chainId }, deps);
      return { line: step.line, acted: step.action !== 'none' && step.action !== 'paused' && step.action !== 'empty', ...(step.tx ? { tx: step.tx } : {}) };
    } });
  }
  const result = (r: Readonly<{ line: string; tx?: Hex }>) => ({ line: r.line, acted: Boolean(r.tx), ...(r.tx ? { tx: r.tx } : {}) });
  if (file.jobs.oracle?.enabled) {
    jobs.push({ name: 'oracle', step: async () => result(await oracleStep(c, operatorKey())) });
  }
  if (file.jobs.bondQuotes?.enabled) {
    const q = file.jobs.bondQuotes;
    jobs.push({ name: 'bondQuotes', step: async () => result(await quoteStep(c, operatorKey(), q)) });
  }
  if (file.jobs.volume?.enabled) {
    const v = file.jobs.volume;
    const reporter = () => account(file.keys.volumeReporter!);
    jobs.push({ name: 'volume', step: async () => result(await volumeStep(c, reporter(), { ...v, firstBlock: manifest.firstBlock ?? 0, stateDir: resolve(file.stateDir) })) });
  }
  if (file.jobs.buyback?.enabled) {
    const rules = file.jobs.buyback.rules;
    const executor = () => account(file.keys.buybackExecutor!);
    jobs.push({ name: 'buyback', step: async () => result(await buybackStep(c, executor(), rules, resolve(file.stateDir))) });
  }
  if (file.jobs.nav?.enabled) {
    const n = file.jobs.nav;
    jobs.push({ name: 'nav', step: async () => result(await navStep(c, account(file.keys.publisher), { ...n, stateDir: resolve(file.stateDir), firstBlock: manifest.firstBlock ?? 0 })) });
  }
  if (file.jobs.partner?.enabled) {
    const p = file.jobs.partner;
    const databaseUrl = p.publish.kind === 'postgres' ? () => env((p.publish as { databaseUrlEnv: string }).databaseUrlEnv) : () => undefined;
    const publishPath = p.publish.kind === 'file' ? { kind: 'file' as const, path: resolve(p.publish.path) } : p.publish;
    jobs.push({
      name: 'partner',
      step: async () => result(await partnerStep(c, { publisher: account(file.keys.publisher), anyone: operatorKey() }, { ...p, publish: publishPath, stateDir: resolve(file.stateDir), databaseUrl: databaseUrl() })),
    });
  }
  if (file.jobs.indexer.enabled) {
    jobs.push({ name: 'indexer', step: async () => ({ line: await indexerTick(file.jobs.indexer.url, env(file.jobs.indexer.secretEnv)), acted: false }) });
  }
  return jobs;
}
