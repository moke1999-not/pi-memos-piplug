const { readFile } = require('node:fs/promises');
const { createHash, createHmac, randomBytes } = require("node:crypto");
const { resolve, join } = require("node:path");
const { loadKnowledgeFile, sourcePrefix } = require("./knowledge.cjs");
const { localCall, localServiceError, cleanSettings, normalizeSharedProjectFolders } = require("./control.cjs");
const local = require("./local-memory.cjs");
const ordinaryRecall = require("./ordinary-recall.cjs");
const { createHostModelWorker } = require("./host-model.cjs");
const { librarySkillScope, recordSkillScope, selectedSkillLibrary, skillScopeRevision } = require('./skill-scope.cjs');
const assisted = require("./assisted-memory.cjs");
const { recognizeImage } = require("./image-ocr.cjs");
const { visionBinding, describeImage, describeWithModel } = require("./image-vision.cjs");
const { publicModelConnection, saveModelConnection, selectedModelConnection, listModelChoices } = require("./model-connections.cjs");
const { config: backupConfig, targetConfig, createBackupScheduler } = require("./scheduled-backup.cjs");
const { remoteConfig, saveRemoteConfig } = require("./remote.cjs");
const { executeRemote, executeHub } = require("./remote-features.cjs");
const { encodeBackup } = require("./backup.cjs");
const { upstreamOwners } = require("./upstream-import.cjs");
const { createPlatform } = require("./platform.cjs");
const hostRecovery = require('./host-recovery.cjs').createHostRecovery(pi);
const modelWorker = createHostModelWorker(pi, hostRecovery);
const { contributes } = require("./manifest.json");
const [tool, maintenance, platformTool] = contributes.agentTools;
const identifier = /^[A-Za-z0-9_-]{1,180}$/;
const libraryName = /^[A-Za-z0-9\u3400-\u9fff][A-Za-z0-9_\u3400-\u9fff-]{0,39}$/;
const sourceIdentifier = new RegExp("^" + sourcePrefix + "[a-f0-9]{64}$");
const defaultLibrary = "default";
const maxNamedLibraries = 10;
const defaultMemoryPath = "D:\\PI-Desktop\\memos-data";
const projectModeKeys = { project: "projectIsolationFolders", session: "sessionIsolationFolders" };
let pendingSettingsSave = Promise.resolve();
let modelContextDataDir;
let panelManager;
let panelManagerStart;
let serviceSwitchTask;
let serviceSwitchController;
let serviceTransition;
let serviceError;
const scheduler = createBackupScheduler(pi);
const modelActions = ["chat", "extract_experience"];
const categories = [...assisted.kinds, "knowledge"];
const modelJobs = new Map();
const recallDiagnostics = new Map();
const snapshotReviewKey = randomBytes(32);
const panelWrites = ["remember", "feedback", "import_file", "import_snapshot", "save_experience", ...modelActions];
const platform = createPlatform({
  pi,
  resolveScope: async (context, library) => { const base = await memoryScope(context); return { ...base, ...selectLibrary(base, library) }; },
  ordinarySearch: searchRecords,
  readSkills: async (context, action, args) => {
    const { scope } = await runSkillAction(await pi.plugin.getSettings(), context, 'scope', {});
    const { createSkillDiagnostics } = await import('./skill-diagnostics.mjs');
    return createSkillDiagnostics({ engineRoot: join(await pi.plugin.getDataPath(), 'skill-engine') })({ agentKind: 'pi-desktop', profileId: scope }, action, args);
  },
  settingsFingerprint: async () => { const settings = await pi.plugin.getSettings(); return createHash('sha256').update(JSON.stringify(panelSettings(settings))).digest('hex'); },
  trustedSkillSchema: async legacy => (await import('./skill-schema.mjs')).trustedSkillSchema({ pluginDir: require('node:path').dirname(require.resolve('./package.json')), dataDir: await pi.plugin.getDataPath(), legacy }),
  quiesce: async () => {
    scheduler.stop();
    for (const job of modelJobs.values()) job.controller.abort();
    await serviceSwitchTask;
    const signal = AbortSignal.timeout(20000);
    if (await skillHealthy(signal)) {
      await managerCall({ action: 'stop', args: { service: 'skill' } }, signal, 15000);
      if (await skillHealthy(signal)) throw new Error('技能引擎仍在线；请先从原启动入口停止，再执行完整备份或恢复。');
    }
  },
  onMaintenanceEnd: async () => scheduler.start(),
});

