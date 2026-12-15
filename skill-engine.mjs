import { createServer } from 'node:http';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve, toNamespacedPath } from 'node:path';
import { pathToFileURL } from 'node:url';
import { fileURLToPath } from 'node:url';
import { prepareSkillStorage } from './prepare-engine.mjs';
import { createHostModelQueue, validModelRoute, validRecoveryReview } from './host-model-queue.mjs';
import { adoptSkillRuntime, installedSkillRuntime, skillRuntimeLoader, skillRuntimePath } from './skill-runtime.mjs';
import { createSkillDiagnostics, diagnosticFile, DiagnosticsError, isDiagnosticAction, readExistingSkillCore, redactText, validateDiagnosticsArgs } from './skill-diagnostics.mjs';
import { GovernanceError, validateGovernance } from './skill-governance.mjs';
import { createSkillGovernance } from './skill-governance-store.mjs';
import { createSkillEmbeddingMaintenance } from './skill-embedding-maintenance.mjs';
import { createSkillRecall } from './skill-recall.mjs';
import skillScope from './skill-scope.cjs';
import relevance from './skill-relevance.cjs';

const agent = 'pi-desktop';
const idPattern = /^[\w:-]{1,180}$/;
const maxBody = 512 * 1024;

class RequestError extends Error {
  constructor(status, text) {
    super(text);
    this.status = status;
  }
}

function describeRecoveryConnection(config, revision, host = false) {
  const main = config.llm;
  const rows = [
    ...(!host ? [
      ['聊天与评分', main, '/chat/completions'],
      ['策略与技能', config.skillEvolver?.model?.trim() ? config.skillEvolver : main, '/chat/completions'],
      ['世界模型', config.l3Llm?.model?.trim() ? config.l3Llm : main, '/chat/completions'],
    ] : []),
    ['文本嵌入', config.embedding, '/embeddings'],
  ];
  const models = [];
  for (const [purpose, model, suffix] of rows) {
    if (!model?.model?.trim()) return null;
    if (purpose === '文本嵌入' && model.provider === 'local') {
      models.push({ purpose, provider: model.provider, model: model.model, endpoint: '本机推理' });
      continue;
    }
    if (model.provider !== 'openai_compatible' || model.openRouter || Object.keys(model.headers ?? {}).length) return null;
    let url;
    try { url = new URL(model.endpoint); } catch { return null; }
    if (url.username || url.password || url.search || url.hash ||
        !(url.protocol === 'https:' && model.apiKey?.trim() || url.protocol === 'http:' && url.hostname === '127.0.0.1')) return null;
    const path = url.pathname.replace(/\/+$/, '');
    url.pathname = path.endsWith(suffix) ? path : path + suffix;
    models.push({ purpose, provider: model.provider, model: model.model, endpoint: url.toString() });
  }
  return { revision, models, ...(host ? { mode: 'host' } : {}) };
}

function requireId(value) {
  if (typeof value !== 'string' || !idPattern.test(value)) throw new RequestError(400, 'Invalid identifier');
  return value;
}

function skillListOptions(args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw new RequestError(400, 'Invalid skill list arguments');
  const paged = args.page !== undefined || args.limit !== undefined;
  const { page, limit, status } = validateDiagnosticsArgs('skills', { page: args.page, limit: args.limit, status: args.status });
  return { paged, page, limit, status };
}

function skillSummary({ id, name, status, version, support, gain, eta, trialsAttempted, trialsPassed }) {
  return { id, name, status, version, support, gain, eta, trialsAttempted, trialsPassed };
}

