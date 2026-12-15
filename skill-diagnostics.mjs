/**
 * READ-ONLY VIEWER CONTRACT (POST /v1/skills, existing {scope, action, args} envelope).
 * Provider: readDiagnostics(namespace, action, args) => result; no core bootstrap/model queue.
 * Collections: {status,readOnly:true,page,limit,total,items,hasMore,nextCursor:{sinceId}|null}.
 * page is 1-based; default limit 20 (events 50), max 50 (events 100).
 * events/retrieval_debug sinceId is a nonnegative integer; other sinceIds are record IDs.
 * sinceTimestamp is epoch ms, exclusive; do not combine cursors. Reset page to 1 per cursor.
 * episodes: items {id,sessionId,startedAt,endedAt,status,rTask,traceCount,preview,
 *   rewardKnown,rewardSkipped,rewardReason,closeReason,topicState,pauseReason,abandonReason}.
 * timeline requires episodeId; items {id,episodeId,sessionId,ts,turnId,role,roleSource,roles,
 *   userText,agentText,summary,toolCalls,errorSignatures,reflection,value,alpha,rHuman,
 *   priority,episodeRTask,episodeStatus,rewardKnown}. Ordered by ts,id; no 20/500 total cap.
 * policies: items {id,title,trigger,procedure,verification,boundary,status,support,gain,
 *   skillEligible,eligible:boolean|null,reasons:string[],thresholds:{minSupport,minGain},...}.
 * world_models: items {id,title,body,status,confidence,structure,policyIds,...}.
 * inspect: args {kind:'trace'|'policy'|'world_model'|'episode'|'skill',id}; returns record.
 * events: items {id,ts,op,status,success,durationMs,phase?,provider?,model?,error?,errorCode?};
 *   ordered by id ASC; poll nextCursor.sinceId. Never returns raw input/output log JSON.
 * retrieval_debug without query: mode:'stored', items {id,ts,query,input:{type,sessionId,
 *   episodeId,topK},candidates,hubCandidates,filtered,droppedByLlm,stats,reasonsKnown,note}.
 *   Candidates {refId,refKind,tier,rank,score,reason:null|string,reasonKnown,snippet,sourceTraceId}.
 * retrieval_debug with query: mode:'lexical', items {refId,refKind,rank,score:null,reason,
 *   reasonKnown:true,snippet}; deterministic substring matches, NOT live semantic retrieval.
 * diagnostics: {status,readOnly,counts:{sessions,episodes,traces,policies,worldModels,skills,
 *   feedback,candidates,skillTrials,apiLogs,skillsByStatus,policiesByStatus,episodesByStatus,
 *   trialsByStatus},thresholds:{known,source,algorithm},rewards:{scoredEpisodes,scoredTraces,
 *   positiveValueTraces,feedbackByPolarity},generation:{known,reason,learningMode,gates,
 *   policies:<collection>,skills:<collection>,unknown:string[]}}.
 * Gates {key,status:'pass'|'blocked'|'unknown',actual,threshold,reason}. Skill items include
 *   status,support,gain,eta,trialsAttempted,trialsPassed,reasons and configured thresholds.
 * Missing scope: status:'scope_missing', empty collections/counts:null; creates nothing.
 * Unknown data is null/explicitly unknown; exact background/model failure causes are not inferred.
 * Strings/JSON are redacted and bounded (48k text, depth 8, arrays 100, candidates 50).
 * Compatibility: HTTP timeline/traces without page/limit/cursor return the legacy items array.
 */
import { lstat, realpath } from 'node:fs/promises';
import { isAbsolute, join, parse, relative, resolve, sep, toNamespacedPath } from 'node:path';