function assertPlatformAvailable() { if (platform.busy) throw new Error('完整备份／恢复正在进行或已恢复待重载，暂不接受操作。'); }
async function execute(args, context, panel) {
  if (platform.busy) throw new Error('完整备份／恢复正在进行或已恢复待重载，暂不接受普通记忆操作。');
  const { action, limit = 5, page = 1, kind = "text", memoryId, library, libraries, sourceId } = args ?? {};
  const listing = action === "list" || action === "list_trash";
  if (!listing && !["status", "remember", "search", "get", "feedback", "import_file", "list_libraries", "chat", "extract_experience", "save_experience", "export_snapshot", "preview_snapshot", "import_snapshot", "model_connection"].includes(action)) throw new Error("本地记忆操作无效。");
  if (action.endsWith("_snapshot") && !panel) throw new Error("请在管理面板导入或导出快照。");
  const text = typeof args?.text === "string" ? args.text : "";
  if (args.fromSession !== undefined && (action !== 'extract_experience' || panel || args.fromSession !== true || args.text !== undefined)) throw new Error('会话提取仅在当前会话的 Agent 工具中使用，请单独选择会话来源。');
  if (["remember", "search", "feedback"].includes(action) && (!text.trim() || text.length > 4000)) throw new Error("请输入 1 至 4000 字符的本地记忆文本。");
  if (!Number.isInteger(limit) || limit < 1 || limit > 10) throw new Error("结果数量必须是 1 至 10 的整数。");
  if (listing && (!Number.isSafeInteger(page) || page < 1 || !categories.includes(kind))) throw new Error("请输入有效的页码和记忆类型。");
  if (action === "search" && !["memory", ...categories].includes(kind)) throw new Error("请选择有效的检索分类。");
  if (args.searchMode !== undefined && (!['search','chat'].includes(action) || !['literal','fulltext','semantic','hybrid'].includes(args.searchMode))) throw new Error("请选择有效的检索方式。");
  if (args.includeSuperseded !== undefined && (!listing || action === 'list_trash' || typeof args.includeSuperseded !== 'boolean')) throw new Error("历史记录选项仅用于有效记忆列表。");
  if (args.feature !== undefined && action !== 'model_connection') throw new Error('模型连接类型仅用于只读连接查询。');
  if (args.connectionRevision !== undefined && !(
    (action === "import_file" && args.describeImage === true) || (action === "search" && ['semantic','hybrid'].includes(args.searchMode))
  )) throw new Error("模型连接仅用于明确选择的语义／混合检索或视觉图片导入。");
  if (args.confirmed !== undefined && (panel || args.confirmed !== true || args.connectionRevision === undefined)) throw new Error('确认参数仅用于 Agent 明确选择已保存的模型连接。');
  if (!panel && args.connectionRevision !== undefined && args.confirmed !== true) throw new Error('请先确认模型目的地和发送范围，或在管理面板操作。');
  if (action === 'model_connection') {
    context?.signal?.throwIfAborted();
    return { feature: args.feature, ...await publicModelConnection(pi, args.feature) };
  }
  if (sourceId !== undefined && (!listing || kind !== "knowledge" || typeof sourceId !== "string" || !sourceIdentifier.test(sourceId))) throw new Error("只有资料列表支持有效的来源 ID 筛选。");
  if (action === "get" || action === "feedback") requireIdentifier(memoryId);
  if (action === "get" && args.kind !== undefined && !categories.includes(args.kind)) throw new Error("记忆分类无效。");
  if (action === "remember" && args.memoryKind !== undefined && !assisted.kinds.includes(args.memoryKind)) throw new Error("记忆分类无效。");
  if (libraries !== undefined && (action !== "search" || library !== undefined || !Array.isArray(libraries) || !libraries.length || libraries.length > maxNamedLibraries + 1 || new Set(libraries).size !== libraries.length)) throw new Error("联合检索只接受 1 至 11 个不同库名。");
  if (action === "list_libraries" && library !== undefined) throw new Error("列出库时请省略库名。");
  if (action === "status") return diagnoseMemory(context, panel?.settings);

  const base = await memoryScope(context, action === "import_file", panel?.settings);
  if (panel) await panel.check(base);
  assertPlatformAvailable();
  if (action === "list_libraries") return { libraries: availableLibraries(base) };
  const target = library === undefined ? { cubeId: base.cubeId, library: defaultLibrary } : selectLibrary(base, library);
  const scope = { ...base, ...target };
  if (action === "export_snapshot") {
    return { content: local.withLocalStore(base.localMemoryPath, {}, db => local.exportSnapshot(db, scope)) };
  }
  if (action === "preview_snapshot" || action === "import_snapshot") {
    const preview = action === "preview_snapshot";
    if (preview && args.upstreamOwner === undefined) {
      const owners = upstreamOwners(args.content);
      if (owners) return { owners };
    }
    let review;
    if (args.upstreamOwner !== undefined) {
      if (!preview && (typeof args.importRevision !== 'string' || !/^[a-f0-9]{64}$/.test(args.importRevision))) throw new Error('请先预览选定来源和目标库，再确认迁移。');
      review = (result, pending) => {
        const revision = createHmac('sha256', snapshotReviewKey).update(JSON.stringify([
          panel.revision, context.sessionId, scope.localMemoryPath, scope.scope, scope.cubeId, scope.library,
          args.upstreamOwner, createHash('sha256').update(args.content).digest('hex'), result.conflicts, pending,
        ])).digest('hex');
        if (preview) return { ...result, importRevision: revision };
        if (revision !== args.importRevision) throw new Error('来源文件、目标范围或导入预览已改变，请重新预览。');
        return result;
      };
    }
    return local.withLocalStore(base.localMemoryPath, { write: !preview }, db => local.importSnapshot(db, scope, args.content, { preview, upstreamOwner: args.upstreamOwner, review }));
  }
  if (action === "save_experience") {
    const items = assisted.extractionItems(args.items);
    return local.withLocalStore(base.localMemoryPath, { write: true }, db => local.addBatch(db, scope, items));
  }
  const checkScope = async () => {
    context?.signal?.throwIfAborted();
    assertPlatformAvailable();
    if (panel) return panel.check(base);
    const current = await memoryScope(context, action === "import_file");
    if (current.scope !== base.scope || current.localMemoryPath !== base.localMemoryPath || current.projectPath !== base.projectPath ||
        (libraries ?? [target.library]).some(name => selectLibrary(current, name).cubeId !== selectLibrary(base, name).cubeId)) throw new Error("当前记忆范围已改变，请重试。");
  };
  if (action === "extract_experience") {
    let material = text;
    if (args.fromSession) {
      const current = await pi.session.getLlmContext();
      if (current?.sessionId !== context?.sessionId || !Array.isArray(current.messages)) throw new Error('返回的会话与发起会话不一致。');
      material = JSON.stringify(current.messages.filter(item => ['user', 'assistant', 'tool'].includes(item.role) && typeof item.content === 'string')
        .slice(-20).map(({ role, content }) => ({ role, content: content.slice(0, 1000).toWellFormed() }))).slice(0, 47000).toWellFormed();
    }
    return { items: await assisted.extractExperience(pi, { text: material, modelKey: args.modelKey, signal: context?.signal, check: checkScope }) };
  }
  if (action === "chat") {
    const query = assisted.textValue(args.query, 4000, "检索词");
    const records = [];
    for (const kind of ["memory", "knowledge"]) {
      const result = await searchRecords(scope, query, { kind, limit: 4, searchMode: args.searchMode }, context?.signal);
      records.push(...result.memories);
    }
    return assisted.askMemory(pi, { text, modelKey: args.modelKey, records, signal: context?.signal, check: checkScope });
  }
  if (action === "import_file") {
    if (args.describeImage !== undefined && (args.describeImage !== true || args.ocrLanguage)) throw new Error('请选择 OCR 或视觉描述。');
    const vision = args.connectionRevision === undefined ? null : await selectedModelConnection(pi, 'vision', args.connectionRevision);
    const visionSettings = args.describeImage && !vision ? panel?.settings ?? await pi.plugin.getSettings() : null;
    const { content, sourceId, ...file } = await loadKnowledgeFile(args.path, scope.projectPath, context?.signal, {
      getWorkspace: () => pi.workspace.get(),
      readFileRange: (filename, length, offset) => pi.fs.readRange(filename, offset, length),
      extractDocument: (filename, bytes) => managerCall({ action: "extract", args: { filename, base64: Buffer.from(bytes).toString("base64") } }, context?.signal),
      statFile: filename => pi.fs.stat(filename),
    });
    let importedText = content;
    if (file.kind === "image") {
      if (vision) importedText = await describeWithModel(pi, content, vision, context?.signal, checkScope);
      else if (visionSettings) importedText = await describeImage(pi, content, visionSettings, context?.signal, checkScope);
      else {
        if (!args.ocrLanguage) throw new Error("导入图片需选择 OCR 或视觉模型。");
        const bytes = Buffer.from(content[0].image_url.url.split(",")[1], "base64");
        importedText = await recognizeImage(bytes, args.ocrLanguage, context?.signal);
      }
    } else if (vision) throw new Error("视觉模型仅用于导入图片。");
    await checkScope();
    const stored = local.withLocalStore(base.localMemoryPath, { write: true }, db => local.addSource(db, scope, importedText, sourceId));
    return { ...target, ...file, sourceId, stored };
  }
  if (action === "remember") {
    const memoryId = local.withLocalStore(base.localMemoryPath, { write: true }, db => local.add(db, scope, text, args.memoryKind ?? "text"));
    return { ...target, stored: 1, memoryId };
  }
  if (action === "search") {
    const targets = libraries === undefined ? undefined : libraries.map(name => selectLibrary(base, name));
    const connection = args.connectionRevision === undefined ? null : await selectedModelConnection(pi, 'embedding', args.connectionRevision);
    const result = await searchRecords(scope, text, { kind: args.kind === undefined || args.kind === "text" ? "memory" : kind,
      limit, libraries: targets, searchMode: args.searchMode, connection, checkScope }, context?.signal);
    if (['semantic','hybrid'].includes(args.searchMode)) {
      await checkScope();
    }
    return libraries === undefined ? { ...target, ...result } : { libraries: targets, ...result };
  }
  if (listing) return { ...target, ...local.withLocalStore(base.localMemoryPath, {}, db => local.list(db, scope, { kind, page, limit, sourceId, trash: action === "list_trash", includeSuperseded: args.includeSuperseded === true })) };
  if (action === "get") return { ...target, memory: local.withLocalStore(base.localMemoryPath, {}, db => local.get(db, scope, memoryId, args.kind)) };
  if (action === "feedback") return { ...target, ...local.withLocalStore(base.localMemoryPath, { write: true }, db => local.feedback(db, scope, memoryId, text)) };
}

