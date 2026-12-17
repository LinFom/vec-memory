import { conversationLinks } from './conversation-links.mjs';
import { conversationPlan, rankConversation } from './conversation-plan.mjs';
import {agentRecallItems} from './agent-recall.mjs';
import { naturalRecallLimit } from './natural-recall.mjs';
import { zonedParts } from './reminder-date.mjs';
import {openExperiences} from './experiences.mjs';
import {openContinuity} from './continuity.mjs';
import {createOperationQueue} from './operation-queue.mjs';
import {buildIndex,historyFacts,searchHistory} from './history-index.mjs';
import {tokenize} from '../core/tokens.mjs';
import {captureExplicitReminder} from './capture-reminders.mjs';
import {openObservations} from './observations.mjs';
import {outcomeTopic, outcomeTrail} from './outcome-recall.mjs';
import {recallEvidence, renderEvidence} from './recall-evidence.mjs';
import {openRecentMemory} from './recent-memory.mjs';
import {recentVectors} from './recent-vectors.mjs';
import {openTemporalMemory} from './temporal-memory.mjs';
import {graphSimilarity} from '../core/graph-similarity.mjs';
import fs from 'node:fs';
import path from 'node:path';
import {parentPort,workerData} from 'node:worker_threads';
import {randomUUID} from 'node:crypto';
import {DurableLog,MemoryError,requireText,digest} from '../core/durable-log.mjs';
import {canonicalMessages,canonicalEntities,canonicalChatKey,bindCanonicalMessages} from '../core/input-source.mjs';
import {createRouter} from '../transport/inproc.mjs';
import {bindHost} from '../core/host.mjs';
import {getRuntime,ensureIdentity,DEFAULT_SETTINGS,factStoreOf,endpointOf,runConsolidateNow,runIndex} from '../core/backend.mjs';
import {buildInjectCandidates,buildProfileCandidates,selectInjectLines,DEFAULT_TOKEN_MIN_SCORE,itemKeyOf,upsertSlotItem,isMultiValueTrait} from '../core/inject.mjs';
import {checkEndpoint,assertNormalized} from '../core/embed.mjs';
import {memoryCoreOf,subjectSection} from '../core/memory-core.mjs';
import {readLineage} from '../core/lineage.mjs';
import {loadConsolidateState,readRecentEvents,readEventsById,readEventRows,readHitLog,bumpEventHits,eventRetention,REHEARSAL_COOLDOWN_MS} from '../core/consolidate.mjs';
// [by:WorkBuddy] 票 07：事件引用形状 + 注入侧回查闸门（纯函数，零 I/O）。
import {eventRefsOf,auditEventQuotation} from '../core/event-gist.mjs';
import {getEventIndex,searchEvents} from '../core/event-index.mjs';
import {FACT_KINDS} from '../core/facts.mjs';
import {prepareDiscoveries,applyDiscoveries} from '../core/thing-discovery.mjs';
import {openSubjectStore} from '../core/subjects.mjs';
import {SceneMemory,sceneNameSource} from '../core/scene-memory.mjs';
import {mentionedPeople} from '../core/person-targets.mjs';
import {fieldSearch} from './field-search.mjs';
import {keywordImpressions,impressionFields} from '../core/keyword-impressions.mjs';
import {resolveProfilePolicy} from '../core/visibility.mjs';
import {openRelationshipGraph} from '../core/relationship-graph.mjs';
import {RELATION_PROMPT} from '../core/relationship-graph.mjs';
import {callLlmOpenAI} from '../core/backend.mjs';
const root=path.resolve(workerData.root),input=path.join(root,'input'),legacy=path.join(root,'legacy','data');
fs.mkdirSync(input,{recursive:true});fs.mkdirSync(legacy,{recursive:true});
if(!fs.existsSync(path.join(input,'source.json'))) fs.writeFileSync(path.join(input,'source.json'),JSON.stringify({version:1,kind:'canonical'}));
let loadedMessageLog;
const messageLog = () => loadedMessageLog ??= new DurableLog(path.join(input, 'messages.jsonl'), () => {});
// [by:WorkBuddy] 2026-11-10 — 82 万条消息时 recall 要 111 s，而插件侧 recall 超时只有
// 2.5 s ⇒ 等于完全不可用。两处根源都是「每来一次请求就把全量消息重建一遍」：
//   ① `bindCanonicalMessages` 的 reader 每次 `log.rows.map(...)`（82 万次）；
//   ② recall 用 `canonicalMessages(input).filter(canonicalChatKey(m.scope)===chatKey)`
//      —— 82 万次 map + 82 万次 scope 解析。
// 这里按 `log.rows.length` 缓存/增量维护，**不改变元素内容与顺序**（仍是同一批
// `r.data.message` 引用，调用方只读）。日志长度变短（重建/回滚）时整体失效重建。
let msgView=null,msgViewLen=-1;
const messageView=()=>{
  const rows=messageLog().rows;
  if(!msgView||msgViewLen>rows.length){msgView=null;msgViewLen=-1;}
  if(!msgView){msgView=new Array(rows.length);for(let i=0;i<rows.length;i++)msgView[i]=rows[i]?.data?.message;msgViewLen=rows.length;return msgView;}
  if(msgViewLen<rows.length){
    if(msgView.length<rows.length)msgView.length=rows.length;
    for(let i=msgViewLen;i<rows.length;i++)msgView[i]=rows[i]?.data?.message;
    msgViewLen=rows.length;
  }
  return msgView;
};
// 按会话分桶，只增量消费新 append 的行；返回桶内数组（与新插入顺序一致）。
let chatBuckets=null,chatBucketsSeen=-1;
const orderedSourceChats = new Map();
function messagesOfChat(chatKey){
  const rows=messageLog().rows;
  if(!chatBuckets||chatBucketsSeen>rows.length){chatBuckets=new Map();orderedSourceChats.clear();chatBucketsSeen=0;}
  for(let i=chatBucketsSeen;i<rows.length;i++){
    const m=rows[i]?.data?.message; if(!m)continue;
    let key; try{key=canonicalChatKey(m.scope);}catch{continue;}
    let bucket=chatBuckets.get(key);
    if(!bucket){bucket=[];chatBuckets.set(key,bucket);}
    bucket.push(m);
  }
  chatBucketsSeen=rows.length;
  return chatBuckets.get(chatKey)??[];
}
bindCanonicalMessages(input,()=>{messageLog().assertReadable();return messageView();});
const observations=openObservations(path.join(input,'observations.jsonl'),id=>messageLog().operations.get(digest(String(id)))?.data?.message);
const reminderDeliveries=new DurableLog(path.join(input,'reminder-deliveries.jsonl'),()=>{});
const reminderKey=(chatKey, row)=>digest([chatKey,row.key,row.revision]);
function requestNow(p) {
 if(workerData.evaluation!==true || p.evaluationNow===undefined)return Date.now();
 const now=typeof p.evaluationNow==='number'?p.evaluationNow:Date.parse(p.evaluationNow);
 if(!Number.isSafeInteger(now)||now<0||now>8640000000000000)throw new MemoryError('INVALID_TIME','Invalid evaluation clock');
 return now;
}
const lookupSourceMessage = id => {
 const log = messageLog();
 log.assertReadable();
 return log.operations.get(digest(id))?.data.message;
};
function canReadRecent(source, target) {
 if (source === target) return true;
 let shares = configuredSettings().recentMemoryShares;
 if (typeof shares === 'string') {
   try { shares = JSON.parse(shares); } catch { return false; }
 }
 return Array.isArray(shares) && shares.some(pair => pair?.source === source && pair?.target === target);
}
function renderSourceRows(rows) {
 return rows.map(row => ({
   id: row.messageId, actorId: row.actorId, role: row.role, timestamp: row.timestamp, text: row.text.slice(0, 500)
 }));
}
function sourceContext(chatKey, id) {
 const message = lookupSourceMessage(id);
 if (!message || canonicalChatKey(message.scope) !== chatKey) return [];
 const {rows,positions} = orderedSourceChat(chatKey,message.conversationId);
 const position = positions.get(id);
 if (position === undefined) return [];
 return renderSourceRows(rows.slice(Math.max(0, position - 6), position + 7));
}
function orderedSourceChat(chatKey, conversationId = chatKey) {
 const messages = messagesOfChat(chatKey);
 const key = JSON.stringify([chatKey,conversationId]);
 let view = orderedSourceChats.get(key);
 if (!view || view.seen !== messages.length) {
   const rows = messages.filter(row=>row.conversationId===conversationId).sort((a,b)=>a.timestamp-b.timestamp);
   view = {seen:messages.length,rows,positions:new Map(rows.map((row,index)=>[row.messageId,index]))};
   orderedSourceChats.set(key,view);
   if (orderedSourceChats.size > 12) orderedSourceChats.delete(orderedSourceChats.keys().next().value);
 }
 return view;
}
function sourceWindow(source) {
 const {rows} = orderedSourceChat(source.chatKey);
 let lo = 0, hi = rows.length;
 while (lo < hi) {
   const mid = Math.floor((lo+hi)/2);
   if(rows[mid].timestamp < source.fromTs)lo=mid+1;
   else hi=mid;
 }
 return renderSourceRows(rows.slice(lo,lo+13).filter(row=>row.timestamp<=source.toTs));
}
const recentMemory = openRecentMemory(path.join(input, 'recent-memory.jsonl'), {
 lookup: lookupSourceMessage, context: sourceContext, canRead: canReadRecent,
 async normalize(record) {
   const rt = await getRuntime();
   await ensureIdentity(rt);
   const normalize = value => rt.normalizer.normalize(value, {register:false}).text;
   return {title: normalize(record.title), detail: normalize(record.detail), tags: record.tags.map(normalize)};
 }
});
const activeMemoryVectors = recentVectors(root, {endpoint:endpointOf, memory:recentMemory});
function evidenceMessages(ids) {
 const messages = new Map();
 let aliases;
 for (const id of ids) {
  const direct = lookupSourceMessage(id);
  if (direct) {
   messages.set(id, direct);
   continue;
  }
  if (!aliases) {
   const file = path.join(input, 'evidence-aliases.json');
   aliases = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
  }
  if (Object.hasOwn(aliases, id)) messages.set(id, lookupSourceMessage(aliases[id]));
 }
 return messages;
}
const temporalMemory = openTemporalMemory(path.join(input,'temporal-memory.jsonl'), lookupSourceMessage);
const roleNotes = openContinuity(path.join(root,'role-notes.jsonl'), lookupSourceMessage, true);
const experiences = openExperiences(path.join(input, 'experiences.jsonl'), lookupSourceMessage);
const tasks = openContinuity(path.join(input,'continuity-tasks.jsonl'), lookupSourceMessage);
const memoryOperations=new DurableLog(path.join(input,'memory-operations.jsonl'),()=>{});
const corrections=new DurableLog(path.join(input,'correction-intents.jsonl'),()=>{});
const workspace=new SceneMemory(input);let paused=false;
function channelScope(chatKey) {
  const split = chatKey.indexOf(':');
  return {kind:chatKey.slice(0,split),id:chatKey.slice(split+1)};
}
const sceneCulture = {
  context(chatKey) {
    return workspace.query({scope:channelScope(chatKey),sceneId:chatKey})
      .filter(entry => entry.sourceScope === chatKey)
      .slice(0,12).map(({kind,text}) => ({kind,text:text.slice(0,220)}));
  },
  async apply(win, candidates, windowId) {
    const scope = channelScope(win.chatKey), sceneId = win.chatKey;
    const frozen = new Set(win.rows.map(row => String(row.id)));
    const messages = new Map(canonicalMessages(input).filter(message =>
      message.role === 'user' && frozen.has(message.messageId) && canonicalChatKey(message.scope) === sceneId
    ).map(message => [message.messageId, message]));
    const accepted = candidates.slice(0,4).flatMap(candidate => {
      if (!['meme','term','topic','rule'].includes(candidate?.kind) ||
          typeof candidate.text !== 'string' || !candidate.text.trim() || candidate.text.length > 220 ||
          !Array.isArray(candidate.evidenceIds) || !candidate.evidenceIds.length || candidate.evidenceIds.length > 6 ||
          !candidate.evidenceIds.every(id => messages.has(id))) return [];
      const ids = [...new Set(candidate.evidenceIds)].sort();
      if (candidate.kind === 'topic' && ids.length < 2) return [];
      return [{kind:candidate.kind,text:candidate.text.trim(),ids}];
    });
    if (!accepted.length) return;
    workspace.ensureScene({operationId:'culture-scene:'+digest(sceneId),sceneId,scope});
    const manual = new Set(workspace.query({scope,sceneId}).filter(entry => entry.authority === 'manual')
      .map(entry => digest([sceneId,entry.kind,entry.text.normalize('NFKC').trim()])));
    for (const {kind,text,ids} of accepted) {
      if (manual.has(digest([sceneId,kind,text.normalize('NFKC').trim()]))) continue;
      workspace.entry({operationId:'culture:'+digest([sceneId,windowId,kind,text,ids]),sceneId,scope,kind,text},
        {evidence:ids.map(id => ({type:'message',id,chatKey:sceneId}))});
    }
  }
};
const relationshipGraph=openRelationshipGraph(input);
const graphIdentities=new DurableLog(path.join(input,'graph-identities.jsonl'),()=>{});
function graphIdentity(p){
 const operationId=requireText(p.operationId,'operationId',200),old=graphIdentities.replay(operationId,p);if(old)return old;
 const nodeId=requireText(p.nodeId,'nodeId',400),platform=requireText(p.platform,'platform',80).toLowerCase(),stableId=requireText(p.stableId,'stableId',200);
 if(!/^[a-z][a-z0-9_-]*$/.test(platform)||!nodeId.startsWith('actor:')&&!nodeId.startsWith('channel:'))throw new MemoryError('INVALID_ARGUMENT','Use an exact platform and account/channel ID');
 return graphIdentities.append(operationId,p,{nodeId,identity:p.revoke?null:JSON.stringify([platform,stableId])},{ok:true});
}
// Channel labels are display names resolved from exact registrations only:
// a group entity whose ID is the very same chat key, and — for a private
// channel without a scene name — the exact counterpart account. Nothing here
// can change identity, scope visibility or evidence.
function graphLabelInputs(entities){
 const byId=new Map(entities.map(e=>[e.id,e]));
 const groupEntityName=key=>{const e=byId.get(key);if(e?.kind!=='group')return null;const n=e.displayName;return n&&n!==key&&n!==String(key).slice(6)?n:null;};
 const counterpartName=key=>{
  if(!String(key).startsWith('private:'))return null;
  const ids=[...new Set(canonicalMessages(input).filter(m=>m.role==='user'&&canonicalChatKey(m.scope)===key).map(m=>m.actorId))];
  if(ids.length!==1)return null; // two-sided DM: no single counterpart, do not guess
  const id=ids[0];
  return byId.get(id)?.displayName||byId.get(String(id).replace(/^qq:/,''))?.displayName||null;
 };
 return {groupEntityName,counterpartName};
}
async function graph(p){const log=messageLog();log.assertReadable();const rt=await getRuntime();await ensureIdentity(rt);const entities=canonicalEntities(input);const result=relationshipGraph.project(log.rows,entities,workspace.state(),{...p,...graphLabelInputs(entities),resolveAccount:id=>rt.normalizer.resolveKnown(id)?.id||id,lookupMessage:id=>log.operations.get(digest(id))?.data.message});graphIdentities.assertReadable();const proofs=new Map(graphIdentities.rows.map(r=>[r.data.nodeId,r.data.identity]));for(const n of result.nodes)n.verifiedIdentities=[...new Set((n.accounts?.map(id=>proofs.get('actor:'+id))||[proofs.get(n.id)]).filter(Boolean))];if(p.includeSimilarity&&p.admin){const all=await graphMemories({admin:true});result.edges.push(...graphSimilarity(result.nodes,all.memories,id=>rt.normalizer.resolveKnown(id)?.id||id));}
 if(p.includeMemories&&p.admin){const all=await graphMemories({admin:true});for(const m of all.memories){const owner=result.nodes.find(n=>n.accounts?.includes(m.actorId)||n.scope&&canonicalChatKey(n.scope)===m.chatKey);if(!owner)continue;const id='memory:'+m.id;result.nodes.push({id,type:'memory',label:m.text?.slice(0,50)||m.kind,degree:1,activity:0,memory:m});result.edges.push({id:'edge:'+id,source:owner.id,target:id,type:'memory',count:1});}}return result;}
