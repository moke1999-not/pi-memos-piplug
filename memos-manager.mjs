// Local-only control plane. Importing this module never starts services or installs dependencies.
// HTTP: authenticated GET /health; POST /v1/manage {action,args} -> {result}.
// Actions: status, start/stop {service}, logs {service?}, install {component},
// config_get {}, config_save {content,validate?}. No caller-supplied paths or commands.
import { createServer } from 'node:http';
import { execFile, spawn as spawnChild } from 'node:child_process';
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { constants } from 'node:fs';
import * as fs from 'node:fs/promises';
import { homedir } from 'node:os';
import { delimiter, dirname, isAbsolute, join, parse, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DOCUMENT_LIMITS, DocumentExtractionError, createDocumentExtractor } from './document-converter.mjs';
import { adoptSkillRuntime, compatibleSkillLock, installedSkillRuntime, installSkillRuntime, nodeRuntimeId, skillRuntimePath } from './skill-runtime.mjs';

const BODY_LIMIT = Math.ceil(DOCUMENT_LIMITS.inputBytes / 3) * 4 + 4096;
const CONFIG_LIMIT = 64 * 1024;
const COMMIT = '3a16e5fe3048a209f722806f4123fa2e533588fd';
const REST_SERVICES = ['memos', 'neo4j', 'qdrant', 'redis'];
const REPOSITORY = 'https://github.com/MemTensor/MemOS.git';
const TEMPLATE = '# Models receive skill-learning task traces. Learning remains disabled in plugin settings.\nllm:\n  provider: openai_compatible\n  endpoint: http://127.0.0.1:1234/v1/chat/completions\n  model: your-chat-model\nembedding:\n  provider: openai_compatible\n  endpoint: http://127.0.0.1:1234/v1/embeddings\n  model: your-embedding-model\ntelemetry:\n  enabled: false\n';
const own = (value, key) => Object.hasOwn(value, key);
const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

class ManagerError extends Error {
  constructor(status, code) { super(code); this.status = status; this.code = code; }
}
const fail = (status, code) => { throw new ManagerError(status, code); };
function keys(value, allowed) {
  if (!object(value) || Object.keys(value).some((key) => !allowed.includes(key))) fail(400, 'invalid_arguments');
}
function portNumber(value, allowZero = false) {
  if (!Number.isInteger(value) || value < (allowZero ? 0 : 1) || value > 65535) fail(400, 'invalid_port');
  return value;
}

// Check all ancestors, not just the final filename. Reparse/symlinked storage is refused.
async function checkedPath(path, { directory = false, create = false } = {}) {
  const full = resolve(path);
  const root = parse(full).root;
  let current = root;
  const parts = full.slice(root.length).split(/[\\/]+/).filter(Boolean);
  for (let index = 0; index < parts.length; index++) {
    current = join(current, parts[index]);
    const isDirectory = index < parts.length - 1 || directory;
    let stat;
    try { stat = await fs.lstat(current); }
    catch (error) {
      if (error.code !== 'ENOENT') throw error;
      if (!create || !isDirectory) return null;
      await fs.mkdir(current, { mode: 0o700 }).catch((e) => { if (e.code !== 'EEXIST') throw e; });
      stat = await fs.lstat(current);
    }
    if (stat.isSymbolicLink() || (isDirectory ? !stat.isDirectory() : !stat.isFile()) || (!isDirectory && stat.nlink !== 1)) {
      fail(409, 'unsafe_storage_path');
    }
  }
  return fs.lstat(full);
}
async function readPrivate(path, limit) {
  if (!await checkedPath(path)) return null;
  const handle = await fs.open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > limit) fail(409, 'invalid_local_file');
    const content = await handle.readFile('utf8');
    if (Buffer.byteLength(content) > limit) fail(409, 'invalid_local_file');
    return content;
  } finally { await handle.close(); }
}
async function findSystemNode(env) {
  for (const entry of (env.PATH ?? env.Path ?? '').split(delimiter)) {
    const directory = entry.trim().replace(/^"(.*)"$/, '$1');
    if (!isAbsolute(directory)) continue;
    const file = join(directory, process.platform === 'win32' ? 'node.exe' : 'node');
    if (!(await fs.stat(file).catch(() => null))?.isFile()) continue;
    const version = await new Promise(done => {
      execFile(file, ['--version'], { cwd: directory, env, timeout: 1500, maxBuffer: 1024, windowsHide: true },
        (error, output) => done(error ? '' : output.trim()));
    });
    if (Number(/^v(\d+)\./.exec(version)?.[1]) >= 22) return file;
  }
  return null;
}
async function findNpm(execPath) {
  for (const file of [join(dirname(execPath), 'node_modules/npm/bin/npm-cli.js'),
    join(dirname(execPath), '../lib/node_modules/npm/bin/npm-cli.js'),
    join(dirname(execPath), '../share/nodejs/npm/bin/npm-cli.js')]) {
    try { if ((await fs.stat(file)).isFile()) return resolve(file); } catch { /* Try next Node distribution layout. */ }
  }
  return null;
}
async function validateYaml(content, pluginDir) {
  let yaml;
  try { yaml = createRequire(join(pluginDir, 'package.json'))('yaml'); }
  catch { fail(409, 'yaml_validator_not_installed'); }
  let config;
  try { config = yaml.parse(content, { schema: 'core', uniqueKeys: true, maxAliasCount: 0 }); }
  catch { fail(400, 'invalid_model_yaml'); }
  if (!object(config) || !['llm', 'embedding'].every((section) => object(config[section]) &&
    ['provider', 'model'].every((key) => typeof config[section][key] === 'string' && config[section][key].trim()))) {
    fail(400, 'invalid_model_yaml');
  }
}

