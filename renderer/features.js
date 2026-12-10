const kindLabels = { text: '普通记忆', preference: '偏好', tool: '工具经验', skill: '技能经验', knowledge: '资料' };

async function runModelAction(payload) {
  const { jobId } = await invoke('memos.memory', payload);
  const job = { id: jobId, cancelled: false };
  state.modelJob = job;
  const cancel = $('cancel-model'); cancel.hidden = false; cancel.disabled = false;
  notice('正在检索／构建缺失向量，可随时停止…');
  try {
    const polls = ['semantic', 'hybrid'].includes(payload.searchMode) ? 610 : 100;
    for (let i = 0; i < polls; i++) {
      await new Promise(resolve => setTimeout(resolve, 1000));
      if (job.cancelled) throw new Error('已停止当前模型作业。');
      const result = await invoke('memos.modelResult', { id: jobId });
      if (result.state === 'completed') return result.result;
      if (result.state === 'failed') throw new Error(result.message);
    }
    throw new Error('等待结果超时，可再次提交以继续构建缺失索引。');
  } catch (error) {
    await invoke('memos.modelResult', { id: jobId, cancel: true }).catch(() => {});
    throw error;
  } finally {
    if (state.modelJob === job) state.modelJob = null;
    cancel.hidden = true; cancel.disabled = true;
  }
}
function clearAssisted() {
  state.experience = null;
  $('experience-review').hidden = true;
  $('experience-items').replaceChildren();
  $('chat-answer').hidden = true;
  $('chat-answer').replaceChildren();
}
async function backupStatus() {
  const result = await invoke('memos.schedule', { action: 'status', library: state.library });
  const plan = result.time ? '每天 ' + result.time : result.anotherScope ? '另一记忆库已有计划。' : '尚未设置。';
  $('backup-state').textContent = [plan, result.lastBackup && '最近快照 ' + new Date(result.lastBackup).toLocaleString(), result.failure].filter(Boolean).join(' · ');
  if (result.time) $('schedule-backup').elements.time.value = result.time;
  return '已检查每日快照。';
}
async function refreshBackupPlan() {
  const library = state.library;
  await bootstrap();
  $('library').value = library;
  state.library = $('library').value;
  return backupStatus();
}
function bindMemoryFeatures() {
  $('cancel-model').addEventListener('click', async () => {
    const job = state.modelJob;
    if (!job) return;
    job.cancelled = true; $('cancel-model').disabled = true;
    try { await invoke('memos.modelResult', { id: job.id, cancel: true }); notice('正在停止模型作业…'); }
    catch { notice('已请求停止；当前模型请求若已发出，可能仍计费。', true); }
  });
  click('export-snapshot', async () => {
    const { content } = await memory('export_snapshot');
    download(content, 'memos-' + state.library + '-snapshot.json', 'application/json');
    return '已生成当前库的本地快照。';
  });
  submit('import-snapshot', async (form, data) => {
    const file = data.get('file');
    const library = state.library;
    if (!file?.size || file.size > 10 * 1024 * 1024) throw new Error('请选择不超过 10 MiB 的 JSON 备份。');
    const content = new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer());
    const input = { content, library };
    let source = '';
    let preview = await memory('preview_snapshot', input);
    if (preview.owners) {
      if (!preview.owners.length) return '此导出没有可导入的记录。';
      const picker = $('import-owner');
      const owner = picker.value;
      picker.replaceChildren(new Option('请选择来源 profile', ''), ...preview.owners.map(item => new Option(([
        item.agent, item.profile, item.workspace].filter(Boolean).join(' / ') || '旧版未标记来源') + ' · ' + item.count + ' 条', item.id)));
      $('import-owner-field').hidden = false;
      picker.value = preview.owners.some(item => item.id === owner) ? owner : '';
      if (!picker.value) return '请选择来源 profile，再点「预览并导入」。';
      const selected = preview.owners.find(item => item.id === picker.value);
      source = '\n来源 ' + ([selected.agent, selected.profile, selected.workspace].filter(Boolean).join(' / ') || '旧版未标记来源');
      input.upstreamOwner = selected.id;
      preview = await memory('preview_snapshot', input);
      input.importRevision = preview.importRevision;
    }
    if (preview.conflicts) throw new Error('备份有 ' + preview.conflicts + ' 条冲突，未写入。');
    if (!preview.added) return '当前库没有需要新增的记录。';
    const result = await confirmed('memos.memory', { action: 'import_snapshot', ...input },
      '将 ' + preview.added + ' 条记录导入当前范围的「' + library + '」？已存在 ' + preview.skipped + ' 条。' + source);
    if (!result) return '已取消导入。';
    form.reset(); $('import-owner').replaceChildren(); $('import-owner-field').hidden = true; clearMemory(); return '备份导入完成。';
  });
  $('import-snapshot').elements.file.addEventListener('change', () => {
    $('import-owner').replaceChildren(); $('import-owner-field').hidden = true;
  });
  click('refresh-backup', backupStatus);
  submit('schedule-backup', async (_form, data) => {
    const time = data.get('time');
    const result = await confirmed('memos.schedule', { action: 'schedule', library: state.library, time },
      '每天 ' + time + ' 为当前范围的「' + state.library + '」保存一份快照？此计划会替换之前的每日快照计划。');
    if (!result) return '已取消。';
    return refreshBackupPlan();
  });
  click('disable-backup', async () => {
    if (!await confirmed('memos.schedule', { action: 'disable', library: state.library }, '停用每日快照计划？已保存的快照仍可下载。')) return '已取消。';
    return refreshBackupPlan();
  });
  click('download-backup', async () => {
    const { content } = await invoke('memos.schedule', { action: 'download', library: state.library });
    download(content, 'memos-' + state.library + '-daily.json', 'application/json'); return '已生成最近快照的下载。';
  });
  click('load-models', async () => {
    const models = await invoke('memos.models');
    const select = $('assistant-model');
    const previous = select.value;
    select.replaceChildren(new Option('请选择模型', ''), ...models.map(({ label, key }) => new Option(label, key)));
    select.value = models.some(model => model.key === previous) ? previous : '';
    return models.length ? '已加载可用模型。' : '没有可用模型。请先在 PI-Desktop 配置。';
  });
  $('assistant-library').addEventListener('change', clearAssisted);
  submit('chat-memory', async (_form, data) => {
    const modelKey = $('assistant-model').value;
    if (!modelKey) throw new Error('请选择 PI-Desktop 模型。');
    const library = $('assistant-library').value;
    if (!await confirmAction('使用所选模型回答问题，并发送「' + library + '」中匹配到的记忆片段？')) return '已取消。';
    const detail = $('chat-answer'); detail.hidden = true;
    const result = await runModelAction({ action: 'chat', library, modelKey, query: data.get('query'), text: data.get('text'), confirmed: true });
    detail.replaceChildren(make('pre', result.text), ...result.sources.map(source => make('p', '[' + source.ref + '] ' + kindLabels[source.kind] + ' · ' + source.memoryId)));
    detail.hidden = false; return '已完成问答。';
  });
  submit('extract-experience', async (_form, data) => {
    const modelKey = $('assistant-model').value;
    if (!modelKey) throw new Error('请选择 PI-Desktop 模型。');
    const library = $('assistant-library').value;
    if (!await confirmAction('将填写的材料发送给所选模型，并生成可检查的经验候选？')) return '已取消。';
    state.experience = null; $('experience-review').hidden = true;
    const { items } = await runModelAction({ action: 'extract_experience', library, modelKey, text: data.get('text'), confirmed: true });
    state.experience = items;
    $('experience-items').replaceChildren(...items.map(item => {
      const row = make('li'); const label = make('label'); label.className = 'check';
      const input = make('input'); input.type = 'checkbox';
      label.append(input, make('span', kindLabels[item.kind])); row.append(label, make('p', item.text)); return row;
    }));
    $('experience-review').hidden = !items.length;
    return items.length ? '请选择要保存的经验。' : '模型没有找到可复用的经验。';
  });
  click('save-experience', async () => {
    const checked = $('experience-items').querySelectorAll('input');
    const items = (state.experience || []).filter((_, index) => checked[index]?.checked);
    if (!items.length) throw new Error('请至少选择一条经验。');
    const library = $('assistant-library').value;
    if (!await confirmed('memos.memory', { action: 'save_experience', library, items }, '将所选 ' + items.length + ' 条经验保存到当前范围的「' + library + '」？')) return '已取消。';
    clearAssisted(); return '已保存所选经验。';
  });
}