async function relationship(p){const log=messageLog();log.assertReadable();return relationshipGraph.revise(p,{messages:log.rows.map(r=>r.data.message),entities:canonicalEntities(input)});}
function graphEvidence(p){
 const log=messageLog();log.assertReadable();if(!Array.isArray(p.ids)||p.ids.length>30)throw new MemoryError('INVALID_ARGUMENT','Up to 30 message IDs required');
 const scope=p.admin?null:canonicalChatKey(p.scope),messages=[];
 for(const id of p.ids){const m=log.operations.get(digest(id))?.data.message;if(m&&(!scope||canonicalChatKey(m.scope)===scope))messages.push(m);}
 return {ok:true,messages};
}
async function graphMemories(p){
 if(!p.admin)throw new MemoryError('FORBIDDEN','Memory expansion requires management access',403);
 const rt=await getRuntime();await ensureIdentity(rt);const manual=memoryCoreOf(rt,factStoreOf(rt)).manual,records=manual.records();
 const entities=canonicalEntities(input),byLabel=new Map(entities.map(e=>[rt.normalizer.resolveKnown(e.id)?.label,e.id]));
 const filtered=records.filter(r=>(!p.actorIds?.length||p.actorIds.includes(byLabel.get(r.speaker)))&&(!p.scope||r.scope===rt.normalizer.scopeLabel(canonicalChatKey(p.scope))));
 const memories=manual.items(filtered).filter(i=>!i.hidden).map(i=>({id:digest([i.key,i.itemKey]),actorId:byLabel.get(filtered.find(r=>r.key===i.key)?.speaker),kind:i.kind,text:i.value||i.text||'',sourceRefs:i.sourceRefs}));
 for(const e of Object.values(workspace.state().entries))if(!p.actorIds?.length&&e.status!=='retracted'&&(!p.scope||workspace.state().scenes[e.sceneId]?.bindings?.some(b=>canonicalChatKey(b)===canonicalChatKey(p.scope))))memories.push({id:e.id,kind:e.kind,text:e.text,chatKey:workspace.state().scenes[e.sceneId]?.bindings?.[0]?canonicalChatKey(workspace.state().scenes[e.sceneId].bindings[0]):null});
 for(const e of readEventRows({libDir:rt.dir}).rows||[])if(!e.retiredAt&&(!p.scope||e.chatKey===canonicalChatKey(p.scope))&&(!p.actorIds?.length||p.actorIds.some(id=>(e.people||[]).includes(rt.normalizer.resolveKnown(id)?.label))))memories.push({id:e.id,kind:'event',text:e.summary||e.text||'',chatKey:e.chatKey});
 return {ok:true,memories};
}
function backfillMessages(p){
 const from=Number(p.from),to=Number(p.to);if(!Number.isFinite(from)||!Number.isFinite(to)||from>to||!p.scope)throw new MemoryError('INVALID_ARGUMENT','Explicit scope/from/to required');
 const chat=canonicalChatKey(p.scope),log=messageLog();log.assertReadable();return log.rows.map(r=>r.data.message).filter(m=>m.role==='user'&&canonicalChatKey(m.scope)===chat&&m.timestamp>=from&&m.timestamp<=to);
}
async function relationBackfill(p){
 const all=backfillMessages(p).slice(0,p.snapshotCount??Infinity),offset=Number(p.offset||0),messages=all.slice(offset,offset+50),total=all.length;
 if(p.preview)return {ok:true,total,batches:Math.ceil(total/50),modelConfigured:!!(configuredSettings().llmBaseURL&&configuredSettings().llmModel)};
 if(!messages.length)return {ok:true,done:true,offset,total};
 const cfg=configuredSettings();
 const entities=canonicalEntities(input),ids=new Set(messages.flatMap(m=>[m.actorId,...(m.mentions||[])]));
 const batchId=digest([p.jobId||'legacy',messages.map(m=>m.messageId)]),pendingFile=path.join(input,'relation-backfill-results',batchId+'.json');
 let parsed;
 if(fs.existsSync(pendingFile))parsed=JSON.parse(fs.readFileSync(pendingFile,'utf8'));
 else {
 if(!cfg.llmBaseURL||!cfg.llmModel)throw new MemoryError('LLM_UNCONFIGURED','Configure a model before starting relation backfill');
 const raw=await callLlmOpenAI({purpose:'relation',baseURL:cfg.llmBaseURL,apiKey:cfg.llmApiKey,model:cfg.llmModel,system:'仅返回JSON对象。'+RELATION_PROMPT,user:JSON.stringify({accounts:entities.filter(e=>ids.has(e.id)).map(e=>({id:e.id,name:e.displayName})),messages}),temperature:.1,maxTokens:2500,timeoutMs:60000});
 try{parsed=JSON.parse(String(raw).replace(/^```(?:json)?\s*|\s*```$/g,''));}catch{throw new MemoryError('MODEL_OUTPUT_INVALID','Invalid relationship JSON',502);}
  if(!parsed||typeof parsed!=='object'||!Array.isArray(parsed.relations||[])||(parsed.relations||[]).length>100)throw new MemoryError('MODEL_OUTPUT_INVALID','Invalid relationship candidates',502);
  atomic(pendingFile,parsed);
 }
 const result=relationshipGraph.extract(parsed.relations||[],{rows:messages,entities,windowId:'backfill:'+digest(messages.map(m=>m.messageId))});
 return {ok:true,...result,offset:offset+messages.length,total,done:offset+messages.length>=total};
}
const appliedCorrections=new Set();
function configuredSettings(){const file=path.join(root,'settings.json');return {...DEFAULT_SETTINGS,...workerData.settings,...(fs.existsSync(file)?JSON.parse(fs.readFileSync(file,'utf8')):{})};}
// Background work is serialized by this worker rather than by legacy global timers.
function settings(){return {...configuredSettings(),autoIndexEnabled:false,consolidateEnabled:false};}
const router=createRouter({dataRoot:legacy,settings:{getSkillConfig:(_id,defaults)=>({...defaults,...settings()})}});
bindHost({config:{DATA_DIR:legacy,SOURCE_DIR:input},settings:{getSkillConfig:(_id,defaults)=>({...defaults,...settings()})},fallbackRoot:root});
const receipts=new Map();
function atomic(file,value){fs.mkdirSync(path.dirname(file),{recursive:true});const tmp=file+'.tmp',fd=fs.openSync(tmp,'w',0o600);try{fs.writeFileSync(fd,JSON.stringify(value,null,2));fs.fsyncSync(fd);}finally{fs.closeSync(fd);}fs.renameSync(tmp,file);}
function message(raw){
 const m={messageId:requireText(raw?.messageId,'messageId',200),conversationId:requireText(raw?.conversationId,'conversationId',200),actorId:requireText(raw?.actorId,'actorId',200),role:requireText(raw?.role,'role',20),timestamp:typeof raw?.timestamp==='number'?raw.timestamp:Date.parse(raw?.timestamp),text:typeof raw?.text==='string'?raw.text:null,scope:raw?.scope};
 canonicalChatKey(m.scope);m.scope={kind:m.scope.kind,id:m.scope.id.trim()};
 if(!['user','assistant','system','tool'].includes(m.role)||!Number.isFinite(m.timestamp)||m.timestamp<=0||m.text===null||m.text.length>100000)throw new MemoryError('INVALID_MESSAGE','Invalid role, timestamp or text');
 if(raw.mentions!==undefined){if(!Array.isArray(raw.mentions)||raw.mentions.length>100)throw new MemoryError('INVALID_MESSAGE','mentions must be an array');m.mentions=raw.mentions.map(x=>requireText(typeof x==='string'?x:x?.actorId,'mention actorId',200));}
 if(raw.replyTo!=null)m.replyTo=requireText(raw.replyTo,'replyTo',200);
 return m;
}
async function entity(p){
 const id=requireText(p.entityId||p.id,'entityId',200),all=canonicalEntities(input),rt=await getRuntime();
 const existing=rt.normalizer.resolveKnown(id)||(/^\d+$/.test(id)?rt.normalizer.resolveKnown(`qq:${id}`):null),canonicalId=existing?.id||id;
 const previousEntity=rt.normalizer.entities.get(canonicalId);
 const e={id:canonicalId,kind:p.kind||previousEntity?.kind||'person',displayName:p.displayName||p.name||id,surfaces:[...new Set([...(previousEntity?.surface||[]),...(p.surfaces||[])])],aliases:[...new Set([...(previousEntity?.aliases||[]),...(p.aliases||[]),...(canonicalId!==id?[id]:[])])]};
 if(!['person','group','self','other'].includes(e.kind)||typeof e.displayName!=='string'||!Array.isArray(e.surfaces)||!Array.isArray(e.aliases)||[...e.surfaces,...e.aliases].some(x=>typeof x!=='string'||!x||x.length>200))throw new MemoryError('INVALID_ENTITY','Invalid entity kind, surfaces or aliases');
 for(const other of all)if(other.id!==canonicalId&&e.aliases.some(a=>other.id===a||other.aliases?.includes(a)))throw new MemoryError('ENTITY_ALIAS_CONFLICT','Alias belongs to another entity',409);
 const index=all.findIndex(x=>x.id===canonicalId);if(index<0)all.push(e);else all[index]=e;
 atomic(path.join(input,'entities.json'),all);await ensureIdentity(rt,{force:true});return {ok:true,entityId:id,label:rt.normalizer.resolveKnown(id)?.label};
}
/**
 * 曾用名的**改绑 / 删除 / 新增 / 列表**。真值只有一处：`input/entities.json`。
 *
 * ── 为什么必须顺手改 registry（`normalizer/registry.json`）────────────────
 * 归一化回落链是 ambiguous → surfaceIndex → registry（`normalize.mjs:1066/1070/1073`）。
 * 把一个名字从所有人身上摘掉后 surfaceIndex 就命不中，于是掉进 registry 里那条**历史编号**；
 * 而编号在后续重建里会被复用 —— 实测 `小明` 在 registry 记的是 `P5071`，那个编号现在
 * 属于「小青」⇒ 摘掉名字不是"变成陌生人"，是**把话记到第三人头上**。
 * 所以：删除必须清 registry 条目，改绑必须把条目指向新主人。
 *
 * `dryRun:true` 只算不写：返回每个名字改后还剩谁、会落到哪个编号、那个编号现在归谁。
 */
