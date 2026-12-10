import { createHash } from 'node:crypto';

const fields = {
  policy: ['title', 'trigger', 'procedure', 'verification', 'boundary'],
  world_model: ['title', 'body'],
};
const object = value => value && typeof value === 'object' && !Array.isArray(value);
export class GovernanceError extends Error {
  constructor(status, message) { super(message); this.name = 'GovernanceError'; this.status = status; }
}
export function validateGovernance(args) {
  if (!object(args) || Object.keys(args).some(key => !['kind', 'id', 'operation', 'patch', 'share', 'expectedRevision', 'confirmed'].includes(key))) throw new GovernanceError(400, 'Invalid governance arguments');
  if (!Object.hasOwn(fields, args.kind) || typeof args.id !== 'string' || !/^[\w:-]{1,180}$/.test(args.id)) throw new GovernanceError(400, 'Invalid governance target');
  if (!['read', 'update', 'delete', 'share'].includes(args.operation)) throw new GovernanceError(400, 'Invalid governance operation');
  if (args.operation === 'read') {
    if (['patch', 'share', 'expectedRevision', 'confirmed'].some(key => Object.hasOwn(args, key))) throw new GovernanceError(400, 'Unexpected read arguments');
    return args;
  }
  if (args.confirmed !== true) throw new GovernanceError(400, 'Explicit confirmation required');
  if (typeof args.expectedRevision !== 'string' || !/^[a-f0-9]{64}$/.test(args.expectedRevision)) throw new GovernanceError(400, 'Record revision required');
  if (args.operation === 'update') {
    if (args.share !== undefined || !object(args.patch) || !Object.keys(args.patch).length || Object.keys(args.patch).some(key => ![...fields[args.kind], 'status'].includes(key))) throw new GovernanceError(400, 'Invalid governance patch');
    for (const [key, value] of Object.entries(args.patch)) {
      if (key === 'status') {
        if (!(args.kind === 'policy' ? ['candidate', 'active', 'archived'] : ['active', 'archived']).includes(value)) throw new GovernanceError(400, 'Invalid governance status');
      } else if (typeof value !== 'string' || value.length > (key === 'title' ? 1000 : 48000) || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value) || (key === 'title' && !value.trim())) throw new GovernanceError(400, 'Invalid governance content');
    }
  } else if (args.operation === 'share') {
    if (args.patch !== undefined || !object(args.share) || Object.keys(args.share).some(key => !['scope', 'target'].includes(key)) || ![null, 'private', 'public', 'hub'].includes(args.share.scope)) throw new GovernanceError(400, 'Invalid share state');
    if (args.share.scope === 'hub') {
      if (typeof args.share.target !== 'string' || !/^[\w:-]{1,180}$/.test(args.share.target)) throw new GovernanceError(400, 'Hub target required');
    } else if (args.share.target !== undefined && args.share.target !== null) throw new GovernanceError(400, 'Unexpected share target');
  } else if (args.patch !== undefined || args.share !== undefined) throw new GovernanceError(400, 'Unexpected delete arguments');
  return args;
}

// Runs inside the upstream façade, using its liveness and ownership guards.
export function createGovernance(handle, { ensureLive, ownedByCurrent }) {
  function view(row, kind) {
    const { vec, ...evidence } = row;
    const revision = createHash('sha256').update(JSON.stringify(evidence)).digest('hex');
    const record = Object.fromEntries(['id', 'status', ...fields[kind], 'share', 'editedAt', 'updatedAt'].map(key => [key, row[key] ?? null]));
    return { kind, record, revision, vectorReady: !!vec, sharing: 'local_metadata_only; remote publication is separate' };
  }
  return args => {
    validateGovernance(args);
    ensureLive();
    const repo = args.kind === 'policy' ? handle.repos.policies : handle.repos.worldModel;
    return handle.db.tx(() => {
      const existing = repo.getById(args.id);
      if (!existing || !ownedByCurrent(existing)) throw new GovernanceError(404, 'Record not found in current scope');
      const before = view(existing, args.kind);
      if (args.operation === 'read') return before;
      if (before.revision !== args.expectedRevision) throw new GovernanceError(409, 'Record changed; reload before confirming');
      if (existing.share?.scope === 'hub' && args.operation === 'delete') throw new GovernanceError(409, 'Unpublish the remote record before deleting its local evidence');
      const now = Date.now();
      const invalidate = () => handle.db.prepare("UPDATE embedding_retry_queue SET status='failed', claimed_by=NULL, lease_until=NULL, last_error='Invalidated by explicit governance change', updated_at=@now WHERE target_kind=@kind AND target_id=@id AND status IN ('pending','in_progress')").run({ now, kind: args.kind, id: args.id });
      if (args.operation === 'delete') {
        invalidate();
        repo.deleteById(args.id);
        return { id: args.id, kind: args.kind, deleted: true, retainedSourceEvidence: true };
      }
      if (args.operation === 'share') repo.updateShare(args.id, { ...args.share, target: args.share.target ?? null, sharedAt: args.share.scope ? now : null });
      else {
        const content = Object.fromEntries(fields[args.kind].filter(key => Object.hasOwn(args.patch, key) && args.patch[key] !== existing[key]).map(key => [key, args.patch[key]]));
        if (Object.keys(content).length) { repo.updateContent(args.id, content); invalidate(); }
        if (args.patch.status !== undefined && args.patch.status !== existing.status) {
          if (args.kind === 'policy') repo.updateStats(args.id, { support: existing.support, gain: existing.gain, status: args.patch.status, updatedAt: now });
          else repo.setStatus(args.id, args.patch.status, now);
        }
      }
      return view(repo.getById(args.id), args.kind);
    });
  };
}
