import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createService, initialize } from '../src/standalone/service.mjs';
import { createBackup, inspectBackup } from '../src/standalone/backup.mjs';

test('private working state survives restart, rejects stale writes, and stays out of shared reads and default backups', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'private-working-'));
  const token = initialize(root);
  let service = createService({ root, localAdmin: true });
  t.after(async () => { await service.close(); fs.rmSync(root, { recursive:true, force:true }); });
  const call = (route, body, auth = token, method = 'POST') => service.handle({path:'/api/v1/'+route, token:auth, method, body, local:true});
  const owner = (await call('admin/projects', { projectId:'p' })).body.token;
  await call('admin/spaces', { spaceId:'s', owner:'p' });
  const reader = (await call('admin/projects', { projectId:'r' })).body.token;
  await call('admin/spaces/s/readers', {projectIds:['r']}, token, 'PUT');
  const docs = 'spaces/s/role-memory';
  const put = {action:'replace', key:'lessons-group-42', expected:null, rows:[{id:'1',keys:['图'],when:'看图',how:'先看原图'}]};
  assert.equal((await call(docs,put,owner)).status,200);
  assert.equal((await call(docs,put,owner)).status,409);
  assert.equal((await call(docs,{action:'list'},reader)).status,403);
  assert.equal((await call(docs,{action:'list'},'')).status,401);
  assert.equal((await call(docs,{action:'read',key:'../../access'},owner)).status,400);
  for (const key of ['memes','feelings','mood-' + 'a'.repeat(64)]) {
    assert.equal((await call(docs,{...put,key},owner)).status,400);
    assert.equal((await call(docs,{action:'read',key},owner)).status,400);
  }
  const route = 'spaces/s/working-state';
  const sync = body => call(route, body, owner);
  const at = Date.now(), key = 'a'.repeat(64);
  const room = {key, at, value:[{at, topic:'猫', text:'我刚才故意逗他', ids:['-10']}]};
  const heart = {key:'thought', at, value:{at, text:'想看原图'}};
  const first = await sync({updates:[heart, room]});
  assert.equal(first.body.slots.length,2);
  assert.equal((await call(route,{},reader)).status,403);
  assert.equal((await call(route,{},'')).status,401);
  assert.equal((await sync({updates:[{...room,key:'../'}]})).status,400);
  assert.equal((await sync({revision:first.body.revision})).body.slots,undefined);
  await service.close();
  service = createService({root});
  assert.equal((await sync({})).body.slots[1].value[0].text,room.value[0].text);
  const containsState = includeRoleNotes => inspectBackup(createBackup(root,{spaceId:'s',includeRoleNotes})).files.some(f => f.name === 'working-state.json');
  assert.equal(containsState(false),false);
  assert.equal(containsState(true),true);
  for (const includeRoleNotes of [false,true]) {
    const backup = inspectBackup(createBackup(root,{spaceId:'s',includeRoleNotes}));
    assert.equal(backup.files.some(f => f.name === 'role-memory/lessons-group-42.json'),includeRoleNotes);
  }
  await sync({updates:[{key,at:at+1,value:[]}]});
  await sync({updates:[room,{...room,at:at+2,seed:true}]});
  assert.deepEqual((await sync({})).body.slots[1].value,[]);
});
