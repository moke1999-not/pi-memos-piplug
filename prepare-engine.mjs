import { readFile, rename, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const packageName = '@memtensor/memos-local-plugin';
const version = '2.0.16-beta.1';
const original = 'const upsert = db.prepare(buildInsert({ table: "skills", columns: COLUMNS, onConflict: "replace" }));';
const corrected = [
  'const upsert = db.prepare(buildInsert({ table: "skills", columns: COLUMNS }) +',
  '        " ON CONFLICT(id) DO UPDATE SET " + COLUMNS.filter((name) => name !== "id").map((name) => {',
  '            const value = "excluded." + name;',
  '            if (["trials_attempted", "trials_passed", "eta"].includes(name)) {',
  '                return name + "=CASE WHEN excluded.version > skills.version AND skills.trials_attempted > excluded.trials_attempted THEN skills." + name + " ELSE " + value + " END";',
  '            }',
  '            return name + "=" + value;',
  '        }).join(", "));',
].join('\n');

export async function prepareSkillStorage(directory, apply = false) {
  const requireEngine = createRequire(join(directory, 'package.json'));
  const manifestPath = requireEngine.resolve(packageName + '/package.json');
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  if (manifest.version !== version) throw new Error('Install the locked MemOS engine version ' + version);
  const patches = [
    ["dist/core/storage/repos/skills.js", original, corrected],
    ['dist/core/llm/client.js', [
      'const maxMalformedRetries = Math.max(0, opts.malformedRetries ?? 1);',
      'const maxMalformedRetries = config.provider === "host" ? 0 : Math.max(0, opts.malformedRetries ?? 1);',
    ], 'const maxMalformedRetries = config.provider === "host" || isRecovering() ? 0 : Math.max(0, opts.malformedRetries ?? 1);'],
    ...['llm', 'embedding'].map(folder => [
      `dist/core/${folder}/fetcher.js`,
      'import { ERROR_CODES, MemosError } from "../../agent-contract/errors.js";',
      'import { ERROR_CODES, MemosError } from "../../agent-contract/errors.js";\nimport { isRecovering, recoveryFetch } from "../pipeline/pi-recovery.mjs";',
    ]),
    ['dist/core/llm/client.js', ['import { ERROR_CODES, MemosError } from "../../agent-contract/errors.js";\nimport { isRecovering } from "../pipeline/pi-recovery.mjs";', 'import { ERROR_CODES, MemosError } from "../../agent-contract/errors.js";'], 'import { ERROR_CODES, MemosError } from "../../agent-contract/errors.js";\nimport { isRecovering, recoveryModelCall } from "../pipeline/pi-recovery.mjs";'],
    ['dist/core/llm/fetcher.js', 'export async function httpPostJson(opts) {\n    let attempt', 'export async function httpPostJson(opts) {\n    if (isRecovering()) opts = { ...opts, maxRetries: 0 };\n    let attempt'],
    ['dist/core/embedding/fetcher.js', 'const maxRetries = opts.maxRetries ?? 2;', 'const maxRetries = isRecovering() ? 0 : (opts.maxRetries ?? 2);'],
    ...['llm', 'embedding'].map(folder => [`dist/core/${folder}/fetcher.js`, '            const resp = await fetch(opts.url, {', '            const resp = await recoveryFetch(opts.url, {']),
    ['dist/core/llm/fetcher.js', '\n    const resp = await fetch(opts.url, {', '\n    const resp = await recoveryFetch(opts.url, {'],
    ['dist/core/storage/repos/embedding_retry_queue.js', 'export function makeEmbeddingRetryQueueRepo(db) {', 'import { isRecovering } from "../../pipeline/pi-recovery.mjs";\nexport function makeEmbeddingRetryQueueRepo(db) {'],
    ['dist/core/storage/repos/embedding_retry_queue.js', '        enqueue(input) {', '        enqueue(input) {\n            if (isRecovering()) return;'],
    ["dist/core/storage/repos/skills.js",
      'getByName(name) {\n            const r = selectByName.get({ name });',
      'getByName(name, owner) {\n            const r = owner ? db.prepare(`SELECT ${COLUMNS.join(", ")} FROM skills WHERE name=@name AND owner_agent_kind=@agent AND owner_profile_id=@profile`).get({ name, agent: owner.ownerAgentKind, profile: owner.ownerProfileId }) : selectByName.get({ name });'],
    ["dist/core/skill/skill.js",
      '        repos.skills.upsert(row);',
      [
        '        const nameOwner = repos.skills.getByName(row.name, row);',
        '        if (nameOwner && nameOwner.id !== row.id) {',
        '            rejected += 1;',
        '            warnings.push({ policyId: decision.policy.id, reason: "skill-name-conflict" });',
        '            bus.emit({ kind: "skill.failed", at: nowMs(), policyId: decision.policy.id, stage: "crystallize", reason: "skill-name-conflict" });',
        '            continue;',
        '        }',
        '        repos.skills.upsert(row);',
      ].join('\n')],
    ["dist/core/skill/skill.js",
      '        if (s.status === "archived")\n            continue;',
      '        // Archived skills stay indexed so lifecycle decisions cannot silently recreate them.'],
    ["dist/core/skill/eligibility.js",
      '    if (existing && existing.status !== "archived") {',
      '    if (existing?.status === "archived") {\n        return { policy, existingSkill: existing, action: "skip", reason: "skill.archived; explicit reactivation required" };\n    }\n    if (existing && existing.status !== "archived") {'],
    ["dist/core/pipeline/memory-core.js", 'import { randomUUID } from "node:crypto";', 'import { randomUUID } from "node:crypto";\nimport { createGovernance } from "./pi-governance.mjs";'],
    ["dist/core/pipeline/memory-core.js", '        updatePolicy,', '        governRecord: createGovernance(handle, { ensureLive, ownedByCurrent }),\n        updatePolicy,'],
    ["dist/core/pipeline/memory-core.js", 'import { createGovernance } from "./pi-governance.mjs";', 'import { createGovernance } from "./pi-governance.mjs";\nimport { createEpisodeRecovery } from "./pi-recovery.mjs";'],
    ["dist/core/pipeline/memory-core.js", '        waitForStartupRecovery: () => startupRecoveryPromise,', '        waitForStartupRecovery: () => startupRecoveryPromise,\n        episodeRecovery: createEpisodeRecovery(handle, { ensureLive, ownedByCurrent, rewardWasSkipped, episodeRewardIsDirty, recoverOpenEpisodesAsSessionEnd, recoverDirtyClosedEpisodes }),'],
    ['dist/core/pipeline/memory-core.js', 'async function recoverOpenEpisodesAsSessionEnd(orphans) {', 'async function recoverOpenEpisodesAsSessionEnd(orphans, allowRewardFallback = true) {'],
    ['dist/core/pipeline/memory-core.js', 'for (const episodeId of needsRewardFallback) {', 'for (const episodeId of allowRewardFallback ? needsRewardFallback : []) {'],
    ['dist/core/llm/client.js',
      '        complete,\n        completeJson,',
      '        complete: (...args) => recoveryModelCall(() => complete(...args)),\n        completeJson: (...args) => recoveryModelCall(() => completeJson(...args)),'],
    ['dist/core/reward/human-scorer.js',
      'import { REWARD_R_HUMAN_PROMPT } from "../llm/prompts/reward.js";',
      'import { REWARD_R_HUMAN_PROMPT } from "../llm/prompts/reward.js";\nimport { isRecovering, failRecovery } from "../pipeline/pi-recovery.mjs";'],
    ['dist/core/reward/human-scorer.js',
      '    if (!hasLlm) {',
      '    if (!hasLlm) {\n        if (isRecovering()) throw failRecovery();'],
    ['dist/core/reward/human-scorer.js',
      '        const fallback = heuristicScore(input.feedback);',
      '        if (isRecovering()) throw failRecovery();\n        const fallback = heuristicScore(input.feedback);'],
    ...['capture/capture.js', 'reward/reward.js'].map(file => [
      `dist/core/${file}`,
      'import { rootLogger } from "../logger/index.js";',
      'import { rootLogger } from "../logger/index.js";\nimport { checkRecovery } from "../pipeline/pi-recovery.mjs";',
    ]),
    ['dist/core/capture/capture.js',
      '        const reflectMs = now() - reflectStart;',
      '        await checkRecovery();\n        const reflectMs = now() - reflectStart;'],
    ['dist/core/reward/reward.js',
      '        tMetrics.score = now() - tScoreStart;',
      '        await checkRecovery();\n        tMetrics.score = now() - tScoreStart;'],
    ...['policies', 'world_model'].map(table => [
      `dist/core/storage/repos/${table}.js`,
      '            sets.push("edited_at = @edited_at");',
      '            sets.push("vec = NULL", "updated_at = @edited_at", "edited_at = @edited_at");',
    ]),
    ['dist/core/pipeline/memory-core.js',
      'async function embeddingMaintenanceStats() {\n        ensureLive();\n        await ensureEmbeddingDimensionKnown();\n        return computeEmbeddingMaintenanceStats();',
      'async function embeddingMaintenanceStats() {\n        ensureLive();\n        return computeEmbeddingMaintenanceStats();'],
    ['dist/core/pipeline/memory-core.js',
      'const raw = embeddingMaintenanceCounts(handle.db, { expectedByteLen });',
      'const raw = embeddingMaintenanceCounts(handle.db, { expectedByteLen, owner: activeNamespace });'],
    ['dist/core/storage/repos/embedding_maintenance.js',
      'function slotSql(table, column, extraWhere = "") {\n    const clauses = [];',
      'function slotSql(table, column, extraWhere = "", ownerScoped = false) {\n    const clauses = ownerScoped ? ["owner_agent_kind = @owner_agent AND owner_profile_id = @owner_profile"] : [];'],
    ['dist/core/storage/repos/embedding_maintenance.js',
      'expected_byte_len: Math.max(0, Math.floor(opts.expectedByteLen) || 0),\n    };',
      'expected_byte_len: Math.max(0, Math.floor(opts.expectedByteLen) || 0),\n        ...(opts.owner ? { owner_agent: opts.owner.agentKind, owner_profile: opts.owner.profileId } : {}),\n    };\n    const slot = (table, column, extraWhere) => slotSql(table, column, extraWhere, Boolean(opts.owner));'],
    ...[['traces', 'vec_summary'], ['traces', 'vec_action'], ['policies', 'vec'], ['world_model', 'vec'], ['skills', 'vec']].map(([table, column]) => [
      'dist/core/storage/repos/embedding_maintenance.js',
      '.prepare(slotSql("' + table + '", "' + column + '"',
      '.prepare(slot("' + table + '", "' + column + '"',
    ]),
    ...['traces', 'policies', 'worldModel', 'skills'].map(repo => {
      const loop = 'const rows = handle.repos.' + repo + '.list({ limit: pageSize, offset, newestFirst: false });\n            for (const row of rows) {';
      return ['dist/core/pipeline/memory-core.js', loop, loop + '\n                if (!ownedByCurrent(row)) continue;'];
    }),
    ...[['vecSummary', 'current.summary === row.summary && current.userText === row.userText'], ['vecAction', 'traceActionEmbeddingText(current) === traceActionEmbeddingText(row)']].map(([field, textUnchanged]) => [
      'dist/core/pipeline/memory-core.js',
      'update: (vec) => handle.repos.traces.updateVector(row.id, "' + field + '", vec),',
      'update: (vec) => { const current = handle.repos.traces.getById(row.id); return !!current && ownedByCurrent(current) && current.ts === row.ts && ' + textUnchanged + ' && handle.repos.traces.updateVector(row.id, "' + field + '", vec); },',
    ]),
    ...[['policies', 'policyEmbeddingText'], ['worldModel', 'worldModelEmbeddingText'], ['skills', 'skillEmbeddingText']].map(([repo, text]) => [
      'dist/core/pipeline/memory-core.js',
      `update: (vec) => handle.repos.${repo}.updateVector(row.id, vec),`,
      `update: (vec) => { const current = handle.repos.${repo}.getById(row.id); return !!current && ownedByCurrent(current) && current.createdAt === row.createdAt && current.editedAt === row.editedAt && ${text}(current) === ${text}(row) && handle.repos.${repo}.updateVector(row.id, vec); },`,
    ]),
  ];
  for (const [relative, anchors, after] of patches) {
    const file = resolve(manifestPath, "..", relative);
    const source = (await readFile(file, "utf8")).replaceAll("\r\n", "\n");
    if (source.includes(after)) continue;
    const before = [anchors].flat().find(anchor => source.includes(anchor));
    if (!before) throw new Error("Unexpected MemOS engine code: " + relative);
    if (source.split(before).length !== 2) throw new Error("Unexpected MemOS engine code: " + relative);
    if (!apply) throw new Error("Run npm run prepare:engine to apply the MemOS compatibility fixes");
    const pending = file + ".pi-prepare-" + process.pid;
    await writeFile(pending, source.replace(before, after), { flag: "wx" });
    await rename(pending, file);
  }
  for (const [name, local] of [['skill-governance.mjs', 'pi-governance.mjs'], ['skill-recovery.mjs', 'pi-recovery.mjs']]) {
    const content = await readFile(new URL('./' + name, import.meta.url), 'utf8');
    const target = resolve(manifestPath, '..', 'dist/core/pipeline', local);
    if (await readFile(target, 'utf8').catch(error => { if (error.code === 'ENOENT') return null; throw error; }) === content) continue;
    if (!apply) throw new Error('Run npm run prepare:engine to install ' + name);
    await writeFile(target, content);
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  await prepareSkillStorage(process.argv[2] ? resolve(process.argv[2]) : fileURLToPath(new URL('.', import.meta.url)), true);
  console.log("MemOS storage and host-model compatibility fixes are ready.");
}
