import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {initialize} from '../../src/standalone/service.mjs';
import {createStandaloneServer} from '../../src/standalone/server.mjs';
const {chromium}=createRequire(import.meta.url)('playwright');
const root=fs.mkdtempSync(path.join(os.tmpdir(),'recall-review-'));
const token=initialize(root);
const instance=createStandaloneServer({root,localAdmin:true});
const model=http.createServer(async(req,res)=>{
  for await(const _ of req) {}
  res.setHeader('content-type','application/json');
  res.end(JSON.stringify({choices:[{message:{content:JSON.stringify({events:[{title:'奶茶',detail:'改喝无糖',who:[]}],people:[]})}}]}));
});
let browser;
try {
  await new Promise(resolve=>instance.server.listen(0,'127.0.0.1',resolve));
  const base='http://127.0.0.1:'+instance.server.address().port;
  const call=async(route,body)=>{
    const response=await fetch(base+'/api/v1/'+route,{method:'POST',headers:{
      authorization:'Bearer '+token,'content-type':'application/json'},body:JSON.stringify(body)});
    assert.equal(response.ok,true,await response.text());
  };
  await call('admin/projects',{projectId:'demo'});
  await call('admin/spaces',{spaceId:'demo',owner:'demo'});
  await new Promise(resolve=>model.listen(0,'127.0.0.1',resolve));
  const dir=path.join(root,'spaces','demo');
  const ledger=path.join(dir,'legacy','data','memory-vec','consolidate');
  fs.mkdirSync(ledger,{recursive:true});
  fs.writeFileSync(path.join(dir,'settings.json'),JSON.stringify({llmBaseURL:'http://127.0.0.1:'+model.address().port,llmModel:'mock',consolidateSettleMin:0}));
  fs.writeFileSync(path.join(ledger,'state.json'),JSON.stringify({chats:{'group:42':{lastTs:Date.now()+60000}}}));
  const scope={kind:'group',id:'42'};
  await call('spaces/demo/messages',{messages:[{messageId:'m',conversationId:'group:42',actorId:'12345',
    text:'奶茶无糖',role:'user',timestamp:Date.now(),scope}]});
  await call('spaces/demo/temporal-memory',{operationId:'first',actorId:'12345',messageId:'m',attribute:'奶茶甜度',value:'无糖',scope});
  browser=await chromium.launch({executablePath:process.env.CHROME_PATH||'C:/Program Files/Google/Chrome/Application/chrome.exe'});
  const page=await browser.newPage();
  const errors=[];
  page.on('pageerror',e=>errors.push(e.message));
  page.setDefaultTimeout(5500);
  await page.goto(base+'/?space=demo#/recall');
  await page.fill('#ri','42');
  await page.fill('#q','那今天呢');
  await page.fill('#rr-speaker','12345');
  await page.fill('#rr-before','奶茶甜度');
  await page.click('#rr-compare');
  await page.locator('#rr-result section').last().waitFor();
  assert.match(await page.innerText('#rr-result'),/当前自述.*无糖/);
  await page.click('#rr-check');
  await page.locator('#rr-coverage b').first().waitFor();
  assert.match(await page.innerText('#rr-coverage'),/用户消息\s*1/);
  assert.ok(await page.isEnabled('#rr-repair'));
  await page.click('#rr-repair');
  await page.waitForFunction(()=>document.querySelectorAll('#rr-coverage b')[1]?.textContent==='1');
  assert.ok(await page.isDisabled('#rr-repair'));
  for (const width of [1200,960,420]) {
    await page.setViewportSize({width,height:900});
    assert.ok(await page.locator('#recall-review').evaluate(e=>e.scrollWidth<=e.clientWidth+1),'layout '+width);
  }
  await page.goto(base+'/?space=demo#/continuity');
  await page.selectOption('#continuity-filter [name=kind]','temporal');
  await page.selectOption('#continuity-filter [name=scopeKind]','group');
  await page.fill('#continuity-filter [name=scopeId]','42');
  await page.fill('#continuity-filter [name=actorId]','12345');
  await page.click('#continuity-filter button.primary');
  await page.locator('#continuity-list table').waitFor();
  assert.match(await page.innerText('#continuity-list'),/奶茶甜度.*无糖/);
  assert.deepEqual(errors,[]);
  console.log('Recall comparison, coverage and responsive layouts passed');
} finally {
  await browser?.close();
  await instance.close();
  model.close();
  fs.rmSync(root,{recursive:true,force:true});
}
