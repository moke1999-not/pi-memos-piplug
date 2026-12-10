const { createHash } = require('node:crypto');
const { normalizeRemoteUrl } = require('./remote.cjs');

const idPattern = /^[A-Za-z0-9_:-]{1,180}$/;
const controls = /[\u0000-\u001f\u007f-\u009f]/;
const guideControls = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/;
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

function text(value, limit, label, guide = false) {
  if (typeof value !== 'string' || (guide ? guideControls : controls).test(value)) {
    throw new Error('Invalid portable skill ' + label);
  }
  const result = value.trim();
  if (result.length > limit) throw new Error('Portable skill ' + label + ' is too long');
  return result;
}

function guidanceItems(value) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 20) throw new Error('Invalid portable skill decision guidance');
  return Array.from(value, (item) => text(item, 1000, 'decision guidance'));
}

function portableSkill(input) {
  if (!isObject(input)) throw new Error('Invalid portable skill content');
  const name = text(input.name, 160, 'name');
  if (!name) throw new Error('Portable skill name is required');
  const invocationGuide = text(input.invocationGuide, 48000, 'invocation guide', true);
  const guidance = input.decisionGuidance;
  if (guidance !== undefined && !isObject(guidance)) throw new Error('Invalid portable skill decision guidance');
  const content = {
    name,
    invocationGuide,
    decisionGuidance: {
      preference: guidanceItems(guidance?.preference),
      antiPattern: guidanceItems(guidance?.antiPattern),
    },
  };
  if (Buffer.byteLength(JSON.stringify(content), 'utf8') > 128 * 1024) throw new Error('Portable skill content is too large');
  return content;
}

function makeImportedSkill(input, namespace) {
  if (!isObject(namespace) || namespace.agentKind !== 'pi-desktop' ||
      typeof namespace.profileId !== 'string' || namespace.profileId.length !== 64 || !/^[a-f0-9]{64}$/.test(namespace.profileId)) {
    throw new Error('Invalid destination skill namespace');
  }
  if (!isObject(input) || !isObject(input.source)) throw new Error('Invalid Hub skill source');
  const content = portableSkill(input.content);
  let endpoint;
  try { endpoint = normalizeRemoteUrl(input.source.endpoint); }
  catch { throw new Error('Invalid Hub source HTTPS base URL'); }
  const source = { endpoint };
  for (const key of ['hubInstanceId', 'hubSkillId', 'sourceSkillId', 'publisherId']) {
    const value = input.source[key];
    if (typeof value !== 'string' || value !== value.trim() || !idPattern.test(value)) throw new Error('Invalid Hub source identifier');
    source[key] = value;
  }
  if (!Number.isInteger(input.source.version) || input.source.version < 1 || input.source.version > 1e9) {
    throw new Error('Invalid Hub source version');
  }
  source.version = input.source.version;
  const id = 'hub-' + createHash('sha256').update(JSON.stringify([namespace.profileId, source, content])).digest('hex');
  // The pinned SQLite schema also requires unique names across local skills.
  const suffix = ' [Hub ' + id.slice(4, 20) + ']';
  const name = content.name.slice(0, 160 - suffix.length).replace(/[\ud800-\udbff]$/, '').trimEnd() + suffix;
  // Pinned importBundle resets structured procedures, so preserve guidance in the public guide too.
  const guide = [content.invocationGuide];
  if (content.decisionGuidance.preference.length) {
    guide.push('## Decision guidance: preferences\n' + content.decisionGuidance.preference.map((item) => '- ' + item).join('\n'));
  }
  if (content.decisionGuidance.antiPattern.length) {
    guide.push('## Decision guidance: anti-patterns\n' + content.decisionGuidance.antiPattern.map((item) => '- ' + item).join('\n'));
  }
  guide.push([
    '## Hub source provenance',
    'Source title: ' + content.name,
    'Origin URL: ' + source.endpoint,
    'Hub instance: ' + source.hubInstanceId,
    'Hub skill ID: ' + source.hubSkillId,
    'Source skill ID: ' + source.sourceSkillId,
    'Publisher: ' + source.publisherId,
    'Version: ' + source.version,
  ].join('\n'));
  const now = Date.now();
  return {
    id,
    ownerAgentKind: 'pi-desktop', ownerProfileId: namespace.profileId, ownerWorkspaceId: null,
    name, status: 'candidate', invocationGuide: guide.filter(Boolean).join('\n\n'),
    decisionGuidance: content.decisionGuidance,
    support: 0, gain: 0, eta: 0, trialsAttempted: 0, trialsPassed: 0, usageCount: 0, lastUsedAt: null,
    sourcePolicyIds: [], sourceWorldModelIds: [], evidenceAnchors: [], share: null,
    version: 1, createdAt: now, updatedAt: now,
  };
}

module.exports = { portableSkill, makeImportedSkill };
