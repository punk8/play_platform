import { parseScenarioScope } from '../src/modules/foundation/context';
import { createLocalPool,readLocalConfig } from '../src/server/local-pg/config';
import { PgScenarioStore } from '../src/server/local-pg/scenario-store';
import { PersistentParticipationRuntime } from '../src/server/local-pg/participation-runtime';

async function readInput(): Promise<unknown> {
  if(process.stdin.isTTY) throw new Error('Explicit JSON input required.');
  const chunks: Buffer[]=[];let bytes=0;
  for await(const chunk of process.stdin){bytes+=chunk.length;if(bytes>65536)throw new Error('Input too large.');chunks.push(Buffer.from(chunk));}
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}
async function main(){
  const [command,scenarioId]=process.argv.slice(2);
  if(process.argv.length!==4||!['initialize','inspect','apply','advance','transaction','balance'].includes(command))throw new Error('Invalid command.');
  const scope=parseScenarioScope({mode:'local-mock',schemaVersion:1,environmentId:'local-participation',scenarioId,scenarioRevision:0});
  const input=command==='inspect'?undefined:await readInput();
  const pool=createLocalPool(await readLocalConfig());const runtime=new PersistentParticipationRuntime(new PgScenarioStore(pool));
  try {
    let result;
    if(command==='initialize')result=await runtime.initialize(scope,input);
    else if(command==='inspect')result=await runtime.inspect(scope);
    else if(command==='apply')result=await runtime.apply(scope,input);
    else if(command==='advance')result=await runtime.advanceClock(scope,input);
    else if(command==='transaction')result=await runtime.transaction(scope,input);
    else result=await runtime.balance(scope,input);
    process.stdout.write(JSON.stringify(result)+'\n');
  } finally {await pool.end();}
}
main().catch(()=>{
  process.stderr.write('Local participation command failed. Inspect the original scenario and request before retrying; no automatic reset or resubmission was performed.\n');
  process.exitCode=1;
});
