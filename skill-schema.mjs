import { copyFile, mkdir, mkdtemp, readdir, rm } from 'node:fs/promises';
import { dirname, join, toNamespacedPath } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import { installedSkillRuntime, skillRuntimeLoader, skillRuntimePath } from './skill-runtime.mjs';
const cached = new Map();
export async function trustedSkillSchema({ pluginDir, dataDir, legacy = false }) {
  const runtime = await skillRuntimePath(pluginDir, join(dataDir, 'skill-engine'));
  const key = JSON.stringify([runtime, legacy]);
  if (cached.has(key)) return cached.get(key);
  const installed = await installedSkillRuntime(runtime);
  const engineRequire = createRequire(join(installed ? runtime : pluginDir, 'package.json'));
  const packageName = '@memtensor/memos-local-plugin';
  const engine = installed
    ? await (await import(pathToFileURL(skillRuntimeLoader(runtime)).href)).loadEngine()
    : await import(pathToFileURL(engineRequire.resolve(packageName)).href);
  const root=join(dataDir,'backups');
  await mkdir(root,{recursive:true});
  const work=await mkdtemp(join(root,'schema-'));let db;
  try {
    db=engine.openDb({filepath:toNamespacedPath(join(work,'reference.db')),agent:'pi-desktop',wal:false});
    let migrations;
    if (legacy) {
      const source = join(dirname(engineRequire.resolve(packageName + '/package.json')), 'dist/core/storage/migrations');
      const files = (await readdir(source)).filter(name => /^0(?:0[1-9]|1[0-2])-.*\.sql$/.test(name));
      if (files.length !== 12) throw new Error('Trusted engine is missing the 0.18 schema migrations');
      migrations = join(work, 'migrations');
      await mkdir(migrations);
      await Promise.all(files.map(name => copyFile(join(source, name), join(migrations, name))));
    }
    engine.runMigrations(db, migrations);
    const schema = db.raw.prepare('SELECT type,name,sql FROM sqlite_schema WHERE sql IS NOT NULL ORDER BY type,name').all().map(r => ({ type:r.type, name:r.name, sql:r.sql }));
    cached.set(key, schema);
    return schema;
  } finally {db?.close();await rm(work,{recursive:true,force:true});}
}