async function configuredModel(feature) {
  const config = await invoke('memos.modelConnection', { action: 'get', feature });
  if (!config.revision) throw new Error('请先在「记忆库 → 视觉与语义模型」保存所需模型。');
  return config;
}

function bindModelConnections() {
  const channel = 'memos.modelConnection';
  const section = $('model-connections');
  const manualChoice = ' ';
  for (const [feature, label, capability] of [['vision', '视觉', '图片输入'], ['embedding', '嵌入', '/embeddings']]) {
    const form = $(feature + '-connection');
    const fields = form.querySelector('fieldset');
    const connection = form.querySelector('details');
    const status = $(feature + '-connection-status');
    const { choice, model, endpoint, apiKey, clearApiKey } = form.elements;
    let loading = false;
    let models = [];

    function updateManual() {
      const manual = choice.value === manualChoice;
      model.closest('label').hidden = !manual;
      model.disabled = !manual;
    }

    function renderChoices(selected) {
      const ids = new Set(models);
      if (selected && selected !== manualChoice) ids.add(selected);
      choice.replaceChildren(new Option('选择模型', ''), ...[...ids].map(id => new Option(id, id)), new Option('手动输入模型 ID', manualChoice));
      choice.value = selected;
      updateManual();
    }

    function apply(config) {
      form.dataset.revision = config.revision;
      endpoint.value = config.endpoint;
      apiKey.value = '';
      apiKey.placeholder = config.apiKeyConfigured ? '同地址留空保留' : '可选';
      clearApiKey.checked = false;
      model.value = '';
      connection.open = !config.endpoint;
      renderChoices(config.model);
      status.textContent = config.model ? '已保存' + label + '模型。' : '服务需支持 ' + capability + '。';
    }

    section.addEventListener('toggle', async () => {
      if (!section.open || !fields.disabled || loading) return;
      loading = true;
      status.textContent = '正在读取设置…';
      try {
        apply(await invoke(channel, { action: 'get', feature }));
        fields.disabled = false;
      } catch {
        status.textContent = '读取设置失败，请关闭并重新展开「视觉与语义模型」重试。';
      } finally {
        loading = false;
      }
    });

    function draft(data) {
      return { feature, endpoint: data.get('endpoint').trim(), apiKey: data.get('apiKey').trim(),
        clearApiKey: data.has('clearApiKey'), connectionRevision: form.dataset.revision };
    }

    choice.addEventListener('change', updateManual);
    endpoint.addEventListener('invalid', () => { connection.open = true; });
    endpoint.addEventListener('input', () => {
      models = [];
      model.value = '';
      renderChoices('');
      status.textContent = '地址已修改，请读取模型列表或手动输入模型 ID。';
    });
    click(feature + '-models', async () => {
      if (!endpoint.reportValidity()) return '请填写 API 基础地址。';
      const input = draft(new FormData(form));
      const result = await confirmed(channel, { action: 'list', ...input }, '向以下服务读取模型列表？\n' + input.endpoint);
      if (!result) return '已取消。';
      if (endpoint.value.trim() !== input.endpoint || apiKey.value.trim() !== input.apiKey || clearApiKey.checked !== input.clearApiKey) {
        return '服务连接已修改，请重新读取模型列表。';
      }
      models = result;
      renderChoices(choice.value);
      status.textContent = models.length ? '可选 ' + models.length + ' 个模型。' : '服务未列出模型，可以手动输入模型 ID。';
      return status.textContent;
    });
    submit(feature + '-connection', async (_form, data) => {
      const selected = data.get('choice');
      const input = { ...draft(data), model: (selected === manualChoice ? data.get('model') : selected).trim() };
      const saved = await confirmed(channel, { action: 'save', ...input }, '保存所选' + label + '模型？\n服务：' + input.endpoint + '\n模型：' + input.model);
      if (!saved) return '已取消。';
      if (endpoint.value.trim() !== input.endpoint) models = [];
      apply(saved);
      return '已保存' + label + '模型。';
    });
  }
}

