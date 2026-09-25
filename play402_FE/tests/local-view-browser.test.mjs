import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import vm from 'node:vm';
const {build}=createRequire(import.meta.resolve('tsx/package.json'))('esbuild');
test('local read controller browser bundle excludes server, PostgreSQL, Node globals and the legacy demo/wallet',async()=>{
 const bundle=await build({entryPoints:['src/adapters/client/local-view-controller.ts'],bundle:true,platform:'browser',target:'es2022',
  format:'iife',globalName:'LocalView',write:false,metafile:true,logLevel:'silent'});
 const inputs=Object.keys(bundle.metafile.inputs);
 assert.ok(inputs.length>7);assert.ok(inputs.every(path=>path.startsWith('src/adapters/client/')||path.startsWith('src/modules/foundation/')));
 assert.ok(Object.values(bundle.metafile.outputs).every(output=>output.imports.length===0));
 const context=vm.createContext({TextEncoder,TextDecoder});vm.runInContext(bundle.outputFiles[0].text,context,{timeout:1000});
 assert.equal(vm.runInContext('typeof LocalView.LocalViewController',context),'function');
 assert.equal(vm.runInContext('[typeof process,typeof Buffer,typeof require].join(",")',context),'undefined,undefined,undefined');
});
