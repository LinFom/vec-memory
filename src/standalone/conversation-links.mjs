import { topicScore } from './natural-recall.mjs';

// Read-only projections from existing evidence-backed stores. Never refresh retention on display.
export function conversationLinks({plan, scope, people, temporalMemory, tasks, relationshipGraph, chatKey, lookupMessage}) {
  const items = [];
  const history = plan.intent === 'history';
  const actors = people;
  for (const actor of actors.slice(0,4)) {
    const {items:states,unresolved}=temporalMemory.forConversation({scope,actorId:actor.id,view:history?'history':'current'});
    for (const attribute of unresolved) {
      if (plan.intent !== 'portrait' && !plan.query.includes(attribute) && !topicScore(plan.query,attribute)) continue;
      items.push({id:'state:unknown:'+JSON.stringify([actor.id,attribute]),layer:'semantic',
        fieldOwner:actor.name,fieldKey:attribute,matchMethod:'state',score:2,
        text:'【当前状态待确认】'+actor.name+'的'+attribute+'缺少有效依据，请勿沿用旧值。',sourceRefs:[]});
    }
    for (const [attribute,matches] of Map.groupBy(states,item=>item.attribute)) {
      const relevant = plan.intent === 'portrait' || plan.query.includes(attribute) ||
        topicScore(plan.query,attribute) || matches.some(row=>plan.query.includes(row.value));
      if (!relevant) continue;
      for (const row of matches.slice(0,history?5:1)) {
        const label = row.exception ? '单次例外' : history ? '历史自述' : row.expiresAt ? '临时自述' : '当前自述';
        const date = new Date(row.statedAt).toISOString().slice(0,10);
        items.push({id:'state:'+row.id,layer:'semantic',fieldOwner:actor.name,fieldKey:attribute,matchMethod:'state',score:2,
          text:'【'+label+' · '+date+'】'+actor.name+'的'+attribute+'：'+row.value,
          sourceRefs:row.sourceRefs});
      }
    }
  }
  if (actors.length && (plan.intent === 'portrait' || /关系|看法|态度|朋友|同事|认识|相处|搭档/.test(plan.turn))) {
    const ids = new Set(actors.flatMap(p=>[p.id,p.id.replace(/^qq:/,''),'qq:'+p.id]));
    for (const r of relationshipGraph.records()) {
      if (r.status !== 'confirmed' || r.negated || !r.evidence?.length ||
          !r.evidence.every(ref=>ref.chatKey===chatKey && lookupMessage(ref.id)?.role==='user')) continue;
      const source = ids.has(r.sourceActorId), target = ids.has(r.targetActorId);
      if (actors.length>1 ? !(source && target) : !source && !target) continue;
      items.push({id:r.id,layer:'subject',matchMethod:'relationship',score:1.6,
        text:'【已确认关系】'+r.statement,sourceRefs:r.evidence.map(ref=>({type:'message',id:ref.id,chatKey}))});
    }
  }
  if (!plan.speaker || (people.length && !people.some(p=>p.id===plan.speaker))) return items;
  for (const task of tasks.query({scope,status:'open'}).items) {
    const source = lookupMessage(task.sourceRefs[0]?.id);
    if (source?.actorId !== plan.speaker) continue;
    if (!/回来啦?|回来了|答应|约定|待办|进展|跟进|后来|结果/.test(plan.turn) &&
      !topicScore(plan.query,task.text)) continue;
    items.push({id:'task:'+task.id,layer:'subject',matchMethod:'task',score:1.5,
      text:'【未完约定，可酌情跟进】'+task.text,sourceRefs:task.sourceRefs});
  }
  return items;
}
