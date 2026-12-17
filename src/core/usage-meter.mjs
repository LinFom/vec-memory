import { workerData } from 'node:worker_threads';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

// Same daily format as the host. Each worker owns one memory space.
export function recordMemory(kind, apiKey, model, usage, url) {
  if (!workerData?.root || workerData.evaluation) return;
  try {
    const at = Date.now();
    const input = Number(usage?.prompt_tokens ?? usage?.input_tokens ?? (kind === 'embed' ? usage?.total_tokens : 0)) || 0;
    const output = Number(usage?.completion_tokens ?? usage?.output_tokens) || 0;
    const cached = Math.min(input, Number(usage?.prompt_cache_hit_tokens ?? usage?.prompt_tokens_details?.cached_tokens
      ?? usage?.input_tokens_details?.cached_tokens ?? usage?.cached_tokens) || 0);
    const key = apiKey ? createHash('sha256').update(String(apiKey).trim()).digest('hex').slice(0, 16) : '';
    const row = { at, kind, key, model, input, output, cached, missing: !input && !output, vendor: new URL(url).hostname };
    const dir = path.join(workerData.root, 'usage-meter');
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(path.join(dir, new Date(at).toISOString().slice(0, 10) + '.ndjson'), JSON.stringify(row) + '\n');
  } catch { console.warn('[usage-meter] 无法写入记忆用量记录'); }
}
