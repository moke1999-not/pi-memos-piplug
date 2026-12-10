const { createHash, randomUUID } = require('node:crypto');
const { mkdir, lstat, readFile, writeFile, rename, rm } = require('node:fs/promises');
const { join } = require('node:path');

const defaults = { version: 1, revision: '', memoryEnabled: false, memoryUrl: '', memoryAuth: 'bearer', memoryToken: '', hubEnabled: false, hubUrl: '', hubToken: '' };
const explicitHosts = new WeakMap();
let saving = Promise.resolve();
function normalizeRemoteUrl(value) {
  if (typeof value !== 'string' || value.length > 2048 || /[\\\s\u0000-\u001f?#]/.test(value)) throw new Error('远程地址必须是无账号、查询参数或片段的 HTTPS 基础地址。');
  let url;
  try { url = new URL(value); } catch { throw new Error('远程地址无效，请填写 HTTPS 基础地址。'); }
  const rawPath = value.replace(/^https:\/\/[^/]+/i, '');
  if (url.protocol !== 'https:' || url.username || url.password || !url.hostname || url.port === '0' ||
      /(?:^|\/)(?:\.|%2e){1,2}(?:\/|$)|%2f|%5c/i.test(rawPath) ||
      ['169.254.169.254', '100.100.100.200', 'metadata.google.internal', 'metadata'].includes(url.hostname.toLowerCase())) {
    throw new Error('远程地址必须是无账号、查询参数或路径跳转的 HTTPS 基础地址。');
  }
  return url.href.replace(/\/+$/, '');
}
function validate(raw) {
  if (!raw || raw.version !== 1 || typeof raw.memoryEnabled !== 'boolean' || typeof raw.hubEnabled !== 'boolean' ||
      !['bearer', 'raw'].includes(raw.memoryAuth)) throw new Error('远程配置无效，请在管理面板重新保存。');
  if (raw.revision !== undefined && (typeof raw.revision !== 'string' || (raw.revision !== '' && !/^[a-f0-9-]{36}$/.test(raw.revision)))) throw new Error('远程配置版本无效。');
  const config = { ...defaults, revision: raw.revision ?? '' };
  for (const kind of ['memory', 'hub']) {
    const enabled = raw[kind + 'Enabled'];
    const url = raw[kind + 'Url'];
    const token = raw[kind + 'Token'];
    if (typeof url !== 'string' || typeof token !== 'string' || token.length > 4096 || /[\u0000-\u0020\u007f]/.test(token)) throw new Error('远程配置中的地址或令牌无效。');
    config[kind + 'Enabled'] = enabled;
    config[kind + 'Url'] = url ? normalizeRemoteUrl(url) : '';
    config[kind + 'Token'] = token;
    if (enabled && (!url || !token)) throw new Error('开启远程连接前必须填写 HTTPS 地址和认证令牌。');
  }
  config.memoryAuth = raw.memoryAuth;
  return config;
}
async function load(pi) {
  // Hosts predating the data-path API can keep using the original local-only mode.
  if (typeof pi.plugin.getDataPath !== 'function') return { ...defaults };
  const path = join(await pi.plugin.getDataPath(), 'remote.json');
  let info;
  try { info = await lstat(path); } catch (error) {
    if (error.code === 'ENOENT') return { ...defaults };
    throw new Error('无法读取远程配置。');
  }
  if (!info.isFile() || info.isSymbolicLink() || info.size > 16384) throw new Error('远程配置文件无效。');
  try { return validate(JSON.parse(await readFile(path, 'utf8'))); }
  catch { throw new Error('远程配置无效，请在管理面板检查配置文件；已停止连接。'); }
}
function publicConfig(config) {
  const { memoryToken, hubToken, version, ...visible } = config;
  return { ...visible, memoryTokenConfigured: !!memoryToken, hubTokenConfigured: !!hubToken };
}
async function remoteConfig(pi) { return publicConfig(await load(pi)); }
async function saveRemoteConfig(pi, input) {
  const work = async () => {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('远程设置格式无效。');
    const old = await load(pi);
    if (input.expectedRevision !== undefined && input.expectedRevision !== old.revision) throw new Error('远程连接已改变，请刷新会话后重新确认。');
    const next = { ...defaults, revision: randomUUID(), memoryEnabled: input.memoryEnabled, hubEnabled: input.hubEnabled, memoryAuth: input.memoryAuth ?? 'bearer' };
    for (const kind of ['memory', 'hub']) {
      const key = kind + 'Token';
      const clearKey = 'clear' + kind[0].toUpperCase() + kind.slice(1) + 'Token';
      if (input[clearKey] !== undefined && typeof input[clearKey] !== 'boolean') throw new Error('清除令牌开关无效。');
      const url = input[kind + 'Url'];
      if (typeof url !== 'string') throw new Error('远程地址格式无效。');
      next[kind + 'Url'] = url ? normalizeRemoteUrl(url) : '';
      if (input[key] !== undefined && typeof input[key] !== 'string') throw new Error('远程令牌格式无效。');
      next[key] = input[clearKey] ? '' : input[key] || (next[kind + 'Url'] === old[kind + 'Url'] ? old[key] : '');
    }
    const checked = validate(next);
    const dir = await pi.plugin.getDataPath();
    await mkdir(dir, { recursive: true });
    const path = join(dir, 'remote.json');
    const temporary = path + '.' + randomUUID() + '.tmp';
    try {
      await writeFile(temporary, JSON.stringify(checked), { mode: 0o600, flag: 'wx' });
      await rename(temporary, path);
    } finally { await rm(temporary, { force: true }); }
    return publicConfig(checked);
  };
  const pending = saving.catch(() => {}).then(work);
  saving = pending;
  return pending;
}
// Pin one explicit operation to the saved transport across multi-request REST and Hub calls.
function explicitRemoteHost(pi, kind, expectedRevision) {
  const host = { plugin: pi.plugin, net: pi.net };
  explicitHosts.set(host, { kind, expectedRevision });
  return host;
}
function connectionChanged() {
  return Object.assign(new Error('远程连接已改变，操作已停止，请重新确认目标后重试。'), { code: 'CONNECTION_CHANGED' });
}
function remoteDisabled() {
  return Object.assign(new Error('远程功能尚未开启，请确认插件设置和对应的连接配置。'), { code: 'REMOTE_DISABLED' });
}
async function connection(pi, kind, port) {
  const explicit = explicitHosts.get(pi);
  if (explicit) {
    const settings = await pi.plugin.getSettings?.();
    if (kind !== explicit.kind || settings?.remoteFeaturesEnabled !== true) throw remoteDisabled();
  }
  const config = await load(pi);
  if (explicit?.expectedRevision !== undefined && explicit.expectedRevision !== config.revision) throw connectionChanged();
  if (!config[kind + 'Enabled']) {
    if (explicit) throw remoteDisabled();
    if (kind === 'hub') throw new Error('远程 Hub 尚未开启，请先在管理面板配置并确认。');
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('MemOS 本机端口必须是 1 至 65535 的整数。');
    return { kind, port, endpoint: 'http://127.0.0.1:' + port, key: 'local:' + port, authorization: '' };
  }
  const endpoint = config[kind + 'Url'];
  const token = config[kind + 'Token'];
  const authorization = kind === 'memory' && config.memoryAuth === 'raw' ? token : 'Bearer ' + token;
  const key = createHash('sha256').update(JSON.stringify([kind, endpoint, authorization, config.revision])).digest('hex');
  if (explicit) {
    if (explicit.key && explicit.key !== key) throw connectionChanged();
    explicit.key = key;
  }
  return { kind, port, endpoint, authorization, key };
}
const memoryConnection = (pi, port) => connection(pi, 'memory', port);
const hubConnection = (pi) => connection(pi, 'hub');
async function fetchConnection(pi, target, path, { payload, method, signal, timeoutMs = 15000, maxResponseBytes = 4 * 1024 * 1024, beforeSend } = {}) {
  signal?.throwIfAborted();
  if (typeof path !== 'string' || !path.startsWith('/') || path.startsWith('//') || /[\\#\u0000-\u0020]/.test(path) || /(?:^|\/)(?:\.|%2e){1,2}(?:\/|$)|%2f|%5c/i.test(path)) throw new Error('服务请求路径无效。');
  const capabilities = await pi.net.getCapabilities?.();
  if (!Array.isArray(capabilities?.fetchRedirectModes) || !capabilities.fetchRedirectModes.includes('error')) {
    throw Object.assign(new Error('请升级 PI-Desktop 至支持 net.fetch 禁止重定向的版本。'), { code: 'REDIRECT_UNSUPPORTED' });
  }
  await beforeSend?.();
  const current = await connection(pi, target.kind, target.port);
  signal?.throwIfAborted();
  if (current.key !== target.key) throw connectionChanged();
  const headers = { ...(payload === undefined ? {} : { 'Content-Type': 'application/json' }), ...(target.authorization ? { Authorization: target.authorization } : {}) };
  const binary = capabilities.binaryResponseBody === true;
  const limit = binary && Number.isSafeInteger(capabilities.maxResponseBodyBytes) && capabilities.maxResponseBodyBytes > 0
    ? Math.min(maxResponseBytes, capabilities.maxResponseBodyBytes) : maxResponseBytes;
  let response;
  try {
    response = await pi.net.fetch({ url: target.endpoint + path, method: method ?? (payload === undefined ? 'GET' : 'POST'), headers,
      ...(payload === undefined ? {} : { body: JSON.stringify(payload) }), redirect: 'error', timeoutMs,
      ...(binary ? { responseType: 'base64', maxResponseBytes: limit } : {}) });
  } catch (error) {
    signal?.throwIfAborted();
    if (!explicitHosts.has(pi)) throw error;
    throw new Error('远程请求未获确认，请检查连接状态。');
  }
  signal?.throwIfAborted();
  if (!Number.isInteger(response?.status) || response.status < 100 || response.status > 599) throw new Error('服务响应状态无效。');
  if (response.status >= 300 && response.status < 400) throw Object.assign(new Error('服务返回了重定向；已拒绝转发认证信息。'), { code: 'REDIRECT_DISALLOWED' });
  let bodyText = response.bodyText;
  if (binary) {
    const encoded = response.bodyBase64;
    if (typeof encoded !== 'string' || encoded.length > Math.ceil(limit / 3) * 4 || encoded.length % 4 !== 0 || /[^A-Za-z0-9+/=]/.test(encoded)) throw new Error('服务响应编码无效或超过大小限制。');
    const bytes = Buffer.from(encoded, 'base64');
    if (bytes.length > limit || bytes.toString('base64') !== encoded) throw new Error('服务响应编码无效或超过大小限制。');
    try { bodyText = new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
    catch { throw new Error('服务响应不是有效的 UTF-8 文本。'); }
  }
  if (typeof bodyText !== 'string' || Buffer.byteLength(bodyText) > limit) throw new Error('服务响应无效或超过大小限制。');
  return binary ? { ...response, bodyText } : response;
}
module.exports = { normalizeRemoteUrl, remoteConfig, saveRemoteConfig, memoryConnection, hubConnection, fetchConnection, explicitRemoteHost };
