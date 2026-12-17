// 审查台（docs/TODO-human-review-page-20261107.md 08 号票）—— 只测能被测的部分：
// 待审池的枚举/过滤/三种处置，以及「实体身上的名字不许在这里删」这条硬约束。
//
// 不测页面长相；页面靠真浏览器验证（CSP 是 `script-src 'self'`，内联脚本会被拦）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import {initialize} from '../src/standalone/service.mjs';
import {createStandaloneServer} from '../src/standalone/server.mjs';

test('review console: 待审词枚举、过滤、确认/忽略/删除与权限边界', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vec-review-'));
  const admin = initialize(root);
  const runtime = createStandaloneServer({root});
  await new Promise(r => runtime.server.listen(0, '127.0.0.1', r));
  t.after(async () => { await runtime.close(); fs.rmSync(root, {recursive: true, force: true}); });

  const api = async (token, route, method = 'POST', body = {}) => {
    const r = await fetch(`http://127.0.0.1:${runtime.server.address().port}/api/v1/${route}`, {
      method,
      headers: {Authorization: 'Bearer ' + token, ...(method === 'GET' ? {} : {'content-type': 'application/json'})},
      ...(method === 'GET' ? {} : {body: JSON.stringify(body)})
    });
    return {status: r.status, ...await r.json()};
  };

  const project = await api(admin, 'admin/projects', 'POST', {projectId: 'a'});
  await api(admin, 'admin/spaces', 'POST', {spaceId: 'a', owner: 'a'});

  // 直接铺词表：审查台读的就是这两层 —— 身份真值在 `input/entities.json`，
  // 词表/待审池在 `normalizer/`。不必先喂 78 万条消息。
  const input = path.join(root, 'spaces', 'a', 'input');
  fs.mkdirSync(input, {recursive: true});
  fs.writeFileSync(path.join(input, 'entities.json'), JSON.stringify([
    {id: 'qq:111', kind: 'person', displayName: '甲同学', surfaces: ['甲同学', '小甲']}
  ]));
  const dir = path.join(root, 'spaces', 'a', 'legacy', 'data', 'memory-vec', 'normalizer');
  fs.mkdirSync(dir, {recursive: true});
  fs.writeFileSync(path.join(dir, 'secret.key'), crypto.randomBytes(32).toString('hex') + '\n');
  const at = 1790000000000;
  fs.writeFileSync(path.join(dir, 'entities.json'), JSON.stringify({version: 3, entities: [
    {id: 'qq:111', kind: 'person', label: 'P100', surface: ['甲同学', '小甲'], aliases: []}
  ]}));
  fs.writeFileSync(path.join(dir, 'registry.json'), JSON.stringify({version: 3, entries: [
    {term: '甲同学', hitCount: 9, layer: 'registry', label: 'P100', kind: 'person', firstSeen: at, lastSeen: at},
    {term: '小甲', hitCount: 3, layer: 'registry', label: 'P100', kind: 'person', firstSeen: at, lastSeen: at},
    {term: '路人甲', hitCount: 1, layer: 'registry', label: 'P100', kind: 'person', firstSeen: at, lastSeen: at},
    {term: '杂鱼', hitCount: 1, layer: 'registry', label: '', kind: 'person', firstSeen: at, lastSeen: at}
  ]}));
  fs.writeFileSync(path.join(dir, 'pending.json'), JSON.stringify({version: 3, entries: [
    {term: '小甲', layer: 'registry', count: 3, firstSeen: at + 3, reason: '首次命中，待人工确认是否长期保留'},
    {term: '路人甲', layer: 'registry', count: 1, firstSeen: at + 2, reason: '首次命中，待人工确认是否长期保留'},
    {term: '杂鱼', layer: 'registry', count: 1, firstSeen: at + 1, reason: '首次命中，待人工确认是否长期保留'},
    {term: '林寒枫霜', layer: 'heuristic', count: 1, firstSeen: at, reason: '首次命中，待人工确认是否长期保留'}
  ]}));

  // ── 概览 ────────────────────────────────────────────────────────────────
  let s = await api(admin, 'spaces/a/review', 'POST', {action: 'summary'});
  assert.equal(s.status, 200);
  assert.equal(s.pending.total, 4);
  assert.equal(s.pending.inEntity, 1, '只有「小甲」写进了人物卡的 surface');
  assert.equal(s.pending.registryOnly, 3);
  assert.deepEqual(s.pending.byLayer, {registry: 3, heuristic: 1});
  assert.equal(s.unverified, 0);
  assert.ok(Array.isArray(s.restored), 'summary 必须带上恢复待复核（它在服务自己的 state.json 里）');

  // ── 枚举与过滤 ──────────────────────────────────────────────────────────
  let p = await api(admin, 'spaces/a/review', 'POST', {action: 'pending', filter: 'registry', order: 'term'});
  assert.equal(p.total, 3);
  assert.deepEqual(p.items.map(i => i.term), ['杂鱼', '林寒枫霜', '路人甲'].sort((a, b) => a.localeCompare(b, 'zh')));

  p = await api(admin, 'spaces/a/review', 'POST', {action: 'pending', q: '寒'});
  assert.equal(p.total, 1);
  assert.equal(p.items[0].term, '林寒枫霜');

  p = await api(admin, 'spaces/a/review', 'POST', {action: 'pending', filter: 'surface'});
  assert.equal(p.total, 1);
  const ownA = p.items[0];
  assert.equal(ownA.term, '小甲');
  assert.equal(ownA.owners[0].name, '甲同学');
  assert.equal(ownA.owners[0].label, 'P100');

  // 只在词表里的词：归一化照样认得出（有编号），但人物卡上没有它 —— 这正是需要人拍板的那类。
  p = await api(admin, 'spaces/a/review', 'POST', {action: 'pending', q: '路人甲'});
  assert.equal(p.items[0].ownerCount, 0);
  assert.equal(p.items[0].mapped, true);
  assert.equal(p.items[0].label, 'P100');

  p = await api(admin, 'spaces/a/review', 'POST', {action: 'pending', layer: 'heuristic'});
  assert.equal(p.total, 1);

  p = await api(admin, 'spaces/a/review', 'POST', {action: 'pending', limit: 2, offset: 2});
  assert.equal(p.items.length, 2, '分页不能把剩下的吞掉');

  // ── 删除：干跑 → 硬约束 → 真删 ──────────────────────────────────────────
  let d = await api(admin, 'spaces/a/review', 'POST', {action: 'drop', terms: ['杂鱼'], dryRun: true});
  assert.equal(d.dryRun, true);
  assert.equal(d.changes[0].term, '杂鱼');
  assert.match(d.changes[0].after, /不再替换/);

  d = await api(admin, 'spaces/a/review', 'POST', {action: 'drop', terms: ['小甲'], dryRun: true});
  assert.equal(d.status, 200, '干跑不拒绝：页面得能看见「为什么删不动」');
  assert.equal(d.blocked, 1);
  assert.equal(d.changes[0].blocked, true);
  assert.match(d.changes[0].after, /人物卡/);

  d = await api(admin, 'spaces/a/review', 'POST', {action: 'drop', terms: ['小甲']});
  assert.equal(d.status, 400);
  assert.equal(d.code, 'INVALID_ARGUMENT');
  assert.match(d.error, /曾用名/);

  // 只在词表里挂了编号的词是可以删的（它不在实体 surface 上）。
  d = await api(admin, 'spaces/a/review', 'POST', {action: 'drop', terms: ['路人甲'], dryRun: true});
  assert.equal(d.status, 200);
  assert.equal(d.blocked, 0);
  assert.equal(d.changes[0].label, 'P100');

  d = await api(admin, 'spaces/a/review', 'POST', {action: 'drop', terms: ['杂鱼']});
  assert.equal(d.status, 200);
  assert.equal(d.pendingTotal, 3);

  // ── 确认 / 忽略 ────────────────────────────────────────────────────────
  const c = await api(admin, 'spaces/a/review', 'POST', {action: 'confirm', terms: ['路人甲']});
  assert.equal(c.pendingTotal, 2);
  const i = await api(admin, 'spaces/a/review', 'POST', {action: 'ignore', terms: ['林寒枫霜']});
  assert.equal(i.pendingTotal, 1);

  // 落盘：只剩「小甲」还在池子里，注册表里「杂鱼」已被摘掉，「小甲」一个字没动。
  const saved = JSON.parse(fs.readFileSync(path.join(dir, 'pending.json'), 'utf8'));
  assert.deepEqual(saved.entries.map(e => e.term), ['小甲']);
  const reg = JSON.parse(fs.readFileSync(path.join(dir, 'registry.json'), 'utf8'));
  assert.equal(reg.entries.some(e => e.term === '杂鱼'), false);
  assert.equal(reg.entries.find(e => e.term === '路人甲').hitCount, 5, '确认 = 补到长期保留的门槛（max(5, 原值)）');
  assert.equal(reg.entries.some(e => e.term === '小甲'), true);

  // ── 边界 ────────────────────────────────────────────────────────────────
  assert.equal((await api(project.token, 'spaces/a/review', 'POST', {action: 'summary'})).status, 403, '词表等同通讯录，项目凭据不许读');
  assert.equal((await api(admin, 'spaces/a/review', 'POST', {action: 'nope'})).status, 400);
  assert.equal((await api(admin, 'spaces/a/review', 'POST', {action: 'confirm', terms: []})).status, 400);
  const entries = await api(admin, 'spaces/a/review', 'POST', {action: 'entries'});
  assert.equal(entries.status, 200);
  assert.deepEqual(entries.items, [], '没有 legacy 导入时必须是空数组，不能编');
});
