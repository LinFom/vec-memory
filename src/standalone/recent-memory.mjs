import { DurableLog, MemoryError, digest, requireText } from '../core/durable-log.mjs';
import { buildEventIndex, searchEvents } from '../core/event-index.mjs';
import { canonicalChatKey } from '../core/input-source.mjs';
import { eventRetention, REHEARSAL_COOLDOWN_MS } from '../core/consolidate.mjs';

const prefix = 'recent:';
const excerptLimit = 96;
export const recentMemoryJournal = 'input/recent-memory.jsonl';
export const readExcerpt = text => Array.from(text.trim()).slice(0, excerptLimit).join('');

export function validateRecentRow({ data }) {
  if (typeof data?.id !== 'string' || !Number.isFinite(data.at) ||
    (data.kind === 'use' ? !/^(recent|event):/.test(data.id) : !data.id.startsWith(prefix)) ||
    (data.kind === 'record' ? !data.project || !data.chatKey || !data.title || !data.detail ||
      !Array.isArray(data.tags) || !data.sourceRefs?.length : data.kind !== 'use')) {
    throw new Error('Invalid recent memory entry');
  }
}

export function openRecentMemory(file, { lookup, context, canRead, normalize, now = Date.now }) {
  const records = new Map();
  const uses = new Map();
  const indexes = new Map();
  const log = new DurableLog(file, validateRecentRow);
  function apply(row) {
    const data = row.data;
    if (data.kind === 'record') {
      records.set(data.id, data);
      indexes.delete(data.project);
    } else {
      const previous = uses.get(data.id);
      uses.set(data.id, { at: Math.max(data.at,previous?.at ?? 0), count: (previous?.count ?? 0) + 1 });
    }
  }
  for (const row of log.rows) apply(row);

  async function write(request) {
    const { project, scope } = request;
    const operationId = requireText(request.operationId, 'operationId', 160);
    const operation = `write:${digest([project, operationId])}`;
    const replay = log.replay(operation, request);
    if (replay) return replay;
    const chatKey = canonicalChatKey(scope);
    const title = requireText(request.title, 'title', 100);
    const detail = requireText(request.detail, 'detail', 600);
    const tags = request.tags ?? [];
    const evidenceIds = request.evidenceIds;
    if (!Array.isArray(tags) || tags.length > 8 || !Array.isArray(evidenceIds) || !evidenceIds.length || evidenceIds.length > 4) {
      throw new MemoryError('INVALID_ARGUMENT', 'Provide one to four source messages and at most eight tags');
    }
    const sourceRefs = [...new Set(evidenceIds)].map(id => {
      const message = typeof id === 'string' && lookup(id);
      if (!message || message.role !== 'user' || canonicalChatKey(message.scope) !== chatKey || message.conversationId !== chatKey) {
        throw new MemoryError('INVALID_EVIDENCE', 'Evidence must be a user message in the current conversation');
      }
      return { type: 'message', id: message.messageId, chatKey, actorId: message.actorId, fromTs: message.timestamp,
        excerpt: readExcerpt(message.text) };
    });
    const text = await normalize({ title, detail, tags: tags.map(tag => requireText(tag, 'tag', 32)) });
    const latestReplay = log.replay(operation, request);
    if (latestReplay) return latestReplay;
    const id = prefix + digest([project, chatKey, operationId]).slice(0, 32);
    const row = { kind: 'record', id, project, chatKey, ...text, sourceRefs, at: now() };
    const result = log.append(operation, request, row, { ok: true, id, saved: true });
    apply(log.rows.at(-1));
    return result;
  }

  function strength(row, at = now(), days) {
    const use = uses.get(row.id);
    return eventRetention({ idleDays: (at - (use?.at ?? row.at)) / 86_400_000, hits: use?.count ?? 0, days }).retention;
  }

  function record(id, project, chatKey) {
    const row = records.get(id);
    return row?.project === project && canRead(row.chatKey, chatKey) ? row : null;
  }

  function hit(row, score) {
    return { id: row.id, layer: 'recent', title:row.title, detail:row.detail, text: `${row.title}：${row.detail}`, score, sourceRefs: row.sourceRefs };
  }

  function query({ project, chatKey, query, limit = 4, days, minRetention = 0.1 }) {
    log.assertReadable();
    if (!query?.trim()) return [];
    let index = indexes.get(project);
    if (!index) {
      index = buildEventIndex([...records.values()].filter(row => row.project === project)
        .map(row => ({ id: row.id, chatKey: row.chatKey, title: row.title, detail: [row.detail, ...row.tags].join(' ') })));
      indexes.set(project, index);
    }
    const at = now();
    const scopes = new Map();
    function allowed(source) {
      if (!scopes.has(source)) scopes.set(source, canRead(source, chatKey));
      return scopes.get(source);
    }
    // [by:DS] 2026-12-01 — 门槛原来写死 `0.1`，而事件路径读 `settings.retireMinRecall`
    // ⇒ 用户调那个设置只有一半生效（事件层认，主动记忆层不认）。同一条曲线不该两套口径。
    const floor = Number.isFinite(Number(minRetention)) ? Number(minRetention) : 0.1;
    return searchEvents(index, query, { limit: Math.max(1, index.N), allowChat: allowed })
      .flatMap(match => {
        const row = records.get(match.id);
        const retention = strength(row, at, days);
        return retention < floor ? [] : [hit(row, match.score * (0.85 + 0.15 * retention))];
      }).sort((a, b) => b.score - a.score).slice(0, limit);
  }

  function use(id, event = false) {
    log.assertReadable();
    if (!records.has(id) && !(event && id.startsWith('event:'))) return false;
    const at = now();
    if (at - (uses.get(id)?.at ?? -Infinity) < REHEARSAL_COOLDOWN_MS) return false;
    const data = { kind: 'use', id, at };
    log.append(`use:${digest(data)}`, data, data, { ok: true });
    apply(log.rows.at(-1));
    return true;
  }

  function source({ id, project, chatKey, sourceIndex = 0 }) {
    log.assertReadable();
    const row = record(id, project, chatKey);
    const ref = row?.sourceRefs[sourceIndex];
    if (!ref) throw new MemoryError('NOT_FOUND', 'Memory source not found', 404);
    const messages = context(ref.chatKey, ref.id);
    if (messages.length) use(id);
    return { ok: true, id, source: ref, available: messages.length > 0, messages };
  }

  return { write, query, source, use, record, hit, strength, usage:id=>uses.get(id),
    records: () => [...records.values()], audit: () => log.assertReadable() };
}
