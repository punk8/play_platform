import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { execFile, fork } from 'node:child_process';
import { once } from 'node:events';
import { promisify } from 'node:util';
import test,{before,after} from 'node:test';
import { createLocalPool,readLocalConfig,projectDirectory } from '../../src/server/local-pg/config.ts';
import { PgScenarioStore } from '../../src/server/local-pg/scenario-store.ts';
import { PersistentParticipationRuntime } from '../../src/server/local-pg/participation-runtime.ts';
import { PersistentAssetRuntime } from '../../src/server/local-pg/asset-runtime.ts';
import { PersistentMarkerRuntime } from '../../src/server/local-pg/marker-runtime.ts';
import { virtualAccount,simulatedAsset } from '../../src/modules/foundation/references.ts';
import { scenarioKey } from '../../src/modules/foundation/context.ts';
import { captureJson } from '../../src/adapters/mock/values.ts';
import { participationScope,participationInitialization,submitCommand,approveCommand,executeCommand } from '../participation-fixtures.mjs';

const runId=randomUUID().slice(0,8);const scopeFor=(id,extra)=>participationScope(`b9-${runId}-${id}`,extra);
let pool,owner,store,runtime;
before(async()=>{pool=createLocalPool(await readLocalConfig());owner=createLocalPool(await readLocalConfig('owner'),'owner');
  await pool.query('select 1 from play402_local_v1.migrations where version=1');store=new PgScenarioStore(pool);runtime=new PersistentParticipationRuntime(store);});
after(async()=>{await pool?.end();await owner?.end();});
async function approved(scope,id='one',count='2',actor='alice'){
  const tx=(await runtime.apply(scope,submitCommand(scope,id,count,actor))).transaction;
  await runtime.apply(scope,approveCommand(scope,tx,`approve-${id}`));return tx;
}
const balanceQuery=scope=>({account:virtualAccount(scope,'alice'),asset:simulatedAsset(scope,participationInitialization().assets.assets[0])});

test('PostgreSQL participation initializes three bound records atomically without resetting them',async()=>{
  const scope=scopeFor('initialize');const first=await runtime.initialize(scope,participationInitialization());
  assert.equal(first.created,true);assert.equal((await store.read(scope)).length,3);
  assert.deepEqual(await runtime.initialize(scope,participationInitialization()),{created:false,state:first.state});
  const different=participationInitialization();different.round.closesAtMs++;
  await assert.rejects(runtime.initialize(scope,different),{code:'COMMAND_CONFLICT'});
  different.round.closesAtMs--;different.assets.balances[0].amountAtoms='1';
  await assert.rejects(runtime.initialize(scope,different),{code:'COMMAND_CONFLICT'});
  assert.deepEqual(await runtime.inspect(scope),first.state);
});

test('missing participation scenario fails explicitly without creating an empty balance or ledger',async()=>{
  const scope=scopeFor('missing');await assert.rejects(runtime.inspect(scope),{code:'NOT_FOUND'});
  await assert.rejects(runtime.apply(scope,submitCommand(scope)));assert.deepEqual(await store.read(scope),[]);
});

test('payment, vault, receipt, event and ticket range survive a new database connection',async()=>{
  const scope=scopeFor('reopen');await runtime.initialize(scope,participationInitialization());const tx=await approved(scope);
  await runtime.apply(scope,executeCommand(scope,tx));const state=await runtime.inspect(scope);
  const nextPool=createLocalPool(await readLocalConfig());try{
    const next=new PersistentParticipationRuntime(new PgScenarioStore(nextPool));assert.deepEqual(await next.inspect(scope),state);
    assert.equal((await next.balance(scope,balanceQuery(scope))).amountAtoms,'8000000');
    assert.equal((await next.transaction(scope,tx.ref)).receipt.firstTicket,'1');
    assert.equal((await next.apply(scope,executeCommand(scope,tx))).applied,false);
    assert.equal(state.vault.amountAtoms,'2000000');assert.equal(state.reconciliation.every(x=>x.balanced),true);
  }finally{await nextPool.end();}
});