async function searchRecords(scope, query, { searchMode, connection, checkScope, ...options }, signal) {
  assertPlatformAvailable();
  if (searchMode === "semantic" || searchMode === "hybrid") {
    const { semanticSearch, embedLocally, embedWithModel, localEmbeddingIdentity } = require("./semantic-search.cjs");
    const embeddingKey = connection ? createHash('sha256').update(JSON.stringify([connection.endpoint, connection.model, connection.revision])).digest('hex')
      : await localEmbeddingIdentity(pi);
    return semanticSearch({ directory: scope.localMemoryPath, scope, query, ...options, signal, embeddingKey, mode: searchMode, checkScope, debug: true,
      embed: connection ? (texts, signal) => embedWithModel(pi, texts, signal, connection, checkScope)
        : (texts, signal) => embedLocally(pi, texts, signal, embeddingKey) });
  }
  if (searchMode === 'fulltext') {
    signal?.throwIfAborted();
    await checkScope?.();
    local.withLocalStore(scope.localMemoryPath, { write: true }, db => local.prepareSearchIndex(db));
    return local.withLocalStore(scope.localMemoryPath, {}, db => local.fullTextSearch(db, scope, query, { ...options, debug: true }));
  }
  return local.withLocalStore(scope.localMemoryPath, {}, db => local.search(db, scope, query, options));
}

async function executeMaintenance(args, context, panel) {
  if (platform.busy) throw new Error('完整备份／恢复期间暂不接受维护操作。');
  const { action, memoryId, library, sourceId, kind } = args ?? {};
  if (!["delete", "delete_source", "trash", "trash_source", "restore", "restore_source", "purge", "purge_source"].includes(action)) throw new Error("本地维护操作无效。");
  const isSource = action.endsWith("_source");
  if (isSource) requireSourceIdentifier(sourceId);
  else requireIdentifier(memoryId);
  if (kind !== undefined && !categories.includes(kind)) throw new Error("记忆分类无效。");
  const base = await memoryScope(context, false, panel?.settings);
  if (panel) await panel.check(base);
  assertPlatformAvailable();
  const target = library === undefined ? { cubeId: base.cubeId, library: defaultLibrary } : selectLibrary(base, library);
  const scope = { ...base, ...target };
  return local.withLocalStore(base.localMemoryPath, { write: true }, db => {
    if (action === "delete_source") return { ...target, ...local.deleteSource(db, scope, sourceId) };
    if (action === "delete") return { ...target, ...local.deleteMemory(db, scope, memoryId, kind) };
    if ((isSource && memoryId !== undefined) || (!isSource && sourceId !== undefined)) throw new Error("请选择单条记录或整个导入来源。");
    return { ...target, ...local.changeTrash(db, scope, action.replace(/_source$/, ""), { memoryId, sourceId, kind }) };
  });
}

async function diagnoseMemory(context, settings) {
  settings ??= await pi.plugin.getSettings();
  const sessionIsolation = settings.sessionIsolation === true;
  let projectAvailable = false;
  if (sessionIsolation || settings.projectIsolation !== false) {
    try {
      const info = await sessionInfo(context?.sessionId, context?.signal);
      projectAvailable = Number.isSafeInteger(info.projectId) && Boolean(info.projectPath);
    } catch { /* Storage diagnostics remain independent of session binding. */ }
  }
  const userConfigured = typeof settings.userId === "string" && Boolean(settings.userId.trim());
  return {
    storage: local.storageStatus(settings.localMemoryPath ?? defaultMemoryPath),
    scope: { userConfigured, projectIsolation: settings.projectIsolation !== false, sessionIsolation, projectAvailable,
      projectIsolationFolders: (settings.projectIsolationFolders ?? "").split(/\r?\n/).filter(Boolean).length,
      sessionIsolationFolders: (settings.sessionIsolationFolders ?? "").split(/\r?\n/).filter(Boolean).length },
    nextSteps: userConfigured ? [] : ["在插件设置中填写用于划分本地用户记忆的 ID。"],
  };
}
function panelRevision(settings, session) {
  return createHash("sha256").update(JSON.stringify([
    settings.localMemoryPath ?? defaultMemoryPath, settings.userId, settings.projectIsolation !== false,
    settings.libraryNames, settings.sessionIsolation === true, settings.sharedProjectFolders ?? "",
    settings.scheduledBackup ?? "",
    settings.remoteFeaturesEnabled === true,
    settings.semanticEmbeddingPort ?? 0, settings.semanticEmbeddingModel ?? "",
    settings.visionPort ?? 0, settings.visionModel ?? "",
    settings.projectIsolationFolders ?? "", settings.sessionIsolationFolders ?? "",
    settings.skillLearning === true, settings.skillFollowModel === true, settings.skillLightweight === true,
    settings.skillPort ?? 18806, settings.managerPort ?? 18807,
    selectedSkillLibrary(settings),
    settings.ordinaryRecall === true,
    session?.projectId ?? null, session?.projectPath ?? null,
  ])).digest("hex");
}
async function memoryScope(context, needsProject = false, settings) {
  const { signal, sessionId } = context ?? {};
  signal?.throwIfAborted();
  settings ??= await pi.plugin.getSettings();
  const userId = typeof settings.userId === "string" ? settings.userId.trim() : "";
  if (!userId) throw new Error("请先在 MemOS 设置中填写 MemOS 用户 ID。");
  const sharedFolders = parseSharedProjectFolders(settings.sharedProjectFolders ?? "");
  const projectFolders = parseSharedProjectFolders(settings.projectIsolationFolders ?? "");
  const sessionFolders = parseSharedProjectFolders(settings.sessionIsolationFolders ?? "");
  const projectKeys = new Set(projectFolders);
  if (sessionFolders.some(folder => projectKeys.has(folder))) throw new Error("同一项目不能同时选择按项目隔离和按会话隔离。");
  const sessionIsolation = settings.sessionIsolation === true;
  const needsSession = needsProject || sessionIsolation || settings.projectIsolation !== false || sharedFolders.length > 0 || projectFolders.length > 0 || sessionFolders.length > 0;
  const session = needsSession ? await sessionInfo(sessionId, signal) : null;
  if (needsProject && !session?.projectPath) throw new Error("请先打开绑定项目的会话，再导入项目资料。");
  const pathKey = session?.projectPath ? normalizeProjectPath(session.projectPath) : null;
  const forceProject = Boolean(pathKey && projectKeys.has(pathKey));
  const forceSession = Boolean(pathKey && sessionFolders.includes(pathKey));
  const legacyShared = Boolean(pathKey && sessionIsolation && sharedFolders.includes(pathKey));
  let cubeId;
  if (forceSession || (sessionIsolation && !forceProject && !legacyShared)) {
    cubeId = memoryCubeId("session", JSON.stringify([userId, session.sessionId]));
  } else if (forceProject || legacyShared || settings.projectIsolation !== false) {
    if (!forceProject && !legacyShared && (!Number.isSafeInteger(session?.projectId) || !session.projectPath)) throw new Error("此会话未绑定项目，无法使用项目记忆。");
    cubeId = memoryCubeId("project", JSON.stringify(forceProject || legacyShared ? [userId, pathKey] : [userId, session.projectId, session.projectPath]));
  } else {
    cubeId = memoryCubeId("shared", userId);
  }
  const scope = createHash("sha256").update(JSON.stringify([userId, cubeId])).digest("hex");
  return { scope, localMemoryPath: settings.localMemoryPath ?? defaultMemoryPath, userId, sessionId, cubeId,
    signal, projectId: session?.projectId, projectPath: session?.projectPath, libraryNames: settings.libraryNames ?? "" };
}
function normalizeProjectPath(value) {
  let result = resolve(value);
  if (process.platform === "win32") result = result.toLowerCase();
  return result;
}
function parseSharedProjectFolders(value) {
  const normalized = normalizeSharedProjectFolders(value);
  return normalized ? normalized.split("\n").map(normalizeProjectPath) : [];
}
function isolationMode(settings, projectPath) {
  const pathKey = projectPath ? normalizeProjectPath(projectPath) : null;
  const projects = parseSharedProjectFolders(settings.projectIsolationFolders ?? "");
  const sessions = parseSharedProjectFolders(settings.sessionIsolationFolders ?? "");
  const legacyShared = parseSharedProjectFolders(settings.sharedProjectFolders ?? "");
  if (pathKey && sessions.includes(pathKey)) return "session";
  if (pathKey && projects.includes(pathKey)) return "project";
  if (pathKey && settings.sessionIsolation === true && legacyShared.includes(pathKey)) return "project";
  return settings.sessionIsolation === true ? "session" : settings.projectIsolation !== false ? "project" : "user";
}
async function sessionInfo(sessionId, signal) {
  if (!sessionId) throw new Error("此操作需要有效的 PI-Desktop 会话。");
  signal?.throwIfAborted();
  let session;
  try { session = await pi.session.get({ sessionId }); }
  catch (error) {
    if (error?.code === "PERMISSION_DENIED") throw new Error("请授予 session.read.all 权限以读取会话所属项目。");
    throw error;
  }
  if (session?.sessionId !== sessionId) throw new Error("PI-Desktop 返回的会话 ID 不匹配。");
  return session;
}
async function projectSession(sessionId, signal) {
  const session = await sessionInfo(sessionId, signal);
  if (!Number.isSafeInteger(session.projectId) || !session.projectPath) throw new Error("此会话未绑定项目，无法访问项目记忆。");
  return session;
}
function availableLibraries({ cubeId, libraryNames }) {
  if (typeof libraryNames !== "string") throw new Error("请在插件设置中填写命名库。");
  const names = [...new Set(libraryNames.split(/[,，\r\n]/).map(name => name.trim()).filter(Boolean))];
  if (names.length > maxNamedLibraries || names.some(name => name === defaultLibrary || !libraryName.test(name))) throw new Error("最多配置 10 个有效命名库，且不能使用保留名 default。");
  return [{ library: defaultLibrary, cubeId }, ...names.map(library => ({ library, cubeId: memoryCubeId("named", JSON.stringify([cubeId, library])) }))];
}
function selectLibrary(scope, name) {
  const target = availableLibraries(scope).find(item => item.library === name);
  if (!target) throw new Error("请选择插件设置中已配置的记忆库。");
  return target;
}
function requireIdentifier(value) {
  if (typeof value !== "string" || !identifier.test(value)) throw new Error("请输入有效的本地记忆 ID。");
}
function requireSourceIdentifier(value) {
  if (typeof value !== "string" || !sourceIdentifier.test(value)) throw new Error("请输入有效的本地资料来源 ID。");
}
function memoryCubeId(scope, identity) { return `pi-${scope}-${createHash("sha256").update(identity).digest("hex")}`; }