async function execute(core, namespace, action, args, readDiagnostics) {
  if (isDiagnosticAction(action)) {
    validateDiagnosticsArgs(action, args);
    // No bootstrap, lifecycle hook, model queue or model-backed search on this path.
    const result = readDiagnostics ? await readDiagnostics(namespace, action, args) : await readExistingSkillCore(core, namespace, action, args);
    // Preserve the existing agent tool's unpaged array contract. Viewer callers send page/limit.
    const legacy = ['timeline', 'traces'].includes(action) && ['page', 'limit', 'sinceId', 'sinceTimestamp'].every(key => args[key] === undefined);
    return legacy ? result.items : result;
  }
  const scope = { agent, namespace };
  switch (action) {
    case 'govern':
      if (typeof core.governRecord !== 'function') throw new RequestError(409, 'Governance requires the committed engine runtime; reinstall skill dependencies');
      return core.governRecord(args);
    case 'start': {
      const turn = startInput(scope, args);
      const result = await core.onTurnStart({ ...turn, deadlineAt: Date.now() + 6000 });
      return { sessionId: result.query.sessionId, episodeId: result.query.episodeId, context: relevance.recallTerms(turn.userText).length ? recallContext(result.hits) : '', recallFormat: 'quoted-v1' };
    }
    case 'prepare':
      return core.prepareTurn({ ...startInput(scope, args), contextHints: { __memosBackgroundLifecycle: true } });
    case 'end': {
      const turn = startInput(scope, args);
      const routed = args.episodeId
        ? { sessionId: requireId(args.routedSessionId), episodeId: requireId(args.episodeId) }
        : await core.prepareTurn({ ...turn, contextHints: { __memosBackgroundLifecycle: true } });
      const toolCalls = Array.isArray(args.toolCalls) ? args.toolCalls.slice(0, 48).map(normalizeTool) : [];
      for (const tool of toolCalls) {
        if (tool.endedAt === undefined) continue;
        core.recordToolOutcome({
          ...routed, tool: tool.name, success: tool.errorCode === undefined, errorCode: tool.errorCode,
          durationMs: Math.max(0, tool.endedAt - (tool.startedAt ?? tool.endedAt)), ts: tool.endedAt,
        });
      }
      const result = await core.onTurnEnd({
        ...scope, ...routed, agentText: boundedText(args.agentText, 48000),
        toolCalls, contextHints: { turnEndReason: 'completed' }, ts: Date.now(),
      });
      return { ...result, sessionId: routed.sessionId };
    }
    case 'list': {
      const options = skillListOptions(args);
      const skills = await core.listSkills({ namespace, status: options.status, limit: 100 });
      return skills.slice(0, 100).map(skillSummary);
    }
    case 'search': {
      const query = boundedText(args.query, 512).trim();
      if (!query) throw new RequestError(400, 'Missing search query');
      const result = await core.searchMemory({ ...scope, query, topK: { tier2: 5, tier3: 5 } });
      return { context: recallContext(result.hits), recallFormat: 'quoted-v1', hits: result.hits.map(({ refId, refKind, score }) => ({ refId, refKind, score })) };
    }
    case 'finish': {
      const trace = await core.getTrace(requireId(args.traceId), namespace);
      if (!trace?.episodeId) throw new RequestError(404, 'Trace not found');
      await core.closeEpisode(trace.episodeId);
      return { episodeId: trace.episodeId, closed: true };
    }
    case 'import_hub': {
      const { default: { makeImportedSkill } } = await import('./skill-sharing.cjs');
      let dto;
      try { dto = makeImportedSkill(args, namespace); }
      catch (error) { throw new RequestError(400, error.message); }
      const verify = (skill) => {
        if (skill.id !== dto.id || skill.name !== dto.name || skill.invocationGuide !== dto.invocationGuide ||
            skill.ownerAgentKind !== dto.ownerAgentKind || skill.ownerProfileId !== dto.ownerProfileId ||
            skill.ownerWorkspaceId !== null) {
          throw new RequestError(409, 'Hub skill conflicts with an existing skill');
        }
        return skill;
      };
      const existing = await core.getSkill(dto.id, { namespace });
      if (existing) {
        verify(existing);
        return { id: dto.id, status: existing.status, imported: false, alreadyPresent: true };
      }
      const outcome = await core.importBundle({ version: 1, skills: [dto] });
      const current = await core.getSkill(dto.id, { namespace });
      if (!current) throw new RequestError(outcome?.imported === 1 ? 500 : 409, 'Hub skill import could not be verified');
      verify(current);
      const imported = outcome?.imported === 1;
      return { id: dto.id, status: current.status, imported, alreadyPresent: !imported };
    }
    case 'export': {
      const skill = await core.getSkill(requireId(args.skillId), { namespace });
      if (!skill) throw new RequestError(404, 'Skill not found');
      const name = skill.name.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 75) || 'memos-skill';
      const description = 'MemOS procedure for ' + skill.name.replace(/[\r\n]+/g, ' ').slice(0, 160);
      return { fileName: 'SKILL.md', content: ['---', 'name: ' + JSON.stringify(name), 'description: ' + JSON.stringify(description), '---', '', skill.invocationGuide].join('\n') };
    }
    case 'get':
    case 'invoke':
    case 'archive':
    case 'reactivate': {
      const id = requireId(args.skillId);
      const skill = await core.getSkill(id, { namespace });
      if (!skill) throw new RequestError(404, 'Skill not found');
      if (action === 'get') return skill;
      if (action === 'invoke') {
        if (skill.status === 'archived') throw new RequestError(409, 'Skill is archived');
        return core.getSkill(skill.id, {
          namespace, recordUse: true, recordTrial: true, sessionId: requireId(args.routedSessionId),
          episodeId: requireId(args.episodeId), turnId: args.turnTs, toolCallId: requireId(args.toolCallId),
        });
      }
      if (action === 'archive') {
        await core.archiveSkill(skill.id, boundedText(args.reason, 1000) || 'Archived from PI-Desktop');
        return { id: skill.id, status: 'archived' };
      }
      if (skill.status !== 'archived') throw new RequestError(409, 'Skill is not archived');
      return core.reactivateSkill(skill.id);
    }
    case 'feedback': {
      const traceId = requireId(args.traceId);
      const trace = await core.getTrace(traceId, namespace);
      if (!trace || !trace.episodeId) throw new RequestError(404, 'Trace not found');
      if (!['positive', 'negative', 'neutral'].includes(args.polarity)) throw new RequestError(400, 'Invalid feedback');
      const result = await core.submitFeedback({
        episodeId: trace.episodeId, traceId, channel: 'explicit', polarity: args.polarity,
        magnitude: args.polarity === 'neutral' ? 0 : 1, rationale: boundedText(args.reason, 1000) || undefined,
      });
      return { traceId, id: result.id, polarity: result.polarity };
    }
    case 'close':
      await core.closeSession(requireId(args.routedSessionId));
      return { closed: true };
    default:
      throw new RequestError(400, 'Unknown operation');
  }
}

