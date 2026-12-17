// Read only. Use local data without sending text to a model or printing names and messages.
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {resolveSlotRows} from '../src/core/factstore.mjs';
import {getEventIndex,searchEvents} from '../src/core/event-index.mjs';
import {buildProfileCandidates,buildInjectCandidates} from '../src/core/inject.mjs';
import {keywordImpressions} from '../src/core/keyword-impressions.mjs';

for (const space of process.argv.slice(2)) {
  const libDir=path.join(space,'legacy','data','memory-vec');
  const files=['facts/slots.jsonl','consolidate/events.jsonl','consolidate/state.json'].map(x=>path.join(libDir,x));
  const stamp=()=>files.map(f=>createHash('sha256').update(fs.readFileSync(f)).digest('hex')).join('');
  const before=stamp();
  const facts=fs.readFileSync(files[0],'utf8').trim().split('\n').filter(Boolean).map(JSON.parse);
  const winners=Array.from(Map.groupBy(facts,r=>r.key).values(),resolveSlotRows);
  const index=getEventIndex({libDir});
  const result={rows:facts.length,slots:winners.length,events:index.byEventId.size,
    fields:0,legacyFirst:0,contextFirst:0,contextTopTwo:0};
  for (const row of winners.filter(r=>r.fact_kind==='trait'&&r.content?.items?.length&&r.speaker!=='SELF').slice(0,100)) {
    const opts={winners:winners.filter(r=>r.speaker===row.speaker&&r.scope===row.scope),
      people:[{id:'person',name:'样本'}],normalizer:{resolveKnown:()=>({label:row.speaker})},nowScope:row.scope};
    const profiles=buildProfileCandidates(opts),candidates=buildInjectCandidates(opts);
    const key=row.content.items[0].k;
    if(!key||!profiles.length)continue;
    result.fields++;
    const args={profiles,candidates,query:'样本的'+key,focusLabels:new Set([row.speaker])};
    if(keywordImpressions(args)[0]?.itemKey===key)result.legacyFirst++;
    const found=keywordImpressions({...args,strict:true});
    if(found[0]?.itemKey===key)result.contextFirst++;
    if(found.some(hit=>hit.itemKey===key))result.contextTopTwo++;
  }
  const live=[...index.byEventId.values()].filter(e=>e.title&&!e.retiredAt&&!e.supersededBy).slice(-100);
  result.eventSamples=live.length;
  result.titleTopEight=live.filter(e=>searchEvents(index,e.title,{chatKey:e.chatKey,limit:8}).some(h=>h.id===e.id)).length;
  result.unchanged=before===stamp();
  console.log(JSON.stringify(result));
}