test('simultaneous initialization has one winner and never repeats the genesis',async()=>{
  const scope=scopeFor('init-race');const results=await Promise.all(Array.from({length:4},()=>runtime.initialize(scope,participationInitialization())));
  assert.equal(results.filter(x=>x.created).length,1);assert.equal((await store.read(scope)).length,3);
});

test('simultaneous identical submits and executions across pools debit and issue tickets once',async()=>{
  const scope=scopeFor('same-race');await runtime.initialize(scope,participationInitialization());
  const nextPool=createLocalPool(await readLocalConfig());try{
    const next=new PersistentParticipationRuntime(new PgScenarioStore(nextPool));
    const submits=await Promise.all([runtime.apply(scope,submitCommand(scope)),next.apply(scope,submitCommand(scope))]);
    assert.equal(submits.filter(x=>x.applied).length,1);const tx=submits[0].transaction;
    await runtime.apply(scope,approveCommand(scope,tx));
    const results=await Promise.all([runtime.apply(scope,executeCommand(scope,tx)),next.apply(scope,executeCommand(scope,tx))]);
    assert.equal(results.filter(x=>x.applied).length,1);const state=await runtime.inspect(scope);
    assert.equal(state.round.totalTickets,'2');assert.equal(state.vault.amountAtoms,'2000000');assert.equal(state.entries.length,1);
  }finally{await nextPool.end();}
});

test('concurrent purchases cannot overspend the same balance or leave ticket gaps',async()=>{
  const scope=scopeFor('spend-race');const initial=participationInitialization();initial.assets.balances[0].amountAtoms='3000000';
  await runtime.initialize(scope,initial);const a=await approved(scope,'a');const b=await approved(scope,'b');
  const results=await Promise.all([runtime.apply(scope,executeCommand(scope,a,'exec-a')),runtime.apply(scope,executeCommand(scope,b,'exec-b'))]);
  assert.equal(results.filter(x=>x.transaction.status==='confirmed').length,1);
  assert.equal(results.find(x=>x.transaction.status==='failed').transaction.receipt.reason,'INSUFFICIENT_BALANCE');
  const state=await runtime.inspect(scope);assert.equal(state.vault.amountAtoms,'2000000');assert.equal(state.entries[0].firstTicket,'1');
  assert.equal((await runtime.balance(scope,balanceQuery(scope))).amountAtoms,'1000000');
});

test('concurrent different accounts cannot exceed the round capacity',async()=>{
  const scope=scopeFor('capacity');const initial=participationInitialization();initial.round.limits.roundTickets='3';await runtime.initialize(scope,initial);
  const a=await approved(scope,'a');const b=await approved(scope,'b','2','bob');
  const results=await Promise.all([runtime.apply(scope,executeCommand(scope,a,'exec-a')),runtime.apply(scope,executeCommand(scope,b,'exec-b'))]);
  assert.equal(results.filter(x=>x.transaction.status==='confirmed').length,1);
  assert.equal(results.find(x=>x.transaction.status==='failed').transaction.receipt.reason,'ROUND_LIMIT');
  assert.equal((await runtime.inspect(scope)).round.totalTickets,'2');
});

test('execution and clock advancement serialize so a late execution cannot use its old clock',async()=>{
  const scope=scopeFor('cutoff');await runtime.initialize(scope,participationInitialization());const tx=await approved(scope);
  const advance={commandId:'close',context:{...scope,clockRevision:0},actor:virtualAccount(scope,'alice'),toTimeMs:2000,reasonCode:'test'};
  await runtime.advanceClock(scope,advance);
  await assert.rejects(runtime.apply(scope,executeCommand(scope,tx)),{code:'CONTEXT_MISMATCH'});
  const result=await runtime.apply(scope,executeCommand(scope,tx,'late',1));assert.equal(result.transaction.receipt.reason,'ROUND_CLOSED');
  assert.equal((await runtime.inspect(scope)).vault.amountAtoms,'0');
});