function recallContext(hits = []) {
  const lines = [];
  let length = 0;
  for (const hit of hits) {
    const { refKind, refId, snippet } = hit;
    if (typeof refId !== 'string' || !idPattern.test(refId) || typeof snippet !== 'string') continue;
    const kind = refKind === 'experience' ? 'policy' : refKind === 'world-model' ? 'world_model' : refKind;
    let args;
    if (kind === 'skill') args = { action: 'invoke', skillId: refId };
    else if (kind === 'episode') args = { action: 'timeline', episodeId: refId };
    else if (['trace', 'policy', 'world_model'].includes(kind)) args = { action: 'inspect', kind, id: refId };
    else continue;
    let excerpt = snippet.replace(/\n→ call `memos_(?:skill_get|timeline|get)\([^\r\n]*`[^\r\n]*$/, '').trim();
    if (kind === 'skill') {
      const [name, description] = excerpt.split(/\r?\n/, 2);
      excerpt = name.startsWith('Name: ') && description?.startsWith('Description: ') ? name + '\n' + description : name;
    }
    const quoted = JSON.stringify(redactText(excerpt, 1000)).replace(/[<>\u0085\u2028\u2029]/g, char => '\\u' + char.charCodeAt(0).toString(16).padStart(4, '0'));
    const entry = `[${kind} ${refId}] 历史摘录 ${quoted}\n按需查看 memos_skill(${JSON.stringify(args)})`;
    if (length + entry.length + 2 > 12000) break;
    lines.push(entry);
    length += entry.length + 2;
  }
  return lines.join('\n\n');
}

function boundedText(value, limit) {
  return typeof value === 'string' ? value.slice(0, limit) : '';
}

function startInput(scope, args) {
  const text = boundedText(args.userText, 16000);
  if (!text.trim()) throw new RequestError(400, 'Missing user text');
  return {
    ...scope, sessionId: requireId(args.sessionId), turnKey: requireId(args.turnKey),
    userText: text, ts: Number.isSafeInteger(args.ts) ? args.ts : Date.now(),
  };
}