async function onLoad() {
  modelContextDataDir = await pi.plugin.getDataPath();
  await pi.agent.registerTool({ ...tool, execute });
  await pi.agent.registerTool({ ...maintenance, execute: executeMaintenance });
  await pi.agent.registerTool({ ...platformTool, planSafeActions: ['status','skill_get','graph_query','image_list','image_get','jobs','job_get','model_get'], execute: (args, context) => platform.handle(args, context) });
  if (pi.services) await pi.services.register({ id: "host-model", start: modelWorker.start, stop: modelWorker.stop });
  if (pi.commands) await pi.commands.register({ id: "memos.open", title: "MemOS 管理", run: () => pi.ui.openPanel({ title: "MemOS 管理" }) });
  scheduler.start();
}
async function onUnload() {
  modelContextDataDir = undefined;
  serviceSwitchController?.abort();
  scheduler.stop();
  await platform.close();
  for (const job of modelJobs.values()) job.controller.abort();
  modelJobs.clear();
  recallDiagnostics.clear();
  modelWorker.stop();
  hostRecovery.clear();
  if (pi.services) await pi.services.unregister("host-model");
  await pi.agent.unregisterTool(tool.name);
  await pi.agent.unregisterTool(maintenance.name);
  await pi.agent.unregisterTool(platformTool.name);
  if (pi.commands) await pi.commands.unregister("memos.open");
  await serviceSwitchTask;
  await panelManagerStart?.catch(() => {});
  await panelManager?.close();
  panelManager = undefined;
}
async function skillHealthy(signal) {
  try { return await localCall(pi, "skillHealth", undefined, signal, 1000); }
  catch { signal.throwIfAborted(); return false; }
}

async function stopManagedServices(manager) {
  try { await manager.closeWhenIdle(); }
  catch (error) { throw localServiceError(error?.code, error?.status); }
  if (panelManager === manager) panelManager = undefined;
}

async function setManagedServices(enabled, signal) {
  await panelManagerStart;
  signal.throwIfAborted();
  const previous = panelManager;
  if (!enabled) {
    if (previous) await stopManagedServices(previous);
    return;
  }
  if (await skillHealthy(signal)) {
    if (panelManager?.hasSkillProcess()) return;
    throw new Error("技能引擎由独立进程运行。请先通过原启动方式停止它。");
  }
  await startPanelManager(signal);
  const manager = panelManager;
  if (!manager) throw new Error("本机管理器由独立进程运行。请先通过原启动方式关闭它。");
  let launched = false;
  try {
    const result = await managerCall({ action: "start", args: { service: "skill" } }, signal);
    launched = !result.alreadyRunning;
    for (let attempt = 0; attempt < 6 && manager.hasSkillProcess(); attempt++) {
      if (await skillHealthy(signal) && manager.hasSkillProcess()) return;
      await require("node:timers/promises").setTimeout(400, undefined, { signal });
    }
    throw new Error("技能引擎未通过健康检查。请检查技能配置和端口后重试。");
  } catch (error) {
    if (manager !== previous) await stopManagedServices(manager).catch(() => {});
    else if (launched) await managerCall({ action: "stop", args: { service: "skill" } }).catch(() => {});
    throw error;
  }
}

