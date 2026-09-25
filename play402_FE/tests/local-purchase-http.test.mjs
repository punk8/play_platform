import assert from 'node:assert/strict';
import test from 'node:test';
import http from 'node:http';
import { createLocalPurchaseServer, trustedLocalUpgrade } from '../src/server/local-purchase/http.ts';
import { purchaseHarness,purchaseCode } from './local-purchase-fixtures.mjs';

async function open(){const h=await purchaseHarness();let previews=0;
 const server=createLocalPurchaseServer(h.service,0,async(_req,res)=>{previews++;res.end('preview');});
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));const port=server.address().port,origin='http://127.0.0.1:'+port;
 const request=(extra={})=>new Promise((resolve,reject)=>{const body=extra.body??JSON.stringify(h.body('connect',{accessCode:purchaseCode}));
 const req=http.request({host:'127.0.0.1',port,path:extra.path??'/local-buy/api',method:extra.method??'POST',
  headers:{Host:'127.0.0.1:'+port,Origin:origin,'Content-Type':'application/json','X-Local-Purchase':'1',...extra.headers}},res=>{
  let text='';res.on('data',chunk=>{text+=chunk;});res.on('end',()=>resolve({status:res.statusCode,headers:res.headers,text}));});req.on('error',reject);req.end(body);});
 const close=async()=>{h.service.close();await new Promise(resolve=>server.close(resolve));server.closeAllConnections();};
 return {...h,server,origin,request,close,previews:()=>previews};
}
test('purchase HTTP authentication uses strict scoped HttpOnly cookies and no-store replies',async()=>{
 const h=await open();try{const reply=await h.request();assert.equal(reply.status,200);assert.match(reply.headers['set-cookie'][0],/Path=\/local-buy; HttpOnly; SameSite=Strict/);
 assert.equal(reply.headers['cache-control'],'no-store');assert.equal(reply.headers['access-control-allow-origin'],undefined);
 assert.equal(reply.text.includes(purchaseCode),false);const cookie=reply.headers['set-cookie'][0].split(';')[0];
 assert.equal((await h.request({body:JSON.stringify(h.body('overview',{accountId:'alice'})),headers:{Cookie:cookie}})).status,200);
 }finally{await h.close();}
});
test('purchase HTTP rejects wrong Host, Origin, forwarded identity and missing explicit JSON request marker',async()=>{
 const h=await open();try{for(const headers of [{Host:'attacker.test'},{Origin:'https://attacker.test'},{'X-Forwarded-For':'127.0.0.1'},{'X-Local-Purchase':''},{'Sec-Fetch-Site':'cross-site'}]){
 assert.equal((await h.request({headers})).status,403);}assert.deepEqual(h.reads,[]);}finally{await h.close();}
});
test('purchase HTTP rejects absolute-form origin substitution even with a valid Host',async()=>{
 const h=await open();try{assert.equal((await h.request({path:'http://attacker.test/local-buy/api',headers:{Origin:'http://attacker.test'}})).status,403);}finally{await h.close();}
});
test('purchase HTTP rejects encoded or normalized path aliases before forwarding static assets',async()=>{
 const h=await open();try{for(const path of ['/_next/static/%2e%2e%2f%2e%2e%2fapi/spins','/_next/static/../../api/spins','/local-buy%2fapi']){
  assert.equal((await h.request({path,method:'GET',body:''})).status,403);
 }assert.equal(h.previews(),0);}finally{await h.close();}
});
test('local preview only upgrades the installed Next HMR path with the trusted local origin',()=>{
 const req={rawHeaders:['Host','127.0.0.1:4312'],socket:{remoteAddress:'127.0.0.1'},headers:{host:'127.0.0.1:4312',origin:'http://127.0.0.1:4312'},url:'/_next/hmr?id=example'};
 assert.equal(trustedLocalUpgrade(req,4312),true);
 for(const url of ['/api/spins','/_next/image','/_next/webpack-hmr','/_next/hmr/extra','//_next/hmr'])assert.equal(trustedLocalUpgrade({...req,url},4312),false);
 assert.equal(trustedLocalUpgrade({...req,headers:{...req.headers,origin:'https://foreign.example'}},4312),false);
 assert.equal(trustedLocalUpgrade({...req,headers:{...req.headers,'x-forwarded-for':'127.0.0.1'}},4312),false);
});
test('purchase HTTP limits methods, media types, malformed JSON, query strings and body bytes',async()=>{
 const h=await open();try{
 for(const patch of [{method:'GET'},{method:'OPTIONS'},{headers:{'Content-Type':'text/plain'}},{body:'{'},{path:'/local-buy/api?account=alice'},{body:'a'.repeat(9000)}]){
  assert.ok([400,405,413].includes((await h.request(patch)).status));
 }}finally{await h.close();}
});
test('local listener does not expose legacy APIs, Next image proxy or unapproved routes',async()=>{
 const h=await open();try{
 for(const path of ['/','/api/spins','/lucky-draw','/paywall','/_next/image?url=/api/spins','/local-buy/unknown']){
  assert.equal((await h.request({path,method:'GET',body:''})).status,404,path);
 }
 assert.equal(h.previews(),0);assert.equal((await h.request({path:'/local-buy',method:'GET',body:''})).status,200);
 assert.equal(h.previews(),1);
 }finally{await h.close();}
});