async function failWrites(scope,operation,action){
  await owner.query(`CREATE FUNCTION play402_local_v1.batch09_reject_entry() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN IF NEW.scope_key=TG_ARGV[0] AND NEW.namespace='participation' THEN RAISE EXCEPTION 'private-entry-sql'; END IF; RETURN NEW; END $$`);
  const literal="'"+scenarioKey(scope).replaceAll("'","''")+"'";
  await owner.query(`CREATE TRIGGER batch09_reject_entry BEFORE ${operation} ON play402_local_v1.snapshots FOR EACH ROW EXECUTE FUNCTION play402_local_v1.batch09_reject_entry(${literal})`);
  try{await action();}finally{await owner.query('DROP TRIGGER batch09_reject_entry ON play402_local_v1.snapshots');await owner.query('DROP FUNCTION play402_local_v1.batch09_reject_entry()');}
}
test('SQL failure on the third initialization write rolls back genesis and clock too',async()=>{
  const scope=scopeFor('init-fail');await failWrites(scope,'INSERT',async()=>{
    await assert.rejects(runtime.initialize(scope,participationInitialization()),e=>e.code==='STORAGE_FAILURE'&&!JSON.stringify(e).includes('private-entry-sql'));
    assert.deepEqual(await store.read(scope),[]);
  });assert.equal((await runtime.initialize(scope,participationInitialization())).created,true);
});

test('SQL failure committing execution preserves approval and all money/tickets; retry executes once',async()=>{
  const scope=scopeFor('execute-fail');await runtime.initialize(scope,participationInitialization());const tx=await approved(scope);const before=await runtime.inspect(scope);
  await failWrites(scope,'UPDATE',async()=>{
    await assert.rejects(runtime.apply(scope,executeCommand(scope,tx)),{code:'STORAGE_FAILURE'});
    assert.deepEqual(await runtime.inspect(scope),before);
  });await runtime.apply(scope,executeCommand(scope,tx));
  assert.equal((await runtime.inspect(scope)).entries.length,1);
});

test('lost acknowledgement after actual purchase COMMIT is unknown and a retry cannot charge twice',async()=>{
  const scope=scopeFor('ack-lost');await runtime.initialize(scope,participationInitialization());const tx=await approved(scope);
  const faultPool=createLocalPool(await readLocalConfig());let injected=false;
  faultPool.on('connect',client=>{const original=client.query;client.query=(...args)=>{
    const text=typeof args[0]==='string'?args[0]:args[0]?.text;const result=Reflect.apply(original,client,args);
    if(!injected&&text?.trim().toLowerCase()==='commit'){injected=true;return Promise.resolve(result).then(()=>{throw new Error('private-entry-ack');});}return result;
  };});
  try{const fault=new PersistentParticipationRuntime(new PgScenarioStore(faultPool));
    await assert.rejects(fault.apply(scope,executeCommand(scope,tx)),e=>e.code==='WRITE_OUTCOME_UNKNOWN'&&!JSON.stringify(e).includes('private-entry-ack'));
    assert.equal(injected,true);const state=await runtime.inspect(scope);assert.equal(state.transactions[0].status,'confirmed');
    assert.equal((await runtime.apply(scope,executeCommand(scope,tx))).applied,false);assert.deepEqual(await runtime.inspect(scope),state);
  }finally{await faultPool.end();}
});

test('participation cannot overwrite asset-only or marker scenarios, and missing records are not repaired',async()=>{
  const assetScope=scopeFor('old-assets');await new PersistentAssetRuntime(store).initialize(assetScope,participationInitialization().assets);
  const markerScope=scopeFor('old-marker');await new PersistentMarkerRuntime(store).initialize(markerScope,1000);
  for(const scope of [assetScope,markerScope]){const before=await store.read(scope);await assert.rejects(runtime.initialize(scope,participationInitialization()),{code:'CHECKPOINT_INVALID'});assert.deepEqual(await store.read(scope),before);}
});