async function entityNames(p){
 const action=String(p.action||''),rt=await getRuntime();
 if(!['list','rebind','remove','add'].includes(action))throw new MemoryError('INVALID_ARGUMENT','action must be list, rebind, remove or add');
 const list=[...(Array.isArray(p.surfaces)?p.surfaces:[p.surface])].map(s=>typeof s==='string'?s.trim():'').filter(Boolean);
 if(action!=='list'&&(!list.length||list.length>50))throw new MemoryError('INVALID_ARGUMENT','surfaces must contain 1..50 names');
 if(list.some(s=>s.length>200))throw new MemoryError('INVALID_ARGUMENT','surface longer than 200 chars');
 await ensureIdentity(rt);
 const all=canonicalEntities(input);
 const nameOf=id=>all.find(e=>e.id===id)?.displayName||id;

 // ── list：面板用。只读，不碰任何文件 ────────────────────────────────────
 if(action==='list'){
  const slots=new Map();
  try{for(const row of memoryCoreOf(rt,factStoreOf(rt)).manual.readStore().speakers())slots.set(row.speaker,row.slots);}catch{/* 库读不出来不该让页面打不开 */}
  const entities=all.filter(e=>e.kind!=='self').map(e=>{
   const label=rt.normalizer.labelById.get(e.id)||null;
   return {id:e.id,label,kind:e.kind||'person',displayName:e.displayName||e.id,slots:label?slots.get(label)||0:0,surfaces:[...(e.surfaces||[])]};
  }).sort((a,b)=>b.slots-a.slots||String(a.label||'').localeCompare(String(b.label||'')));
  const claims=new Map();
  for(const e of all)for(const s of (e.surfaces||[]))claims.set(s,(claims.get(s)||0)+1);
  const disputes=[...claims].filter(([,n])=>n>1).map(([surface,n])=>({surface,n,owners:all.filter(e=>(e.surfaces||[]).includes(surface)).map(e=>e.id)})).sort((a,b)=>b.n-a.n);
  return {ok:true,action,entityId:null,entities,disputes};
 }

 const want=requireText(p.entityId,'entityId',400);
 const hit=rt.normalizer.resolveKnown(want)||(/^\d+$/.test(want)?rt.normalizer.resolveKnown('qq:'+want):null);
 const entityId=hit?.id||want,target=all.find(e=>e.id===entityId);
 if(!target)throw new MemoryError('UNKNOWN_ENTITY',`Entity not found: ${entityId}`,404);
 if(list.some(s=>s===entityId||s===entityId.replace(/^qq:/,'')))throw new MemoryError('INVALID_ARGUMENT','surface must not be the entity id itself');

 // 改前快照：这个名字现在被谁声称（含目标自己）
 const before=new Map(list.map(s=>[s,all.filter(e=>(e.surfaces||[]).includes(s)).map(e=>e.id)]));
 // 计划：rebind 独占给目标 / remove 清空 / add 追加（可能造成争抢，前端必须提示）
 const plan=new Map(list.map(s=>{
  const owners=before.get(s);
  return [s,action==='rebind'?[entityId]:action==='remove'?[]:[...new Set([...owners,entityId])]];
 }));

 // 改后的落点 —— 照抄 `_resolveTerm` 的三级回落，不另写一套判断（两套必然漂移）
 const changes=()=>list.map(s=>{
  const after=plan.get(s),n=rt.normalizer;
  let resolve;
  if(after.length>=2)resolve={kind:'ambiguous',label:null,ownerId:null,ownerName:null,note:'多人争抢 ⇒ X 码，谁都认不出'};
  else if(after.length===1)resolve={kind:'entity',label:n.labelById.get(after[0])||null,ownerId:after[0],ownerName:nameOf(after[0]),note:null};
  else{
   // 0 owner 只可能出现在 remove：提交时 registry 条目会一并删掉，所以落点必然是临时编号。
   // 这里不能照抄"当前 registry 里是什么" —— 那会把"改后会掉回 P9318"报成结论，而实际改完并没有。
   const entry=n.registry.get(s);
   resolve={kind:'ephemeral',label:null,ownerId:null,ownerName:null,
    note:entry?.label?`删除后不再对应任何人（registry 里的历史编号 ${entry.label} 会一并清掉）`:'删除后不再对应任何人'};
  }
  return {surface:s,before:before.get(s),after,resolve};
 });

 if(p.dryRun===true)return {ok:true,dryRun:true,action,entityId,label:rt.normalizer.labelById.get(entityId)||null,displayName:target.displayName||entityId,surfaces:[...(target.surfaces||[])],changes:changes()};

 // 提交：先全摘、再按计划加回，一步到位，不留"两人共享"的中间态
 for(const [s,owners] of plan){
  for(const e of all)if((e.surfaces||[]).includes(s)&&!owners.includes(e.id))e.surfaces=e.surfaces.filter(x=>x!==s);
  for(const id of owners){const e=all.find(x=>x.id===id);if(e&&!(e.surfaces||[]).includes(s))e.surfaces=[...(e.surfaces||[]),s];}
 }
 // 名片标题不能指向一个已经不存在的名字
 for(const e of all)if(list.includes(e.displayName)&&!(e.surfaces||[]).includes(e.displayName))e.displayName=(e.surfaces||[])[0]||e.id;
 atomic(path.join(input,'entities.json'),all);
 await ensureIdentity(rt,{force:true});
 // registry 跟着改（见函数头注释）。争抢时不动：反正走 ambiguous 分支，registry 不参与。
 const n=rt.normalizer;
 for(const [s,owners] of plan){
  if(!owners.length){n.registry.delete(s);continue;}
  if(owners.length>1)continue;
  const label=n.labelById.get(owners[0]);if(!label)continue;
  const entry=n.registry.get(s);
  if(entry){entry.label=label;entry.kind=n.kindOf(owners[0]);entry.lastSeen=Date.now();}
  else n.registry.set(s,{hitCount:1,layer:'manual',label,kind:n.kindOf(owners[0]),firstSeen:Date.now(),lastSeen:Date.now()});
 }
 n.save();
 const fresh=all.find(e=>e.id===entityId);
 return {ok:true,dryRun:false,action,entityId,label:n.labelById.get(entityId)||null,displayName:fresh?.displayName||entityId,surfaces:[...(fresh?.surfaces||[])],changes:changes()};
}
// [by:WorkBuddy] 2026-12-02 — 审查台后端（docs/TODO-human-review-page-20261107.md 的 08 号票）。
//
// 只做一件事：把「等人看一眼才能定」的东西摆出来，让人一条条处理完。
// 真值只有两份，页面不许在本地另存「已核对」状态：
//   · 词 —— `normalizer.pending` / `registry`（待审池 6988 条，全库唯一有货的队列）；
//   · 记忆条目 —— `workspace.state().entries`（`legacy:true` 且未 confirmed 的才是未核验）。
// 写操作全部落到服务端既有方法（`normalizer.confirm/drop`、`save()`），刷新后状态一致。
async function reviewOp(p){
 if(!p.admin)throw new MemoryError('FORBIDDEN','Administrator credential required',403);
 const action=String(p.action||''),rt=await getRuntime(),n=rt.normalizer,entities=canonicalEntities(input);
 // 名字 → 声称它的实体。一次建表：待审池 7000 词 × 6300 实体，逐条对扫就是 O(n²)。
 const claims=()=>{const map=new Map();for(const e of entities)for(const s of (e.surfaces||[])){const arr=map.get(s);if(arr)arr.push(e);else map.set(s,[e]);}return map;};
 const who=e=>({id:e.id,name:e.displayName||e.id,label:n.labelById.get(e.id)||null});

 if(action==='summary'){
   const claim=claims();let inEntity=0,newest=0;const byLayer={};
   // 真库（qq-secondary）实测：6988 条待审词**全部**在 registry 里有编号 ⇒ 按「有没有编到人」
   // 区分等于全是"有主"，没用。有意义的分类是「写进人物卡了没有」：
   // inEntity = 已经是某人的正式名字（只是还没人点过"保留"）；registryOnly = 只在词表里映射过。
   for(const [term,v] of n.pending){const l=v.layer||'registry';byLayer[l]=(byLayer[l]||0)+1;if(claim.has(term))inEntity++;if((v.firstSeen||0)>newest)newest=v.firstSeen||0;}
   const entries=Object.values(workspace.state().entries||{});
   return {ok:true,action,pending:{total:n.pending.size,inEntity,registryOnly:n.pending.size-inEntity,byLayer,newest},
     unverified:entries.filter(e=>e.legacy===true&&e.status!=='confirmed').length,entries:entries.length};
 }

 if(action==='pending'){
   const q=String(p.q||'').trim().toLowerCase(),want=String(p.filter||'all'),layer=String(p.layer||'');
   const limit=Math.max(1,Math.min(500,Number(p.limit)||100)),offset=Math.max(0,Number(p.offset)||0);
   const order=String(p.order||'recent'),claim=claims(),rows=[];
   for(const [term,v] of n.pending){
     const owners=claim.get(term)||[],reg=n.registry.get(term),mapped=Boolean(reg?.label);
     if(want==='surface'&&!owners.length)continue;
     if(want==='registry'&&owners.length)continue;
     if(layer&&(v.layer||'registry')!==layer)continue;
     if(q&&!term.toLowerCase().includes(q))continue;
     rows.push({term,layer:v.layer||'registry',count:Number(v.count)||0,firstSeen:v.firstSeen||null,reason:v.reason||'',
       ownerCount:owners.length,owners:owners.slice(0,4).map(who),mapped,
       hitCount:Number(reg?.hitCount)||0,label:reg?.label||null,kind:reg?.kind||null});
   }
   if(order==='term')rows.sort((a,b)=>a.term.localeCompare(b.term,'zh'));
   else if(order==='count')rows.sort((a,b)=>b.count-a.count||b.hitCount-a.hitCount);
   else rows.sort((a,b)=>(b.firstSeen||0)-(a.firstSeen||0));
   return {ok:true,action,total:rows.length,offset,limit,items:rows.slice(offset,offset+limit)};
 }

 if(['confirm','ignore','drop'].includes(action)){
   const terms=[...new Set((Array.isArray(p.terms)?p.terms:[p.term]).map(t=>String(t??'').trim()).filter(Boolean))];
   if(!terms.length||terms.length>500)throw new MemoryError('INVALID_ARGUMENT','terms must contain 1..500 words');
   const claim=claims();
   // 实体身上的名字是身份真值，摘它必须走 entity-names（那边同步三份文件并重装词表）。
   // 在这里放行会得到「删了但还在匹配」的假成功 —— 宁可拒绝并指路。
   // 干跑不拒：页面要能看见「这一条为什么删不动」，不然只能看到一个 400 文案。
   const blocked=new Set(terms.filter(t=>(claim.get(t)||[]).length));
   if(action==='drop'&&blocked.size&&p.dryRun!==true)throw new MemoryError('INVALID_ARGUMENT',
     `这些词仍在实体身上，请先去「曾用名」页改绑或删除：${[...blocked].slice(0,5).join('、')}${blocked.size>5?' 等':''}`);
   if(p.dryRun===true)return {ok:true,dryRun:true,action,blocked:blocked.size,changes:terms.map(t=>{
     const reg=n.registry.get(t),owners=claim.get(t)||[];
     return {term:t,owners:owners.slice(0,4).map(who),hitCount:Number(reg?.hitCount)||0,label:reg?.label||null,
       blocked:blocked.has(t),
       after:blocked.has(t)?'删不动：还在人物卡里，请去「曾用名」页处理'
         :action==='confirm'?'永久保留，不再出现在待审池':action==='ignore'?'移出待审池，词表不动':'词表与待审池都摘掉，以后这串不再替换'};
   })};
   const results=[];
   for(const t of terms){
     if(action==='confirm')results.push(n.confirm(t));
     else if(action==='ignore')results.push({term:t,ignored:n.pending.delete(t)});
     else results.push(n.drop(t));
   }
   n.save();
   return {ok:true,dryRun:false,action,changed:results.length,results,pendingTotal:n.pending.size};
 }

 if(action==='entries'){
   const entries=Object.values(workspace.state().entries||{});
   const rows=entries.filter(e=>p.all===true?true:(e.legacy===true&&e.status!=='confirmed')).map(e=>({
     id:e.id,sceneId:e.sceneId,kind:e.kind,text:e.text,status:e.status,authority:e.authority,
     legacy:e.legacy===true,rev:e.rev,evidence:(e.evidence||[]).length,shareable:e.shareable===true,
     locator:e.legacyRecord?.origin?.source?.locator||null,derivedFrom:(e.derivedFrom||[]).length}));
   return {ok:true,action,total:rows.length,items:rows};
 }

 throw new MemoryError('INVALID_OPERATION','action must be summary, pending, confirm, ignore, drop or entries');
}
async function ingest(p) {
 if(!Array.isArray(p.messages)||p.messages.length>500)throw new MemoryError('INVALID_ARGUMENT','messages must be an array with at most 500 items');
 const results=[], reminderCapture={written:0,replayed:0,rejected:0};
 let accepted=0,duplicates=0,rejected=0;
 const now=requestNow(p);
 const originFile=path.join(input,'portable-origin.json');
 const origin=fs.existsSync(originFile)?JSON.parse(fs.readFileSync(originFile,'utf8')).namespace:null;
 const reminderTimeZone=configuredSettings().reminderTimeZone || 'UTC';
 try { zonedParts(now,reminderTimeZone); } catch { throw new MemoryError('INVALID_ARGUMENT','reminderTimeZone must be an IANA time zone'); }
 for(const raw of p.messages){
   let m,old;
   try{
     m=message(raw);
     if(workerData.evaluation===true && m.timestamp>now)throw new MemoryError('INVALID_TIME','Future message in evaluation prefix');
     const operationId=digest(m.messageId);
     const log=messageLog();
     old=log.replay(operationId,m);
     if(!old)log.append(operationId,m,{message:m},{ok:true,messageId:m.messageId});
   }catch(e){
     rejected++;
     results.push({messageId:raw?.messageId??null,status:e.status===409?'conflict':'invalid',code:e.status===409?'MESSAGE_CONFLICT':e.code||'INVALID_MESSAGE',error:e.message});
     continue;
   }
   if(old)duplicates++;
   else accepted++;
   results.push({messageId:m.messageId,status:old?'duplicate':'accepted'});
   try{
     const captured=captureExplicitReminder(m,observations,now,origin,{timeZone:reminderTimeZone});
     if(captured)reminderCapture[captured.ok?(captured.replayed?'replayed':'written'):'rejected']++;
   }catch{reminderCapture.rejected++;}
 }
 return {ok:true,accepted,duplicates,rejected,results,reminderCapture};
}
async function remember(p){
 const operationId=requireText(p.operationId||p.deliveryId||digest(p),'operationId',200),replayed=memoryOperations.replay(operationId,p);if(replayed)return replayed;
 const actorId=requireText(p.actorId||p.userId,'actorId',200),text=requireText(p.text,'text',12000),chatKey=canonicalChatKey(p.scope),kind=p.kind||'preference';
 if(!FACT_KINDS.includes(kind)||kind==='pattern')throw new MemoryError('INVALID_KIND','Unsupported explicit memory kind');
 const rt=await getRuntime();await ensureIdentity(rt);const hit=rt.normalizer.resolveKnown(actorId)||rt.normalizer.resolveKnown(`qq:${actorId}`);
 if(!hit)throw new MemoryError('UNKNOWN_ENTITY','Register actor before writing memory');
 const source=p.source||'assistant';if(!Array.isArray(p.evidenceIds||[]))throw new MemoryError('INVALID_EVIDENCE','evidenceIds must be an array');
 const ids=[...new Set(p.evidenceIds||[])];if(ids.some(x=>typeof x!=='string'))throw new MemoryError('INVALID_EVIDENCE','evidenceIds must be strings');
 const messages=evidenceMessages(ids);
 if(!['manual','assistant','evidence'].includes(source))throw new MemoryError('INVALID_SOURCE','source must be manual, assistant or evidence');
 if(source!=='manual'&&!ids.length)throw new MemoryError('EVIDENCE_REQUIRED','Non-manual memories require accepted source messages');
 const refs=ids.map(id=>{const m=messages.get(id);if(!m||canonicalChatKey(m.scope)!==chatKey||source!=='manual'&&m.role!=='user')throw new MemoryError('INVALID_EVIDENCE','Evidence must be an accepted user message in the requested scope');return {type:'message',id,chatKey,fromTs:m.timestamp,toTs:m.timestamp,reporterId:m.actorId,aboutActorId:actorId,attribution:rt.normalizer.resolveKnown(m.actorId)?.label===hit.label?'self-report':'third-party'};});
 if(source==='manual')refs.push({type:'manual',id:operationId,chatKey});
 const scope=rt.normalizer.scopeLabel(chatKey),store=factStoreOf(rt),previous=store.getSlot({speaker:hit.label,target:'',fact_kind:kind,scope}),normalized=rt.normalizer.normalize(text,{register:false}).text;
 const itemKey=itemKeyOf(kind,{attr:p.attr||p.itemKey,aspect:p.aspect||p.itemKey});if(kind==='trait'&&!itemKey)throw new MemoryError('INVALID_ARGUMENT','trait requires attr or itemKey');
 const content=itemKey?{items:upsertSlotItem(previous,itemKey,normalized,{mergeMulti:kind==='trait'&&isMultiValueTrait(itemKey)}).items,source:source==='manual'?'manual':'assistant-remember'}:{text:normalized,source:source==='manual'?'manual':'assistant-remember'};
 const delivery={id:digest(operationId),fingerprint:digest(p)},existing=store.deliveryOf(delivery.id);
 if(existing&&existing.delivery.fingerprint!==delivery.fingerprint)throw new MemoryError('OPERATION_CONFLICT','operationId content differs',409);
 let result;
 if(existing) result={ok:true,saved:false,replayed:true,rev:existing.rev,kind};
 else {const r=store.put({speaker:hit.label,target:'',fact_kind:kind,scope,content,evidenceIds:itemKey?[`item:${scope}:${hit.label}:${itemKey}`]:(ids.length?ids:[`manual:${operationId}`]),provenance:refs,itemProvenance:itemKey?{[itemKey]:refs}:{},delivery,at:new Date().toISOString()});result={ok:true,saved:r.action==='update',action:r.action,rev:r.rev,kind,itemKey,speaker:hit.label};}
 return memoryOperations.append(operationId,p,{kind,actorId,scope,source},result);
}
// [by:WorkBuddy] 票 07：窗口级 eventRefs 已由 core/event-gist.mjs 的 eventRefsOf 取代
// （有 evidenceIds 产 message 级引用，否则原样退回 window 级形状）。
function subjectScope(p) { return canonicalChatKey(p.scope); }
async function subjects(p) {
 const rt=await getRuntime(),scope=rt.normalizer.scopeLabel(subjectScope(p)),store=openSubjectStore(rt.dir);
 return {ok:true,subjects:store.list({q:p.q||''}).filter(s=>s.scopeBinding===scope)};
}
async function subject(p) {
 const rt=await getRuntime(),scope=rt.normalizer.scopeLabel(subjectScope(p)),store=openSubjectStore(rt.dir),result=store.get(requireText(p.subjectId,'subjectId',200));
 if(result.subject.scopeBinding!==scope)throw new MemoryError('NOT_FOUND','Subject not found in this scope',404);
 return {...result,observations:result.observations.filter(o=>o.sourceScope===scope)};
}
async function discover(p) {
 const operationId='thing:'+digest(requireText(p.operationId||digest(p),'operationId',200)),old=memoryOperations.replay(operationId,p);if(old)return old;
 const chatKey=subjectScope(p),name=requireText(p.name||p.label,'name',200);
 if(!Array.isArray(p.evidenceIds)||!p.evidenceIds.length)throw new MemoryError('EVIDENCE_REQUIRED','Provide the user messages that introduced this thing');
 if(p.evidenceIds.some(id=>typeof id!=='string')||p.aliases!==undefined&&(!Array.isArray(p.aliases)||p.aliases.some(a=>typeof a!=='string')))throw new MemoryError('INVALID_DISCOVERY','evidenceIds and aliases must be string arrays');
 const ids=[...new Set(p.evidenceIds.map(String))],all=evidenceMessages(ids);
 const messages=ids.map(id=>{const m=all.get(id);if(!m||m.role!=='user'||canonicalChatKey(m.scope)!==chatKey)throw new MemoryError('INVALID_EVIDENCE','Use accepted user messages from this scope');return {...m,id};});
 const rt=await getRuntime();await ensureIdentity(rt);
 const statement=p.statement||'',quote=p.quote||messages.find(m=>m.text.includes(name)&&(p.aliases||[]).every(a=>m.text.includes(a)))?.text||'';
 const win={chatKey,rows:messages.map(m=>({id:m.id,text:m.text,role:m.role,self:false})),fromTs:messages.reduce((n,m)=>Math.min(n,m.timestamp),Infinity),toTs:messages.reduce((n,m)=>Math.max(n,m.timestamp),0)};
 const scope=rt.normalizer.scopeLabel(chatKey),requests=prepareDiscoveries({win,windowId:'api:'+digest(operationId),scope,discoveries:[{label:name,kind:p.kind||'concept',statement,quote,interpretation:p.interpretation||(statement?'definition':'mention'),aspect:p.aspect,aliases:p.aliases||[],claimType:p.claimType||'fact',evidenceIds:ids}],normalize:text=>rt.normalizer.normalize(String(text),{register:false}).text});
 const results=applyDiscoveries(openSubjectStore(rt.dir),requests,win,scope),result={ok:true,saved:true,discoveries:results.flatMap(r=>r.discoveries||[])};
 return memoryOperations.append(operationId,p,{scope,name},result);
}
async function subjectRevision(p) {
 const operationId='subject-revision:'+digest(requireText(p.operationId,'operationId',200));
 const old=memoryOperations.replay(operationId,p);if(old)return old;
 await subject(p);const rt=await getRuntime();
 const request={...p,operationId};
 if(p.action==='correct')request.statement=rt.normalizer.normalize(requireText(p.statement,'statement',2000),{register:false}).text;
 const updated=openSubjectStore(rt.dir).reviseObservation(request);
 return memoryOperations.append(operationId,p,{subjectId:p.subjectId},updated);
}
function recalledSubjects(rt, scope, query, { namedOnly = false } = {}) {
 const { subjectDetails } = subjectSection(memoryCoreOf(rt, factStoreOf(rt)).subjects, scope, query, 4);
 return subjectDetails.filter(d => !namedOnly ||
  (d.subject.kind !== 'group' && d.sourceScope === scope && d.knowledgeStatus !== 'candidate'))
  .map(d => ({
   id: `subject:${d.id || digest(d)}`,
   text: `${d.knowledgeStatus === 'candidate' ? '【待确认】' : d.authority === 'manual' ? '【人工修订】' : '【来源观察】'}${d.possibleConflict ? '【存在不同说法】' : ''}${d.subject.label} · ${d.aspect}：${d.statement}`,
   layer: 'subject', knowledgeStatus: d.knowledgeStatus || 'observed',
   authority: d.authority || 'automatic', possibleConflict: !!d.possibleConflict, sourceRefs: d.provenance || []
  }));
}
function recentScopeFilter(chatKey) {
 const known = new Map();
 return source => {
   if (!known.has(source)) known.set(source, canReadRecent(source, chatKey));
   return known.get(source);
 };
}
function recallRecentEvents(rt, query, chatKey, now) {
 const index = getEventIndex({libDir:rt.dir});
 const hits = searchEvents(index, query, {allowChat:recentScopeFilter(chatKey),limit:12});
 if (!hits.length) return [];
 const rows = index.byEventId;
 const usage = readHitLog({libDir:rt.dir}).counts;
 return hits.flatMap(({id,score}) => {
   const row = rows.get(id);
   if (!row || row.retiredAt || row.supersededBy) return [];
   // [by:DS] 2026-12-01 — 近期层用「近期窗口」的曲线，长期层用「退役」曲线。
   // 原来两层共用 `retireDays`，于是 `recentMemoryDays` 只在主动记忆那条路上生效，
   // 事件层永远按 30 天算 ⇒ 用户改设置看不出任何变化。
   const retention = eventStrength(rt,row,usage.get(id),now,rt.settings.recentMemoryDays);
   if(retention < (Number(rt.settings.retireMinRecall)||0.1)) return [];
   const lookupMessage = ref => {
     const message = lookupSourceMessage(ref);
     return message && {...message,chatKey:canonicalChatKey(message.scope)};
   };
   if (!auditEventQuotation(row, {lookupMessage,quote:row.quote}).ok) return [];
   return [{id:`event:${id}`,layer:'recent',participants:row.who,title:row.title,detail:row.items?.length===1?row.items[0].detail:undefined,
     text:row.summary||row.title,score:score*(0.85+0.15*retention),sourceRefs:eventRefsOf(row)}];
 });
}
function eventStrength(rt, row, rehearsal, now, days) {
 const opened = recentMemory.usage(`event:${row.id}`);
 const last = Math.max(opened?.at || 0, rehearsal?.lastAt || 0, row.lastHitAt || 0, Date.parse(row.createdAt) || 0, row.toTs || 0);
 // `days` 显式传入时用它（近期层按 recentMemoryDays 算），未传则退回退役天数（长期层）。
 const window = Number(days) > 0 ? Number(days) : rt.settings.retireDays;
 return eventRetention({idleDays:(now-last)/86_400_000,hits:(opened?.count||0)+(rehearsal?.n||0)+(row.hits||0),
   days:window,gain:rt.settings.retireHalfLifeGain}).retention;
}
function eventSemanticHits(rt, search, chatKey, audit=false) {
 if (!rt.store.count) return [];
 const allowed = recentScopeFilter(chatKey);
 const rows = getEventIndex({libDir:rt.dir}).byEventId;
 let matches;
 try { matches = rt.store.search({...search,kind:'event',filter:meta=>{
   const row=rows.get(meta.id);
   return !!row?.promotedAt && !row.retiredAt && !row.supersededBy && row.chatKey===meta.chatKey && allowed(row.chatKey);
 }}); }
 catch (error) {
   if (!['ENCODING_MISMATCH','MODEL_MISMATCH','DIM_MISMATCH'].includes(error.code)) throw error;
   return [];
 }
 const usage = readHitLog({libDir:rt.dir}).counts;
 const now = Date.now();
 return matches.hits.filter(hit=>hit.score>=0.25 && (!audit || auditEventQuotation(rows.get(hit.id), {
   lookupMessage: ref => { const m=lookupSourceMessage(ref); return m && {...m,chatKey:canonicalChatKey(m.scope)}; },
   quote: rows.get(hit.id)?.quote
 }).ok)).map(({id,score})=>{
   const row=rows.get(id);
   return {id:`event:${id}`,layer:'long-term',participants:row.who,text:row.summary||row.title,
     score:score*(0.85+0.15*eventStrength(rt,row,usage.get(id),now)),sourceRefs:eventRefsOf(row)};
 });
}
function sameRecentStory(record, event) {
 const text = value => String(value??'').normalize('NFKC').toLowerCase().replace(/[\s\p{P}\p{S}]/gu,'');
 return event.sourceRefs.some(ref => record.sourceRefs.some(source => source.id === ref.id)) &&
   (text(record.text) === text(event.text) || !!event.detail && text(record.detail) === text(event.detail) && text(record.title) === text(event.title));
}
function keywordMemoryHits(rt, {project,chatKey,query,now=Date.now(),limit=4}) {
 const active = recentMemory.query({project,chatKey,query,limit,days:rt.settings.recentMemoryDays,
   minRetention:rt.settings.retireMinRecall});
 const events = recallRecentEvents(rt,query,chatKey,now)
   .filter(event => !active.some(record => sameRecentStory(record,event)));
 return [...active,...events].sort((a,b)=>b.score-a.score).slice(0,limit);
}
async function openRecentSource(p) {
 const chatKey = canonicalChatKey(p.scope);
 if (!String(p.id).startsWith('event:')) return recentMemory.source({...p,chatKey});
 const rt = await getRuntime();
 const row = readEventRows({libDir:rt.dir}).rows.find(event => `event:${event.id}` === p.id);
 if (!row || row.retiredAt || row.supersededBy || !canReadRecent(row.chatKey,chatKey)) {
   throw new MemoryError('NOT_FOUND','Memory source not found',404);
 }
 const source = eventRefsOf(row)[p.sourceIndex ?? 0];
 if (!source) throw new MemoryError('NOT_FOUND','Memory source not found',404);
 const messages = source.type === 'message' ? sourceContext(source.chatKey, source.id) : sourceWindow(source);
 if (messages.length && row.promotedAt) {
   const last = Math.max(row.lastHitAt||0, readHitLog({libDir:rt.dir}).counts.get(row.id)?.lastAt||0);
   if(Date.now()-last>=REHEARSAL_COOLDOWN_MS)recentMemory.use(p.id,true);
 }
 return {ok:true,id:p.id,source,available:messages.length>0,messages};
}
// ── [by:WorkBuddy] 2026-12-02 — 自动注入的三处收口 ────────────────────────────
// 依据（2026-12-02 实测，1.23M 行消息 / 9683 条事实槽 / 7023 条事件）：
//  · 冷启动首次 recall 55742ms（现读 782MB 建词表），插件只等 2600ms ⇒ 重启后第一轮必空；
//  · 「你觉得牢头这个人怎么样」返回无关事件，而「牢头是谁」能答对 ⇒ 框架词把分数分母撑大了；
//  · 837 条事实槽 / 748 条事件里躺着 `〔X####〕`，且原样进提示词（编号不可反解，纯噪声）。