function normalizeTool(tool) {
  return {
    name: requireId(tool?.name), input: tool.input, output: tool.output,
    toolCallId: requireId(tool.toolCallId), errorCode: boundedText(tool.errorCode, 128) || undefined,
    startedAt: Number.isSafeInteger(tool.startedAt) ? tool.startedAt : undefined,
    endedAt: Number.isSafeInteger(tool.endedAt) ? tool.endedAt : undefined,
  };
}

export function createSkillServer({ openEngine, existingScope, token, modelQueue, readDiagnostics, readRecall, governRecords, getEmbeddingConfig, recoveryConnection, lightweight = false }) {
  const engines = new Map();
  const readyEngines = new Map();
  const openScope = scope => {
    let engine = engines.get(scope);
    if (!engine) {
      engine = Promise.resolve().then(() => openEngine({ agentKind: agent, profileId: scope })).then(core => {
        readyEngines.set(scope, core);
        return core;
      }).catch(error => {
        engines.delete(scope);
        throw error;
      });
      engines.set(scope, engine);
    }
    return engine;
  };
  const key = Buffer.from(`Bearer ${token}`);
  const embeddingMaintenance = createSkillEmbeddingMaintenance({
    getCore: async scope => readyEngines.get(scope) ?? null,
    getEmbedding: scope => getEmbeddingConfig?.(readyEngines.get(scope)),
  });
  const server = createServer(async (req, res) => {
    const cancelled = new AbortController();
    req.once("aborted", () => cancelled.abort());
    res.once("close", () => { if (!res.writableEnded) cancelled.abort(); });
    try {
      const supplied = Buffer.from(req.headers.authorization ?? '');
      if (req.headers.origin || supplied.length !== key.length || !timingSafeEqual(supplied, key)) {
        throw new RequestError(401, 'Unauthorized');
      }
      if (req.method === 'GET' && req.url === '/health') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
          .end(JSON.stringify({ status: 'ok', service: 'pi-desktop-memos-skills', protocolVersion: 2, modelMode: modelQueue ? 'host' : 'manual', lightweight, contextualRecall: true }));
        return;
      }
      if (req.method !== 'POST' || !['/v1/skills', '/v1/models'].includes(req.url) || req.headers['content-type'] !== 'application/json') {
        throw new RequestError(404, 'Unknown endpoint');
      }
      let bytes = 0;
      const chunks = [];
      for await (const chunk of req) {
        bytes += chunk.length;
        if (bytes > (req.url === '/v1/models' ? 2 * 1024 * 1024 : maxBody)) throw new RequestError(413, 'Request too large');
        chunks.push(chunk);
      }
      let input;
      try { input = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
      catch { throw new RequestError(400, 'Invalid JSON'); }
      if (req.url === '/v1/models') {
        if (!modelQueue) throw new RequestError(409, 'Host model mode is disabled');
        if (!["next", "settle", "check"].includes(input?.action)) throw new RequestError(400, "Unknown model operation");
        const result = input.action === "next" ? modelQueue.take() : input.action === "check"
          ? await modelQueue.check(input.id) : modelQueue.settle(input);
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ result }));
        return;
      }
      if (!/^[a-f0-9]{64}$/.test(input?.scope ?? '') || typeof input.action !== 'string' || !input.args || typeof input.args !== 'object') {
        throw new RequestError(400, 'Invalid request');
      }
      // Validate before opening a fallback engine, including when a custom reader is supplied.
      if (input.action === 'govern') validateGovernance(input.args);
      if (input.action === 'govern' && governRecords) {
        const result = await governRecords({ agentKind: agent, profileId: input.scope }, input.args);
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ result }));
        return;
      }
      if (input.action === 'recovery_review' || input.action === 'recovery_run') {
        const { args, scope } = input;
        const run = input.action === 'recovery_run';
        requireId(args.episodeId);
        const allowed = run ? ['episodeId', 'recordRevision', 'connectionRevision'] : ['episodeId'];
        if (Object.keys(args).some(key => !allowed.includes(key)) || (run && (input.confirmed !== true ||
            !/^[a-f0-9]{64}$/.test(args.recordRevision ?? '') || !/^[a-f0-9]{64}$/.test(args.connectionRevision ?? '')))) {
          throw new RequestError(400, 'Review the task and explicitly confirm recovery');
        }
        const existing = engines.get(scope);
        const core = run ? readyEngines.get(scope) : await (existing ?? (await existingScope?.(scope) ? openScope(scope) : null));
        if (!core?.episodeRecovery) throw new RequestError(409, 'Task recovery requires an initialized skill scope');
        const snapshot = core.episodeRecovery.review(args.episodeId);
        const connection = await recoveryConnection?.(core);
        const result = run ? await (async () => {
          const reviewedHost = !!modelQueue && connection?.mode === 'host' && input.modelMode === 'host' &&
            validRecoveryReview(input.recoveryReview) && input.recoveryReview.scope === scope;
          if (!connection || connection.revision !== args.connectionRevision ||
              (modelQueue ? !reviewedHost : input.modelMode !== 'manual' || input.recoveryReview !== undefined)) {
            throw new RequestError(409, 'Recovery model connection changed or is unavailable');
          }
          const signal = AbortSignal.any([cancelled.signal, AbortSignal.timeout(Math.max(1,
            Math.min(230000, reviewedHost ? input.recoveryReview.expiresAt - Date.now() : 230000)))]);
          const endpoints = new Set(connection.models.filter(model => model.endpoint !== '本机推理').map(model => model.endpoint));
          const checkConnection = async () => (await recoveryConnection(core))?.revision === connection.revision;
          const recover = () => core.episodeRecovery.recover(args.episodeId, args.recordRevision, signal, { endpoints, checkConnection });
          return reviewedHost ? modelQueue.runReviewed(input.recoveryReview, recover, signal, checkConnection) : recover();
        })() : { ...snapshot, connection: connection ?? null };
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ result }));
        return;
      }
      if (['embedding_status', 'embedding_start', 'embedding_job', 'embedding_cancel'].includes(input.action)) {
        const args = input.args;
        let result;
        if (input.action === 'embedding_status') {
          if (Object.keys(args).length) throw new RequestError(400, 'Invalid embedding status arguments');
          result = { ...(await embeddingMaintenance.inspect(input.scope)), job: embeddingMaintenance.status(input.scope) };
        } else if (input.action === 'embedding_start') {
          if (Object.keys(args).some(key => !['mode', 'expectedRevision'].includes(key)) || input.confirmed !== true) throw new RequestError(400, 'Explicit start confirmation required');
          result = await embeddingMaintenance.start(input.scope, { ...args, confirmed: true });
        } else if (input.action === 'embedding_job') {
          if (Object.keys(args).some(key => key !== 'jobId') || typeof args.jobId !== 'string') throw new RequestError(400, 'Invalid embedding job arguments');
          result = embeddingMaintenance.status(input.scope, args.jobId);
        } else {
          if (Object.keys(args).some(key => key !== 'jobId') || typeof args.jobId !== 'string' || input.confirmed !== true) throw new RequestError(400, 'Explicit cancellation confirmation required');
          result = embeddingMaintenance.cancel(input.scope, args.jobId);
        }
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ result }));
        return;
      }
      const listOptions = input.action === 'list' ? skillListOptions(input.args) : null;
      // The installed core's listSkills ignores offset; never fabricate a page by
      // slicing a capped result or count through its whole-DB fallback.
      if (listOptions?.paged && !readDiagnostics) throw new RequestError(503, 'Skill pagination requires a read-only diagnostics provider; core listSkills does not support offsets');
      if (readDiagnostics && ['list', 'get', 'export'].includes(input.action)) {
        const namespace = { agentKind: agent, profileId: input.scope };
        let result;
        if (input.action === 'list') {
          const { paged, page, limit, status } = listOptions;
          if (paged) {
            result = await readDiagnostics(namespace, 'skills', { page, limit, status });
          } else {
            // Legacy callers still receive at most 100 summaries, not a collection.
            const first = await readDiagnostics(namespace, 'skills', { page: 1, limit: 50, status });
            const items = [...first.items];
            if (first.hasMore) items.push(...(await readDiagnostics(namespace, 'skills', { page: 2, limit: 50, status })).items);
            result = items.slice(0, 100).map(skillSummary);
          }
        } else {
          const skill = await readDiagnostics(namespace, 'inspect', { kind: 'skill', id: requireId(input.args.skillId) });
          if (input.action === 'get') result = skill;
          else {
            const name = String(skill.name).toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 75) || 'memos-skill';
            const description = 'MemOS procedure for ' + String(skill.name).replace(/[\r\n]+/g, ' ').slice(0, 160);
            result = { fileName: 'SKILL.md', content: ['---', 'name: ' + JSON.stringify(name), 'description: ' + JSON.stringify(description), '---', '', skill.invocationGuide || ''].join('\n') };
          }
        }
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ result }));
        return;
      }
      if (isDiagnosticAction(input.action)) {
        const namespace = { agentKind: agent, profileId: input.scope };
        const result = await execute(readyEngines.get(input.scope), namespace, input.action, input.args, readDiagnostics);
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ result }));
        return;
      }
      if ((modelQueue && input.modelMode !== "host") || (!modelQueue && input.modelMode === "host")) {
        throw new RequestError(409, "Model mode changed; restart the skill engine");
      }
      if (['start', 'recall', 'prepare', 'end'].includes(input.action) && input.protocolVersion !== 2) throw new RequestError(409, 'Lifecycle protocol changed; reload the MemOS plugin and restart its skill engine');
      if (['start', 'recall', 'prepare', 'end'].includes(input.action) && (input.lightweight === true) !== lightweight) throw new RequestError(409, 'Learning mode changed; restart the skill engine');
      const contextual = input.action === 'recall';
      if (contextual || (modelQueue && input.action === 'start')) {
        const namespace = { agentKind: agent, profileId: input.scope };
        const turn = startInput({ agent, namespace }, input.args);
        turn.userText = relevance.recallText(turn.userText);
        const terms = relevance.recallTerms(turn.userText);
        // Contextual queries contain prior user text and use only local keyword retrieval.
        const opened = contextual ? null : readyEngines.get(input.scope);
        let recall = null;
        const deadlineAt = Date.now() + 2500;
        const signal = AbortSignal.any([cancelled.signal, AbortSignal.timeout(2500)]);
        const recordRecall = packet => packet && {
          mode: packet.recallMode ?? 'engine',
          items: packet.snippets.map(({ refKind, refId, title, body, score }) => ({ refKind, refId, title, score, snippet: body })),
        };
        if (terms.length && opened?.recallTurn) {
          try {
            recall = recordRecall(await opened.recallTurn({ ...turn, deadlineAt, contextHints: { __memosDeferLlmFilterToCaller: true } }, signal));
          } catch { /* The literal fallback uses the same deadline. */ }
        }
        if (terms.length && !recall && readRecall && !signal.aborted) {
          try { recall = recordRecall(await readRecall(namespace, turn, { signal, deadlineAt, literalOnly: Boolean(opened?.recallTurn), keywordOnly: contextual })); }
          catch { /* A changing or unavailable database leaves the turn without recall. */ }
        }
        const lexical = terms.length && !recall && !readRecall && readDiagnostics ? await readDiagnostics(namespace, 'retrieval_debug', { query: turn.userText.slice(0, 512), page: 1, limit: 8 }) : null;
        let items = recall?.items ?? lexical?.items ?? [];
        if (contextual || recall?.mode === 'readonly_keyword' || (recall?.mode ?? 'local_literal') === 'local_literal') {
          items = items.filter(hit => relevance.matchesRecallTopic(hit, terms, contextual));
        }
        const context = recallContext(items);
        const result = { context, recallFormat: 'quoted-v1', recallMode: recall?.mode ?? 'local_literal', lifecyclePending: true, recallAvailable: Boolean(context) };
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ result }));
        return;
      }
      const needsModel = ['prepare', 'end', 'search', 'feedback', 'finish', 'close'].includes(input.action);
      if (modelQueue && needsModel && !validModelRoute(input.modelRoute)) throw new RequestError(409, 'Current host model route is required; start a new managed Agent turn');
      if (modelQueue && ['prepare', 'end'].includes(input.action) &&
          (input.modelRoute.sessionId !== input.args.sessionId || !Number.isSafeInteger(input.args.ts) || input.modelRoute.observedAt < input.args.ts)) {
        throw new RequestError(409, 'Host model route does not belong to this turn');
      }
      const namespace = { agentKind: agent, profileId: input.scope };
      const work = async () => execute(await openScope(input.scope), namespace, input.action, input.args);
      const result = modelQueue && needsModel ? await modelQueue.run(input.modelRoute, work, cancelled.signal) : await work();
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ result }));
    } catch (error) {
      const known = error instanceof RequestError || error instanceof DiagnosticsError || error instanceof GovernanceError || (error?.name === 'GovernanceError' && [400, 404, 409].includes(error.status)) || [400, 404, 409].includes(error?.status);
      if (!known) console.error('[MemOS skills] Engine operation failed:', error?.code ?? error?.name ?? 'Error');
      res.writeHead(known ? error.status : 500, { 'Content-Type': 'application/json' })
        .end(JSON.stringify({ error: known ? error.message : 'Skill engine operation failed' }));
    }
  });
  async function close() {
    await embeddingMaintenance.close();
    modelQueue?.close();
    await new Promise((done) => server.close(done));
    const cores = await Promise.allSettled(engines.values());
    await Promise.all(cores.filter((result) => result.status === 'fulfilled').map(({ value }) => value.shutdown()));
  }
  return { server, close };
}

