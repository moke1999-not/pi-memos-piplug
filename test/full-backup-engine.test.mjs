import test,{before,after} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,rm,writeFile,readFile,cp} from 'node:fs/promises';
import {join} from 'node:path';
import {createRequire} from 'node:module';
import {pathToFileURL,fileURLToPath} from 'node:url';
import {installSkillRuntime,skillRuntimePath} from '../skill-runtime.mjs';
import {execFileSync} from 'node:child_process';
const require=createRequire(import.meta.url),local=require('../local-memory.cjs'),{createFullBackup,schemaOf}=require('../full-backup.cjs');
const packageRoot=process.env.MEMOS_TEST_ENGINE_ROOT;
const legacyRoot=process.env.MEMOS_TEST_LEGACY_ENGINE_ROOT;
const pluginDir=fileURLToPath(new URL('../',import.meta.url));
const loadEngine=root=>import(pathToFileURL(createRequire(join(root,'package.json')).resolve('@memtensor/memos-local-plugin')).href);
let schemaRoot, schemas;
before(async()=>{
 if (!packageRoot) return;
 schemaRoot=await mkdtemp(join(process.env.PI_SCRATCH_DIR,'memos-schema-'));
 const runtime=await skillRuntimePath(pluginDir,join(schemaRoot,'skill-engine'));
 await installSkillRuntime(pluginDir,runtime,async staging=>cp(join(packageRoot,'node_modules'),join(staging,'node_modules'),{recursive:true}));
 const output=execFileSync(process.execPath,['--input-type=module','-e',`
   import assert from 'node:assert/strict';
   import {trustedSkillSchema} from ${JSON.stringify(new URL('../skill-schema.mjs',import.meta.url).href)};
   const locations=${JSON.stringify({pluginDir,dataDir:schemaRoot})};
   const current=await trustedSkillSchema(locations);
   const legacy=${Boolean(legacyRoot)} ? await trustedSkillSchema({...locations,legacy:true}) : null;
   assert.strictEqual(await trustedSkillSchema(locations),current);
   if (legacy) assert.strictEqual(await trustedSkillSchema({...locations,legacy:true}),legacy);
   console.log('SCHEMA_JSON='+JSON.stringify({current,legacy}));
 `],{encoding:'utf8',env:process.env});
 schemas=JSON.parse(output.split('SCHEMA_JSON=')[1].trim());
});
after(async()=>{if(schemaRoot) await rm(schemaRoot,{recursive:true,force:true});});

