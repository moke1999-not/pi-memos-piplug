import { readLiteralSkillRecall } from './skill-diagnostics.mjs';
import { withRecallSnapshot } from './skill-recall-storage.mjs';

function embeddingEndpoint(config) {
  if (config?.provider !== 'openai_compatible' || !config.model?.trim() || !config.apiKey?.trim() ||
      config.openRouter || Object.keys(config.headers ?? {}).length) return null;
  try {
    const url = new URL(config.endpoint);
    if (url.username || url.password || url.search || url.hash ||
        !(url.protocol === 'https:' || url.protocol === 'http:' && url.hostname === '127.0.0.1')) return null;
    const path = url.pathname.replace(/\/+$/, '');
    url.pathname = path.endsWith('/embeddings') ? path : path + '/embeddings';
    return url.href;
  } catch { return null; }
}

// Only a query is sent. This path never starts a local model, re-embeds history or retries a request.
function queryEmbedder(engine, config, current, signal, deadlineAt) {
  const endpoint = embeddingEndpoint(config);
  if (!endpoint) return null;
  const timeout = AbortSignal.timeout(Math.max(0, Math.min(1800, deadlineAt - Date.now())));
  const requestSignal = AbortSignal.any([signal, timeout]);
  return engine.createEmbedderWithProvider({ ...config, maxRetries: 0 }, {
    name: 'openai_compatible',
    async embed(texts, role) {
      requestSignal.throwIfAborted();
      if (role !== 'query' || !await current()) throw new Error('Recall embedding connection changed');
      requestSignal.throwIfAborted();
      const response = await fetch(endpoint, {
        method: 'POST', redirect: 'error', signal: requestSignal,
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + config.apiKey },
        body: JSON.stringify({ model: config.model, input: texts }),
      });
      if (!response.ok) { await response.body?.cancel(); throw new Error('Recall embedding request failed'); }
      const chunks = []; let size = 0;
      for await (const chunk of response.body) {
        size += chunk.length;
        if (size > 1024 * 1024) { await response.body.cancel().catch(() => {}); throw new Error('Recall embedding response too large'); }
        chunks.push(chunk);
      }
      const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if (!Array.isArray(payload.data) || payload.data.length !== texts.length) throw new Error('Invalid recall embedding response');
      const vectors = payload.data.map((row, index) => {
        if (row.index !== undefined && row.index !== index || !Array.isArray(row.embedding) || !row.embedding.length ||
            row.embedding.length > 16384 || row.embedding.some(value => typeof value !== 'number' || !Number.isFinite(value))) throw new Error('Invalid recall query vector');
        return row.embedding;
      });
      requestSignal.throwIfAborted();
      if (!await current()) throw new Error('Recall embedding connection changed');
      return vectors;
    },
  });
}

async function retrieve(file, engine, namespace, turn, snapshot, current, signal, deadlineAt, keywordOnly) {
  const db = engine.openDb({ filepath: file, agent: namespace.agentKind, readonly: true, busyTimeoutMs: 50 });
  let embedder;
  try {
    db.exec('PRAGMA temp_store = MEMORY; PRAGMA trusted_schema = OFF;');
    const repos = engine.makeRepos(db);
    // Scope every channel before ranking, including upstream methods without namespace options.
    for (const table of ['traces', 'policies', 'world_model', 'skills']) db.exec(
      `CREATE TEMP VIEW ${table} AS SELECT * FROM main.${table} WHERE owner_agent_kind = 'pi-desktop' AND owner_profile_id = '${namespace.profileId}' AND owner_workspace_id IS NULL`,
    );
    db.exec('PRAGMA query_only = ON;');
    const config = snapshot.config;
    const algorithm = engine.extractAlgorithmConfig({ config });
    algorithm.retrieval.llmFilterEnabled = false;
    algorithm.retrieval.skillInjectionMode = 'summary';
    embedder = keywordOnly ? null : queryEmbedder(engine, config.embedding, current, signal, deadlineAt);
    const deps = engine.buildRetrievalDeps({ repos, namespace, config, embedder, now: Date.now }, algorithm);
    // The fixed upstream adapter forwards policy vectors but omits both keyword methods.
    deps.repos.policies.searchByText = repos.policies.searchByText;
    deps.repos.policies.searchByPattern = repos.policies.searchByPattern;
    if (!embedder) deps.embedder = { embed: async () => null };
    const { packet, stats } = await engine.turnStartRetrieve(deps, {
      agent: namespace.agentKind, sessionId: turn.sessionId, episodeId: '', reason: 'turn_start',
      userText: turn.userText, recentToolCalls: [], failureCount: 0,
    }, { signal, deadlineAt, limit: 8 });
    signal.throwIfAborted();
    if (Date.now() >= deadlineAt || !await current()) return null;
    return { ...packet, recallMode: embedder && stats.embedding?.ok ? 'readonly_hybrid' : 'readonly_keyword' };
  } finally {
    try { await embedder?.close(); } finally { db.close(); }
  }
}

export function createSkillRecall({ engineRoot, loadEngine, getConfig }) {
  return async (namespace, turn, { signal, deadlineAt = Date.now() + 2500, literalOnly = false, keywordOnly = false } = {}) => {
    if (namespace?.agentKind !== 'pi-desktop' || !/^[a-f0-9]{64}$/.test(namespace.profileId ?? '')) throw new Error('Invalid recall scope');
    signal?.throwIfAborted();
    const remaining = deadlineAt - Date.now();
    if (remaining <= 0) throw new DOMException('Recall deadline exceeded', 'TimeoutError');
    const timeout = AbortSignal.timeout(remaining);
    const budget = signal ? AbortSignal.any([signal, timeout]) : timeout;
    return withRecallSnapshot(engineRoot, namespace.profileId, budget, async file => {
      if (!literalOnly) {
        try {
          const snapshot = await getConfig(namespace);
          if (snapshot) {
            const current = async () => {
              const fresh = await getConfig(namespace);
              return fresh?.revision === snapshot.revision && JSON.stringify(fresh?.config) === JSON.stringify(snapshot.config);
            };
            const engine = await loadEngine();
            budget.throwIfAborted();
            const packet = await retrieve(file, engine, namespace, turn, snapshot, current, budget, deadlineAt, keywordOnly);
            if (packet) return packet;
          }
        } catch { budget.throwIfAborted(); }
      }
      const items = await readLiteralSkillRecall(file, namespace, turn.userText);
      budget.throwIfAborted();
      return { recallMode: 'local_literal', snippets: items.map(({ snippet, ...item }) => ({ ...item, body: snippet })) };
    });
  };
}
