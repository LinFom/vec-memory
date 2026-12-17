import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createProtocolBridge, scopeOf } from './protocol-v1.mjs';

function cleanup(dir) {
  assert.equal(path.dirname(path.resolve(dir)), path.resolve(os.tmpdir()));
  assert.ok(path.basename(dir).startsWith('mv-game-'));
  fs.rmSync(dir, { recursive: true, force: true });
}

test('game archives synchronize in their own scope without blocking subsequent QQ archives', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mv-game-sync-'));
  let bridge;
  try {
    const received = []; const reads = [];
    const game = 'game:minecraft:friends:survival:main';
    const store = { listChats: () => ['group:42', game, 'private:123456'], recent(chat) {
      reads.push(chat);
      return [{ id: 1, ts: 1234567890000, senderId: chat === game ? 'minecraft:Steve' : '123456', text: chat }];
    } };
    bridge = createProtocolBridge({ dataDir: dir, store, config: () => ({ serviceBaseURL: 'http://test', spaceId: 'qq', serviceToken: 'test' }), fetcher: async (_url, options) => {
      const messages = JSON.parse(options.body).messages;
      received.push(...messages);
      return { ok: true, json: async () => ({ ok: true, results: messages.map(m => ({ messageId: m.messageId, status: 'accepted' })) }) };
    } });
    await bridge.sync(); await bridge.sync();
    assert.deepEqual(received.map(m => m.conversationId), ['group:42', game, 'private:123456']);
    assert.ok(reads.includes(game));
    assert.deepEqual(received[1].scope, { kind: 'game', id: 'minecraft:friends:survival:main' });
    assert.equal(received[1].actorId, 'minecraft:Steve');
    assert.equal(bridge.status().lastError, null);
    assert.deepEqual(bridge.status().cursors, { 'group:42': 1, [game]: 1, 'private:123456': 1 });
    assert.throws(() => scopeOf('game:'), /无效会话/);
  } finally { bridge?.stop(); cleanup(dir); }
});

test('v1 game hooks keep the player message intact without a configured service', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mv-game-hooks-'));
  const previousData = process.env.QQ_AGENT_DATA_DIR;
  const previousFetch = globalThis.fetch;
  let mod;
  let calls = 0;
  try {
    process.env.QQ_AGENT_DATA_DIR = dir;
    globalThis.fetch = async () => { calls++; throw new Error('No service configured'); };
    mod = await import(`./index.js?game-hooks=${Date.now()}`);
    mod.setup({ registerTool() {}, config: () => ({
      protocolV1: true, rememberCheckpointEnabled: false,
    }) });
    const payload = {
      kind: 'game',
      chatKey: 'game:minecraft:friends:survival:main',
      evidenceId: 'game-event',
      triggerEntries: [{ sender: { id: 'minecraft:Steve', name: 'Steve' }, text: '盖房子' }],
      messages: [{ role: 'user', content: '盖房子' }],
    };
    await mod.hooks['before-context'](payload);
    await mod.hooks['before-llm-messages'](payload);
    assert.equal(payload.messages[0].role, 'user');
    assert.equal(payload.messages[0].content, '盖房子');
    assert.equal(calls, 0);
  } finally {
    mod?.deactivate();
    globalThis.fetch = previousFetch;
    if (previousData === undefined) delete process.env.QQ_AGENT_DATA_DIR; else process.env.QQ_AGENT_DATA_DIR = previousData;
    cleanup(dir);
  }
});
