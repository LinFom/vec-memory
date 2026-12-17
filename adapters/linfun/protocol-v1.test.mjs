import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';import os from 'node:os';import path from 'node:path';
import {createProtocolBridge,messageOf} from './protocol-v1.mjs';
const config=()=>({serviceBaseURL:'http://localhost:9999',spaceId:'qq',serviceToken:'secret'});
const entry={id:1,ts:1234567890000,senderId:'12345',text:'hello [CQ:at,qq=67890]'};
test('fact delivery survives evidence or write timeouts and replays with the same operation ID', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mv-fact-retry-'));
  t.after(() => fs.rmSync(dir, {recursive:true,force:true}));
  const calls = [];
  let failRoute = 'messages';
  const fetcher = async (url, options) => {
    const route = url.split('/').at(-1), body = JSON.parse(options.body);
    calls.push({route, body});
    if (route === failRoute) throw new DOMException('Simulated client timeout', 'AbortError');
    if (route === 'messages') {
      return Response.json({results:body.messages.map(message => ({messageId:message.messageId,status:'duplicate'}))});
    }
    if (body.text === 'invalid') return Response.json({error:{message:'Invalid evidence'}},{status:400});
    return Response.json({ok:true,saved:true});
  };
  const messages = [messageOf(entry, 'group:42')];
  const fact = {actorId:'12345', scope:{kind:'group',id:'42'}, conversationId:'group:42', kind:'preference', text:'No sugar', source:'assistant'};
  let bridge = createProtocolBridge({config,dataDir:dir,fetcher});
  assert.deepEqual(await bridge.submitFact(fact,messages), {pending:true});
  assert.equal(bridge.status().pendingFacts,1);
  assert.deepEqual(await bridge.submitFact(fact,messages), {pending:true});
  assert.equal(bridge.status().pendingFacts,1);
  bridge.stop();

  bridge = createProtocolBridge({config,dataDir:dir,fetcher});
  failRoute = 'memories';
  await bridge.sync();
  assert.equal(bridge.status().pendingFacts,1);
  bridge.stop();

  bridge = createProtocolBridge({config,dataDir:dir,fetcher});
  failRoute = null;
  await bridge.sync();
  assert.equal(bridge.status().pendingFacts,0);
  const writes = calls.filter(call => call.route === 'memories');
  assert.equal(writes.length,2);
  assert.ok(writes[0].body.operationId);
  assert.deepEqual(writes[0].body,writes[1].body);
  assert.deepEqual(writes[1].body.evidenceIds,['group:42:1']);
  await assert.rejects(bridge.submitFact({...fact,text:'invalid'},messages),/Invalid evidence/);
  assert.equal(bridge.status().pendingFacts,0);
  bridge.stop();
});
test('console group names use explicit host directory and verify account before reading',async()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'mv-console-names-')),originalFetch=globalThis.fetch;
 const originalData=process.env.QQ_AGENT_DATA_DIR,originalPort=process.env.QQ_AGENT_PORT;
 process.env.QQ_AGENT_DATA_DIR=dir;delete process.env.QQ_AGENT_PORT;
 fs.writeFileSync(path.join(dir,'config.json'),JSON.stringify({server:{port:31989}}));
 let mod;
 try{
  for(const own of [false,true]){
   const calls=[];
   globalThis.fetch=async(url,o={})=>{calls.push({url,body:o.body?JSON.parse(o.body):null});return {ok:true,json:async()=>url.endsWith('/api/instances')?{list:[{app:'qq-agent',self:true,dataDir:own?dir:path.join(dir,'other')}]}
    :url.endsWith('/api/onebot/groups')?{groups:[{id:'42',name:'测试群'}]}
    :url.endsWith('/workspace')?{ok:true,nameSyncSupported:true,name:'测试群'}:{ok:true,results:[]}};};
   mod=await import(`./index.js?console-test=${own}-${Date.now()}`);
   mod.setup({registerTool(){},config:()=>({...config(),protocolV1:true,autoStartService:false})});
   mod.activate({store:{listChats:()=>[{chatKey:'group:42'}],recent:()=>[]}});
   for(let n=0;n<100;n++){if(calls.some(c=>c.url.endsWith(own?'/workspace':'/api/instances')))break;await new Promise(r=>setTimeout(r,5));}
   assert(calls.some(c=>c.url==='http://127.0.0.1:31989/api/instances'));
   assert.equal(calls.filter(c=>c.url.endsWith('/api/onebot/groups')).length,own?1:0);
   assert.equal(calls.filter(c=>c.url.endsWith('/workspace')).length,own?1:0);
   if(own)assert.equal(calls.find(c=>c.url.endsWith('/workspace')).body.scope.id,'42');
   mod.deactivate();mod=null;
  }
 }finally{mod?.deactivate();globalThis.fetch=originalFetch;if(originalData===undefined)delete process.env.QQ_AGENT_DATA_DIR;else process.env.QQ_AGENT_DATA_DIR=originalData;if(originalPort===undefined)delete process.env.QQ_AGENT_PORT;else process.env.QQ_AGENT_PORT=originalPort;fs.rmSync(dir,{recursive:true,force:true});}
});
test('CQ conversion retains stable source and mentions',()=>{const m=messageOf(entry,'group:42');assert.equal(m.messageId,'group:42:1');assert.deepEqual(m.mentions,['67890']);assert.equal(m.text,'hello ');assert.throws(()=>messageOf({...entry,id:null},'group:42'));});
test('native OneBot directory maps group fields and names only observed conversations',async()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'mv-native-names-')),originalFetch=globalThis.fetch;
 let mod;const writes=[],rpc=[];
 try{
  globalThis.fetch=async(url,o={})=>{assert(!url.includes('/api/onebot/'));if(url.endsWith('/workspace'))writes.push(JSON.parse(o.body));return {ok:true,json:async()=>({ok:true,results:[],nameSyncSupported:true,name:'测试群'})};};
  mod=await import(`./index.js?native-test=${Date.now()}`);
  mod.setup({registerTool(){},config:()=>({...config(),protocolV1:true,autoStartService:false})});
  mod.activate({dataDir:dir});await mod.hooks.onMessage({store:{listChats:()=>[{chatKey:'group:42'}],recent:()=>[]},onebot:{connected:true,call:async action=>{rpc.push(action);return [{group_id:42,group_name:'测试群'},{group_id:99,group_name:'未观察群'}];}}});
  for(let n=0;n<100&&!writes.length;n++)await new Promise(r=>setTimeout(r,5));
  assert.deepEqual(rpc,['get_group_list']);assert.equal(writes.length,1);assert.deepEqual(writes[0].scope,{kind:'group',id:'42'});assert.equal(writes[0].name,'测试群');
 }finally{mod?.deactivate();globalThis.fetch=originalFetch;fs.rmSync(dir,{recursive:true,force:true});}
});
test('outage restart replays durable queue; partial rejection stays queued',async()=>{const dir=fs.mkdtempSync(path.join(os.tmpdir(),'mv-v1-'));try{let fail=true;let requests=[];const fetcher=async(url,o)=>{requests.push({url,...o});if(fail)throw Error('offline');return {ok:true,json:async()=>({ok:true,results:JSON.parse(o.body).messages.map(m=>({messageId:m.messageId,status:m.messageId.endsWith(':2')?'conflict':'accepted'}))})};};let b=createProtocolBridge({config,dataDir:dir,fetcher});b.enqueue([messageOf(entry,'group:42'),messageOf({...entry,id:2},'group:42')]);await b.flush();assert.equal(b.status().pending,2);b.stop();fail=false;b=createProtocolBridge({config,dataDir:dir,fetcher});await b.flush();assert.equal(b.status().pending,0);assert.equal(b.status().droppedTerminal,1);assert.equal(b.status().lastTerminal.code,'conflict');assert.equal(requests.at(-1).headers.Authorization,'Bearer secret');b.stop();}finally{fs.rmSync(dir,{recursive:true,force:true});}});
test('store sync includes bot output and unchanged messages do not enqueue again',async()=>{const dir=fs.mkdtempSync(path.join(os.tmpdir(),'mv-v1-'));try{let accepted=0;const fetcher=async(_u,o)=>({ok:true,json:async()=>({ok:true,results:JSON.parse(o.body).messages.map(m=>{accepted++;return {messageId:m.messageId,status:'accepted'};})})});const store={listChats:()=>['group:42'],recent:()=>[entry,{...entry,id:2,self:true,senderId:'self'}]};const b=createProtocolBridge({config,dataDir:dir,fetcher,store});await b.sync();await b.sync();assert.equal(accepted,2);assert.equal(b.status().cursors['group:42'],2);b.stop();}finally{fs.rmSync(dir,{recursive:true,force:true});}});
test('real hooks use v1 exclusively, inject once and acknowledge adopted items',async()=>{const dir=fs.mkdtempSync(path.join(os.tmpdir(),'mv-v1-hooks-'));const oldFetch=globalThis.fetch;const oldData=process.env.QQ_AGENT_DATA_DIR;process.env.QQ_AGENT_DATA_DIR=dir;let calls=[];try{globalThis.fetch=async(url,o)=>{calls.push({url,body:JSON.parse(o.body)});return {ok:true,json:async()=>url.endsWith('/recall')?({ok:true,items:[{id:'fact-1'}],block:'旧记忆',receiptId:'receipt-1'}):({ok:true,results:[]})};};const mod=await import(`./index.js?v1-test=${Date.now()}`);mod.setup({registerTool(){},config:()=>({...config(),protocolV1:true,rememberGuideEnabled:false,rememberCheckpointEnabled:false})});mod.activate({dataDir:dir,store:{listChats:()=>[]}});const ctx={chatKey:'private:12345',messages:[{role:'user',content:'hello'}]};await mod.hooks['before-llm-messages'](ctx);await mod.hooks['before-llm-messages'](ctx);await new Promise(r=>setImmediate(r));assert.equal(calls.filter(c=>c.url.endsWith('/recall')).length,1);assert.equal(calls.filter(c=>c.url.endsWith('/adoptions')).length,1);assert.deepEqual(calls.find(c=>c.url.endsWith('/adoptions')).body,{receiptId:'receipt-1',itemIds:['fact-1']});assert.match(ctx.messages[0].content,/旧记忆/);mod.deactivate();}finally{globalThis.fetch=oldFetch;if(oldData===undefined)delete process.env.QQ_AGENT_DATA_DIR;else process.env.QQ_AGENT_DATA_DIR=oldData;fs.rmSync(dir,{recursive:true,force:true});}});
test('v1 页签指向服务管理页且不把凭据拼进 URL',async()=>{const {fileURLToPath}=await import('node:url');const here=path.dirname(fileURLToPath(import.meta.url));const js=fs.readFileSync(path.join(here,'ui/browse.js'),'utf8');assert.match(js,/standalone\.html/);assert.match(js,/manage\.html/);assert.doesNotMatch(js,/serviceToken/);assert.doesNotMatch(js,/token=/i);const html=fs.readFileSync(path.join(here,'ui/browse.html'),'utf8');assert.doesNotMatch(html,/<script(?![^>]*\bsrc=)/i);assert.doesNotMatch(html,/<iframe[^>]*\bsrc=["']https?:/i);});
test('real QQ hooks connect to standalone HTTP with isolated synthetic messages',{skip:!process.env.VEC_MEMORY_ROOT},async()=>{const {pathToFileURL}=await import('node:url');const external=process.env.VEC_MEMORY_ROOT;const {initialize}=await import(pathToFileURL(path.join(external,'src/standalone/service.mjs')).href);const {createStandaloneServer}=await import(pathToFileURL(path.join(external,'src/standalone/server.mjs')).href);const dir=fs.mkdtempSync(path.join(os.tmpdir(),'mv-v1-live-'));const oldData=process.env.QQ_AGENT_DATA_DIR;process.env.QQ_AGENT_DATA_DIR=path.join(dir,'host');let instance,mod;try{const token=initialize(path.join(dir,'library'));instance=createStandaloneServer({root:path.join(dir,'library')});await new Promise(r=>instance.server.listen(0,'127.0.0.1',r));const base=`http://127.0.0.1:${instance.server.address().port}`;const call=async(route,body,t=token,method='POST')=>{const r=await fetch(base+route,{method,headers:{Authorization:`Bearer ${t}`,'Content-Type':'application/json'},...(method==='GET'?{}:{body:JSON.stringify(body)})});const p=await r.json();assert.equal(r.ok,true,JSON.stringify(p));return p;};const project=await call('/api/v1/admin/projects',{projectId:'qq-test'});await call('/api/v1/admin/spaces',{spaceId:'qq-test',owner:'qq-test'});const settings={protocolV1:true,serviceBaseURL:base,serviceToken:project.token,spaceId:'qq-test',rememberGuideEnabled:false,rememberCheckpointEnabled:false};mod=await import(`./index.js?v1-live=${Date.now()}`);mod.setup({registerTool(){},config:()=>settings});mod.activate({dataDir:path.join(dir,'host'),store:{listChats:()=>['private:12345'],recent:()=>[{id:1,ts:Date.now(),senderId:'12345',text:'我喜欢草莓蛋糕'}]}});await mod.hooks['before-context']({chatKey:'private:12345',triggerEntries:[]});let status;for(let n=0;n<60;n++){status=await call('/api/v1/spaces/qq-test/status',{},project.token,'GET');if(status.messages===1)break;await new Promise(r=>setTimeout(r,50));}assert.equal(status.messages,1);const ctx={chatKey:'private:12345',messages:[{role:'user',content:'我喜欢什么？'}]};await mod.hooks['before-llm-messages'](ctx);assert.equal(ctx.messages[0].content,'我喜欢什么？');const due=new Date(Date.now()+600000).toISOString().replace(/\.\d{3}Z$/,'Z');await call('/api/v1/spaces/qq-test/messages',{messages:[{messageId:'due-host',conversationId:'private:12345',actorId:'12345',role:'user',timestamp:Date.now()-100,scope:{kind:'private',id:'12345'},text:'提醒我：'+due+'，取快递'}]},project.token);const delivery={chatKey:'private:12345',messages:[{role:'user',content:'早上好'}]};await mod.hooks['before-llm-messages'](delivery);assert.match(delivery.messages[0].content,/到期事项.*取快递/);const next={chatKey:'private:12345',messages:[{role:'user',content:'聊点别的'}]};for(let n=0;n<25;n++){next.messages[0].content='聊点别的';await mod.hooks['before-llm-messages'](next);if(next.messages[0].content==='聊点别的')break;await new Promise(r=>setTimeout(r,20));}assert.equal(next.messages[0].content,'聊点别的');const structured=await mod.providers['memory.search']({chatKey:'private:12345',observations:{predicate:'reminder',operation:'count'}});assert.equal(structured.observations?.aggregate,1);mod.deactivate();await instance.close();instance=null;}finally{mod?.deactivate();if(instance)await instance.close();if(oldData===undefined)delete process.env.QQ_AGENT_DATA_DIR;else process.env.QQ_AGENT_DATA_DIR=oldData;fs.rmSync(dir,{recursive:true,force:true});}});
test('ten thousand archived messages use bounded persisted batches and one sync flight',async()=>{const dir=fs.mkdtempSync(path.join(os.tmpdir(),'mv-v1-large-'));let bridge;try{const rows=Array.from({length:10000},(_,i)=>({...entry,id:i+1,text:`message ${i+1}`}));const received=[];let largest=0,requests=0;const fetcher=async(_url,o)=>{requests++;const persisted=JSON.parse(fs.readFileSync(path.join(dir,'memory-vec','protocol-v1.json'),'utf8'));largest=Math.max(largest,persisted.queue.length);assert(persisted.queue.length<=500);const batch=JSON.parse(o.body).messages;received.push(...batch.map(m=>m.messageId));await new Promise(r=>setImmediate(r));return {ok:true,json:async()=>({ok:true,results:batch.map(m=>({messageId:m.messageId,status:'accepted'}))})};};const store={listChats:()=>['group:42'],recent:(_chat,{limit,offset})=>rows.slice(Math.max(0,rows.length-offset-limit),rows.length-offset)};bridge=createProtocolBridge({config,dataDir:dir,fetcher,store});const flight=bridge.sync();assert.equal(bridge.sync(),flight,'timer and hook calls must share the entire sync');await flight;assert.equal(received.length,10000);assert.equal(new Set(received).size,10000);assert.equal(received[0],'group:42:1');assert.equal(received.at(-1),'group:42:10000');assert.equal(requests,100);assert.equal(largest,500);assert.equal(bridge.status().pending,0);assert.equal(bridge.status().cursors['group:42'],10000);await bridge.sync();assert.equal(requests,100);}finally{bridge?.stop();fs.rmSync(dir,{recursive:true,force:true});}});
test('offline sync stops at five hundred queued messages and resumes only after replay',async()=>{const dir=fs.mkdtempSync(path.join(os.tmpdir(),'mv-v1-bounded-'));let bridge;try{const rows=Array.from({length:10000},(_,i)=>({...entry,id:i+1}));let offline=true,reads=0;const received=new Set();const store={listChats:()=>['group:42','group:43'],recent:(_chat,{limit,offset})=>{reads++;return rows.slice(Math.max(0,rows.length-offset-limit),rows.length-offset);}};const fetcher=async(_url,o)=>{if(offline)throw Error('offline');const batch=JSON.parse(o.body).messages;batch.forEach(m=>received.add(m.messageId));return {ok:true,json:async()=>({ok:true,results:batch.map(m=>({messageId:m.messageId,status:'accepted'}))})};};bridge=createProtocolBridge({config,dataDir:dir,fetcher,store});await bridge.sync();assert.equal(bridge.status().pending,500);assert.equal(bridge.status().cursors['group:42'],500);assert.equal(bridge.status().cursors['group:43'],undefined);const oldReads=reads;await bridge.sync();assert.equal(reads,oldReads,'backlog must replay before collecting more archive pages');assert.equal(bridge.status().pending,500);bridge.stop();bridge=createProtocolBridge({config,dataDir:dir,fetcher,store});assert.equal(bridge.status().pending,500);offline=false;await bridge.sync();assert.equal(bridge.status().pending,0);assert.equal(bridge.status().lastError,null);assert.equal(received.size,20000);assert.equal(bridge.status().cursors['group:42'],10000);assert.equal(bridge.status().cursors['group:43'],10000);}finally{bridge?.stop();fs.rmSync(dir,{recursive:true,force:true});}});
