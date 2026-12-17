import { DurableLog, MemoryError, requireText } from '../core/durable-log.mjs';
import { canonicalChatKey } from '../core/input-source.mjs';

const states = ['taught', 'tested', 'verified', 'corrected', 'withdrawn'];
function invalid(message) { throw new MemoryError('INVALID_EXPERIENCE', message); }

export function openExperiences(file, lookupMessage) {
  const items = new Map();
  let replaying = true;
  const log = new DurableLog(file, ({ data }) => {
    const previous = items.get(data.id);
    if (!states.includes(data.status) || !data.chatKey || !data.roleId ||
        data.revision !== (previous?.revision ?? 0) + 1 ||
        (previous && (data.chatKey !== previous.chatKey || data.roleId !== previous.roleId))) invalid('Invalid experience revision');
    if (replaying) items.set(data.id, data);
  });
  replaying = false;

  function write(p) {
    const operationId = requireText(p.operationId, 'operationId', 200);
    const chatKey = canonicalChatKey(p.scope), roleId = requireText(p.roleId, 'roleId', 200);
    const replay = log.replay(operationId, p);
    if (replay) return replay;
    const id = p.id == null ? operationId : requireText(p.id, 'id', 200);
    const previous = items.get(id);
    if (p.id != null && (!previous || previous.roleId !== roleId || previous.chatKey !== chatKey)) throw new MemoryError('NOT_FOUND', 'Experience not found', 404);
    if (previous && p.expectedRevision !== previous.revision) throw new MemoryError('STALE_REVISION', 'Reload the current experience', 409);
    if (!states.includes(p.status)) invalid('Invalid experience status');
    let item;
    if (p.status === 'withdrawn') {
      if (!previous) invalid('Withdraw an existing experience');
      item = { ...previous, status: 'withdrawn', portable: false };
    } else {
      const summary = requireText(p.summary, 'summary', 500);
      const conditions = requireText(p.conditions, 'conditions', 240);
      const outcome = p.outcome ? requireText(p.outcome, 'outcome', 240) : '';
      if (!Array.isArray(p.cues) || p.cues.length < 2 || p.cues.length > 5) invalid('Provide 2 to 5 distinct task cues');
      const cues = [...new Set(p.cues.map(cue => requireText(cue, 'cue', 36).toLowerCase()))];
      if (cues.length < 2 || cues.some(c => c.length < 2 || cues.some(other => other !== c && other.includes(c)))) invalid('Use independent task cues');
      if (!Array.isArray(p.evidenceRefs) || !p.evidenceRefs.length || p.evidenceRefs.length > 12) invalid('Provide evidence references');
      const refs = p.evidenceRefs.map(ref => {
        const refId = requireText(ref?.id, 'evidenceRef.id', 200);
        if (ref.type === 'message') {
          const msg = lookupMessage(refId);
          if (!msg || msg.role !== 'user' || canonicalChatKey(msg.scope) !== chatKey) invalid('Expected accepted user evidence in the source scope');
          return { type: 'message', id: refId };
        }
        if (ref.type !== 'trial') invalid('Unsupported evidence type');
        return { type: 'trial', id: refId, sampleId: requireText(ref.sampleId, 'sampleId', 200) };
      });
      const trials = refs.filter(ref => ref.type === 'trial');
      const count = Math.min(new Set(trials.map(ref => ref.id)).size, new Set(trials.map(ref => ref.sampleId)).size);
      if (p.status === 'tested' && (!outcome || count < 1)) invalid('A tested experience needs a trial and outcome');
      if (p.status === 'verified' && (!outcome || count < 2)) invalid('A verified experience needs two independent trials and outcome');
      item = { id, chatKey, roleId, status: p.status, summary, conditions, outcome, cues, evidenceRefs: refs,
        portable: p.status === 'verified' && p.portable === true };
    }
    item.revision = (previous?.revision ?? 0) + 1;
    const result = log.append(operationId, p, item, { ok: true, id, revision: item.revision, status: item.status });
    items.set(id, item);
    return result;
  }

  function query(p) {
    log.assertReadable();
    const chatKey = canonicalChatKey(p.scope), roleId = requireText(p.roleId, 'roleId', 200);
    const q = String(p.query || '').slice(0, 1000).toLowerCase();
    const automatic = p.purpose === 'automatic';
    const offset = p.offset ?? 0;
    if (!Number.isSafeInteger(offset) || offset < 0) invalid('Invalid page offset');
    let skipped = 0;
    const matches = [];
    for (const row of items.values()) {
      if (row.roleId !== roleId || (row.chatKey !== chatKey && !row.portable)) continue;
      if (p.id && row.id !== p.id) continue;
      if (automatic) {
        if (row.status !== 'verified' || !row.cues.every(cue => q.includes(cue))) continue;
      } else if ((!p.id && !p.includeWithdrawn && row.status === 'withdrawn') || (q && ![row.summary, row.conditions, ...row.cues].some(text => text.toLowerCase().includes(q)))) continue;
      if (row.evidenceRefs.some(ref => ref.type === 'message' && !lookupMessage(ref.id))) continue;
      if (!automatic && skipped++ < offset) continue;
      const { id, revision, summary, conditions, status } = row;
      matches.push(automatic || row.chatKey !== chatKey ? { id, revision, summary, conditions, status } : row);
      if ((automatic && matches.length > 1) || matches.length > 20) break;
    }
    if (automatic) return { ok: true, items: matches.length === 1 ? matches : [] };
    return { ok: true, items: matches.slice(0, 20), nextOffset: matches.length > 20 ? offset + 20 : null };
  }
  return { write, query, audit: () => log.assertReadable() };
}
