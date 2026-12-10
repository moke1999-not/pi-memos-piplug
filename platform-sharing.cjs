const { createServer } = require('node:http');
const store = require('./platform-store.cjs');
const local = require('./local-memory.cjs');

async function startSharing({ directory, port = 18808, validate = async () => true }) {
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('共享端口无效。');
  const rates = new Map();
  let active = 0;
  let closing = false;
  const reject = (status, message) => Object.assign(new Error(message), { status });
  const server = createServer(async (req, res) => {
    const send = (status, body) => { if (!res.destroyed) res.writeHead(status, {'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store','X-Content-Type-Options':'nosniff'}).end(JSON.stringify(body)); };
    active++;
    try {
      if (active > 8) throw reject(503,'请求过多，请稍后重试。');
      const address = server.address();
      if (req.headers.origin || req.headers.host !== '127.0.0.1:' + address.port || req.socket.remoteAddress !== '127.0.0.1') throw reject(403,'仅接受直接本机客户端请求。');
      if (req.method !== 'POST' || req.url !== '/v1/memory' || req.headers['content-type']?.split(';')[0] !== 'application/json') throw reject(404,'接口不存在。');
      const token = /^Bearer (msk_[a-f0-9]{64})$/.exec(req.headers.authorization ?? '')?.[1];
      const client = store.withStore(directory,{},db=>store.authenticate(db,token));
      if (!client) throw reject(401,'客户端令牌无效或已撤销。');
      const now = Date.now();
      for (const [key, value] of rates) if (now - value.at >= 60000) rates.delete(key);
      const rate = rates.get(client.id) ?? {at:now,n:0}; rates.set(client.id,rate);
      if (++rate.n > 60) throw reject(429,'每个客户端每分钟最多 60 个请求。');
      if (!await validate()) throw reject(403,'宿主配置已改变；请重新确认并启动共享。');
      const parts=[];let size=0;
      for await (const chunk of req) { size+=chunk.length; if(size>32768)throw reject(413,'请求不能超过 32 KiB。');parts.push(chunk); }
      let input;try {input=JSON.parse(Buffer.concat(parts).toString('utf8'));} catch {throw reject(400,'JSON 无效。');}
      if(!input || typeof input!=='object' || Array.isArray(input))throw reject(400,'请求参数无效。');
      const fields = {list:['page','limit','kind'],search:['text','kind','limit'],get:['memoryId'],append:['text','kind'],graph:['query','nodeId','depth','limit'],images:['page','limit'],image_get:['assetId']};
      if(!Object.hasOwn(fields,input.action)||Object.keys(input).some(k=>!['action','grant',...fields[input.action]].includes(k)))throw reject(400,'操作或参数不受支持。');
      if(!Number.isInteger(input.grant)||input.grant<0||input.grant>=client.grants.length)throw reject(403,'请指定获授权的 grant 序号。');
      const grant=client.grants[input.grant];store.scopeArgs(grant);
      const permission=input.action==='append'?'append':'read';
      if(!grant.permissions.includes(permission))throw reject(403,'此客户端没有该操作权限。');
      // Finish the asynchronous host check before the final grant read and operation.
      if (!await validate() || closing) throw reject(403,'宿主配置或共享状态已改变。');
      const current=store.withStore(directory,{},db=>store.authenticate(db,token));
      if(!current||JSON.stringify(current.grants)!==JSON.stringify(client.grants))throw reject(403,'客户端授权已改变。');
      let result;
      if(input.action==='list') {store.pageInput({page:input.page,limit:input.limit??10});result=local.withLocalStore(directory,{},db=>local.list(db,grant,{page:input.page??1,limit:input.limit??10,kind:input.kind??'text'}));}
      if(input.action==='search') result=local.withLocalStore(directory,{},db=>local.fullTextSearch(db,grant,store.text(input.text),{kind:input.kind??'memory',limit:input.limit??10}));
      if(input.action==='get') result=local.withLocalStore(directory,{},db=>local.get(db,grant,store.id(input.memoryId)));
      if(input.action==='append') {const kind=input.kind??'text';if(!['text','preference','tool','skill'].includes(kind))throw reject(400,'记忆分类无效。');result=local.withLocalStore(directory,{write:true},db=>({memoryId:local.add(db,grant,store.text(input.text),kind)}));store.withStore(directory,{write:true},db=>store.audit(db,grant,'client.append',client.id));}
      if(input.action==='graph') {const graph=store.withStore(directory,{},db=>store.graph(db,grant,input));const currentMemory=id=>{const m=local.withLocalStore(directory,{},db=>local.get(db,grant,id));if(m.supersededBy)throw new Error('历史证据');};const ids=new Set();let omitted=0;for(const node of graph.nodes)try{if(node.kind==='memory')currentMemory(node.ref_id);if(node.kind==='image')store.withStore(directory,{},db=>store.getAsset(db,grant,node.ref_id));ids.add(node.id);}catch{omitted++;}result={...graph,nodes:graph.nodes.filter(n=>ids.has(n.id)),edges:graph.edges.filter(e=>{if(!ids.has(e.from_id)||!ids.has(e.to_id))return false;try{if(e.evidence_id)currentMemory(e.evidence_id);return true;}catch{omitted++;return false;}}),omittedHistorical:omitted};}
      if(input.action==='images') result=store.withStore(directory,{},db=>store.paged(db,'assets',grant,input,'id,filename,mime,caption,sha256,created_at'));
      if(input.action==='image_get') result=store.withStore(directory,{},db=>{const a=store.getAsset(db,grant,input.assetId);return {id:a.id,filename:a.filename,mime:a.mime,base64:Buffer.from(a.bytes).toString('base64')};});
      send(200,{result});
    } catch(error) {send(error.status??400,{error:error.status?error.message:'请求无效或目标当前不可用。'});}
    finally {active--;}
  });
  server.maxConnections=16;server.maxHeadersCount=20;server.headersTimeout=5000;server.requestTimeout=10000;server.keepAliveTimeout=1000;
  await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(port,'127.0.0.1',()=>{server.removeListener('error',reject);resolve();});});
  // A later socket/listener error must not become an unhandled process error.
  server.on('error',()=>{});
  return {port:server.address().port,close:()=>new Promise(resolve=>{closing=true;server.close(resolve);server.closeAllConnections();})};
}
module.exports={startSharing};
