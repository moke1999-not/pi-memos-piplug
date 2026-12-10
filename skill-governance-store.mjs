import { toNamespacedPath } from 'node:path';
import { diagnosticFile } from './skill-diagnostics.mjs';
import { createGovernance, GovernanceError, validateGovernance } from './skill-governance.mjs';

export function createSkillGovernance({ engineRoot, loadEngine }) {
  return async (namespace, args) => {
    validateGovernance(args);
    const parts = ['scopes', namespace.profileId, 'data', 'memos.db'];
    const file = await diagnosticFile(engineRoot, parts);
    if (!file) throw new GovernanceError(404, 'Record not found in current scope');
    for (const suffix of ['-wal', '-shm', '-journal']) await diagnosticFile(engineRoot, [...parts.slice(0, -1), parts.at(-1) + suffix]);
    const engine = await loadEngine();
    const db = engine.openDb({ filepath: toNamespacedPath(file), agent: 'pi-desktop', readonly: args.operation === 'read' });
    try {
      // No migrations, pipeline, model construction, recovery or retry workers for governance.
      const repos = engine.makeRepos(db);
      return createGovernance({ db, repos }, {
        ensureLive() {},
        ownedByCurrent: row => row.ownerAgentKind === namespace.agentKind && row.ownerProfileId === namespace.profileId && row.ownerWorkspaceId == null,
      })(args);
    } finally { db.close(); }
  };
}
