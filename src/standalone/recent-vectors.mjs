import path from 'node:path';
import { digest } from '../core/durable-log.mjs';
import { VecStore } from '../core/vecstore.mjs';
import { encodingIdentity } from '../core/vector-generation.mjs';
import { checkEndpoint, embedDocuments, embedQueries } from '../core/embed.mjs';

export function recentVectors(root, { endpoint, memory }) {
  let active;
  let indexing;
  let nextFailureAt = 0;
  function generation(rt) {
    const { settings } = rt;
    const options = endpoint(settings);
    if (!checkEndpoint(options).ok) return null;
    const encoding = encodingIdentity(settings);
    if (active?.encoding === encoding) {
      active.options = options;
      return active;
    }
    const store = new VecStore(path.join(root, 'recent-vectors', digest(encoding)), { model:settings.embedModel });
    active = { store, options, encoding, model:settings.embedModel };
    return active;
  }

  function enqueue(rt) {
    if (indexing || Date.now() < nextFailureAt) return;
    indexing = (async () => {
      const target = generation(rt);
      if (!target) return;
      memory.audit();
      const waiting = memory.records().filter(row => !target.store.idToSlot.has(row.id)).slice(0,8);
      if (!waiting.length) return;
      const documents = waiting.map(row => [row.title, row.detail, ...row.tags].join('\n'));
      const { vectors } = await embedDocuments(documents, {...target.options,normalizer:rt.normalizer,retries:0});
      for (const [i,row] of waiting.entries()) {
        target.store.put({id:row.id,model:target.model,encoding:target.encoding,vector:vectors[i],
          meta:{kind:'recent',chatKey:row.chatKey,sourceHash:digest(documents[i])}});
      }
    })().catch(error => {
      nextFailureAt = Date.now() + 30_000;
      process.emitWarning(`Recent memory index pending (${error.code || error.name || 'ERROR'})`);
    }).finally(() => { indexing = null; });
  }

  async function query(rt, { project, chatKey, query, limit, sharedQuery }, findEvents) {
    const target = generation(rt);
    if (!target || !query.trim() || (!target.store.count && !rt.store?.metas.some(row=>row?.kind==='event'))) return [];
    memory.audit();
    const { vectors } = sharedQuery ? await sharedQuery() : await embedQueries([query], {...target.options,normalizer:rt.normalizer,retries:0,signal:AbortSignal.timeout(2200)});
    const rows = new Map();
    const search = {vector:vectors[0],model:target.model,encoding:target.encoding,k:Math.max(40,limit)};
    const matches = target.store.search({...search,
      filter(meta) {
        const row = memory.record(meta.id,project,chatKey);
        if (row) rows.set(meta.id,row);
        return !!row;
      }});
    const at = Date.now();
    const hits = matches.hits.filter(hit => hit.score >= 0.25).map(({id,score}) => {
      const row = rows.get(id);
      return memory.hit(row,score*(0.85+0.15*memory.strength(row,at,rt.settings.recentMemoryDays)));
    });
    const events = findEvents(rt,search,chatKey);
    return [...hits,...events].sort((a,b) => b.score-a.score).slice(0,limit);
  }

  function status(rt) {
    const rows = memory.records();
    const store = rows.length ? generation(rt)?.store : null;
    const indexed = store ? rows.filter(row=>store.idToSlot.has(row.id)).length : 0;
    return { total:rows.length,indexed,pending:rows.length-indexed };
  }

  return { enqueue, query, status };
}
