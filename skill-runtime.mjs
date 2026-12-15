import { constants } from 'node:fs';
import { createHash } from 'node:crypto';
import { copyFile, cp, lstat, mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { prepareSkillStorage } from './prepare-engine.mjs';

const requiredPackages = ['@memtensor/memos-local-plugin', '@huggingface/transformers', 'yaml', 'better-sqlite3'];
const loader = 'engine-imports.mjs';
const imports = [
  "export const loadEngine = () => import('@memtensor/memos-local-plugin');",
  "export const loadTransformers = () => import('@huggingface/transformers');",
  '',
].join('\n');
export const nodeRuntimeId = [process.platform, process.arch, process.versions.modules].join('-');

async function dependencyLock(pluginDir) {
  const lock = JSON.parse(await readFile(join(pluginDir, 'package-lock.json'), 'utf8'));
  const root = lock?.packages?.[''];
  if (!root || typeof root !== 'object' || Array.isArray(root)) throw new SyntaxError('Invalid skill dependency lock');
  delete lock.version;
  delete root.version;
  return lock;
}

export async function compatibleSkillLock(pluginDir, sourceDir) {
  try {
    const [current, previous] = await Promise.all([dependencyLock(pluginDir), dependencyLock(sourceDir)]);
    return JSON.stringify(current) === JSON.stringify(previous);
  } catch (error) {
    if (error.code === 'ENOENT' || error instanceof SyntaxError) return false;
    throw error;
  }
}

export async function skillRuntimePath(pluginDir, skillDir, runtimeId = nodeRuntimeId) {
  if (!/^[a-z0-9]+-[a-z0-9]+-\d+$/.test(runtimeId)) throw new Error('Invalid Node runtime identity');
  // Patches are applied in place at start, so only the dependency graph and the pinned engine artifact key the directory.
  const lock = await dependencyLock(pluginDir);
  const digest = createHash('sha256').update(JSON.stringify(lock)).update(imports)
    .update(await readFile(join(pluginDir, 'engine-source.json'))).digest('hex').slice(0, 24);
  return join(skillDir, 'runtime', runtimeId + '-' + digest);
}

async function hasEngineArtifact(candidate, source) {
  const artifact = await readFile(join(candidate, source.artifact)).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
  return Boolean(artifact) && artifact.length === source.artifactBytes &&
    createHash('sha256').update(artifact).digest('hex') === source.artifactSha256;
}

// A complete runtime built from the same pinned artifact can serve a release that only changed compatibility patches.
export async function findReusableSkillRuntime(pluginDir, directory) {
  if (!directory) return null;
  const parent = dirname(directory), prefix = basename(directory).split('-').slice(0, 3).join('-') + '-';
  const source = JSON.parse(await readFile(join(pluginDir, 'engine-source.json'), 'utf8'));
  const names = await readdir(parent).catch(error => { if (error.code === 'ENOENT') return []; throw error; });
  for (const name of names) {
    if (name.startsWith('.') || name === basename(directory) || !name.startsWith(prefix)) continue;
    const candidate = join(parent, name);
    if (!(await stat(candidate))?.isDirectory() || !await installedSkillRuntime(candidate)) continue;
    if (await compatibleSkillLock(pluginDir, candidate) && await hasEngineArtifact(candidate, source)) return candidate;
  }
  return null;
}

export async function adoptSkillRuntime(pluginDir, directory, prepare = prepareSkillStorage) {
  if (await installedSkillRuntime(directory)) return true;
  const candidate = await findReusableSkillRuntime(pluginDir, directory);
  if (!candidate) return false;
  const staging = await mkdtemp(join(dirname(directory), '.adopt-'));
  try {
    // Keep the previous runtime available while the copy is patched and validated.
    await cp(candidate, staging, { recursive: true, verbatimSymlinks: true, mode: constants.COPYFILE_FICLONE });
    if (!await compatibleSkillLock(pluginDir, staging)) return false;
    await prepare(staging, true);
    if (!await installedSkillRuntime(staging)) return false;
    await rename(staging, directory);
    return true;
  } catch {
    // Another caller may have published a complete runtime while we were preparing the copy.
    return installedSkillRuntime(directory);
  } finally {
    await rm(staging, { recursive: true, force: true, maxRetries: 2, retryDelay: 25 });
  }
}

async function stat(path) {
  try { return await lstat(path); }
  catch (error) { if (error.code !== 'ENOENT') throw error; return null; }
}

export async function installedSkillRuntime(directory) {
  if (!directory || !(await stat(dirname(directory)))?.isDirectory() || !(await stat(directory))?.isDirectory()) return false;
  for (const name of ['node_modules', 'node_modules/@memtensor', 'node_modules/@huggingface']) {
    if (!(await stat(join(directory, name)))?.isDirectory()) return false;
  }
  for (const name of requiredPackages) {
    const pkg = join(directory, 'node_modules', name);
    if (!(await stat(pkg))?.isDirectory() || !(await stat(join(pkg, 'package.json')))?.isFile()) return false;
  }
  return Boolean((await stat(join(directory, loader)))?.isFile() && await readFile(join(directory, loader), 'utf8') === imports);
}

export async function installSkillRuntime(pluginDir, directory, populate) {
  if (await installedSkillRuntime(directory)) return;
  const parent = dirname(directory);
  await mkdir(parent, { recursive: true });
  if (!(await stat(parent))?.isDirectory()) throw new Error('Unsafe skill runtime directory');
  const staging = await mkdtemp(join(parent, '.install-'));
  try {
    for (const name of ['package.json', 'package-lock.json']) await copyFile(join(pluginDir, name), join(staging, name));
    const source = JSON.parse(await readFile(join(pluginDir, 'engine-source.json'), 'utf8'));
    if (source.artifact !== 'vendor/memos-local-3a16e5fe3048.tgz') throw new Error('Unexpected engine artifact');
    const artifact = await readFile(join(pluginDir, source.artifact));
    if (createHash('sha256').update(artifact).digest('hex') !== source.artifactSha256 || artifact.length !== source.artifactBytes) throw new Error('Engine artifact digest mismatch');
    await mkdir(join(staging, 'vendor'));
    await writeFile(join(staging, source.artifact), artifact);
    await populate(staging);
    if (!await stat(join(staging, 'node_modules', requiredPackages[0], 'package.json'))) {
      throw new Error('Missing installed skill engine package');
    }
    await prepareSkillStorage(staging, true);
    await writeFile(join(staging, loader), imports, { flag: 'wx' });
    if (!await installedSkillRuntime(staging)) throw new Error('Incomplete skill runtime');
    try { await rename(staging, directory); }
    catch (error) { if (!await installedSkillRuntime(directory)) throw error; }
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

export const skillRuntimeLoader = directory => join(directory, loader);
