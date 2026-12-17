// 歧义名（同一个名字有多个主人）的裁决口径。
//
// 真库实测（2026-12-02）：问「你对大肥鱼有什么印象」@「！？大肥鱼？！」群，
// `focus` 判给了 P6842（鲸铃），但输出是三条无关群聊 —— 因为裁决结果只进了
// `focusLabels`/`focusNames`，没进 `named.ids`，而 `people` 只由 `named.ids` 生成
// ⇒ 认出来的人也拿不到档案。同时裁决只数**全库**槽数，本群一个人都没档案时也硬指一个，
// 于是块里出现「（记忆里没有关于「鲸铃」的记录）」—— 用户以为记忆坏了。
//
// 这里三条断言对应三处行为：
//  ① 本群有档案的人优先（哪怕外群那个人槽更多）——
//  ② 裁决出来的人必须真的出档案（不是"认了但没内容"）——
//  ③ 同名候选 ≥5 个时弃权，并明说"有 N 个人同名"，不瞎猜。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createSpaceEngine } from '../src/standalone/engine.mjs';

const NAME = '大肥鱼';

async function setup(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vec-ambiguous-'));
  const engine = createSpaceEngine({ root });
  t.after(async () => { await engine.close(); fs.rmSync(root, { recursive: true, force: true }); });
  return engine;
}

const trait = (engine, operationId, actorId, scope, attr, text) =>
  engine.call('remember', { operationId, actorId, scope, source: 'manual', kind: 'trait', attr, text });

test('ambiguous name: same-group slots win over a richer profile in another group', async t => {
  const engine = await setup(t);
  const lobby = { kind: 'group', id: 'lobby' }, elsewhere = { kind: 'group', id: 'elsewhere' };
  await engine.call('entity', { entityId: 'a', displayName: '鲸铃', surfaces: [NAME] });
  await engine.call('entity', { entityId: 'b', displayName: '铃兰', surfaces: [NAME] });
  // A 在本群只有一条档案；B 在本群没有，但在别的群有三条 —— 只数全库会挑到 B
  await trait(engine, 'a-1', 'a', lobby, '说话风格', '爱用省略号拖尾');
  for (const i of [1, 2, 3]) await trait(engine, `b-${i}`, 'b', elsewhere, `爱好${i}`, `外群爱好第 ${i} 条`);

  const r = await engine.call('recall', { scope: lobby, query: `你对${NAME}有什么印象`, purpose: 'automatic', debug: true });
  const text = r.items.map(i => i.text).join('\n');
  assert.equal(r.debug?.arbitration?.[0]?.name, '鲸铃', `本群有档案的人应胜出：${JSON.stringify(r.debug?.arbitration)}`);
  assert.ok(!text.includes('铃兰'), `不该拿外群那个人的档案顶上：\n${text}`);
});

test('ambiguous name: the arbitrated person actually gets a profile in the block', async t => {
  const engine = await setup(t);
  const lobby = { kind: 'group', id: 'lobby' };
  await engine.call('entity', { entityId: 'a', displayName: '鲸铃', surfaces: [NAME] });
  await engine.call('entity', { entityId: 'b', displayName: '铃兰', surfaces: [NAME] });
  await trait(engine, 'a-1', 'a', lobby, '说话风格', '爱用省略号拖尾');

  const r = await engine.call('recall', { scope: lobby, query: `你对${NAME}有什么印象`, purpose: 'automatic', debug: true });
  const text = r.items.map(i => i.text).join('\n');
  assert.ok(r.items.length >= 1, '裁决命中后块不能是空的');
  assert.ok(!text.includes('没有关于'), `认出了人却说"没有记录"，就是 named.ids 没接上：\n${text}`);
  assert.ok(text.includes('鲸铃'), `块里应出现裁决出来的人：\n${text}`);
  assert.ok(text.includes('省略号'), `应带上他的档案内容：\n${text}`);
});

test('ambiguous name: five or more owners means abstain, not a guess', async t => {
  const engine = await setup(t);
  const lobby = { kind: 'group', id: 'lobby' };
  for (let i = 0; i < 5; i++) await engine.call('entity', { entityId: `p${i}`, displayName: `同名${i}`, surfaces: [NAME] });
  // 其中一个人有档案 —— 正是「大肥鱼」的真实形态（15 个主人、3 个有槽）：
  // 有档案也不能认，因为问句本身分不出是谁。
  await trait(engine, 'p0-1', 'p0', lobby, '说话风格', '爱用省略号拖尾');

  const r = await engine.call('recall', { scope: lobby, query: `你对${NAME}有什么印象`, purpose: 'automatic', debug: true });
  const text = r.items.map(i => i.text).join('\n');
  const arb = r.debug?.arbitration?.[0] || {};
  assert.equal(arb.label, '', `5 个同名候选应弃权：${JSON.stringify(arb)}`);
  assert.ok(text.includes('同名'), `弃权时要明说是同名，而不是留给模型自己猜：\n${text}`);
  assert.ok(!text.includes('没有关于'), `弃权不等于"没有记录"：\n${text}`);
});