// ① 启动预热：词表装载是"第一次有人问才去做"的懒加载，进程刚起的两分钟内等于没有记忆。
//    这里把装载做成可预先触发的一次性动作，并且**并发安全** —— 预热还在跑时来的召回
//    会等同一个 Promise，而不是再读一遍 782MB（实测两路并发会把启动拖成两倍）。
let identityInflight = null;
function ensureIdentityOnce(rt) {
  if (!identityInflight) identityInflight = Promise.resolve(ensureIdentity(rt)).finally(() => { identityInflight = null; });
  return identityInflight;
}
async function prewarm() {
  const started = Date.now();
  const rt = await getRuntime();
  await ensureIdentityOnce(rt);
  // 事实槽与事件索引同样是首次读盘才建，一并热掉，免得第一轮召回再等一次。
  factStoreOf(rt);
  try { getEventIndex({ libDir: rt.dir }); } catch { /* 索引坏了不该拦启动 */ }
  return { ok: true, loaded: true, ms: Date.now() - started };
}

// ② 问句里的"框架词"：它们不指向任何人，却因为 idf 高而抢走全部分数。
//    实测同一批数据：`牢头是谁` → 命中牢头的事件；`你觉得牢头这个人怎么样` → 毫不相关的事件。
const QUERY_FRAMING_RE = /(你觉得|你认为|你们觉得|你对|你们对|对于|关于|这个人|那个人|这货|那货|他这个人|她这个人|怎么样|怎样|如何|是什么样的人|什么样的人|有什么印象|什么印象|印象如何|评价一下|你怎么看|你感觉|你觉得呢|说说|聊聊|讲讲|是谁)/g;
/** 把问句剥成"只剩要查的东西"；剥完没有实体就退回原句（避免把整句洗没）。 */
function focusQuery(query) {
  const raw = String(query || '');
  const stripped = raw.replace(QUERY_FRAMING_RE, ' ').replace(/[\s，。！？、,.!?~～…:：;；"'“”‘’()（）]+/g, ' ').trim();
  return stripped.length >= 2 ? stripped : raw;
}

// ③ 坏编号（`〔X1234〕`）：当年把"认不出是谁"写成了派生编号，重建词表后没人能反解。
//    已有的这批不再参与竞争（权重归零、排在最后），显示时替换成「某人」免得乱码进提示词。
const BROKEN_LABEL_RE = /〔X\d+〕/;
const hasBrokenLabel = text => BROKEN_LABEL_RE.test(String(text || ''));
const cleanBrokenLabels = text => String(text || '').replace(/〔X\d+〕/g, '某人');
/**
 * [by:WorkBuddy] 2026-12-02 — 注入块里的人名：编号换成短名，长群名片压成冒号前段。
 *
 * 为什么要做：P1043 的现名片是「kj：今天整理完了所有练习题」，旧名/常用名是
 * 「示例小白兔」。事实槽里存的是名片串，于是块里读成
 * `kj：练习…：性格脾气：…`（双冒号），事件摘要里又是 `〔P1043〕`。用户看到这个名字认不出
 * 是自己问的那个人，会以为记忆认错了人 —— 实际认对了（`registry` 里两个名字都指向 P1043）。
 *
 * 取名规则（按优先级）：
 *  ① 用户当轮说出口的那个名字（问「示例小白兔」就显示「示例小白兔」）；
 *  ② 名片里冒号/括号前的那段（`kj：练习…` → `kj`），同长度取短的；
 *  ③ 实在没有就退回原名。
 * 只替换「已知 label」和「长度≥8 的长名片」，普通短名（柚子/牢头）不参与，避免误伤正文。
 * ⚠️ `normalizer.entities` 里的 `surface` 是 **Set**（不是数组，`JSON.stringify` 出来是 `{}`），
 *    只按数组读会静默拿到空列表 ⇒ 整个名字表为空、替换全不生效（实测踩到）。
 */
const nameList = value => value instanceof Set ? [...value] : Array.isArray(value) ? value : [];
function displayNameBook(rt, query) {
  const q = String(query || '');
  const byLabel = new Map(), longToShort = new Map();
  const consider = (entry, label) => {
    if (!label) return;
    const names = [entry?.displayName, ...nameList(entry?.surface), ...nameList(entry?.surfaces)]
      .filter(name => typeof name === 'string' && name.trim().length >= 2);
    if (!names.length) return;
    const spoken = q ? names.filter(name => q.includes(name)).sort((a, b) => b.length - a.length)[0] : '';
    // 优先「本身就是完整名字」的那些（不带冒号/括号），再取最短的：
    // P1043 的名片是 `kj：今天整理完了所有练习题`，旧名是 `示例小白兔`
    // ⇒ 显示「示例小白兔」而不是机械截断出的「kj」—— 事件摘要里本来就是「示例小白兔」，
    // 截成「kj」会让同一条记忆自己前后不一致（实测「kj向小红借书」对「示例小白兔向小红借书」）。
    // 只有所有名字都带冒号时，才退回截断法。
    const plain = names.filter(name => !/[：:（(]/.test(name) && name.length <= 12).sort((a, b) => a.length - b.length);
    const short = spoken || plain[0] || names
      .map(name => name.split(/[：:]/)[0].replace(/[（(].*$/, '').trim())
      .filter(Boolean).sort((a, b) => a.length - b.length)[0] || names[0];
    const key = String(label);
    if (!byLabel.has(key) || short.length < byLabel.get(key).length) byLabel.set(key, short);
    for (const name of names) if (name.length >= 8 && name !== short) longToShort.set(name, short);
  };
  for (const entry of rt.normalizer.entities.values()) {
    consider(entry, rt.normalizer.labelById?.get(String(entry?.id)) || entry?.label);
  }
  return { byLabel, longToShort };
}

function humanizeNames(items, rt, query) {
  const { byLabel, longToShort } = displayNameBook(rt, query);
  if (!byLabel.size && !longToShort.size) return items;
  return items.map(item => {
    const raw = String(item?.text ?? '');
    if (!raw) return item;
    let text = raw.replace(/〔([A-Z]\d+)〕/g, (token, label) => byLabel.get(label) || token);
    for (const [name, short] of longToShort) if (text.includes(name)) text = text.split(name).join(short);
    return text === raw ? item : { ...item, text };
  });
}

/**
 * 坏编号的条目权重归零并沉到队尾：只在"实在没有别的"时才会出现。
 *  ⚠️ 两个分支都返回**新数组**：调用方习惯是 `items.length=0; items.push(...settled)`，
 *  如果这里在没有坏编号时 `return items`（同一个引用），那一步就等于先把结果清空再往里推空 ——
 *  实测「问小明」直接变成 0 条（排查了半天，不是检索的问题，是这个别名）。 */
function demoteBrokenLabels(items) {
  if (!items.some(item => hasBrokenLabel(item.text))) return [...items];
  for (const item of items) {
    if (!hasBrokenLabel(item.text)) continue;
    item.score = 0;
    item.brokenLabel = true;
    item.text = cleanBrokenLabels(item.text);
  }
  return [...items.filter(item => !item.brokenLabel), ...items.filter(item => item.brokenLabel)];
}

async function recall(p){
 const plan=conversationPlan(p);
 const now=requestNow(p);
 if(p.observations!==undefined)return observations.query(p.scope,p.observations,now);
 const chatKey=canonicalChatKey(p.scope),rt=await getRuntime();await ensureIdentityOnce(rt);
 const query=plan.active ? (plan.intent==='greeting'?'':plan.query) : typeof p.query==='string'?p.query.trim():'',scope=rt.normalizer.scopeLabel(chatKey),facts=memoryCoreOf(rt,factStoreOf(rt)).manual.readStore();if(facts.readOnlyReason)throw new MemoryError('STORAGE_UNAVAILABLE',facts.readOnlyReason,503);
 const lineage=readLineage(rt.dir);if(!lineage.ok)throw new MemoryError('STORAGE_UNAVAILABLE',lineage.error,503);
 // [by:WorkBuddy] 2026-12-02 — 自动注入默认就是自然召回（`natural!==false`）。
 // 原来要求显式 `natural===true`，而唯一的生产调用方（QQ Agent 的 memory-vec 插件
 // `injectV1`）从来没传过这个字段 ⇒ 整段自然召回在线上是死代码：实测同一句问话
 // 走老路径注入 25 条 / 4722 字符（19 条无关、17 条含〔X####〕），走这里 3 条 / 354 字符。
 const naturalAutomatic = p.purpose==='automatic' && p.natural!==false;
 const messages=naturalAutomatic ? [] : messagesOfChat(chatKey),entities=canonicalEntities(input);
 const displayItems = items => {
   const visible = items.map(({participants,fieldOwner,fieldKey,...item})=>item);
   return p.agentView === true ? agentRecallItems(visible,p,rt.normalizer,entities) : visible;
 };
 const allEntities=[...rt.normalizer.entities.values(),...entities];
 const named=mentionedPeople(plan.active ? plan.turn : query,allEntities);
if (plan.active) {
 named.ids=named.ids.filter(id=>rt.normalizer.entities.get(id)?.kind!=='self');
 const explicit = Array.isArray(p.actorIds) && p.actorIds.length ? p.actorIds : plan.mentions;
 if (explicit.length) named.ids = [...explicit];
 else if (!named.ids.length && !named.ambiguous?.length && plan.speaker && query &&
   (/我|咱|自己/.test(plan.turn) || plan.previous || (chatKey.startsWith('private:') && plan.intent!=='portrait'))) named.ids = [plan.speaker];
}
 // [by:WorkBuddy] 2026-12-01 — 问句里点名的人（含曾用名）落到事实槽的标签上。
 // 归一化会把「示例小白兔」换成〔P9318〕，而槽的 speaker/target 正是 P 标签 ⇒ 这里对齐。
 // ⚠️ 标签在 `normalizer.labelById` 上，`normalizer.entities` 的值只有 `{id,kind,surface,aliases}`
 //  —— 读 `e.label` 会静默拿到 undefined，focus 就永远不触发（实测踩到）。
 // ⚠️ 还要排除 `self`：「你对柚子有什么印象」里的「你」也会被认成 SELF。
const focusLabels=new Set();
const focusNames=[];
// [by:WorkBuddy] 2026-12-02 — 每个人在库里有几条事实槽（只数 speaker/target 正好是这个编号的）。
// 用途：名字有歧义时（`洛`/`柚子` 各有 2 个主人）挑"真的有档案的那个"，而不是整句放弃。
const labelSlotCount=new Map();
// [by:WorkBuddy] 2026-12-02 — 同一份计数再按**本群**分一份：歧义裁决要问的是"本群谁真有档案"。
// ⚠️ 不能只留本群那一份：实测 P6842（鲸铃/大肥鱼）33 条槽**全在私聊**，五个群都是 0
//   ⇒ 只按本群记数会把所有歧义名一起判死（连「洛」这种只有一个人有档案的也救不回来）。
const labelScopeSlotCount=new Map();
if(!plan.active && named.ambiguous?.length)for(const slot of facts.slots.values()){
  for(const label of [slot.speaker,slot.target])if(label){
    labelSlotCount.set(label,(labelSlotCount.get(label)||0)+1);
    if(slot.scope===scope)labelScopeSlotCount.set(label,(labelScopeSlotCount.get(label)||0)+1);
  }
}
const arbitration=[];
// [by:WorkBuddy] 2026-12-02 — 每个人的**显示名**（历史别名里的现名片也可能命中）。
// 为什么需要两份：事件摘要存的是 `〔P2358〕` 这种编号，事实槽存的是显示名
// ⇒ 只用编号去匹配，"关于他的档案"会被判成"跟他无关"而排到最后（实测问示例小白兔时
// 三条群聊把 kj 的档案全挤掉，就是这个口径不一致）。
const nameById=new Map();
for(const e of allEntities){
 const id=String(e?.id||'');if(!id)continue;
 const name=String(e?.displayName||(Array.isArray(e?.surface)?e.surface[0]:'')||'');
 if(name&&!nameById.has(id))nameById.set(id,name);
}
for(const id of named.ids){
 const e=rt.normalizer.entities.get(id)||allEntities.find(x=>x.id===id);
 if((e?.kind||'person')==='self')continue;
 const label=rt.normalizer.labelById?.get(id)||e?.label||rt.normalizer.resolveKnown(id)?.label||rt.normalizer.resolveKnown('qq:'+id)?.label;
 if(label){focusLabels.add(String(label));focusNames.push(nameById.get(String(id))||String(label));}
}
// 歧义名：mentionedPeople 只把"唯一主人"的名字放进 ids，多个主人时整句放弃 ——
// 实测 `洛`/`柚子`/`虚仔` 都卡在这里，结果是"问谁都不给谁"，退回与问题无关的近期事件。
// [by:WorkBuddy] 2026-12-02 — 原来的裁决有两个毛病：
//   ① 只数**全库**槽数：本群一个人都没档案时照样硬指一个人（「大肥鱼」@大肥鱼群 ⇒ 指给外群的 P6842）；
//   ② 裁决结果只进 focusLabels/focusNames，**不进 named.ids** —— 而 `people` 只由 named.ids 生成
//      ⇒ 认出来的人也拿不到档案，等于白认（实测问「大肥鱼」判给了鲸铃，输出却是三条无关群聊）。
// 现在的规则：
//   · 本群有人有槽 ⇒ 用本群最多的那个（严格领先才认）；
//   · 本群全 0 ⇒ 退回全库（很多人的档案只在私聊里，见 labelScopeSlotCount 的注释）；
//   · 同名候选 **≥5 个** ⇒ 弃权，并在块尾明说"有 N 个人同名"（实测「大肥鱼」15 个主人、
//     其中 3 个有槽 —— 这种名字问句里根本确定不了指谁，认一个等于瞎猜，比不认更糟）。
const AMBIGUOUS_MAX_CANDIDATES=4;
let ambiguousNotice=null;
for(const term of named.ambiguous||[]){
 const cands=[];
 for(const e of allEntities){
  if((e?.kind||'person')==='self')continue;
  const names=[e.id,e.displayName,...(Array.isArray(e.surface)?e.surface:e.surfaces||[]),...(e.aliases||[])].map(String);
  if(!names.includes(term))continue;
  const label=rt.normalizer.labelById?.get(e.id)||e.label;if(!label)continue;
  cands.push({id:String(e.id),label:String(label),name:nameById.get(String(e.id))||String(e.displayName||term)});
 }
 if(cands.length<2)continue;
 const local=cands.map(c=>labelScopeSlotCount.get(c.label)||0);
 const sizes=local.some(n=>n>0)?local:cands.map(c=>labelSlotCount.get(c.label)||0);
 const top=Math.max(...sizes);
 const leaders=cands.filter((c,i)=>sizes[i]===top);
 const decided=plan.active ? cands.find(c=>named.ids.includes(c.id)) : top>0&&leaders.length===1&&cands.length<=AMBIGUOUS_MAX_CANDIDATES?leaders[0]:null;
 if(decided){
  if(!focusLabels.has(decided.label)){focusLabels.add(decided.label);focusNames.push(decided.name);}
  if(!named.ids.includes(decided.id))named.ids.push(decided.id);
  arbitration.push({term,label:decided.label,name:decided.name,candidates:cands.length,slots:top});
 }else{
  arbitration.push({term,label:'',candidates:cands.length,slots:top});
  if(!ambiguousNotice||cands.length>ambiguousNotice.count)
   ambiguousNotice={count:cands.length,text:top>0
    ?`（「${term}」在记忆里有 ${cands.length} 个人同名，这次没敢认定是谁）`
    :`（「${term}」在记忆里有 ${cands.length} 个人同名，都没有记录）`};
 }
}
 const latest=plan.active ? null : messages.filter(m=>m.role==='user'&&(!p.conversationId||m.conversationId===p.conversationId)).sort((a,b)=>b.timestamp-a.timestamp)[0];
 const actorIds=workspace.accountsMany(plan.active ? named.ids : Array.isArray(p.actorIds)?p.actorIds:[...new Set([...named.ids,...(latest?.mentions||[]),...messages.map(m=>m.actorId).reverse()])]);
 // [by:WorkBuddy] 2026-12-02 — 名字先查宿主给的 entities，再查 normalizer 的显示名。
 // 裁决出来的 id 是 `qq:xxxx` 这种原始 id，宿主 entities 里往往没有，只查前者会得到
 // `who='qq:10002'`，块里就变成一串号码（`humanizeNames` 只替换 `〔P####〕`，不管裸 id）。
 const people=actorIds.map(id=>({id,name:entities.find(e=>e.id===id||e.aliases?.includes(id))?.displayName||nameById.get(String(id))||id}));
 // Raw evidence and impressions stay scoped; profiles can use explicit administrator sharing below.
 const winners=[...facts.slots.values()].filter(r=>r.scope===scope);
 const candidates=buildInjectCandidates({winners,people,normalizer:rt.normalizer,lineage:lineage.entries,nowScope:scope}),items=[];
 const persistedSettings=fs.existsSync(path.join(root,'settings.json'))?JSON.parse(fs.readFileSync(path.join(root,'settings.json'))):{};
 const profilePolicy=['automatic','query'].includes(p.purpose)&&(named.ids.length||p.actorIds?.length)?resolveProfilePolicy({settings:persistedSettings,existing:false}):{id:'same-scope'};
 // New spaces stay strict unless an administrator has explicitly configured profile sharing.
 if(!Object.hasOwn(persistedSettings,'profilePolicy')&&!Object.hasOwn(persistedSettings,'profileCrossScope'))profilePolicy.id='same-scope';
 const profiles=buildProfileCandidates({winners:profilePolicy.id!=='same-scope'?[...facts.slots.values()]:winners,people,normalizer:rt.normalizer,lineage:lineage.entries,nowScope:scope,profilePolicy:profilePolicy.id,allowCrossScope:profilePolicy.id!=='same-scope'});
 const retrievalQuery = naturalAutomatic ? focusQuery(query) : query;
 const search = fieldSearch(rt,endpointOf(rt.settings),retrievalQuery,p.purpose==='automatic'?1650:8000);
 const vectors = p.mode!=='keyword' && (!plan.active || !ambiguousNotice);
 const semanticQuery = plan.active && p.project && query && vectors
   ? activeMemoryVectors.query(rt,{project:p.project,chatKey,query:retrievalQuery,limit:8,sharedQuery:search.sharedQuery},
       (runtime,search,key)=>eventSemanticHits(runtime,search,key,true)).catch(()=>null) : null;
 const fields = plan.active ? impressionFields(candidates,profiles) : candidates;
 let {sims,metric,degraded} = await search.score(fields,vectors && (!naturalAutomatic || focusLabels.size>0),plan.active);
 const selected=p.purpose==='automatic' || plan.active && p.purpose==='query'?{lines:[]}:selectInjectLines({candidates,sims:sims?.slice(0,candidates.length),minScore:metric==='keyword'?DEFAULT_TOKEN_MIN_SCORE:rt.settings.injectThreshold,mode:query?'hard':'boost',perPerson:2,total:8});
 for(const l of selected.lines){const c=candidates.find(c=>c.line===l.line&&c.who===l.who),refs=c.rec.provenance||[];items.push({id:`fact:${digest(c.rec.key)}`,text:`${refs.some(r=>r.attribution==='third-party')?'【含他人转述】':''}${l.who}：${l.line}`,layer:'semantic',sourceRefs:refs,score:l.score});}
 if(p.purpose!=='automatic' && !(plan.active && p.purpose==='query'))for(const l of selectInjectLines({candidates:profiles,perPerson:1,total:8}).lines){const c=profiles.find(c=>c.line===l.line&&c.who===l.who),refs=c.rec.sourceRecords.flatMap(r=>r.provenance||[]);items.push({id:`profile:${digest(c.sourceSlots)}`,text:`${refs.some(r=>r.attribution==='third-party')?'【含他人转述】':''}${l.who}：${l.line}`,layer:'profile',sourceRefs:refs});}
 const semanticHits = await semanticQuery;
 if (semanticQuery && !semanticHits) degraded ??= {code:'SEMANTIC_UNAVAILABLE'};
 if (semanticHits?.length) metric='hybrid';
 const links = plan.active && p.project && query && !ambiguousNotice
   ? conversationLinks({plan,scope:p.scope,people,temporalMemory,tasks,relationshipGraph,chatKey,lookupMessage:lookupSourceMessage}) : [];
 const associations=(semanticHits||[]).map(item=>({...item,layer:'recent',matchMethod:'semantic'}));
 if (plan.active && p.purpose==='query') items.push(...associations,...links);
 if(p.purpose==='automatic' || (plan.active && p.purpose==='query')) {
   if(p.purpose==='automatic') items.length=0;
   // [by:WorkBuddy] 2026-12-01 — 向量精排成功就以它为主（问的是语义），否则退回词面；
   // 同时把点名的人作为 focus 传进去，保证「问谁就先给谁一条」。
   // 没点名时只给 1 条：三个名额是给「最近发生过的事」的，多出来的语义线索往往是
   // 机器人自己的人设（实测问「刻晴」会补上「你自己：画稿/异色瞳」），纯属噪声。
   const impressions=keywordImpressions({candidates,profiles,query,
     strict:plan.active,sims:['hybrid','vector'].includes(metric)?sims:null,focusLabels,limit:plan.active && (plan.intent==='portrait'||p.purpose==='query')?5:focusLabels.size?2:1});
   for(const c of impressions){
     const refs=c.section==='profile'?c.rec.sourceRecords.flatMap(r=>r.itemProvenance?.[c.itemKey]||r.provenance||[]):c.rec.provenance||[];
     const origin = refs.some(r=>r.attribution==='third-party') ? '【含他人转述】' :
       !plan.active ? '' : c.rec.fact_kind==='speaker_profile' || c.rec.fact_kind==='pattern' ? '【归纳印象，可能有误】' :
       refs.some(r=>r.type==='manual') ? '【人工记录】' : '【来源观察】';
     items.push({id:`${c.section==='profile'?'profile':'fact'}:${digest([c.rec.key,c.itemKey||null])}`,text:`${origin}${c.who}：${c.line}`,layer:c.section,sourceRefs:refs,score:c.keywordScore,fieldOwner:c.who,fieldKey:c.itemKey,matchMethod:c.exactField?'attribute':c.vectorMatch?'vector':'keyword'});
   }
 }
 for(const item of items)if(item.layer==='profile')item.sourceRefs=item.sourceRefs.filter(r=>r.chatKey===chatKey);
 if(naturalAutomatic) {
   reminderDeliveries.assertReadable();
   const pending=new Set();
   for(const receipt of receipts.values()){
     if(receipt.expires>Date.now())for(const key of receipt.delivered.values())pending.add(key);
   }
   const due=p.suppressReminder===true ? null : observations.due(p.scope,now,row=>{
     const key=reminderKey(chatKey,row);
     return pending.has(key)||reminderDeliveries.operations.has(key);
   });
   const delivered = new Map();
   const related=items.filter(item=>['semantic','profile'].includes(item.layer));
   items.length=0;
   if(due) {
     try {
       const label=rt.normalizer.normalize(due.payload.reminder.label,{context:'document',register:false}).text;
       const d=due.payload.duePrecision==='day'?zonedParts(due.payload.dueAt,due.payload.timeZone):null;
       const when=d?`${d.year}-${String(d.month).padStart(2,'0')}-${String(d.day).padStart(2,'0')}（${due.payload.timeZone}，仅日期）`:new Date(due.payload.dueAt).toISOString();
       const speaker=rt.normalizer.resolveKnown(due.payload.subject)?.label;
       const text=`${speaker?'〔'+speaker+'〕的':''}到期事项（${when}）：${label}`;
       assertNormalized([text],rt.normalizer);
       const id=`observation:${digest([due.key,due.revision])}`;
       delivered.set(id,reminderKey(chatKey,due));
       items.push({id,text,layer:'observation',
         sourceRefs:due.references.map(ref=>({type:'message',id:ref.key.id,chatKey}))});
     } catch { /* Fall back to the current topic when the label cannot be rendered. */ }
   }
   // [by:WorkBuddy] 2026-12-01 — 两种情况两种顺序：
   //  · 问句点了名（focus 非空）⇒ 关于这个人的事实/印象压过「最近发生过的事」；
   //  · 没点名 ⇒ 回到原来的「近期事件优先」，否则闲聊轮次会被机器人自己的人设/零散属性占满。
   const priority = focusLabels.size
     ? {observation:4,subject:3,semantic:2,profile:2,recent:1}
     : {observation:4,recent:3,subject:2,semantic:1,profile:1};
   let focusDebug = null;
   if (query) {
     // [by:WorkBuddy] 2026-12-02 — 用剥过框架词的问句检索（见 retrievalQuery）。
     items.push(...associations,...links);
     const topic = plan.active && p.conversationId && people.length === 1 && !ambiguousNotice
       ? outcomeTopic(plan.turn, people[0].name) : '';
     if (plan.active && p.project && (plan.intent==='history' || topic) && !ambiguousNotice) {
       const askAssistant=/你.*(答应|承诺|说过|帮我)/.test(plan.turn);
       const peopleIds=new Set(people.map(person=>person.id.replace(/^qq:/,'')));
       const history=messagesOfChat(chatKey).slice(-300).filter(m=>{
         if (m.text.trim()===plan.turn || m.timestamp>now) return false;
         if (askAssistant) {
           if (m.role!=='assistant') return false;
           if (p.scope.kind==='private') return true;
           const reply=m.replyTo && lookupSourceMessage(m.replyTo);
           return reply?.actorId===plan.speaker && canonicalChatKey(reply.scope)===chatKey;
         }
         return m.role==='user' && peopleIds.has(m.actorId.replace(/^qq:/,''));
       });
       const trail = topic && !askAssistant ? outcomeTrail(history, topic, p.conversationId, id => {
         const parent = lookupSourceMessage(id);
         return parent && canonicalChatKey(parent.scope) === chatKey && parent.text.trim() !== plan.turn ? parent : null;
       }) : null;
       if (trail) {
         const quotes = renderEvidence(trail.messages.map(message => ({message, matched:[], score:1})), chatKey, rt.normalizer);
         for (const hit of quotes) items.push({...hit, layer:'recent',
           matchMethod:hit.sourceRefs[0].id === trail.outcomeId ? 'outcome' : 'progress'});
       } else if (plan.intent==='history') {
         const evidence=recallEvidence({query:plan.turn,chatKey,conversationId:p.conversationId,
           messages:history,items:[],lookupMessage:lookupSourceMessage,normalizer:rt.normalizer});
         items.push(...evidence.map(hit=>({...hit,layer:'recent',matchMethod:'source'})));
       }
     }
     if (p.project) items.push(...keywordMemoryHits(rt,{project:p.project,chatKey,query:rt.normalizer.normalize(retrievalQuery,{register:false}).text,now,limit:8}));
     items.push(...recalledSubjects(rt, scope, retrievalQuery, {namedOnly:true}));
     items.push(...related);
     items.sort((a,b) => priority[b.layer]-priority[a.layer] || (b.score||0)-(a.score||0));
   }
   // [by:WorkBuddy] 2026-12-02 — 点了名就再收一道：
   //  · 「关于他的」整体提到最近事件之前 —— 但要**按层排**，不能只按分数：
   //    实测只按分数时，三条「他参与的群聊」会把「他的档案/印象」挤掉（recent 的事件分恒高于事实分）；
   //  · 一条都没提到他时，**明说没有记录**，而不是拿三条无关群聊顶上去。
   //    实测：问「小明」能拿到档案，问「小青」却回了三条不相干的群聊 —— 用户分不清这是
   //    "它不认识小青" 还是 "它查到了别的"，于是只能怀疑记忆坏了。
   if (!plan.active && query && focusLabels.size && focusNames.length) {
     // 匹配用两份：编号（事件摘要里是 `〔P2358〕`）+ 显示名（事实槽里是人名）。
     const wanted = [...new Set([...focusLabels, ...focusNames])].filter(name => name && name.length >= 2);
     if (wanted.length) {
       const obs = items.filter(item => item.layer === 'observation');
       const rest = items.filter(item => item.layer !== 'observation');
       const mine = rest.filter(item => wanted.some(name => String(item.text).includes(name)))
         .sort((a,b) => priority[b.layer]-priority[a.layer] || (b.score||0)-(a.score||0));
       const others = rest.filter(item => !mine.includes(item));
       const ordered = [...obs, ...mine, ...others];
       if (!mine.length) ordered.push({ id:'notice:no-record', layer:'subject', score:0, sourceRefs:[],
         text:`（记忆里没有关于「${focusNames[0]}」的记录）` });
       items.length = 0; items.push(...ordered);
       if (p.debug) focusDebug = { wanted, obs:obs.length, rest:rest.length, mine:mine.length, others:others.length, ordered:ordered.length, limit:naturalRecallLimit(p) };
     }
   }
   // 坏编号（〔X####〕）权重归零并沉底：它们是当年"认不出是谁"留下的派生编号，
   // 反解不回来，留在候选里只会跟真记忆抢名额。
   { const settled = demoteBrokenLabels(items); items.length = 0; items.push(...settled); }
   if (plan.active) {
     if (ambiguousNotice && !focusLabels.size) items.splice(0,items.length,...items.filter(i=>i.layer==='observation'));
     const ranked=rankConversation(items,plan,naturalRecallLimit(p),people);
     focusDebug={intent:plan.intent,usedContext:!!plan.previous,candidates:items.length,
       semantic:associations.length,ranking:ranked.map(({item,score,reason})=>({layer:item.layer,score,reason}))};
     items.splice(0,items.length,...ranked.map(r=>r.item));
   }
   items.splice(naturalRecallLimit(p));
   // [by:WorkBuddy] 2026-12-02 — 同名太多、认不出是谁时，用**最后一格**换成一句实话。
   // 不这么做的话模型只会看到三条无关群聊（或"记忆里没有关于某人的记录"），
   // 用户分不清"它不认识"和"它认错人了"。
   // 只在**没认出人**的时候说这句话：句子里同时点了别人（focus 非空）时，
   // 模型已经有明确主语了，再塞一句歧义提示属于噪声。
   if(ambiguousNotice && !focusLabels.size){
     if(items.length>=naturalRecallLimit(p))items.pop();
     items.push({id:'notice:ambiguous',layer:'subject',score:0,sourceRefs:[],text:ambiguousNotice.text});
   }
   // [by:WorkBuddy] 2026-12-02 — 人名最后统一压短（`〔P1043〕` → `kj`、长名片 → 冒号前段）。
   // 放在 displayItems 之后：agentView 用 displayName 拼出来的长名片也一并压掉。
   const shown = humanizeNames(displayItems(items), rt, query);
   return finishRecall(shown, chatKey, metric, degraded, [], undefined, delivered,
     p.debug ? { focus:[...focusLabels], names:focusNames, ambiguous:named.ambiguous, ids:named.ids,
       arbitration, retrieval:retrievalQuery, stage:focusDebug, picked:shown.map(i=>`${i.layer}:${String(i.text).slice(0,28)}`) } : null);
 }
 const hitCounts=readHitLog({libDir:rt.dir}).counts,recent=readRecentEvents({libDir:rt.dir,chatKey,limit:rt.settings.consolidateInjectCount||6,hitCounts}),eventIds=new Set(recent.map(e=>e.id));
 let eventRows=recent;
 if(query){const q=rt.normalizer.normalize(query,{register:false}).text,hits=searchEvents(getEventIndex({libDir:rt.dir}),q,{chatKey,limit:3,minScore:rt.settings.consolidateEventMinScore||0.18,exclude:eventIds});eventRows=[...recent,...readEventsById({libDir:rt.dir,chatKey,ids:hits.map(h=>h.id),hitCounts})];}
// [by:WorkBuddy] 票 07：注入侧回查闸门（fail-closed）。
// 三重校验全部落在 worker 的注入装配点：router.mjs 只服务 /search 命中，不参与注入，
// 所以「校验失败不注入」在这里真正生效，且完全不碰 router.mjs。
// 完整事件行（含 evidenceIds）读一次；老事件行没有该字段 ⇒ audit 直接放行、引用退回 window 级。
const eventFullRows=getEventIndex({libDir:rt.dir}).byEventId;
// [by:WorkBuddy] 2026-11-10 — 原实现为了给 auditEventQuotation 查那么几条消息，把
// 82 万条消息逐条 `{...m}` 展开成新对象塞进 Map（约 1 GB + 82 万次 Map 插入），
// 是 recall 从「几秒」变「一百多秒」的主因之一。改成按需反查：消息入库时的
// operationId 就是 `digest(messageId)`（见 ingest 的 `log.append(digest(m.messageId),…)`），
// 日志操作表本身 O(1)，命中才展开那一条。
const lookupMessage=id=>{
 const row=messageLog().operations.get(digest(String(id)));
 if(!row?.data?.message)return undefined;
 const m=row.data.message;let ck='';try{ck=canonicalChatKey(m.scope);}catch{}
 return {...m,chatKey:ck};
};
const quoteAudit={checked:0,blocked:0,failures:[]};
// 把 evidenceIds 从完整账本行补到注入用的裁剪行，再跑三重校验；
// 失败返回 null 让调用方拦下该项（不 push），并把稳定失败码留在诊断里，绝不静默放行。
const gate=e=>{
 const full=eventFullRows.get(e.id);
 const target=full&&Array.isArray(full.evidenceIds)?{...e,evidenceIds:full.evidenceIds}:e;
 // [by:WorkBuddy] 只把「事件行显式声明的 quote」交给第三重引文校验。
 // summary 是派生摘要、不是逐字引文；拿它当 quote 会把所有 episodic 项误拦掉。
 // 未声明 quote 时 auditEventQuotation 仍做来源 id + 时间窗两重，并不等于跳过校验。
 const a=auditEventQuotation(target,{lookupMessage,quote:full?.quote??e.quote});
 if(a.checked)quoteAudit.checked++;
 if(!a.ok){quoteAudit.blocked++;quoteAudit.failures.push({id:e.id,code:a.code,failures:a.failures});return null;}
 return target;
};
for(const e of eventRows){eventIds.add(e.id);const g=gate(e);if(!g)continue;items.push({id:`event:${e.id}`,text:e.summary,layer:e.promotedAt?'long-term':'episodic',sourceRefs:eventRefsOf(g)});}
if(query){const r=await router.handle({method:'POST',path:'/search',body:{q:query,chatKey,k:p.limit||8,mode:p.purpose==='automatic'?'keyword':p.mode||'auto',includeEvents:false}});if(!r.body?.ok)throw new MemoryError(r.body?.code||'SEARCH_FAILED',r.body?.error||'Search failed',r.status);
 metric=r.body.mode==='vector'?'vector':metric==='vector'?'hybrid':'keyword';degraded=degraded||r.body.degraded;
 for(const h of r.body.hits||[]){if(h.chatKey!==chatKey)continue;const e=eventFullRows.get(h.id);if(e&&eventIds.has(e.id))continue;
  let g=null;
  if(e){g=gate(e);if(!g){eventIds.add(e.id);continue;}}
  items.push({id:`document:${h.id}`,text:h.text||h.title||'',layer:'long-term',sourceRefs:g?eventRefsOf(g):[{type:'window',id:h.id,chatKey,matchMethod:'corpus-document'}],score:h.score});if(e)eventIds.add(e.id);}
}
 if(query && p.purpose==='query') {
   const terms = tokenize(query.slice(0, 600)).filter(term => term.length > 1)
     .sort((a,b)=>Number(/\d/.test(b))-Number(/\d/.test(a)) || b.length-a.length).slice(0,8);
   let indexed = [];
   if(terms.length) {
     try {
       indexed = await searchHistory({spaceDir:root,terms,limit:12,matchAny:true,
         accept:m=>canonicalChatKey(m.scope)===chatKey&&(!p.conversationId||m.conversationId===p.conversationId)});
     } catch(error) {
       if(error.code!=='HISTORY_INDEX_MISSING') degraded ??= {code:'HISTORY_INDEX_UNAVAILABLE'};
     }
   }
   items.unshift(...recallEvidence({query,chatKey,conversationId:p.conversationId,messages,items,lookupMessage,
     indexed:indexed.map(hit=>lookupMessage(hit.messageId)),normalizer:rt.normalizer}));
 }
 items.push(...recalledSubjects(rt, scope, query));
 const working=plan.active && p.conversationId ? orderedSourceChat(chatKey,p.conversationId).rows.slice(-6) : messagesOfChat(chatKey).filter(m=>!p.conversationId||m.conversationId===p.conversationId).sort((a,b)=>b.timestamp-a.timestamp).slice(0,6).reverse();
 for(const m of working)items.push({id:`message:${m.messageId}`,text:`${m.actorId}：${m.text}`,layer:'working',sourceRefs:[{type:'message',id:m.messageId,chatKey,fromTs:m.timestamp,toTs:m.timestamp}]});
 const sceneState=workspace.state();
 for(const e of workspace.query({scope:p.scope,sceneId:p.sceneId}).filter(e=>p.sceneId||sceneState.scenes[e.sceneId].bindings.some(b=>canonicalChatKey(b)===chatKey)).slice(0,Math.min(8,Math.max(1,Number(p.limit)||4)))){const same=e.sourceScope===chatKey;items.push({id:e.id,text:`${sceneState.scenes[e.sceneId].name} · ${e.kind}：${e.text}`,layer:'scene',sceneId:e.sceneId,status:e.status,sourceRefs:e.evidence.filter(ref=>ref.chatKey===chatKey),sourceScope:same?e.sourceScope:undefined,sourceVisibility:same?'visible':'restricted'});}
 // [by:WorkBuddy] 2026-12-02 — 坏编号统一沉底（工具查询这条路也走同一口径）。
 { const settled = demoteBrokenLabels(items); items.length = 0; items.push(...settled); }
 if (plan.active && p.purpose==='query') {
   const ranked=rankConversation(items,plan,8,people);
   items.splice(0,items.length,...ranked.map(r=>r.item));
 }
 return finishRecall(displayItems(items), chatKey, metric, degraded, eventIds, quoteAudit);
}
function finishRecall(items, chatKey, metric, degraded, eventIds, quoteAudit, delivered = new Map(), debug = null) {
 const unique=[...new Map(items.map(i=>[i.id,i])).values()],receiptId=randomUUID();
 for(const [id,r]of receipts)if(r.expires<Date.now())receipts.delete(id);
 receipts.set(receiptId,{expires:Date.now()+(items.some(item=>item.layer==='recent')?900000:60000),chatKey,itemIds:new Set(unique.map(i=>i.id)),eventIds:new Set(eventIds),adopted:new Set(),delivered});
 // [by:WorkBuddy] 票 07：可观测诊断。只有真的回查过（checked>0）或拦下过（blocked>0）才附加，
 // 老事件行 / 空注入时响应形状逐字不变，避免给既有调用方塞新字段。
 return {ok:true,items:unique,block:unique.length?'<!--mv-inject-->\n'+unique.map(i=>`【${i.layer}】${i.text}`).join('\n'):'',receiptId,actualMode:metric,degraded,
  ...(quoteAudit?.checked||quoteAudit?.blocked?{quoteAudit}:{}),...(debug?{debug}:{})};
}
async function adoption(p){const r=receipts.get(p.receiptId);if(!r||r.expires<=Date.now()){receipts.delete(p.receiptId);return {ok:true,accepted:false,reason:'unknown-or-expired'};}
 if(!Array.isArray(p.itemIds)||p.itemIds.some(id=>!r.itemIds.has(id)))throw new MemoryError('INVALID_ADOPTION','itemIds must be a subset of the receipt');
 const fresh=p.itemIds.filter(id=>!r.adopted.has(id));
 for(const id of fresh){
   const key=r.delivered.get(id);
   if(key && !reminderDeliveries.replay(key,{chatKey:r.chatKey})) {
     reminderDeliveries.append(key,{chatKey:r.chatKey},{chatKey:r.chatKey},{ok:true});
   }
 }
 for (const id of fresh) if (id.startsWith('recent:')) recentMemory.use(id);
 const ids=fresh.filter(id=>id.startsWith('event:')).map(id=>id.slice(6));
 const docIds=fresh.filter(id=>id.startsWith('document:')).map(id=>id.slice(9)).filter(id=>r.eventIds.has(id));
 const rt=await getRuntime(), now=Date.now();
 const eligible=[...new Set([...ids,...docIds])].filter(id=>now-(recentMemory.usage(`event:${id}`)?.at??-Infinity)>=REHEARSAL_COOLDOWN_MS);
 const rehearsal=bumpEventHits({libDir:rt.dir,ids:eligible,now});fresh.forEach(id=>r.adopted.add(id));return {ok:true,accepted:true,replayed:!fresh.length,rehearsal};}
async function job(p,ctx){const cfg=configuredSettings();if(p.type==='consolidate'){if(!cfg.llmBaseURL||!cfg.llmModel)throw new MemoryError('LLM_UNCONFIGURED','Consolidation requires llmBaseURL and llmModel');const result=await runConsolidateNow({force:true,repair:p.repair,limit:p.limit,chatKey:p.scope?canonicalChatKey(p.scope):undefined,reason:'v1-job',sceneCulture:cfg.sceneCultureEnabled===true?sceneCulture:null,...(Number(cfg.consolidateClockMs)>0?{now:Number(cfg.consolidateClockMs)}:{})});if(result.failedWindows>0)throw new MemoryError('CONSOLIDATE_FAILED',result.details?.filter(d=>d.error).map(d=>d.error).join('; ')||'Consolidation failed',502,{result});return result;}
 if(p.type==='index'){const rt=await getRuntime();if(!checkEndpoint(endpointOf(rt.settings)).ok)throw new MemoryError('EMBED_UNCONFIGURED','Indexing requires embedding endpoint and model');return await runIndex({reason:'v1-job',reembedEvents:p.reembedEvents===true});}if(p.type==='history-lexical'){const meta=await buildIndex({spaceDir:root,onProgress:ctx?.emit});return {ok:true,...meta};}throw new MemoryError('INVALID_JOB','type must be consolidate, index or history-lexical');}
async function status(){const rt=await getRuntime();const historyIndex=await historyFacts(root);loadedMessageLog?.assertReadable();return {ok:true,messages:loadedMessageLog?.rows.length??historyIndex.sourceRows,entities:canonicalEntities(input).length,background:backgroundStatus,embeddingConfigured:checkEndpoint(endpointOf(rt.settings)).ok,llmConfigured:!!(rt.settings.llmBaseURL&&rt.settings.llmModel),dataRoot:legacy,sourceRoot:input,historyIndex,recentMemory:activeMemoryVectors.status(rt)};}
async function workspaceOp(p) {
 const {action,admin,...request}=p;
 if(action==='state'){
   // Management reads the committed directory instead of rebuilding identity from chat history.
   const rt=await getRuntime();
   const accounts=canonicalEntities(input);
   const displayNames=new Map(accounts.map(e=>[e.id,e.displayName]));
   const people=[];
   for(const [label,id] of rt.normalizer.byLabel){
     if(!/^P\d+$/.test(label))continue;
     const entity=rt.normalizer.entities.get(id);
     people.push({label,id,name:displayNames.get(id)||[...(entity?.surface||[])][0]||id});
   }
   return {ok:true,...workspace.state(),accounts,people};
 }
 if(action==='scenes') {const state=workspace.state(),chat=canonicalChatKey(request.scope),visible=new Set(workspace.query(request).map(e=>e.sceneId));return {ok:true,scenes:Object.values(state.scenes).filter(s=>s.bindings.some(b=>canonicalChatKey(b)===chat)||visible.has(s.sceneId)).map(s=>({sceneId:s.sceneId,name:s.name,type:s.type,nameSource:sceneNameSource(s)}))};}
  if(action==='ensureScene') {
   const sceneId=canonicalChatKey(request.scope);
   const submitted=request.name===undefined||request.name===null?null:requireText(request.name,'name',200);
   const previousName=request.previousName===undefined||request.previousName===null?null:requireText(request.previousName,'previousName',200);
   // A name chosen by a person is never rewritten here: that needs the administrator scene action.
    const previousCursor=previousName??null,currentRev=workspace.state().scenes?.[sceneId]?.rev??0;
    const result=workspace.ensureScene({operationId:'ensure:'+digest(['scene-name',sceneId,submitted,previousCursor,currentRev]),sceneId,scope:request.scope,name:submitted??undefined,previousName:previousCursor??undefined});
   return {ok:true,nameSyncSupported:true,sceneId,status:result.status,name:result.name,nameSource:result.nameSource,manualPreserved:result.manualPreserved===true,updated:result.updated===true,...(result.staleName?{staleName:true}:{})};
  }
  if(action==='scene')return workspace.scene(request);
 if(action==='link') {if(!admin)throw new MemoryError('FORBIDDEN','Administrator confirmation required',403);const rt=await getRuntime();await ensureIdentity(rt);for(const key of ['a','b']){const account=request[key],known=rt.normalizer.resolveKnown(account)||(String(account).startsWith('qq:')?rt.normalizer.resolveKnown(account.slice(3)):null);if(!known)throw new MemoryError('UNKNOWN_ENTITY','Register both exact platform accounts before linking');request[key]=known.id;}return workspace.link(request);}
 if(action==='preview')return workspace.preview(request.entryId);
 if(action==='retract') {if(!admin)throw new MemoryError('FORBIDDEN','Administrator correction required',403);return workspace.retract(request);}
 if(action==='query')return {ok:true,entries:workspace.query(request).map(e=>({...e,evidence:e.evidence.filter(ref=>ref.chatKey===canonicalChatKey(request.scope)),sourceScope:e.sourceScope===canonicalChatKey(request.scope)?e.sourceScope:undefined,sourceVisibility:e.sourceScope===canonicalChatKey(request.scope)?'visible':'restricted',legacyRecord:undefined,history:undefined}))};
 if(action==='entry') {
   for(const id of request.derivedFrom||[])if(id.startsWith('person:')){const rt=await getRuntime(),manual=memoryCoreOf(rt,factStoreOf(rt)).manual;if(!manual.items().some(i=>!i.hidden&&'person:'+digest([i.key,i.itemKey])===id))throw new MemoryError('INVALID_DEPENDENCY','Person source item does not exist');}
   const evidence=(request.evidenceIds||[]).map(id=>{const m=canonicalMessages(input).find(m=>m.messageId===id);if(!m||m.role!=='user'||canonicalChatKey(m.scope)!==canonicalChatKey(request.scope))throw new MemoryError('INVALID_EVIDENCE','Use accepted user messages in the submitting scope');return {type:'message',id,chatKey:canonicalChatKey(m.scope)};});
   const result=workspace.entry(request,{admin,evidence});
   if(!admin&&result.duplicate)return {ok:true,duplicate:true,entryId:result.entry.id};
   return result;
 }
 if(action==='support') {const entry=workspace.state().entries[request.entryId];if(!entry)throw new MemoryError('NOT_FOUND','Entry not found',404);const evidence=(request.evidenceIds||[]).map(id=>{const m=canonicalMessages(input).find(m=>m.messageId===id);if(!m||m.role!=='user'||canonicalChatKey(m.scope)!==canonicalChatKey(request.scope)||!m.text.includes(entry.text))throw new MemoryError('INVALID_EVIDENCE','Target scene message must explicitly contain the candidate statement');return {type:'message',id,chatKey:canonicalChatKey(m.scope)};});return workspace.support(request,evidence);}
 throw new MemoryError('INVALID_OPERATION','Unknown workspace operation');
}
async function person(p) {
 if(p.allScopes&&!p.admin)throw new MemoryError('FORBIDDEN','Only management may aggregate person records from all scopes',403);
 const chat = p.allScopes ? null : canonicalChatKey(p.scope);
 const rt=await getRuntime();const manual=memoryCoreOf(rt,factStoreOf(rt)).manual;
 const accounts=workspace.accounts(requireText(p.actorId,'actorId',200)),labels=accounts.map(a=>rt.normalizer.resolveKnown(a)?.label).filter(Boolean);
 const scope=chat === null ? null : rt.normalizer.scopeLabel(chat);
 if(['preview','revision'].includes(p.action)) {
   if(!p.admin)throw new MemoryError('FORBIDDEN','Administrator correction required',403);
   const replay=p.action==='revision'?corrections.replay('person:'+digest(p.operationId),p):null;if(replay)return replay;
   const items=manual.items().filter(i=>labels.some(l=>manual.records().find(r=>r.key===i.key)?.speaker===l)&&(p.allScopes||i.scope===scope)),item=items.find(i=>i.key===p.target?.key&&i.itemKey===p.target?.itemKey);
   if(!item)throw new MemoryError('NOT_FOUND','Person item not found in scope',404);
   const entryId='person:'+digest([item.key,item.itemKey]),preview=workspace.preview(entryId);
   const token=digest([item.etag,preview.previewToken]);
   if(p.action==='preview')return {ok:true,...preview,item,previewToken:token};
   if(p.expectedEtag!==item.etag)throw new MemoryError('STALE_REVISION','Person item changed',409);
   if(preview.proven.length&&p.previewToken!==token)throw new MemoryError('PREVIEW_REQUIRED','Preview dependent scene entries before correction',409);
   // Validate before durable intent; after this point recovery must finish the same decision.
   if(!['replace','hide','restore'].includes(p.op))throw new MemoryError('INVALID_ARGUMENT','Invalid revision operation');
   if(p.op==='replace')requireText(p.value,'value',4000);else if(Object.hasOwn(p,'value'))throw new MemoryError('INVALID_ARGUMENT','Only replace accepts value');
   if(p.reason!=null)requireText(p.reason,'reason',1000);
   const intent={request:{...p,operationId:'person-edit:'+digest(p.operationId)},entryId,previewToken:preview.previewToken};
   const result=corrections.append('person:'+digest(requireText(p.operationId,'operationId',200)),p,intent,{ok:true,affectedScenes:preview.proven,operationId:p.operationId});
   await recoverCorrections();receipts.clear();return result;
 }
 const records=manual.records().filter(r=>labels.includes(r.speaker)&&(p.allScopes||r.scope===scope));
 const recordsByKey = new Map(records.map(record => [record.key, record]));
 const items=manual.items(records).map(i=>{const rec=recordsByKey.get(i.key);return {...i,accountId:accounts.find(a=>rt.normalizer.resolveKnown(a)?.label===rec?.speaker),sourceRefs:rec?.itemProvenance?.[i.itemKey]||rec?.provenance||[]};});
 return {ok:true,accounts,profiles:items.filter(i=>i.kind==='trait').map(i=>({...i,id:'person:'+digest([i.key,i.itemKey])})),impressions:items.filter(i=>i.kind!=='trait').map(i=>({...i,id:'person:'+digest([i.key,i.itemKey])}))};
}
async function recoverCorrections(){
 corrections.assertReadable();if(!corrections.rows.length)return;
 const rt=await getRuntime(),manual=memoryCoreOf(rt,factStoreOf(rt)).manual;
 for(const {data:d}of corrections.rows){
   if(appliedCorrections.has(d.request.operationId))continue;
   manual.commit(d.request);
   workspace.retract({operationId:'person-dependents:'+digest(d.request.operationId),entryId:d.entryId,previewToken:d.previewToken,reason:d.request.reason||'Person source corrected'});
   appliedCorrections.add(d.request.operationId);
 }
}
const operations={portableObservation:request=>observations.importRecord(request),observe:request=>{
 const {evaluationNow,...body}=request;
 return observations.write(body,{now:requestNow(request)});
 },graphEvidence,graphIdentity,graph,relationship,graphMemories,relationBackfill,ingest,entity,entityNames,review:reviewOp,remember,discover,subjects,subject,subjectRevision,recall,prewarm,adoption,job,status,workspace:workspaceOp,person,quiesce:async()=>{paused=true;return {ok:true};},audit:async()=>{observations.audit();reminderDeliveries.assertReadable();recentMemory.audit();relationshipGraph.revisions.assertReadable();graphIdentities.assertReadable();messageLog().assertReadable();memoryOperations.assertReadable();workspace.state();const rt=await getRuntime();if(factStoreOf(rt).readOnlyReason)throw new MemoryError('STORAGE_UNAVAILABLE','Fact store damaged',503);memoryCoreOf(rt,factStoreOf(rt)).manual.items();openSubjectStore(rt.dir).snapshot();const lineage=readLineage(rt.dir);if(!lineage.ok)throw new MemoryError('STORAGE_UNAVAILABLE',lineage.error,503);return {ok:true};}};
const operationQueue=createOperationQueue(async()=>{await recoverCorrections();await getRuntime();});
Object.assign(operations, {
 'recentMemory:write': async p => {
   const result = await recentMemory.write(p);
   activeMemoryVectors.enqueue(await getRuntime());
   return result;
 },
 'recentMemory:query': async p => {
   const rt = await getRuntime();
   const chatKey = canonicalChatKey(p.scope);
   const query = rt.normalizer.normalize(String(p.query || '').slice(0,600), {register:false}).text;
   const limit = Math.max(1, Math.min(8, Number(p.limit) || 4));
   const args = {...p,chatKey,query,limit};
   if (p.mode === 'semantic') {
     try { return {ok:true,items:(await activeMemoryVectors.query(rt,args,eventSemanticHits)).map(({participants,...item})=>item)}; }
     catch { return {ok:true,items:[],degraded:'SEMANTIC_UNAVAILABLE'}; }
   }
   return {ok:true, items:keywordMemoryHits(rt,args).map(({participants,...item})=>item)};
 },
 'recentMemory:source': openRecentSource,
 'recentMemory:retired': async () => {
   const rt = await getRuntime();
   const items = readEventRows({libDir:rt.dir}).rows.filter(row=>row.retiredAt&&!row.supersededBy)
     .sort((a,b)=>String(b.retiredAt).localeCompare(String(a.retiredAt))).slice(0,50)
     .map(row=>({id:`event:${row.id}`,title:row.title,text:row.summary,retiredAt:row.retiredAt,chatKey:row.chatKey}));
   return {ok:true,items};
 },
 experiencesWrite: experiences.write, experiencesQuery: experiences.query, roleNotesWrite: roleNotes.write, roleNotesQuery: roleNotes.query, tasksWrite: tasks.write, tasksQuery: tasks.query});
operations.readiness = () => {
 recentMemory.audit();
 roleNotes.audit();
 tasks.audit();
 experiences.audit();
 loadedMessageLog?.assertReadable();
 return {ok:true, ready:true, messageJournal:loadedMessageLog ? 'ready' : 'cold'};
};
// These operations only touch continuity journals and query message evidence on demand.
const independentOperations = new Set(['readiness', 'roleNotesQuery', 'roleNotesWrite', 'tasksQuery', 'tasksWrite', 'experiencesQuery', 'experiencesWrite']);
operations.coverage = async ({scope,from,to}) => {
 const key = canonicalChatKey(scope);
 if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from>=to || to-from>604800000)
   throw new MemoryError('INVALID_ARGUMENT','Select up to seven days');
 const rt = await getRuntime();
 const cursor = loadConsolidateState({libDir:rt.dir}).chats[key] || {};
 const messages = messagesOfChat(key).filter(m=>m.role==='user' && m.timestamp>=from && m.timestamp<to);
 const rows = readEventRows({libDir:rt.dir}).rows.filter(e=>e.chatKey===key && e.toTs>=from && e.fromTs<to);
 const repairedThrough = cursor.repairs?.[from+'-'+to] || 0;
 let pending=0,eligible=0;
 for (const {timestamp:ts} of messages) {
   if (ts>(cursor.lastTs||0)) {
     if (!(ts>=cursor.freshFrom && ts<=cursor.freshTs)) pending++;
   } else if (ts>repairedThrough && !rows.some(e=>e.fromTs<=ts && ts<=e.toTs)) eligible++;
 }
 return {ok:true,messages:messages.length,events:rows.length,pending,eligible,repairedThrough,
   cursor:cursor.lastTs||0,freshCursor:cursor.freshTs||0};
};
operations.temporalWrite = temporalMemory.write;
operations.temporalQuery = temporalMemory.query;
const auditSpace = operations.audit;
operations.audit = async () => {
 temporalMemory.audit();
 roleNotes.audit();
 tasks.audit();
 experiences.audit();
 return auditSpace();
};
function isReadOnly(operation,p){
 if(['recentMemory:query','recentMemory:retired','readiness','temporalQuery','roleNotesQuery','tasksQuery','experiencesQuery'].includes(operation))return true;
 if(['coverage','status','graph','graphMemories','graphEvidence','subjects','subject','recall'].includes(operation))return true;
 if(operation==='workspace')return ['state','scenes','query','preview'].includes(p?.action);
 return operation==='person'&&p?.action!=='revision';
}
parentPort.on('message',m=>{
 const payload=m.payload||{};
 // 长任务（历史索引重建）每跑完一段就回一条进度帧；engine.mjs 会把它交给 onProgress，不当成结果。
 const emit=progress=>{try{parentPort.postMessage({type:'progress',id:m.id,progress});}catch{}};
 operationQueue.run(async()=>{
  if(!operations[m.operation])throw new MemoryError('INVALID_OPERATION','Unknown engine operation');
  return operations[m.operation](payload,{emit});
 },{readOnly:isReadOnly(m.operation,payload),skipPrepare:independentOperations.has(m.operation),longRunning:['job','relationBackfill'].includes(m.operation)||
   m.operation==='recentMemory:query'&&payload.mode==='semantic'})
 .then(result=>parentPort.postMessage({id:m.id,result}),e=>parentPort.postMessage({id:m.id,error:{message:e.message,code:e.code||'ENGINE_FAILED',status:e.status||500,result:e.result}}));
});

const backgroundStatus={lastConsolidateAt:0,lastIndexAt:0,lastError:null};
const backgroundStartedAt=Date.now();
setInterval(() => {
 if (!paused && !workerData.maintenance && recentMemory.records().length) {
   void getRuntime().then(rt => activeMemoryVectors.enqueue(rt)).catch(() => {});
 }
}, 15_000).unref();
setInterval(() => {
 if(paused||workerData.maintenance)return;
 const cfg=configuredSettings(),now=Date.now();
 const tasks=[['consolidate',cfg.consolidateEnabled,Number(cfg.consolidateIntervalMin)||30,'lastConsolidateAt'],
   ['index',cfg.autoIndexEnabled,Number(cfg.autoIndexIntervalMin)||30,'lastIndexAt']];
 for(const [type,enabled,minutes,key] of tasks) {
   const last=backgroundStatus[key]||backgroundStartedAt;
   if(enabled!==true||now-last<Math.max(60000,minutes*60000))continue;
   backgroundStatus[key]=now;
   void operationQueue.run(()=>job({type}),{longRunning:true}).catch(error=>{
     backgroundStatus.lastError={at:Date.now(),type,code:error.code||'BACKGROUND_FAILED',error:error.message};
   });
 }
},60000).unref();
