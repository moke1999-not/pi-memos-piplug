const { randomUUID } = require('node:crypto');
const { constants } = require('node:fs');
const { lstat, mkdir, open, rename, rm } = require('node:fs/promises');
const { dirname, join } = require('node:path');
const { TextDecoder } = require('node:util');
const { normalizeRemoteUrl } = require('./remote.cjs');

const modelRoutes = new Map([['vision', '/chat/completions'], ['embedding', '/embeddings'], ['multimodal', '/embeddings']]);
const modelsRoute = '/models';
const emptyConnection = { endpoint: '', model: '', apiKey: '', revision: '' };
const maxConfigBytes = 16 * 1024;
const defaultResponseBytes = 4 * 1024 * 1024;
const defaultTimeoutMs = 15000;
const maxChoices = 200;
const pendingSaves = new Map();
const revisionPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function connectionChanged() {
  return Object.assign(new Error('模型连接已改变，请刷新后重新确认。'), { code: 'CONNECTION_CHANGED' });
}

function normalizeEndpoint(value) {
  const invalid = () => new Error('请填写有效的 HTTPS 模型服务基础地址或带端口的 http://127.0.0.1 地址。');
  if (typeof value !== 'string' || value.length > 2048 || !value.isWellFormed()) throw invalid();
  const local = /^http:\/\/127\.0\.0\.1:(\d{1,5})(?=\/|$)/.exec(value);
  const port = Number(local?.[1]);
  if (local ? port < 1 || port > 65535 : !/^https:\/\/[^/@?#\\]+(?:\/|$)/i.test(value)) throw invalid();
  try {
    const input = local ? `https://${value.slice('http://'.length)}` : value;
    const canonical = normalizeRemoteUrl(input);
    // The HTTPS parser elides port 443. Preserve every explicit HTTP port.
    const endpoint = local ? canonical.replace(/^https:\/\/127\.0\.0\.1(?::\d+)?/, `http://127.0.0.1:${port}`) : canonical;
    if (endpoint.length > 2048) throw invalid();
    return endpoint;
  } catch {
    throw invalid();
  }
}

function validModelId(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 240 && !/[\s\p{C}]/u.test(value);
}

function validApiKey(value) {
  return typeof value === 'string' && value.length <= 4096 && !/[^\x21-\x7e]/.test(value);
}

function validateConnection(config) {
  if (!config || !validModelId(config.model) || !validApiKey(config.apiKey) ||
      typeof config.revision !== 'string' || config.revision.length !== 36 || !revisionPattern.test(config.revision)) {
    throw new Error('模型连接配置无效。');
  }
  return { endpoint: normalizeEndpoint(config.endpoint), model: config.model, apiKey: config.apiKey, revision: config.revision };
}

async function connectionPath(pi, kind) {
  if (!modelRoutes.has(kind)) throw new Error('模型连接类型无效。');
  try {
    return join(await pi.plugin.getDataPath(), `model-connection-${kind}.json`);
  } catch {
    throw new Error('无法访问模型连接配置目录。');
  }
}

async function readConnection(path) {
  const invalid = () => new Error('无法读取模型连接配置或配置无效。');
  let before;
  try {
    before = await lstat(path);
  } catch (error) {
    if (error.code === 'ENOENT') return emptyConnection;
    throw invalid();
  }
  try {
    if (!before.isFile() || before.nlink !== 1 || before.size > maxConfigBytes) throw invalid();
    const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try {
      const opened = await file.stat();
      if (!opened.isFile() || opened.nlink !== 1 || opened.dev !== before.dev || opened.ino !== before.ino ||
          opened.size > maxConfigBytes) throw invalid();
      const buffer = Buffer.alloc(maxConfigBytes + 1);
      let length = 0;
      while (length < buffer.length) {
        const { bytesRead } = await file.read(buffer, length, buffer.length - length, length);
        if (bytesRead === 0) break;
        length += bytesRead;
      }
      if (length > maxConfigBytes) throw invalid();
      const raw = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, length)));
      return validateConnection(raw);
    } finally {
      await file.close();
    }
  } catch {
    throw invalid();
  }
}

function publicConnection({ endpoint, model, apiKey, revision }) {
  return { endpoint, model, revision, apiKeyConfigured: apiKey !== '' };
}

async function publicModelConnection(pi, kind) {
  return publicConnection(await readConnection(await connectionPath(pi, kind)));
}

function readDraft(input, saved) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('模型连接设置格式无效。');
  if (input.expectedRevision !== saved.revision) throw connectionChanged();
  const { apiKey = '', clearApiKey = false } = input;
  if (!validApiKey(apiKey) || typeof clearApiKey !== 'boolean') throw new Error('模型服务密钥设置无效。');
  const endpoint = normalizeEndpoint(input.endpoint);
  const retainedKey = endpoint === saved.endpoint ? saved.apiKey : '';
  return { endpoint, apiKey: clearApiKey ? '' : apiKey || retainedKey };
}

