import assert from 'node:assert/strict';
import test, { before, after } from 'node:test';
import { randomUUID } from 'node:crypto';
import { execFile, fork } from 'node:child_process';
import { once } from 'node:events';
import { promisify } from 'node:util';
import { createLocalPool, readLocalConfig, projectDirectory } from '../../src/server/local-pg/config.ts';
import { PgScenarioStore } from '../../src/server/local-pg/scenario-store.ts';
import { PersistentParticipationRuntime } from '../../src/server/local-pg/participation-runtime.ts';
import { PersistentParticipationReadRuntime } from '../../src/server/local-pg/participation-read-runtime.ts';
import { PersistentAssetRuntime } from '../../src/server/local-pg/asset-runtime.ts';
import { participationScope, participationInitialization, submitCommand, approveCommand, executeCommand } from '../participation-fixtures.mjs';
import { virtualAccount } from '../../src/modules/foundation/references.ts';
import { scenarioKey } from '../../src/modules/foundation/context.ts';
import { captureJson } from '../../src/adapters/mock/values.ts';

const runId=randomUUID().slice(0,8),scopeFor=id=>participationScope(`b10-${runId}-${id}`);
let pool,owner,store,writer,reader;
before(async()=>{pool=createLocalPool(await readLocalConfig());owner=createLocalPool(await readLocalConfig('owner'),'owner');
 store=new PgScenarioStore(pool);writer=new PersistentParticipationRuntime(store);reader=new PersistentParticipationReadRuntime(store);});
after(async()=>{await pool?.end();await owner?.end();});
const sources=async scope=>(await store.read(scope)).filter(row=>row.key.namespace!=='participation-read-model');
async function init(id){const scope=scopeFor(id);await writer.initialize(scope,participationInitialization());return scope;}
async function buy(scope,id='one',count='2',actor='alice'){
 const rev=(await writer.inspect(scope)).clock.context.clockRevision;
 const tx=(await writer.apply(scope,submitCommand(scope,id,count,actor,rev))).transaction;
 await writer.apply(scope,approveCommand(scope,tx,`approve-${id}`,rev));
 return (await writer.apply(scope,executeCommand(scope,tx,`execute-${id}`,rev))).transaction;
}
const txQuery=(scope,tx,actor='alice')=>({viewer:virtualAccount(scope,actor),transaction:tx.ref});
const pageQuery=(scope,extra={})=>({requestId:'read',scope,viewer:virtualAccount(scope,'alice'),sort:'source-asc',pageSize:1,cursor:null,...extra});

