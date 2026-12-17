import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';import os from 'node:os';import path from 'node:path';
test('actual registered tools explain everyday uses and adapt verified current evidence',async()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'qq-tool-contract-')),old=globalThis.fetch,oldDir=process.env.QQ_AGENT_DATA_DIR;process.env.QQ_AGENT_DATA_DIR=dir;
 const tools=[],calls=[],cfg={protocolV1:true,serviceBaseURL:'http://127.0.0.1:8091',spaceId:'demo',serviceToken:'test',rememberCheckpointEnabled:false};
 const row={id:9,senderId:'123456',ts:Date.now(),text:'冰箱战术指先搁置问题',self:false};let mod;
 try{
 fs.mkdirSync(path.join(dir,'memory-vec'));
 fs.writeFileSync(path.join(dir,'memory-vec','protocol-v1.json'),JSON.stringify({
  target:{base:cfg.serviceBaseURL,space:cfg.spaceId},queue:[{messageId:'group:99:1'}],cursors:{}
 }));
 globalThis.fetch=async(url,options)=>{
  const body=JSON.parse(options.body||'{}');calls.push({url,body});
  if(body.messages?.some(m=>m.messageId==='group:99:1'))return {ok:false,json:async()=>({error:'unrelated chat unavailable'})};
  return {ok:true,json:async()=>url.endsWith('/messages')?{ok:true,results:body.messages.map(m=>({messageId:m.messageId,status:'accepted'}))}:{ok:true,items:[],discovery:{state:'candidate'}}};
 };
 mod=await import('./index.js?tool-contract='+Date.now());mod.setup({config:()=>cfg,registerTool:t=>tools.push(t)});
 const thing=tools.find(t=>t.id==='remember_thing'),remember=tools.find(t=>t.id==='remember');assert(thing);assert.deepEqual(thing.parameters.required,['name']);assert(!thing.parameters.properties.scope);assert(!thing.parameters.properties.operationId);
 assert.doesNotMatch(remember.description,/稳定印象|不记：一次性/);assert.match(remember.parameters.properties.evidence.description,/没有可核对来源会明确失败/);
 mod.activate({dataDir:dir,store:{listChats:()=>['group:42'],recent:()=>[row]}});
 await mod.hooks['before-context']({chatKey:'group:42',triggerEntries:[{id:9,sender:{id:'123456'},text:row.text}]});
 assert.match(remember.description,/填 B 的核对 ID，证据引 A 原话/);assert.match(thing.description,/新梗、概念/);
 const guided={chatKey:'group:42',messages:[{role:'user',content:'刚解释的新梗'}]};await mod.hooks['before-llm-messages'](guided);assert.equal(guided.messages[0].content,'刚解释的新梗');
 const result=await thing.execute({chatKey:'group:42'},{name:'冰箱战术',statement:'先搁置问题'});assert.equal(result.isError,false);
 const request=calls.find(c=>c.url.endsWith('/discoveries'));assert.deepEqual(request.body.evidenceIds,['group:42:9']);assert.equal(request.body.scope.id,'42');assert(request.body.operationId);assert.equal(request.body.interpretation,'definition');
 assert(calls.some(c=>c.body.messages?.some(m=>m.messageId==='group:99:1')));
 const pending=await thing.execute({chatKey:'group:42'},{name:'冰箱战术'});assert.equal(pending.isError,false);assert.equal(calls.filter(c=>c.url.endsWith('/discoveries')).at(-1).body.interpretation,'mention');
 const missing=await thing.execute({chatKey:'group:other'},{name:'新词',statement:'尚无解释'});assert.equal(missing.isError,true);assert.match(missing.content,/没有可核对|还没有可核对/);
 const trusted=await thing.execute({chatKey:'group:another',evidenceId:'999',store:{recent:()=>[row]}},{name:'幽灵'});assert.equal(trusted.isError,true);
 const exact=await remember.execute({chatKey:'group:42'},{userId:'123456',text:'喝茶不加糖',evidence:['group:42:9']});assert.equal(exact.isError,false);assert.deepEqual(calls.find(c=>c.url.endsWith('/memories')).body.evidenceIds,['group:42:9']);
 }finally{mod?.deactivate();globalThis.fetch=old;if(oldDir===undefined)delete process.env.QQ_AGENT_DATA_DIR;else process.env.QQ_AGENT_DATA_DIR=oldDir;fs.rmSync(dir,{recursive:true,force:true})}
});

