const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const local = require('./local-memory.cjs');
const clockPattern = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
const maxSize = 10 * 1024 * 1024;

function targetKey(target) {
  const directory = local.normalizeDirectory(target.localMemoryPath);
  return [process.platform === 'win32' ? directory.toLowerCase() : directory, target.scope, target.cubeId, target.library];
}
function targetConfig(target, time) {
  if (!clockPattern.test(time) || !/^[a-f0-9]{64}$/.test(target.scope) || !/^pi-(project|shared|named|session)-[a-f0-9]{64}$/.test(target.cubeId) ||
      !/^[A-Za-z0-9\u3400-\u9fff][A-Za-z0-9_\u3400-\u9fff-]{0,39}$/.test(target.library)) throw new Error('备份范围或时间无效。');
  return { time, localMemoryPath: local.normalizeDirectory(target.localMemoryPath), scope: target.scope, cubeId: target.cubeId, library: target.library };
}
function config(value) {
  if (!value) return null;
  try { const item = JSON.parse(value); return targetConfig(item, item.time); }
  catch { throw new Error('定时备份配置无效，请重新保存。'); }
}
function fileFor(directory, target) {
  const key = createHash('sha256').update(JSON.stringify(targetKey(target))).digest('hex');
  return path.join(directory, 'snapshot-' + key + '.json');
}
function existing(file) {
  let stat;
  try { stat = fs.lstatSync(file); } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > maxSize) throw new Error('定时快照文件无效。');
  return stat;
}
function snapshot(target, file) {
  const content = local.withLocalStore(target.localMemoryPath, {}, db => local.exportSnapshot(db, target));
  if (Buffer.byteLength(content) > maxSize) throw new Error('快照超过 10 MiB 上限。');
  const temporary = file + '.' + randomUUID() + '.tmp';
  const fd = fs.openSync(temporary, 'wx', 0o600);
  try {
    try { fs.writeFileSync(fd, content); fs.fsyncSync(fd); }
    finally { fs.closeSync(fd); }
    existing(file);
    fs.renameSync(temporary, file);
  } finally { fs.rmSync(temporary, { force: true }); }
}
function createBackupScheduler(pi) {
  let timer;
  let pending;
  let failure;
  let enabled = false;
  async function runDue(now = new Date()) {
    if (!enabled || pending || !pi.plugin.getDataPath) return;
    pending = (async () => {
      const target = config((await pi.plugin.getSettings()).scheduledBackup);
      if (!enabled || !target) return;
      const [hour, minute] = target.time.split(':').map(Number);
      const due = new Date(now);
      due.setHours(hour, minute, 0, 0);
      if (now < due) return;
      const file = fileFor(await pi.plugin.getDataPath(), target);
      const latest = config((await pi.plugin.getSettings()).scheduledBackup);
      if (!enabled || JSON.stringify(latest) !== JSON.stringify(target) || existing(file)?.mtimeMs >= +due) return;
      snapshot(target, file);
      failure = undefined;
    })();
    try { await pending; }
    catch { failure = '定时备份未完成，请检查数据库和插件数据目录。'; }
    finally { pending = undefined; }
  }
  return {
    start() {
      if (enabled) return;
      enabled = true;
      timer = setInterval(runDue, 60000);
      timer.unref();
      void runDue();
    },
    stop() { enabled = false; clearInterval(timer); },
    async status(rawSettings, target) {
      const current = config(rawSettings.scheduledBackup);
      const file = fileFor(await pi.plugin.getDataPath(), target);
      const stat = existing(file);
      const same = current && JSON.stringify(targetKey(current)) === JSON.stringify(targetKey(target));
      return { time: same ? current.time : null, anotherScope: Boolean(current && !same), lastBackup: stat?.mtime.toISOString() ?? null, ...(same && failure ? { failure } : {}) };
    },
    async download(target) {
      const file = fileFor(await pi.plugin.getDataPath(), target);
      if (!existing(file)) throw new Error('当前库还没有定时快照。');
      const content = fs.readFileSync(file, 'utf8');
      if (Buffer.byteLength(content) > maxSize) throw new Error('定时快照超过大小上限。');
      return { content };
    },
    runDue,
  };
}
module.exports = { config, targetConfig, createBackupScheduler };
