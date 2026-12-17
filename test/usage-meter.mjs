import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

test('standalone worker records each successful LLM and embedding response without content or credentials', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-meter-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const backend = new URL('../src/core/backend.mjs', import.meta.url);
  const embed = new URL('../src/core/embed.mjs', import.meta.url);
  const source = `
    import { callLlmOpenAI } from '${backend}';
    import { embedTexts } from '${embed}';
    const ep = { apiKey: 'secret-value', baseURL: 'https://api.deepseek.com', model: 'mock' };
    globalThis.fetch = async url => new Response(JSON.stringify(String(url).includes('embeddings')
      ? { data: [{ index: 0, embedding: [1, 0] }], usage: { total_tokens: 3 } }
      : { choices: [{ message: { content: 'secret-answer' } }], usage: { prompt_tokens: 10, completion_tokens: 2 } }));
    await callLlmOpenAI({ ...ep, purpose: 'relation', user: 'secret-question', system: 'secret-policy' });
    await embedTexts(['secret-doc'], { ...ep, dimensions: 2, retries: 0 });
  `;
  const worker = new Worker(new URL('data:text/javascript,' + encodeURIComponent(source)), { workerData: { root } });
  assert.deepEqual(await once(worker, 'exit'), [0]);
  const folder = path.join(root, 'usage-meter');
  const text = fs.readFileSync(path.join(folder, fs.readdirSync(folder)[0]), 'utf8');
  assert.doesNotMatch(text, /secret-/);
  const rows = text.trim().split('\n').map(JSON.parse);
  assert.deepEqual(rows.map(r => [r.kind, r.input, r.output]), [['relation', 10, 2], ['embed', 3, 0]]);
  assert.equal(rows[0].key, rows[1].key);
});