test('corrupt saved purchase receipt is detected before queries, retries or further writes',async()=>{
  const scope=scopeFor('corrupt');await runtime.initialize(scope,participationInitialization());const tx=await approved(scope);await runtime.apply(scope,executeCommand(scope,tx));
  const original=(await store.read(scope)).find(r=>r.key.namespace==='participation');const corrupt=structuredClone(original);
  corrupt.value.records[2].result.receipt.amountAtoms='1';corrupt.digest=captureJson({schemaVersion:1,key:corrupt.key,revision:corrupt.revision,valueDigest:captureJson(corrupt.value).digest}).digest;
  await owner.query("UPDATE play402_local_v1.snapshots SET snapshot=$2::jsonb WHERE scope_key=$1 AND namespace='participation'",[scenarioKey(scope),JSON.stringify(corrupt)]);
  try{await assert.rejects(runtime.inspect(scope),{code:'CHECKPOINT_INVALID'});await assert.rejects(runtime.apply(scope,executeCommand(scope,tx)),{code:'CHECKPOINT_INVALID'});}
  finally{await owner.query("UPDATE play402_local_v1.snapshots SET snapshot=$2::jsonb WHERE scope_key=$1 AND namespace='participation'",[scenarioKey(scope),JSON.stringify(original)]);}
  assert.equal((await runtime.inspect(scope)).entries.length,1);
});

test('purchase input is detached before async database locking; cross-scope queries never spend or expose another scenario',async()=>{
  const scope=scopeFor('capture');await runtime.initialize(scope,participationInitialization());const input=structuredClone(submitCommand(scope));
  const pending=runtime.apply(scope,input);input.ticketCount='10';const tx=(await pending).transaction;assert.equal(tx.ticketCount,'2');
  await assert.rejects(runtime.transaction(scope,{...tx.ref,scope:scopeFor('foreign')}),{code:'CONTEXT_MISMATCH'});
  await assert.rejects(runtime.balance(scope,balanceQuery(scopeFor('foreign'))),{code:'CONTEXT_MISMATCH'});
  assert.equal((await runtime.inspect(scope)).vault.amountAtoms,'0');
});

const execute=promisify(execFile);
function cli(command,id,input){const p=execute(process.execPath,['--import','tsx','scripts/local-participation.ts',command,id],{cwd:projectDirectory,timeout:15000,maxBuffer:4*1024*1024});p.child.stdin.on('error',()=>{});p.child.stdin.end(input===undefined?'':JSON.stringify(input));return p;}
test('separate CLI processes explicitly submit, approve, execute and recover the same purchase',async()=>{
  const id=`b9-cli-${runId}`;const scope=participationScope(id,{environmentId:'local-participation'});
  await cli('initialize',id,participationInitialization());
  const tx=JSON.parse((await cli('apply',id,submitCommand(scope))).stdout).transaction;
  await assert.rejects(cli('apply',id,executeCommand(scope,tx)),e=>e.code===1&&e.stdout==='');
  await cli('apply',id,approveCommand(scope,tx));const execution=executeCommand(scope,tx);
  const done=JSON.parse((await cli('apply',id,execution)).stdout);assert.equal(done.transaction.status,'confirmed');
  assert.equal(JSON.parse((await cli('apply',id,execution)).stdout).applied,false);
  const state=JSON.parse((await cli('inspect',id)).stdout);assert.equal(state.vault.amountAtoms,'2000000');assert.equal(state.events.length,1);
  assert.deepEqual(JSON.parse((await cli('transaction',id,tx.ref)).stdout),done.transaction);
  assert.equal(JSON.parse((await cli('balance',id,balanceQuery(scope))).stdout).amountAtoms,'8000000');
});

