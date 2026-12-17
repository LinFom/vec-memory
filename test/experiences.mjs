import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { initialize, createService } from '../src/standalone/service.mjs';
import { createBackupTo, restoreAnyFile } from '../src/standalone/backup.mjs';
import { automaticExperience, verifiedExperience } from '../adapters/qq-agent/experience.mjs';

test('能力发现、独立样本、隔离、修正和完整备份恢复', async t => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'vec-exp-')), root = path.join(temp, 'source');
  const token = initialize(root);
  let service = createService({ root });
  t.after(async () => { await service.close(); fs.rmSync(temp, { recursive: true, force: true }); });
  const call = (pathname, body, auth = token) => service.handle({ token: auth, path: '/api/v1/' + pathname, method: body ? 'POST' : 'GET', body });
  assert.ok((await call('version')).body.capabilities.includes('experience-memory'));
  await call('admin/projects', { projectId: 'p' });
  for (const sid of ['cat','other']) await call('admin/spaces', { spaceId: sid, owner: 'p' });
  const context = { roleId: 'cat', scope: { kind: 'group', id: '1' } };
  const write = p => call('spaces/cat/experiences', { ...context, ...p });
  const query = (p = {}, sid = 'cat') => call('spaces/' + sid + '/experiences/query', { ...context, ...p });
  const message = { messageId: 'm1', conversationId: 'group:1', actorId: 'user', role: 'user', timestamp: Date.now(), text: '归档前核对原文件', scope: context.scope };
  assert.equal((await call('spaces/cat/messages', { messages: [message] })).status, 200);
  // A pre-experience space has ordinary source messages and no experience journal.
  const legacyJournal = path.join('spaces','other','input','experiences.jsonl');
  await call('spaces/other/messages', { messages: [message] });
  assert.deepEqual((await query({}, 'other')).body.items, []);
  assert.equal(fs.existsSync(path.join(root,legacyJournal)), false);
  const base = { operationId: 'create', summary: '归档前核对原文件', conditions: '整理群文件时', cues: ['整理', '群文件'], status: 'taught', evidenceRefs: [{ type: 'message', id: 'm1' }] };
  assert.equal((await write(base)).body.revision, 1);
  assert.equal((await write(base)).body.replayed, true);
  const auto = { purpose: 'automatic', query: '帮我整理群文件' };
  assert.deepEqual((await query(auto)).body.items, []);
  const trial = { type: 'trial', id: 'a', sampleId: 'first' };
  const verified = { ...base, operationId: 'verify', id: 'create', expectedRevision: 1, status: 'verified', outcome: '归档通过', portable: true,
    evidenceRefs: [trial, { ...trial, id: 'b' }] };
  assert.equal((await write(verified)).status, 400);
  verified.evidenceRefs[1].sampleId = 'second';
  assert.equal((await write(verified)).body.revision, 2);
  const bridge = {
    supports: async feature => (await call('version')).body.capabilities.includes(feature),
    request: async (route, payload) => (await call('spaces/cat/' + route, payload)).body
  };
  const verify = (chatKey, roleId = 'cat') => verifiedExperience(bridge, { experienceRoleId: roleId }, { chatKey, id:'create' });
  assert.deepEqual(await verify('group:1'), {
    id:'create', revision:2, portable:true, summary:base.summary, conditions:base.conditions, outcome:verified.outcome
  });
  assert.equal(await verify('private:2'), null);
  assert.equal(await verify('group:1', 'different'), null);
  const workOrder = 'wo-12345678-1234-1234-1234-123456789abc';
  const automatic = await automaticExperience(bridge, { experienceRoleId:'cat', experienceAutomatic:true },
    { chatKey:'group:1' }, [{ text:'帮我整理群文件' }], item => item.revision === 2 ? workOrder : null);
  assert.ok(automatic.includes(workOrder));
  assert.ok(automatic.length <= 180);
  assert.equal((await query(auto)).body.items.length, 1);
  assert.equal((await query({ ...auto, query: '整理表格' })).body.items.length, 0);
  assert.deepEqual((await query({ ...auto, roleId: 'different' })).body.items, []);
  assert.deepEqual((await query(auto, 'other')).body.items, []);
  const otherScope = (await query({ scope: { kind: 'private', id: '2' } })).body.items[0];
  assert.equal(otherScope.summary, base.summary);
  assert.equal(otherScope.evidenceRefs, undefined);
  assert.equal((await write({ ...base, operationId: 'bad', id: 'create', expectedRevision: 1 })).status, 409);
  await service.close();
  const archive = path.join(temp, 'backup.vmb'), dest = path.join(temp, 'restored'), password = 'isolated-test-password';
  await createBackupTo(root, archive, { password, mode: 'full' });
  await restoreAnyFile(archive, dest, { password });
  service = createService({ root: dest });
  assert.equal(fs.existsSync(path.join(dest,legacyJournal)), false);
  assert.deepEqual((await query({}, 'other')).body.items, []);
  assert.equal((await call('spaces/other/experiences',{...base,...context})).body.revision,1);
  assert.equal((await query(auto)).body.items[0].revision, 2);
  assert.equal((await write({ ...base, operationId: 'correct', id: 'create', expectedRevision: 2, status: 'corrected' })).body.revision, 3);
  assert.equal(await verify('group:1'), null);
  assert.deepEqual((await query(auto)).body.items, []);
  assert.equal((await write({ operationId: 'stop', id: 'create', expectedRevision: 3, status: 'withdrawn' })).body.revision, 4);
  assert.deepEqual((await query()).body.items, []);
  for(let i=0;i<21;i++) assert.equal((await write({...base,operationId:'case-'+i})).status,200);
  const first=(await query({includeWithdrawn:true})).body;
  assert.equal(first.items.length,20);
  assert.equal(first.items[0].status,'withdrawn');
  const next=(await query({includeWithdrawn:true,offset:first.nextOffset})).body;
  assert.equal(next.nextOffset,null);
  assert.equal(next.items.length,2);
  assert.equal(new Set([...first.items,...next.items].map(x=>x.id)).size,22);
});
