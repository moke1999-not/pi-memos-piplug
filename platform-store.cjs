const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID, randomBytes, timingSafeEqual } = require('node:crypto');
const local = require('./local-memory.cjs');
const fileName = 'memos-platform.sqlite';
const applicationId = 0x50494d58;
const scopeSql = 'scope=? AND cube_id=? AND library=?';
const definitions = [
  `CREATE TABLE nodes (id TEXT PRIMARY KEY,scope TEXT NOT NULL,cube_id TEXT NOT NULL,library TEXT NOT NULL,kind TEXT NOT NULL,label TEXT NOT NULL,ref_id TEXT,created_at INTEGER NOT NULL) STRICT`,
  `CREATE INDEX nodes_scope ON nodes(scope,cube_id,library)`,
  `CREATE TABLE edges (id TEXT PRIMARY KEY,scope TEXT NOT NULL,cube_id TEXT NOT NULL,library TEXT NOT NULL,from_id TEXT NOT NULL,to_id TEXT NOT NULL,relation TEXT NOT NULL,evidence_id TEXT,created_at INTEGER NOT NULL,FOREIGN KEY(from_id) REFERENCES nodes(id) ON DELETE CASCADE,FOREIGN KEY(to_id) REFERENCES nodes(id) ON DELETE CASCADE) STRICT`,
  `CREATE INDEX edges_scope ON edges(scope,cube_id,library,from_id,to_id)`,
  `CREATE TABLE assets (id TEXT PRIMARY KEY,scope TEXT NOT NULL,cube_id TEXT NOT NULL,library TEXT NOT NULL,filename TEXT NOT NULL,mime TEXT NOT NULL,bytes BLOB NOT NULL,sha256 TEXT NOT NULL,caption TEXT NOT NULL,created_at INTEGER NOT NULL,UNIQUE(scope,cube_id,library,sha256)) STRICT`,
  `CREATE TABLE asset_vectors (model_key TEXT NOT NULL,asset_id TEXT NOT NULL,dimension INTEGER NOT NULL,vector TEXT NOT NULL,PRIMARY KEY(model_key,asset_id),FOREIGN KEY(asset_id) REFERENCES assets(id) ON DELETE CASCADE) STRICT`,
  `CREATE TABLE jobs (id TEXT PRIMARY KEY,scope TEXT NOT NULL,cube_id TEXT NOT NULL,library TEXT NOT NULL,type TEXT NOT NULL,target TEXT NOT NULL,payload TEXT NOT NULL,status TEXT NOT NULL,progress TEXT NOT NULL,result TEXT,error TEXT,attempts INTEGER NOT NULL,created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL) STRICT`,
  `CREATE INDEX jobs_scope ON jobs(scope,cube_id,library,created_at DESC)`,
  `CREATE TABLE clients (id TEXT PRIMARY KEY,name TEXT NOT NULL,token_hash TEXT NOT NULL,grants TEXT NOT NULL,revoked INTEGER NOT NULL,created_at INTEGER NOT NULL) STRICT`,
  `CREATE TABLE settings (key TEXT PRIMARY KEY,value TEXT NOT NULL) STRICT`,
  `CREATE TABLE events (id INTEGER PRIMARY KEY,scope TEXT NOT NULL,cube_id TEXT NOT NULL,library TEXT NOT NULL,op TEXT NOT NULL,detail TEXT NOT NULL,created_at INTEGER NOT NULL) STRICT`,
];
function hash(value) { return createHash('sha256').update(value).digest('hex'); }
function text(value, max = 4000, blank = false) {
  if (typeof value !== 'string' || value.length > max || (!blank && !value.trim()) || /[\u0000]/.test(value) || !value.isWellFormed()) throw new Error('文本为空、过长或无效。');
  return value;
}
function id(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_:-]{1,180}$/.test(value)) throw new Error('记录 ID 无效。');
  return value;
}
function scopeArgs(scope) {
  if (!/^[a-f0-9]{64}$/.test(scope?.scope ?? '') || !/^pi-(?:project|shared|named|session)-[a-f0-9]{64}$/.test(scope?.cubeId ?? '') ||
    !/^[A-Za-z0-9\u3400-\u9fff][A-Za-z0-9_\u3400-\u9fff-]{0,39}$/.test(scope?.library ?? '')) throw new Error('记忆范围无效。');
  return [scope.scope, scope.cubeId, scope.library];
}
function safeFile(filename, missing = false) {
  let stat;
  try { stat = fs.lstatSync(filename); } catch (error) { if (missing && error.code === 'ENOENT') return false; throw error; }
  const canonical = fs.realpathSync.native(filename);
  const same = process.platform === 'win32' ? canonical.toLowerCase() === filename.toLowerCase() : canonical === filename;
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || !same) throw new Error('拒绝链接或异常平台数据库文件。');
  return true;
}
function withStore(directory, { write = false } = {}, run) {
  const target = local.withLocalStore(directory, {}, (_db, target) => target);
  const filename = path.join(target.directory, fileName);
  const exists = safeFile(filename, true);
  if (!exists && !write) return run(null);
  for (const suffix of ['-journal', '-wal', '-shm']) if (safeFile(filename + suffix, true) && suffix !== '-journal') throw new Error('平台数据库出现未知 WAL 模式。');
  let created = false;
  if (!exists) { const fd = fs.openSync(filename, 'wx', 0o600); fs.closeSync(fd); created = true; }
  let db;
  try {
    const { DatabaseSync } = require('node:sqlite');
    db = new DatabaseSync(filename, { readOnly: !write, enableForeignKeyConstraints: true, enableDoubleQuotedStringLiterals: false });
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA temp_store=MEMORY; PRAGMA busy_timeout=1500');
    if (created) db.exec(`BEGIN IMMEDIATE; ${definitions.join(';')}; PRAGMA application_id=${applicationId}; PRAGMA user_version=1; COMMIT;`);
    if (db.prepare('PRAGMA application_id').get().application_id !== applicationId || db.prepare('PRAGMA user_version').get().user_version !== 1 ||
      db.prepare('PRAGMA journal_mode').get().journal_mode !== 'delete' ||
      JSON.stringify(db.prepare('SELECT sql FROM sqlite_schema WHERE sql IS NOT NULL').all().map(r => r.sql).sort()) !== JSON.stringify([...definitions].sort())) throw new Error('不支持的平台数据库结构；没有修改原文件。');
    return run(db);
  } catch (error) {
    if (created) { db?.close(); db = null; fs.unlinkSync(filename); }
    throw error;
  } finally { db?.close(); }
}
function transaction(db, run) {
  db.exec('BEGIN IMMEDIATE');
  try { const result = run(); db.exec('COMMIT'); return result; } catch (error) { db.exec('ROLLBACK'); throw error; }
}
function audit(db, scope, op, detail) {
  db.prepare('INSERT INTO events(scope,cube_id,library,op,detail,created_at) VALUES(?,?,?,?,?,?)').run(...scopeArgs(scope), op, text(detail, 1000, true), Date.now());
  db.exec('DELETE FROM events WHERE id NOT IN (SELECT id FROM events ORDER BY id DESC LIMIT 5000)');
}
function pageInput(input = {}) {
  const { page = 1, limit = 20 } = input;
  if (!Number.isSafeInteger(page) || page < 1 || !Number.isSafeInteger(limit) || limit < 1 || limit > 100 || !Number.isSafeInteger((page - 1) * limit)) throw new Error('分页参数无效。');
  return { page, limit, offset: (page - 1) * limit };
}
function paged(db, table, scope, input = {}, columns = '*') {
  if (!['assets', 'jobs', 'nodes', 'edges', 'events'].includes(table)) throw new Error('集合无效。');
  const p = pageInput(input), values = scopeArgs(scope);
  if (!db) return { ...p, total: 0, items: [], hasMore: false };
  const total = db.prepare(`SELECT count(*) n FROM ${table} WHERE ${scopeSql}`).get(...values).n;
  const items = db.prepare(`SELECT ${columns} FROM ${table} WHERE ${scopeSql} ORDER BY created_at DESC,id LIMIT ? OFFSET ?`).all(...values, p.limit, p.offset);
  return { page: p.page, limit: p.limit, total, items, hasMore: p.offset + items.length < total };
}
function validImage(bytes, filename) {
  if (!Buffer.isBuffer(bytes) || !bytes.length || bytes.length > 1024 * 1024) throw new Error('图片必须为 1 MiB 以内的 PNG、JPEG、GIF 或 WebP。');
  const extension = path.extname(filename).toLowerCase();
  const types = { '.png': ['image/png', bytes.subarray(0,8).equals(Buffer.from('89504e470d0a1a0a','hex'))], '.jpg': ['image/jpeg',bytes.subarray(0,3).equals(Buffer.from('ffd8ff','hex'))], '.jpeg': ['image/jpeg',bytes.subarray(0,3).equals(Buffer.from('ffd8ff','hex'))], '.gif': ['image/gif',['GIF87a','GIF89a'].includes(bytes.toString('ascii',0,6))], '.webp': ['image/webp',bytes.toString('ascii',0,4)==='RIFF' && bytes.toString('ascii',8,12)==='WEBP'] };
  if (!types[extension]?.[1]) throw new Error('图片格式与扩展名不符。');
  return types[extension][0];
}
function addAsset(db, scope, { filename, bytes, caption = '' }) {
  filename = text(filename, 200);
  if (filename !== path.basename(filename) || /[\\/:]/.test(filename)) throw new Error('图片名称无效。');
  const mime = validImage(bytes, filename), fingerprint = hash(bytes), args = scopeArgs(scope);
  text(caption, 4000, true);
  const existing = db.prepare(`SELECT id FROM assets WHERE ${scopeSql} AND sha256=?`).get(...args, fingerprint);
  if (existing) return { id: existing.id, reused: true };
  const assetId = randomUUID();
  return transaction(db, () => {
    db.prepare('INSERT INTO assets VALUES(?,?,?,?,?,?,?,?,?,?)').run(assetId,...args,filename,mime,bytes,fingerprint,caption,Date.now());
    audit(db,scope,'image.import',assetId);
    return { id: assetId, reused: false };
  });
}
function getAsset(db, scope, assetId) {
  const row = db?.prepare(`SELECT * FROM assets WHERE ${scopeSql} AND id=?`).get(...scopeArgs(scope),id(assetId));
  if (!row) throw new Error('当前库中找不到图片。');
  return row;
}
function deleteAsset(db, scope, assetId) {
  getAsset(db,scope,assetId);
  return transaction(db, () => {
    const linked = db.prepare(`SELECT id FROM nodes WHERE ${scopeSql} AND kind='image' AND ref_id=?`).all(...scopeArgs(scope),assetId);
    for (const row of linked) db.prepare('DELETE FROM nodes WHERE id=?').run(row.id);
    db.prepare(`DELETE FROM assets WHERE ${scopeSql} AND id=?`).run(...scopeArgs(scope),assetId);
    audit(db,scope,'image.delete',assetId);
    return { deleted: true };
  });
}
function putGraph(db, scope, input) {
  const { nodes, edges } = input ?? {};
  if (!Array.isArray(nodes) || !Array.isArray(edges) || nodes.length > 100 || edges.length > 200 || !nodes.length) throw new Error('关系图须包含 1–100 个节点，最多 200 条关系。');
  const keys = new Map(), args = scopeArgs(scope);
  const prepared = nodes.map(node => {
    const key = id(node.key), kind = node.kind ?? 'entity', label = text(node.label,200).trim();
    if (keys.has(key) || !['entity','memory','image','skill'].includes(kind)) throw new Error('节点类型或标识重复。');
    const ref = kind === 'entity' ? null : id(node.refId);
    const nodeId = hash(JSON.stringify([...args,kind,ref ?? label.normalize('NFKC').toLowerCase()]));
    keys.set(key,nodeId);
    return { id:nodeId,kind,label,ref };
  });
  const links = edges.map(edge => {
    const from = keys.get(edge.from), to = keys.get(edge.to), relation = text(edge.relation,100).trim();
    if (!from || !to || from === to) throw new Error('关系端点无效。');
    const evidence = edge.evidenceId === undefined ? null : id(edge.evidenceId);
    return { id:hash(JSON.stringify([...args,from,to,relation,evidence])),from,to,relation,evidence };
  });
  return transaction(db, () => {
    const writeNode = db.prepare('INSERT INTO nodes VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET label=excluded.label');
    for (const n of prepared) writeNode.run(n.id,...args,n.kind,n.label,n.ref,Date.now());
    const writeEdge = db.prepare('INSERT OR IGNORE INTO edges VALUES(?,?,?,?,?,?,?,?,?)');
    for (const e of links) writeEdge.run(e.id,...args,e.from,e.to,e.relation,e.evidence,Date.now());
    audit(db,scope,'graph.save',`${prepared.length} nodes, ${links.length} edges`);
    return { nodes:prepared.map(n=>({id:n.id,label:n.label})),edges:links.length };
  });
}
function graph(db, scope, { query = '', nodeId, depth = 1, limit = 50 } = {}) {
  text(query,512,true);
  if (!Number.isInteger(depth) || depth < 1 || depth > 3 || !Number.isInteger(limit) || limit < 1 || limit > 200) throw new Error('图查询深度或数量无效。');
  const args = scopeArgs(scope);
  if (!db) return { nodes:[],edges:[],truncated:false };
  let nodes = db.prepare(`SELECT * FROM nodes WHERE ${scopeSql} AND ${nodeId ? 'id=?' : 'instr(lower(label),lower(?))>0'} ORDER BY label,id LIMIT ?`).all(...args,nodeId ? id(nodeId) : query,limit+1);
  let truncated = nodes.length > limit; nodes = nodes.slice(0,limit);
  const found = new Map(nodes.map(n=>[n.id,n])), links = new Map();
  let frontier = nodes.map(n=>n.id);
  for (let step=0; step<depth && frontier.length; step++) {
    const next=[];
    for (const current of frontier) {
      const rows = db.prepare(`SELECT * FROM edges WHERE ${scopeSql} AND (from_id=? OR to_id=?) ORDER BY id LIMIT 501`).all(...args,current,current);
      if(rows.length>500) truncated=true;
      for(const edge of rows.slice(0,500)) {
        const other = edge.from_id===current ? edge.to_id : edge.from_id;
        if(!found.has(other)) {
          if(found.size>=limit) {truncated=true;continue;}
          const node=db.prepare(`SELECT * FROM nodes WHERE ${scopeSql} AND id=?`).get(...args,other);
          if(!node)continue;found.set(other,node);next.push(other);
        }
        if(links.size<1000)links.set(edge.id,edge);else truncated=true;
      }
    }
    frontier=next;
  }
  return {nodes:[...found.values()],edges:[...links.values()],truncated};
}
function removeNode(db,scope,nodeId) {
  const args=scopeArgs(scope);id(nodeId);
  if(!db?.prepare(`SELECT 1 FROM nodes WHERE ${scopeSql} AND id=?`).get(...args,nodeId))throw new Error('当前库中找不到节点。');
  return transaction(db,()=>{db.prepare(`DELETE FROM nodes WHERE ${scopeSql} AND id=?`).run(...args,nodeId);audit(db,scope,'graph.delete',nodeId);return {deleted:true};});
}
function normalizedVector(raw, dimension) {
  if (!Array.isArray(raw) || !raw.length || raw.length>4096 || raw.some(n=>typeof n!=='number'||!Number.isFinite(n)) || (dimension!==undefined&&raw.length!==dimension))throw new Error('多模态向量维度或数值无效。');
  const scale=Math.max(...raw.map(Math.abs));if(!scale)throw new Error('多模态向量不能为零。');
  const v=raw.map(n=>n/scale),norm=Math.sqrt(v.reduce((s,n)=>s+n*n,0));return v.map(n=>n/norm);
}
function vectorKey(connection) { return hash(JSON.stringify([connection.endpoint,connection.model,connection.revision,'jina-multimodal-v1'])); }
function saveAssetVectors(db,scope,key,rows) {
  id(key);const dimension=rows[0]?.vector.length;if(!dimension)return;
  return transaction(db,()=>{
    const statement=db.prepare('INSERT OR REPLACE INTO asset_vectors VALUES(?,?,?,?)');
    for(const row of rows){const asset=getAsset(db,scope,row.id);if(asset.sha256!==row.sha256)throw new Error('图片已改变。');const v=normalizedVector(row.vector,dimension);statement.run(key,row.id,v.length,JSON.stringify(v));}
  });
}
function searchAssets(db,scope,{query='',vector,key,limit=10}={}) {
  text(query,4000,true);if(!Number.isInteger(limit)||limit<1||limit>50)throw new Error('图片结果数量无效。');
  if(!db)return {items:[],indexed:0,total:0};
  const args=scopeArgs(scope), rows=db.prepare(`SELECT id,filename,mime,sha256,caption,created_at FROM assets WHERE ${scopeSql}`).all(...args);
  let hits,indexed=0;
  if(vector){const q=normalizedVector(vector);id(key);const lookup=db.prepare('SELECT vector,dimension FROM asset_vectors WHERE model_key=? AND asset_id=?');hits=[];
    for(const row of rows){const stored=lookup.get(key,row.id);if(!stored)continue;const v=normalizedVector(JSON.parse(stored.vector),q.length);indexed++;hits.push({...row,score:v.reduce((s,n,i)=>s+n*q[i],0),method:'multimodal-cosine'});}
    hits.sort((a,b)=>b.score-a.score||a.id.localeCompare(b.id));
  }else hits=rows.filter(r=>(r.caption+' '+r.filename).toLowerCase().includes(query.toLowerCase())).map(r=>({...r,method:'caption-literal'}));
  return {items:hits.slice(0,limit),indexed,total:rows.length};
}
function enqueue(db,scope,{type,target,payload={}}) {
  if(!['index','embed','multimodal_index','graph_extract','duplicates'].includes(type))throw new Error('作业类型无效。');
  const raw=JSON.stringify({target,payload});if(Buffer.byteLength(raw)>512*1024||/"(?:apiKey|token|password|authorization)"\s*:/i.test(raw))throw new Error('作业参数过大或包含密钥。');
  const jobId=randomUUID(),now=Date.now();
  db.prepare('INSERT INTO jobs VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(jobId,...scopeArgs(scope),type,JSON.stringify(target),JSON.stringify(payload),'queued','等待执行',null,null,0,now,now);
  audit(db,scope,'job.queued',jobId);return {jobId};
}
function getJob(db,scope,jobId) {
  const row=db?.prepare(`SELECT * FROM jobs WHERE ${scopeSql} AND id=?`).get(...scopeArgs(scope),id(jobId));if(!row)throw new Error('当前库中找不到作业。');
  return {...row,target:JSON.parse(row.target),payload:JSON.parse(row.payload),result:row.result?JSON.parse(row.result):null};
}
function updateJob(db,scope,jobId,{status,progress='',result=null,error=null}) {
  const row=getJob(db,scope,jobId);
  const allowed={queued:['running','cancelled','interrupted'],running:['succeeded','failed','cancelled','interrupted'],failed:['queued'],cancelled:['queued'],interrupted:['queued'],succeeded:[]};
  if(status!==row.status&&!allowed[row.status]?.includes(status))throw new Error('作业状态转换无效。');
  text(progress,1000,true);if(error!==null)text(error,1000,true);const encoded=result===null?null:JSON.stringify(result);if(encoded&&Buffer.byteLength(encoded)>2*1024*1024)throw new Error('作业结果过大。');
  db.prepare(`UPDATE jobs SET status=?,progress=?,result=?,error=?,attempts=attempts+?,updated_at=? WHERE ${scopeSql} AND id=?`).run(status,progress,encoded,error,status==='running'&&row.status!=='running'?1:0,Date.now(),...scopeArgs(scope),jobId);
  return {id:jobId,status};
}
function interruptJobs(db) {if(db)db.prepare("UPDATE jobs SET status='interrupted',error='进程已中断；需明确重试，不自动重放模型请求。',updated_at=? WHERE status IN ('queued','running')").run(Date.now());}
function createClient(db,{name,grants}) {
  text(name,100);if(!Array.isArray(grants)||!grants.length||grants.length>20)throw new Error('请选择 1–20 个授权库。');
  const normalized=grants.map(g=>{scopeArgs(g);if(!Array.isArray(g.permissions)||!g.permissions.length||g.permissions.some(v=>!['read','append'].includes(v)))throw new Error('客户端权限无效。');return {scope:g.scope,cubeId:g.cubeId,library:g.library,permissions:[...new Set(g.permissions)]};});
  const token='msk_'+randomBytes(32).toString('hex'),clientId=randomUUID();
  db.prepare('INSERT INTO clients VALUES(?,?,?,?,0,?)').run(clientId,name,hash(token),JSON.stringify(normalized),Date.now());return {id:clientId,name,token,grants:normalized};
}
function clients(db) {return db?db.prepare('SELECT id,name,grants,revoked,created_at FROM clients ORDER BY created_at DESC').all().map(r=>({...r,grants:JSON.parse(r.grants)})):[];}
function revokeClient(db,clientId) {id(clientId);const r=db?.prepare('UPDATE clients SET revoked=1 WHERE id=?').run(clientId);if(!r?.changes)throw new Error('客户端不存在。');return {revoked:true};}
function authenticate(db,token) {
  if(typeof token!=='string'||!/^msk_[a-f0-9]{64}$/.test(token)||!db)return null;
  const digest=Buffer.from(hash(token));
  for(const row of db.prepare('SELECT id,name,token_hash,grants FROM clients WHERE revoked=0').all()) {
    const expected=Buffer.from(row.token_hash);if(expected.length===digest.length&&timingSafeEqual(expected,digest))return {id:row.id,name:row.name,grants:JSON.parse(row.grants)};
  }return null;
}
module.exports={fileName,applicationId,definitions,hash,text,id,scopeArgs,scopeSql,safeFile,withStore,transaction,audit,paged,pageInput,addAsset,getAsset,deleteAsset,putGraph,graph,removeNode,normalizedVector,vectorKey,saveAssetVectors,searchAssets,enqueue,getJob,updateJob,interruptJobs,createClient,clients,revokeClient,authenticate};
