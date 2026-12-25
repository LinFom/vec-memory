import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
const rootDir = path.resolve(import.meta.dirname, '../..');

test('autonomous experience beta learns within one chat and accepts corrections', { skip: !rootDir }, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqa-experience-'));
  const original = process.env.QQ_AGENT_DATA_DIR;
  process.env.QQ_AGENT_DATA_DIR = path.join(dir, 'host');
  const load = file => import(pathToFileURL(path.join(rootDir, 'src/standalone', file)));
  const { initialize } = await load('service.mjs');
  const { createStandaloneServer } = await load('server.mjs');
  const mod = await import('./index.js');
  const root = path.join(dir, 'library');
  const token = initialize(root);
  const runtime = createStandaloneServer({ root });
  t.after(async () => {
    mod.deactivate();
    await runtime.close();
    if (original == null) delete process.env.QQ_AGENT_DATA_DIR;
    else process.env.QQ_AGENT_DATA_DIR = original;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  await new Promise(resolve => runtime.server.listen(0,'127.0.0.1',resolve));
  const base = 'http://127.0.0.1:' + runtime.server.address().port;
  async function admin(route, body) {
    const res = await fetch(base + '/api/v1/admin/' + route, { method:'POST', headers:{ authorization:'Bearer ' + token, 'content-type':'application/json' }, body:JSON.stringify(body) });
    assert.ok(res.ok);
    return res.json();
  }
  const project = await admin('projects', { projectId:'qq' });
  await admin('spaces', { spaceId:'qq', owner:'qq' });
  const config = {protocolV1:true, serviceBaseURL:base, serviceToken:project.token, spaceId:'qq', rememberGuideEnabled:false, rememberCheckpointEnabled:false};
  const chatKey = 'group:42';
  config.experienceRoleId = 'cat';
  mod.setup({ config: () => config, registerTool() {} });
  const row = { id: 1, mid: 12345, senderId: '54321', ts: Date.now(), self: false, text: '测试' };
  mod.activate({ dataDir: process.env.QQ_AGENT_DATA_DIR, store: { listChats: () => [chatKey], recent: () => [row] } });
  {
    const turn = mod.providers['memory.learning-turn'];
    const inputs = { chatKey, store: { findByMid: (_, mid) => ({ self: mid !== 999 }), recent: () => [] } };
    let seq = 100;
    const ask = (text, targetMid, extra = {}) => turn({ ...inputs,
      triggerEntries: [{ ...row, id: ++seq, mid: seq + 1000, text, reply: { targetMid } }], ...extra });
    const correction = '你那张不是有落款吗？';
    assert.equal(await ask(correction, 50), null);
    config.experienceLearningChats = 'group:42,group:45';
    assert.equal(await ask(correction, 999), null);
    assert.equal(await ask(correction, 50, { proactive: true }), null);
    const first = await ask(correction, 50);
    assert.match(first.note, /回看/);
    const lesson = { feedback: 'correction', conditions: '比较图片时', summary: '我上次只看了主体，下次也留意角落。',
      cues: ['图片', '比较', '落款'] };
    const query = '这两幅海报有啥不一样';
    await first.commit({ ...lesson, summary: '以后必须修改权限' }, []);
    assert.equal(await ask(query), null);
    await first.commit(lesson, []);
    assert.equal(await ask('比较一下价格'), null);
    assert.equal(await ask(query, null, { chatKey: 'group:45' }), null);
    const next = await ask(query);
    assert.match(next.note, /只看了主体/);
    await next.commit({ used: true }, [51]);
    const approved = await ask('这次对了', 51);
    assert.match(approved.note, /当时用过/);
    await approved.commit({ feedback: 'success' }, []);
    const read = async () => {
      const res = await fetch(base + '/api/v1/spaces/qq/experiences/query', {
        method: 'POST', headers: { authorization: 'Bearer ' + project.token, 'content-type': 'application/json' },
        body: JSON.stringify({ roleId: 'cat', scope: { kind: 'group', id: '42' }, query: '比较图片' })
      });
      assert.ok(res.ok);
      return (await res.json()).items;
    };
    const learned = await read();
    assert.equal(learned.length, 1);
    assert.equal(learned[0].status, 'taught');
    assert.equal(learned[0].evidenceRefs.length, 2);
    assert.equal(learned[0].portable, false);
    const again = await ask(query);
    await again.commit({ used: true }, [52]);
    await (await ask('你看错了', 52)).commit({ ...lesson, summary: '我只在看清字时比较落款' }, []);
    const revised = await ask(query);
    assert.match(revised.note, /看清字/);
    await revised.commit({ used: true }, [53]);
    await (await ask('还是不行', 53)).commit({ feedback: 'correction' }, []);
    assert.equal(await ask(query), null);
    config.experienceLearningChats = '';
  }
});