async function backupFixture(t,sourceRoot) {
 const root=await mkdtemp(join(process.env.PI_SCRATCH_DIR,'memos-real-backup-')),data=join(root,'plugin'),memory=join(root,'memory'),owner='c'.repeat(64),home=join(data,'skill-engine','scopes',owner),dbFile=join(home,'data','memos.db');
 const skillFile=join(home,'skills','fixture','SKILL.md'),skillBody='# Restored skill\nEvidence and trial retained.';
 await mkdir(join(home,'data'),{recursive:true});await mkdir(join(home,'skills','fixture'),{recursive:true});await mkdir(memory);local.initialize(memory);await writeFile(join(data,'settings.json'),JSON.stringify({userId:'alice',localMemoryPath:memory}));await writeFile(skillFile,skillBody);
 const source=await loadEngine(sourceRoot);
 const db=source.openDb({filepath:dbFile,agent:'pi-desktop'});source.runMigrations(db);
 let manager;
 t.after(async()=>{manager?.close();db.close();await rm(root,{recursive:true,force:true});});
 const vector=Buffer.from(new Float32Array([0.25,0.5,0.75]).buffer);
 db.raw.exec("INSERT INTO sessions(id,agent,started_at,last_seen_at) VALUES('s','pi-desktop',1,10); INSERT INTO episodes(id,session_id,started_at,ended_at,status,r_task,meta_json) VALUES('e','s',1,10,'closed',0.9,'{\"reward\":\"success\"}');");
 db.raw.prepare("INSERT INTO traces(id,episode_id,session_id,ts,user_text,agent_text,turn_id,value,alpha,r_human,priority,vec_summary,vec_action) VALUES('t','e','s',2,'question','answer',1,0.8,0.9,0.7,0.6,?,?)").run(vector,vector);
 db.raw.prepare("INSERT INTO policies(id,title,trigger,procedure,verification,boundary,support,gain,status,created_at,updated_at,vec) VALUES('p','policy','trigger','do','check','scope',5,0.4,'active',1,2,?)").run(vector);
 db.raw.prepare("INSERT INTO world_model(id,title,body,created_at,updated_at,vec) VALUES('w','world','learned context',1,2,?)").run(vector);
 db.raw.prepare("INSERT INTO skills(id,name,invocation_guide,status,eta,support,gain,trials_attempted,trials_passed,created_at,updated_at,vec) VALUES('k','fixture','apply verified skill','active',0.8,5,0.3,2,1,1,2,?)").run(vector);
 db.raw.exec("INSERT INTO feedback(id,ts,episode_id,trace_id,channel,polarity,magnitude) VALUES('f',3,'e','t','explicit','positive',0.9); INSERT INTO skill_trials(id,skill_id,session_id,episode_id,trace_id,status,created_at,resolved_at) VALUES('trial','k','s','e','t','pass',3,4);");
 for (const table of ['sessions','episodes','traces','policies','world_model','skills','feedback','skill_trials']) {
  db.raw.prepare(`UPDATE ${quote(table)} SET owner_agent_kind='pi-desktop',owner_profile_id=?`).run(owner);
 }
 const dump=(raw,columns)=>Object.fromEntries(Object.entries(columns).map(([name,fields])=>[
  name,raw.prepare(`SELECT ${fields.map(quote).join(', ')} FROM ${quote(name)}`).all().map(row=>JSON.stringify(row)).sort(),
 ]));
 const columns=Object.fromEntries(db.raw.prepare("SELECT name FROM sqlite_schema WHERE type='table' ORDER BY name").all().map(({name})=>[
  name,db.raw.prepare(`PRAGMA table_info(${quote(name)})`).all().map(row=>row.name),
 ]));
 const before=dump(db.raw,columns),schema=schemaOf(db.raw);
 const target=await loadEngine(packageRoot);
 const reference=async legacy=>legacy?schemas.legacy:schemas.current;
 manager=createFullBackup({dataDir:data,getDirectory:async()=>memory,getUserId:async()=>'alice',trustedSkillSchema:reference});
 const backup=await manager.capture();
 return {db,dbFile,skillFile,skillBody,schema,reference,manager,backup,target,before,dump:raw=>dump(raw,columns),owner,home};
}

function quote(name) { return '"'+name.replaceAll('"','""')+'"'; }

test('current engine round-trip retains every table, learning state, vector and skill body',{skip:!packageRoot&&'Set MEMOS_TEST_ENGINE_ROOT to an isolated install'},async t=>{
 const f=await backupFixture(t,packageRoot);
 assert.deepEqual(await f.reference(false),f.schema);
 await f.manager.preview(f.backup);
 f.db.raw.exec("UPDATE skills SET eta=0.1,status='archived'; DELETE FROM feedback");
 f.db.close();
 await writeFile(f.skillFile,'changed');
 assert.equal((await f.manager.restore(f.backup)).restored,true);
 const restored=f.target.openDb({filepath:f.dbFile,agent:'pi-desktop',readonly:true});
 try { assert.deepEqual(f.dump(restored.raw),f.before); } finally { restored.close(); }
 assert.equal(await readFile(f.skillFile,'utf8'),f.skillBody);
});