test('first database sync adds only one derived snapshot and leaves source snapshots byte-identical',async()=>{
 const scope=await init('sync');await buy(scope);const before=await sources(scope);
 const result=await reader.sync(scope);assert.equal(result.applied,true);assert.equal((await store.read(scope)).length,4);
 assert.deepEqual(await sources(scope),before);const all=await store.read(scope);
 assert.equal((await reader.sync(scope)).applied,false);assert.deepEqual(await store.read(scope),all);
});
test('old three-record scenarios stay readable without implicit projection initialization',async()=>{
 const scope=await init('old');await buy(scope);const before=await store.read(scope);
 assert.equal(await reader.inspect(scope),null);await assert.rejects(reader.round(scope),{code:'SOURCE_NOT_READY'});
 assert.equal((await writer.inspect(scope)).entries.length,1);assert.deepEqual(await store.read(scope),before);
});
test('missing and asset-only scenarios cannot be converted by a read or sync',async()=>{
 const scope=scopeFor('missing');await assert.rejects(reader.inspect(scope),{code:'NOT_FOUND'});
 await assert.rejects(reader.sync(scope));assert.deepEqual(await store.read(scope),[]);
 const other=scopeFor('asset-only');await new PersistentAssetRuntime(store).initialize(other,participationInitialization().assets);
 const before=await store.read(other);await assert.rejects(reader.sync(other),{code:'CHECKPOINT_INVALID'});assert.deepEqual(await store.read(other),before);
});
test('live transaction confirmation is separate from delayed successful-ticket synchronization',async()=>{
 const scope=await init('lag');await reader.sync(scope);const tx=await buy(scope);
 const before=await store.read(scope);const status=await reader.transaction(scope,txQuery(scope,tx));
 assert.equal(status.transaction.status,'confirmed');assert.equal(status.recordSync.state,'not-synced');
 assert.equal((await reader.round(scope)).round.totalTickets,'0');assert.equal((await reader.round(scope)).freshness.state,'behind');
 assert.deepEqual(await store.read(scope),before);await reader.sync(scope);
 assert.equal((await reader.transaction(scope,txQuery(scope,tx))).recordSync.state,'synced');
});
test('a test account cannot query another account transaction or reuse a foreign scene reference',async()=>{
 const scope=await init('account');const tx=await buy(scope);
 await assert.rejects(reader.transaction(scope,txQuery(scope,tx,'bob')),{code:'NOT_FOUND'});
 await assert.rejects(reader.transaction(scope,{...txQuery(scope,tx),transaction:{...tx.ref,scope:{...scope,scenarioId:'foreign'}}}),{code:'CONTEXT_MISMATCH'});
 await assert.rejects(reader.transaction(scope,{...txQuery(scope,tx),includeOtherAccounts:true}));
});
test('rejected transaction remains rejected and has no applicable ticket-sync status',async()=>{
 const scope=await init('reject');const tx=(await writer.apply(scope,submitCommand(scope))).transaction;
 await writer.apply(scope,{type:'decide',context:{...scope,clockRevision:0},commandId:'reject',actor:tx.actor,transaction:tx.ref,decision:'reject'});
 const status=await reader.transaction(scope,txQuery(scope,tx));assert.equal(status.transaction.status,'rejected');assert.equal(status.recordSync.state,'not-applicable');
});
test('purchases and clock advancement still work with the optional projection record present',async()=>{
 const scope=await init('append');await reader.sync(scope);await buy(scope,'a');await reader.sync(scope);await buy(scope,'b','3','bob');
 await writer.advanceClock(scope,{commandId:'close',context:{...scope,clockRevision:0},actor:virtualAccount(scope,'alice'),toTimeMs:2000,reasonCode:'test'});
 const before=await sources(scope);const view=(await reader.sync(scope)).view;
 assert.equal(view.data.round.totalTickets,'5');assert.equal(view.data.round.status,'closed');assert.deepEqual(await sources(scope),before);
 assert.equal((await writer.initialize(scope,participationInitialization())).created,false);
});
test('parallel identical syncs across database pools create only one new checkpoint',async()=>{
 const scope=await init('parallel');await buy(scope);const otherPool=createLocalPool(await readLocalConfig());
 try{const other=new PersistentParticipationReadRuntime(new PgScenarioStore(otherPool));const results=await Promise.all([reader.sync(scope),other.sync(scope),reader.sync(scope)]);
 assert.equal(results.filter(r=>r.applied).length,1);assert.equal((await reader.inspect(scope)).revision,0);}finally{await otherPool.end();}
});
test('concurrent execute and sync have a consistent prefix, then a sync converges without changing funds',async()=>{
 const scope=await init('race');const tx=(await writer.apply(scope,submitCommand(scope))).transaction;await writer.apply(scope,approveCommand(scope,tx));
 await Promise.all([writer.apply(scope,executeCommand(scope,tx)),reader.sync(scope)]);
 const view=await reader.inspect(scope);assert.ok([2,3].includes(view.checkpoint.journalRevision));
 assert.equal(view.data.entries.length,view.checkpoint.journalRevision===3?1:0);
 const before=await sources(scope);await reader.sync(scope);assert.equal((await reader.round(scope)).round.totalTickets,'2');assert.deepEqual(await sources(scope),before);
});
test('queries use fixed account pages while durable sync and source updates continue',async()=>{
 const scope=await init('pages');await buy(scope,'a');await buy(scope,'b');await buy(scope,'bob','2','bob');await reader.sync(scope);
 const query=reader.entries(scope,{maxSnapshots:3,maxPageSize:2});const page=await query.read(scope,pageQuery(scope));
 await buy(scope,'c');await reader.sync(scope);
 const second=await query.read(scope,pageQuery(scope,{cursor:page.page.nextCursor}));assert.equal(second.page.total,2);assert.equal(second.items[0].accountId,'alice');
 assert.deepEqual(second.snapshot,page.snapshot);assert.equal((await query.read(scope,pageQuery(scope))).page.total,3);
});
async function failProjectionWrites(scope,action){
 await owner.query(`CREATE FUNCTION play402_local_v1.batch10_reject_read() RETURNS trigger LANGUAGE plpgsql AS $$
 BEGIN IF NEW.scope_key=TG_ARGV[0] AND NEW.namespace='participation-read-model' THEN RAISE EXCEPTION 'private-read-sql'; END IF; RETURN NEW; END $$`);
 const literal="'"+scenarioKey(scope).replaceAll("'","''")+"'";
 await owner.query(`CREATE TRIGGER batch10_reject_read BEFORE INSERT OR UPDATE ON play402_local_v1.snapshots FOR EACH ROW EXECUTE FUNCTION play402_local_v1.batch10_reject_read(${literal})`);
 try{await action();}finally{await owner.query('DROP TRIGGER batch10_reject_read ON play402_local_v1.snapshots');await owner.query('DROP FUNCTION play402_local_v1.batch10_reject_read()');}
}
test('failed first or subsequent sync leaves no partial projection and preserves all source records',async()=>{
 const scope=await init('sql');await buy(scope);let before=await store.read(scope);
 await failProjectionWrites(scope,async()=>{await assert.rejects(reader.sync(scope),e=>e.code==='STORAGE_FAILURE'&&!e.message.includes('private'));assert.deepEqual(await store.read(scope),before);});
 await reader.sync(scope);await buy(scope,'more');before=await store.read(scope);
 await failProjectionWrites(scope,async()=>{await assert.rejects(reader.sync(scope),{code:'STORAGE_FAILURE'});assert.deepEqual(await store.read(scope),before);});
 assert.equal((await reader.sync(scope)).view.data.entries.length,2);
});
test('lost response after real sync COMMIT is unknown and retry does not create another checkpoint',async()=>{
 const scope=await init('ack');await buy(scope);const before=await sources(scope),faultPool=createLocalPool(await readLocalConfig());let injected=false;
 faultPool.on('connect',client=>{const original=client.query;client.query=(...args)=>{
  const sql=typeof args[0]==='string'?args[0]:args[0]?.text;const result=Reflect.apply(original,client,args);
  if(!injected&&sql?.trim().toLowerCase()==='commit'){injected=true;return Promise.resolve(result).then(()=>{throw Error('private-read-ack');});}return result;
 };});
 try{await assert.rejects(new PersistentParticipationReadRuntime(new PgScenarioStore(faultPool)).sync(scope),{code:'WRITE_OUTCOME_UNKNOWN'});assert.equal(injected,true);
 assert.equal((await reader.inspect(scope)).revision,0);assert.equal((await reader.sync(scope)).applied,false);assert.deepEqual(await sources(scope),before);}finally{await faultPool.end();}
});
test('actual writer interruption before COMMIT preserves the previous query data and source balances', {timeout:20000},async()=>{
 const scope=await init('killed');await reader.sync(scope);await buy(scope);const before=await store.read(scope);
 const child=fork('tests/postgres/participation-read-interrupt-worker.ts',[JSON.stringify(scope)],{cwd:projectDirectory,execArgv:['--import','tsx'],stdio:['ignore','ignore','ignore','ipc']});
 try{const [message]=await once(child,'message',{signal:AbortSignal.timeout(10000)});assert.equal(message.stage,'before-commit');
 const exited=once(child,'exit');child.kill('SIGKILL');await exited;
 assert.deepEqual(await store.read(scope),before);assert.equal((await reader.sync(scope)).applied,true);
 }finally{if(child.exitCode===null&&child.signalCode===null)child.kill('SIGKILL');}
});
test('corrupt derived data is rejected rather than repaired by sync; source data remains intact',async()=>{
 const scope=await init('corrupt');await buy(scope);await reader.sync(scope);const before=await sources(scope);
 const original=(await store.read(scope)).find(row=>row.key.namespace==='participation-read-model'),corrupt=structuredClone(original);
 corrupt.value.data.entries[0].accountId='bob';corrupt.digest=captureJson({schemaVersion:1,key:corrupt.key,revision:corrupt.revision,valueDigest:captureJson(corrupt.value).digest}).digest;
 await owner.query("UPDATE play402_local_v1.snapshots SET snapshot=$2::jsonb WHERE scope_key=$1 AND namespace='participation-read-model'",[scenarioKey(scope),JSON.stringify(corrupt)]);
 try{await assert.rejects(reader.inspect(scope),{code:'CHECKPOINT_INVALID'});await assert.rejects(reader.sync(scope),{code:'CHECKPOINT_INVALID'});assert.deepEqual(await sources(scope),before);}
 finally{await owner.query("UPDATE play402_local_v1.snapshots SET snapshot=$2::jsonb WHERE scope_key=$1 AND namespace='participation-read-model'",[scenarioKey(scope),JSON.stringify(original)]);}
});
test('unknown records cannot hide behind the optional read snapshot',async()=>{
 const scope=await init('unknown');await reader.sync(scope);
 await store.mutate(scope,session=>session.compareAndSwap({scope,namespace:'unknown',recordId:'data'},null,{unexpected:true}));
 const before=await store.read(scope);await assert.rejects(reader.sync(scope),{code:'CHECKPOINT_INVALID'});await assert.rejects(writer.inspect(scope),{code:'CHECKPOINT_INVALID'});assert.deepEqual(await store.read(scope),before);
});
test('new connection and separate CLI process read the same persisted projection',async()=>{
 const scope=participationScope(`b10-${runId}-cli`,{environmentId:'local-participation'});await writer.initialize(scope,participationInitialization());const tx=await buy(scope);
 const run=promisify(execFile);const cli=async command=>JSON.parse((await run(process.execPath,['--import','tsx','scripts/local-participation-read.ts',command,scope.scenarioId],{cwd:projectDirectory})).stdout);
 assert.equal((await cli('sync')).applied,true);assert.equal((await cli('sync')).applied,false);
 const pool2=createLocalPool(await readLocalConfig());try{const other=new PersistentParticipationReadRuntime(new PgScenarioStore(pool2));
 assert.deepEqual(await cli('inspect'),await other.inspect(scope));assert.equal((await other.transaction(scope,txQuery(scope,tx))).recordSync.state,'synced');
 }finally{await pool2.end();}
});
test('offline database cannot become empty round or a confirmed query result',async()=>{
 const pool2=createLocalPool(await readLocalConfig());await pool2.end();const offline=new PersistentParticipationReadRuntime(new PgScenarioStore(pool2));
 await assert.rejects(offline.inspect(scopeFor('offline')),{code:'STORAGE_FAILURE'});await assert.rejects(offline.sync(scopeFor('offline')),{code:'STORAGE_FAILURE'});
});

test('review: transaction query identity is captured before waiting for its database read',async()=>{
 const scope=await init('capture'),tx=await buy(scope);let unblock;
 const delayed={read:async s=>{await new Promise(resolve=>{unblock=resolve;});return store.read(s);}};
 const runtime=new PersistentParticipationReadRuntime(delayed),input=structuredClone(txQuery(scope,tx));
 const pending=runtime.transaction(scope,input);input.viewer.accountId='bob';input.transaction.id='changed';unblock();
 const result=await pending;assert.equal(result.viewer.accountId,'alice');assert.equal(result.transaction.ref.id,tx.ref.id);
});