/** Trusted injection only: spawn, execPath, npmCli, env, validateConfig, timeouts.
 * dataDir is the plugin data directory, NOT the profile root. No injection is exposed over HTTP.
 * Child output is intentionally suppressed (including unlabeled/multiline secrets).
 * REST uses a separate project and never runs the upstream public-port Compose file.
 */
export async function createManager({
  dataDir = join(resolve(process.env.PI_DESKTOP_DATA_DIR || join(homedir(), '.pi-desktop')), 'plugins/data/local.memos'),
  pluginDir = fileURLToPath(new URL('.', import.meta.url)),
  spawn = spawnChild, execPath, npmCli, env = process.env,
  validateConfig = validateYaml, commandTimeoutMs = 15 * 60 * 1000, stopTimeoutMs = 3000,
} = {}) {
  dataDir = resolve(dataDir);
  pluginDir = resolve(pluginDir);
  const managerDir = join(dataDir, 'manager');
  const skillDir = join(dataDir, 'skill-engine');
  const tmpDir = join(dataDir, 'tmp');
  const configFile = join(skillDir, 'config.yaml');
  const tokenFile = join(managerDir, 'token');
  const restDir = join(managerDir, 'rest');
  const composeFile = join(restDir, 'docker', 'docker-compose.yml');
  const managedCompose = join(managerDir, 'compose.json');
  const restControlCompose = join(managerDir, 'compose-control.json');
  const envFile = join(managerDir, 'rest.env');
  const documentEnv = join(managerDir, 'document-python');
  const documentPython = join(documentEnv, process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');
  const restProject = 'pi-memos-' + createHash('sha256').update(managerDir).digest('hex').slice(0, 16);
  for (const dir of [managerDir, skillDir, tmpDir, join(tmpDir, 'empty-hooks')]) {
    await checkedPath(dir, { directory: true, create: true });
  }
  await checkedPath(tokenFile);
  await fs.writeFile(tokenFile, randomBytes(32).toString('hex'), { flag: 'wx', mode: 0o600 })
    .catch((error) => { if (error.code !== 'EEXIST') throw error; });
  const token = (await readPrivate(tokenFile, 128))?.trim();
  if (!/^[a-f0-9]{64}$/.test(token ?? '')) fail(409, 'invalid_manager_token');
  await fs.chmod(tokenFile, 0o600);
  const authKey = Buffer.from(`Bearer ${token}`);
  const childEnv = {};
  for (const key of ['PATH', 'Path', 'SystemRoot', 'SYSTEMROOT', 'WINDIR', 'HOME', 'USERPROFILE', 'LOCALAPPDATA', 'APPDATA']) {
    if (typeof env[key] === 'string') childEnv[key] = env[key];
  }
  Object.assign(childEnv, {
    PI_DESKTOP_DATA_DIR: resolve(dataDir, '../../..'),
    TMP: tmpDir, TEMP: tmpDir, TMPDIR: tmpDir,
    npm_config_cache: join(tmpDir, 'npm-cache'), NPM_CONFIG_CACHE: join(tmpDir, 'npm-cache'),
    XDG_CACHE_HOME: join(tmpDir, 'cache'), PIP_CACHE_DIR: join(tmpDir, 'pip'), UV_CACHE_DIR: join(tmpDir, 'uv'),
    GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
    npm_config_audit: 'false', npm_config_fund: 'false',
  });
  if (execPath === undefined) execPath = process.versions.electron ? await findSystemNode(childEnv) : process.execPath;
  if (npmCli === undefined) npmCli = execPath ? await findNpm(execPath) : null;
  const runtimeId = !execPath ? '' : execPath === process.execPath ? nodeRuntimeId : await new Promise(done => {
    execFile(execPath, ['-p', '[process.platform, process.arch, process.versions.modules].join("-")'],
      { cwd: managerDir, env: childEnv, timeout: 2000, maxBuffer: 1024, windowsHide: true },
      (error, output) => done(error ? '' : output.trim()));
  });
  const runtimeDir = runtimeId ? await skillRuntimePath(pluginDir, skillDir, runtimeId) : null;
  const children = new Set();
  const logs = [];
  const jobs = [];
  const skill = { state: 'stopped', exitCode: null };
  let restInspection = null;
  let skillChild = null;
  let closing = false;
  let closePromise;
  let activeJob = null;
  let lifecycle = false;
  function log(service, message) {
    logs.push({ service, line: `${new Date().toISOString()} ${message}` });
    if (logs.length > 100) logs.shift();
  }
  function launch(command, args, cwd, service, capture = false) {
    if (closing) fail(503, 'manager_closing');
    let child;
    try { child = spawn(command, [...args], { cwd, shell: false, windowsHide: true, detached: false,
      stdio: ['ignore', 'pipe', 'pipe'], env: { ...childEnv } }); }
    catch { fail(503, 'process_spawn_failed'); }
    let finished = false;
    let output = '';
    let complete;
    const done = new Promise((resolveDone) => { complete = resolveDone; });
    const record = { child, done, get finished() { return finished; } };
    children.add(record);
    log(service, 'Process requested');
    for (const stream of [child.stdout, child.stderr]) {
      let noted = false;
      stream?.on('data', (chunk) => {
        // Never keep raw output in logs: YAML block scalars and bare credentials cannot be reliably regex-redacted.
        if (!noted) { noted = true; log(service, 'Child output suppressed [REDACTED]'); }
        if (capture && output.length < 4096) output += Buffer.from(chunk).toString('utf8').slice(0, 4096 - output.length);
      });
    }
    function finish(code, failed) {
      if (finished) return;
      finished = true;
      children.delete(record);
      log(service, failed ? 'Process failed' : 'Process exited');
      complete({ ok: !failed && code === 0, code: Number.isInteger(code) ? code : null, output });
    }
    child.once('error', () => finish(null, true));
    child.once('close', (code) => finish(code, false));
    return record;
  }
  async function terminate(record) {
    if (!record || record.finished) return;
    // Only the retained ChildProcess handle; never PID lookup, port killing, process groups, or taskkill.
    try { record.child.kill('SIGTERM'); } catch { /* A concurrently exited own child is harmless. */ }
    let timer;
    const force = new Promise((done) => { timer = setTimeout(done, stopTimeoutMs); });
    await Promise.race([record.done, force]);
    clearTimeout(timer);
    if (!record.finished) {
      try { record.child.kill('SIGKILL'); } catch { /* Report an unconfirmed stop below. */ }
      let finalTimer;
      await Promise.race([record.done, new Promise((done) => { finalTimer = setTimeout(done, stopTimeoutMs); })]);
      clearTimeout(finalTimer);
    }
    if (!record.finished) fail(503, 'child_stop_unconfirmed');
  }
  async function command(commandName, args, cwd, service, timeout = commandTimeoutMs, capture = false) {
    const record = launch(commandName, args, cwd, service, capture);
    let timer;
    const result = await Promise.race([record.done, new Promise((done) => {
      timer = setTimeout(() => done(null), timeout);
    })]);
    clearTimeout(timer);
    if (!result) { await terminate(record); fail(503, 'command_timeout'); }
    return result;
  }
  async function available(name) {
    try { return (await command(name, ['--version'], managerDir, 'manager', 2000)).ok; }
    catch { return false; }
  }

  // Windows may expose only the Microsoft Store stub as `python`; probe real interpreters before creating the venv.
  async function resolvePython() {
    const candidates = env.MEMOS_PYTHON ? [[env.MEMOS_PYTHON]] : [['uv', 'python', 'find'], ['python3'], ['python'], ['py', '-3']];
    for (const candidate of candidates) {
      let [executable, ...args] = candidate;
      try {
        if (executable === 'uv') {
          const found = await command('uv', ['python', 'find'], managerDir, 'install', 15000, true);
          const path = found.ok && found.output.trim().split(/\r?\n/).at(-1).trim();
          if (!path) continue;
          executable = path; args = [];
        }
        if ((await command(executable, [...args, '-I', '-c', 'import venv, ensurepip'], managerDir, 'install', 15000)).ok) return [executable, ...args];
      } catch {}
    }
    return null;
  }
  async function dockerTarget() {
    const inspect = await command('docker', ['context', 'inspect', '--format', '{{.Endpoints.docker.Host}}'], managerDir, 'rest', 2000, true);
    if (!inspect.ok) fail(503, 'rest_docker_unavailable');
    const host = inspect.output.trim();
    if (!/^unix:\/\/\/[\w./ -]+$|^npipe:\/\/\/\/\.\/pipe\/[A-Za-z0-9_.-]+$/.test(host)) fail(409, 'rest_docker_not_local');
    return host;
  }
  async function restStatus() {
    const installed = Boolean(await checkedPath(composeFile));
    const env = await readPrivate(envFile, CONFIG_LIMIT);
    const managed = Boolean(await checkedPath(managedCompose));
    const port = managed ? await managedRestPort() : await settingsPort('port', 8000);
    const configured = Boolean(env?.trim());
    const revision = createHmac('sha256', token).update(JSON.stringify([installed, env, port])).digest('hex');
    const base = { installed, configured, managed, port, revision };
    if (activeJob?.component === 'rest') return { ...base, state: 'working' };
    if (!managed) return { ...base, state: 'not_started' };
    if (!restInspection) restInspection = inspectRest().finally(() => { restInspection = null; });
    return { ...base, ...await restInspection };
  }
  async function managedRestPort() {
    const saved = await readPrivate(managedCompose, CONFIG_LIMIT);
    if (!saved) fail(409, 'rest_not_managed');
    let port;
    try { port = Number(JSON.parse(saved).services.memos.ports[0].split(':')[1]); } catch { fail(409, 'managed_compose_invalid'); }
    if (!Number.isInteger(port) || port < 1 || port > 65535 || saved !== JSON.stringify(composeSpec(port))) fail(409, 'managed_compose_invalid');
    return port;
  }
  async function writeRestCompose(file, spec) {
    await checkedPath(file);
    const temp = join(managerDir, '.compose-' + randomBytes(12).toString('hex') + '.tmp');
    try {
      await fs.writeFile(temp, JSON.stringify(spec), { flag: 'wx', mode: 0o600 });
      await fs.rename(temp, file);
    } finally { await fs.unlink(temp).catch(error => { if (error.code !== 'ENOENT') throw error; }); }
  }
  async function runCompose(args, { action, timeout, capture } = {}) {
    const host = await dockerTarget();
    let file = managedCompose;
    if (action !== 'start') {
      file = restControlCompose;
      const controlSpec = JSON.stringify({ services: Object.fromEntries(REST_SERVICES.map(service => [service, { image: restProject + '-' + service }])) });
      if (await readPrivate(file, CONFIG_LIMIT) !== controlSpec) fail(409, 'managed_compose_invalid');
    }
    return command('docker', ['--host', host, 'compose', '--project-name', restProject,
      ...(action === 'start' ? ['--env-file', envFile] : []), '-f', file, ...args], managerDir, 'rest', timeout, capture);
  }
  async function inspectRest() {
    try {
      const result = await runCompose(['ps', '--all', '--format', '{{.Service}}|{{.State}}|{{.Health}}'], { timeout: 3000, capture: true });
      if (!result.ok) return { state: 'unavailable', reason: 'compose_status_failed' };
      const containers = result.output.trim().split(/\r?\n/).filter(Boolean).map(line => line.split('|'));
      if (containers.some(([service, state, health], index) => !REST_SERVICES.includes(service) || !state || health === undefined || containers.findIndex(row => row[0] === service) !== index)) {
        return { state: 'unavailable', reason: 'compose_status_invalid' };
      }
      const running = containers.filter(([, state]) => state === 'running');
      if (!running.length && containers.every(([, state]) => ['exited', 'created', 'dead'].includes(state))) return { state: 'stopped' };
      if (running.length === REST_SERVICES.length && running.some(([service, , health]) => service === 'memos' && health === 'healthy')) return { state: 'healthy' };
      return { state: 'degraded' };
    } catch (error) {
      return { state: 'unavailable', reason: error instanceof ManagerError ? error.code : 'compose_status_failed' };
    }
  }
  async function readSettings() {
    const text = await readPrivate(join(dataDir, 'settings.json'), 64 * 1024);
    if (text === null) return {};
    let settings;
    try { settings = JSON.parse(text); } catch { fail(409, 'invalid_settings'); }
    if (!object(settings)) fail(409, 'invalid_settings');
    return settings;
  }
  async function settingsPort(key, fallback) {
    return portNumber((await readSettings())[key] ?? fallback);
  }
  function composeSpec(port) {
    const password = '${NEO4J_PASSWORD:?Set NEO4J_PASSWORD in the local MemOS .env}';
    return {
      services: {
        memos: { build: { context: restDir, dockerfile: 'docker/Dockerfile' }, env_file: [envFile],
          command: ['uvicorn', 'memos.api.server_api:app', '--host', '0.0.0.0', '--port', '8000'],
          ports: ['127.0.0.1:' + port + ':8000'], depends_on: { neo4j: { condition: 'service_healthy' }, qdrant: { condition: 'service_started' }, redis: { condition: 'service_started' } },
          healthcheck: { test: ['CMD', 'python', '-c', 'import json,urllib.request; r=json.load(urllib.request.urlopen("http://127.0.0.1:8000/health",timeout=2)); assert r.get("service")=="memos" and r.get("status")=="healthy"'], interval: '5s', timeout: '4s', retries: 12 },
          environment: { PYTHONPATH: '/app/src', FILE_LOCAL_PATH: '/app/files', MEMOS_BASE_PATH: '/app/state',
            HF_ENDPOINT: 'https://huggingface.co',
            GRAPH_DB_BACKEND: 'neo4j-community', NEO4J_URI: 'bolt://neo4j:7687', NEO4J_DB_NAME: 'neo4j',
            NEO4J_USER: 'neo4j', NEO4J_PASSWORD: password, QDRANT_HOST: 'qdrant', QDRANT_PORT: '6333',
            REDIS_HOST: 'redis', REDIS_PORT: '6379', MEMSCHEDULER_USE_REDIS_QUEUE: 'true' }, volumes: ['files:/app/files', 'state:/app/state'] },
        neo4j: { image: 'neo4j:5.26.6', environment: { NEO4J_AUTH: 'neo4j/' + password }, volumes: ['neo4j:/data'],
          healthcheck: { test: ['CMD-SHELL', 'wget -q -O /dev/null http://localhost:7474'], interval: '3s', timeout: '3s', retries: 20 } },
        qdrant: { image: 'qdrant/qdrant:v1.15.3', volumes: ['qdrant:/qdrant/storage'] },
        redis: { image: 'redis:7.4.9-alpine', command: ['redis-server', '--appendonly', 'yes'], volumes: ['redis:/data'] },
      }, volumes: { files: {}, state: {}, neo4j: {}, qdrant: {}, redis: {} },
    };
  }
  async function manageRest(job) {
    const { operation, revision } = job;
    if (operation === 'start') {
      const current = await restStatus();
      if (!current.installed) fail(409, 'rest_not_installed');
      if (!current.configured) fail(409, 'rest_environment_missing');
      if (revision !== current.revision) fail(409, 'rest_configuration_changed');
      await verifyRestSource(restDir);
      if ((await restStatus()).revision !== revision) fail(409, 'rest_configuration_changed');
      const control = { services: Object.fromEntries(REST_SERVICES.map(service => [service, { image: restProject + '-' + service }])) };
      await writeRestCompose(restControlCompose, control);
      await writeRestCompose(managedCompose, composeSpec(current.port));
      if (!(await runCompose(['up', '-d', '--build'], { action: 'start' })).ok) fail(503, 'compose_start_failed');
    } else {
      await managedRestPort();
      if (!(await runCompose(['stop'], { action: 'stop' })).ok) fail(503, 'compose_stop_failed');
    }
  }
  async function verifySkillDependencies(directory) {
    const probe = 'require("yaml"); const db = new (require("better-sqlite3"))(":memory:"); db.prepare("SELECT 1").get(); db.close();';
    return (await command(execPath, ['-e', probe], directory, 'install')).ok;
  }
  async function reuseLegacySkillDependencies(sourceDir = pluginDir) {
    if (!runtimeDir) return false;
    if (await installedSkillRuntime(runtimeDir) || await adoptSkillRuntime(pluginDir, runtimeDir)) return true;
    sourceDir = resolve(sourceDir);
    const modules = join(sourceDir, 'node_modules');
    if (!await checkedPath(join(modules, '@memtensor/memos-local-plugin/package.json')) ||
      !await checkedPath(join(sourceDir, 'package-lock.json')) || !await compatibleSkillLock(pluginDir, sourceDir)) return false;
    // Test the old native module with the same Node executable that will start the engine.
    if (!await verifySkillDependencies(sourceDir)) return false;
    await checkedPath(dirname(runtimeDir), { directory: true, create: true });
    await installSkillRuntime(pluginDir, runtimeDir, async directory => {
      await fs.cp(modules, join(directory, 'node_modules'), { recursive: true, verbatimSymlinks: true });
      if (!await verifySkillDependencies(directory)) fail(503, 'legacy_dependencies_incompatible');
    });
    return true;
  }
  async function skillInstalled() {
    if (!await checkedPath(join(pluginDir, 'skill-engine.mjs'))) return false;
    return Boolean(await installedSkillRuntime(runtimeDir) || await adoptSkillRuntime(pluginDir, runtimeDir) ||
      await checkedPath(join(pluginDir, 'node_modules/@memtensor/memos-local-plugin/package.json')));
  }
  function requireIdle() {
    if (closing) fail(503, 'manager_closing');
    if (activeJob || lifecycle) fail(409, 'manager_busy');
  }
  async function saveConfig(args) {
    keys(args, ['content', 'validate']);
    if (typeof args.content !== 'string' || !args.content.trim() || args.content.includes('\0')) fail(400, 'invalid_config_content');
    if (Buffer.byteLength(args.content) > CONFIG_LIMIT) fail(413, 'config_too_large');
    await validateConfig(args.content, await installedSkillRuntime(runtimeDir) ? runtimeDir : pluginDir);
    await checkedPath(skillDir, { directory: true });
    await checkedPath(configFile);
    const temp = join(skillDir, `.config-${randomBytes(12).toString('hex')}.tmp`);
    try {
      await fs.writeFile(temp, args.content, { flag: 'wx', mode: 0o600 });
      await checkedPath(configFile);
      await fs.rename(temp, configFile);
    } finally { await fs.unlink(temp).catch((error) => { if (error.code !== 'ENOENT') throw error; }); }
    log('manager', 'Model configuration saved; learning settings unchanged');
    return { saved: true, exists: true, validated: true, restartRequired: skill.state === 'running' };
  }
  const gitArgs = ['-c', `core.hooksPath=${join(tmpDir, 'empty-hooks')}`, '-c', 'protocol.file.allow=never', '-c', 'credential.helper='];
  async function verifyRestSource(directory) {
    const git = args => command('git', [...gitArgs, '-C', directory, ...args], managerDir, 'rest', commandTimeoutMs, true);
    const head = await git(['rev-parse', 'HEAD']);
    if (!head.ok || head.output.trim() !== COMMIT) fail(409, 'rest_commit_mismatch');
    const status = await git(['-c', 'core.fsmonitor=false', 'status', '--porcelain', '--untracked-files=all', '--ignored']);
    if (!status.ok || status.output.trim()) fail(409, 'rest_source_modified');
    if (!await checkedPath(join(directory, 'docker/Dockerfile')) || !await checkedPath(join(directory, 'docker/docker-compose.yml'))) fail(409, 'rest_compose_unsupported');
  }
  async function install(job) {
    job.status = 'running';
    try {
      if (job.operation) {
        job.step = 'compose_' + job.operation;
        await manageRest(job);
      } else if (job.component === 'documents') {
        job.step = 'python_venv';
        const python = await resolvePython();
        if (!python) fail(503, 'python_not_found');
        const [executable, ...args] = python;
        if (!(await command(executable, [...args, '-I', '-m', 'venv', '--copies', documentEnv], managerDir, 'install')).ok) {
          await fs.rm(documentEnv, { recursive: true, force: true }).catch(() => {});
          fail(503, 'python_venv_failed');
        }
        await checkedPath(documentPython);
        job.step = 'install_parsers';
        if (!(await command(documentPython, ['-I', '-m', 'pip', '--isolated', 'install', '--cache-dir', join(tmpDir, 'pip'), '-r', join(pluginDir, 'requirements-documents.txt')], managerDir, 'install')).ok) fail(503, 'document_install_failed');
      } else if (job.component === 'skills') {
        job.step = 'reuse_dependencies';
        if (!await reuseLegacySkillDependencies()) {
          if (!npmCli || !runtimeDir) fail(409, 'npm_not_available');
          await checkedPath(dirname(runtimeDir), { directory: true, create: true });
          await installSkillRuntime(pluginDir, runtimeDir, async directory => {
            for (const [step, args] of [
              ['npm_ci', [npmCli, 'ci', '--legacy-peer-deps', '--ignore-scripts']],
              ['sqlite_rebuild', [npmCli, 'rebuild', 'better-sqlite3']],
            ]) {
              job.step = step;
              if (step === 'sqlite_rebuild' && await verifySkillDependencies(directory)) continue;
              if (!(await command(execPath, args, directory, 'install')).ok) fail(503, 'install_command_failed');
            }
            job.step = 'verify_sqlite';
            if (!await verifySkillDependencies(directory)) fail(503, 'install_command_failed');
            job.step = 'prepare_engine';
          });
        }
      } else if (job.component === 'rest') {
        if (await checkedPath(restDir, { directory: true })) fail(409, 'rest_checkout_already_exists');
        const stage = await fs.mkdtemp(join(managerDir, 'rest-download-'));
        try {
          job.step = 'git_clone';
          if (!(await command('git', [...gitArgs, 'clone', '--no-checkout', '--', REPOSITORY, stage], managerDir, 'install')).ok) fail(503, 'git_clone_failed');
          job.step = 'git_checkout';
          if (!(await command('git', [...gitArgs, '-C', stage, 'checkout', '--detach', COMMIT], managerDir, 'install')).ok) fail(503, 'git_checkout_failed');
          job.step = 'verify_commit';
          await verifyRestSource(stage);
          if (await checkedPath(restDir, { directory: true })) fail(409, 'rest_checkout_already_exists');
          await fs.rename(stage, restDir);
        } finally { await fs.rm(stage, { recursive: true, force: true }); }
      }
      job.status = 'succeeded';
      job.step = 'complete';
      log(job.operation ? 'rest' : 'install', job.operation ? 'Compose action completed; readiness not checked' : 'Installation completed; services and learning were not started');
    } catch (error) {
      job.status = 'failed';
      job.error = error instanceof ManagerError ? error.code : 'install_failed';
      log('install', 'Installation failed; see job error code');
    } finally { activeJob = null; }
  }
  function queue(component, operation, revision) {
    const job = { id: randomBytes(12).toString('hex'), component, operation, revision, status: 'queued', step: 'queued' };
    jobs.push(job);
    if (jobs.length > 8) jobs.shift();
    activeJob = job;
    job.promise = Promise.resolve().then(() => install(job));
    return { jobId: job.id, status: 'queued' };
  }
  async function dispatch(action, args = {}) {
    if (closing) fail(503, 'manager_closing');
    switch (action) {
      case 'status': {
        keys(args, []);
        const git = await available('git');
        return { dependencies: { node: Boolean(execPath), npm: Boolean(npmCli), git },
          services: { skill: { ...skill, owned: Boolean(skillChild), installed: await skillInstalled() } },
          documents: { environmentPresent: Boolean(await checkedPath(documentPython)) },
          config: { exists: Boolean(await checkedPath(configFile)) },
          jobs: jobs.map(({ id, component, status, step, operation, error }) => ({ id, component, status, step, operation, ...(error ? { error } : {}) })),
          learningChanged: false, notChecked: ['model_connectivity', 'learning', 'external_processes'] };
      }
      case 'rest_status':
        keys(args, []);
        return restStatus();
      case 'config_get':
        keys(args, []);
        return { exists: Boolean(await checkedPath(configFile)), template: TEMPLATE, secretsReturned: false };
      case 'config_save': return saveConfig(args);
      case 'logs': {
        keys(args, ['service']);
        if (args.service !== undefined && !['skill', 'rest', 'install', 'manager'].includes(args.service)) fail(400, 'invalid_service');
        return { lines: logs.filter(entry => !args.service || entry.service === args.service).slice(-100).map(entry => entry.line), redacted: true, childOutput: 'suppressed' };
      }
      case 'start': {
        keys(args, args.service === 'rest' ? ['service', 'revision'] : ['service']);
        if (args.service === 'rest') {
          if (typeof args.revision !== 'string' || !/^[a-f0-9]{64}$/.test(args.revision)) fail(409, 'rest_configuration_changed');
          if (activeJob?.component === 'rest' && activeJob.operation === 'start' && activeJob.revision === args.revision) return { jobId: activeJob.id, status: activeJob.status };
          requireIdle();
          return queue('rest', 'start', args.revision);
        }
        if (args.service !== 'skill') fail(400, 'invalid_service');
        requireIdle();
        lifecycle = true;
        try {
          if (skillChild) return { state: skill.state, owned: true, alreadyRunning: true };
          const settings = await readSettings();
          if (settings.skillFollowModel !== true && !await checkedPath(configFile)) fail(409, 'skill_config_missing');
          if (!await skillInstalled()) fail(409, 'skill_dependency_missing');
          const port = portNumber(settings.skillPort ?? 18806);
          if (!execPath) fail(409, 'node_not_available');
          const record = launch(execPath, [join(pluginDir, 'skill-engine.mjs'), String(port)], pluginDir, 'skill');
          skillChild = record; skill.state = 'running'; skill.exitCode = null;
          record.done.then(result => {
            if (skillChild !== record) return;
            skillChild = null; skill.state = result.ok ? 'stopped' : 'failed'; skill.exitCode = result.code;
          });
          return { state: 'running', owned: true, readiness: 'not_checked' };
        } finally { lifecycle = false; }
      }
      case 'stop': {
        keys(args, ['service']);
        if (args.service === 'rest') {
          if (activeJob?.component === 'rest' && activeJob.operation === 'stop') return { jobId: activeJob.id, status: activeJob.status };
          requireIdle();
          return queue('rest', 'stop');
        }
        if (args.service !== 'skill') fail(400, 'invalid_service');
        if (lifecycle) fail(409, 'manager_busy');
        lifecycle = true;
        try {
          if (!skillChild) return { state: 'stopped', owned: false, externalProcessesUntouched: true };
          await terminate(skillChild); skill.state = 'stopped'; skill.exitCode = null;
          return { state: 'stopped', owned: false, externalProcessesUntouched: true };
        } finally { lifecycle = false; }
      }
      case 'install': {
        keys(args, ['component']);
        if (!['skills', 'documents', 'rest'].includes(args.component)) fail(400, 'unsupported_component');
        if (args.component === 'rest' && await checkedPath(composeFile)) return { status: 'succeeded', reused: true };
        if (args.component === 'skills' && await installedSkillRuntime(runtimeDir)) return { status: 'succeeded', reused: true };
        if (activeJob?.component === args.component && !activeJob.operation) return { jobId: activeJob.id, status: activeJob.status };
        requireIdle();
        if (args.component === 'skills') {
          if (skillChild) fail(409, 'stop_owned_service_before_install');
          if (!runtimeDir) fail(409, 'node_not_available');
        }
        return queue(args.component);
      }
      case 'extract': {
        keys(args, ['filename', 'base64']);
        if (typeof args.base64 !== 'string' || !args.base64 || args.base64.length > Math.ceil(DOCUMENT_LIMITS.inputBytes / 3) * 4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(args.base64)) fail(400, 'invalid_document_bytes');
        const bytes = Buffer.from(args.base64, 'base64');
        if (bytes.length > DOCUMENT_LIMITS.inputBytes || bytes.toString('base64') !== args.base64) fail(400, 'invalid_document_bytes');
        const executable = await checkedPath(documentPython) ? documentPython : python;
        try { return await createDocumentExtractor({ executable, runner: (file, argv, options) => spawn(file, argv, { ...options, env: childEnv }) })({ filename: args.filename, bytes }); }
        catch (error) { if (error instanceof DocumentExtractionError) fail(422, error.code); throw error; }
      }
      default: fail(400, 'unknown_action');
    }
  }
  function send(res, status, value) {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff', 'Connection': 'close' });
    res.end(JSON.stringify(value));
  }
  function body(req) {
    const declared = req.headers['content-length'];
    if (declared !== undefined && (!/^\d+$/.test(declared) || Number(declared) > BODY_LIMIT)) fail(413, 'request_too_large');
    return new Promise((done, reject) => {
      let count = 0;
      let chunks = [];
      let rejected = false;
      req.on('data', (chunk) => {
        count += chunk.length;
        if (count > BODY_LIMIT) {
          if (!rejected) reject(new ManagerError(413, 'request_too_large'));
          rejected = true;
          chunks = [];
        } else if (!rejected) chunks.push(chunk);
      });
      req.once('end', () => {
        if (rejected) return;
        try { done(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
        catch { reject(new ManagerError(400, 'invalid_json')); }
      });
      req.once('error', () => reject(new ManagerError(400, 'request_interrupted')));
      req.once('aborted', () => reject(new ManagerError(400, 'request_interrupted')));
    });
  }
  const server = createServer(async (req, res) => {
    try {
      const supplied = Buffer.from(req.headers.authorization ?? '');
      const authorizationCount = req.rawHeaders.filter((_, index) => index % 2 === 0 && req.rawHeaders[index].toLowerCase() === 'authorization').length;
      if (req.socket.remoteAddress !== '127.0.0.1' || own(req.headers, 'origin') || authorizationCount !== 1 ||
        supplied.length !== authKey.length || !timingSafeEqual(supplied, authKey)) fail(401, 'unauthorized');
      if (!/^127\.0\.0\.1(?::\d{1,5})?$/.test(req.headers.host ?? '')) fail(403, 'invalid_host');
      if (req.method === 'GET' && req.url === '/health') {
        send(res, 200, { status: 'ok', service: 'pi-desktop-memos-manager', protocolVersion: 1 });
        return;
      }
      if (req.method !== 'POST' || req.url !== '/v1/manage') fail(404, 'unknown_endpoint');
      if (!/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(req.headers['content-type'] ?? '')) fail(415, 'json_required');
      const input = await body(req);
      keys(input, ['action', 'args']);
      if (typeof input.action !== 'string') fail(400, 'invalid_request');
      const result = await dispatch(input.action, input.args === undefined ? {} : input.args);
      send(res, 200, { result });
    } catch (error) {
      req.resume();
      if (!res.destroyed && !res.headersSent) send(res, error instanceof ManagerError ? error.status : 500,
        { error: error instanceof ManagerError ? error.code : 'manager_operation_failed' });
    }
  });
  server.requestTimeout = 15000;
  server.headersTimeout = 10000;
  server.keepAliveTimeout = 1000;
  server.maxHeadersCount = 32;
  server.maxConnections = 32;
  async function listen(port = 18807) {
    portNumber(port, true); // Port zero is useful only to local embedders/tests; CLI disallows it.
    if (closing || server.listening) fail(409, 'manager_not_listenable');
    await new Promise((done, reject) => {
      const onError = (error) => { server.off('listening', onListen); reject(error); };
      const onListen = () => { server.off('error', onError); done(); };
      server.once('error', onError);
      server.once('listening', onListen);
      server.listen(port, '127.0.0.1');
    });
    return { host: '127.0.0.1', port: server.address().port };
  }
  function close() {
    if (closePromise) return closePromise;
    closing = true;
    closePromise = (async () => {
      const stopped = server.listening ? new Promise((done) => { server.close(done); server.closeIdleConnections(); }) : Promise.resolve();
      const results = await Promise.allSettled([...children].map(terminate));
      if (activeJob?.promise) await activeJob.promise;
      await stopped;
      if (results.some((result) => result.status === 'rejected')) fail(503, 'child_stop_unconfirmed');
    })();
    return closePromise;
  }
  async function closeWhenIdle() {
    requireIdle();
    if ([...children].some(child => child !== skillChild)) fail(409, 'manager_busy');
    try { await close(); }
    catch (error) {
      closing = false;
      closePromise = undefined;
      throw error;
    }
  }
  return { server, listen, close, closeWhenIdle, dispatch, reuseLegacySkillDependencies, hasSkillProcess: () => Boolean(skillChild) };
}

async function main() {
  if (process.argv[2] === '--reuse-skill-deps' && process.argv.length === 4) {
    const manager = await createManager();
    try {
      if (!await manager.reuseLegacySkillDependencies(process.argv[3])) fail(409, 'legacy_dependencies_incompatible');
      console.log('Compatible MemOS skill dependencies are ready in the profile data directory.');
    } finally { await manager.close(); }
    return;
  }
  if (process.argv.length > 3 || (process.argv[2] !== undefined && !/^\d+$/.test(process.argv[2]))) fail(400, 'invalid_port');
  const port = portNumber(Number(process.argv[2] ?? 18807));
  const manager = await createManager();
  try { await manager.listen(port); } catch (error) { await manager.close(); throw error; }
  console.log(`MemOS manager listening on 127.0.0.1:${port}; learning is unchanged`);
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => {
    void manager.close().catch(() => { process.exitCode = 1; });
  });
}
if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  await main().catch(() => { console.error('MemOS manager failed; check local installation, configuration and port'); process.exitCode = 1; });
}