async function writeConnection(path, config) {
  const temporary = `${path}.${randomUUID()}.tmp`;
  let created = false;
  try {
    await mkdir(dirname(path), { recursive: true });
    const file = await open(temporary, 'wx', 0o600);
    created = true;
    try {
      await file.writeFile(JSON.stringify(config), 'utf8');
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(temporary, path);
  } catch {
    if (created) await rm(temporary, { force: true }).catch(() => {});
    throw new Error('无法保存模型连接配置。');
  }
}

async function saveModelConnection(pi, kind, input) {
  const path = await connectionPath(pi, kind);
  const previousSave = pendingSaves.get(path) ?? Promise.resolve();
  const pending = previousSave.catch(() => {}).then(async () => {
    const saved = await readConnection(path);
    const draft = readDraft(input, saved);
    if (!validModelId(input.model)) throw new Error('请选择或填写有效的模型 ID。');
    const config = { ...draft, model: input.model, revision: randomUUID() };
    await writeConnection(path, config);
    return publicConnection(config);
  });
  pendingSaves.set(path, pending);
  try {
    return await pending;
  } finally {
    if (pendingSaves.get(path) === pending) pendingSaves.delete(path);
  }
}

async function selectedModelConnection(pi, kind, revision) {
  const config = await readConnection(await connectionPath(pi, kind));
  if (!config.revision) throw new Error('请先保存模型连接和模型选择。');
  if (config.revision !== revision) throw connectionChanged();
  return config;
}

async function assertCurrent(path, expected) {
  const current = await readConnection(path);
  if (current.revision !== expected.revision || current.endpoint !== expected.endpoint ||
      current.model !== expected.model || current.apiKey !== expected.apiKey) throw connectionChanged();
}

function parseModelJson(response, limit, apiKey) {
  const invalid = () => new Error('模型服务响应无效或超过大小限制。');
  const status = response?.status;
  if (Number.isInteger(status) && status >= 300 && status < 400) {
    throw Object.assign(new Error('模型服务返回了重定向，连接已停止。'), { code: 'REDIRECT_DISALLOWED' });
  }
  if (!Number.isInteger(status) || status < 200 || status >= 300) throw new Error('模型服务请求未成功。');
  const encoded = response.bodyBase64;
  if (typeof encoded !== 'string' || encoded.length > Math.ceil(limit / 3) * 4 || encoded.length % 4 !== 0) throw invalid();
  const bytes = Buffer.from(encoded, 'base64');
  if (bytes.length > limit || bytes.toString('base64') !== encoded) throw invalid();
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    function rejectKeyEcho(key, value) {
      if ((!Array.isArray(this) && key.includes(apiKey)) || (typeof value === 'string' && value.includes(apiKey))) throw invalid();
      return value;
    }
    return JSON.parse(text, apiKey ? rejectKeyEcho : undefined);
  } catch {
    throw invalid();
  }
}

async function requestJson(pi, target, route, guard, {
  payload, signal, check, maxResponseBytes = defaultResponseBytes, timeoutMs = defaultTimeoutMs,
} = {}) {
  const verify = async () => {
    signal?.throwIfAborted();
    await check?.();
    signal?.throwIfAborted();
    await guard();
    signal?.throwIfAborted();
  };
  if (!Number.isSafeInteger(maxResponseBytes) || maxResponseBytes < 1 || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1) {
    throw new Error('模型服务请求限制无效。');
  }
  const discovery = route === modelsRoute;
  if (discovery && payload !== undefined) throw new Error('模型列表请求不接受正文。');
  let body;
  if (payload !== undefined) {
    try { body = JSON.stringify(payload); }
    catch { throw new Error('模型服务请求正文无效。'); }
    if (body === undefined) throw new Error('模型服务请求正文无效。');
  }
  const headers = {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (target.apiKey) headers.Authorization = `Bearer ${target.apiKey}`;

  await verify();
  const unavailable = () => new Error('当前 PI-Desktop 缺少禁止重定向和限制响应大小的网络能力。');
  let capabilities;
  try {
    capabilities = await pi.net.getCapabilities();
  } catch {
    throw unavailable();
  } finally {
    await verify();
  }
  if (!Array.isArray(capabilities?.fetchRedirectModes) || !capabilities.fetchRedirectModes.includes('error') ||
      capabilities.binaryResponseBody !== true || !Number.isSafeInteger(capabilities.maxResponseBodyBytes) ||
      capabilities.maxResponseBodyBytes < 1) throw unavailable();
  const limit = Math.min(maxResponseBytes, capabilities.maxResponseBodyBytes);
  let response;
  try {
    response = await pi.net.fetch({
      url: target.endpoint + route, method: discovery ? 'GET' : 'POST', headers,
      ...(body === undefined ? {} : { body }), redirect: 'error', responseType: 'base64', maxResponseBytes: limit, timeoutMs,
    });
  } catch {
    throw new Error('无法访问模型服务，请检查连接设置。');
  } finally {
    await verify();
  }
  return parseModelJson(response, limit, target.apiKey);
}

async function requestModelJson(pi, kind, config, route, {
  payload, signal, check, maxResponseBytes = defaultResponseBytes, timeoutMs = defaultTimeoutMs,
} = {}) {
  signal?.throwIfAborted();
  const path = await connectionPath(pi, kind);
  if (route !== modelsRoute && route !== modelRoutes.get(kind)) throw new Error('模型服务请求路径无效。');
  const target = validateConnection(config);
  return requestJson(pi, target, route, () => assertCurrent(path, target), { payload, signal, check, maxResponseBytes, timeoutMs });
}

async function listModelChoices(pi, kind, input, { signal, check } = {}) {
  signal?.throwIfAborted();
  const path = await connectionPath(pi, kind);
  const saved = await readConnection(path);
  const draft = readDraft(input, saved);
  const result = await requestJson(pi, draft, modelsRoute, () => assertCurrent(path, saved), { signal, check });
  if (!Array.isArray(result?.data)) throw new Error('模型服务未返回有效的模型列表。');
  const ids = new Set();
  for (const entry of result.data) {
    if (validModelId(entry?.id)) ids.add(entry.id);
    if (ids.size === maxChoices) break;
  }
  return [...ids];
}

module.exports = { publicModelConnection, saveModelConnection, selectedModelConnection, listModelChoices, requestModelJson };
