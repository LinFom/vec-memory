// 自动注入的默认口径：**不传 natural 也算自然召回**，人名必须可读。
//
// 为什么要有这一条：插件 memory-vec 的 `injectV1` 曾经只发
// `{query, conversationId, scope, purpose:'automatic'}` —— 一个 `natural` 都没传，
// 于是 worker 里整套自然召回（点名优先 / 按需向量精排 / 坏编号沉底 / 条数截断）
// 在生产上是死代码。真库实测同一句「你对示例小白兔有什么印象」注入 25 条 / 4722 字符，
// 其中 19 条无关、17 条含〔X####〕；补上 natural 之后是 3 条 / 354 字符。
// 所以这里**故意不带 natural/limit**，用插件真实请求的形状去测。
//
// 第二件事：块里的人名。P1043 的现名片是「kj：今天整理完了所有练习题」，
// 旧名是「示例小白兔」。直接拼出来是 `kj：练习…：性格脾气：…`（双冒号）+ 事件里的
// `〔P1043〕`，用户认不出是自己问的那个人。规则见 worker 的 `displayNameBook`。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createSpaceEngine } from '../src/standalone/engine.mjs';

const CARD = 'kj：今天整理完了所有练习题';

test('automatic recall defaults to natural mode and renders readable names', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vec-auto-default-'));
  const engine = createSpaceEngine({ root });
  t.after(async () => { await engine.close(); fs.rmSync(root, { recursive: true, force: true }); });

  const scope = { kind: 'group', id: 'lobby' };
  await engine.call('entity', { entityId: 'b', displayName: CARD, surfaces: ['示例小白兔'] });
  await engine.call('remember', {
    operationId: 'b-trait', actorId: 'b', scope, source: 'manual',
    kind: 'trait', attr: '性格脾气', text: '爱拱火起哄，别人一为难就怂恿直接说'
  });

  // ① 插件真实形状：purpose=automatic，不带 natural、不带 limit
  const auto = await engine.call('recall', { scope, query: '你对示例小白兔有什么印象', purpose: 'automatic' });
  assert.ok(auto.items.length >= 1, '自动注入不能因为没传 natural 就变空');
  assert.ok(auto.items.length <= 3, `自动注入默认只给 3 条，实际 ${auto.items.length}`);
  const text = auto.items.map(i => i.text).join('\n');
  assert.ok(text.includes('示例小白兔'), '问句里叫的那个名字应优先作为显示名');
  assert.ok(!text.includes('〔P'), `块里不该再有未解析的编号：\n${text}`);
  assert.ok(!text.includes(CARD), `长名片应压成冒号前段，不该原样出现：\n${text}`);

  // ② 显式 natural:false 才回到老路径（working 原话、不截断）
  await engine.call('ingest', {
    messages: [{
      messageId: 'msg-1', conversationId: 'lobby', actorId: 'b', role: 'user',
      timestamp: Date.now(), text: '示例小白兔今天在群里说自己不剪练习视频了', scope, mentions: []
    }]
  });
  const legacy = await engine.call('recall', { scope, query: '示例小白兔', purpose: 'automatic', natural: false });
  assert.ok(legacy.items.some(i => i.layer === 'working'), 'natural:false 应保留老路径的 working 层');
});
