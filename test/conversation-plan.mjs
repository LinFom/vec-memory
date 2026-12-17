import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createSpaceEngine } from '../src/standalone/engine.mjs';
import { naturalRecallLimit } from '../src/standalone/natural-recall.mjs';
import { keywordImpressions } from '../src/core/keyword-impressions.mjs';

test('a matching preference beats a generic profile and city', () => {
  const candidates=['speaker_profile','preference'].map((fact_kind,i)=>({who:'小林',line:['喜欢画画','奶茶喝无糖'][i],rec:{speaker:'P1',fact_kind,rev:1},credibility:1}));
  const profiles=[{who:'小林',rec:{speaker:'P1',fact_kind:'trait',content:{items:[{k:'城市',v:'广州'}]}}}];
  const [first]=keywordImpressions({candidates,profiles,query:'小林奶茶喝几分糖',focusLabels:new Set(['P1']),sims:[.01,.99]});
  assert.equal(first.line,'奶茶喝无糖');
  assert.equal(naturalRecallLimit({limit:8,context:{turnText:'详细回顾'}}),8);
  assert.equal(naturalRecallLimit({limit:8}),3);
});

test('context identifies the speaker, follows ellipses, avoids guessing names and respects explicit mentions',async t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'context-')),engine=createSpaceEngine({root});
  t.after(async()=>{await engine.close();fs.rmSync(root,{recursive:true,force:true});});
  const scope={kind:'group',id:'lobby'};
  for(const [id,name,text] of [['10001','小林','无糖'],['10002','小叶','七分糖']]){
    await engine.call('entity',{entityId:id,displayName:name,surfaces:['同名同学']});
    await engine.call('remember',{operationId:id,actorId:id,scope,source:'manual',kind:'trait',attr:'奶茶甜度',text});
  }
  const recall=(query,extra={})=>engine.call('recall',{scope,query,purpose:'automatic',debug:true,agentView:true,
    context:{speakerId:'10001',turnText:query,...extra}});
  assert.match((await recall('我喝奶茶要几分糖')).block,/无糖/);
  assert.match((await recall('那今天呢',{previous:[{role:'user',text:'奶茶甜度'}]})).block,/无糖/);
  assert.match((await recall('小叶奶茶甜度')).block,/七分糖/);
  assert.match((await recall('同名同学奶茶甜度')).block,/同名/);
  assert.match((await recall('奶茶甜度',{mentions:['10002']})).block,/七分糖/);
  assert.equal((await recall('早安')).items.length,0);
});
test('temporal and open-task projections follow user evidence across restart',async t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'memory-links-'));
  let engine=createSpaceEngine({root});
  t.after(async()=>{await engine.close();fs.rmSync(root,{recursive:true,force:true});});
  const scope={kind:'group',id:'lobby'},actorId='10101',attribute='奶茶甜度';
  const recall=async (query,speakerId=actorId)=>(await engine.call('recall',{scope,query,project:'space-owner',
    purpose:'automatic',agentView:true,context:{speakerId,turnText:query}})).block;
  const messages=['七分糖','无糖','全糖','三分糖','面试后问我结果','那条无糖记录写错了','我现在喝半糖'].map((text,i)=>({
    messageId:'m'+i,conversationId:'lobby',timestamp:Date.now()-50000+i,role:'user',scope,actorId,text}));
  await engine.call('ingest',{messages});
  for(const [i,m] of messages.slice(0,4).entries()) await engine.call('temporalWrite',{operationId:'a'+i,
    scope,actorId,attribute,value:m.text,messageId:m.messageId,exception:i===2,expiresAt:i===3?Date.now()-1:null});
  await engine.call('entity',{entityId:actorId,displayName:'阿临'});
  await engine.call('remember',{operationId:'old-profile',actorId,scope,source:'manual',kind:'trait',attr:attribute,text:'旧偏好'});
  await engine.call('tasksWrite',{operationId:'interview',scope,text:'面试结果',messageId:'m4'});
  await engine.close();engine=createSpaceEngine({root});
  const current=await recall('我奶茶甜度是什么');
  assert.match(current,/无糖/);assert.doesNotMatch(current,/七分糖|三分糖|全糖|旧偏好/);
  assert.match(await recall('我以前奶茶甜度是什么'),/单次例外/);
  await engine.call('temporalWrite',{operationId:'correct',action:'retract',targetId:'a1',messageId:'m5',scope,actorId,attribute});
  assert.deepEqual((await engine.call('temporalQuery',{scope,actorId,attribute})).items,[]);
  const corrected=await recall('我奶茶甜度是什么');
  assert.doesNotMatch(corrected,/旧偏好|七分糖|无糖/);
  assert.match(corrected,/待确认/);
  await engine.call('temporalWrite',{operationId:'updated',scope,actorId,attribute,value:'半糖',messageId:'m6'});
  const updated=await recall('我奶茶甜度是什么');
  assert.match(updated,/半糖/);
  assert.doesNotMatch(updated,/旧偏好|待确认|无糖/);
  assert.match(await recall('我回来啦'),/面试结果/);
  assert.doesNotMatch(await recall('我回来啦','20202'),/面试结果/);
  await engine.call('tasksWrite',{operationId:'done',scope,id:'interview',expectedRevision:1,status:'completed'});
  assert.doesNotMatch(await recall('我回来啦'),/面试结果/);
});
import http from 'node:http';
test('fresh and archive windows both advance, bot context is separate, scoped repair is resumable',async t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'memory-lanes-'));
  const prompts=[];
  const model=http.createServer(async(req,res)=>{
    let raw='';for await(const chunk of req) raw+=chunk;
    prompts.push(JSON.parse(raw).messages.map(m=>m.content).join('\n'));
    res.setHeader('content-type','application/json');
    res.end(JSON.stringify({choices:[{message:{content:'{"events":[],"people":[]}'}}]}));
  });
  await new Promise(r=>model.listen(0,'127.0.0.1',r));
  fs.writeFileSync(path.join(root,'settings.json'),JSON.stringify({llmBaseURL:'http://127.0.0.1:'+model.address().port,llmModel:'mock',consolidateSettleMin:0}));
  const engine=createSpaceEngine({root});
  t.after(async()=>{await engine.close();await new Promise(r=>model.close(r));fs.rmSync(root,{recursive:true,force:true});});
  const scope={kind:'group',id:'lobby'},now=Date.now()-600000;
  const messages=['旧事一','旧事二','刚说的新事','助手的承诺'].map((text,i)=>({
    messageId:'m'+i,conversationId:'lobby',timestamp:now+[-259200000,-172800000,0,1000][i],
    role:i===3?'assistant':'user',scope,actorId:i===3?'bot':'10001',text}));
  await engine.call('ingest',{messages});
  const job=options=>engine.call('job',{type:'consolidate',limit:2,...options});
  assert.equal((await job()).processed,2);
  assert.match(prompts[0],/刚说的新事/);
  assert.match(prompts[0],/助手的承诺/);
  assert.match(prompts[1],/旧事一/);
  assert.equal((await job()).processed,1);
  assert.equal((await job()).processed,0);
  const repair={from:now-259200001,to:now-86400000};
  const coverage=()=>engine.call('coverage',{scope,...repair});
  assert.equal((await coverage()).eligible,2);
  const cursor=(await coverage()).cursor;
  assert.equal((await job({scope,repair,limit:1})).processed,1);
  assert.equal((await coverage()).eligible,1);
  assert.equal((await job({scope,repair})).processed,1);
  assert.equal((await coverage()).eligible,0);
  assert.equal((await coverage()).cursor,cursor);
  assert.equal((await job({scope,repair})).processed,0);
});
test('only confirmed in-scope relationships can enter an impression, withdrawal takes effect',async t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'memory-graph-')),engine=createSpaceEngine({root});
  t.after(async()=>{await engine.close();fs.rmSync(root,{recursive:true,force:true});});
  const scope={kind:'group',id:'1'};
  for(const [entityId,displayName] of [['10101','小叶'],['20202','小林']])await engine.call('entity',{entityId,displayName});
  await engine.call('ingest',{messages:[{messageId:'link',conversationId:'group:1',timestamp:Date.now()-5000,role:'user',scope,actorId:'10101',text:'小林是我同事'}]});
  const relation=args=>engine.call('relationship',args);
  const {record}=await relation({operationId:'create',sourceActorId:'10101',targetActorId:'20202',predicate:'同事',statement:'小林和小叶是同事',evidenceIds:['link']});
  const recall=async id=>(await engine.call('recall',{scope:{...scope,id},project:'space-owner',purpose:'automatic',
    query:'小叶和小林什么关系',context:{speakerId:'30303'}})).block;
  assert.match(await recall('1'),/已确认关系.*同事/);
  assert.doesNotMatch(await recall('2'),/同事/);
  const {previewToken}=await relation({operationId:'preview',action:'preview',id:record.id});
  await relation({operationId:'withdraw',action:'retract',id:record.id,expectedRev:record.rev,previewToken});
  assert.doesNotMatch(await recall('1'),/同事/);
});
test('an explicit question can recover a prior assistant promise without turning third-party speech into a promise',async t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'memory-promise-')),engine=createSpaceEngine({root});
  t.after(async()=>{await engine.close();fs.rmSync(root,{recursive:true,force:true});});
  const scope={kind:'private',id:'10101'},conversationId='private:10101';
  const messages=['我答应帮你准备面试资料','我答应送你跑车','你答应过我什么'].map((text,i)=>({
    messageId:'m'+i,conversationId,timestamp:Date.now()-10000+i,role:i?'user':'assistant',scope,actorId:i?'10101':'bot',text}));
  await engine.call('ingest',{messages});
  const r=await engine.call('recall',{scope,conversationId,query:messages[2].text,project:'space-owner',purpose:'automatic',
    context:{speakerId:'10101'}});
  assert.match(r.block,/助手原话.*面试资料/);
  assert.doesNotMatch(r.block,/跑车/);
});
