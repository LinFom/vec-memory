// 自动注入名额（[by:WorkBuddy] 2026-12-01）
//
// 回归点：body 曾写死 `limit:1`，渲染又只取 `lead` 一条 ⇒ 每轮永远只有 1 条记忆进来，
// 空间设置里的 injectPerPerson/injectTotal 被架空。这里锁住三件事：
//   1. 请求带 limit=3（与服务端 naturalRecallLimit 的硬上限对齐）
//   2. `observation` 只出一条并置顶（两条提醒不许把名额吃光）
//   3. 渲染逐条多行，且 adopted 回执按层拆成「立即」与「延迟」两拨
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ITEMS = [
  { id: 'o1', layer: 'observation', text: '提醒A' },
  { id: 'o2', layer: 'observation', text: '提醒B' },
  { id: 'r1', layer: 'recent', localId: 'L1', text: '近期C', sourceRefs: [{ excerpt: '原话C' }] },
  { id: 's1', layer: 'subject', text: '印象D' }
];

test('自动注入：限额 3、提醒只出一条并置顶、逐条渲染', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mv-inject-limit-'));
  const originalFetch = globalThis.fetch;
  const oldData = process.env.QQ_AGENT_DATA_DIR;
  process.env.QQ_AGENT_DATA_DIR = dir;
  const recalls = [];
  const adoptions = [];
  globalThis.fetch = async (url, options = {}) => {
    const u = String(url);
    if (u.endsWith('/api/v1/version')) {
      return Response.json({ ok: true, capabilities: ['natural-recall', 'recent-memory'] });
    }
    if (u.endsWith('/recall')) {
      recalls.push(JSON.parse(options.body || '{}'));
      return Response.json({ ok: true, items: ITEMS, block: '<!--mv-inject-->\n兜底块', receiptId: 'receipt-1' });
    }
    if (u.endsWith('/adoptions')) {
      adoptions.push(JSON.parse(options.body || '{}'));
      return Response.json({ ok: true, adopted: 1 });
    }
    return Response.json({ ok: true });
  };
  let mod;
  try {
    mod = await import(`./index.js?inject-limit=${Date.now()}`);
    mod.setup({
      registerTool() {},
      config: () => ({
        serviceBaseURL: 'http://localhost:9999',
        spaceId: 'qq',
        serviceToken: 'secret',
        protocolV1: true,
        injectEnabled: true,
        autoStartService: false,
        rememberGuideEnabled: false,
        rememberCheckpointEnabled: false
      })
    });
    mod.activate({ dataDir: dir, store: { listChats: () => [] } });

    const ctx = {
      chatKey: 'group:20001',
      sessionId: 'sess-1',
      messages: [
        { role: 'system', content: '你是群友' },
        { role: 'user', content: '我的客户端重载不了' }
      ]
    };
    await mod.hooks['before-llm-messages'](ctx);
    await new Promise((r) => setImmediate(r));

    assert.equal(recalls.length, 1, '每轮只请求一次 recall');
    assert.equal(recalls[0].limit, 3, 'body.limit 应是 3');
    assert.equal(recalls[0].purpose, 'automatic');
    assert.equal(recalls[0].natural, true);

    const text = String(ctx.messages.at(-1).content);
    assert.doesNotMatch(text, /<!--mv-inject-->/);
    await mod.hooks['before-llm-messages'](ctx);
    assert.equal(recalls.length, 1, '同一轮不要重复注入');
    assert.match(text, /提醒A/, '第一条提醒应在');
    assert.doesNotMatch(text, /提醒B/, '第二条提醒必须被丢掉');
    assert.match(text, /近期C/, 'recent 层应占一个名额');
    assert.match(text, /原话C/, 'recent 层应带原话摘录');
    assert.match(text, /印象D/, 'subject 层应补满第三个名额');
    assert.ok(text.indexOf('提醒A') < text.indexOf('近期C'), '提醒类必须置顶');
    assert.doesNotMatch(text, /兜底块/, '有条目渲染时不该退回 block');

    const immediate = adoptions.find((a) => a.itemIds?.includes('s1'));
    assert.ok(immediate, 'subject 层应立即回执');
    // 提醒类本来就算「被采用」（原逻辑 lead 是 observation 时同样上报），只丢第二条
    assert.deepEqual(immediate.itemIds, ['o1', 's1'], '立即回执应含置顶提醒 + 印象，不含第二条提醒');

    // recent 层延迟到 after-response：模型真的回复了才算采用
    await mod.hooks['after-response'](ctx);
    await new Promise((r) => setImmediate(r));
    const deferred = adoptions.find((a) => a.itemIds?.includes('r1'));
    assert.ok(deferred, 'recent 层应在 after-response 回执');
    assert.deepEqual(deferred.itemIds, ['r1']);
  } finally {
    mod?.deactivate();
    globalThis.fetch = originalFetch;
    if (oldData === undefined) delete process.env.QQ_AGENT_DATA_DIR;
    else process.env.QQ_AGENT_DATA_DIR = oldData;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

import { recallContext } from './recall-context.mjs';
test('context is scoped to the last speaker and excludes hidden and future messages', () => {
  const ctx = { chatKey: 'group:1', triggerEntries: [{ id: 5, senderId: '2', text: '[CQ:at,qq=12345]后来呢' }] };
  const context = recallContext(ctx, { recent: () => [
    { id: 6, senderId: '2', text: 'future' }, { id: 4, self: true, text: '回复' },
    { id: 3, senderId: '2', text: '撤回', recalled: true }, { id: 2, senderId: '3', text: '其他人' },
    { id: 1, senderId: '2', text: '奶茶' }
  ] });
  assert.deepEqual(context, { speakerId: '2', mentions: ['12345'], turnText: '后来呢',
    previous: [{role:'user',text:'奶茶'}, {role:'assistant',text:'回复'}] });
});
