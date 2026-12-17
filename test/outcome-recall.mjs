import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createSpaceEngine } from '../src/standalone/engine.mjs';

test('follow a specific plan to its outcome in automatic Agent recall', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'outcome-'));
  const engine = createSpaceEngine({root});
  t.after(async () => { await engine.close(); fs.rmSync(root, {recursive:true, force:true}); });
  const scope = {kind:'group', id:'lobby'}, conversationId = 'group:lobby';
  const actorId = '10101', now = Date.now();
  const rows = [
    ['驾照', '我之前准备考驾照'],
    ['科二', '第一次没过', '驾照'],
    ['面试', '我准备去面试'],
    ['录取', '我拿到offer了', '面试'],
    ['领证', '终于拿到本了', '科二'],
    ['别人', '我被取消资格了', '驾照', '20202'],
    ['别处', '我放弃了', '驾照', actorId, 'other'],
    ['假设', '要是通过了就好了', '驾照'],
    ['问句', '你通过了吗？', '驾照'],
    ['旁白', '我通过了', '驾照', actorId, conversationId, 'assistant'],
    ['装修', '我准备装修厨房'],
    ['结算', '装修厨房最后花了六万'],
    ['旧房', '我之前准备装修客厅'],
    ['结论', '我装修客厅最后花了五万'],
    ['纠正', '说错了，上面那条不算数', '结论'],
    ['另群回复', '我考试失败了', '跨群'],
    ['转述', '我朋友拿到证了', '驾照'],
    ['旧场', '我报名参加钢琴考级'],
    ['旧成绩', '我通过了八级', '旧场'],
    ['新场', '我又报名参加钢琴考级，这次十级'],
    ['未来', '我取消了', '驾照']
  ];
  const messages = rows.map(([messageId,text,replyTo,actor=actorId,conv=conversationId,role='user'],i) =>
    ({messageId,scope,conversationId:conv,actorId:actor,text,role,replyTo,timestamp:now+(i-rows.length+2)*86400000}));
  messages.push({...messages[0],scope:{kind:'group',id:'other'},messageId:'跨群',text:'我准备考驾照'});
  await engine.call('ingest',{messages});
  const recall = (query,extra={}) => engine.call('recall',{scope,conversationId,query,project:'space-owner',
    purpose:'automatic',agentView:true,context:{speakerId:actorId,turnText:query},...extra});
  const drive = await recall('我之前考驾照后来怎么样了');
  assert.match(drive.items[0]?.text || '', /终于拿到本了/);
  assert.equal(drive.items[0].sourceRefs[0].id, '领证');
  assert.match(drive.block,/准备考驾照/);
  assert.doesNotMatch(drive.block,/offer|资格|放弃|要是|通过了吗|我通过了|取消了|装修|失败了|朋友/);
  assert.match((await recall('我面试后来怎么样了',{limit:1})).block,/offer/);
  assert.match((await recall('我装修厨房最后花了多少钱')).block,/六万/);
  const living = await recall('我之前装修客厅后来怎么样了');
  assert.match(living.block,/准备装修客厅/);
  assert.doesNotMatch(living.block,/五万|六万/);
  const piano = await recall('我之前钢琴考级后来怎么样了');
  assert.match(piano.block,/十级/);
  assert.doesNotMatch(piano.block,/八级/);
  assert.doesNotMatch((await recall('我考驾照后来怎么样了',{project:null})).block,/拿到本/);
  assert.doesNotMatch((await recall('我考驾照后来怎么样了',{context:{speakerId:'20202'}})).block,/拿到本/);
  assert.doesNotMatch((await recall('我之前考驾照')).block,/拿到本/);
  assert.doesNotMatch((await recall('后来怎么样了')).block,/拿到本|offer|六万/);
});

test('QQ hook delivers the outcome and only the current preference', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'outcome-host-'));
  const {initialize, createService} = await import('../src/standalone/service.mjs');
  const token = initialize(root);
  const service = createService({root});
  const write = async (route,body) => {
    const response = await service.handle({token,path:'/api/v1/'+route,method:'POST',body});
    assert.equal(response.status,200,JSON.stringify(response.body));
  };
  const oldDir = process.env.QQ_AGENT_DATA_DIR;
  process.env.QQ_AGENT_DATA_DIR = root;
  let plugin;
  t.after(async () => {
    plugin?.deactivate();
    await service.close();
    if (oldDir === undefined) delete process.env.QQ_AGENT_DATA_DIR;
    else process.env.QQ_AGENT_DATA_DIR = oldDir;
    fs.rmSync(root,{recursive:true,force:true});
  });
  const scope = {kind:'group',id:'43210'}, chatKey = 'group:43210', actorId = '10101';
  const messages = ['我报名考驾照','我喝七分糖','我现在喝无糖',
    ...Array(301).fill('闲聊'), '终于通过了'].map((text,i) => ({
    scope, actorId, role:'user', messageId:'m'+i, conversationId:chatKey,
    timestamp:Date.now()-50000+i, text, ...(text==='终于通过了'?{replyTo:'m0'}:{})
  }));
  await write('admin/projects',{projectId:'p'});
  await write('admin/spaces',{spaceId:'qq',owner:'p'});
  await write('spaces/qq/messages',{messages});
  for (const [i,value] of ['七分糖','无糖'].entries()) {
    await write('spaces/qq/temporal-memory',{scope,actorId,operationId:'s'+i,attribute:'奶茶甜度',value,messageId:'m'+(i+1)});
  }
  const calls = [];
  t.mock.method(globalThis,'fetch',async (url,options={}) => {
    const route = new URL(url).pathname;
    const body = options.body ? JSON.parse(options.body) : {};
    if (route.endsWith('/recall')) calls.push(body);
    const response = await service.handle({token,path:route,method:options.method || 'GET',body});
    return Response.json(response.body,{status:response.status});
  });
  plugin = await import('../adapters/linfun/index.js');
  plugin.setup({registerTool(){},config:()=>({serviceBaseURL:'http://localhost:9999',spaceId:'qq',
    serviceToken:'test',protocolV1:true,injectEnabled:true,autoStartService:false,
    rememberGuideEnabled:false,rememberCheckpointEnabled:false})});
  plugin.activate({dataDir:root,store:{listChats:()=>[]}});
  const inject = async text => {
    const ctx = {chatKey,sessionId:'test'+calls.length,triggerEntries:[{senderId:actorId,text}],
      messages:[{role:'system',content:'你是群友'},{role:'user',content:text}]};
    await plugin.hooks['before-llm-messages'](ctx);
    return ctx.messages.map(m=>m.content).join('\n');
  };
  const prompt = await inject('我之前考驾照后来怎么样了');
  assert.match(prompt,/终于通过了[\s\S]*报名考驾照/);
  const current = await inject('我奶茶甜度是什么');
  assert.match(current,/无糖/);
  assert.doesNotMatch(current,/七分糖|考驾照|终于通过了/);
  assert.equal(calls.length,2);
});