test('offline storage cannot be reported as an empty or successfully executed purchase',async()=>{
  const offline=createLocalPool(await readLocalConfig());await offline.end();const isolated=new PersistentParticipationRuntime(new PgScenarioStore(offline));const scope=scopeFor('offline');
  await assert.rejects(isolated.initialize(scope,participationInitialization()),{code:'STORAGE_FAILURE'});
  await assert.rejects(isolated.inspect(scope),{code:'STORAGE_FAILURE'});assert.deepEqual(await store.read(scope),[]);
});

test('review: killing the writer after actual purchase SQL but before COMMIT preserves the approved state', {timeout:20000},async()=>{
  const scope=scopeFor('kill-writer');await runtime.initialize(scope,participationInitialization());const tx=await approved(scope);const before=await runtime.inspect(scope);
  const child=fork(`${projectDirectory}/tests/postgres/participation-interrupt-worker.ts`,[JSON.stringify(scope),JSON.stringify(executeCommand(scope,tx))],
    {cwd:projectDirectory,execArgv:['--import','tsx'],stdio:['ignore','ignore','ignore','ipc']});
  try{
    const [message]=await once(child,'message',{signal:AbortSignal.timeout(10000)});assert.equal(message.stage,'before-commit');
    const exited=once(child,'exit',{signal:AbortSignal.timeout(5000)});child.kill('SIGKILL');const [,signal]=await exited;assert.equal(signal,'SIGKILL');
    assert.deepEqual(await runtime.inspect(scope),before);await runtime.apply(scope,executeCommand(scope,tx));
    assert.equal((await runtime.inspect(scope)).round.totalTickets,'2');
  }finally{if(child.exitCode===null&&child.signalCode===null)child.kill('SIGKILL');}
});

test('review: a real simultaneous clock-close and execution race has only valid before/after outcomes',async()=>{
  const scope=scopeFor('clock-race');await runtime.initialize(scope,participationInitialization());const tx=await approved(scope);
  const results=await Promise.allSettled([runtime.apply(scope,executeCommand(scope,tx)),runtime.advanceClock(scope,
    {commandId:'close',context:{...scope,clockRevision:0},actor:virtualAccount(scope,'alice'),toTimeMs:2000,reasonCode:'test'})]);
  assert.equal(results[1].status,'fulfilled');const state=await runtime.inspect(scope);assert.equal(state.round.status,'closed');
  if(results[0].status==='fulfilled'){assert.equal(state.transactions[0].receipt.recordedAtMs,1000);assert.equal(state.round.totalTickets,'2');}
  else{assert.equal(results[0].reason.code,'CONTEXT_MISMATCH');assert.equal(state.transactions[0].status,'approved');assert.equal(state.vault.amountAtoms,'0');}
  assert.equal(state.reconciliation.every(x=>x.balanced),true);
});

test('review: unknown extra records block participation recovery without deleting evidence',async()=>{
  const scope=scopeFor('unknown-record');await runtime.initialize(scope,participationInitialization());
  await store.mutate(scope,s=>s.compareAndSwap({scope,namespace:'unknown',recordId:'retained'},null,{evidence:true}));const before=await store.read(scope);
  await assert.rejects(runtime.inspect(scope),{code:'CHECKPOINT_INVALID'});await assert.rejects(runtime.initialize(scope,participationInitialization()),{code:'CHECKPOINT_INVALID'});
  assert.deepEqual(await store.read(scope),before);
});

test('review: ordinary participation inputs cannot activate transfer, refunds, claims or injected results',async()=>{
  const scope=scopeFor('forbidden');await runtime.initialize(scope,participationInitialization());const before=await store.read(scope);
  for(const type of ['transfer','refund','claim','settle','mint'])await assert.rejects(runtime.apply(scope,{...submitCommand(scope),type}),{code:'INVALID_INPUT'});
  await assert.rejects(runtime.apply(scope,{...submitCommand(scope),receipt:{outcome:'confirmed'}}),{code:'INVALID_INPUT'});
  assert.deepEqual(await store.read(scope),before);
});
