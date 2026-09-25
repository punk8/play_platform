import assert from 'node:assert/strict';
import test, { before } from 'node:test';
import { createRequire } from 'node:module';
import vm from 'node:vm';
import { clientParticipationSetup, clone } from './client-participation-fixtures.mjs';

// Use the already-locked tsx dependency. No install or emitted bundle files.
const requireFromTsx=createRequire(import.meta.resolve('tsx/package.json'));
const {build}=requireFromTsx('esbuild');
let bundle,context;
before(async()=>{
 bundle=await build({stdin:{contents:`export * from './src/adapters/client/participation-view-contract.ts';
export * from './src/adapters/client/participation-response-gate.ts';`,resolveDir:process.cwd(),sourcefile:'participation-client-entry.ts'},
  bundle:true,platform:'browser',target:'es2022',format:'iife',globalName:'ParticipationClient',write:false,metafile:true,logLevel:'silent'});
 context=vm.createContext({TextEncoder});
 vm.runInContext(bundle.outputFiles[0].text,context,{timeout:1000});
});
const inBrowser=(script,value)=>{
 // JSON.parse inside the isolated realm avoids sharing Node object prototypes.
 context.serialized=JSON.stringify(value);
 return JSON.parse(JSON.stringify(vm.runInContext(`(()=>{const input=JSON.parse(serialized);return (${script});})()`,context,{timeout:1000})));
};
test('browser bundle contains only client and foundation runtime modules, no server or Node dependencies',()=>{
 const inputs=Object.keys(bundle.metafile.inputs).filter(path=>path!=='participation-client-entry.ts');
 assert.equal(inputs.length,7);
 assert.ok(inputs.every(path=>path.startsWith('src/adapters/client/participation-')||path.startsWith('src/modules/foundation/')));
 assert.ok(Object.values(bundle.metafile.outputs).every(output=>output.imports.length===0));
 assert.deepEqual(inBrowser('[typeof process,typeof Buffer,typeof require,typeof fetch]',null),['undefined','undefined','undefined','undefined']);
 assert.ok(bundle.outputFiles[0].contents.byteLength>0);
});
test('browser bundle parses actual serialized round, transaction and account pages without Node globals',async()=>{
 const h=await clientParticipationSetup(),tx=h.ledger.read().transactions[0];
 for(const [fn,value]of [['parseParticipationRoundResult',h.roundResult()],['parseParticipationTransactionResult',h.transactionResult(tx)],['parseParticipationPage',await h.page()]]){
  assert.deepEqual(inBrowser(`ParticipationClient.${fn}(input.value,input.binding)`,{value,binding:h.binding()}),clone(value));
 }
});
test('browser bundle isolates late responses, rejects altered amounts and accepts the valid fixed next page',async()=>{
 const h=await clientParticipationSetup(),first=await h.page(),nextReq=h.request({cursor:first.page.nextCursor}),next=await h.page(nextReq);
 const data={request:h.request(),first,nextReq,next},result=inBrowser(`(()=>{
 const gate=new ParticipationClient.ParticipationResponseGate();
 const old=gate.begin(input.request),current=gate.begin(input.nextReq,input.first);
 const ignored=gate.receive(old,input.first);
 const bad=JSON.parse(JSON.stringify(input.next));bad.items[0].amountAtoms='1';
 const rejected=gate.receive(current,bad),accepted=gate.receive(current,input.next);
 return [ignored.kind,rejected.kind,accepted.kind,accepted.value.page.offset,Object.isFrozen(accepted.value.items[0])];
})()`,data);
 assert.deepEqual(result,['ignored','rejected','accepted',1,true]);
});
test('browser bundle keeps transport failure separate from a purchase result and drops obsolete errors',async()=>{
 const h=await clientParticipationSetup(),result=inBrowser(`(()=>{
 const gate=new ParticipationClient.ParticipationResponseGate(),old=gate.begin(input),current=gate.begin(input);
 return [gate.receiveTransportFailure(old),gate.receiveTransportFailure(current)];
})()`,h.roundRequest());
 assert.deepEqual(result,[{kind:'ignored'},{kind:'accepted-transport-error',requestId:'read'}]);
});
