import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {createRequire} from 'node:module';
const require=createRequire(import.meta.url),s=require('../platform-store.cjs'),local=require('../local-memory.cjs'),{startSharing}=require('../platform-sharing.cjs');
const scope={scope:'a'.repeat(64),cubeId:'pi-project-'+ 'b'.repeat(64),library:'default'};
test('loopback sharing enforces per-client grants, append-only writes, origin denial and immediate revocation',async t=>{const dir=await mkdtemp(join(process.env.PI_SCRATCH_DIR||process.env.TEMP,'memos-share-'));t.after(()=>rm(dir,{recursive:true,force:true}));local.initialize(dir);const clients=s.withStore(dir,{write:true},db=>[s.createClient(db,{name:'reader',grants:[{...scope,permissions:['read']}]}),s.createClient(db,{name:'writer',grants:[{...scope,permissions:['read','append']}]})]);let valid=true;const server=await startSharing({directory:dir,port:0,validate:async()=>valid});t.after(()=>server.close());const post=async(token,input,headers={})=>fetch('http://127.0.0.1:'+server.port+'/v1/memory',{method:'POST',headers:{'Content-Type':'application/json',Authorization:'Bearer '+token,...headers},body:JSON.stringify(input)});assert.equal((await post('bad',{action:'list',grant:0})).status,401);assert.equal((await post(clients[0].token,{action:'append',grant:0,text:'no'})).status,403);const write=await post(clients[1].token,{action:'append',grant:0,text:'controlled memory'});assert.equal(write.status,200);const memoryId=(await write.json()).result.memoryId;const read=await post(clients[0].token,{action:'search',grant:0,text:'controlled'});assert.equal((await read.json()).result.memories[0].memoryId,memoryId);assert.equal((await post(clients[0].token,{action:'get',grant:1,memoryId})).status,403);assert.equal((await post(clients[0].token,{action:'get',grant:0,memoryId,scope:'c'.repeat(64)})).status,400);assert.equal((await post(clients[0].token,{action:'list',grant:0},{Origin:'https://evil.example'})).status,403);s.withStore(dir,{write:true},db=>s.revokeClient(db,clients[0].id));assert.equal((await post(clients[0].token,{action:'list',grant:0})).status,401);valid=false;assert.equal((await post(clients[1].token,{action:'list',grant:0})).status,403);});
test('stopping sharing closes a slow unfinished request instead of waiting for its body',async t=>{const {createConnection}=await import('node:net');const dir=await mkdtemp(join(process.env.PI_SCRATCH_DIR||process.env.TEMP,'memos-share-slow-'));local.initialize(dir);const client=s.withStore(dir,{write:true},db=>s.createClient(db,{name:'reader',grants:[{...scope,permissions:['read']}]}));let authorized;const seen=new Promise(resolve=>authorized=resolve);const server=await startSharing({directory:dir,port:0,validate:async()=>{authorized();return true;}});const socket=createConnection({host:'127.0.0.1',port:server.port});socket.on('error',()=>{});t.after(async()=>{socket.destroy();await server.close();await rm(dir,{recursive:true,force:true});});await new Promise(resolve=>socket.once('connect',resolve));socket.write('POST /v1/memory HTTP/1.1\r\nHost: 127.0.0.1:'+server.port+'\r\nContent-Type: application/json\r\nAuthorization: Bearer '+client.token+'\r\nContent-Length: 1000\r\n\r\n{');await seen;await Promise.race([server.close(),new Promise((_,reject)=>{const timer=setTimeout(()=>reject(new Error('shutdown waited for slow body')),1000);timer.unref();})]);assert.equal(local.withLocalStore(dir,{},db=>local.list(db,scope,{kind:'text'})).total,0);});

test('a revocation during the final host check prevents an in-flight append', { timeout: 5000 }, async t => {
  const directory = await mkdtemp(join(process.env.PI_SCRATCH_DIR, 'memos-share-revoke-'));
  local.initialize(directory);
  const client = s.withStore(directory, { write: true }, db => s.createClient(db, { name: 'writer', grants: [{ ...scope, permissions: ['append'] }] }));
  const checking = Promise.withResolvers();
  const resume = Promise.withResolvers();
  let checks = 0;
  const server = await startSharing({ directory, port: 0, validate: async () => {
    if (++checks === 2) { checking.resolve(); await resume.promise; }
    return true;
  } });
  t.after(async () => { resume.resolve(); await server.close(); await rm(directory, { recursive: true, force: true }); });
  const request = fetch('http://127.0.0.1:' + server.port + '/v1/memory', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + client.token },
    body: JSON.stringify({ action: 'append', grant: 0, text: 'revoked while waiting' }),
    signal: AbortSignal.timeout(4000),
  });
  await Promise.race([checking.promise, request.then(() => assert.fail('append did not reach the final host check'))]);
  s.withStore(directory, { write: true }, db => s.revokeClient(db, client.id));
  resume.resolve();
  assert.equal((await request).status, 403);
  assert.equal(local.withLocalStore(directory, {}, db => local.list(db, scope, { kind: 'text' })).total, 0);
});