async function launch() {
  const profile = resolve(process.env.PI_DESKTOP_DATA_DIR || join(homedir(), '.pi-desktop'));
  const dir = join(profile, 'plugins', 'data', 'local.memos', 'skill-engine');
  const port = Number(process.argv[2] ?? 18806);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Expected a port from 1 to 65535');
  const configFile = join(dir, 'config.yaml');
  const loadSettings = async () => JSON.parse(await readFile(join(dir, '..', 'settings.json'), 'utf8').catch(error => { if (error.code === 'ENOENT') return '{}'; throw error; }));
  const settings = await loadSettings();
  const recoverySettings = skillScope.skillScopeRevision;
  const settingsRevision = recoverySettings(settings);
  const followModel = settings.skillFollowModel === true;
  const lightweight = settings.skillLightweight === true;
  // Missing model configuration disables learning, not the read-only browser.
  const pluginDir = fileURLToPath(new URL('.', import.meta.url));
  const runtimeDir = await skillRuntimePath(pluginDir, dir);
  const cached = await installedSkillRuntime(runtimeDir) || await adoptSkillRuntime(pluginDir, runtimeDir);
  await prepareSkillStorage(cached ? runtimeDir : pluginDir, cached);
  const loader = cached ? await import(pathToFileURL(skillRuntimeLoader(runtimeDir)).href) : null;
  const loadEngine = () => loader ? loader.loadEngine() : import('@memtensor/memos-local-plugin');
  const { bootstrapMemoryCore, loadConfig, DEFAULT_CONFIG } = await loadEngine();
  const modelQueue = followModel ? createHostModelQueue() : undefined;
  if (followModel) {
    const { env } = loader ? await loader.loadTransformers() : await import('@huggingface/transformers');
    env.cacheDir = join(dir, 'model-cache');
  }
  const tokenFile = join(dir, 'token');
  await writeFile(tokenFile, randomBytes(32).toString('hex'), { mode: 0o600, flag: 'wx' }).catch((error) => {
    if (error.code !== 'EEXIST') throw error;
  });
  const token = (await readFile(tokenFile, 'utf8')).trim();
  if (!/^[0-9a-f]{64}$/.test(token)) throw new Error('Invalid skill engine token file');
  const readDiagnostics = createSkillDiagnostics({ engineRoot: dir, getConfig: async () => {
    const safeConfig = await diagnosticFile(dir, ['config.yaml']);
    // loadConfig for pi-desktop only reads/validates config; it does not migrate or initialize storage.
    const config = safeConfig ? structuredClone((await loadConfig({ configFile: safeConfig }, agent)).config) : structuredClone(DEFAULT_CONFIG);
    config.algorithm.lightweightMemory.enabled = lightweight;
    return { config, source: safeConfig ? 'configured' : 'defaults' };
  } });
  const recoveryConfigs = new WeakMap();
  const readConfig = async home => {
    const before = await readFile(configFile).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
    const value = before ? (await loadConfig(home, agent)).config : structuredClone(DEFAULT_CONFIG);
    const after = await readFile(configFile).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
    if ((before === null) !== (after === null) || (before && !before.equals(after))) throw new RequestError(409, 'Skill configuration changed while loading');
    return { value, revision: createHmac('sha256', token).update(after ?? '').update(settingsRevision).digest('hex') };
  };
  const checkedConfig = async core => {
    const active = recoveryConfigs.get(core);
    if (!active) return null;
    const current = await loadSettings();
    if (current.skillLearning !== true || recoverySettings(current) !== settingsRevision) return null;
    const fresh = await readConfig(active.home);
    return fresh.revision === active.revision && JSON.stringify(fresh.value) === active.configJson ? fresh : null;
  };
  const governRecords = createSkillGovernance({ engineRoot: dir, loadEngine });
  const readRecall = createSkillRecall({ engineRoot: dir, loadEngine, getConfig: async () => {
    const current = await loadSettings();
    if (current.skillLearning !== true || current.skillFollowModel !== followModel || recoverySettings(current) !== settingsRevision) return null;
    await diagnosticFile(dir, ['config.yaml']);
    const { value: config, revision } = await readConfig({ configFile });
    config.algorithm.lightweightMemory.enabled = lightweight;
    return { config, revision };
  } });
  const { server, close } = createSkillServer({ token, modelQueue, readDiagnostics, readRecall, governRecords, lightweight,
    existingScope: async scope => {
      const file = toNamespacedPath(join(dir, 'scopes', scope, 'data', 'memos.db'));
      return (await stat(file).catch(error => {
        if (error.code === 'ENOENT') return null;
        throw error;
      }))?.isFile() === true;
    },
    recoveryConnection: async core => {
      const fresh = await checkedConfig(core);
      return fresh ? describeRecoveryConnection(fresh.value, fresh.revision, followModel) : null;
    },
    getEmbeddingConfig: async core => (await checkedConfig(core))?.value.embedding ?? null,
    openEngine: async (namespace) => {
    const root = join(dir, 'scopes', namespace.profileId);
    const home = {
      root, configFile, dataDir: join(root, 'data'), dbFile: toNamespacedPath(join(root, 'data', 'memos.db')),
      skillsDir: join(root, 'skills'), logsDir: join(root, 'logs'), daemonDir: join(root, 'daemon'),
    };
    await mkdir(home.dataDir, { recursive: true });
    const { value: config, revision } = await readConfig(home);
    const configJson = JSON.stringify(config);
    if (followModel) {
      Object.assign(config.llm, { provider: "host", model: "pi-desktop/current", endpoint: "", apiKey: "", fallbackToHost: false, timeoutMs: 85000, maxRetries: 0 });
      // Blank dedicated models inherit the shared host client, without upstream fallback defaults.
      for (const dedicated of [config.l3Llm, config.skillEvolver]) Object.assign(dedicated, { provider: "", model: "", endpoint: "", apiKey: "" });
    }
    if (!config.llm.provider || !config.llm.model) throw new Error('Configure a model provider for skill learning');
    config.telemetry.enabled = false;
    config.hub.enabled = false;
    config.logging.llmLog.enabled = false;
    config.algorithm.lightweightMemory.enabled = lightweight;
    const core = await bootstrapMemoryCore({ agent, home, config, namespace, pkgVersion: '2.0.16-beta.1',
      autoRecovery: false,
      ...(modelQueue ? { hostLlmBridge: { id: 'pi-desktop.host.v1', complete: (input) => modelQueue.complete(input) } } : {}) });
    await core.init();
    recoveryConfigs.set(core, { home, revision, configJson });
    return core;
  } });
  await new Promise((done, fail) => { server.once('error', fail); server.listen(port, '127.0.0.1', done); });
  console.log(`MemOS skill engine listening on 127.0.0.1:${port}`);
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => void close().catch(() => { process.exitCode = 1; }));
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  await launch().catch((error) => { console.error(error.message); process.exitCode = 1; });
}
