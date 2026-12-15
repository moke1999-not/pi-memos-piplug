function bindDiagnostics({ invoke, confirmAction, state, make }) {
  const root = document.getElementById('skill-diagnostics');
  const views = { diagnostics: '学习概览', episodes: '任务时间线', policies: '策略', world_models: '世界模型', retrieval_debug: '检索调试', embedding: '技能向量维护', events: '实时事件', ordinary: '普通库召回' };
  const names = { sessions: '会话', episodes: '任务', traces: '轨迹', policies: '策略', worldModels: '世界模型', skills: '技能', candidates: '策略候选', skillTrials: '技能试用', feedback: '反馈', apiLogs: '事件', support: '支持证据', gain: '收益', eta: '可靠度 η', trialsAttempted: '已试用', trialsPassed: '通过试用', rTask: '任务奖励', rHuman: '人工／模型评分', episodeRTask: '所属任务奖励', alpha: '证据质量 α', value: '轨迹价值', priority: '优先级', confidence: '置信度', minSupport: '最少支持证据', minGain: '最小收益', candidateTrials: '候选试用次数', minEtaForRetrieval: '召回可靠度门槛', archiveEta: '归档可靠度门槛', feedbackWindowSec: '反馈窗口（秒）', minExchangesForCompletion: '最少对话轮次', minContentCharsForCompletion: '最少内容字符', scoredEpisodes: '已有奖励的任务', scoredTraces: '已有评分的轨迹', positiveValueTraces: '正价值轨迹', captured_traces: '轨迹证据', scored_episodes: '任务奖励', active_policies: '活跃策略', active: '启用', candidate: '候选', archived: '归档', open: '进行中', closed: '已结束', pending: '待定', pass: '通过', fail: '失败', blocked: '未满足', unknown: '未知', ok: '成功', error: '失败', totalSlots: '向量槽位', ready: '有效向量', missing: '缺失向量', dimMismatch: '维度不符', needsRepair: '需要修复', processed: '已处理', updated: '已更新', failed: '失败数', remaining: '剩余', endpoint: '嵌入服务地址', provider: '服务类型', model: '嵌入模型', apiKeyConfigured: '密钥已配置', status: '作业状态', progress: '进度', offset: '重建偏移量' };
  const reasons = { no_captured_traces: '尚无已记录轨迹，请先完成一个正常任务。', no_persisted_task_rewards: '已有轨迹，但尚无持久化任务奖励；可能仍在等待复盘。', no_induced_policies: '已有任务证据，尚未归纳出策略。', 'skills_exist; inspect candidate trials and eta': '已有技能，请检查候选试用次数与可靠度。', 'inspect_policy_gates; exact_pipeline_state_unknown': '请检查下方策略门槛；未记录的后台状态仍未知。', scope_missing: '当前用户／项目尚无技能数据库，诊断不会创建它。', skill_state_unknown: '当前数据库未提供可确认的技能状态。', policy_not_active: '策略尚未启用', support_below_threshold: '支持证据不足', gain_below_threshold: '收益低于门槛', no_success_anchor: '没有可用的成功证据锚点', needs_candidate_trials: '候选试用次数不足', eta_below_promotion_threshold: '可靠度未达到启用门槛', skill_archived: '技能已归档', support_threshold_unknown: '支持证据门槛未知', gain_threshold_unknown: '收益门槛未知', trial_requirement_unknown: '试用门槛未知', eta_threshold_unknown: '可靠度门槛未知', literal_substring_match: '本地字面匹配' };
  const node = (tag, text, cls) => { const n = make(tag, text); if (cls) n.className = cls; return n; };
  const title = node('h3', '学习诊断');
  const intro = node('p', '浏览诊断不调用模型。策略与世界模型可单独打开治理表单；修改必须再次确认。', 'meta');
  const tabs = node('div', null, 'diag-tabs'); tabs.setAttribute('role', 'group'); tabs.setAttribute('aria-label', '学习诊断视图');
  const toolbar = node('div', null, 'actions');
  const refresh = node('button', '刷新诊断'); refresh.type = 'button'; refresh.id = 'diag-refresh';
  const pause = node('button', '暂停实时事件'); pause.type = 'button'; pause.id = 'diag-pause'; pause.hidden = true;
  const status = node('p', '选择一个诊断视图，读取当前用户／项目数据。', 'meta'); status.id = 'diag-status'; status.setAttribute('role', 'status');
  const body = node('div', null, 'diag-body'); body.id = 'diag-body';
  const detail = node('div', null, 'diag-detail'); detail.id = 'diag-detail'; detail.hidden = true;
  const pager = node('div', null, 'actions diag-pager'); pager.hidden = true;
  const previous = node('button', '上一页'), next = node('button', '下一页'), pageLabel = node('span');
  previous.type = next.type = 'button'; previous.id = 'diag-previous'; next.id = 'diag-next'; pageLabel.id = 'diag-page';
  pager.append(previous, pageLabel, next); toolbar.append(refresh, pause);
  root.append(title, intro, tabs, toolbar, status, body, pager, detail);
  root.classList.add('diagnostics');
  let mode = 'diagnostics', page = 1, epoch = 0, busy = false, live = false, timer, cursor = 0, events = [], episodeId, total = 0, hasMore = false, stopped = false, embeddingJobId;
  const label = key => names[key] || key;
  const value = val => val === null || val === undefined ? '未知／未记录' : typeof val === 'number' ? Number.isInteger(val) ? String(val) : val.toFixed(4) : typeof val === 'boolean' ? val ? '是' : '否' : typeof val === 'object' ? JSON.stringify(val) : String(val);
  const reason = code => reasons[code] || (/unknown|unavailable/.test(code || '') ? '部分证据／门槛未记录：' + code : code || '未记录具体原因');
  const time = ts => typeof ts === 'number' && Number.isFinite(ts) ? new Date(ts).toLocaleString() : '时间未记录';
  const visible = () => !document.hidden && !document.getElementById('skills').hidden;
  const identity = () => JSON.stringify([state.sessionId, state.revision]);
  const message = (text, failed = false) => { status.textContent = text; status.dataset.error = String(failed); };
  function stopTimer() { clearTimeout(timer); timer = undefined; }
  function controls() {
    const locked = busy || state.busy;
    for (const tab of tabs.children) { tab.disabled = locked; tab.setAttribute('aria-pressed', String(tab.dataset.diag === mode)); }
    refresh.disabled = locked;
    previous.disabled = locked || page <= 1; next.disabled = locked || !hasMore;
    pause.hidden = mode !== 'events'; pause.disabled = busy; pause.textContent = live ? '暂停实时事件' : '继续实时事件'; pause.setAttribute('aria-pressed', String(live));
    root.setAttribute('aria-busy', String(busy));
    for (const control of detail.querySelectorAll('button, input, textarea, select')) control.disabled = locked;
  }
  function button(text, run, id) {
    const b = node('button', text); b.type = 'button'; if (id) b.id = id;
    b.addEventListener('click', () => { if (!busy && !state.busy) void run(); }); return b;
  }
  function fields(container, input) {
    const dl = node('dl', null, 'status diag-fields');
    for (const [key, val] of Object.entries(input || {})) { const row = node('div'); row.append(node('dt', label(key)), node('dd', value(val))); dl.append(row); }
    container.append(dl);
  }
  function empty(text) { body.append(node('p', text, 'diag-empty')); }
  function raw(container, input, caption = '完整已记录字段') {
    const disclosure = node('details'); disclosure.append(node('summary', caption), node('pre', JSON.stringify(input, null, 2))); container.append(disclosure);
  }
  function scoreFields(container, item) {
    const scores = Object.fromEntries(['rTask', 'episodeRTask', 'rHuman', 'alpha', 'value', 'priority', 'confidence', 'support', 'gain', 'eta', 'trialsAttempted', 'trialsPassed'].filter(k => Object.hasOwn(item, k)).map(k => [k, item[k]]));
    if (Object.keys(scores).length) fields(container, scores);
  }
  function reasonList(container, list) {
    if (!Array.isArray(list) || !list.length) return;
    const ul = node('ul', null, 'diag-reasons'); for (const r of list) ul.append(node('li', reason(r))); container.append(ul);
  }
  function overview(result) {
    if (result.status === 'scope_missing') { empty(reason('scope_missing')); return; }
    body.append(node('h4', '为什么还没有生成／启用技能？'), node('p', reason(result.generation?.reason)));
    const table = node('table', null, 'diag-table'); table.setAttribute('aria-label', '学习证据门槛');
    const head = node('thead'), header = node('tr'); for (const text of ['证据', '当前', '门槛', '判断']) { const th = node('th', text); th.scope = 'col'; header.append(th); } head.append(header); table.append(head);
    const rows = node('tbody');
    for (const gate of result.generation?.gates || []) { const row = node('tr'); for (const v of [label(gate.key), value(gate.actual), value(gate.threshold), label(gate.status)]) row.append(node('td', v)); rows.append(row); }
    table.append(rows); body.append(table);
    body.append(node('p', '以上为已保存证据，不证明后台队列、模型可用性或草稿验证已完成。未记录状态仍是未知。', 'meta'));
    const counts = Object.fromEntries(Object.entries(result.counts || {}).filter(([, v]) => typeof v !== 'object' || v === null));
    body.append(node('h4', '当前范围数据')); fields(body, counts);
    body.append(node('h4', '奖励证据')); fields(body, result.rewards);
    body.append(node('h4', '实际学习配置'));
    const thresholds = result.thresholds;
    body.append(node('p', thresholds?.known ? '来源：' + ({ configured: '已保存配置', defaults: '引擎默认配置', provided: '提供的配置' }[thresholds.source] || thresholds.source) : '配置不可用，门槛未知。', 'meta'));
    fields(body, thresholds?.algorithm?.skill || {});
    raw(body, thresholds?.algorithm || {}, '查看奖励、检索权重和其他实际阈值');
    const policies = result.generation?.policies?.items || [], skills = result.generation?.skills?.items || [];
    if (policies.length || skills.length) {
      body.append(node('h4', '策略与候选阻碍'));
      const ul = node('ul', null, 'items');
      for (const item of [...policies, ...skills]) { const li = node('li'); li.append(node('strong', item.title || item.name || item.id)); scoreFields(li, item); reasonList(li, item.reasons); if (!item.reasons?.length) li.append(node('p', '已检查门槛无已知阻碍；完整草稿验证状态未知。', 'meta')); ul.append(li); }
      body.append(ul);
    }
  }
  function displayDetail(item, kind) {
    detail.hidden = false; detail.replaceChildren(node('h4', item.title || item.name || item.id || '记录详情'));
    scoreFields(detail, item); reasonList(detail, item.reasons);
    for (const [key, caption] of [['trigger', '触发条件'], ['procedure', '执行方法'], ['verification', '验证'], ['boundary', '边界'], ['body', '世界模型正文'], ['summary', '摘要'], ['userText', '用户输入'], ['agentText', '助手结果'], ['reflection', '复盘']]) {
      if (typeof item[key] === 'string' && item[key]) detail.append(node('h5', caption), node('p', item[key], 'diag-prose'));
    }
    if (item.toolCalls?.length) raw(detail, item.toolCalls, '工具输入、结果与错误');
    if (item.structure) raw(detail, item.structure, '环境、推理与约束结构');
    if (item.sourceEpisodes?.length) { const links = node('div', null, 'actions'); item.sourceEpisodes.slice(0, 12).forEach(id => links.append(button('任务 ' + id, () => select('timeline', id)))); detail.append(links); }
    raw(detail, item); detail.scrollIntoView?.({ block: 'nearest' });
    if (['policy', 'world_model'].includes(kind)) detail.append(button('管理此记录', () => manage(item.id, kind), 'diag-manage'));
  }
  async function inspect(id, kind) {
    const token = epoch, session = identity(); busy = true; controls(); message('正在读取记录详情…');
    try { const item = await invoke('memos.skills', { action: 'inspect', id, kind }); if (token !== epoch || session !== identity() || !visible()) return; displayDetail(item, kind); message('已读取现有记录，未调用模型。'); }
    catch (error) { if (token === epoch) message(error.message || '详情读取失败，请刷新。', true); }
    finally { if (token === epoch) { busy = false; controls(); } }
  }
  const recoveryLabels = { dirty: '评分失效', interrupted: '已中断', unscored: '未评分', running: '正在恢复', scored: '已评分', failed: '失败', unfinished: '尚未结束', skipped: '引擎主动跳过', active_task: '任务仍活跃', lightweight: '轻量学习', no_evidence: '无可恢复轨迹' };
  async function reviewRecovery(id) {
    const token = epoch, session = identity();
    const current = () => token === epoch && session === identity() && visible();
    busy = true; controls(); message('正在读取任务恢复状态…');
    try {
      const result = await invoke('memos.skills', { action: 'recovery_review', episodeId: id });
      if (!current()) return;
      detail.replaceChildren(node('h4', '审阅任务恢复'), node('p', '任务 ' + id, 'meta'));
      detail.hidden = false;
      fields(detail, { '状态': recoveryLabels[result.state] || result.state, '轨迹数': result.traceCount, '已有任务奖励': result.rTask, '最近恢复': recoveryLabels[result.lastAttempt?.status] || null });
      if (!result.canRecover || !result.connection) {
        if (result.canRecover) detail.append(node('p', '无法安全确认恢复所用的模型连接。请配置专用学习服务，或使用支持连接审阅的新版 PI-Desktop；跟随模式仅支持可审阅的连接。', 'meta'));
        message('恢复状态已读取。');
        return;
      }
      const recipients = result.connection.models.map(model => [model.purpose, model.model, model.endpoint].join(' · '));
      detail.append(node('p', '恢复对当前用户／项目的这一个任务运行。学习流程可能发送原任务文字、工具记录及相关学习证据。', 'meta'));
      const list = node('ul', null, 'items');
      recipients.forEach(text => list.append(node('li', text))); detail.append(list);
      if (result.connection.expiresAt) detail.append(node('p', '连接预览有效至 ' + time(result.connection.expiresAt) + '；切换会话或修改连接后，请重新审阅。', 'meta'));
      const run = button('确认恢复此任务', async () => {
        busy = true; controls();
        try {
          const accepted = await confirmAction(['恢复任务 ' + id + '？', '范围：当前用户／项目，' + result.traceCount + ' 条已保存轨迹及相关学习证据。', ...recipients, '此操作可能产生模型费用。'].join('\n'));
          if (!current()) return;
          if (!accepted) { message('已取消恢复。'); return; }
          message('正在恢复此任务…');
          const { jobId } = await invoke('memos.skills', { action: 'recovery_run', episodeId: id, confirmed: true, recordRevision: result.revision, connectionRevision: result.connection.revision });
          let job;
          do {
            await new Promise(resolve => setTimeout(resolve, 1000));
            if (!current()) return;
            job = await invoke('memos.modelResult', { id: jobId });
          } while (job.state === 'pending');
          if (!current()) return;
          if (job.state !== 'completed') throw new Error(job.message || '恢复作业未完成。');
          const recovered = job.result;
          detail.replaceChildren(node('h4', '恢复结果'), node('p', recoveryLabels[recovered.lastAttempt?.status] || '请刷新任务状态。'));
          scoreFields(detail, recovered);
          message('已记录本次恢复结果。', recovered.lastAttempt?.status === 'failed');
        } catch (error) { if (current()) message(error.message || '恢复结果未知，请重新读取任务状态。', true); }
        finally { if (current()) { busy = false; controls(); } }
      }, 'diag-recovery-run');
      detail.append(run);
      message('请审阅任务、范围和模型连接。');
    } catch (error) { if (current()) message(error.message || '无法读取恢复状态。', true); }
    finally { if (current()) { busy = false; controls(); detail.querySelector('#diag-recovery-run')?.focus(); } }
  }
  async function manage(id, kind) {
    const token = epoch, session = identity(); busy = true; controls(); message('正在读取可编辑原文与记录修订…');
    try {
      const snapshot = await invoke('memos.skills', { action: 'govern', operation: 'read', id, kind });
      if (token !== epoch || session !== identity() || !visible()) return;
      const record = snapshot.record;
      const form = node('form'); form.id = 'diag-govern-form';
      detail.replaceChildren(node('h4', '管理' + (kind === 'policy' ? '策略' : '世界模型')), node('p', '当前用户／项目 · ' + id, 'meta'));
      detail.append(node('p', '此处是可编辑原文。正文修改会使旧向量失效；历史来源和试用证据保留。不会自动调用模型重建向量。', 'meta'));
      const formFields = kind === 'policy' ? { title: '标题', trigger: '触发条件', procedure: '执行方法', verification: '验证', boundary: '边界' } : { title: '标题', body: '世界模型正文' };
      for (const [key, caption] of Object.entries(formFields)) {
        const label = node('label', caption), input = node(key === 'title' ? 'input' : 'textarea');
        input.name = key; input.id = 'diag-edit-' + key; input.value = record[key] ?? ''; input.maxLength = key === 'title' ? 1000 : 48000;
        if (key === 'title') input.required = true; else input.rows = 4;
        label.htmlFor = input.id; label.append(input); form.append(label);
      }
      const statusLabel = node('label', '生命周期状态'), select = node('select'); select.name = 'status'; select.id = 'diag-edit-status'; statusLabel.htmlFor = select.id;
      for (const status of kind === 'policy' ? ['candidate', 'active', 'archived'] : ['active', 'archived']) { const option = node('option', label(status)); option.value = status; select.append(option); }
      select.value = record.status; statusLabel.append(select); form.append(statusLabel);
      const actions = node('div', null, 'actions'), save = node('button', '确认保存修改'), cancel = button('取消编辑', () => inspect(id, kind)); save.type = 'submit'; save.className = 'primary'; actions.append(save, cancel); form.append(actions);
      const sharing = node('fieldset'), legend = node('legend', '本地共享标记'); sharing.append(legend, node('p', '仅更新上游记录的共享元数据，不发送正文、不创建网络授权，也不等于远端发布或撤回。', 'meta'));
      const shareLabel = node('label', '共享范围'), share = node('select'); share.id = 'diag-edit-share'; shareLabel.htmlFor = share.id;
      for (const [key, caption] of [['', '无共享标记'], ['private', '私有'], ['public', '公开标记（不开放服务）'], ['hub', 'Hub 标记（不自动上传）']]) { const option = node('option', caption); option.value = key; share.append(option); }
      share.value = record.share?.scope ?? ''; shareLabel.append(share);
      const targetLabel = node('label', 'Hub 目标 ID'), target = node('input'); target.id = 'diag-edit-share-target'; target.maxLength = 180; target.value = record.share?.target ?? ''; targetLabel.htmlFor = target.id; targetLabel.append(target);
      const error = node('p', '', 'diag-error'); error.setAttribute('role', 'alert'); error.id = 'diag-govern-error';
      async function mutate(operation, values, caption) {
        if (busy || state.busy || token !== epoch || session !== identity() || !visible()) return;
        const identityAtOpen = session; busy = true; controls(); error.textContent = ''; message('等待确认' + caption + '…');
        try {
          const accepted = await confirmAction(`${caption}「${record.title}」？\n记录 ${id}\n当前用户／项目范围。不会自动调用模型或发送到远端。`);
          if (token !== epoch || identityAtOpen !== identity() || !visible()) return;
          if (!accepted) { message('已取消，未修改记录。'); return; }
          const result = await invoke('memos.skills', { action: 'govern', id, kind, operation, recordRevision: snapshot.revision, ...values, confirmed: true });
          if (token !== epoch || identityAtOpen !== identity() || !visible()) return;
          if (operation === 'delete') { detail.replaceChildren(node('p', '记录已删除；其他层的历史来源证据未级联删除。')); message('删除完成，请刷新列表。'); }
          else { message('修改已保存，正在重新读取…'); busy = false; await manage(id, kind); }
        } catch (failure) { if (token === epoch) { error.textContent = failure.message || '修改失败；请重新打开记录。'; message('未确认修改成功；请检查错误并重新读取。', true); } }
        finally { if (token === epoch) { busy = false; controls(); } }
      }
      const shareSave = button('确认修改共享标记', () => {
        const scope = share.value || null, hubTarget = target.value.trim();
        if (scope === 'hub' && !/^[\w:-]{1,180}$/.test(hubTarget)) { error.textContent = '请填写有效的 Hub 目标 ID。'; target.focus(); return; }
        return mutate('share', { share: { scope, ...(scope === 'hub' ? { target: hubTarget } : {}) } }, '修改本地共享标记');
      });
      sharing.append(shareLabel, targetLabel, shareSave);
      const remove = button('删除此记录', () => mutate('delete', {}, '永久删除此记录（不级联删除历史来源）')); remove.className = 'danger'; remove.id = 'diag-delete';
      detail.append(form, sharing, remove, error); detail.hidden = false;
      form.addEventListener('submit', event => {
        event.preventDefault();
        if (busy || state.busy || !form.reportValidity()) return;
        const values = Object.fromEntries(new FormData(form));
        const patch = Object.fromEntries(Object.entries(values).filter(([key, value]) => value !== (record[key] ?? '')));
        if (!Object.keys(patch).length) { message('内容没有变化，无需保存。'); return; }
        void mutate('update', { patch }, '保存正文与状态修改');
      });
      message('已载入可编辑原文；修改尚未提交。');
      form.querySelector('input').focus();
    } catch (error) { if (token === epoch) message(error.message || '无法打开治理表单，请检查引擎与范围。', true); }
    finally { if (token === epoch) { busy = false; controls(); } }
  }
  function list(result) {
    const entries = result.items || [];
    if (!entries.length) { empty(result.status === 'scope_missing' ? reason('scope_missing') : '当前范围没有这类已记录数据。完成任务后可在此刷新；不会为浏览而创建数据。'); return; }
    const ul = node(mode === 'timeline' ? 'ol' : 'ul', null, 'items diag-list'); if (mode === 'timeline') ul.start = (page - 1) * 20 + 1;
    for (const item of entries) {
      const li = node('li'); li.dataset.recordId = item.id || item.refId || '';
      if (mode === 'episodes') {
        li.append(node('strong', item.preview || item.id), node('p', time(item.startedAt) + ' · ' + label(item.status) + ' · ' + value(item.traceCount) + ' 步', 'meta'));
        scoreFields(li, item); if (item.rewardReason) li.append(node('p', '奖励处理：' + item.rewardReason, 'meta'));
        li.append(button('查看完整时间线', () => select('timeline', item.id)));
        if (item.lastRecovery) li.append(node('p', '最近恢复：' + recoveryLabels[item.lastRecovery.status], 'meta'));
        if (item.traceCount && !item.rewardSkipped && (!item.rewardKnown || item.rewardDirty || item.status === 'open' || item.lastRecovery)) {
          li.append(button('审阅任务恢复', () => reviewRecovery(item.id)));
        }
      } else if (mode === 'timeline') {
        li.append(node('strong', (item.roles || [item.role || '轨迹']).map(role => ({ user: '用户', assistant: '助手', tool: '工具' }[role] || role)).join(' / ')), node('small', ' · ' + time(item.ts) + ' · ' + item.id));
        li.append(node('p', item.summary || item.agentText || item.userText || '无文字摘要', 'diag-prose')); scoreFields(li, item);
        if (item.errorSignatures?.length) li.append(node('p', '错误：' + item.errorSignatures.join('；'), 'diag-error'));
        li.append(button('展开步骤详情', () => inspect(item.id, 'trace')));
      } else if (mode === 'retrieval_debug') {
        if (result.mode === 'lexical') { li.append(node('strong', item.refId), node('p', reason(item.reason)), node('p', item.snippet || '')); }
        else {
          li.append(node('strong', item.query || '查询未记录'), node('p', time(item.ts) + ' · ' + value(item.durationMs) + ' ms', 'meta'));
          const groups = [['candidates', '候选'], ['filtered', '保留'], ['droppedByLlm', '模型过滤']];
          for (const [key, caption] of groups) if (item[key]?.length) {
            const dl = node('div'); dl.append(node('h5', caption));
            for (const hit of item[key]) dl.append(node('p', '#' + value(hit.rank) + ' ' + (hit.refKind || '') + ' ' + (hit.refId || 'ID 未记录') + ' · 分数 ' + value(hit.score) + ' · ' + (hit.reasonKnown ? hit.reason : '原因未知／未保存')));
            li.append(dl);
          }
          if (!groups.some(([key]) => item[key]?.length)) li.append(node('p', '日志未保存候选明细，无法还原完整召回原因。', 'meta'));
          raw(li, item.stats || {}, '检索阶段统计');
        }
      } else {
        li.append(node('strong', item.title || item.name || item.id), node('p', item.trigger || item.body || item.procedure || '', 'diag-prose'));
        scoreFields(li, item); reasonList(li, item.reasons);
        li.append(button('详情', () => inspect(item.id, mode === 'policies' ? 'policy' : 'world_model')));
      }
      ul.append(li);
    }
    body.append(ul);
  }
  function renderEvents(result) {
    const seen = new Set(events.map(item => item.id));
    events.push(...(result.items || []).filter(item => !seen.has(item.id))); events = events.slice(-100);
    cursor = result.nextCursor?.sinceId ?? cursor;
    body.replaceChildren(node('p', '按事件 ID 增量读取，界面最多保留最近 100 条。暂停或离开技能页后不继续请求。', 'meta'));
    if (!events.length) { empty('尚无已记录事件。'); return; }
    const ul = node('ul', null, 'items diag-events');
    for (const item of [...events].reverse()) {
      const li = node('li'); li.append(node('strong', '#' + item.id + ' · ' + item.op), node('p', time(item.ts) + ' · ' + label(item.status) + ' · ' + value(item.durationMs) + ' ms', 'meta'));
      if (item.phase || item.model) li.append(node('p', [item.phase, item.provider, item.model].filter(Boolean).join(' · ')));
      if (item.error || item.message) li.append(node('p', item.error || item.message, 'diag-error'));
      ul.append(li);
    }
    body.append(ul);
  }
  function ordinary(result) {
    body.append(node('h4', '普通库自动召回'), node('p', result.enabled ? '自动召回已开启；仅使用本地索引。' : '自动召回关闭，可在概览中明确开启。'));
    const index = result.index || {}; fields(body, { '数据库版本': index.version, '全文索引就绪': index.ready, '有效记录': index.active, '全文索引条目': index.indexed, '已缓存资料向量': index.vectors });
    if (!result.recall) { empty('当前会话尚无可显示的自动召回快照。开启后开始一个新回合，再来查看。'); return; }
    body.append(node('p', '最近回合：' + result.recall.turnId + ' · ' + time(result.recall.at), 'meta'));
    const ul = node('ul', null, 'items');
    for (const item of result.recall.records || []) { const li = node('li'); li.append(node('strong', (item.library || 'default') + ' / ' + item.kind + ' / ' + item.memoryId), node('p', item.reason || '本地全文匹配', 'meta'), node('p', item.text, 'diag-prose')); ul.append(li); }
    body.append(ul);
  }
  function schedule(delay = 2000) {
    stopTimer(); if (stopped || !live || !['events', 'embedding'].includes(mode) || !visible()) return;
    timer = setTimeout(() => { if (!busy && !state.busy) void load(true); else schedule(); }, delay);
  }
  function renderEmbedding(result) {
    body.append(node('h4', '技能库向量维护'), node('p', '仅作用于当前用户／项目技能数据库。每个完整 rebuild 批次最多 32 项；上游 repair 单次最多 500 项且无 offset。嵌入服务会收到技能轨迹、策略、世界模型和技能正文；此功能不调用聊天模型。', 'meta'));
    if (!result.available || !result.stats) { empty('该用户／项目技能 scope 尚无已初始化核心。检查为只读；完成一次受控技能学习回合后可在此查看向量统计。不会为查看而创建或迁移数据库。'); return; }
    const { provider, model, endpoint, apiKeyConfigured } = result.model;
    fields(body, { provider, model, endpoint, apiKeyConfigured });
    const { byKind, ...totals } = result.stats;
    fields(body, totals);
    for (const [kind, stats] of Object.entries(byKind || {})) {
      body.append(node('h5', ({ trace: '轨迹', policy: '策略', world_model: '世界模型', skill: '技能' }[kind] || kind))); fields(body, stats);
    }
    const job = result.job, activeJob = ['queued', 'running'].includes(job?.status);
    const actions = node('div', null, 'actions');
    for (const [mode, caption] of [['repair', '修复缺失／失效向量'], ['rebuild', '完整重建技能向量']]) {
      const run = button(caption, async () => {
        if (busy || state.busy || !result.revision || !visible()) return;
        const session = identity();
        const disclosure = `服务：${result.model.endpoint}\n提供方／模型：${result.model.provider} / ${result.model.model}\n当前用户／项目技能范围。操作会发送技能正文至该嵌入服务。`;
        if (!await confirmAction(`确认${caption}？\n${disclosure}`)) { message('已取消，没有提交嵌入请求。'); return; }
        if (session !== identity() || !visible()) { message('会话或视图已改变，没有提交作业。', true); return; }
        busy = true; controls(); message('正在提交技能向量维护…');
        try { const started = await invoke('memos.skills', { action: 'embedding_start', mode, embeddingRevision: result.revision, confirmed: true }); embeddingJobId = started.id; live = true; message('维护作业已启动：' + started.id); }
        catch (error) { message(error.message || '启动技能向量维护失败。', true); }
        finally { busy = false; controls(); if (live) schedule(10); }
      });
      run.disabled = activeJob || (mode === 'repair' && result.stats.needsRepair > 500);
      actions.append(run);
    }
    body.append(actions);
    if (result.stats.needsRepair > 500) body.append(node('p', '当前失效项超过 500；上游 repair 无 offset，本操作将安全拒绝。请使用完整 rebuild。', 'diag-error'));
    if (!job) return;
    body.append(node('h4', '当前维护作业'), node('p', job.id + ' · ' + label(job.mode) + ' · ' + label(job.status)), node('p', job.progress || '', 'meta'));
    fields(body, { processed: job.processed, updated: job.updated, failed: job.failed, remaining: job.remaining, offset: job.offset });
    if (activeJob) body.append(button('停止此维护作业', async () => {
      const session = identity();
      if (!await confirmAction('请求停止当前技能向量维护？当前嵌入批次结束后停止；已提交嵌入请求无法撤回。\n作业：' + job.id + '\n当前用户／项目范围。')) return;
      if (session !== identity() || !visible()) return;
      busy = true; controls();
      try { await invoke('memos.skills', { action: 'embedding_cancel', jobId: job.id, confirmed: true }); message('已请求停止；等待当前批次结束。'); }
      catch (error) { message(error.message || '无法取消维护作业。', true); }
      finally { busy = false; controls(); await load(true); }
    }, 'diag-embedding-cancel'));
  }
  async function loadEmbedding(poll = false) {
    if (stopped || busy || state.busy || !visible()) return;
    const token = epoch, session = identity(); busy = true; controls();
    if (!poll) { message('正在读取技能嵌入状态…'); body.classList.add('diag-loading'); }
    try {
      const result = await invoke('memos.skills', { action: 'embedding_status' });
      if (token !== epoch || session !== identity() || !visible()) return;
      body.replaceChildren(); renderEmbedding(result);
      const active = ['queued', 'running'].includes(result.job?.status);
      embeddingJobId = active ? result.job.id : undefined; live = active;
      message(active ? '维护作业执行中 · 最近更新 ' + new Date().toLocaleTimeString() : '已读取技能向量状态；未调用聊天模型。');
    } catch (error) { if (token === epoch) message((error?.message || '无法读取技能向量状态。') + ' 请确认技能引擎已启动。', true); }
    finally { if (token === epoch) { busy = false; body.classList.remove('diag-loading'); controls(); if (mode === 'embedding' && live) schedule(); } }
  }
  async function load(poll = false) {
    if (stopped || busy || state.busy || !visible()) return;
    const token = epoch, session = identity(); busy = true; controls();
    if (!poll) { message('正在读取' + (views[mode] || '任务时间线') + '…'); body.classList.add('diag-loading'); }
    try {
      const args = { action: mode, page, limit: 20 };
      if (mode === 'timeline') args.episodeId = episodeId;
      if (mode === 'events') Object.assign(args, { page: 1, limit: 100, sinceId: cursor });
      const result = mode === 'embedding' ? await invoke('memos.skills', { action: 'embedding_status' }) : mode === 'ordinary' ? await invoke('memos.recall', { action: 'status', library: state.library }) : await invoke('memos.skills', args);
      if (token !== epoch || session !== identity() || !visible()) return;
      if (mode !== 'events') { body.replaceChildren(); detail.hidden = true; }
      if (mode === 'diagnostics') overview(result);
      else if (mode === 'ordinary') ordinary(result);
      else if (mode === 'events') renderEvents(result);
      else if (mode === 'embedding') { renderEmbedding(result); embeddingJobId = ['queued', 'running'].includes(result.job?.status) ? result.job.id : undefined; live = Boolean(embeddingJobId); }
      else { list(result); total = result.total; hasMore = result.hasMore; }
      pager.hidden = ['diagnostics', 'ordinary', 'events', 'embedding'].includes(mode);
      pageLabel.textContent = '第 ' + page + ' 页' + (total !== null ? ' / ' + Math.max(1, Math.ceil(total / 20)) + ' · ' + total + ' 条' : ' · 总数未知');
      if (mode === 'embedding') message(live ? '维护作业执行中。' : '已读取技能向量状态；未调用聊天模型。');
      else message(mode === 'events' ? live ? '实时读取中 · 最近更新 ' + new Date().toLocaleTimeString() : '实时事件已暂停。' : result.status === 'scope_missing' ? '此范围尚无技能数据。' : '已读取现有数据；未调用模型。');
    } catch (error) {
      if (token !== epoch) return;
      if (mode === 'embedding') live = Boolean(embeddingJobId);
      else live = false;
      stopTimer();
      message((error?.message || '诊断读取失败。') + ' 请确认服务在线，并刷新状态后重试。', true);
    } finally {
      if (token === epoch) { busy = false; body.classList.remove('diag-loading'); controls(); if (['events', 'embedding'].includes(mode) && live) schedule(); }
    }
  }
  async function select(view, selectedEpisode) {
    stopTimer(); epoch++; busy = false; mode = view; page = 1; total = 0; hasMore = false; episodeId = selectedEpisode; detail.hidden = true; pager.hidden = true;
    if (view === 'events') { live = true; cursor = 0; events = []; } else if (view === 'embedding') live = true; else live = false;
    body.replaceChildren(); controls(); await load();
  }
  for (const [key, text] of Object.entries(views)) { const b = button(text, () => select(key)); b.dataset.diag = key; tabs.append(b); }
  refresh.addEventListener('click', () => { if (!busy && !state.busy) void load(); });
  previous.addEventListener('click', () => { if (!busy && !state.busy && page > 1) { page--; void load(); } });
  next.addEventListener('click', () => { if (!busy && !state.busy && hasMore) { page++; void load(); } });
  pause.addEventListener('click', () => { live = !live; stopTimer(); controls(); if (live) void load(); else message('实时事件已暂停。'); });
  document.addEventListener('visibilitychange', () => { if (document.hidden) stopTimer(); else schedule(); });
  window.addEventListener('pagehide', () => { stopped = true; epoch++; stopTimer(); });
  controls();
  return {
    reset() { epoch++; busy = false; live = false; cursor = 0; events = []; page = 1; mode = 'diagnostics'; stopTimer(); body.replaceChildren(); detail.replaceChildren(); detail.hidden = true; pager.hidden = true; message('范围已刷新，选择诊断视图读取数据。'); controls(); },
    onViewChange() { if (!visible()) { epoch++; busy = false; body.classList.remove('diag-loading'); stopTimer(); } else { controls(); if (mode === 'events' && live) schedule(10); } },
  };
}
