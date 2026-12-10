const { readFile, lstat } = require('node:fs/promises');
const { join } = require('node:path');

function normalizeSharedProjectFolders(value) {
  if (typeof value !== 'string' || value.length > 10000) throw new Error('项目共享路径设置无效。');
  const folders = value.split(/\r?\n/).map(item => item.trim()).filter(Boolean);
  if (folders.length > 20) throw new Error('最多可配置 20 个项目共享文件夹。');
  const normalize = require('./local-memory.cjs').normalizeDirectory;
  const normalized = folders.map(normalize);
  const keys = normalized.map(item => process.platform === 'win32' ? item.toLowerCase() : item);
  if (new Set(keys).size !== keys.length) throw new Error('项目隔离文件夹不能重复。');
  return normalized.join('\n');
}
async function tokenAt(dataDir, relative) {
  const path = join(dataDir, relative, 'token');
  const info = await lstat(path).catch(() => null);
  if (!info?.isFile() || info.isSymbolicLink() || info.size > 128) throw new Error('本机服务令牌不存在或无效；请先按部署说明启动管理器或引擎。');
  const token = (await readFile(path, 'utf8')).trim();
  if (!/^[a-f0-9]{64}$/.test(token)) throw new Error('本机服务令牌格式无效。');
  return token;
}
async function localCall(pi, service, input, signal, timeoutMs = 35000) {
  const settings = await pi.plugin.getSettings();
  const health = service === 'skillHealth';
  const skills = health || service === 'skills' || service === 'models';
  if (!skills && service !== 'manager') throw new Error('不支持的本机服务。');
  const port = skills ? settings.skillPort ?? 18806 : settings.managerPort ?? 18807;
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('本机服务端口无效。');
  const capabilities = await pi.net.getCapabilities?.();
  if (!capabilities?.fetchRedirectModes?.includes('error')) throw new Error('宿主不支持禁止网络重定向。');
  const dataDir = await pi.plugin.getDataPath();
  const token = await tokenAt(dataDir, skills ? 'skill-engine' : 'manager');
  signal?.throwIfAborted();
  let response;
  try {
    const route = health ? '/health' : '/v1/' + (service === 'models' ? 'models' : skills ? 'skills' : 'manage');
    response = await pi.net.fetch({ url: `http://127.0.0.1:${port}${route}`,
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
      ...(health ? { method: 'GET' } : { method: 'POST', body: JSON.stringify(input) }), redirect: 'error', timeoutMs });
  } catch { signal?.throwIfAborted(); throw new Error('无法访问本机服务，请检查管理器/引擎和端口。'); }
  signal?.throwIfAborted();
  let data;
  try { data = JSON.parse(response.bodyText); } catch { throw new Error('本机服务响应格式无效。'); }
  if (service === 'skills' && input?.action === 'govern' && [400,404,409].includes(response.status)) {
    const messages = { 400: '治理参数无效，请重新打开记录编辑。', 404: '记录已删除或不属于当前范围，请刷新列表。', 409: '记录或运行环境已改变，请刷新详情；Hub 已发布记录须先明确撤回，不能直接删除。' };
    throw new Error(messages[response.status]);
  }
  if (response.status < 200 || response.status >= 300) {
    throw localServiceError(data?.error, response.status);
  }
  if (health) return data?.status === 'ok' && data.service === 'pi-desktop-memos-skills' && data.protocolVersion === 2;
  if (!data || !Object.hasOwn(data, 'result')) throw new Error('本机服务响应缺少结果。');
  return data.result;
}
function localServiceError(code, status) {
  const hints = { PYTHON_NOT_FOUND: '请设置 MEMOS_PYTHON 为本机 Python 的可执行文件。',
    DEPENDENCY_MISSING: '请在技能服务页安装文档解析依赖。', PDF_NO_TEXT_OCR: '扫描 PDF 需要先做 OCR。',
    PDF_ENCRYPTED: '请先解密 PDF。', UNSAFE_ARCHIVE: '文档归档无效或超过解析上限。',
    invalid_model_yaml: '技能模型 YAML 无效，需要完整的 llm 和 embedding 配置。',
    skill_config_missing: '请开启“跟随当前会话模型”，或保存手动 API 配置后再启动技能引擎。',
    manager_busy: '本机管理器正在处理其他操作。请查看「技能服务」的进度，完成后再试。',
    skill_dependency_missing: '请先安装技能依赖。',
    node_not_available: '技能引擎需要 PATH 中的 Node.js 22 或更高版本。',
    npm_not_available: '安装技能依赖需要带 npm 的 Node.js 22 或更高版本。',
    invalid_manager_token: '管理器的本地令牌无效，请检查插件数据目录。',
    unsafe_storage_path: '管理器数据目录包含链接或不受支持的文件。',
    rest_not_managed: '未找到本插件管理的 REST 项目。',
    rest_environment_missing: '请先配置插件数据目录中的 manager/rest.env。',
    rest_configuration_changed: 'REST 配置已变化，请重新检查并确认启动。',
    managed_compose_invalid: '本机 REST 编排文件已改变，请核对服务配置。',
  };
  if (Object.hasOwn(hints, code)) return new Error(hints[code]);
  const details = [Number.isInteger(status) ? 'HTTP ' + status : '', typeof code === 'string' && /^[a-z0-9_]{1,64}$/i.test(code) ? code : ''].filter(Boolean);
  return new Error('本机服务操作失败' + (details.length ? '（' + details.join(', ') + '）' : '') + '。');
}
function cleanSettings(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('设置格式无效。');
  const output = {};
  for (const key of ['skillPort', 'managerPort']) {
    const value = input[key] ?? (key === 'skillPort' ? 18806 : 18807);
    if (!Number.isInteger(value) || value < 1 || value > 65535) throw new Error('本机服务端口必须是 1 至 65535 的整数。');
    output[key] = value;
  }
  if (output.skillPort === output.managerPort) throw new Error('技能引擎和管理器端口不能相同。');
  if (typeof input.localMemoryPath !== 'string' || input.localMemoryPath.length > 1024) throw new Error('本地记忆目录无效。');
  output.localMemoryPath = require('./local-memory.cjs').normalizeDirectory(input.localMemoryPath);
  if (typeof input.userId !== 'string' || input.userId.length > 180 || /[\u0000-\u001f]/.test(input.userId)) throw new Error('本地用户 ID 无效。');
  if (typeof input.libraryNames !== 'string' || input.libraryNames.length > 500) throw new Error('命名库设置无效。');
  if (typeof input.projectIsolation !== 'boolean' || typeof input.skillLearning !== 'boolean') throw new Error('开关设置无效。');
  if (input.sessionIsolation !== undefined && typeof input.sessionIsolation !== 'boolean') throw new Error('按会话隔离开关无效。');
  if (input.skillFollowModel !== undefined && typeof input.skillFollowModel !== 'boolean') throw new Error('模型跟随开关无效。');
  if (input.skillLightweight !== undefined && typeof input.skillLightweight !== 'boolean') throw new Error('轻量学习开关无效。');
  if (input.skillScopeLibrary !== undefined && (typeof input.skillScopeLibrary !== 'string' || input.skillScopeLibrary.length > 40)) throw new Error('技能采集库设置无效。');
  if (input.ordinaryRecall !== undefined && typeof input.ordinaryRecall !== 'boolean') throw new Error('普通记忆自动召回开关无效。');
  const sharedProjectFolders = normalizeSharedProjectFolders(input.sharedProjectFolders ?? '');
  const projectIsolationFolders = normalizeSharedProjectFolders(input.projectIsolationFolders ?? '');
  const sessionIsolationFolders = normalizeSharedProjectFolders(input.sessionIsolationFolders ?? '');
  const projectKeys = new Set(projectIsolationFolders.split('\n').filter(Boolean).map(folder => process.platform === 'win32' ? folder.toLowerCase() : folder));
  if (sessionIsolationFolders.split('\n').filter(Boolean).some(folder => projectKeys.has(process.platform === 'win32' ? folder.toLowerCase() : folder))) throw new Error('同一项目不能同时选择按项目隔离和按会话隔离。');
  if (Object.keys(input).some(key => !['localMemoryPath', 'skillPort', 'managerPort', 'userId', 'libraryNames', 'projectIsolation', 'sessionIsolation', 'sharedProjectFolders', 'projectIsolationFolders', 'sessionIsolationFolders', 'ordinaryRecall', 'skillLearning', 'skillFollowModel', 'skillLightweight', 'skillScopeLibrary', 'expectedSessionId', 'expectedRevision', 'confirmed'].includes(key))) throw new Error('设置中包含本地版本不支持的选项。');
  return { ...output, userId: input.userId.trim(), libraryNames: input.libraryNames,
    projectIsolation: input.projectIsolation, sessionIsolation: input.sessionIsolation === true, sharedProjectFolders, projectIsolationFolders, sessionIsolationFolders,
    skillLearning: input.skillLearning, skillFollowModel: input.skillFollowModel === true, skillLightweight: input.skillLightweight === true,
    skillScopeLibrary: input.skillScopeLibrary?.trim() ?? '', ordinaryRecall: input.ordinaryRecall === true };
}
module.exports = { localCall, localServiceError, cleanSettings, normalizeSharedProjectFolders };