// This module intentionally imports neither the learning pipeline nor a model client.
export class DiagnosticsError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
const readActions = new Set(['diagnostics', 'episodes', 'skills', 'policies', 'world_models', 'events', 'retrieval_debug', 'timeline', 'traces', 'inspect']);
export const isDiagnosticAction = action => readActions.has(action);
const identifier = /^[\w:-]{1,180}$/;
const secretKey = /api.?key|token|secret|password|authorization|cookie|credential|endpoint|base.?url|headers/i;
const tables = {
  sessions: ['id', 'agent', 'started_at', 'last_seen_at'],
  episodes: ['id', 'session_id', 'started_at', 'ended_at', 'status', 'r_task', 'meta_json'],
  traces: ['id', 'episode_id', 'session_id', 'ts', 'turn_id', 'role', 'user_text', 'agent_text', 'summary', 'tool_calls_json', 'reflection', 'agent_thinking', 'value', 'alpha', 'r_human', 'priority', 'tags_json', 'error_signatures_json'],
  policies: ['id', 'title', 'trigger', 'procedure', 'verification', 'boundary', 'support', 'gain', 'status', 'experience_type', 'evidence_polarity', 'salience', 'confidence', 'skill_eligible', 'source_episodes_json', 'source_feedback_ids_json', 'source_trace_ids_json', 'decision_guidance_json', 'verifier_meta_json', 'created_at', 'updated_at'],
  world_model: ['id', 'title', 'body', 'policy_ids_json', 'structure_json', 'domain_tags_json', 'confidence', 'source_episodes_json', 'created_at', 'updated_at', 'status', 'version'],
  skills: ['id', 'name', 'status', 'invocation_guide', 'procedure_json', 'eta', 'support', 'gain', 'trials_attempted', 'trials_passed', 'source_policies_json', 'source_world_json', 'evidence_anchors_json', 'created_at', 'updated_at', 'version'],
  feedback: ['id', 'ts', 'episode_id', 'trace_id', 'channel', 'polarity', 'magnitude'],
  l2_candidate_pool: ['id', 'policy_id', 'similarity', 'expires_at'],
  skill_trials: ['id', 'skill_id', 'episode_id', 'trace_id', 'status', 'created_at', 'resolved_at'],
  api_logs: ['id', 'tool_name', 'input_json', 'output_json', 'duration_ms', 'success', 'called_at'],
};
const camel = key => key.replace(/_([a-z])/g, (_, letter) => letter.toUpperCase());
const number = value => typeof value === 'number' && Number.isFinite(value) ? value : null;
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
function id(value) {
  if (typeof value !== 'string' || !identifier.test(value)) throw new DiagnosticsError(400, 'Invalid identifier');
  return value;
}
function json(value, fallback = null) {
  if (typeof value !== 'string' || value.length > 1024 * 1024) return fallback;
  try { return JSON.parse(value); } catch { return fallback; }
}
export function redactText(value, limit = 48000) {
  return String(value)
    .replace(/https?:\/\/[^\s<>"']+/gi, '[redacted-url]')
    .replace(/\bBearer\s+[^\s"',;}]+/gi, 'Bearer [redacted]')
    .replace(/((?:["']?)(?:api[_-]?key|access[_-]?token|refresh[_-]?token|token|secret|password|authorization|cookie|credential|endpoint)(?:["']?)\s*[:=]\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;}]+)/gi, '$1[redacted]')
    .replace(/\b(?:sk-[\w-]{8,}|eyJ[\w-]+\.[\w-]+\.[\w-]+)\b/g, '[redacted]')
    .slice(0, limit);
}
function safe(value, depth = 0, budget = { left: 128000 }) {
  if (budget.left <= 0 || depth > 8) return '[truncated]';
  if (typeof value === 'string') { const text = redactText(value, Math.min(48000, budget.left)); budget.left -= text.length; return text; }
  if (typeof value === 'number') return number(value);
  if (value === null || typeof value === 'boolean') return value;
  if (Array.isArray(value)) return value.slice(0, 100).map(item => safe(item, depth + 1, budget));
  if (!object(value)) return null;
  const result = {};
  for (const [key, entry] of Object.entries(value).slice(0, 100)) {
    if (!secretKey.test(key) && !['__proto__', 'constructor', 'prototype'].includes(key)) result[key] = safe(entry, depth + 1, budget);
  }
  return result;
}

export function validateDiagnosticsArgs(action, args = {}) {
  if (!isDiagnosticAction(action)) throw new DiagnosticsError(400, 'Unknown diagnostic operation');
  if (!object(args)) throw new DiagnosticsError(400, 'Invalid diagnostic arguments');
  const page = args.page === undefined ? 1 : args.page, limit = args.limit === undefined ? (action === 'events' ? 50 : 20) : args.limit;
  if (!Number.isSafeInteger(page) || page < 1 || !Number.isSafeInteger(limit) || limit < 1 || limit > (action === 'events' ? 100 : 50) || !Number.isSafeInteger((page - 1) * limit)) {
    throw new DiagnosticsError(400, 'Invalid page or limit');
  }
  if (args.sinceId !== undefined && args.sinceTimestamp !== undefined) throw new DiagnosticsError(400, 'Use only one cursor');
  if (args.sinceId !== undefined) {
    if (['events', 'retrieval_debug'].includes(action)) {
      if (!Number.isSafeInteger(args.sinceId) || args.sinceId < 0) throw new DiagnosticsError(400, 'Invalid sinceId');
    } else id(args.sinceId);
  }
  if (args.sinceTimestamp !== undefined && (!Number.isSafeInteger(args.sinceTimestamp) || args.sinceTimestamp < 0)) throw new DiagnosticsError(400, 'Invalid sinceTimestamp');
  for (const key of ['episodeId', 'sessionId', 'id']) if (args[key] !== undefined) id(args[key]);
  if (action === 'timeline') id(args.episodeId);
  if (action === 'inspect') {
    id(args.id);
    if (!['trace', 'policy', 'world_model', 'episode', 'skill'].includes(args.kind)) throw new DiagnosticsError(400, 'Invalid record kind');
  }
  const statuses = action === 'episodes' ? ['open', 'closed'] : action === 'world_models' ? ['active', 'archived'] : ['candidate', 'active', 'archived'];
  if (args.status !== undefined && !statuses.includes(args.status)) throw new DiagnosticsError(400, 'Invalid status');
  if (args.query !== undefined && (typeof args.query !== 'string' || !args.query.trim() || args.query.length > 512)) throw new DiagnosticsError(400, 'Invalid query');
  if (args.q !== undefined && (typeof args.q !== 'string' || args.q.length > 512)) throw new DiagnosticsError(400, 'Invalid filter');
  if (args.ascending !== undefined && typeof args.ascending !== 'boolean') throw new DiagnosticsError(400, 'Invalid ordering');
  return { ...args, page, limit, offset: (page - 1) * limit };
}
function pageResult(args, total, items, extra = {}) {
  return { page: args.page, limit: args.limit, total, items, hasMore: total === null ? items.length === args.limit : args.offset + items.length < total, ...extra };
}

// Walk every path component, including configured-root ancestors; never follow links.
// A missing file is an empty scope, not an invitation to create one.
export async function diagnosticFile(engineRoot, parts) {
  const root = resolve(engineRoot), target = resolve(root, ...parts);
  const within = relative(root, target);
  if (isAbsolute(within) || within === '..' || within.startsWith('..' + sep)) throw new DiagnosticsError(403, 'Unsafe diagnostics path');
  const anchor = parse(target).root;
  let current = anchor;
  const components = relative(anchor, target).split(sep).filter(Boolean);
  for (let index = 0; index < components.length; index++) {
    current = join(current, components[index]);
    let stat;
    try { stat = await lstat(current); } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
    if (stat.isSymbolicLink() || (index < components.length - 1 ? !stat.isDirectory() : !stat.isFile())) throw new DiagnosticsError(403, 'Unsafe diagnostics path');
    if (index === components.length - 1 && stat.nlink > 1) throw new DiagnosticsError(403, 'Unsafe diagnostics file');
  }
  const canonical = await realpath(target);
  const equal = process.platform === 'win32' ? canonical.toLowerCase() === target.toLowerCase() : canonical === target;
  if (!equal) throw new DiagnosticsError(403, 'Unsafe diagnostics path');
  return target;
}
function sanitizedConfig(input) {
  const config = input?.config ?? input;
  const algorithm = {};
  for (const section of ['lightweightMemory', 'capture', 'reward', 'l2Induction', 'l3Abstraction', 'skill', 'feedback', 'session', 'retrieval']) {
    if (!object(config?.algorithm?.[section])) continue;
    algorithm[section] = {};
    for (const [key, value] of Object.entries(config.algorithm[section])) {
      if (!secretKey.test(key) && (typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value)))) algorithm[section][key] = value;
      // Config modes are enums, not arbitrary user-supplied strings.
      else if (['batchMode', 'reflectionContextMode', 'longEpisodeReflectMode', 'followUpMode', 'tagFilter', 'skillInjectionMode'].includes(key) && typeof value === 'string' && /^[a-z_]{1,40}$/.test(value)) algorithm[section][key] = value;
    }
  }
  return { known: Object.keys(algorithm).length > 0, source: ['configured', 'defaults'].includes(input?.source) ? input.source : Object.keys(algorithm).length ? 'provided' : 'unknown', algorithm };
}

function reader(db, namespace) {
  const schemas = new Map();
  const cols = table => {
    if (!Object.hasOwn(tables, table)) throw new DiagnosticsError(400, 'Invalid table');
    if (!schemas.has(table)) schemas.set(table, new Set(db.prepare(`PRAGMA table_info("${table}")`).all().map(row => row.name)));
    return schemas.get(table);
  };
  const where = table => {
    const columns = cols(table), clauses = [], params = [];
    if (columns.has('owner_agent_kind') && columns.has('owner_profile_id')) {
      clauses.push(table === 'api_logs'
        ? "((owner_agent_kind = ? AND owner_profile_id = ?) OR (owner_agent_kind = 'unknown' AND owner_profile_id = 'default'))"
        : '(owner_agent_kind = ? AND owner_profile_id = ?)');
      params.push(namespace.agentKind, namespace.profileId);
    }
    return { clauses, params };
  };
  const count = (table, condition = '', values = []) => {
    if (!cols(table).size) return null;
    const { clauses, params } = where(table);
    if (condition) clauses.push(condition);
    return db.prepare(`SELECT COUNT(*) AS n FROM "${table}"${clauses.length ? ' WHERE ' + clauses.join(' AND ') : ''}`).get(...params, ...values).n;
  };
  const group = (table, column) => {
    if (!cols(table).has(column)) return null;
    const { clauses, params } = where(table);
    return Object.fromEntries(db.prepare(`SELECT "${column}" AS k, COUNT(*) AS n FROM "${table}"${clauses.length ? ' WHERE ' + clauses.join(' AND ') : ''} GROUP BY "${column}"`).all(...params).map(row => [row.k, row.n]));
  };
  const list = (table, args, time, additional = '', extraParams = []) => {
    if (!cols(table).size) return { total: null, rows: [] };
    const columns = cols(table), filter = where(table);
    const add = (sql, ...values) => { filter.clauses.push(sql); filter.params.push(...values); };
    if (additional) add(additional, ...extraParams);
    if (args.status && columns.has('status')) add('status = ?', args.status);
    for (const [key, column] of [['episodeId', 'episode_id'], ['sessionId', 'session_id']]) if (args[key] && columns.has(column)) add(`"${column}" = ?`, args[key]);
    if (args.q) {
      const searchable = ['title', 'summary', 'user_text', 'agent_text', 'body'].filter(column => columns.has(column));
      if (searchable.length) add('(' + searchable.map(column => `instr(lower(COALESCE("${column}", '')), lower(?)) > 0`).join(' OR ') + ')', ...searchable.map(() => args.q));
    }
    const ascending = args.ascending ?? ['traces', 'api_logs'].includes(table);
    const direction = ascending ? 'ASC' : 'DESC', operator = ascending ? '>' : '<';
    const timestamp = columns.has(time) ? `"${time}"` : 'id';
    if (args.sinceTimestamp !== undefined) add(`${timestamp} > ?`, args.sinceTimestamp);
    if (args.sinceId !== undefined) {
      if (table === 'api_logs') add('id > ?', args.sinceId);
      else {
        const base = filter.clauses.length ? filter.clauses.join(' AND ') + ' AND ' : '';
        const cursor = db.prepare(`SELECT id, ${timestamp} AS cursor_time FROM "${table}" WHERE ${base}id = ?`).get(...filter.params, args.sinceId);
        if (!cursor) throw new DiagnosticsError(400, 'Cursor not found in scope');
        add(`(${timestamp} ${operator} ? OR (${timestamp} = ? AND id ${operator} ?))`, cursor.cursor_time, cursor.cursor_time, cursor.id);
      }
    }
    const suffix = filter.clauses.length ? ' WHERE ' + filter.clauses.join(' AND ') : '';
    const total = db.prepare(`SELECT COUNT(*) AS n FROM "${table}"${suffix}`).get(...filter.params).n;
    const selected = tables[table].filter(column => columns.has(column)).map(column => `"${column}"`).join(', ');
    const order = table === 'api_logs' ? `id ${direction}` : `${timestamp} ${direction}, id ${direction}`;
    const rows = db.prepare(`SELECT ${selected} FROM "${table}"${suffix} ORDER BY ${order} LIMIT ? OFFSET ?`).all(...filter.params, args.limit, args.offset);
    return { total, rows };
  };
  const get = (table, recordId) => {
    const columns = cols(table);
    if (!columns.size) return null;
    const filter = where(table);
    const selected = tables[table].filter(column => columns.has(column)).map(column => `"${column}"`).join(', ');
    return db.prepare(`SELECT ${selected} FROM "${table}" WHERE ${filter.clauses.length ? filter.clauses.join(' AND ') + ' AND ' : ''}id = ?`).get(...filter.params, recordId) ?? null;
  };
  return { db, cols, where, count, group, list, get };
}
function record(row) {
  const result = {}, truncatedFields = [], budget = { left: 128000 };
  for (const [key, value] of Object.entries(row)) {
    const name = camel(key.replace(/_json$/, ''));
    const parsed = key.endsWith('_json') ? json(value) : value;
    result[name] = safe(parsed, 0, budget);
    if (typeof parsed === 'string' && parsed.length > 48000) truncatedFields.push(name);
  }
  if ('skillEligible' in result) result.skillEligible = result.skillEligible === 1;
  if ('toolCalls' in result) {
    result.role ??= 'exchange';
    result.roleSource = 'role' in row ? 'stored' : 'inferred';
    result.roles = [...(result.userText ? ['user'] : []), ...(result.agentText ? ['assistant'] : []), ...(result.toolCalls?.length ? ['tool'] : [])];
  }
  if (truncatedFields.length) result.truncatedFields = truncatedFields;
  return result;
}
function policyEvidence(row, skillConfig) {
  const item = record(row), reasons = [];
  if (item.status !== 'active') reasons.push('policy_not_active');
  for (const [key, threshold] of [['support', 'minSupport'], ['gain', 'minGain']]) {
    if (number(item[key]) === null || number(skillConfig?.[threshold]) === null) reasons.push(`${key}_threshold_unknown`);
    else if (item[key] < skillConfig[threshold]) reasons.push(`${key}_below_threshold`);
  }
  if (item.skillEligible === false || ['failure_avoidance', 'repair_instruction', 'preference'].includes(item.experienceType) || (item.evidencePolarity && !['positive', 'mixed'].includes(item.evidencePolarity))) reasons.push('no_success_anchor');
  return { ...item, eligible: reasons.some(reason => reason.endsWith('_unknown')) ? null : reasons.length === 0, reasons, thresholds: { minSupport: number(skillConfig?.minSupport), minGain: number(skillConfig?.minGain) }, eligibilityScope: 'policy_gates_only; existing-skill freshness and draft verification not evaluated' };
}
function skillEvidence(row, config) {
  const item = record(row), reasons = [];
  if (item.status === 'candidate') {
    if (number(config?.candidateTrials) === null || number(item.trialsAttempted) === null) reasons.push('trial_requirement_unknown');
    else if (item.trialsAttempted < config.candidateTrials) reasons.push('needs_candidate_trials');
    if (number(config?.minEtaForRetrieval) === null || number(item.eta) === null) reasons.push('eta_threshold_unknown');
    else if (item.eta < config.minEtaForRetrieval) reasons.push('eta_below_promotion_threshold');
  }
  if (item.status === 'archived') reasons.push('skill_archived');
  return { ...item, reasons, thresholds: { candidateTrials: number(config?.candidateTrials), minEtaForRetrieval: number(config?.minEtaForRetrieval), archiveEta: number(config?.archiveEta) } };
}
function event(row) {
  const input = json(row.input_json, {}), output = json(row.output_json, {}), metadata = {};
  for (const key of ['op', 'phase', 'status', 'provider', 'model', 'error', 'errorCode', 'message']) {
    const value = output?.[key] ?? input?.[key];
    if (['string', 'number', 'boolean'].includes(typeof value)) metadata[key] = typeof value === 'string' ? redactText(value, key === 'error' ? 512 : 120) : value;
    else if (key === 'error' && object(value)) metadata.error = { code: typeof value.code === 'string' ? redactText(value.code, 120) : null };
  }
  return { id: row.id, ts: row.called_at, op: redactText(row.tool_name, 120), success: Boolean(row.success), status: row.success ? 'ok' : 'error', durationMs: row.duration_ms, ...metadata };
}
function candidates(value) {
  return (Array.isArray(value) ? value : []).slice(0, 50).map((entry, index) => ({
    refId: typeof entry?.refId === 'string' ? redactText(entry.refId, 180) : null,
    refKind: typeof entry?.refKind === 'string' ? redactText(entry.refKind, 40) : null,
    tier: number(entry?.tier), rank: number(entry?.rank) ?? index + 1, score: number(entry?.score),
    reason: typeof entry?.reason === 'string' ? redactText(entry.reason, 1000) : null,
    reasonKnown: typeof entry?.reason === 'string',
    snippet: typeof entry?.snippet === 'string' ? redactText(entry.snippet, 2000) : null,
    sourceTraceId: typeof entry?.sourceTraceId === 'string' ? redactText(entry.sourceTraceId, 180) : null,
  }));
}
function retrieval(row) {
  const input = json(row.input_json, {}), output = json(row.output_json, {});
  // Do not forward arbitrary log JSON, prompts, headers, model endpoints or credentials.
  const stats = {};
  for (const [key, value] of Object.entries(object(output?.stats) ? output.stats : {}).slice(0, 50)) {
    if (!secretKey.test(key) && (typeof value === 'boolean' || number(value) !== null)) stats[key] = value;
  }
  return {
    ...event(row), query: typeof input?.query === 'string' ? redactText(input.query, 4000) : null,
    input: { type: typeof input?.type === 'string' ? redactText(input.type, 40) : null, sessionId: typeof input?.sessionId === 'string' ? redactText(input.sessionId, 180) : null, episodeId: typeof input?.episodeId === 'string' ? redactText(input.episodeId, 180) : null, topK: Object.fromEntries(['tier1', 'tier2', 'tier3'].filter(key => number(input?.topK?.[key]) !== null).map(key => [key, input.topK[key]])) },
    candidates: candidates(output?.candidates), hubCandidates: candidates(output?.hubCandidates), filtered: candidates(output?.filtered), droppedByLlm: candidates(output?.droppedByLlm), stats,
    reasonsKnown: [...(Array.isArray(output?.candidates) ? output.candidates : []), ...(Array.isArray(output?.filtered) ? output.filtered : []), ...(Array.isArray(output?.droppedByLlm) ? output.droppedByLlm : [])].some(item => typeof item?.reason === 'string'),
    note: 'Ranks are stored array order unless explicitly recorded. Missing reasons are unknown; no retrieval or model was invoked.',
  };
}
function overview(read, args, thresholds) {
  const counts = {};
  for (const [key, table] of Object.entries({ sessions: 'sessions', episodes: 'episodes', traces: 'traces', policies: 'policies', worldModels: 'world_model', skills: 'skills', feedback: 'feedback', candidates: 'l2_candidate_pool', skillTrials: 'skill_trials', apiLogs: 'api_logs' })) counts[key] = read.count(table);
  counts.skillsByStatus = read.group('skills', 'status');
  counts.policiesByStatus = read.group('policies', 'status');
  counts.episodesByStatus = read.group('episodes', 'status');
  counts.trialsByStatus = read.group('skill_trials', 'status');
  const rewards = {
    scoredEpisodes: read.cols('episodes').has('r_task') ? read.count('episodes', 'r_task IS NOT NULL') : null,
    scoredTraces: read.cols('traces').has('r_human') ? read.count('traces', 'r_human IS NOT NULL') : null,
    positiveValueTraces: read.cols('traces').has('value') ? read.count('traces', 'value > 0') : null,
    feedbackByPolarity: read.group('feedback', 'polarity'),
  };
  const skill = thresholds.algorithm.skill;
  const gate = (key, actual, threshold, reason) => ({ key, actual, threshold, status: actual === null || threshold === null ? 'unknown' : actual >= threshold ? 'pass' : 'blocked', reason });
  const gates = [
    gate('captured_traces', counts.traces, 1, 'Skill learning needs captured evidence.'),
    gate('scored_episodes', rewards.scoredEpisodes, 1, 'Persisted task rewards are evidence; missing rewards do not prove a model failure.'),
    gate('active_policies', counts.policiesByStatus === null ? null : counts.policiesByStatus.active ?? 0, 1, 'Only active policies with success anchors can crystallize.'),
  ];
  const policyRows = read.list('policies', args, 'updated_at'), skillRows = read.list('skills', args, 'updated_at');
  const generation = {
    known: false,
    reason: counts.skills === null ? 'skill_state_unknown' : counts.skills > 0 ? 'skills_exist; inspect candidate trials and eta' : counts.traces === 0 ? 'no_captured_traces' : rewards.scoredEpisodes === 0 ? 'no_persisted_task_rewards' : counts.policies === 0 ? 'no_induced_policies' : 'inspect_policy_gates; exact_pipeline_state_unknown',
    gates,
    learningMode: thresholds.algorithm.lightweightMemory?.enabled === true ? 'lightweight' : thresholds.algorithm.lightweightMemory?.enabled === false ? 'full' : 'unknown',
    policies: pageResult(args, policyRows.total, policyRows.rows.map(row => policyEvidence(row, skill))),
    skills: pageResult(args, skillRows.total, skillRows.rows.map(row => skillEvidence(row, skill))),
    unknown: ['pending background work', 'LLM availability', 'draft verification', 'existing-skill freshness', 'unrecorded failures'],
  };
  return { status: 'ok', readOnly: true, counts, thresholds, rewards, generation };
}
function episode(read, row) {
  const { meta_json, ...publicRow } = row, item = record(publicRow), meta = json(meta_json, {});
  // Metadata is selected, not forwarded wholesale: it can contain user content.
  item.traceCount = read.count('traces', 'episode_id = ?', [row.id]);
  item.rewardKnown = number(item.rTask) !== null;
  item.rewardSkipped = typeof meta?.reward?.skipped === 'boolean' ? meta.reward.skipped : null;
  item.rewardReason = typeof meta?.reward?.reason === 'string' ? redactText(meta.reward.reason, 1000) : null;
  item.rewardDirty = !!meta?.rewardDirty && !item.rewardSkipped;
  const attempt = meta?.piRecovery;
  item.lastRecovery = ['running', 'failed', 'scored', 'skipped'].includes(attempt?.status) ? {
    status: attempt.status === 'running' ? 'unfinished' : attempt.status,
    startedAt: number(attempt.startedAt), finishedAt: number(attempt.finishedAt),
  } : null;
  for (const key of ['closeReason', 'topicState', 'pauseReason', 'abandonReason']) item[key] = typeof meta?.[key] === 'string' ? redactText(meta[key], 240) : null;
  const first = read.list('traces', { page: 1, limit: 1, offset: 0, episodeId: row.id, ascending: true }, 'ts').rows[0];
  item.preview = first ? redactText(first.summary || first.user_text || first.agent_text || '', 600) : null;
  return item;
}
function runRead(db, namespace, action, args, thresholds) {
  const read = reader(db, namespace);
  if (action === 'diagnostics') return overview(read, args, thresholds);
  if (action === 'inspect') {
    const table = { trace: 'traces', policy: 'policies', world_model: 'world_model', episode: 'episodes', skill: 'skills' }[args.kind];
    const row = read.get(table, args.id);
    if (!row) throw new DiagnosticsError(404, 'Record not found');
    return decorate(read, table, row, thresholds);
  }
  if (action === 'retrieval_debug' && args.query !== undefined) return lexical(read, args);
  const table = { episodes: 'episodes', skills: 'skills', timeline: 'traces', traces: 'traces', policies: 'policies', world_models: 'world_model', events: 'api_logs', retrieval_debug: 'api_logs' }[action];
  const time = { episodes: 'started_at', traces: 'ts', policies: 'updated_at', skills: 'updated_at', world_model: 'updated_at', api_logs: 'called_at' }[table];
  const found = read.list(table, args, time, action === 'retrieval_debug' ? 'tool_name = ?' : '', action === 'retrieval_debug' ? ['memos_search'] : []);
  const items = found.rows.map(row => action === 'events' ? event(row) : action === 'retrieval_debug' ? retrieval(row) : decorate(read, table, row, thresholds));
  const last = found.rows.at(-1);
  return pageResult(args, found.total, items, {
    status: found.total === null ? 'table_unavailable' : 'ok', readOnly: true,
    nextCursor: last ? { sinceId: last.id } : args.sinceId !== undefined ? { sinceId: args.sinceId } : null,
    ...(action === 'retrieval_debug' ? { mode: 'stored', reasons: 'Only persisted reasons are available.' } : {}),
  });
}
function decorate(read, table, row, thresholds) {
  if (table === 'policies') return policyEvidence(row, thresholds.algorithm.skill);
  if (table === 'skills') return skillEvidence(row, thresholds.algorithm.skill);
  if (table === 'episodes') return episode(read, row);
  const item = record(row);
  if (table === 'traces') {
    const parent = read.get('episodes', row.episode_id);
    item.episodeStatus = parent?.status ?? null;
    item.episodeRTask = parent?.r_task ?? null;
    item.rewardKnown = number(item.rHuman) !== null;
  }
  return item;
}
function lexical(read, args, recall = false) {
  // Local substring diagnostics, not an emulation of vector/MMR/LLM retrieval.
  if (args.sinceId !== undefined) throw new DiagnosticsError(400, 'Lexical diagnostics use page or sinceTimestamp, not sinceId');
  const sources = [['traces', 'trace', ['summary', 'user_text', 'agent_text'], 'ts'], ['policies', 'policy', ['title', 'trigger', 'procedure'], 'updated_at'], ['world_model', 'world_model', ['title', 'body'], 'updated_at'], ['skills', 'skill', ['name'], 'updated_at']];
  const selects = [], params = [];
  for (const [table, kind, fields, time] of sources) {
    const columns = read.cols(table), available = fields.filter(field => columns.has(field));
    if (recall && (!columns.has('owner_agent_kind') || !columns.has('owner_profile_id'))) continue;
    if (!available.length) continue;
    const filter = read.where(table);
    if (recall && columns.has('owner_workspace_id')) filter.clauses.push('owner_workspace_id IS NULL');
    if (recall && columns.has('status')) filter.clauses.push("status <> 'archived'");
    filter.clauses.push('(' + available.map(field => `instr(lower(COALESCE("${field}", '')), lower(?)) > 0`).join(' OR ') + ')');
    filter.params.push(...available.map(() => args.query.trim()));
    if (args.sinceTimestamp !== undefined) {
      if (!columns.has(time)) continue;
      filter.clauses.push(`"${time}" > ?`); filter.params.push(args.sinceTimestamp);
    }
    selects.push(`SELECT id AS ref_id, '${kind}' AS ref_kind, substr(COALESCE(${available.map(field => `NULLIF("${field}", '')`).join(', ')}, ''), 1, 2000) AS snippet FROM "${table}" WHERE ${filter.clauses.join(' AND ')}`);
    params.push(...filter.params);
  }
  const union = selects.join(' UNION ALL ');
  const total = union ? read.db.prepare(`SELECT COUNT(*) AS n FROM (${union})`).get(...params).n : 0;
  const found = union ? read.db.prepare(`SELECT * FROM (${union}) ORDER BY ref_kind, ref_id LIMIT ? OFFSET ?`).all(...params, args.limit, args.offset) : [];
  return pageResult(args, total, found.map((row, index) => ({ refId: redactText(row.ref_id, 180), refKind: row.ref_kind, rank: args.offset + index + 1, score: null, reason: 'literal_substring_match', reasonKnown: true, snippet: redactText(row.snippet, 2000) })), { status: 'ok', readOnly: true, mode: 'lexical', query: redactText(args.query, 512), nextCursor: null, note: 'Deterministic local case-insensitive substring matches, ordered by kind/id. Scores, vector ranks, MMR and LLM reasons are not known; this is not production retrieval.' });
}

export async function readLiteralSkillRecall(file, namespace, query) {
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(file, { readOnly: true, allowExtension: false });
  try {
    db.exec('PRAGMA query_only = ON; PRAGMA trusted_schema = OFF;');
    const args = validateDiagnosticsArgs('retrieval_debug', { query: query.slice(0, 512), page: 1, limit: 8 });
    return lexical(reader(db, namespace), args, true).items;
  } finally { db.close(); }
}

export function createSkillDiagnostics({ engineRoot, getConfig = async () => null, openDatabase } = {}) {
  if (typeof engineRoot !== 'string' || !engineRoot) throw new TypeError('Expected a trusted engine root');
  const root = resolve(engineRoot);
  return async (namespace, action, input = {}) => {
    if (namespace?.agentKind !== 'pi-desktop' || !/^[a-f0-9]{64}$/.test(namespace?.profileId ?? '')) throw new DiagnosticsError(400, 'Invalid diagnostics scope');
    const args = validateDiagnosticsArgs(action, input);
    const file = await diagnosticFile(root, ['scopes', namespace.profileId, 'data', 'memos.db']);
    let thresholds;
    try { thresholds = sanitizedConfig(await getConfig(namespace)); }
    catch { thresholds = { known: false, source: 'unknown', algorithm: {}, error: 'configuration_unavailable' }; }
    if (!file) {
      if (action === 'inspect') throw new DiagnosticsError(404, 'Record not found');
      if (action === 'diagnostics') return { status: 'scope_missing', readOnly: true, counts: null, thresholds, rewards: null, generation: { known: false, reason: 'scope_missing', gates: [], unknown: ['No scope database exists; diagnostics did not initialize it.'] } };
      return pageResult(args, 0, [], { status: 'scope_missing', readOnly: true, nextCursor: null });
    }
    for (const suffix of ['-wal', '-shm', '-journal']) await diagnosticFile(root, ['scopes', namespace.profileId, 'data', 'memos.db' + suffix]);
    // Detect replacement between validation and open; no SQLite extensions/ATTACH/migrations.
    const before = await lstat(file);
    let db;
    try {
      const open = openDatabase ?? (async filename => {
        const { DatabaseSync } = await import('node:sqlite');
        return new DatabaseSync(toNamespacedPath(filename), { readOnly: true, allowExtension: false });
      });
      db = await open(file, { readOnly: true });
      const checked = await diagnosticFile(root, ['scopes', namespace.profileId, 'data', 'memos.db']);
      const after = checked ? await lstat(checked) : null;
      if (!after || before.dev !== after.dev || before.ino !== after.ino) throw new DiagnosticsError(403, 'Diagnostics file changed');
      db.exec('PRAGMA query_only = ON; PRAGMA trusted_schema = OFF; BEGIN;');
      return runRead(db, namespace, action, args, thresholds);
    } finally { db?.close(); }
  };
}

// Optional fallback for an ALREADY initialized core. Never open a core to serve a read.
// The real core timeline is capped at 500; the disk provider is authoritative for full pagination.
export async function readExistingSkillCore(core, namespace, action, input) {
  const args = validateDiagnosticsArgs(action, input);
  if (!core) throw new DiagnosticsError(503, 'Read-only diagnostics provider unavailable');
  if (action === 'inspect') {
    const method = { trace: 'getTrace', policy: 'getPolicy', world_model: 'getWorldModel' }[args.kind];
    if (!method || typeof core[method] !== 'function') throw new DiagnosticsError(503, 'Read-only diagnostics provider unavailable');
    const row = await core[method](args.id, namespace);
    if (!row) throw new DiagnosticsError(404, 'Record not found');
    return safe(row);
  }
  if (action === 'timeline' && typeof core.timeline === 'function') {
    const rows = await core.timeline({ episodeId: args.episodeId, namespace });
    const filtered = rows.filter(row => (args.sinceTimestamp === undefined || row.ts > args.sinceTimestamp));
    const cursor = args.sinceId === undefined ? -1 : filtered.findIndex(row => row.id === args.sinceId);
    if (args.sinceId !== undefined && cursor < 0) throw new DiagnosticsError(400, 'Cursor not found in scope');
    const remaining = filtered.slice(cursor + 1);
    return pageResult(args, remaining.length, remaining.slice(args.offset, args.offset + args.limit).map(row => safe(row)), { status: 'ok', readOnly: true, source: 'core', completeness: 'core_limit' });
  }
  const methods = { policies: ['listPolicies', 'countPolicies'], world_models: ['listWorldModels', 'countWorldModels'], episodes: ['listEpisodes', 'countEpisodes'], traces: ['listTraces', 'countTraces'] }[action];
  if (methods && typeof core[methods[0]] === 'function' && args.sinceId === undefined && args.sinceTimestamp === undefined) {
    const query = { ...args, ownerAgentKind: namespace.agentKind, ownerProfileId: namespace.profileId };
    const rows = await core[methods[0]](query);
    const total = typeof core[methods[1]] === 'function' ? await core[methods[1]](query) : null;
    return pageResult(args, total, rows.slice(0, args.limit).map(row => safe(row)), { status: 'ok', readOnly: true, source: 'core' });
  }
  throw new DiagnosticsError(503, 'Read-only diagnostics provider unavailable');
}