async function onRendererCall(method, args = {}) {
  if (platform.busy) throw new Error('完整备份／恢复期间不能切换服务。');
  if (method !== "serviceSwitch" || !args || typeof args !== "object" || Array.isArray(args) ||
      Object.keys(args).some(key => key !== "enabled") || (Object.hasOwn(args, "enabled") && typeof args.enabled !== "boolean")) {
    throw new Error("无效的 MemOS 服务开关操作。");
  }
  if (args.enabled === undefined) {
    const running = !serviceTransition && await skillHealthy(new AbortController().signal);
    const enabled = Boolean(panelManager?.hasSkillProcess());
    return { enabled, ready: running && enabled, external: running && !enabled,
      transition: serviceTransition ?? null, error: serviceError ?? null };
  }
  if (!serviceSwitchTask) {
    serviceTransition = args.enabled ? "starting" : "stopping";
    serviceError = undefined;
    serviceSwitchController = new AbortController();
    const signal = AbortSignal.any([serviceSwitchController.signal, AbortSignal.timeout(20000)]);
    serviceSwitchTask = setManagedServices(args.enabled, signal).catch(error => {
      serviceError = signal.aborted ? "技能服务操作超时，请重试。" : (error?.message || "技能服务操作失败。");
      if (!serviceSwitchController.signal.aborted) void pi.ui.showToast?.(serviceError, "warn")?.catch(() => {});
    }).finally(() => { serviceSwitchController = serviceSwitchTask = serviceTransition = undefined; });
  }
  return { accepted: true };
}

async function selectedSkillScope(context, settings) {
  const base = await memoryScope(context, false, settings);
  const library = selectLibrary(base, selectedSkillLibrary(settings));
  return { scope: librarySkillScope(base.userId, library.cubeId), projectPath: base.projectPath };
}

async function onModelContext(input, context) {
  const signal = context?.signal;
  if (signal?.aborted) return { text: "" };
  let settings, dataDir;
  try {
    // The directory is stable; settings must be fresh on every callback.
    if (modelContextDataDir) {
      dataDir = modelContextDataDir;
      const stored = JSON.parse(await readFile(join(dataDir, 'settings.json'), 'utf8').catch(error => {
        if (error.code === 'ENOENT') return '{}';
        throw error;
      }));
      if (!stored || typeof stored !== 'object' || Array.isArray(stored)) return { text: "" };
      settings = { ...Object.fromEntries(contributes.settings.map(item => [item.key, item.default])), ...stored };
    } else {
      [settings, dataDir] = await Promise.all([pi.plugin.getSettings(), pi.plugin.getDataPath()]);
    }
    signal?.throwIfAborted();
  } catch { return { text: "" }; }
  try { await modelWorker.record(input, context, { settings, dir: dataDir }); } catch { /* Model routing must not block the user turn. */ }
  try {
    if (settings.skillLearning === true && selectedSkillLibrary(settings)) {
      const revision = skillScopeRevision(settings);
      const scoped = await selectedSkillScope({ sessionId: input.sessionId, signal }, settings);
      if (revision === skillScopeRevision(await pi.plugin.getSettings())) {
        await recordSkillScope(dataDir, { ...scoped, sessionId: input.sessionId, turnId: input.turnId, revision }, signal);
      }
    }
  } catch { /* Unavailable session metadata must not block the active model. */ }
  try {
    context?.signal?.throwIfAborted();
    if (settings.ordinaryRecall !== true) return { text: "" };
    const query = ordinaryRecall.consumeQuery(dataDir, input.sessionId, signal);
    if (!query) return { text: "" };
    const scope = await memoryScope({ sessionId: input.sessionId, signal: context?.signal }, false, settings);
    if (scope.projectPath && normalizeProjectPath(scope.projectPath) !== normalizeProjectPath(query.cwd)) return { text: "" };
    const latest = await pi.plugin.getSettings();
    const current = await memoryScope({ sessionId: input.sessionId, signal: context?.signal }, false, latest);
    if (current.scope !== scope.scope || current.localMemoryPath !== scope.localMemoryPath || current.projectPath !== scope.projectPath ||
        panelRevision(settings, { projectId: scope.projectId, projectPath: scope.projectPath }) !== panelRevision(latest, { projectId: current.projectId, projectPath: current.projectPath })) return { text: "" };
    context?.signal?.throwIfAborted();
    const records = ordinaryRecall.recallRecords(scope.localMemoryPath, { ...scope, library: defaultLibrary }, availableLibraries(scope), query.query);
    recallDiagnostics.set(input.sessionId, { scope: scope.scope, directory: scope.localMemoryPath, turnId: input.turnId, at: Date.now(), records });
    if (recallDiagnostics.size > 128) recallDiagnostics.delete(recallDiagnostics.keys().next().value);
    return { text: ordinaryRecall.contextText(records) };
  } catch { return { text: "" }; }
}

async function managerCall(input, signal, timeoutMs) {
  if (!panelManager) return localCall(pi, "manager", input, signal, timeoutMs);
  signal?.throwIfAborted();
  try {
    const result = await panelManager.dispatch(input.action, input.args);
    signal?.throwIfAborted();
    return result;
  } catch (error) {
    signal?.throwIfAborted();
    throw localServiceError(error?.code, error?.status);
  }
}
async function managerStatus(signal) {
  try { return await managerCall({ action: "status", args: {} }, signal, 5000); }
  catch {
    signal?.throwIfAborted();
    return { status: "unreachable" };
  }
}
async function startPanelManager(signal) {
  if (panelManagerStart) return panelManagerStart;
  panelManagerStart = (async () => {
    if (panelManager) return managerCall({ action: "status", args: {} }, signal);
    const existing = await managerStatus(signal);
    if (existing.status !== "unreachable") return existing;
    let manager;
    try {
      const { createManager } = await import("./memos-manager.mjs");
      manager = await createManager({ dataDir: await pi.plugin.getDataPath() });
      const status = await manager.dispatch("status");
      signal?.throwIfAborted();
      panelManager = manager;
      return status;
    } catch (error) {
      await manager?.close();
      signal?.throwIfAborted();
      throw localServiceError(error?.code, error?.status);
    }
  })();
  try { return await panelManagerStart; }
  finally { panelManagerStart = undefined; }
}

function projectFolderLists(settings) {
  return Object.entries(projectModeKeys).map(([mode, key]) => [mode, key,
    normalizeSharedProjectFolders(settings[key] ?? "").split("\n").filter(Boolean)]);
}
function projectFolderPath(value) {
  const path = local.normalizeDirectory(value);
  if (path !== path.trim()) throw new Error("请选择路径末尾没有空格的项目文件夹。");
  return path;
}
async function panelProjectFolders(settings, currentPath) {
  const configured = projectFolderLists(settings).flatMap(([mode, , paths]) => paths.map(path => ({ path, mode })));
  const modes = new Map(configured.map(({ path, mode }) => [normalizeProjectPath(path), mode]));
  const folders = new Map();
  function add(value, name) {
    let path;
    try { path = projectFolderPath(value); } catch { return null; }
    const key = normalizeProjectPath(path);
    if (!folders.has(key)) folders.set(key, { path, name: name || path, mode: modes.get(key) ?? "default" });
    return folders.get(key);
  }
  let projects;
  try { projects = await pi.projects?.list(); } catch { /* Older hosts can still supply the active project. */ }
  for (const { primaryPath, name } of projects ?? []) add(primaryPath, name);
  for (const { path } of configured) add(path);
  const currentProject = currentPath ? add(currentPath) : null;
  return { currentProject, projectFolders: [...folders.values()] };
}