test('0.18 skill archive restores and upgrades on the committed engine',{skip:!(packageRoot&&legacyRoot)&&'Set MEMOS_TEST_ENGINE_ROOT and MEMOS_TEST_LEGACY_ENGINE_ROOT'},async t=>{
 const f=await backupFixture(t,legacyRoot);
 const legacy=await f.reference(true),current=await f.reference(false);
 assert.deepEqual(legacy,f.schema);
 assert.notDeepEqual(current,legacy);
 await f.manager.preview(f.backup);

 f.db.raw.exec('INSERT INTO schema_migrations(version,name,applied_at) VALUES(19,\'pretend\',1)');
 await assert.rejects(f.manager.preview(await f.manager.capture()),/旧技能数据库迁移记录无效/);
 f.db.raw.exec('DELETE FROM schema_migrations WHERE version=19; CREATE TABLE unexpected(id TEXT)');
 await assert.rejects(f.manager.restore(await f.manager.capture()),/技能数据库结构/);
 f.db.close();
 await writeFile(f.skillFile,'changed');
 assert.equal((await f.manager.restore(f.backup)).restored,true);
 const restored=f.target.openDb({filepath:f.dbFile,agent:'pi-desktop'});
 try {
  assert.deepEqual(f.dump(restored.raw),f.before);
  f.target.runMigrations(restored);
  assert.deepEqual(schemaOf(restored.raw),current);
  const migrated=f.dump(restored.raw);
  const newMigrations=migrated.schema_migrations.map(row=>JSON.parse(row)).filter(row=>row.version>12);
  assert.deepEqual(newMigrations.map(row=>row.version).sort((a,b)=>a-b),[18,19]);
  migrated.schema_migrations=migrated.schema_migrations.filter(row=>JSON.parse(row).version<=12);
  // Migration 019 backfills policy metadata and refreshes the FTS segments.
  const expected={...f.before};
  for (const name of ['policies_fts_data','policies_fts_idx']) {
   delete migrated[name];
   delete expected[name];
  }
  assert.deepEqual(migrated,expected);
  assert.deepEqual(restored.raw.prepare('SELECT policy_id FROM policies_fts WHERE policies_fts MATCH ?').all('"policy"'),[{policy_id:'p'}]);
 } finally { restored.close(); }
 assert.equal(await readFile(f.skillFile,'utf8'),f.skillBody);
});

test('copies one owned skill scope to an unused named target and retains learning evidence',{skip:!packageRoot},async t=>{
 const f=await backupFixture(t,packageRoot);
 const targetScope='d'.repeat(64), targetHome=join(f.home,'..',targetScope);
 const input={id:f.backup.id,sha256:f.backup.sha256,sourceScope:f.owner,targetScope,binding:['session','revision'],check:async()=>{}};
 assert.deepEqual((await f.manager.preview(f.backup)).skillScopes,[f.owner]);
 const plan=await f.manager.migrateSkillScope(input);
 assert.equal(plan.migrated,false);
 assert.equal(plan.counts.skill_trials,1);
 await assert.rejects(readFile(join(targetHome,'data','memos.db')), {code:'ENOENT'});
 await assert.rejects(f.manager.migrateSkillScope({...input,apply:true,review:plan.review,binding:['other-session','revision']}),/重新预览/);
 await assert.rejects(f.manager.migrateSkillScope({...input,apply:true,review:plan.review,check:async()=>{throw new Error('scope changed');}}),/scope changed/);
 await assert.rejects(readFile(join(targetHome,'data','memos.db')), {code:'ENOENT'});
 assert.equal((await f.manager.migrateSkillScope({...input,apply:true,review:plan.review})).migrated,true);
 const migrated=f.target.openDb({filepath:join(targetHome,'data','memos.db'),agent:'pi-desktop',readonly:true});
 try {
  const raw=migrated.raw;
  assert.deepEqual(raw.prepare('SELECT owner_profile_id,r_task FROM episodes').get(),{owner_profile_id:targetScope,r_task:0.9});
  assert.deepEqual(raw.prepare('SELECT owner_profile_id,status FROM skill_trials').get(),{owner_profile_id:targetScope,status:'pass'});
  assert.equal(raw.prepare('SELECT COUNT(*) AS n FROM traces WHERE owner_profile_id=? AND vec_summary IS NOT NULL').get(targetScope).n,1);
  assert.deepEqual(raw.prepare('SELECT policy_id FROM policies_fts WHERE policies_fts MATCH ?').all('"policy"'),[{policy_id:'p'}]);
 } finally { migrated.close(); }
 assert.equal(await readFile(join(targetHome,'skills','fixture','SKILL.md'),'utf8'),f.skillBody);
 assert.deepEqual(f.dump(f.db.raw),f.before);
 await assert.rejects(f.manager.migrateSkillScope({...input,apply:true,review:plan.review}),/已有技能状态/);
 f.db.raw.exec("UPDATE feedback SET owner_profile_id='other-owner'");
 const foreign=await f.manager.capture();
 await assert.rejects(f.manager.migrateSkillScope({...input,id:foreign.id,sha256:foreign.sha256,targetScope:'e'.repeat(64)}),/其他所有者/);
});
