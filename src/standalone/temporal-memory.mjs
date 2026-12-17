import { DurableLog, MemoryError, requireText } from '../core/durable-log.mjs';
import { canonicalChatKey } from '../core/input-source.mjs';

export function openTemporalMemory(file, lookupMessage) {
  const journal = new DurableLog(file, row => {
    if (!['assert', 'retract'].includes(row.data?.action) || row.data.id !== row.operationId) {
      throw new Error('Invalid temporal memory record');
    }
  });

  function key(request) {
    return {
      chatKey: canonicalChatKey(request.scope),
      actorId: requireText(request.actorId, 'actorId', 200),
      attribute: requireText(request.attribute, 'attribute', 80),
    };
  }

  function write(request) {
    const id = requireText(request.operationId, 'operationId', 200);
    const target = key(request);
    const action = request.action ?? 'assert';
    if (!['assert', 'retract'].includes(action)) throw new MemoryError('INVALID_ARGUMENT', 'Expected assert or retract');
    const messageId = requireText(request.messageId, 'messageId', 200);
    const message = lookupMessage(messageId);
    if (!message || message.role !== 'user' || message.actorId !== target.actorId ||
        canonicalChatKey(message.scope) !== target.chatKey) {
      throw new MemoryError('INVALID_EVIDENCE', 'Use a first-person source message in the requested scope');
    }
    const sourceRef = { type: 'message', id: messageId, chatKey: target.chatKey };
    const record = { ...target, action, id, sourceRef, statedAt: message.timestamp };
    if (action === 'assert') {
      record.value = requireText(request.value, 'value', 500);
      if (!message.text.includes(record.value)) throw new MemoryError('INVALID_EVIDENCE', 'Value must occur in the source message');
      if (request.effectiveAt != null && !Number.isSafeInteger(request.effectiveAt)) {
        throw new MemoryError('INVALID_ARGUMENT', 'effectiveAt must be epoch milliseconds');
      }
      record.effectiveAt = request.effectiveAt ?? null;
      if (request.exception === true) record.exception = true;
      if (request.expiresAt != null) {
        if (!Number.isSafeInteger(request.expiresAt) || request.expiresAt <= (record.effectiveAt ?? record.statedAt))
          throw new MemoryError('INVALID_ARGUMENT','Expected expiry after the state starts');
        record.expiresAt = request.expiresAt;
      }
    } else {
      record.targetId = requireText(request.targetId, 'targetId', 200);
      const original = journal.operations.get(record.targetId)?.data;
      if (original?.action !== 'assert' || !matches(original, target) ||
          original.statedAt > message.timestamp || original.sourceRef.id === messageId) {
        throw new MemoryError('INVALID_ARGUMENT', 'Correction must target an earlier assertion for the same actor, attribute and scope');
      }
    }
    return journal.replay(id, record) ?? journal.append(id, record, record, { ok: true, id });
  }

  function query(request, unresolved) {
    journal.assertReadable();
    if (request.allAttributes===true) {
      const actorId=requireText(request.actorId,'actorId',200);
      const chatKey=canonicalChatKey(request.scope);
      const rows=journal.rows.filter(({data})=>data.actorId===actorId && data.chatKey===chatKey);
      const groups=Map.groupBy(rows,({data})=>data.attribute);
      const items=[];
      for (const [attribute,group] of groups) {
        for (const item of select(group.map(r=>r.data),request.view,unresolved)) items.push({...item,attribute});
      }
      return {ok:true,items:items.sort((a,b)=>b.statedAt-a.statedAt)};
    }
    const target = key(request);
    return {ok:true,items:select(journal.rows.map(row=>row.data).filter(row=>matches(row,target)),request.view)};
  }

  function select(records,view='current',unresolved) {
    if (!['current', 'history'].includes(view)) throw new MemoryError('INVALID_ARGUMENT', 'Expected current or history');
    const retracted = new Set(records.filter(record => record.action === 'retract').map(record => record.targetId));
    const assertions = records.filter(record => record.action === 'assert').reverse()
      .sort((a, b) => (b.effectiveAt ?? b.statedAt) - (a.effectiveAt ?? a.statedAt) || b.statedAt - a.statedAt);
    const now = Date.now();
    const current = assertions.find(record => !record.exception && (record.effectiveAt ?? record.statedAt) <= now &&
      (!record.expiresAt || record.expiresAt > now));
    const selected = view === 'current' ? [current].filter(Boolean) : assertions;
    const available = selected.filter(record =>
      !retracted.has(record.id) && lookupMessage(record.sourceRef.id)
    );
    if (view === 'current' && current && !available.length) unresolved?.add(current.attribute);
    return available.map(record => ({
      id: record.id, value: record.value, statedAt: record.statedAt, effectiveAt: record.effectiveAt,
      sourceRefs: [record.sourceRef],
      ...(record.exception ? {exception:true} : {}),
      ...(record.expiresAt ? {expiresAt:record.expiresAt} : {}),
    }));
  }

  function forConversation(request) {
    const unresolved = new Set();
    const {items} = query({...request,allAttributes:true},unresolved);
    return {items,unresolved};
  }

  return { write, query: request => query(request), forConversation, audit: () => journal.assertReadable() };
}

function matches(record, target) {
  return record.chatKey === target.chatKey && record.actorId === target.actorId && record.attribute === target.attribute;
}