test('legacy protocol does not expose an unavailable thing writer',async()=>{
 const tools=[],mod=await import('./index.js?legacy-contract='+Date.now());
 mod.setup({config:()=>({protocolV1:false}),registerTool:t=>tools.push(t)});
 assert(!tools.some(t=>t.id==='remember_thing'));assert.doesNotMatch(tools.find(t=>t.id==='remember').description,/remember_thing/);
});

test('registered fact and thing tools write and read back through standalone HTTP',{skip:!process.env.VEC_MEMORY_ROOT},async()=>{
 const {pathToFileURL}=await import('node:url');
 const {initialize}=await import(pathToFileURL(path.join(process.env.VEC_MEMORY_ROOT,'src/standalone/service.mjs')));
 const {createStandaloneServer}=await import(pathToFileURL(path.join(process.env.VEC_MEMORY_ROOT,'src/standalone/server.mjs')));
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'qq-thing-live-')),oldDir=process.env.QQ_AGENT_DATA_DIR;process.env.QQ_AGENT_DATA_DIR=path.join(dir,'host');let runtime,mod;
 const fetchActual=globalThis.fetch;
 try{
  const admin=initialize(path.join(dir,'library'));runtime=createStandaloneServer({root:path.join(dir,'library')});await new Promise(r=>runtime.server.listen(0,'127.0.0.1',r));const base='http://127.0.0.1:'+runtime.server.address().port;
  const api=async(route,body)=>{const r=await fetch(base+'/api/v1/'+route,{method:'POST',headers:{Authorization:'Bearer '+admin,'content-type':'application/json'},body:JSON.stringify(body)});const d=await r.json();assert(r.ok,JSON.stringify(d));return d};
  const project=await api('admin/projects',{projectId:'qq'});await api('admin/spaces',{spaceId:'qq',owner:'qq'});
  const tools=[],row={id:1,mid:123456789,ts:Date.now(),senderId:'12345',text:'冰箱战术就是先搁置问题',self:false};
  const preference={id:2,mid:123456790,ts:Date.now(),senderId:'12345',text:'我喝茶不加糖',self:false};
  mod=await import('./index.js?thing-live='+Date.now());mod.setup({config:()=>({protocolV1:true,serviceBaseURL:base,serviceToken:project.token,spaceId:'qq',rememberCheckpointEnabled:false}),registerTool:t=>tools.push(t)});
  mod.activate({dataDir:path.join(dir,'host'),store:{listChats:()=>['group:42'],recent:()=>[row,preference]}});
  await mod.hooks['before-context']({chatKey:'group:42',triggerEntries:[{id:1,sender:{id:'12345'}}]});
  const result=await tools.find(t=>t.id==='remember_thing').execute({chatKey:'group:42'},{name:'冰箱战术',statement:'先搁置问题',evidence:[String(row.mid)]});assert.equal(result.isError,false,result.content);
  const scene=await tools.find(t=>t.id==='remember_scene').execute({chatKey:'group:42'},{text:'本群把先搁置问题叫冰箱战术',kind:'meme'});assert.equal(scene.isError,false,scene.content);
  const ownScene=await tools.find(t=>t.id==='query_scene').execute({chatKey:'group:42'},{sceneId:'group:42'});assert.match(ownScene.content,/冰箱战术/);
  const otherChannel=await tools.find(t=>t.id==='query_scene').execute({chatKey:'private:12345'},{sceneId:'group:42'});assert.doesNotMatch(otherChannel.content,/冰箱战术/);
  const change=tools.find(t=>t.id==='remember_change');
  const state=await change.execute({chatKey:'group:42'},{action:'state',attribute:'喝茶',value:'不加糖',evidence:['2']});
  assert.equal(state.isError,false,state.content);
  const turn={chatKey:'group:42',triggerEntries:[{id:3,senderId:'12345',text:'我喝茶加糖吗'}],messages:[{role:'user',content:'我喝茶加糖吗'}]};
  await mod.hooks['before-llm-messages'](turn);
  assert.match(turn.messages[0].content,/当前自述.*不加糖/);
  const turnContext={chatKey:'group:42'};
  const history=await change.execute(turnContext,{action:'history',attribute:'喝茶',evidence:['2']});
  assert.equal(JSON.parse(history.content).items[0].value,'不加糖');
  const open=await change.execute(turnContext,{action:'open',value:'跟进茶会',evidence:['2']});
  const taskId=JSON.parse(open.content).id;
  const close=await change.execute(turnContext,{action:'completed',id:taskId,evidence:['2']});
  assert.equal(close.isError,false,close.content);
  const operationIds=[];
  globalThis.fetch=async (url,options)=>{
    const response=await fetchActual(url,options);
    if(String(url).endsWith('/spaces/qq/memories')){
      operationIds.push(JSON.parse(options.body).operationId);
      if(operationIds.length===1){
        assert.equal((await response.json()).ok,true);
        throw new DOMException('Response lost after commit','AbortError');
      }
    }
    return response;
  };
  const submit=()=>tools.find(t=>t.id==='remember').execute({chatKey:'group:42'},{userId:'12345',text:'喝茶不加糖',kind:'preference',evidence:[String(preference.id)]});
  const pending=await submit();
  assert.match(pending.content,/等待记忆库确认/);
  const fact=await submit();
  assert.equal(fact.isError,false,fact.content);
  assert.equal(JSON.parse(fact.content).ok,true);
  assert.equal(operationIds.length,2);
  assert.equal(operationIds[0],operationIds[1]);
  const person=await api('spaces/qq/people',{actorId:'12345',scope:{kind:'group',id:'42'}});
  const stored=person.impressions.filter(item=>item.value==='喝茶不加糖');
  assert.equal(stored.length,1);
  assert.ok(stored[0].sourceRefs.some(ref=>ref.id==='group:42:2'));
  const privateRecords=await api('spaces/qq/people',{actorId:'12345',scope:{kind:'private',id:'12345'}});
  assert.ok(privateRecords.impressions.every(item=>item.value!=='喝茶不加糖'));
  const ctx={chatKey:'group:42',sessionId:'live-recall',triggerEntries:[{text:'冰箱战术是什么意思？'}],messages:[{role:'user',content:'冰箱战术是什么意思？'}]};
  await mod.hooks['before-llm-messages'](ctx);assert.match(ctx.messages[0].content,/来源观察.*冰箱战术/);assert.match(ctx.messages[0].content,/先搁置问题/);
  const recent=await tools.find(t=>t.id==='remember_recent').execute(ctx,{title:'冰箱战术',detail:'先搁置问题',evidence:['1']});
  assert.equal(recent.isError,false,recent.content);
  const id=JSON.parse(recent.content).id;
  let adopted=0;
  globalThis.fetch=async(url,options)=>{
    const response=await fetchActual(url,options);
    if(String(url).endsWith('/adoptions')&&response.ok)adopted++;
    return response;
  };
  ctx.messages[0].content='冰箱战术';ctx.triggerEntries[0].text='冰箱战术';
  await mod.hooks['before-llm-messages'](ctx);
  assert.match(ctx.messages[0].content,/近期记忆.*冰箱战术/);
  assert.match(ctx.messages[0].content,/原话摘录.*冰箱战术就是先搁置问题/);
  assert.equal(adopted,0);
  mod.hooks['after-response'](ctx);
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(adopted,0,'新协议不因看过一条近期记忆就强化它');
  const journal=path.join(dir,'library','spaces','qq','input','recent-memory.jsonl');
  const uses=()=>fs.readFileSync(journal,'utf8').trim().split('\n').map(JSON.parse).filter(r=>r.data.kind==='use'&&r.data.id===id).length;
  assert.equal(uses(),0);
  const source=await tools.find(t=>t.id==='memory_source').execute(ctx,{id});
  assert.match(source.content,/冰箱战术就是先搁置问题/);
  assert.equal(uses(),1,'主动查阅原文才强化');
 }finally{globalThis.fetch=fetchActual;mod?.deactivate();if(runtime)await runtime.close();if(oldDir===undefined)delete process.env.QQ_AGENT_DATA_DIR;else process.env.QQ_AGENT_DATA_DIR=oldDir;fs.rmSync(dir,{recursive:true,force:true})}
});
