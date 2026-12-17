import fs from 'node:fs/promises';
import path from 'node:path';
import { DurableLog, digest } from '../src/core/durable-log.mjs';
import { canonicalChatKey } from '../src/core/input-source.mjs';
import { readExcerpt, recentMemoryJournal, validateRecentRow } from '../src/standalone/recent-memory.mjs';

export const recentMemoryKind = 'vec-memory.recent-memory';
export const recentUseKind = 'vec-memory.recent-memory-use';
export function supportsRecentMemory(record) {
  return record?.protocol === 'vec-memory/record@1' && [recentMemoryKind,recentUseKind].includes(record.kind) &&
    record.operation === 'put' && record.schemaVersion === 1 && record.revision === 1 && !record.extensions;
}

function wrap(row, namespace) {
  const { data, operationId, fingerprint, result } = row;
  const written = data.kind === 'record';
  return { protocol:'vec-memory/record@1',kind:written ? recentMemoryKind : recentUseKind,schemaVersion:1,operation:'put',
    key:{namespace,id:written ? data.id : operationId},revision:1,recordedAt:null,
    references:written ? data.sourceRefs.map(ref=>({key:{namespace,id:ref.id},revision:1,relation:'vec-memory.evidence'}))
      : [{key:{namespace,id:data.id},revision:1,relation:'vec-memory.uses'}],
    payload:{data,operationId,fingerprint,result} };
}

export function exportRecentMemory(space, namespace) {
  const log = new DurableLog(path.join(space,recentMemoryJournal),validateRecentRow);
  log.assertReadable();
  return log.rows.filter(row=>row.data.id.startsWith('recent:')).map(row=>wrap(row,namespace));
}

export async function importRecentMemory(space, records) {
  if (!records.length) return;
  const file = path.join(space,recentMemoryJournal);
  const journal = new DurableLog(file,validateRecentRow);
  const sources = new DurableLog(path.join(space,'input/messages.jsonl'),()=>{});
  journal.assertReadable();
  sources.assertReadable();
  const operations = new Set(journal.operations.keys());
  const ids = new Set(journal.rows.filter(row=>row.data.kind==='record').map(row=>row.data.id));
  const ordered = [...records].sort((a,b)=>Number(a.kind===recentUseKind)-Number(b.kind===recentUseKind)||a.payload?.data?.at-b.payload?.data?.at);
  let previous = journal.rows.at(-1)?.hash || '';
  let seq = journal.rows.length;
  const lines = [];
  for (const record of ordered) {
    if (!supportsRecentMemory(record)) throw Error('Unsupported recent memory record');
    const {data,operationId,fingerprint,result} = record.payload;
    validateRecentRow({data});
    if (!data.id.startsWith('recent:') || !/^(write|use):[a-f0-9]{64}$/.test(operationId) ||
      !/^[a-f0-9]{64}$/.test(fingerprint) || !result?.ok || operations.has(operationId) ||
      digest(record) !== digest(wrap({data,operationId,fingerprint,result},record.key.namespace))) throw Error('Invalid recent memory envelope');
    if (data.kind === 'record') {
      if (ids.has(data.id) || data.project !== 'space-owner' || result.id !== data.id) throw Error('Conflicting recent memory');
      for (const ref of data.sourceRefs) {
        const source = sources.operations.get(digest(ref.id))?.data?.message;
        if (ref.type!=='message' || source?.role!=='user' || source.actorId!==ref.actorId || source.timestamp!==ref.fromTs ||
          canonicalChatKey(source.scope)!==data.chatKey || ref.chatKey!==data.chatKey || readExcerpt(source.text)!==ref.excerpt) {
          throw Error('Invalid recent memory evidence');
        }
      }
      ids.add(data.id);
    } else if (!ids.has(data.id) || operationId!==`use:${digest(data)}` || fingerprint!==digest(data)) {
      throw Error('Invalid recent memory use');
    }
    operations.add(operationId);
    const payload = {version:1,seq:++seq,previous,operationId,fingerprint,data,result};
    previous = digest(payload);
    lines.push(JSON.stringify({...payload,hash:previous})+'\n');
  }
  const handle = await fs.open(file,'a',0o600);
  try { await handle.writeFile(lines.join('')); await handle.sync(); } finally { await handle.close(); }
}
