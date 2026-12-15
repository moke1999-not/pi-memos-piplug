const $ = id => document.getElementById(id);
const bridge = window.pluginBridge;
const state = { sessionId: null, revision: null, settings: null, storage: null, memoryMode: null, library: 'default', page: 1, total: 0, limit: 10, busy: false, skills: { action: null, page: 1, limit: 20, total: 0, hasMore: false } };
const projectScopeLabels = { default: '使用默认规则', project: '按项目隔离', session: '按会话隔离' };
const labels = { ready: '已就绪', uninitialized: '尚未初始化', directory_missing: '目录不存在', invalid: '路径或数据库无效', sqlite_unavailable: '桌面版本不支持 SQLite', running: '运行中', stopped: '已停止', failed: '失败', queued: '排队中', succeeded: '已完成', unreachable: '未连接' };
const display = value => labels[value] || String(value ?? '未检查');
const jobComponents = { skills: '技能依赖', documents: '文档解析依赖', rest: 'MemOS REST' };
const jobSteps = { queued: '排队中', reuse_dependencies: '检查已有依赖', npm_ci: '下载并安装依赖', sqlite_rebuild: '构建 SQLite', verify_sqlite: '校验 SQLite', prepare_engine: '准备技能引擎', python_venv: '创建 Python 环境', install_parsers: '安装解析器', git_clone: '下载固定源码', git_checkout: '切换到固定提交', verify_commit: '核对源码', compose_start: '构建并启动容器', compose_stop: '停止容器', complete: '作业完成' };
const restStatusLabels = { not_started: '尚未启动', stopped: '已停止', working: '作业进行中', healthy: 'REST 健康检查通过', degraded: '容器正在启动或健康检查未通过', unavailable: '无法读取容器状态' };
const restErrors = { rest_docker_unavailable: '找不到本机 Docker 或无法读取 Docker 上下文', rest_docker_not_local: '当前 Docker 上下文指向远程服务', rest_configuration_changed: 'REST 配置已变化，请重新检查并确认', rest_environment_missing: '缺少 manager/rest.env', rest_source_modified: 'REST 源码目录存在修改', rest_commit_mismatch: 'REST 源码提交不匹配', compose_start_failed: 'Docker Compose 启动失败', compose_stop_failed: 'Docker Compose 停止失败', compose_status_failed: '无法读取 Docker Compose 状态', python_not_found: '未找到可用的 Python；请安装 Python 3.10 以上，或设置 MEMOS_PYTHON 指向解释器', python_venv_failed: '创建 Python 虚拟环境失败；请确认该解释器可创建 venv（含 ensurepip）', document_install_failed: '安装文档解析依赖失败；请检查网络或 pip 源' };
let managerPoll;
const make = (tag, text) => { const node = document.createElement(tag); if (text != null) node.textContent = text; return node; };
function notice(text, error = false) { $('notice').textContent = text; $('notice').dataset.error = String(error); }
async function invoke(channel, payload = {}) {
  if (!bridge?.invoke) throw new Error('请从 PI-Desktop 打开 MemOS 管理面板。');
  return bridge.invoke(channel, { ...payload, expectedSessionId: state.sessionId, expectedRevision: state.revision });
}
async function perform(run) {
  if (state.busy) return;
  state.busy = true; document.querySelector('main').setAttribute('aria-busy', 'true');
  const locked = [...document.querySelectorAll('main :is(button, select, input[type=file]):not(:disabled):not(#cancel-model), nav button:not(:disabled), #refresh:not(:disabled)')];
  locked.forEach(node => { node.disabled = true; }); notice('正在处理…');
  try { notice(await run() || '操作完成。'); }
  catch (error) {
    const message = error?.message?.replace(/^Error invoking remote method 'pi-plugin-panel-invoke': (?:Error: )?/, '');
    notice(message || '操作失败。', true);
  }
  finally { locked.forEach(node => { node.disabled = false; }); state.busy = false; document.querySelector('main').setAttribute('aria-busy', 'false'); updateControls(); }
}
function confirmAction(text) {
  const dialog = $('confirm'); $('confirm-text').textContent = text; dialog.returnValue = '';
  return new Promise(resolve => { dialog.addEventListener('close', () => resolve(dialog.returnValue === 'accept'), { once: true }); dialog.showModal(); });
}
async function confirmed(channel, payload, text) {
  if (!await confirmAction(text)) return null;
  return invoke(channel, { ...payload, confirmed: true });
}
function statusList(id, rows) {
  $(id).replaceChildren(...rows.map(([name, value, tone]) => {
    const row = make('div');
    const description = make('dd', tone ? null : value);
    if (tone) {
      const badge = make('span', value);
      badge.className = 'badge';
      badge.dataset.tone = tone;
      description.append(badge);
    }
    row.append(make('dt', name), description);
    return row;
  }));
}
function clearMemory() {
  state.page = 1; state.total = 0; $('records').replaceChildren(); $('record-detail').replaceChildren(); $('record-detail').hidden = true;
  $('result-label').textContent = ''; $('pager').hidden = true; updateControls();
}
function setMemoryView(trash) {
  state.trash = trash;
  $('memory-title').textContent = trash ? '回收站' : '记忆库';
  $('trash-view').textContent = trash ? '返回记忆库' : '回收站';
  $('active-search').hidden = trash;
  $('remember-box').hidden = trash;
  $('import-box').hidden = trash;
  $('snapshot-box').hidden = trash;
  $('trash-hint').hidden = !trash;
  clearMemory();
}
function updateControls() {
  updateSkillControls();
  $('choose-project-folder').disabled = state.busy || !state.settings;
  $('manager-start').disabled = state.busy || !state.settings;
  $('install').disabled = $('start').disabled = state.busy || Boolean(state.managerBusy);
  $('managed-rest-install').disabled = state.busy || Boolean(state.managerBusy) || state.managedRest?.installed === true;
  $('managed-rest-start').disabled = state.busy || Boolean(state.managerBusy) || !state.managedRest?.installed || !state.managedRest?.configured;
  $('managed-rest-stop').disabled = state.busy || Boolean(state.managerBusy) || !state.managedRest?.managed;
  $('save-project-scope').disabled = state.busy || !state.projectFolder || state.projectFolder.mode === $('project-scope-mode').value;
  const ready = state.storage?.status === 'ready';
  for (const id of ['browse', 'trash-view', 'previous', 'next']) $(id).disabled = state.busy || !ready || (id === 'previous' && state.page <= 1) || (id === 'next' && state.page * state.limit >= state.total);
  for (const node of document.querySelectorAll('#search input, #search button, #remember textarea, #remember button, #library, #kind')) node.disabled = state.busy || !ready;
  for (const node of $('import').elements) node.disabled = state.busy || !ready || !state.projectPath;
  for (const node of document.querySelectorAll('#snapshot-box input, #snapshot-box button, #assistant form button')) node.disabled = state.busy || !ready;
  $('save-experience').disabled = state.busy || !ready || !state.experience?.length;
  $('import-hint').textContent = state.projectPath ? '填写项目内的相对路径。PDF 和 Office 需要文档解析组件，图片可选 OCR 或视觉模型。' : '打开绑定了项目的会话后，即可导入项目内的资料。';
  $('initialize-box').hidden = state.storage?.status !== 'uninitialized';
  $('initialize').disabled = state.busy || state.storage?.status !== 'uninitialized';
  workspace.updateControls();
}
function applyStorage(storage) {
  state.storage = storage;
  const { status, directory, filename, message } = storage ?? {};
  const mode = { session: '按会话隔离', project: '按项目隔离', user: '按用户共享' }[state.memoryMode] || '按全局默认';
  const projectCount = (state.settings?.projectIsolationFolders || '').split(/\r?\n/).filter(Boolean).length;
  const sessionCount = (state.settings?.sessionIsolationFolders || '').split(/\r?\n/).filter(Boolean).length;
  const legacyCount = (state.settings?.sharedProjectFolders || '').split(/\r?\n/).filter(Boolean).length;
  const tone = { ready: 'success', uninitialized: 'warning', directory_missing: 'warning', invalid: 'danger', sqlite_unavailable: 'danger' }[status] || 'neutral';
  statusList('connections', [
    ['数据库状态', display(status), tone],
    ['数据库目录', directory || state.settings?.localMemoryPath || '未配置'],
    ['数据库文件', filename || '尚未创建'],
    ['当前项目记忆范围', mode],
    ['强制按项目隔离', `${projectCount} 个`],
    ['强制按会话隔离', `${sessionCount} 个`],
    ['旧版共享例外', `${legacyCount} 个`],
  ]);
  $('storage-message').textContent = message || (status === 'ready' ? `本地数据库已就绪：${filename}。普通记忆不会调用模型或远程服务。` : status === 'uninitialized' ? `目标目录为空，可显式创建新的空库：${directory || state.settings?.localMemoryPath}。不会导入或迁移旧数据。` : status === 'directory_missing' ? '目录不存在。请先手动创建目录，再刷新状态；不会自动创建父目录。' : status === 'sqlite_unavailable' ? '请升级 PI-Desktop，以使用内置 SQLite。' : '无法安全使用此目录或数据库。原文件未作修改。');
  if (status !== 'ready') clearMemory();
  updateControls();
}
function applyManager(manager) {
  const wasBusy = state.managerBusy;
  const ready = manager.status !== 'unreachable';
  const jobs = manager.jobs || [];
  state.managerBusy = jobs.some(job => job.status === 'queued' || job.status === 'running');
  $('manager-start').hidden = ready;
  $('manager-controls').hidden = !ready;
  const skillState = manager.services?.skill?.state;
  statusList('services', [
    ['管理器', ready ? '已连接' : '未启动', ready ? 'success' : 'neutral'],
    ['技能引擎', display(skillState), { running: 'success', failed: 'danger' }[skillState] || 'neutral'],
    ['技能依赖', ready ? (manager.services?.skill?.installed ? '已安装' : '未安装') : '未检查'],
    ['文档解析', ready ? (manager.documents?.environmentPresent ? '已配置' : '未配置') : '未检查'],
  ]);
  const hint = !ready ? '点击「启动管理器」即可管理技能引擎和文档解析。普通记忆可直接使用。'
    : state.managerBusy ? '正在安装组件，完成后可继续启动服务。' : '';
  $('setup-hint').hidden = !hint;
  if ($('setup-hint').textContent !== hint) $('setup-hint').textContent = hint;
  $('jobs').replaceChildren(...jobs.map(job => make('li', [jobComponents[job.component] || job.component, display(job.status), restErrors[job.error] || job.error || jobSteps[job.step] || job.step].join(' · '))));
  if (wasBusy && !state.managerBusy && $('managed-rest').open) {
    void refreshManagedRest().catch(error => { $('managed-rest-status').textContent = error.message; });
  }
  updateControls();
  pollManager();
}
async function refreshManager() {
  const manager = await invoke('memos.manage', { action: 'status' });
  applyManager(manager);
  return manager;
}
async function refreshManagedRest() {
  const session = state.sessionId;
  const revision = state.revision;
  const rest = await invoke('memos.manage', { action: 'rest_status' });
  if (session !== state.sessionId || revision !== state.revision) throw new Error('当前面板范围已变化，请重新检查 REST 状态。');
  state.managedRest = rest;
  const notes = ['http://127.0.0.1:' + rest.port, restStatusLabels[rest.state] || '状态未知'];
  if (!rest.installed) notes.push('缺少 REST 源码');
  if (!rest.configured) notes.push('缺少 manager/rest.env');
  if (rest.reason) notes.push(restErrors[rest.reason] || rest.reason);
  $('managed-rest-status').textContent = notes.join(' · ');
  updateControls();
  return rest;
}
function pollManager() {
  clearTimeout(managerPoll);
  managerPoll = undefined;
  if (!state.managerBusy) return;
  const timer = setTimeout(async () => {
    try {
      if (!state.busy) {
        const manager = await invoke('memos.manage', { action: 'status' });
        if (managerPoll === timer && !state.busy) { applyManager(manager); return; }
      }
    } catch {
      if (managerPoll === timer && !state.busy) $('setup-hint').textContent = '暂时无法读取安装进度，请刷新状态。';
    }
    if (managerPoll === timer) pollManager();
  }, 2000);
  managerPoll = timer;
}
function showProjectFolder(folder) {
  state.projectFolder = folder;
  $('project-scope').hidden = !folder;
  $('project-folder').textContent = folder?.path ?? '';
  $('project-scope-mode').value = folder?.mode ?? 'default';
  const folders = state.projectFolders;
  const selection = $('project-selection');
  const options = folders.map(item => new Option(item.name + (item.path === state.currentProject?.path ? '（当前项目）' : ''), item.path));
  if (folder && !folders.some(item => item.path === folder.path)) options.push(new Option(folder.path, folder.path));
  const prompt = new Option('选择项目…', '');
  prompt.disabled = true;
  selection.replaceChildren(prompt, ...options);
  selection.value = folder?.path ?? '';
  $('project-options').hidden = !options.length;
  $('project-scope-empty').hidden = Boolean(folder);
  updateControls();
}
async function selectProjectFolder(path) {
  showProjectFolder(await invoke('memos.projectFolder', { path }));
  return '请选择记忆范围并保存。';
}
async function bootstrap({ keepSettingsFields = false, projectFolder = null } = {}) {
  if (!bridge?.invoke) throw new Error('请从 PI-Desktop 打开 MemOS 管理面板。');
  resetSkills();
  const result = await bridge.invoke('memos.bootstrap');
  diagnostics.reset();
  const sessionId = result.session?.sessionId ?? null;
  const projectPath = result.session?.projectPath ?? null;
  if (sessionId !== state.sessionId || projectPath !== state.projectPath) $('import').reset();
  state.sessionId = sessionId;
  state.projectPath = projectPath;
  state.revision = result.revision;
  state.settings = result.settings;
  state.memoryMode = result.session?.memoryMode ?? null;
  state.currentProject = result.currentProject;
  state.projectFolders = result.projectFolders;
  $('project-scope-empty').textContent = result.session?.projectPath ? '当前项目目录不支持记忆范围设置。' :
    '当前会话未绑定项目。你可以从项目列表或其他文件夹中选择。';
  const savedProject = projectFolder && result.projectFolders.find(item => item.path === projectFolder.path);
  showProjectFolder(savedProject ?? projectFolder ?? result.currentProject);
  const form = $('settings');
  if (!keepSettingsFields) {
    for (const [key, value] of Object.entries(result.settings)) {
      const input = form.elements.namedItem(key);
      if (input?.type === 'checkbox') input.checked = value;
      else if (input) input.value = value;
    }
  }
  const mode = { session: '此项目按会话隔离', project: '此项目按项目隔离', user: '此项目使用用户共享范围' }[state.memoryMode] || (result.settings.sessionIsolation ? '默认按会话隔离' : result.settings.projectIsolation ? '默认按项目隔离' : '默认按用户共享');
  const scopePath = make('span', result.session?.projectPath ?? (result.settings.projectIsolation ? '未绑定项目会话' : '用户共享范围'));
  scopePath.className = 'scope-path';
  const scopeMode = make('span', mode);
  scopeMode.className = 'badge';
  const release = make('span', 'v' + result.version + ' · SQLite');
  release.className = 'release';
  $('scope').replaceChildren(scopePath, ' ', scopeMode, ' ', release);
  const libraries = [...new Set(String(result.settings.libraryNames).split(/[,，\r\n]/).map(value => value.trim()).filter(value => value && value !== 'default'))];
  $('library').replaceChildren(new Option('默认库', 'default'), ...libraries.map(name => new Option(name, name)));
  $('assistant-library').replaceChildren(...[...$('library').options].map(option => new Option(option.text, option.value)));
  $('rest-local-library').replaceChildren(...[...$('library').options].map(option => new Option(option.text, option.value)));
  state.remote = null; $('remote-settings').hidden = true; $('remote-controls').hidden = true; $('remote-result').hidden = true;
  clearAssisted();
  $('backup-state').textContent = '点「查看计划」检查当前库。';
  state.library = 'default'; setMemoryView(false); applyStorage(result.storage); applyManager(result.manager);
  workspace.reset();
  $('models').reset(); $('log-output').hidden = true;
  return state.storage.status === 'ready' ? '本地数据库状态已更新。' : (state.storage.message || '数据库尚未就绪；普通记忆功能已停用。');
}
function memory(action, other = {}) { return invoke('memos.memory', { action, library: state.library, ...other }); }
function trashButton(action, label, record) {
  const source = Boolean(record.sourceId);
  return Object.assign(make('button', label), { type: 'button', className: action === 'purge' ? 'danger' : '', onclick: () => perform(async () => {
    const target = source ? { sourceId: record.sourceId } : { memoryId: record.memoryId, kind: record.kind };
    const description = source ? '此来源的全部片段' : '这条记忆';
    const message = action === 'trash' ? '将' + description + '移入回收站？' : action === 'restore' ? '将' + description + '恢复到原记忆范围？' : '永久删除' + description + '？此操作无法撤销。';
    const result = await confirmed('memos.maintenance', { action: source ? action + '_source' : action, library: state.library, ...target },
      message + '\n库：' + state.library + '\n' + (record.sourceId ?? record.memoryId));
    if (!result) return '已取消。';
    $('kind').value = record.kind;
    await browse();
    return action === 'trash' ? '已移入回收站。' : action === 'restore' ? '已恢复到原记忆范围。' : '已永久删除。';
  }) });
}
function renderRecords(records) {
  $('records').replaceChildren(...records.map(record => {
    const row = make('li'); row.append(make('p', record.text), make('small', [record.kind, record.memoryId, record.sourceId].filter(Boolean).join(' · ')));
    if (record.supersededBy) row.append(make('p', '历史记录 · 已被 ' + record.supersededBy + ' 替代，不参与检索'));
    if (record.reason || record.why || record.score !== undefined) {
      const why = typeof record.why === 'object' ? record.why.method === 'rrf' ? '排名融合 · 全文 ' + (record.why.fullTextRank ?? '未命中') + ' / 语义 ' + (record.why.semanticRank ?? '未命中') : '余弦相似度'
        : ({ fts5: 'FTS5 全文命中', 'fts5+fallback': '全文与分词匹配', 'token-fallback': '本地分词匹配' }[record.why] || record.why);
      row.append(make('small', [record.reason || why, record.score !== undefined ? '分数 ' + Number(record.score).toFixed(4) : ''].filter(Boolean).join(' · ')));
    }
    const actions = make('div'); actions.className = 'actions';
    if (state.trash) {
      actions.append(trashButton('restore', record.sourceId ? '恢复此来源' : '恢复', record),
        trashButton('purge', record.sourceId ? '永久删除此来源' : '永久删除', record));
    } else {
      if (record.memoryId) actions.append(Object.assign(make('button', '详情'), { type: 'button', onclick: () => perform(() => recordDetail(record)) }));
      if (record.sourceId) actions.append(Object.assign(make('button', '同来源'), { type: 'button', onclick: () => perform(() => browse(1, 'knowledge', record.sourceId)) }));
    }
    if (actions.childElementCount) row.append(actions);
    return row;
  }));
}
let activeList = { kind: 'text', sourceId: undefined };
async function browse(page = 1, kind = $('kind').value, sourceId) {
  if (state.storage?.status !== 'ready') throw new Error('本地数据库尚未就绪。');
  const result = await memory(state.trash ? 'list_trash' : 'list', { page, kind, limit: state.limit, ...(!state.trash ? { includeSuperseded: $('include-history').checked } : {}), ...(sourceId ? { sourceId } : {}) });
  activeList = { kind, sourceId }; state.page = page; state.total = result.total;
  $('record-detail').hidden = true;
  renderRecords(result.memories); $('result-label').textContent = sourceId ? '来源 ' + sourceId : state.total + ' 条记录';
  $('page').textContent = page + ' / ' + Math.max(1, Math.ceil(state.total / state.limit)); $('pager').hidden = state.total <= state.limit;
  if (state.trash) return result.memories.length ? '已加载回收站。' : '当前库和分类的回收站为空。';
  return result.memories.length ? '已加载本地记忆。' : '当前范围没有记录。';
}
async function recordDetail(record) {
  const { memory: full } = await memory('get', { memoryId: record.memoryId, kind: record.kind });
  const detail = $('record-detail'); detail.hidden = false;
  const text = make('textarea'); text.rows = 3; text.maxLength = 4000; text.setAttribute('aria-label', '纠正后的内容'); text.value = full.text;
  const actions = make('div'); actions.className = 'actions';
  if (full.supersededBy) actions.append(Object.assign(make('button', '查看替代版本'), { type: 'button', onclick: () => perform(() => recordDetail({ ...record, memoryId: full.supersededBy })) }));
  if (record.kind !== 'knowledge' && !full.supersededBy) actions.append(Object.assign(make('button', '保存纠正并替代旧内容'), { type: 'button', onclick: () => perform(async () => {
    const result = await confirmed('memos.memory', { action: 'feedback', library: state.library, memoryId: record.memoryId, text: text.value }, '将纠正保存到「' + state.library + '」并替代这条记忆？旧正文保留为历史，但退出默认检索与自动召回。\n' + record.memoryId);
    if (!result) return '已取消。'; detail.hidden = true; await browse(1, activeList.kind, activeList.sourceId); return '纠正已保存，旧内容已退出默认检索。';
  }) }));
  actions.append(trashButton('trash', record.sourceId ? '将此来源移入回收站' : '移入回收站', record));
  actions.append(Object.assign(make('button', '永久删除'), { type: 'button', className: 'danger', onclick: () => perform(async () => {
    const result = await confirmed('memos.maintenance', { action: 'delete', library: state.library, memoryId: record.memoryId, kind: record.kind }, `从本地数据库 ${state.storage.filename} 永久删除「${state.library}」中的 ${record.kind} 记录？\n${record.memoryId}`);
    if (!result) return '已取消。'; detail.hidden = true; await browse(); return '已删除本地记录。';
  }) }));
  if (record.sourceId) actions.append(Object.assign(make('button', '删除此来源'), { type: 'button', className: 'danger', onclick: () => perform(async () => {
    const result = await confirmed('memos.maintenance', { action: 'delete_source', library: state.library, sourceId: record.sourceId }, `从本地数据库 ${state.storage.filename} 永久删除「${state.library}」下此来源的全部文字片段？\n${record.sourceId}`);
    if (!result) return '已取消。'; detail.hidden = true; await browse(); return `已删除 ${result.deleted} 个本地片段。`;
  }) }));
  detail.replaceChildren(make('h3', '本地记忆详情'), make('pre', full.text), ...(record.kind === 'knowledge' ? [] : [text]), actions);
  return '已加载本地记忆。';
}
function download(content, filename, type) {
  const url = URL.createObjectURL(new Blob([content], { type })); const link = make('a');
  link.href = url; link.download = filename; document.body.append(link); link.click(); link.remove(); setTimeout(() => URL.revokeObjectURL(url), 1000);
}
function updateSkillControls() {
  const skills = state.skills;
  for (const id of ['load-skills', 'traces']) $(id).disabled = state.busy;
  $('skill-previous').disabled = state.busy || skills.action !== 'list' || skills.page <= 1;
  $('skill-next').disabled = state.busy || skills.action !== 'list' || !skills.hasMore;
  for (const node of document.querySelectorAll('#skill-list button')) node.disabled = state.busy;
}
function resetSkills() {
  state.skills = { action: null, page: 1, limit: 20, total: 0, hasMore: false };
  $('skill-list').replaceChildren(); $('skill-detail').replaceChildren(); $('skill-detail').hidden = true;
  $('skill-count').textContent = ''; $('skill-count').hidden = true;
  $('skill-page').textContent = ''; $('skill-pager').hidden = true;
  updateSkillControls();
}
async function loadSkills(action = 'list', page = state.skills.page) {
  const limit = state.skills.limit;
  let result = await invoke('memos.skills', { action, ...(action === 'list' ? { page, limit } : {}) });
  if (action === 'list') {
    if (!Array.isArray(result?.items) || !Number.isSafeInteger(result.total) || result.total < 0) throw new Error('技能分页不可用，请更新并重启本机技能引擎后重试。');
    // A mutation or another writer may have emptied the last page. Requery once,
    // directly at the new last page, without recursive calls or loading all rows.
    const lastPage = Math.max(1, Math.ceil(result.total / limit));
    if (page > lastPage) {
      page = lastPage;
      result = await invoke('memos.skills', { action, page, limit });
      if (!Array.isArray(result?.items) || !Number.isSafeInteger(result.total) || result.total < 0) throw new Error('技能分页不可用，请更新并重启本机技能引擎后重试。');
    }
    Object.assign(state.skills, { page, total: result.total, hasMore: result.hasMore });
  }
  state.skills.action = action;
  const records = Array.isArray(result) ? result : result.items;
  $('skill-detail').hidden = true;
  $('skill-count').hidden = action !== 'list';
  $('skill-count').textContent = action === 'list' ? `${state.skills.total} 项技能 · 本页 ${records.length} 项` : '';
  $('skill-pager').hidden = action !== 'list';
  $('skill-page').textContent = action === 'list' ? `${page} / ${Math.max(1, Math.ceil(state.skills.total / limit))}` : '';
  $('skill-list').replaceChildren(...records.map(entry => {
    const row = make('li'); row.append(make('p', entry.name || entry.id), make('small', entry.status ? `${entry.status} · ${entry.id}` : `${entry.role || ''} · ${entry.episodeId || ''}`));
    if (action === 'list') {
      const actions = make('div'); actions.className = 'actions';
      actions.append(Object.assign(make('button', '详情'), { type: 'button', onclick: () => perform(async () => {
        const detail = await invoke('memos.skills', { action: 'get', skillId: entry.id });
        $('skill-detail').replaceChildren(make('h3', entry.name), make('pre', detail.invocationGuide || JSON.stringify(detail, null, 2))); $('skill-detail').hidden = false; return '已加载技能详情。';
      }) }), Object.assign(make('button', '导出 SKILL.md'), { type: 'button', onclick: () => perform(async () => { const result = await invoke('memos.skills', { action: 'export', skillId: entry.id }); download(result.content, 'SKILL.md', 'text/markdown'); return '已导出技能。'; }) }), Object.assign(make('button', entry.status === 'archived' ? '重新启用' : '归档'), { type: 'button', onclick: () => perform(async () => {
        const action = entry.status === 'archived' ? 'reactivate' : 'archive';
        if (!await confirmed('memos.skills', { action, skillId: entry.id }, `在当前用户/项目范围${state.settings.projectIsolation ? '的项目' : '的共享库'}内变更技能「${entry.name}」？`)) return '已取消。';
        return loadSkills('list', state.skills.page);
      }) })); row.append(actions);
    }
    return row;
  }));
  updateSkillControls();
  return records.length ? '已加载本机技能数据。' : '当前范围没有技能数据。';
}
function click(id, run) { $(id).addEventListener('click', () => perform(run)); }
function submit(id, run) {
  $(id).addEventListener('submit', event => { event.preventDefault(); if (state.busy) return; const form = event.currentTarget; const data = new FormData(form); perform(() => run(form, data)); });
}
const viewButtons = document.querySelectorAll('[data-view]');
for (const tab of viewButtons) tab.addEventListener('click', () => {
  if (tab.hasAttribute('aria-current')) return;
  for (const item of viewButtons) {
    const selected = item === tab;
    $(item.dataset.view).hidden = !selected;
    if (selected) item.setAttribute('aria-current', 'page');
    else item.removeAttribute('aria-current');
  }
  window.scrollTo({ top: 0 });
  diagnostics.onViewChange();
  workspace.onViewChange();
});
click('refresh', bootstrap);
click('diagnose', async () => { const result = await memory('status'); applyStorage(result.storage); $('diagnosis').replaceChildren(...(result.nextSteps || []).map(step => make('li', step))); return '本地状态检查完成；没有测试写入。'; });
click('initialize', async () => {
  if (state.storage?.status !== 'uninitialized') throw new Error('只有空目录可以初始化；请先刷新状态。');
  const directory = state.storage.directory;
  const result = await confirmed('memos.initialize', {}, `将在以下目录创建空的 MemOS SQLite 数据库：\n${directory}\n不会导入或迁移任何旧数据。确认初始化？`);
  if (!result) return '已取消，没有创建数据库。';
  await bootstrap(); return '空数据库已创建并回读验证。';
});
click('choose-project-folder', async () => {
  const folder = await bridge.invoke('fs.requestDirectory');
  return folder ? selectProjectFolder(folder.path) : '已取消选择。';
});
$('project-selection').addEventListener('change', event => {
  const folder = state.projectFolders.find(item => item.path === event.currentTarget.value);
  if (folder) showProjectFolder(folder);
});
$('project-scope-mode').addEventListener('change', updateControls);
submit('project-scope', async (_form, data) => {
  const path = state.projectFolder.path;
  const mode = data.get('mode');
  const message = '将此文件夹的记忆范围设为「' + projectScopeLabels[mode] + '」？\n' + path + '\n原有记忆仍保存在原范围。';
  const projectFolder = await confirmed('memos.projectFolder', { path, mode }, message);
  if (!projectFolder) return '已取消，项目范围未改变。';
  await bootstrap({ keepSettingsFields: true, projectFolder });
  return '项目范围已保存。';
});
submit('settings', async (form, data) => {
  const next = { ...state.settings, ...Object.fromEntries(data) };
  for (const key of ['projectIsolation', 'sessionIsolation', 'skillLearning', 'skillFollowModel', 'skillLightweight', 'ordinaryRecall']) next[key] = form.elements.namedItem(key).checked;
  for (const key of ['skillPort', 'managerPort']) next[key] = Number(next[key]);
  const isolationChanged = next.sessionIsolation !== state.settings.sessionIsolation || next.projectIsolation !== state.settings.projectIsolation;
  const changedPath = next.localMemoryPath !== state.settings.localMemoryPath;
  const enablingLearning = next.skillLearning && !state.settings.skillLearning;
  const skillLibrary = next.skillScopeLibrary?.trim() || '';
  const skillScopeChanged = skillLibrary !== (state.settings.skillScopeLibrary || '');
  const confirmation = changedPath ? `切换本地数据库目录到：\n${next.localMemoryPath}\n不会移动、复制、覆盖或合并任何数据库。继续？` :
    isolationChanged ? '更改普通记忆的默认范围？已有逐项目设置继续生效，原有记忆仍保存在原范围。' :
    next.ordinaryRecall && !state.settings.ordinaryRecall ? '开启普通库自动召回？本轮查询仅在本机短暂交接；当前范围及其已配置命名库的偏好、普通记忆和资料将通过本地索引选取，作为不可信历史参考发送给当前会话模型。不调用嵌入模型。' :
    enablingLearning ? '开启后，任务和工具轨迹会发送至本机技能引擎处理；普通库自动召回由独立开关控制。确认开启？' :
    '保存本地用户、项目隔离、命名库及技能服务设置？';
  const skillTarget = skillLibrary === 'default' ? '默认记忆库' : (skillLibrary || '原有技能范围');
  const message = skillScopeChanged ? `${confirmation}\n技能采集将使用「${skillTarget}」。各范围的历史继续保留。` : confirmation;
  if (!await confirmed('memos.settings', next, message)) return '已取消，设置未改变。';
  await bootstrap(); return changedPath ? '设置已保存。请检查新目录状态；不会自动初始化。' : '本地设置已保存。';
});
function changeMemoryFilter() {
  clearMemory();
  $('backup-state').textContent = '点「查看计划」检查当前库。';
  if (state.trash) perform(() => browse());
}
$('library').addEventListener('change', () => { state.library = $('library').value; changeMemoryFilter(); });
$('kind').addEventListener('change', changeMemoryFilter);
$('include-history').addEventListener('change', () => perform(() => browse()));
click('index-status', async () => {
  const result = await invoke('memos.index', { action: 'status', library: state.library });
  $('index-output').textContent = JSON.stringify(result.index, null, 2); $('index-output').hidden = false;
  return '已读取索引状态，未修改数据库。';
});
click('index-prepare', async () => {
  const result = await confirmed('memos.index', { action: 'prepare', library: state.library }, '在已验证的本地数据库内构建全文索引？这是可重复的 schema 增量升级，不改变记忆正文，不调用模型。');
  if (!result) return '已取消构建。';
  $('index-output').textContent = JSON.stringify(result.index, null, 2); $('index-output').hidden = false;
  return '本地全文索引已就绪。';
});
click('trash-view', () => { setMemoryView(!state.trash); return browse(); });
click('browse', () => browse()); click('previous', () => browse(state.page - 1, activeList.kind, activeList.sourceId)); click('next', () => browse(state.page + 1, activeList.kind, activeList.sourceId));
submit('search', async (_form, data) => {
  if (state.storage?.status !== 'ready') throw new Error('本地数据库尚未就绪。');
  const text = data.get('query').trim(); if (!text) return '请输入检索词。';
  const mode = data.get('mode');
  const useSelectedModel = mode === 'model' || mode === 'model-hybrid';
  const searchMode = mode === 'model' ? 'semantic' : mode === 'model-hybrid' ? 'hybrid' : mode;
  const payload = { action: 'search', library: state.library, text, kind: $('kind').value, limit: state.limit, searchMode };
  if (useSelectedModel) {
    const config = await configuredModel('embedding');
    const message = '将检索词和「' + state.library + '」当前分类中尚未建立向量索引的有效正文，分批发送给已选嵌入模型？已有同模型向量会复用；无 128 条候选上限。大库首次构建可能耗时，随时可停止。\n服务：' + config.endpoint + '\n模型：' + config.model;
    if (!await confirmAction(message)) return '已取消检索。';
    Object.assign(payload, { connectionRevision: config.revision, confirmed: true });
  }
  const semantic = ['semantic','hybrid'].includes(searchMode);
  const result = semantic ? await runModelAction(payload) : await invoke('memos.memory', payload);
  $('record-detail').hidden = true; $('pager').hidden = true; renderRecords(result.memories);
  const modes = { literal: '字面', fulltext: '全文', semantic: '语义', hybrid: '混合' };
  $('result-label').textContent = result.memories.length + ' 条' + modes[searchMode] + '匹配结果' + (result.debug ? ' · ' + JSON.stringify(result.debug) : '');
  return result.memories.length ? '本地检索完成。' : '没有匹配的本地记忆。';
});
submit('remember', async (form) => {
  if (state.storage?.status !== 'ready') throw new Error('本地数据库尚未就绪。');
  const text = form.elements.text.value;
  const result = await confirmed('memos.memory', { action: 'remember', library: state.library, text }, `将此内容作为普通记忆写入本地数据库？\n${state.storage.filename}\n库：${state.library}`);
  if (!result) return '已取消。'; form.reset(); return `已保存本地记忆 ${result.memoryId}。`;
});
submit('import', async (form, data) => {
  const path = data.get('path').trim();
  if (!path) return '请输入项目内的相对路径。';
  const ocrLanguage = data.get('ocrLanguage');
  const vision = ocrLanguage === 'model-vision' ? await configuredModel('vision') : null;
  const imageOptions = vision ? { describeImage: true, connectionRevision: vision.revision }
    : ocrLanguage === 'vision' ? { describeImage: true } : ocrLanguage ? { ocrLanguage } : {};
  const message = '将此项目文件' + (ocrLanguage ? '识别后' : '') + '导入本地记忆？\n项目：' + state.projectPath + '\n文件：' + path + '\n库：' + state.library + '\n数据库：' + state.storage.filename;
  const disclosure = vision ? '\n将图片发送至 ' + vision.endpoint + '\n模型：' + vision.model : '';
  const result = await confirmed('memos.memory', { action: 'import_file', library: state.library, path, ...imageOptions }, message + disclosure);
  if (!result) return '已取消导入。';
  form.reset();
  $('kind').value = 'knowledge';
  await browse(1, 'knowledge', result.sourceId);
  return result.stored ? `已导入 ${result.stored} 个资料片段。` : '当前记忆库已经导入此文件。';
});
click('load-skills', () => loadSkills()); click('traces', () => loadSkills('traces'));
click('skill-previous', () => loadSkills('list', state.skills.page - 1));
click('skill-next', () => loadSkills('list', state.skills.page + 1));
click('manager-start', async () => { applyManager(await invoke('memos.manage', { action: 'manager_start' })); return '本机管理器已就绪。'; });
click('manager-status', async () => {
  const manager = await refreshManager();
  return manager.status === 'unreachable' ? '管理器未启动。' : '已刷新技能服务状态。';
});
for (const action of ['install', 'start', 'stop']) click(action, async () => {
  const select = $(action === 'install' ? 'component' : 'service');
  if (action === 'install' && !['skills', 'documents'].includes(select.value)) throw new Error('本地版本不包含 REST 服务安装。');
  try {
    const result = await confirmed('memos.manage', { action, [action === 'install' ? 'component' : 'service']: select.value }, `确认在本机${action === 'install' ? '安装' : action === 'start' ? '启动' : '停止'}「${select.selectedOptions[0].textContent}」？此操作与普通记忆数据库无关。`);
    if (!result) return '已取消。';
    if (result.reused) return '技能依赖已安装，已复用现有依赖。';
    if (result.jobId) {
      state.managerBusy = true;
      pollManager();
      return '已提交安装作业，可在下方查看进度。';
    }
    return '技能服务进程状态：' + display(result.state) + '。';
  } finally {
    await refreshManager().catch(() => {});
  }
});
click('managed-rest-check', async () => { await refreshManagedRest(); return '已读取本机 REST 状态。'; });
for (const action of ['install', 'start', 'stop']) click('managed-rest-' + action, async () => {
  const rest = state.managedRest;
  const endpoint = 'http://127.0.0.1:' + (rest?.port ?? 8000);
  const input = action === 'install' ? { component: 'rest' } : { service: 'rest' };
  if (action === 'start') input.revision = rest.revision;
  const message = action === 'install' ? '从 GitHub 下载固定版本的 MemOS REST 源码？安装后可查看作业进度。'
    : action === 'start' ? '构建并启动本机 MemOS REST？\n' + endpoint + '\n会下载容器依赖，服务会使用 manager/rest.env 配置的模型和地址。'
      : '停止本插件管理的 MemOS REST 和依赖容器？\n' + endpoint + '\n数据卷会保留。';
  const result = await confirmed('memos.manage', { action, ...input }, message);
  if (!result) return '已取消。';
  if (result.jobId) { state.managerBusy = true; pollManager(); }
  else await refreshManagedRest();
  return result.jobId ? '已提交 REST 作业，可在作业列表查看进度。' : '已找到 REST 源码。';
});
click('logs', async () => { const result = await invoke('memos.manage', { action: 'logs' }); $('log-output').hidden = false; $('log-output').textContent = result.lines.join('\n') || '暂无本机事件。'; return '已读取本机事件。'; });
click('template', async () => { const result = await invoke('memos.manage', { action: 'config_get' }); $('models').elements.content.value = result.template; return '已载入技能引擎空白模板。'; });
submit('models', async form => {
  const result = await confirmed('memos.manage', { action: 'config_save', content: form.elements.content.value }, '保存技能引擎模型配置？此配置不会用于普通本地记忆。现有密钥不会回显。');
  if (!result) return '已取消。'; form.reset(); return result.restartRequired ? '技能模型配置已保存。请按需重启技能引擎。' : '技能模型配置已验证并保存。';
});
const applyAppearance = appearance => { if (['light', 'dark'].includes(appearance?.base)) document.documentElement.dataset.base = appearance.base; };
bridge?.on?.('appearance:changed', applyAppearance); bridge?.invoke?.('app.getAppearance')?.then(applyAppearance).catch(() => {});
const diagnostics = bindDiagnostics({ invoke, confirmAction, perform, state, make });
const workspace = typeof bindWorkspace === "function" ? bindWorkspace({ invoke, perform, confirmAction, state, make }) : { reset() {}, onViewChange() {}, updateControls() {} };
bindMemoryFeatures();
bindConnectionFeatures();
bindModelConnections();
perform(bootstrap);