async function panelSession(expectedSessionId) {
  const active = await pi.session.getActive();
  const sessionId = active?.sessionId ?? null;
  if (expectedSessionId !== undefined && sessionId !== expectedSessionId) throw new Error("当前会话已改变，请刷新 MemOS 管理页。");
  if (!active?.projectPath) return active;
  const { projectId } = await sessionInfo(sessionId);
  const current = await pi.session.getActive();
  if (current?.sessionId !== sessionId || current.projectPath !== active.projectPath) throw new Error("当前会话已改变，请刷新 MemOS 管理页。");
  return { ...current, projectId };
}

async function onPanelInvoke(channel, payload = {}) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) throw new Error("面板参数无效。");
  if (channel === "memos.bootstrap") {
    const settings = await pi.plugin.getSettings();
    const session = await panelSession();
    const storage = local.storageStatus(settings.localMemoryPath ?? defaultMemoryPath);
    const [manager, projectContext] = await Promise.all([
      managerStatus(),
      panelProjectFolders(settings, session?.projectPath),
    ]);
    return { settings: panelSettings(settings), revision: panelRevision(settings, session), storage, manager, ...projectContext,
      session: session ? { sessionId: session.sessionId, projectPath: session.projectPath ?? null, memoryMode: isolationMode(settings, session.projectPath) } : null,
      version: require("./manifest.json").version };
  }
  const settings = await pi.plugin.getSettings();
  const active = await panelSession(payload.expectedSessionId);
  assertPanelState(payload, active, settings);
  const { confirmed, expectedRevision, expectedSessionId, ...args } = payload;
  const context = { sessionId: active?.sessionId, signal: AbortSignal.timeout(24000) };
  if (channel === 'memos.platform') {
    if (['clients_create', 'clients_revoke', 'sharing_start', 'sharing_stop', 'backup_skill_preview', 'backup_skill_migrate'].includes(args.action)) {
      context.panelRevision = expectedRevision;
      context.checkPanel = async () => assertPanelState(payload, await panelSession(expectedSessionId), await pi.plugin.getSettings());
    }
    return platform.handle({ ...args, confirmed }, context, true);
  }
  if (platform.busy) throw new Error('完整备份／恢复正在进行或已恢复待重载。请完成后重载插件。');
  if (channel === "memos.modelConnection") {
    const { action, feature, connectionRevision, ...draft } = args;
    const input = { ...draft, expectedRevision: connectionRevision };
    if (action === 'get') return publicModelConnection(pi, feature);
    panelConfirmed(payload);
    if (action === 'save') return savePanelSettings(() => saveModelConnection(pi, feature, input), payload);
    if (action === 'list') {
      const check = async () => assertPanelState(payload, await panelSession(expectedSessionId), await pi.plugin.getSettings());
      return listModelChoices(pi, feature, input, { signal: context.signal, check });
    }
    throw new Error('无效的模型服务操作。');
  }
  if (channel === "memos.embedding") {
    if (args.action === "get") return { port: settings.semanticEmbeddingPort ?? 0, model: settings.semanticEmbeddingModel ?? "" };
    if (args.action !== "save" || !Number.isInteger(args.port) || args.port < 1 || args.port > 65535 ||
        typeof args.model !== "string" || !args.model.trim() || args.model.trim() !== args.model || args.model.length > 240 ||
        /[\u0000-\u001f\u007f]/.test(args.model) || !args.model.isWellFormed()) throw new Error("请填写有效的本机端口和模型名称。");
    panelConfirmed(payload);
    await savePanelSettings({ semanticEmbeddingPort: args.port, semanticEmbeddingModel: args.model }, payload);
    return { saved: true };
  }
  if (channel === "memos.vision") {
    if (args.action === 'get') return { port: settings.visionPort ?? 0, model: settings.visionModel ?? '' };
    if (args.action !== 'save') throw new Error('无效的视觉设置操作。');
    const { port, model } = visionBinding(args.port, args.model);
    panelConfirmed(payload);
    await savePanelSettings({ visionPort: port, visionModel: model }, payload);
    return { saved: true };
  }
  if (channel === "memos.models") {
    return (await pi.models.list()).map(({ key, label, alias }) => ({ key, label: alias || label || key }));
  }
  if (channel === "memos.modelResult") {
    const job = modelJobs.get(args.id);
    if (!job || job.sessionId !== expectedSessionId || job.revision !== expectedRevision || job.expiresAt <= Date.now()) throw new Error("模型作业已失效，请重新提交。");
    if (args.cancel === true) { job.controller.abort(); modelJobs.delete(args.id); return { state: "cancelled" }; }
    if (job.state !== "pending") modelJobs.delete(args.id);
    return { state: job.state, result: job.result, message: job.message };
  }
  if (channel === "memos.remoteSettings") {
    if (args.action === "get") return { ...await remoteConfig(pi), enabled: settings.remoteFeaturesEnabled === true };
    if (args.action !== "save" || typeof args.enabled !== "boolean" || typeof args.remoteRevision !== "string") throw new Error("远程设置格式无效。");
    panelConfirmed(payload);
    const { action, enabled, remoteRevision, ...values } = args;
    return savePanelSettings(async () => {
      const result = await saveRemoteConfig(pi, { ...values, expectedRevision: remoteRevision });
      await pi.plugin.setSettings({ remoteFeaturesEnabled: enabled });
      return { ...result, enabled };
    }, payload);
  }
  if (channel === "memos.remote" || channel === "memos.hub") {
    panelConfirmed(payload);
    const { remoteRevision, userId, cubeId, library, ...remoteArgs } = args;
    if (channel === 'memos.hub' && userId !== undefined) remoteArgs.userId = userId;
    if (channel === 'memos.hub' && ['admin_approve', 'admin_reject', 'admin_remove', 'memory_publish', 'memory_unpublish'].includes(remoteArgs.action)) remoteArgs.confirmed = true;
    if (typeof remoteRevision !== "string") throw new Error("请先读取并确认远程连接设置。");
    const check = async () => {
      context.signal.throwIfAborted();
      const current = await panelSession(expectedSessionId);
      assertPanelState(payload, current, await pi.plugin.getSettings());
    };
    const options = { signal: context.signal, expectedRemoteRevision: remoteRevision };
    if (channel === "memos.hub") {
      const result = await executeHub(pi, remoteArgs, { ...options, adminContext: async () => {
        await check();
        return JSON.stringify([expectedSessionId, expectedRevision]);
      }, local: async (action, input) => {
        await check();
        if (settings.skillLearning !== true) throw new Error('请先明确开启技能学习再使用 Hub 技能操作。');
        return runSkillAction(settings, context, action, input);
      } });
      await check();
      return result;
    }
    const target = ['pull', 'push'].includes(remoteArgs.action) ? await memoryScope(context, false, settings) : null;
    const destination = target ? selectLibrary(target, library ?? defaultLibrary) : null;
    await check();
    if (remoteArgs.action === 'push') {
      requireIdentifier(remoteArgs.memoryId);
      const entry = local.withLocalStore(target.localMemoryPath, {}, db => local.get(db, { ...target, ...destination }, remoteArgs.memoryId));
      if (entry.text !== remoteArgs.text || !['text', 'preference'].includes(entry.kind)) throw new Error('请重新核对要推送的普通记忆。');
      return executeRemote(pi, { action: 'remember', text: entry.text }, { ...options, userId, cubeId });
    }
    const result = await executeRemote(pi, remoteArgs, { ...options, userId, cubeId, beforeSupplement: check });
    await check();
    if (!destination) return result;
    const records = result.memories.map(item => ({ kind: item.kind, text: item.text,
      memoryId: 'rest-' + createHash('sha256').update(JSON.stringify([result.endpoint, userId, cubeId, item.kind, item.memoryId, destination.cubeId])).digest('hex') }));
    return { ...result, content: encodeBackup(records, 'remote-content') };
  }
  if (channel === "memos.settings") {
    const allowedKeys = ['localMemoryPath', 'userId', 'libraryNames', 'skillPort', 'managerPort', 'projectIsolation', 'sessionIsolation', 'sharedProjectFolders', 'projectIsolationFolders', 'sessionIsolationFolders', 'ordinaryRecall', 'skillLearning', 'skillFollowModel', 'skillLightweight', 'skillScopeLibrary', 'expectedSessionId', 'expectedRevision', 'confirmed'];
    if (Object.keys(payload).some(key => !allowedKeys.includes(key))) throw new Error('设置包含本地版本不支持的字段。');
    const { expectedSessionId: _session, expectedRevision: _revision, confirmed: _confirmed, ...values } = payload;
    const next = cleanSettings(values);
    const libraries = availableLibraries({ cubeId: `pi-project-${"0".repeat(64)}`, libraryNames: next.libraryNames });
    if (next.skillScopeLibrary && !libraries.some(item => item.library === next.skillScopeLibrary)) throw new Error('请选择已配置的技能采集库。');
    const changed = next.localMemoryPath !== (settings.localMemoryPath ?? defaultMemoryPath) || next.userId !== (settings.userId ?? "") ||
      next.projectIsolation !== (settings.projectIsolation !== false) || next.sessionIsolation !== (settings.sessionIsolation === true) ||
      next.sharedProjectFolders !== (settings.sharedProjectFolders ?? '') ||
      next.projectIsolationFolders !== (settings.projectIsolationFolders ?? '') ||
      next.sessionIsolationFolders !== (settings.sessionIsolationFolders ?? '') ||
      next.skillLearning !== (settings.skillLearning === true) ||
      next.skillFollowModel !== (settings.skillFollowModel === true) || next.skillLightweight !== (settings.skillLightweight === true) ||
      next.ordinaryRecall !== (settings.ordinaryRecall === true) || next.skillScopeLibrary !== selectedSkillLibrary(settings);
    if (changed) panelConfirmed(payload);
    await savePanelSettings(next, payload);
    return { saved: true };
  }
  if (channel === "memos.projectFolder") {
    if (Object.keys(args).some(key => key !== "path" && key !== "mode")) throw new Error("项目范围参数无效。");
    const path = projectFolderPath(args.path);
    const pathKey = normalizeProjectPath(path);
    const folders = projectFolderLists(settings);
    if (!Object.hasOwn(args, "mode")) {
      const existing = folders.find(([, , paths]) => paths.some(folder => normalizeProjectPath(folder) === pathKey));
      return { path, mode: existing?.[0] ?? "default" };
    }
    if (!["default", "project", "session"].includes(args.mode)) throw new Error("请选择有效的项目记忆范围。");
    panelConfirmed(payload);
    const next = {};
    for (const [mode, key, paths] of folders) {
      const updated = paths.filter(folder => normalizeProjectPath(folder) !== pathKey);
      if (mode === args.mode) updated.push(path);
      next[key] = normalizeSharedProjectFolders(updated.join("\n"));
    }
    await savePanelSettings(next, payload);
    return { path, mode: args.mode };
  }
  if (channel === "memos.initialize") {
    panelConfirmed(payload);
    if (Object.keys(args).length) throw new Error("初始化不接受外部路径或数据参数。");
    const latest = await pi.plugin.getSettings();
    const current = await panelSession(expectedSessionId);
    if (panelRevision(latest, current) !== expectedRevision || (current?.sessionId ?? null) !== expectedSessionId) throw new Error("初始化目标或当前会话已改变；没有创建数据库。");
    return local.initialize(settings.localMemoryPath ?? defaultMemoryPath);
  }
  if (["memos.memory", "memos.maintenance", "memos.schedule"].includes(channel)) {
    const panel = { settings, revision: expectedRevision, async check({ projectId, projectPath }) {
      const current = await panelSession(expectedSessionId);
      const latest = await pi.plugin.getSettings();
      assertPanelState(payload, current, latest);
      if (projectPath && (!current?.projectPath || projectId !== current.projectId || normalizeProjectPath(projectPath) !== normalizeProjectPath(current.projectPath))) {
        throw new Error("当前会话的项目已改变，请刷新面板后重新确认。");
      }
    } };
    if (channel === "memos.maintenance") {
      panelConfirmed(payload);
      return executeMaintenance(args, context, panel);
    }
    if (channel === "memos.schedule") {
      const base = await memoryScope(context, false, settings);
      await panel.check(base);
      const scope = { ...base, ...selectLibrary(base, args.library ?? defaultLibrary) };
      if (args.action === "status") return scheduler.status(settings, scope);
      if (args.action === "download") { const result = await scheduler.download(scope); await panel.check(base); return result; }
      panelConfirmed(payload);
      if (args.action === "schedule") {
        if (local.storageStatus(scope.localMemoryPath).status !== "ready") throw new Error("请先确认本地数据库就绪。");
        await savePanelSettings({ scheduledBackup: JSON.stringify(targetConfig(scope, args.time)) }, payload);
        void scheduler.runDue();
        return { saved: true };
      }
      if (args.action !== "disable" || !backupConfig(settings.scheduledBackup)) throw new Error("当前没有可停用的定时任务。");
      await savePanelSettings({ scheduledBackup: "" }, payload);
      return { saved: true };
    }
    if (panelWrites.includes(args.action) || args.connectionRevision !== undefined) panelConfirmed(payload);
    if (modelActions.includes(args.action) || (args.action === "search" && ['semantic','hybrid'].includes(args.searchMode))) {
      const budget = args.action === 'search' && ['semantic','hybrid'].includes(args.searchMode) ? 600000 : 95000;
      return startModelJob(expectedSessionId, expectedRevision, budget, signal => execute(args, { sessionId: expectedSessionId, signal }, panel));
    }
    return execute(args, context, panel);
  }
  if (channel === "memos.manage") {
    const allowed = { status: [], rest_status: [], manager_start: [], logs: ['service'], install: ['component'], start: ['service', 'revision'], stop: ['service'], config_get: [], config_save: ['content'] };
    if (!Object.hasOwn(allowed, args.action) || Object.keys(args).some(key => key !== 'action' && !allowed[args.action].includes(key))) throw new Error('本地版本仅管理面板支持的本机操作。');
    if (['install', 'start', 'stop', 'config_save'].includes(args.action)) panelConfirmed(payload);
    if (args.action === 'install' && !['skills', 'documents', 'rest'].includes(args.component)) throw new Error('不支持的组件。');
    if (['start', 'stop'].includes(args.action) && (!['skill', 'rest'].includes(args.service) || (args.service === 'skill' && Object.hasOwn(args, 'revision')))) throw new Error('本机服务参数无效。');
    const { action, ...input } = args;
    if (action === "manager_start") return startPanelManager(context.signal);
    if (action === "status") return managerStatus(context.signal);
    return managerCall({ action, args: input }, context.signal, 10000);
  }
  if (channel === 'memos.index' || channel === 'memos.recall') {
    if (Object.keys(args).some(key => !['action','library'].includes(key)) || !['status','prepare'].includes(args.action) || (channel === 'memos.recall' && args.action !== 'status')) throw new Error('索引或召回诊断参数无效。');
    const base = await memoryScope(context, false, settings);
    const target = { ...base, ...selectLibrary(base, args.library ?? defaultLibrary) };
    if (args.action === 'prepare') {
      panelConfirmed(payload);
      local.withLocalStore(base.localMemoryPath, { write: true }, db => local.prepareSearchIndex(db));
    }
    const index = local.withLocalStore(base.localMemoryPath, {}, db => local.indexStatus(db, target));
    const latest = recallDiagnostics.get(context.sessionId);
    const recall = settings.ordinaryRecall === true && latest?.scope === base.scope && latest.directory === base.localMemoryPath ? latest : null;
    return { index, enabled: settings.ordinaryRecall === true, recall };
  }
  if (channel === "memos.skills") {
    if (!["list", "get", "traces", "export", "archive", "reactivate", "diagnostics", "episodes", "timeline", "inspect", "policies", "world_models", "events", "retrieval_debug", "govern", "embedding_status", "embedding_start", "embedding_job", "embedding_cancel", "recovery_review", "recovery_run"].includes(args.action)) throw new Error("不支持的技能管理操作。");
    if (["archive", "reactivate", "embedding_start", "embedding_cancel", "recovery_run"].includes(args.action) || (args.action === 'govern' && args.operation !== 'read')) panelConfirmed(payload);
    const { action, ...input } = args;
    if (['embedding_start', 'embedding_cancel', 'recovery_run'].includes(action)) delete input.confirmed;
    if (action === 'embedding_start') { input.expectedRevision = input.embeddingRevision; delete input.embeddingRevision; }
    if (action === 'govern' && args.operation !== 'read') input.confirmed = true;
    if (action === 'govern') { input.expectedRevision = input.recordRevision; delete input.recordRevision; if (args.operation === 'read') delete input.expectedRevision; }
    const guardedContext = { ...context, beforeSkillSend: async () => assertPanelState(payload, await panelSession(expectedSessionId), await pi.plugin.getSettings()) };
    if (action === 'recovery_run') {
      return startModelJob(expectedSessionId, expectedRevision, 240000, async signal => {
        const result = await runSkillAction(await pi.plugin.getSettings(), { ...guardedContext, signal }, action, input);
        return result.result;
      });
    }
    const result = await runSkillAction(await pi.plugin.getSettings(), guardedContext, action, input);
    return { ...result.result, ...(result.confirmed ? { confirmed: true } : {}) };
  }
  throw new Error("未知的 MemOS 面板操作。");
}
async function runSkillAction(settings, context, action, input) {
  if (settings.skillLearning !== true && !['scope','list','get','traces','export','diagnostics','episodes','timeline','inspect','policies','world_models','events','retrieval_debug','govern','embedding_status','embedding_job'].includes(action)) throw new Error("请先明确开启技能学习并启动技能引擎。");
  if (typeof settings.userId !== "string" || !settings.userId.trim()) throw new Error("请先设置 MemOS 用户 ID。");
  let scope;
  if (selectedSkillLibrary(settings)) ({ scope } = await selectedSkillScope(context, settings));
  else {
    const project = settings.projectIsolation === false ? null : await projectSession(context.sessionId, context.signal);
    const root = project ? normalizeProjectPath(project.projectPath) : null;
    scope = createHash("sha256").update(JSON.stringify([settings.userId.trim(), root])).digest("hex");
  }
  await context.beforeSkillSend?.();
  const confirmed = ['embedding_start', 'embedding_cancel', 'recovery_run'].includes(action);
  const send = (args, recoveryReview) => action === 'scope' ? null : localCall(pi, 'skills', { scope, action, args,
    ...(confirmed ? { confirmed: true } : {}), ...(recoveryReview ? { recoveryReview } : {}),
    modelMode: settings.skillFollowModel === true ? 'host' : 'manual' }, context.signal, action === 'recovery_run' ? 240000 : 12000);
  let result;
  if (settings.skillFollowModel === true && action === 'recovery_run') {
    result = await hostRecovery.run({ sessionId: context.sessionId, scope, args: input, signal: context.signal, check: context.beforeSkillSend },
      (review, revision) => send({ ...input, connectionRevision: revision }, review));
  } else {
    result = await send(input);
    if (settings.skillFollowModel === true && action === 'recovery_review') result = await hostRecovery.review({
      sessionId: context.sessionId, scope, snapshot: result, check: context.beforeSkillSend,
    });
  }
  return { scope, result, confirmed };
}
function startModelJob(sessionId, revision, budget, run) {
  const now = Date.now();
  for (const [id, item] of modelJobs) {
    if (item.expiresAt <= now) { item.controller.abort(); modelJobs.delete(id); }
  }
  if (modelJobs.size >= 8 || [...modelJobs.values()].some(item => item.sessionId === sessionId && item.state === "pending")) throw new Error("已有模型作业正在运行，请稍后再试。");
  const id = require("node:crypto").randomUUID();
  const controller = new AbortController();
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(budget)]);
  const job = { controller, sessionId, revision, expiresAt: now + budget + 60000, state: "pending" };
  modelJobs.set(id, job);
  Promise.resolve().then(() => run(signal)).then(result => {
    job.result = result;
    job.state = "completed";
  }, error => {
    job.message = String(error?.message || "模型作业失败。").slice(0, 500);
    job.state = "failed";
  });
  return { jobId: id };
}
function savePanelSettings(next, { expectedRevision, expectedSessionId }) {
  const save = pendingSettingsSave.then(async () => {
    const latest = await pi.plugin.getSettings();
    const current = await panelSession(expectedSessionId);
    if (panelRevision(latest, current) !== expectedRevision || (current?.sessionId ?? null) !== expectedSessionId) throw new Error('设置已改变；本次更改未保存。请刷新后重试。');
    return typeof next === 'function' ? next() : pi.plugin.setSettings(next);
  });
  pendingSettingsSave = save.catch(() => {});
  return save;
}
function assertPanelState(payload, session, settings) {
  if (!Object.hasOwn(payload, "expectedSessionId") || (session?.sessionId ?? null) !== payload.expectedSessionId) throw new Error("当前会话已改变，请刷新 MemOS 管理页。");
  if (!Object.hasOwn(payload, "expectedRevision") || panelRevision(settings, session) !== payload.expectedRevision) throw new Error("本地设置已改变，请刷新面板后重新确认。");
}
function panelConfirmed(payload) {
  if (payload.confirmed !== true) throw new Error("请先确认此操作及其目标范围。");
}
function panelSettings(settings) {
  return { localMemoryPath: settings.localMemoryPath ?? defaultMemoryPath, userId: settings.userId ?? "",
    projectIsolation: settings.projectIsolation !== false, sessionIsolation: settings.sessionIsolation === true,
    sharedProjectFolders: settings.sharedProjectFolders ?? "", projectIsolationFolders: settings.projectIsolationFolders ?? "",
    sessionIsolationFolders: settings.sessionIsolationFolders ?? "", libraryNames: settings.libraryNames ?? "",
    skillLearning: settings.skillLearning === true, skillFollowModel: settings.skillFollowModel === true, skillLightweight: settings.skillLightweight === true, ordinaryRecall: settings.ordinaryRecall === true,
    skillScopeLibrary: selectedSkillLibrary(settings),
    skillPort: settings.skillPort ?? 18806, managerPort: settings.managerPort ?? 18807 };
}
module.exports = { onLoad, onUnload, onPanelInvoke, onModelContext, onRendererCall };
