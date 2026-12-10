const fs = require('node:fs');
const path = require('node:path');
const { createHmac, randomBytes, randomUUID } = require('node:crypto');
const local = require('./local-memory.cjs');
const store = require('./platform-store.cjs');
const MAX_BYTES = 256 * 1024 * 1024;
const CHUNK = 192 * 1024;
const format = 'pi-desktop-memos-full';
function directory(root, create = false) {
  root = local.normalizeDirectory(root);
  let current = path.parse(root).root;
  for (const part of root.slice(current.length).split(path.sep)) {
    current=path.join(current,part);
    let stat;try{stat=fs.lstatSync(current);}catch(error){if(!create||error.code!=='ENOENT')throw error;fs.mkdirSync(current,{mode:0o700});stat=fs.lstatSync(current);}
    const resolved=fs.realpathSync.native(current);
    if(!stat.isDirectory()||stat.isSymbolicLink()||(process.platform==='win32'?resolved.toLowerCase()!==current.toLowerCase():resolved!==current))throw new Error('备份目录含链接或异常路径。');
  }return root;
}
function archiveId(value) {if(typeof value!=='string'||!/^(?:backup|upload)-[a-f0-9-]{36}$/.test(value))throw new Error('备份 ID 无效。');return value;}
function allowedName(name) {
  if(typeof name!=='string'||name.length>600||name.includes('\\')||name.split('/').some(p=>!p||p==='.'||p==='..'||/[\\:\u0000-\u001f]/.test(p)))throw new Error('备份包含不安全路径。');
  if(['memory/memos-local.sqlite','memory/memos-platform.sqlite','plugin/settings.json','plugin/skill-engine/config.yaml'].includes(name))return name;
  if(/^plugin\/(?:model-connection-(?:vision|embedding|multimodal)|remote|remote-connections|remote-settings|semantic-embedding)\.json$/.test(name))return name;
  if(/^plugin\/skill-engine\/scopes\/[a-f0-9]{64}\/data\/memos\.db$/.test(name))return name;
  if(/^plugin\/skill-engine\/scopes\/[a-f0-9]{64}\/skills\/(?:[A-Za-z0-9_\u3400-\u9fff-][A-Za-z0-9_.\u3400-\u9fff-]{0,179}\/)*[A-Za-z0-9_\u3400-\u9fff-][A-Za-z0-9_.\u3400-\u9fff-]{0,179}\.(?:md|json|ya?ml|txt)$/.test(name))return name;
  throw new Error('备份包含不支持的状态文件。');
}
function schemaOf(db){return db.prepare('SELECT type,name,sql FROM sqlite_schema WHERE sql IS NOT NULL ORDER BY type,name').all().map(r=>({type:r.type,name:r.name,sql:r.sql}));}
function sameSchema(a,b){return JSON.stringify(a)===JSON.stringify(b);}
function createFullBackup({dataDir,getDirectory,getUserId,quiesce=async()=>{},trustedSkillSchema=async()=>null,failPoint=()=>{}}) {
  const root=directory(dataDir),backups=directory(path.join(root,'backups'),true);
  const file=id=>path.join(backups,archiveId(id)+'.json');
  const migrationKey = randomBytes(32);
  const uploads=new Map(),metadata=new Map();
  const partial=id=>file(id)+'.part';
  function inspect(id){const filename=file(id);store.safeFile(filename);const stat=fs.statSync(filename);if(stat.size>MAX_BYTES)throw new Error('完整备份超过 256 MiB。');const identity=[stat.dev,stat.ino,stat.size,stat.mtimeMs,stat.ctimeMs].join(':');const cached=metadata.get(id);if(cached?.identity===identity)return cached.meta;const bytes=fs.readFileSync(filename),archive=JSON.parse(bytes);if(archive.format!==format||typeof archive.userId!=='string')throw new Error('完整备份格式无效。');const meta={id,bytes:bytes.length,sha256:store.hash(bytes),userId:archive.userId};metadata.set(id,{identity,meta});return meta;}
  async function owned(id){const meta=inspect(id);if(meta.userId!==await getUserId())throw new Error('本地用户 ID 与备份不符；请先明确选择原用户身份。');return meta;}
  function cleanUploads(){for(const [id,state]of uploads)if(state.expiresAt<Date.now()){try{store.safeFile(partial(id));fs.unlinkSync(partial(id));}catch{}uploads.delete(id);}for(const name of fs.readdirSync(backups))if(/^upload-[a-f0-9-]{36}\.json\.part$/.test(name)){const filename=path.join(backups,name);if(!uploads.has(name.slice(0,-10))&&fs.statSync(filename).mtimeMs<Date.now()-600000){store.safeFile(filename);fs.unlinkSync(filename);}}}
  cleanUploads();
  async function snapshot(source,dest){store.safeFile(source);const {DatabaseSync,backup}=require('node:sqlite');const db=new DatabaseSync(path.toNamespacedPath(source),{readOnly:true});try{await backup(db,path.toNamespacedPath(dest));fs.chmodSync(dest,0o600);}finally{db.close();}}
  async function capture({includeSecrets=false}={}) {
    const memory=local.normalizeDirectory(await getDirectory());local.withLocalStore(memory,{},()=>{});
    const owner=await getUserId();
    await quiesce();
    const id='backup-'+randomUUID(),work=directory(path.join(backups,'work-'+randomUUID()),true),files=[];
    let total=0;
    const add=async(name,source,isDb=false)=>{
      allowedName(name);store.safeFile(source);let bytes;
      if(isDb){const temp=path.join(work,randomUUID()+'.sqlite');await snapshot(source,temp);bytes=fs.readFileSync(temp);}else bytes=fs.readFileSync(source);
      total+=bytes.length;if(total*1.4>MAX_BYTES||files.length>=2000)throw new Error('完整备份超过 256 MiB 或 2000 个文件。');
      files.push({name,bytes:bytes.length,sha256:store.hash(bytes),base64:bytes.toString('base64')});
    };
    try {
      await add('memory/memos-local.sqlite',path.join(memory,'memos-local.sqlite'),true);
      if(store.safeFile(path.join(memory,store.fileName),true)){store.withStore(memory,{},()=>{});await add('memory/'+store.fileName,path.join(memory,store.fileName),true);}
      const settingFile=path.join(root,'settings.json');if(store.safeFile(settingFile,true))await add('plugin/settings.json',settingFile);
      if(includeSecrets)for(const name of fs.readdirSync(root).filter(n=>/^(?:model-connection-(?:vision|embedding|multimodal)|remote|remote-connections|remote-settings|semantic-embedding)\.json$/.test(n)))await add('plugin/'+name,path.join(root,name));
      const skillRoot=path.join(root,'skill-engine');
      if(fs.existsSync(skillRoot)) {
        directory(skillRoot);
        if(includeSecrets&&store.safeFile(path.join(skillRoot,'config.yaml'),true))await add('plugin/skill-engine/config.yaml',path.join(skillRoot,'config.yaml'));
        const scopes=path.join(skillRoot,'scopes');
        if(fs.existsSync(scopes)) {
          directory(scopes);
          for(const entry of fs.readdirSync(scopes,{withFileTypes:true})) {
            if(!/^[a-f0-9]{64}$/.test(entry.name))continue;
            const home=directory(path.join(scopes,entry.name)),dbFile=path.join(home,'data','memos.db');
            if(fs.existsSync(path.dirname(dbFile)))directory(path.dirname(dbFile));
            if(store.safeFile(dbFile,true))await add('plugin/skill-engine/scopes/'+entry.name+'/data/memos.db',dbFile,true);
            const skills=path.join(home,'skills');
            if(fs.existsSync(skills)) {
              async function walk(dir,relative=''){directory(dir);for(const item of fs.readdirSync(dir,{withFileTypes:true})){const rel=relative?relative+'/'+item.name:item.name;const target=path.join(dir,item.name);if(item.isSymbolicLink())throw new Error('技能目录含链接。');if(item.isDirectory())await walk(target,rel);else if(/\.(?:md|json|ya?ml|txt)$/.test(item.name))await add('plugin/skill-engine/scopes/'+entry.name+'/skills/'+rel,target);}}
              await walk(skills);
            }
          }
        }
      }
      if(owner!==await getUserId()||memory!==local.normalizeDirectory(await getDirectory()))throw new Error('备份期间用户或记忆目录已改变，没有发布备份。');
      const archive={format,version:1,createdAt:Date.now(),engineVersion:'2.0.16-beta.1',userId:owner,includeSecrets,files};
      const content=JSON.stringify(archive);if(Buffer.byteLength(content)>MAX_BYTES)throw new Error('完整备份超过 256 MiB。');
      fs.writeFileSync(file(id),content,{flag:'wx',mode:0o600});
      return {...inspect(id),files:files.map(({name,bytes})=>({name,bytes})),includeSecrets};
    }finally{fs.rmSync(work,{recursive:true,force:true});}
  }
  async function read(id,offset=0){const meta=await owned(id);if(!Number.isSafeInteger(offset)||offset<0||offset>meta.bytes)throw new Error('备份读取偏移无效。');const fd=fs.openSync(file(id),'r');try{const buffer=Buffer.alloc(Math.min(CHUNK,meta.bytes-offset));const n=fs.readSync(fd,buffer,0,buffer.length,offset);return {...meta,offset,nextOffset:offset+n,done:offset+n===meta.bytes,base64:buffer.subarray(0,n).toString('base64')};}finally{fs.closeSync(fd);}}
  async function beginUpload({bytes,sha256}){cleanUploads();if(!Number.isSafeInteger(bytes)||bytes<2||bytes>MAX_BYTES||!/^[a-f0-9]{64}$/.test(sha256??''))throw new Error('上传大小或摘要无效。');if(uploads.size>=2)throw new Error('已有备份正在上传。');const id='upload-'+randomUUID(),userId=await getUserId();fs.writeFileSync(partial(id),'',{flag:'wx',mode:0o600});uploads.set(id,{bytes,sha256,userId,offset:0,expiresAt:Date.now()+600000});return {id,chunkBytes:CHUNK};}
  async function cancelUpload(id){archiveId(id);const state=uploads.get(id);if(state&&state.userId!==await getUserId())throw new Error('上传用户身份已改变。');if(state){store.safeFile(partial(id));fs.unlinkSync(partial(id));uploads.delete(id);}return {cancelled:true};}
  async function upload({id,offset,base64}){cleanUploads();archiveId(id);const state=uploads.get(id);if(!state||state.expiresAt<Date.now()||offset!==state.offset||typeof base64!=='string'||base64.length>Math.ceil(CHUNK/3)*4)throw new Error('上传已失效或分块顺序不符。');if(state.userId!==await getUserId())throw new Error('上传用户身份已改变。');const bytes=Buffer.from(base64,'base64');if(bytes.toString('base64')!==base64||!bytes.length||state.offset+bytes.length>state.bytes)throw new Error('上传分块无效。');store.safeFile(partial(id));fs.appendFileSync(partial(id),bytes);state.offset+=bytes.length;const done=state.offset===state.bytes;if(done){try{const content=fs.readFileSync(partial(id));if(store.hash(content)!==state.sha256)throw new Error('上传摘要不符。');const archive=JSON.parse(content);if(archive.userId!==state.userId)throw new Error('本地用户 ID 与备份不符。');fs.renameSync(partial(id),file(id));return {...inspect(id),done:true};}finally{uploads.delete(id);if(fs.existsSync(partial(id)))fs.unlinkSync(partial(id));}}return {id,offset:state.offset,done:false};}
  function parse(id,expectedHash){const meta=inspect(id);if(expectedHash!==undefined&&expectedHash!==meta.sha256)throw new Error('备份已改变，请重新预览。');const a=JSON.parse(fs.readFileSync(file(id),'utf8'));if(a.format!==format||a.version!==1||a.engineVersion!=='2.0.16-beta.1'||typeof a.userId!=='string'||!Array.isArray(a.files)||!a.files.length||a.files.length>2000)throw new Error('完整备份格式或引擎版本不支持。');const names=new Set();let total=0;for(const row of a.files){allowedName(row.name);if(names.has(row.name))throw new Error('备份含重复路径。');names.add(row.name);if(typeof row.base64!=='string'||row.base64.length>MAX_BYTES*1.4||!Number.isSafeInteger(row.bytes)||row.bytes<0||!/^[a-f0-9]{64}$/.test(row.sha256??''))throw new Error('备份条目无效。');const bytes=Buffer.from(row.base64,'base64');if(bytes.toString('base64')!==row.base64||bytes.length!==row.bytes||store.hash(bytes)!==row.sha256)throw new Error('备份内容摘要不符。');total+=bytes.length;if(total>MAX_BYTES)throw new Error('备份过大。');}if(!names.has('memory/memos-local.sqlite'))throw new Error('备份缺少普通记忆数据库。');return {archive:a,meta};}
  async function validate(id, expectedHash) {
    const parsed = parse(id, expectedHash);
    if (parsed.archive.userId !== await getUserId()) throw new Error('本地用户 ID 与备份不符；请先明确选择原用户身份。');
    const work = directory(path.join(backups, 'validate-' + randomUUID()), true);
    try {
      for (const row of parsed.archive.files) {
        const skillDb = row.name.endsWith('/memos.db');
        if (!row.name.endsWith('.sqlite') && !skillDb) continue;
        const dest = path.join(work, row.name);
        directory(path.dirname(dest), true);
        fs.writeFileSync(dest, Buffer.from(row.base64, 'base64'), { flag: 'wx', mode: 0o600 });
        const { DatabaseSync } = require('node:sqlite');
        const db = new DatabaseSync(path.toNamespacedPath(dest), { readOnly: true });
        try {
          db.exec('PRAGMA trusted_schema=OFF');
          if (db.prepare('PRAGMA quick_check').get().quick_check !== 'ok') throw new Error('备份数据库完整性校验失败。');
          if (skillDb) {
            const actual = schemaOf(db);
            if (!sameSchema(actual, await trustedSkillSchema(false))) {
              const legacy = await trustedSkillSchema(true);
              if (!legacy || !sameSchema(actual, legacy)) throw new Error('技能数据库结构与固定引擎不符；没有恢复任何文件。');
              const versions = db.prepare('SELECT version FROM schema_migrations ORDER BY version').all().map(row => row.version);
              if (versions.length !== 12 || versions.some((version, index) => version !== index + 1)) throw new Error('旧技能数据库迁移记录无效。');
            }
          }
        } finally { db.close(); }
      }
      if(local.storageStatus(path.join(work,'memory')).status!=='ready')throw new Error('普通记忆数据库结构不支持。');
      if(fs.existsSync(path.join(work,'memory',store.fileName)))store.withStore(path.join(work,'memory'),{},()=>{});
      return parsed;
    }finally{fs.rmSync(work,{recursive:true,force:true});}}
  async function preview({id,sha256}){const {archive,meta}=await validate(id,sha256);return {...meta,userId:archive.userId,createdAt:archive.createdAt,includeSecrets:archive.includeSecrets,files:archive.files.map(({name,bytes})=>({name,bytes})),skillScopes:archive.files.filter(row=>row.name.endsWith('/data/memos.db')).map(row=>row.name.split('/')[3]),warning:'将替换整个普通库、图关系/图片/任务和所有技能范围，不是合并；会先停止服务并创建恢复前备份。客户端授权恢复后全部撤销。'};}
  async function migrateSkillScope({ id, sha256, sourceScope, targetScope, review, binding, check, apply = false }) {
    if (!/^[a-f0-9]{64}$/.test(sha256 ?? '') || !/^[a-f0-9]{64}$/.test(sourceScope ?? '') || !/^[a-f0-9]{64}$/.test(targetScope ?? '')) throw new Error('请选择备份中的技能范围和目标命名库。');
    const revision = createHmac('sha256', migrationKey).update(JSON.stringify([id, sha256, sourceScope, targetScope, binding])).digest('hex');
    if (apply && review !== revision) throw new Error('备份、会话或目标范围已改变，请重新预览。');
    const { archive } = await validate(id, sha256);
    const prefix = `plugin/skill-engine/scopes/${sourceScope}/`;
    const files = archive.files.filter(row => row.name.startsWith(prefix));
    if (!files.some(row => row.name === prefix + 'data/memos.db')) throw new Error('备份中没有所选技能范围。');
    const scopes = path.join(root, 'skill-engine', 'scopes');
    const target = path.join(scopes, targetScope);
    function requireNewTarget() {
      try { fs.lstatSync(target); } catch (error) { if (error.code === 'ENOENT') return; throw error; }
      throw new Error('目标命名库已有技能状态，请选择尚未使用技能学习的命名库。');
    }
    requireNewTarget();
    const stage = directory(path.join(backups, 'skill-migration-' + randomUUID()), true);
    try {
      for (const row of files) {
        const dest = path.join(stage, row.name.slice(prefix.length));
        directory(path.dirname(dest), true);
        fs.writeFileSync(dest, Buffer.from(row.base64, 'base64'), { flag: 'wx', mode: 0o600 });
      }
      const { DatabaseSync } = require('node:sqlite');
      const db = new DatabaseSync(path.toNamespacedPath(path.join(stage, 'data', 'memos.db')));
      const counts = {};
      try {
        db.exec('PRAGMA journal_mode=DELETE; BEGIN IMMEDIATE');
        const tables = db.prepare("SELECT name FROM pragma_table_list WHERE schema='main' AND type='table'").all();
        for (const { name } of tables) {
          const cols = new Set(db.prepare('SELECT name FROM pragma_table_info(?)').all(name).map(row => row.name));
          if (!cols.has('owner_profile_id') || !cols.has('owner_agent_kind')) continue;
          const table = '"' + name.replaceAll('"', '""') + '"';
          const foreign = db.prepare(`SELECT 1 FROM ${table} WHERE owner_agent_kind <> 'pi-desktop' OR owner_profile_id <> ? LIMIT 1`).get(sourceScope);
          if (foreign) throw new Error('来源技能范围包含其他所有者，无法安全迁移。');
          const fields = ['owner_profile_id = ?'];
          if (cols.has('share_scope')) fields.push("share_scope = 'private'");
          for (const field of ['share_target', 'shared_at']) if (cols.has(field)) fields.push(field + ' = NULL');
          counts[name] = db.prepare(`UPDATE ${table} SET ${fields.join(', ')}`).run(targetScope).changes;
        }
        db.exec('DELETE FROM embedding_retry_queue; DELETE FROM client_hub_connection; DELETE FROM hub_shared_skills; DELETE FROM hub_shared_memories; DELETE FROM hub_users');
        if (db.prepare('PRAGMA foreign_key_check').get()) throw new Error('技能状态的关联记录不完整。');
        db.exec('COMMIT');
        if (db.prepare('PRAGMA quick_check').get().quick_check !== 'ok') throw new Error('迁移后的技能数据库完整性校验失败。');
      } finally { db.close(); }
      if (apply) {
        await quiesce();
        if (archive.userId !== await getUserId() || inspect(id).sha256 !== sha256) throw new Error('备份或用户身份已改变，请重新预览。');
        await check();
        directory(scopes, true);
        requireNewTarget();
        fs.renameSync(stage, target);
      }
      return { sourceScope, targetScope, counts, skillFiles: files.length - 1, review: revision, migrated: apply };
    } finally { fs.rmSync(stage, { recursive: true, force: true }); }
  }
  async function restore({id,sha256,restoreSettings=false}) {
    const {archive}=await validate(id,sha256);
    await quiesce();
    const rollback=await capture({includeSecrets:true});
    if(archive.userId!==await getUserId())throw new Error('恢复期间用户身份已改变。');
    const memory=local.normalizeDirectory(await getDirectory()),transactionId=randomUUID(),changes=[],cleanupPending=[];
    const stage=directory(path.join(backups,'restore-'+transactionId),true);
    try {
      const desired=new Map();
      for(const row of archive.files){if(row.name.startsWith('plugin/')&&!row.name.startsWith('plugin/skill-engine/scopes/')&&!restoreSettings)continue;const target=path.join(stage,row.name);directory(path.dirname(target),true);fs.writeFileSync(target,Buffer.from(row.base64,'base64'),{flag:'wx',mode:0o600});desired.set(row.name,target);}
      if(restoreSettings&&desired.has('plugin/settings.json')){const p=desired.get('plugin/settings.json');const settings=JSON.parse(fs.readFileSync(p,'utf8'));if(settings.userId?.trim()!==archive.userId)throw new Error('备份设置中的用户身份不符。');settings.localMemoryPath=memory;fs.writeFileSync(p,JSON.stringify(settings),{mode:0o600});}
      const swap=(target,source,isDirectory=false)=>{directory(path.dirname(target),true);if(fs.existsSync(target)){if(isDirectory)directory(target);else store.safeFile(target);}const old=target+'.restore-old-'+transactionId,temporary=target+'.restore-new-'+transactionId;
        if(source){if(isDirectory)fs.cpSync(source,temporary,{recursive:true,errorOnExist:true,force:false});else fs.copyFileSync(source,temporary,fs.constants.COPYFILE_EXCL);}
        const entry={target,old,temporary,hadOld:fs.existsSync(target),installed:false};changes.push(entry);
        if(entry.hadOld)fs.renameSync(target,old);if(source){fs.renameSync(temporary,target);entry.installed=true;}failPoint(changes.length);
      };
      swap(path.join(memory,'memos-local.sqlite'),desired.get('memory/memos-local.sqlite'));
      swap(path.join(memory,store.fileName),desired.get('memory/'+store.fileName));
      const scopes=path.join(root,'skill-engine','scopes'),sourceScopes=path.join(stage,'plugin','skill-engine','scopes');
      swap(scopes,fs.existsSync(sourceScopes)?sourceScopes:null,true);
      for(const [name,source] of desired)if(name.startsWith('plugin/')&&!name.startsWith('plugin/skill-engine/scopes/'))swap(path.join(root,name.slice(7)),source);
      if(restoreSettings&&archive.includeSecrets)for(const name of ['model-connection-vision.json','model-connection-embedding.json','model-connection-multimodal.json','remote.json','remote-connections.json','remote-settings.json','semantic-embedding.json','skill-engine/config.yaml'])if(!desired.has('plugin/'+name)&&fs.existsSync(path.join(root,name)))swap(path.join(root,name),null);
      if(local.storageStatus(memory).status!=='ready')throw new Error('恢复后普通库验证失败。');
      if(fs.existsSync(path.join(memory,store.fileName)))store.withStore(memory,{write:true},db=>{db.exec("UPDATE clients SET revoked=1; DELETE FROM settings WHERE key='sharing'");store.interruptJobs(db);});
      for(const change of changes)if(change.hadOld)try{fs.rmSync(change.old,{recursive:true,force:true});}catch{cleanupPending.push(path.basename(change.old));}
      return {restored:true,rollbackBackupId:rollback.id,restartRequired:true,clientsRevoked:true,cleanupPending};
    }catch(error){for(const change of changes.reverse()){try{if(change.installed)fs.rmSync(change.target,{recursive:true,force:true});if(change.hadOld&&fs.existsSync(change.old))fs.renameSync(change.old,change.target);if(fs.existsSync(change.temporary))fs.rmSync(change.temporary,{recursive:true,force:true});}catch{error.message+=' 自动回滚未完成，请保留恢复前备份 '+rollback.id+'。';}}throw error;}
    finally{try{fs.rmSync(stage,{recursive:true,force:true});}catch{cleanupPending.push(path.basename(stage));}}
  }
  async function list(){const userId=await getUserId();return fs.readdirSync(backups).filter(n=>/^backup-[a-f0-9-]{36}\.json$/.test(n)).flatMap(n=>{try{const meta=inspect(n.slice(0,-5));return meta.userId===userId?[meta]:[];}catch{return [];}}).sort((a,b)=>fs.statSync(file(b.id)).mtimeMs-fs.statSync(file(a.id)).mtimeMs);}
  function close(){for(const id of uploads.keys()){try{store.safeFile(partial(id));fs.unlinkSync(partial(id));}catch{}}uploads.clear();metadata.clear();}
  return {capture,read,beginUpload,upload,cancelUpload,preview,migrateSkillScope,restore,list,close};
}
module.exports={createFullBackup,schemaOf,allowedName,MAX_BYTES,CHUNK,directory};