function bindConnectionFeatures() {
  for (const [feature, label] of [['embedding', '嵌入'], ['vision', '视觉']]) {
    const channel = 'memos.' + feature;
    click(feature + '-load', async () => {
      const { port, model } = await invoke(channel, { action: 'get' });
      const form = $(feature + '-settings');
      form.elements.port.value = port || '';
      form.elements.model.value = model;
      return '已读取本机' + label + '设置。';
    });
    submit(feature + '-settings', async (_form, data) => {
      const port = Number(data.get('port'));
      const model = data.get('model').trim();
      if (!await confirmed(channel, { action: 'save', port, model }, '连接本机 127.0.0.1:' + port + ' 的「' + model + '」？')) return '已取消。';
      await bootstrap(); return '已保存本机' + label + '设置。';
    });
  }
  function applyRemote(config) {
    state.remote = config;
    const form = $('remote-settings'); form.hidden = false; form.reset();
    for (const key of ['enabled', 'memoryEnabled', 'hubEnabled']) form.elements[key].checked = config[key];
    for (const key of ['memoryUrl', 'hubUrl', 'memoryAuth']) form.elements[key].value = config[key];
    for (const prefix of ['memory', 'hub']) form.elements[prefix + 'Token'].placeholder = config[prefix + 'TokenConfigured'] ? '已配置，留空保留' : '未配置';
    $('remote-controls').hidden = !config.enabled;
    $('rest-actions').hidden = !config.memoryEnabled;
    $('hub-actions').hidden = !config.hubEnabled;
  }
  function showRemote(value) {
    const box = $('remote-result'); box.hidden = false; box.textContent = JSON.stringify(value, null, 2);
  }
  click('remote-load', async () => { applyRemote(await invoke('memos.remoteSettings', { action: 'get' })); return '已读取远程连接设置。'; });
  submit('remote-settings', async (form, data) => {
    const next = Object.fromEntries(data);
    for (const key of ['enabled', 'memoryEnabled', 'hubEnabled', 'clearMemoryToken', 'clearHubToken']) next[key] = form.elements[key].checked;
    const result = await confirmed('memos.remoteSettings', { ...next, action: 'save', remoteRevision: state.remote.revision },
      next.enabled ? '保存远程地址和令牌，并允许显式 REST 或 Hub 操作？' : '保存配置并关闭此安装的远程操作？');
    if (!result) return '已取消。';
    await bootstrap(); applyRemote(result); $('remote-result').hidden = true; return '已保存连接设置。';
  });
  submit('rest-operation', async (_form, data) => {
    const { action, library, kind, page, text, memoryId, userId, cubeId } = Object.fromEntries(data);
    const config = state.remote;
    const target = config.memoryUrl + '\n用户 ' + userId + (action === 'scheduler_status' ? (memoryId ? '\n任务 ' + memoryId : '') : '\nCube ' + cubeId);
    let contentToSend = text;
    if (action === 'push') contentToSend = (await memory('get', { library, memoryId })).memory.text;
    const transferPreview = action === 'push' ? '\n将发送此记忆：\n' + contentToSend : action === 'delete' ? '\n将删除远程记录 ' + memoryId : action === 'create_cube' ? '\n将创建原生 Cube「' + text.trim() + '」。' : action === 'scheduler_status' ? '\n读取该用户的调度状态。' : '';
    const mixedPreview = action === 'mixed_search' ? '\n将发送查询：\n' + text + '\n检索包含文本、偏好、工具与技能。若整类为空，会向同一服务和 Cube 再发送一次查询，快速补查空缺类别。' : '';
    const result = await confirmed('memos.remote', { action, library, kind, page: Number(page), text: contentToSend, memoryId,
      userId, cubeId, remoteRevision: config.revision }, '向以下 MemOS REST 服务执行所选操作？\n' + target + transferPreview + mixedPreview);
    if (!result) return '已取消。';
    const { content, ...visible } = result;
    showRemote(visible);
    if (action === 'scheduler_status' && visible.queueUnavailable) return `已读取任务状态。远程队列明细不可用（HTTP ${visible.queueUnavailable.httpStatus}）。`;
    if (action === 'mixed_search' && visible.supplement) {
      if (visible.supplement.httpStatus) return `已读取混合检索结果。快速补查不可用（HTTP ${visible.supplement.httpStatus}）。`;
      return '已完成混合检索与快速补查。结果标明各条记录的检索模式。';
    }
    if (action !== 'pull' || !result.memories.length) return 'REST 操作已完成。';
    const preview = await memory('preview_snapshot', { library, content });
    if (preview.conflicts) throw new Error('迁移记录与本地库冲突，未写入。');
    if (!preview.added) return '选定页面已导入。';
    const imported = await confirmed('memos.memory', { action: 'import_snapshot', library, content },
      '将预览的 ' + preview.added + ' 条远程记忆写入当前范围的「' + library + '」？');
    if (!imported) return '已取消写入本地库。';
    showRemote({ page: visible.page, nextPage: visible.nextPage, imported });
    return '已迁移选定的一页。';
  });
  submit('hub-operation', async (_form, data) => {
    const { action, skillId } = Object.fromEntries(data);
    const config = state.remote;
    if (action === 'admin_snapshot') {
      const snapshot = await confirmed('memos.hub', { remoteRevision: config.revision, action }, '读取此 Hub 的成员申请与用户列表？\n' + config.hubUrl + '\n只读请求。');
      if (!snapshot) return '已取消。';
      showRemote(snapshot); return '已读取 Hub 成员列表。';
    }
    if (['admin_approve', 'admin_reject', 'admin_remove'].includes(action)) {
      const operation = action.slice('admin_'.length);
      const preview = await confirmed('memos.hub', { remoteRevision: config.revision, action: 'admin_review', operation, userId: skillId },
        '从此 Hub 读取成员状态？\nHub ' + config.hubUrl + '\n成员 ID ' + skillId);
      if (!preview) return '已取消。';
      const { reviewToken, user, ...shown } = preview; showRemote({ ...shown, user });
      const consequence = operation === 'approve' ? '批准并生成新的成员访问令牌（令牌仅在本次结果中显示）' : operation === 'reject' ? '拒绝此申请' : '移除此成员并删除 Hub 上该成员的共享记忆与技能';
      const applied = await confirmed('memos.hub', { remoteRevision: config.revision, action, userId: user.id, reviewToken },
        consequence + '？\nHub ' + config.hubUrl + '\n成员 ' + user.name + ' (' + user.id + ')');
      if (!applied) return '已取消，未提交成员变更。';
      showRemote(applied);
      return operation === 'approve' ? '已批准。新成员令牌仅显示在本次结果中，请立即安全交付。' : operation === 'reject' ? '已拒绝申请。' : '已移除成员及其 Hub 共享内容。';
    }
    if (['policy_publish', 'policy_unpublish', 'world_model_publish', 'world_model_unpublish'].includes(action)) {
      const kind = action.startsWith('policy_') ? 'policy' : 'world_model';
      const operation = action.endsWith('_unpublish') ? 'unpublish' : 'publish';
      const label = kind === 'policy' ? '策略' : '世界模型';
      const input = { remoteRevision: config.revision, kind, id: skillId };
      const preview = await confirmed('memos.hub', { ...input, action: 'memory_preview', operation },
        '连接 Hub 并检查'+label+'的操作范围？\n'+config.hubUrl+'\n条目 ID '+skillId);
      if (!preview) return '已取消。';
      const { reviewToken, ...visible } = preview;
      showRemote(visible);
      const message = operation === 'publish'
        ? '确认公开发布此'+label+'？请先检查以下正文中是否有私人内容。\n'+preview.endpoint+'\n'+preview.content.memory.content
        : '从此 Hub 撤回该'+label+'？\n'+preview.endpoint+'\n条目 ID '+skillId;
      const result = await confirmed('memos.hub', { ...input, action: 'memory_'+operation, reviewToken }, message);
      if (!result) return '已取消。';
      showRemote(result);
      return result.verified ? 'Hub 操作已确认并回读。' : result.warning;
    }
    const input = { remoteRevision: config.revision, ...(action === 'pull' ? { hubSkillId: skillId } : { skillId }) };
    const initial = { status: 'status', list: 'list', pull: 'get', publish: 'preview_publish', unpublish: 'unpublish' }[action];
    const connectionMessage = action === 'unpublish' ? '确认从此 Hub 撤回本地技能「' + skillId + '」的发布？\n' : '连接到此 Hub 执行所选操作？\n';
    const result = await confirmed('memos.hub', { ...input, action: initial }, connectionMessage + config.hubUrl);
    if (!result) return '已取消。';
    const { reviewToken, ...visible } = result;
    showRemote(visible);
    if (!reviewToken) return 'Hub 操作已完成。';
    const message = action === 'publish' ? '确认公开发布下列已检查的技能内容？\n' + JSON.stringify(result.content, null, 2) :
      '确认将以下外部技能存入本地待审候选？\n' + result.name + '\n' + result.invocationGuide;
    const applied = await confirmed('memos.hub', { ...input, action, reviewToken }, message);
    if (!applied) return '已取消。';
    showRemote(applied); return action === 'publish' ? 'Hub 已接受发布。' : '已保存为本地候选技能。';
  });
}
